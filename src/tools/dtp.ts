import {
  BwClient,
  MEDIA_TYPES,
  createClientFromEnv,
  freshRead,
  resolveMasterSystem,
  bwSeg,
  bwSegUpper,
} from '../bw-client.js';
import { resolveLogonUser } from './logon_user.js';
import { bwActivate } from './activation.js';
import { readTransformationEnds, type TransformationEnds } from './transformation.js';

interface XrefEntry {
  objectName: string;
  objectType: string;
  objectStatus: string;
  title: string;
  href: string;
}

/**
 * Parse <atom:entry> elements from a BW Atom feed (xref / search responses).
 * Each entry contains a <bwModel:object> with objectName, objectType, objectStatus.
 */
function parseAtomEntries(xml: string): XrefEntry[] {
  const entries: XrefEntry[] = [];
  const entryRegex = /<atom:entry>([\s\S]*?)<\/atom:entry>/g;
  let match: RegExpExecArray | null;

  while ((match = entryRegex.exec(xml)) !== null) {
    const body = match[1];
    const nameMatch = /objectName="([^"]+)"/.exec(body);
    const typeMatch = /objectType="([^"]+)"/.exec(body);
    const statusMatch = /objectStatus="([^"]+)"/.exec(body);
    const titleMatch = /<atom:title>([^<]+)<\/atom:title>/.exec(body);
    const hrefMatch = /href="([^"]+)"/.exec(body);

    if (nameMatch && typeMatch) {
      entries.push({
        objectName: nameMatch[1],
        objectType: typeMatch[1],
        objectStatus: statusMatch?.[1] ?? 'unknown',
        title: titleMatch?.[1] ?? '',
        href: hrefMatch?.[1] ?? '',
      });
    }
  }
  return entries;
}

/**
 * bw_get_dtps — list DTPs that depend on an object (via xref).
 *
 * Uses the cross-reference endpoint to find all DTPA objects that use the given object.
 * Filters xref results to objectType=DTPA only.
 *
 * After activating a Transformation, the activation response lists deactivated DTPs.
 * This tool can be used independently to find dependent DTPs before activation.
 */
export async function bwGetDtps(
  client: BwClient,
  objectType: string,
  objectName: string
): Promise<string> {
  const path = `/sap/bw/modeling/repo/is/xref?objectType=${encodeURIComponent(objectType.toUpperCase())}&objectName=${encodeURIComponent(objectName.toUpperCase())}`;
  const result = await client.get(path, 'application/atom+xml;type=feed');

  const allEntries = parseAtomEntries(result.body);
  const dtps = allEntries.filter((e) => e.objectType === 'DTPA');

  if (dtps.length === 0) {
    return `No dependent DTPs found for ${objectType.toUpperCase()} ${objectName.toUpperCase()}.`;
  }

  const lines = [
    `Found ${dtps.length} DTP(s) dependent on ${objectType.toUpperCase()} ${objectName.toUpperCase()}:`,
    '',
    ...dtps.map(
      (d, i) =>
        `${i + 1}. ${d.objectName} — status: ${d.objectStatus}` +
        (d.title ? ` — "${d.title}"` : '')
    ),
    '',
    'To activate all inactive DTPs: call bw_activate for each with object_type="dtpa" and lock_handle="".',
  ];

  return lines.join('\n');
}

/**
 * bw_get_dtp_details — read a single DTP definition.
 * (Used internally; exposed via bw_get_dtps in index.ts if needed.)
 */
export async function bwGetDtpDetails(client: BwClient, dtpName: string): Promise<string> {
  const path = `/sap/bw/modeling/dtpa/${bwSeg(dtpName)}/m`;
  const result = await freshRead(path, MEDIA_TYPES['dtpa']);
  const status = result.headers['object_status'] ?? result.headers['OBJECT_STATUS'] ?? 'unknown';
  return `DTP: ${dtpName.toUpperCase()}\nStatus: ${status}\n\n${result.body}`;
}

// ── bwGetDtp ──────────────────────────────────────────────────────────────────

interface DtpFilterSelection {
  operator: string;
  excluding: boolean;
  low: string;
  high: string;
}

interface DtpFilterField {
  name: string;
  dtaName: string;
  description: string;
  selected: boolean;
  selections: DtpFilterSelection[];
  hasRoutine: boolean;
  routineCode: string[];
}

interface DtpInfo {
  name: string;
  description: string;
  status: string;
  source: { type: string; name: string; description: string };
  target: { type: string; name: string; description: string };
  transformation: { name: string; description: string };
  extractionMode: string;
  packageSize: string;
  parallelExtraction: string;
  execution: Record<string, string>;
  requestSelection: Record<string, string>;
  errorHandling: Record<string, string>;
  hanaExecution: Record<string, string>;
  levelOfDetail: string;
  batchManager: Record<string, string>;
  filterFields: DtpFilterField[];
  globalRoutineCode: string[];
  semanticGroupFields: { name: string; description: string; isKey: boolean; isField: boolean }[];
  admissible: Map<string, string[]>;
}

/**
 * The values the server allows for the settings of this DTP, as the modeling tools read them:
 * one <admissibleAttributes attribute="..."> per setting with its <value> entries. A setting
 * with a single value cannot be changed; "X" and "" are the flag values true and false.
 */
export function parseAdmissibleAttributes(xml: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const m of xml.matchAll(/<admissibleAttributes\b[^>]*\battribute="([^"]*)"[^>]*?(?:\/>|>([\s\S]*?)<\/admissibleAttributes>)/g)) {
    const values = [...(m[2] ?? '').matchAll(/<value(?:\/>|>([^<]*)<\/value>)/g)].map((v) => v[1] ?? '');
    result.set(m[1], values);
  }
  return result;
}

/** The DTP settings the admissible attributes govern, with the model attribute each one maps to. */
export const DTP_ADMISSIBLE_SETTINGS: Record<string, { label: string; flag: boolean }> = {
  UPDMODE: { label: 'extraction mode (extractionSettings/extractionMode)', flag: false },
  PAR_X: { label: 'parallel extraction (extractionSettings/parallelExtraction)', flag: true },
  IGNORE_QUALOK: { label: 'extract all green requests (requestSelection/extractAllGreenRequests)', flag: true },
  FETCHUNTILEOF: { label: 'retrieve until no more new data (requestSelection/retrieveUntilNoMoreNewData)', flag: true },
  SINGLEREQUEST: { label: 'get all new data request by request (requestSelection/getAllNewDataRequestByRequest)', flag: true },
  INITSIMU: { label: 'delta init without data (requestSelection/deltaInitWithoutData)', flag: true },
  ONLYLASTREQUEST: { label: 'only retrieve last request (requestSelection/onlyRetrieveLastRequest)', flag: true },
  DELTAONLYONCE: { label: 'only get delta once (requestSelection/onlyGetDeltaOnce)', flag: true },
  AUTOQUALOK: { label: 'automatic overall request status (overallRequestStatus)', flag: true },
  ERRORHANDLING: { label: 'error handling (errorHandling/requestHandling)', flag: false },
  TRACK_RECORDS: { label: 'track records after failed request (errorHandling/trackRecords)', flag: true },
  ADSO_EXTRACT_FROM: { label: 'extraction from (source/dataStoreObject/extractionFrom)', flag: false },
  ADSO_HIST_MOVEMENTS: { label: 'historical movements (target/dataStoreObject)', flag: true },
  IOBJ_INSERTONLY: { label: 'insert only (target/infoObjectMasterData)', flag: true },
  IOBJ_BOOKMODE: { label: 'book mode (target/infoObjectMasterData)', flag: true },
  IOBJ_HANDLE_DUPREC: { label: 'handle duplicate records (target/infoObjectMasterData)', flag: true },
};

/**
 * Refuse a value the server does not admit for this DTP before anything is written. Without
 * the check the server answers the PUT with HTTP 500 and no message. A setting the document
 * does not list is left to the server.
 */
export function assertAdmissible(admissible: Map<string, string[]>, attribute: string, value: string, shown: string): void {
  const allowed = admissible.get(attribute);
  if (!allowed || allowed.includes(value)) return;
  const label = DTP_ADMISSIBLE_SETTINGS[attribute]?.label ?? attribute;
  const show = (v: string) => (v === '' ? '"" (off)' : v === 'X' ? '"X" (on)' : `"${v}"`);
  throw new Error(
    `${shown} is not admissible for this DTP: the server allows ${allowed.map(show).join(', ')} for the ${label}` +
    (allowed.length === 1 ? ', so this setting cannot be changed here' : '') +
    '. bw_get_dtp lists the admissible values of every setting.',
  );
}

function parseDtpXml(xml: string, status: string): DtpInfo {
  const attr = (tag: string, name: string) => {
    const m = new RegExp(String.raw`\b${name}="([^"]*)"`).exec(tag);
    return m ? decodeXmlEntities(m[1]) : '';
  };

  // Root attributes
  const rootMatch = /<dtpa:dataTransferProcess([^>]*)>/.exec(xml);
  const rootAttrs = rootMatch?.[1] ?? '';
  const name = attr(rootAttrs, 'name');
  const description = attr(rootAttrs, 'description');

  // Extraction settings
  const extrMatch = /<extractionSettings([^>]*)\/?>/.exec(xml);
  const extractionMode = attr(extrMatch?.[1] ?? '', 'extractionMode');
  const packageSize = attr(extrMatch?.[1] ?? '', 'packageSize');

  // Source / target
  const srcMatch = /<source([^>]*)\/?>/.exec(xml);
  const tgtMatch = /<target([^>]*)\/?>/.exec(xml);
  const source = {
    type: attr(srcMatch?.[1] ?? '', 'type'),
    name: attr(srcMatch?.[1] ?? '', 'name'),
    description: attr(srcMatch?.[1] ?? '', 'description'),
  };
  const target = {
    type: attr(tgtMatch?.[1] ?? '', 'type'),
    name: attr(tgtMatch?.[1] ?? '', 'name'),
    description: attr(tgtMatch?.[1] ?? '', 'description'),
  };

  // Transformation (overview/object)
  const ovMatch = /<overview>[\s\S]*?<object([^>]*)\/?>[\s\S]*?<\/overview>/.exec(xml);
  const transformation = {
    name: attr(ovMatch?.[1] ?? '', 'name'),
    description: attr(ovMatch?.[1] ?? '', 'description'),
  };

  // Filter fields
  const filterFields: DtpFilterField[] = [];
  const fieldsRegex = /<fields([^>]*)>([\s\S]*?)<\/fields>/g;
  let fm: RegExpExecArray | null;
  while ((fm = fieldsRegex.exec(xml)) !== null) {
    const fieldAttrs = fm[1];
    const fieldBody = fm[2];

    const selections: DtpFilterSelection[] = [];
    const selRegex = /<selection\b([^>]*)(?:\/>|>([\s\S]*?)<\/selection>)/g;
    let sm: RegExpExecArray | null;
    while ((sm = selRegex.exec(fieldBody)) !== null) {
      const selAttrs = sm[1];
      const selBody = sm[2] ?? '';
      const operator = (/\boperator="([^"]*)"/.exec(selAttrs))?.[1] ?? '';
      const excluding = selAttrs.includes('excluding="true"');
      const low = decodeXmlEntities((/<low[^>]*\bvalue="([^"]*)"/.exec(selBody))?.[1] ?? '');
      const high = decodeXmlEntities((/<high[^>]*\bvalue="([^"]*)"/.exec(selBody))?.[1] ?? '');
      selections.push({ operator, excluding, low, high });
    }

    const hasRoutine = /<routine[\s>]/.test(fieldBody) && !/<routine\s*\/>/.test(fieldBody);
    const routineCode: string[] = [];
    if (hasRoutine) {
      const codeRegex = /<code(?:\s[^>]*)?>([^<]*)<\/code>/g;
      let cm: RegExpExecArray | null;
      while ((cm = codeRegex.exec(fieldBody)) !== null) {
        routineCode.push(decodeXmlEntities(cm[1]));
      }
    }

    filterFields.push({
      name: attr(fieldAttrs, 'name'),
      dtaName: attr(fieldAttrs, 'dtaName'),
      description: attr(fieldAttrs, 'description'),
      selected: fieldAttrs.includes('selected="true"'),
      selections,
      hasRoutine,
      routineCode,
    });
  }

  // Global routine code
  const globalRoutineCode: string[] = [];
  const globalRegex = /<globalRoutineCode>([^<]*)<\/globalRoutineCode>/g;
  let gm: RegExpExecArray | null;
  while ((gm = globalRegex.exec(xml)) !== null) {
    globalRoutineCode.push(decodeXmlEntities(gm[1]));
  }

  // Semantic group candidates. Entries with field="true" are plain fields or key figures,
  // the others are InfoObject-based and carry infoObjectType plus a reference.
  const semanticGroupFields: DtpInfo['semanticGroupFields'] = [];
  const sgBlock = (/<semanticGroup>[\s\S]*?<\/semanticGroup>/.exec(xml))?.[0] ?? '';
  const groupFieldRegex = /<groupField\b([^>]*)\/>/g;
  let sgm: RegExpExecArray | null;
  while ((sgm = groupFieldRegex.exec(sgBlock)) !== null) {
    const a = sgm[1];
    semanticGroupFields.push({
      name: attr(a, 'name'),
      description: attr(a, 'description'),
      isKey: /\bkeyField="true"/.test(a),
      isField: /\bfield="true"/.test(a),
    });
  }

  const attrsOf = (element: string): Record<string, string> => {
    const tag = (new RegExp(String.raw`<${element}\b([^>]*)>`).exec(xml))?.[1] ?? '';
    return Object.fromEntries([...tag.matchAll(/\b([A-Za-z]+)="([^"]*)"/g)].map((m) => [m[1], decodeXmlEntities(m[2])]));
  };

  return {
    name,
    description,
    status,
    source,
    target,
    transformation,
    extractionMode,
    packageSize,
    parallelExtraction: attr(extrMatch?.[1] ?? '', 'parallelExtraction'),
    execution: attrsOf('execution'),
    requestSelection: attrsOf('requestSelection'),
    errorHandling: attrsOf('errorHandling'),
    hanaExecution: attrsOf('sapHANAExecution'),
    levelOfDetail: attrsOf('runtimeProperties')['levelOfDetail'] ?? '',
    batchManager: attrsOf('batchManager'),
    filterFields,
    globalRoutineCode,
    semanticGroupFields,
    admissible: parseAdmissibleAttributes(xml),
  };
}

const yesNo = (v: string | undefined) => (v === 'true' ? 'yes' : 'no');

/** The option name of a model literal, or the literal itself when no option maps to it. */
const pickLiteral = <T extends string>(map: Record<T, string>, literal: string | undefined): string =>
  (Object.entries(map).find(([, l]) => l === literal)?.[0] as string | undefined) ?? (literal ?? '');

const withDescription = (text: string, description: string) => text + (description ? ` — ${description}` : '');

function extractionModeLabel(mode: string): string {
  if (mode === 'F') return 'Full';
  if (mode === 'D') return 'Delta';
  return mode;
}

function dtpHeaderLines(info: DtpInfo): string[] {
  return [
    `DTP: ${info.name}`,
    `Status: ${info.status}`,
    `Description: ${info.description}`,
    '',
    withDescription(`Source: ${info.source.type} ${info.source.name}`, info.source.description),
    withDescription(`Target: ${info.target.type} ${info.target.name}`, info.target.description),
    withDescription(`Transformation: ${info.transformation.name}`, info.transformation.description),
    '',
    `── Extraction Settings ──`,
    `  Mode:        ${extractionModeLabel(info.extractionMode)} (${info.extractionMode})`,
    `  Package Size: ${info.packageSize}`,
    `  Parallel Extraction: ${info.parallelExtraction || 'false'}`,
  ];
}

function dtpSettingsLines(info: DtpInfo): string[] {
  const rs = info.requestSelection;
  const ex = info.execution;
  const eh = info.errorHandling;
  const serverName = info.batchManager['serverName'];
  return [
    '',
    `── Request Selection ──`,
    `  Extract all green requests:           ${yesNo(rs['extractAllGreenRequests'])}`,
    `  Retrieve until no more new data:      ${yesNo(rs['retrieveUntilNoMoreNewData'])}`,
    `  Get all new data request by request:  ${yesNo(rs['getAllNewDataRequestByRequest'])}`,
    `  Delta init without data:              ${yesNo(rs['deltaInitWithoutData'])}`,
    `  Only retrieve last request:           ${yesNo(rs['onlyRetrieveLastRequest'])}`,
    `  Only get delta once:                  ${yesNo(rs['onlyGetDeltaOnce'])}`,
    '',
    `── Execution ──`,
    `  Processing mode:         ${ex['processingMode'] ?? ''}`,
    `  SAP HANA execution:      ${yesNo(info.hanaExecution['selected'])}${info.hanaExecution['allowed'] === 'true' ? ' (allowed)' : ''}`,
    `  Technical request status: ${ex['technicalRequestStatus'] === 'X' ? 'red' : 'green'}`,
    `  Overall request status:  ${ex['overallStatusOfRequest'] === 'M' ? 'manual' : 'automatic'}`,
    `  Repeat red requests in process chain: ${yesNo(ex['automaticallyRepeatRedRequestsInProcessChain'])}`,
    '',
    `── Error Handling ──`,
    `  Request handling:        ${pickLiteral(REQUEST_HANDLING_LITERAL, eh['requestHandling'])}`,
    `  Errors per package:      ${eh['numberOfErrorsPerPackage'] ?? '0'}`,
    `  Track records:           ${yesNo(eh['trackRecords'])}`,
    '',
    `── Runtime / Batch Manager ──`,
    `  Level of detail:         ${pickLiteral(LEVEL_OF_DETAIL_LITERAL, info.levelOfDetail)}`,
    `  Parallel processes:      ${info.batchManager['parallelProcesses'] ?? ''}`,
    `  Batch class:             ${pickLiteral(BATCH_CLASS_LITERAL, info.batchManager['batchClass'])}`,
    `  Server type:             ${pickLiteral(SERVER_TYPE_LITERAL, info.batchManager['serverType'])}${serverName ? ` (${serverName})` : ''}`,
    '',
    `── Filter Fields (${info.filterFields.length}) ──`,
  ];
}

function dtpSelectionLine(s: DtpFilterSelection): string {
  const sign = s.excluding ? 'E' : 'I';
  const val = s.low === '' ? "'' (BW initial value)" : `"${s.low}"`;
  const range = s.high === '' ? '' : ` .. "${s.high}"`;
  return `    → [${sign}] ${s.operator} ${val}${range}`;
}

function dtpFilterFieldLines(filterFields: DtpFilterField[]): string[] {
  if (filterFields.length === 0) return ['  (no filter fields)'];
  const lines: string[] = [];
  for (const f of filterFields) {
    lines.push(`  [${f.selected ? 'selected' : 'inactive'}] ${f.name} (${f.dtaName})`);
    for (const s of f.selections) lines.push(dtpSelectionLine(s));
    if (f.hasRoutine) {
      lines.push(`    → Routine (${f.routineCode.length} lines):`);
      for (const codeLine of f.routineCode) {
        lines.push(`       ${codeLine}`);
      }
    }
    if (!f.hasRoutine && f.selections.length === 0) {
      lines.push('    → (no selection / no routine)');
    }
  }
  return lines;
}

function dtpSemanticGroupLines(fields: DtpInfo['semanticGroupFields']): string[] {
  const sgSelected = fields.filter((f) => f.isKey);
  const sgAvailable = fields.filter((f) => !f.isKey);
  const lines = ['', `── Semantic Group (${sgSelected.length} of ${fields.length} selected) ──`];
  if (fields.length === 0) {
    lines.push('  (no semantic group available for this DTP)');
    return lines;
  }
  if (sgSelected.length === 0) {
    lines.push('  (no field selected)');
  }
  for (const f of sgSelected) {
    lines.push(`  [key] ${withDescription(f.name, f.description)}`);
  }
  if (sgAvailable.length > 0) {
    lines.push(`  Available: ${sgAvailable.map((f) => f.name).join(', ')}`);
  }
  return lines;
}

function dtpGlobalRoutineLines(globalRoutineCode: string[]): string[] {
  if (globalRoutineCode.length === 0) return [];
  return ['', '── Global Routine Code ──', ...globalRoutineCode.map((line) => `  ${line}`)];
}

/** An admissible value as shown: flags as on/off, the empty value of other settings as "". */
function admissibleValueLabel(flag: boolean | undefined, v: string): string {
  if (flag) {
    if (v === 'X') return 'on';
    return v === '' ? 'off' : v;
  }
  return v === '' ? '""' : v;
}

function dtpAdmissibleLines(admissible: Map<string, string[]>): string[] {
  if (admissible.size === 0) return [];
  const lines = ['', `── Admissible Settings (what the server allows for this DTP) ──`];
  for (const [attribute, values] of admissible) {
    const def = DTP_ADMISSIBLE_SETTINGS[attribute];
    const shown = values.map((v) => admissibleValueLabel(def?.flag, v));
    const fixed = values.length <= 1 ? ' (fixed)' : '';
    lines.push(`  ${attribute}${def ? ` — ${def.label}` : ''}: ${shown.join(' | ')}${fixed}`);
  }
  return lines;
}

/**
 * bw_get_dtp — read a DTP definition and return a structured summary + raw XML.
 *
 * Flow:
 *   GET /sap/bw/modeling/dtpa/{dtpName}/m?forceCacheUpdate=true
 *   Parse key fields and return readable summary.
 */
export async function bwGetDtp(client: BwClient, dtpName: string, format: 'text' | 'raw' = 'text'): Promise<string> {
  // Fresh session: the shared client's buffer serves the stale inactive shadow
  // after this session touched the DTP (forceCacheUpdate alone does not help there).
  const path = `/sap/bw/modeling/dtpa/${bwSeg(dtpName)}/m`;
  const result = await freshRead(path, MEDIA_TYPES['dtpa']);
  const status = result.headers['object_status'] ?? result.headers['OBJECT_STATUS'] ?? 'unknown';
  if (format === 'raw') return result.body;

  const info = parseDtpXml(result.body, status);

  return [
    ...dtpHeaderLines(info),
    ...dtpSettingsLines(info),
    ...dtpFilterFieldLines(info.filterFields),
    ...dtpSemanticGroupLines(info.semanticGroupFields),
    ...dtpGlobalRoutineLines(info.globalRoutineCode),
    ...dtpAdmissibleLines(info.admissible),
  ].join('\n');
}

// ── DTP lock release ──────────────────────────────────────────────────────────

/**
 * Release the enqueue lock held on a DTP (SM12: RSBKDTP, mode E).
 *
 * The DTP framework keeps an exclusive object lock for the lifetime of the
 * modeling session. bwActivate does not release it for dtpa and client.unlock
 * treats dtpa as no-op, so the lock must be freed with an explicit action=unlock —
 * otherwise the next run or edit on the same DTP hits a lock collision until the
 * entry is deleted manually in SM12. A fresh CSRF token is fetched because the
 * preceding activation nulls the cached one. Throws on an HTTP error so the manual
 * bw_unlock tool can surface it; callers using this in a finally block wrap it with
 * .catch() to keep it best-effort.
 */
export async function bwUnlockDtp(client: BwClient, dtpName: string): Promise<void> {
  const dtpLower = dtpName.toLowerCase();
  const csrf = await client.getCsrfToken();
  await client.rawPost(
    `/sap/bw/modeling/dtpa/${bwSeg(dtpLower)}?action=unlock`,
    '',
    {
      'Content-Type': MEDIA_TYPES['dtpa'],
      'Accept': MEDIA_TYPES['dtpa'],
      'x-csrf-token': csrf,
    }
  );
}

// ── DTP filter selections ─────────────────────────────────────────────────────

/**
 * One selection line of a DTP filter field, modelled on the ABAP range vocabulary:
 * sign I/E plus an operator and one or two bounds.
 *
 * The operator names are the ones the server itself publishes per field in the
 * <operators> elements of the DTP document — EQ/BT/CP of a RANGE table map to
 * Equal/Between/ContainsPattern. See payloads/dtp_filter_selections.md.
 */
export interface DtpFilterSelectionInput {
  operator?: string;
  sign?: 'I' | 'E';
  low: string;
  high?: string;
}

interface FieldOperator {
  operator: string;
  including: boolean;
  excluding: boolean;
}

/**
 * Escape a value for an XML attribute. Filter values and their descriptions reach the
 * server verbatim, so an unescaped `&` fails the PUT with HTTP 500 and no usable message.
 */
function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Field names carry regex metacharacters, e.g. the /BIC/ prefix of custom fields. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function fieldBlockRegExp(fieldName: string): RegExp {
  const escaped = escapeRegExp(fieldName);
  return new RegExp(
    String.raw`<fields\b[^>]*\sname="${escaped}"[^>]*(?:/>|>[\s\S]*?</fields>)`
  );
}

/**
 * Locate the <fields> block of one filter field. A field name that matches nothing must be
 * an error, not a no-op: the whole write is a patch on the document, so an unmatched name
 * produces a PUT that succeeds and changes nothing — indistinguishable from success for the
 * caller.
 */
function extractFieldBlock(xml: string, fieldName: string, dtpName: string): { regex: RegExp; block: string } {
  const regex = fieldBlockRegExp(fieldName);
  const block = xml.match(regex)?.[0];
  if (!block) {
    const available = [...xml.matchAll(/<fields\b[^>]*\sname="([^"]*)"/g)].map((m) => m[1]);
    throw new Error(
      `Filter field '${fieldName}' does not exist in DTP '${dtpName}'. ` +
      (available.length > 0
        ? `Available filter fields: ${available.join(', ')}.`
        : `This DTP has no filter fields.`) +
      ` Use bw_get_dtp to see the exact field names.`
    );
  }
  return { regex, block };
}

/** Operators the server accepts for this field, with the allowed signs. */
function parseFieldOperators(fieldBlock: string): FieldOperator[] {
  return [...fieldBlock.matchAll(/<operators\b([^>]*)\/>/g)].map((m) => ({
    operator: (/\boperator="([^"]*)"/.exec(m[1]))?.[1] ?? '',
    including: /\bincluding="true"/.test(m[1]),
    excluding: /\bexcluding="true"/.test(m[1]),
  }));
}

function assertOperatorPublished(operator: string, excluding: boolean, operators: FieldOperator[], fieldName: string): void {
  const match = operators.find((o) => o.operator === operator);
  if (!match) {
    throw new Error(
      `Operator '${operator}' is not supported for filter field '${fieldName}'. ` +
      `Supported: ${operators.map((o) => o.operator).join(', ')}.`
    );
  }
  if (excluding && !match.excluding) {
    throw new Error(
      `Operator '${operator}' cannot be used excluding (sign 'E') on filter field '${fieldName}'. ` +
      `Excluding is available for: ${operators.filter((o) => o.excluding).map((o) => o.operator).join(', ') || 'none'}.`
    );
  }
  if (!excluding && !match.including) {
    throw new Error(
      `Operator '${operator}' cannot be used including (sign 'I') on filter field '${fieldName}'.`
    );
  }
}

/** Structural rules on low/high, which do not depend on the field. */
function assertSelectionBounds(operator: string, low: string, high: string, fieldName: string): void {
  if (operator === 'Between') {
    if (low === '' || high === '') {
      throw new Error(`Operator 'Between' on filter field '${fieldName}' requires both low and high.`);
    }
  } else if (high !== '') {
    throw new Error(
      `Only operator 'Between' takes a high value — field '${fieldName}' uses '${operator}'.`
    );
  } else if (low === '' && operator !== 'Equal' && operator !== 'NotEqual') {
    // The empty string is the selection on the BW initial value; only the equality
    // operators express it.
    throw new Error(
      `An empty low value (BW initial value) is only valid with 'Equal' or 'NotEqual' — ` +
      `field '${fieldName}' uses '${operator}'.`
    );
  }
}

/**
 * Validate one selection against the operators the field publishes. Validating against the
 * document instead of a compiled-in enum keeps the tool honest when a field offers fewer
 * operators (the comparison operators are including-only on every field seen so far).
 */
function validateSelection(
  sel: DtpFilterSelectionInput,
  operators: FieldOperator[],
  fieldName: string
): { operator: string; excluding: boolean; low: string; high?: string } {
  const operator = sel.operator ?? 'Equal';
  const sign = sel.sign ?? 'I';
  if (sign !== 'I' && sign !== 'E') {
    throw new Error(`Invalid sign '${sign}' on field '${fieldName}' — use 'I' (include) or 'E' (exclude).`);
  }
  const excluding = sign === 'E';

  // Fields without a published operator list are not validated — only the structural rules
  // below apply, which do not depend on the field.
  if (operators.length > 0) assertOperatorPublished(operator, excluding, operators, fieldName);

  const high = sel.high ?? '';
  assertSelectionBounds(operator, sel.low, high, fieldName);

  return { operator, excluding, low: sel.low, high: operator === 'Between' ? high : undefined };
}

/**
 * Serialize selections in the form a GET returns: explicit excluding attribute, one
 * <selection> per value, <low>/<high> carrying value and description. An empty low is a
 * self-closing <selection> with no bound — the selection on the BW initial value, which is
 * not the same thing as the literal value '#'.
 */
function buildSelectionsXml(
  selections: { operator: string; excluding: boolean; low: string; high?: string }[]
): string {
  return selections
    .map((s) => {
      const open = `<selection excluding="${s.excluding}" operator="${s.operator}"`;
      if (s.low === '' && s.high === undefined) {
        return `${open}/>`;
      }
      const bounds = [`        <low description="${escapeXmlAttr(s.low)}" value="${escapeXmlAttr(s.low)}"/>`];
      if (s.high !== undefined) {
        bounds.push(`        <high description="${escapeXmlAttr(s.high)}" value="${escapeXmlAttr(s.high)}"/>`);
      }
      return `${open}>\n${bounds.join('\n')}\n      </selection>`;
    })
    .join('\n      ');
}

/** Split a <fields> block into its open tag and its body (self-closing blocks have none). */
function splitFieldBlock(block: string): { openAttrs: string; body: string } {
  const selfClosing = /^<fields\b([^>]*?)\/>$/.exec(block);
  if (selfClosing) {
    return { openAttrs: selfClosing[1].replace(/\s+$/, ''), body: '' };
  }
  const m = /^<fields\b([^>]*)>([\s\S]*)<\/fields>$/.exec(block);
  if (!m) {
    throw new Error(`Unexpected <fields> serialization: ${block.slice(0, 120)}`);
  }
  return { openAttrs: m[1], body: m[2] };
}

/** Existing routine element of a field, or an empty <routine/> when it has none. */
function extractRoutineElement(body: string): { routine: string; rest: string } {
  const withCode = /<routine\b[^>]*>[\s\S]*?<\/routine>/.exec(body);
  if (withCode) {
    return { routine: withCode[0], rest: body.replace(withCode[0], '') };
  }
  const empty = /<routine\s*\/>/.exec(body);
  if (empty) {
    return { routine: '<routine/>', rest: body.replace(empty[0], '') };
  }
  return { routine: '<routine/>', rest: body };
}

function stripSelections(body: string): string {
  return body
    .replaceAll(/<selection\b[^>]*\/>\s*/g, '')
    .replaceAll(/<selection\b[^>]*>[\s\S]*?<\/selection>\s*/g, '');
}

function setSelectedAttr(openAttrs: string, selected: boolean): string {
  const withoutSelected = openAttrs.replace(/\s+selected="[^"]*"/, '');
  return selected ? `${withoutSelected} selected="true"` : withoutSelected;
}

/**
 * Replace the value selections of one filter field with the given set (replace semantics —
 * a single call carries the complete selection of that field).
 *
 * The /m deserializer is sequence-sensitive: <routine> first, then the selections, then
 * <infoObject> (InfoObject-based fields only) and <operators>. An existing routine is kept
 * untouched, so values and a filter routine can coexist on the same field, which is what the
 * server itself serializes.
 */
export function applyDtpFilterSelections(
  xml: string,
  fieldName: string,
  selections: DtpFilterSelectionInput[],
  dtpName: string
): string {
  const { regex, block } = extractFieldBlock(xml, fieldName, dtpName);
  const operators = parseFieldOperators(block);
  const validated = selections.map((s) => validateSelection(s, operators, fieldName));

  const { openAttrs, body } = splitFieldBlock(block);
  const { routine, rest } = extractRoutineElement(stripSelections(body));
  const selectionsXml = validated.length > 0 ? `\n      ${buildSelectionsXml(validated)}` : '';
  const newBlock =
    `<fields${setSelectedAttr(openAttrs, true)}>\n      ${routine}${selectionsXml}` +
    `${rest.replace(/^\s*/, '\n      ')}</fields>`;

  // Replacer function, not a plain string: field descriptions and values may contain '$'.
  return xml.replace(regex, () => newBlock);
}

/**
 * Drop the value selections of one filter field. The field is deselected as well unless it
 * carries a filter routine — the routine, not the value list, is then the active filter.
 */
export function clearDtpFilterField(xml: string, fieldName: string, dtpName: string): string {
  const { regex, block } = extractFieldBlock(xml, fieldName, dtpName);
  const { openAttrs, body } = splitFieldBlock(block);
  const hasRoutineCode = /<routine\b[^>]*>[\s\S]*?<\/routine>/.test(body);
  const cleanedBody = stripSelections(body);
  const newBlock = body === ''
    ? `<fields${setSelectedAttr(openAttrs, hasRoutineCode)}/>`
    : `<fields${setSelectedAttr(openAttrs, hasRoutineCode)}>${cleanedBody}</fields>`;
  return xml.replace(regex, () => newBlock);
}

/**
 * Resolve the two ways of expressing a filter into one selection list: filter_value for the
 * common case (one or more Equal values, one sign for all of them) and filter_selections for
 * the full range vocabulary. Passing both is an error rather than a silent precedence rule.
 */
export function resolveFilterSelections(args: {
  filter_field?: string;
  filter_value?: string;
  filter_excluding?: boolean;
  filter_selections?: DtpFilterSelectionInput[];
}): DtpFilterSelectionInput[] | undefined {
  const hasValue = args.filter_value !== undefined;
  const hasSelections = args.filter_selections !== undefined && args.filter_selections.length > 0;

  if (hasValue && hasSelections) {
    throw new Error(
      'filter_value and filter_selections are mutually exclusive — use filter_selections for ' +
      'operators, ranges or mixed signs, filter_value for a plain list of Equal values.'
    );
  }
  if ((hasValue || hasSelections) && !args.filter_field) {
    throw new Error('filter_value / filter_selections require filter_field.');
  }
  if (args.filter_field && !hasValue && !hasSelections) {
    throw new Error(
      `filter_field '${args.filter_field}' was given without filter_value or filter_selections. ` +
      'To remove a filter, use filter_clear_fields.'
    );
  }
  if (hasSelections && args.filter_excluding !== undefined) {
    throw new Error(
      'filter_excluding applies to filter_value only — set the sign per entry in filter_selections.'
    );
  }

  if (hasSelections) {
    return args.filter_selections;
  }
  if (hasValue) {
    const sign = args.filter_excluding ? 'E' : 'I';
    // Preserve the empty string (selection on the BW initial value) — do not filter(Boolean).
    const values = [...new Set(args.filter_value!.split(',').map((v) => v.trim()))];
    return values.map((low) => ({ operator: 'Equal', sign, low } as DtpFilterSelectionInput));
  }
  return undefined;
}

// ── bwCreateDtp ───────────────────────────────────────────────────────────────

/**
 * The transformations a DTP runs through, from the create arguments: either the list
 * trfn_names or the pair trfn_name / trfn_name_2.
 */
export function resolveDtpTransformations(
  args: Pick<CreateDtpArgs, 'trfn_name' | 'trfn_name_2' | 'trfn_names'>,
): string[] {
  const clean = (v: unknown) => (typeof v === 'string' ? v.trim().toUpperCase() : '');
  const single = [clean(args.trfn_name), clean(args.trfn_name_2)].filter(Boolean);
  if (args.trfn_names !== undefined) {
    if (!Array.isArray(args.trfn_names)) {
      throw new Error('trfn_names must be a list of transformation names.');
    }
    const list = args.trfn_names.map(clean).filter(Boolean);
    if (list.length === 0) throw new Error('trfn_names is empty — pass every transformation on the path.');
    if (single.length > 0 && single.join(',') !== list.join(',')) {
      throw new Error('Pass the transformations either as trfn_names or as trfn_name / trfn_name_2, not both.');
    }
    if (new Set(list).size !== list.length) throw new Error('trfn_names lists a transformation twice.');
    return list;
  }
  if (!clean(args.trfn_name)) {
    throw new Error('No transformation given — pass trfn_names (every transformation on the path) or trfn_name.');
  }
  if (new Set(single).size !== single.length) throw new Error('trfn_name and trfn_name_2 are the same transformation.');
  return single;
}

const isDataSourceType = (type: string) => /^(RSDS|DTASRC)$/i.test(type.trim());

// A DataSource end is the name in a fixed 30-character field followed by the source system;
// a name that fills the field leaves no blank to split at, so it is split by position.
function splitEnd(name: string, type: string): { key: string; system: string } {
  if (isDataSourceType(type)) {
    return { key: name.slice(0, 30).trim().toUpperCase(), system: name.slice(30).trim().toUpperCase() };
  }
  return { key: name.trim().split(/\s+/)[0]?.toUpperCase() ?? '', system: '' };
}

const chainKey = (name: string, type = '') => splitEnd(name, type).key;

/**
 * Put the transformations of a DTP into path order, source first, and verify that they lead
 * from the DTP source to the DTP target without a gap. The server answers an incomplete path
 * with an HTTP 500 that names no cause, so the gap is named here instead.
 */
export function orderTransformationChain(
  ends: TransformationEnds[],
  sourceName: string,
  targetName: string,
  sourceSystem?: string,
): string[] {
  const label = (name: string, type: string) => {
    const { key, system } = splitEnd(name, type);
    return system ? `${key} (source system ${system})` : key;
  };
  const show = (e: TransformationEnds) =>
    `${e.name}: ${e.sourceType} ${label(e.sourceName, e.sourceType)} -> ${e.targetType} ${label(e.targetName, e.targetType)}`;
  const wantedSystem = sourceSystem?.trim().toUpperCase() ?? '';
  const startsAtSource = (e: TransformationEnds) => {
    const { key, system } = splitEnd(e.sourceName, e.sourceType);
    return key === chainKey(sourceName) && (!wantedSystem || !system || system === wantedSystem);
  };
  const listing = ends.map((e) => `  ${show(e)}`).join('\n');
  const hint =
    'Pass every transformation on the path as trfn_names; trace the path with bw_xref on the target or ' +
    'bw_get_transformation.';

  const remaining = [...ends];
  const ordered: TransformationEnds[] = [];
  let at = chainKey(sourceName);
  let atLabel = `the DTP source ${at}${wantedSystem ? ` (source system ${wantedSystem})` : ''}`;
  while (remaining.length > 0) {
    const next = remaining.filter((e) =>
      ordered.length === 0 ? startsAtSource(e) : chainKey(e.sourceName, e.sourceType) === at,
    );
    if (next.length !== 1) {
      throw new Error(
        `The transformations do not form a path from ${chainKey(sourceName)} to ${chainKey(targetName)}: ` +
          (next.length === 0
            ? `none of the remaining transformations starts at ${atLabel}.`
            : `${next.length} transformations start at ${atLabel}.`) +
          `\n${listing}\n${hint}`,
      );
    }
    const step = next[0];
    ordered.push(step);
    remaining.splice(remaining.indexOf(step), 1);
    at = chainKey(step.targetName, step.targetType);
    atLabel = `${step.targetType} ${at}`;
  }
  if (at !== chainKey(targetName)) {
    throw new Error(
      `The transformations end at ${atLabel}, not at the DTP target ${chainKey(targetName)}: ` +
        `a transformation from ${at} onward is missing.\n${listing}\n${hint}`,
    );
  }
  return ordered.map((e) => e.name);
}

export interface CreateDtpArgs {
  trfn_name?: string;
  trfn_name_2?: string;
  trfn_names?: string[];
  source_name: string;
  source_type: string;
  source_system?: string;
  target_name: string;
  target_type: string;
  target_object_subtype?: string;
  description?: string;
  package?: string;
  filter_field?: string;
  filter_value?: string;
  filter_excluding?: boolean;
  filter_selections?: DtpFilterSelectionInput[];
}

/**
 * Source element attributes. For ADSO/TRCS sources tlogo and type coincide and the name is
 * passed through. For a DataSource source (source_type "RSDS") tlogo and type differ
 * (tlogo "RSDS", type "DTASRC") and the name is the RSDS compound key.
 */
function dtpSourceAttrs(srcType: string, srcName: string, sourceSystem: string | undefined): { tlogo: string; type: string; name: string } {
  if (srcType !== 'RSDS') return { tlogo: srcType, type: srcType, name: srcName };
  if (!sourceSystem) {
    throw new Error(
      'source_type "RSDS" (DataSource source) requires source_system to build the ' +
      'RSDS compound source name.'
    );
  }
  // RSDS compound key: DataSource name left-justified in a 30-char field, then the
  // source system name appended with no trailing padding (total length 40).
  return { tlogo: 'RSDS', type: 'DTASRC', name: srcName.padEnd(30, ' ') + sourceSystem.toUpperCase() };
}

/**
 * Target element attributes. For ADSO/TRCS targets tlogo and type coincide. For an
 * InfoObject target (target_type "IOBJ") they differ: tlogo "IOBJ" (object kind) but the
 * type carries the loaded sub-object role — the same tlogo != type pattern as the RSDS
 * source. The role is selected by target_object_subtype: ATTR → IOBJA (attributes, default),
 * TEXT → IOBJT (texts), HIER → IOBJH (hierarchies). The type code must match the sub-object
 * fed by the transformation chain, otherwise the server rejects the create with
 * SADT_RESOURCE 006 (verified against the GUI reference trace: <target ... type="IOBJT"/>).
 */
function dtpTargetAttrs(tgtType: string, targetObjectSubtype: string | undefined): { tlogo: string; type: string } {
  if (tgtType !== 'IOBJ') return { tlogo: tgtType, type: tgtType };
  const subtype = (targetObjectSubtype ?? 'ATTR').toUpperCase();
  const IOBJ_SUBTYPE_TO_TYPE: Record<string, string> = {
    ATTR: 'IOBJA',
    TEXT: 'IOBJT',
    HIER: 'IOBJH',
  };
  const typeCode = IOBJ_SUBTYPE_TO_TYPE[subtype];
  if (!typeCode) {
    throw new Error(
      `Invalid target_object_subtype "${targetObjectSubtype}" for an InfoObject target. ` +
      `Valid values: ATTR (attributes, default), TEXT (texts), HIER (hierarchies).`
    );
  }
  return { tlogo: 'IOBJ', type: typeCode };
}

/**
 * The transformations of the new DTP in path order. Resolved before generateDtpId so a gap in
 * the path fails before any object exists. Not checked for a query source: the transformation
 * names it by its element id.
 */
async function resolveTransformationPath(args: CreateDtpArgs, srcType: string, srcName: string, tgtName: string): Promise<string[]> {
  const trfnNames = resolveDtpTransformations(args);
  if (srcType === 'ELEM') return trfnNames;
  let ends: TransformationEnds[] | undefined;
  try {
    ends = await Promise.all(trfnNames.map((t) => readTransformationEnds(t)));
  } catch {
    // A transformation that cannot be read is left to the server to judge.
  }
  if (!ends) return trfnNames;
  return orderTransformationChain(ends, srcName, tgtName, srcType === 'RSDS' ? args.source_system : undefined);
}

/** Set description and filter of a just created DTP: Lock → GET → PUT → unlock. */
async function updateCreatedDtp(
  client: BwClient,
  dtpName: string,
  dtpLower: string,
  desc: string,
  filterField: string | undefined,
  filterSelections: DtpFilterSelectionInput[] | undefined
): Promise<void> {
  const descLockCsrf = await client.getCsrfToken();
  const descLockResponse = await client.rawPost(
    `/sap/bw/modeling/dtpa/${bwSeg(dtpLower)}?action=lock`,
    '',
    {
      'Accept': MEDIA_TYPES['dtpa'],
      'x-csrf-token': descLockCsrf,
    }
  );
  const descLockHandle = (/<LOCK_HANDLE>([^<]+)<\/LOCK_HANDLE>/.exec(descLockResponse.body))?.[1] ?? '';
  if (!descLockHandle) {
    throw new Error(`No <LOCK_HANDLE> in description/filter lock response:\n${descLockResponse.body}`);
  }

  // GET DTP XML (fresh client) — read timestamp
  const descGetClient = createClientFromEnv();
  const descGetResponse = await descGetClient.get(`/sap/bw/modeling/dtpa/${bwSeg(dtpLower)}/m`, MEDIA_TYPES['dtpa']);
  const descTimestamp = descGetResponse.headers['timestamp'] ?? '';

  let descXml = descGetResponse.body;

  // Update description attribute if provided
  if (desc) {
    descXml = descXml.replace(
      /(<dtpa:dataTransferProcess\b[^>]*\bdescription=)"[^"]*"/,
      `$1"${desc}"`
    );
  }

  // Inject filter if provided
  if (filterSelections) {
    descXml = applyDtpFilterSelections(descXml, filterField!, filterSelections, dtpName);
  }

  // PUT with fresh client
  const descPutClient = createClientFromEnv();
  await descPutClient.put('dtpa', dtpName, descLockHandle, descXml, descTimestamp);

  // Unlock
  const descUnlockCsrf = await client.getCsrfToken();
  await client.rawPost(
    `/sap/bw/modeling/dtpa/${bwSeg(dtpLower)}?action=unlock`,
    '',
    {
      'Content-Type': MEDIA_TYPES['dtpa'],
      'Accept': MEDIA_TYPES['dtpa'],
      'x-csrf-token': descUnlockCsrf,
    }
  );
}

/**
 * bw_create_dtp — create a new DTP for an existing Transformation, then activate it.
 *
 * Flow:
 *   1. POST generateDtpId → DTP name from Location header
 *   2. Lock with activity_context: CREA (rawPost on lockClient = passed-in client)
 *   3. POST minimal XML with fresh createClientFromEnv() (session isolation)
 *   4. Explicit unlock (rawPost on lockClient)
 *   5a. If filter_field: Lock (new client) → GET (fresh) → PUT (fresh) → bwActivate
 *   5b. If no filter: bwActivate with empty lockHandle
 */
export async function bwCreateDtp(
  client: BwClient,
  args: CreateDtpArgs
): Promise<string> {
  const srcName    = args.source_name.toUpperCase();
  const srcType    = args.source_type.toUpperCase();
  const tgtName    = args.target_name.toUpperCase();
  const tgtType    = args.target_type.toUpperCase();
  const desc       = args.description ?? '';
  const pkg        = args.package ?? '$TMP';
  // Resolved before the create so an invalid filter fails before any object exists.
  const filterSelections = resolveFilterSelections(args);

  const { tlogo: sourceTlogo, type: sourceTypeAttr, name: sourceNameAttr } = dtpSourceAttrs(srcType, srcName, args.source_system);
  const { tlogo: targetTlogo, type: targetTypeAttr } = dtpTargetAttrs(tgtType, args.target_object_subtype);

  const trfnNames = await resolveTransformationPath(args, srcType, srcName, tgtName);
  const overviewObjects = trfnNames
    .map((t) => `    <object xsi:type="Dtpa:DTPObject" name="${t}" tlogo="TRFN"/>`)
    .join('\n');

  const language     = process.env.BW_LANGUAGE ?? 'DE';
  const masterSystem = await resolveMasterSystem(client);
  const responsible  = await resolveLogonUser(client);

  // Step 1: Generate DTP name via POST generateDtpId — DTP name is in Location header
  const csrfToken = await client.getCsrfToken();
  const genResponse = await client.rawPost(
    '/sap/bw/modeling/dtpa/generateDtpId',
    '',
    {
      'Accept': MEDIA_TYPES['dtpa'],
      'Content-Type': MEDIA_TYPES['dtpa'],
      'x-csrf-token': csrfToken,
    }
  );
  const location = genResponse.headers['location'] ?? genResponse.headers['Location'] ?? '';
  if (!location) {
    throw new Error(`generateDtpId returned no Location header. Response: ${JSON.stringify(genResponse.headers)}`);
  }
  const dtpName  = location.split('/').pop()!.toUpperCase();
  const dtpLower = dtpName.toLowerCase();

  // Step 2: Lock with CREA
  const csrfToken2 = await client.getCsrfToken();
  const lockResponse = await client.rawPost(
    `/sap/bw/modeling/dtpa/${bwSeg(dtpLower)}?action=lock`,
    '',
    {
      'activity_context': 'CREA',
      'Accept': MEDIA_TYPES['dtpa'],
      'x-csrf-token': csrfToken2,
    }
  );
  const lockHandle = (/<LOCK_HANDLE>([^<]+)<\/LOCK_HANDLE>/.exec(lockResponse.body))?.[1] ?? '';
  if (!lockHandle) {
    throw new Error(`No <LOCK_HANDLE> in CREA lock response:\n${lockResponse.body}`);
  }

  // The CREA lock (and the description/filter lock below) hold an enqueue
  // (SM12: RSBKDTP) that must be released even if a later step throws; the finally
  // block frees it so a failed create does not leave the DTP locked.
  try {
    // Step 3: POST minimal XML — fresh session (same isolation as bwCreateTransformation)
    const postBody = `<?xml version="1.0" encoding="UTF-8"?>
<Dtpa:dataTransferProcess
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xmlns:Dtpa="http://www.sap.com/bw/modeling/DataTransferProcess.ecore"
  xmlns:adtcore="http://www.sap.com/adt/core"
  description="${desc}"
  name="${dtpName}">
  <generalInformation>
    <tlogoProperties
      adtcore:language="${language}"
      adtcore:name="${dtpName}"
      adtcore:type="DTPA"
      adtcore:masterLanguage="${language}"
      adtcore:masterSystem="${masterSystem}"
      adtcore:responsible="${responsible}"/>
  </generalInformation>
  <overview>
${overviewObjects}
  </overview>
  <source name="${sourceNameAttr}" tlogo="${sourceTlogo}" type="${sourceTypeAttr}"/>
  <target name="${tgtName}" tlogo="${targetTlogo}" type="${targetTypeAttr}"/>
</Dtpa:dataTransferProcess>`;

    const createClient = createClientFromEnv();
    const createCsrf = await createClient.getCsrfToken();
    await createClient.rawPost(
      `/sap/bw/modeling/dtpa/${bwSeg(dtpLower)}?lockHandle=${lockHandle}`,
      postBody,
      {
        'Development-Class': pkg,
        'Content-Type': MEDIA_TYPES['dtpa'],
        'Accept': MEDIA_TYPES['dtpa'],
        'x-csrf-token': createCsrf,
      }
    );

    // Step 4: Explicit unlock
    const csrfToken3 = await client.getCsrfToken();
    await client.rawPost(
      `/sap/bw/modeling/dtpa/${bwSeg(dtpLower)}?action=unlock`,
      '',
      {
        'Content-Type': MEDIA_TYPES['dtpa'],
        'Accept': MEDIA_TYPES['dtpa'],
        'x-csrf-token': csrfToken3,
      }
    );

    // Step 4b: If description or filter provided, update via Lock → GET → PUT → unlock
    if (desc || filterSelections) {
      await updateCreatedDtp(client, dtpName, dtpLower, desc, args.filter_field, filterSelections);
    }

    // Step 5: Activate
    await bwActivate(client, 'dtpa', dtpName, '');

    return JSON.stringify({
      success: true,
      dtp_name: dtpName,
      transformation: trfnNames[0],
      transformations: trfnNames,
      source: { type: srcType, name: srcName },
      target: { type: tgtType, name: tgtName },
      package: pkg,
      message: `DTP '${dtpName}' created and activated successfully.`,
    });
  } finally {
    // Best-effort release of the DTP enqueue lock — the happy path already unlocks,
    // so this typically no-ops; on an error path it frees a leaked lock.
    await bwUnlockDtp(client, dtpLower).catch(() => {/* lock may already be released */});
  }
}

// ── bwRunDtp ──────────────────────────────────────────────────────────────────

/**
 * bw_run_dtp — start (execute) a DTP run.
 *
 * Single POST to /sap/bw/modeling/dtpa/executerun with a minimal <executeRun> body naming the
 * DTP. The server responds 201 Created with a Location header whose last path segment is the new
 * request id.
 *
 * Runs in a fresh session (createClientFromEnv()) — like the DTP-activation path — because the
 * executerun touches the DTP and its transformation and the shared module-level client can hold a
 * stale session buffer; a fresh session also avoids concurrency collisions across runs.
 *
 * The returned request id is a timestamp-based executerun id. It is returned for information only:
 * it is not verified to match the request TSN used by bw_get_request, so load status is monitored
 * via bw_list_requests (by target InfoProvider) and bw_get_request.
 */
export async function bwRunDtp(dtpName: string): Promise<string> {
  const dtpUpper = dtpName.toUpperCase();

  const runClient = createClientFromEnv();
  const csrfToken = await runClient.getCsrfToken();

  const body = `<?xml version="1.0" encoding="UTF-8"?><executeRun dataTransferProcess="${dtpUpper}"></executeRun>`;
  const response = await runClient.rawPost(
    '/sap/bw/modeling/dtpa/executerun',
    body,
    {
      'Accept': MEDIA_TYPES['dtpa'],
      'Content-Type': MEDIA_TYPES['dtpa'],
      'x-csrf-token': csrfToken,
    }
  );

  const location = response.headers['location'] ?? response.headers['Location'] ?? '';
  if (!location) {
    throw new Error(
      `executerun returned no Location header. Response headers: ${JSON.stringify(response.headers)}`
    );
  }
  const requestId = location.split('/').filter(Boolean).pop() ?? '';

  // A delta DTP whose source has no new request opens no request at all; the backend then
  // answers with a Location whose request id is all zeros.
  if (/^0+$/.test(requestId)) {
    return JSON.stringify({
      success: true,
      dtp_name: dtpUpper,
      request_id: null,
      no_new_data: true,
      message:
        `DTP ${dtpUpper} ran but loaded nothing: the source holds no new data for this DTP, so no request was created ` +
        `(a delta DTP only picks up source requests it has not transferred yet). Nothing to monitor.`,
    });
  }

  return JSON.stringify({
    success: true,
    dtp_name: dtpUpper,
    request_id: requestId,
    message:
      `DTP run started for ${dtpUpper} (request id ${requestId}). ` +
      `Monitor load status via bw_list_requests (by target InfoProvider) and bw_get_request.`,
  });
}

// ── bwUpdateDtp ───────────────────────────────────────────────────────────────

export interface UpdateDtpArgs {
  dtp_name: string;
  description?: string;
  filter_field?: string;
  filter_value?: string;
  filter_excluding?: boolean;
  filter_selections?: DtpFilterSelectionInput[];
  filter_clear_fields?: string;
  extraction_mode?: 'full' | 'delta';
  semantic_group_fields?: string;
  package_size?: number;
  parallel_extraction?: boolean;
  technical_request_status?: 'green' | 'red';
  overall_request_status?: 'automatic' | 'manual';
  repeat_red_requests_in_process_chain?: boolean;
  extract_all_green_requests?: boolean;
  retrieve_until_no_more_new_data?: boolean;
  get_all_new_data_request_by_request?: boolean;
  delta_init_without_data?: boolean;
  only_retrieve_last_request?: boolean;
  only_get_delta_once?: boolean;
  request_handling?: 'cancel_no_track' | 'cancel_track_first' | 'red_write_error_stack' | 'green_write_error_stack';
  number_of_errors_per_package?: number;
  track_records?: boolean;
  hana_execution?: boolean;
  level_of_detail?: 'package' | 'erroneous_records' | 'record';
  parallel_processes?: number;
  batch_class?: 'high' | 'medium' | 'low';
  server_type?: 'servers' | 'group' | 'host';
  server_name?: string;
  transport?: string;
  transport_lock_holder?: string;
}

const REQUEST_HANDLING_LITERAL: Record<NonNullable<UpdateDtpArgs['request_handling']>, string> = {
  cancel_track_first: '_',
  cancel_no_track: '0',
  red_write_error_stack: '1',
  green_write_error_stack: '2',
};
const LEVEL_OF_DETAIL_LITERAL: Record<NonNullable<UpdateDtpArgs['level_of_detail']>, string> = {
  package: '0',
  erroneous_records: '1',
  record: '2',
};
const BATCH_CLASS_LITERAL: Record<NonNullable<UpdateDtpArgs['batch_class']>, string> = { high: 'A', medium: 'B', low: 'C' };
const SERVER_TYPE_LITERAL: Record<NonNullable<UpdateDtpArgs['server_type']>, string> = { servers: 'S', group: 'G', host: 'H' };

/** Set or add one attribute on the first tag of the given element name. */
function setElementAttr(xml: string, element: string, attr: string, value: string, dtpName: string): string {
  const re = new RegExp(String.raw`<${element}\b([^>]*?)(\s*/?>)`);
  const m = xml.match(re);
  if (!m) throw new Error(`DTP '${dtpName}' has no <${element}> element; this setting is not available here.`);
  const attrs = m[1];
  const attrRe = new RegExp(String.raw`\b${attr}="[^"]*"`);
  const newAttrs = attrRe.test(attrs) ? attrs.replace(attrRe, `${attr}="${value}"`) : `${attrs} ${attr}="${value}"`;
  return xml.replace(re, () => `<${element}${newAttrs}${m[2]}`);
}

function elementAttr(xml: string, element: string, attr: string): string | undefined {
  const tag = (new RegExp(String.raw`<${element}\b[^>]*>`).exec(xml))?.[0] ?? '';
  return (new RegExp(String.raw`\b${attr}="([^"]*)"`).exec(tag))?.[1];
}

function assertRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got ${value}.`);
  }
}

/** State threaded through the steps of applyDtpExecutionSettings. */
interface DtpSettingsContext {
  xml: string;
  applied: string[];
  args: UpdateDtpArgs;
  admissible: Map<string, string[]>;
  dtpName: string;
}

const flagValue = (b: boolean) => (b ? 'X' : '');

function setDtpAttr(ctx: DtpSettingsContext, element: string, attr: string, value: string): void {
  ctx.xml = setElementAttr(ctx.xml, element, attr, value, ctx.dtpName);
}

function applyExtractionAndExecution(ctx: DtpSettingsContext): void {
  const { args, admissible, applied } = ctx;
  if (args.package_size !== undefined) {
    assertRange('package_size', args.package_size, 1, 2147483647);
    setDtpAttr(ctx, 'extractionSettings', 'packageSize', String(args.package_size));
    applied.push(`package size ${args.package_size}`);
  }
  if (args.parallel_extraction !== undefined) {
    assertAdmissible(admissible, 'PAR_X', flagValue(args.parallel_extraction), `parallel_extraction ${args.parallel_extraction}`);
    setDtpAttr(ctx, 'extractionSettings', 'parallelExtraction', String(args.parallel_extraction));
    applied.push(`parallel extraction ${args.parallel_extraction}`);
  }
  if (args.technical_request_status !== undefined) {
    setDtpAttr(ctx, 'execution', 'technicalRequestStatus', args.technical_request_status === 'red' ? 'X' : '_');
    applied.push(`technical request status ${args.technical_request_status}`);
  }
  if (args.overall_request_status !== undefined) {
    const automatic = args.overall_request_status === 'automatic';
    assertAdmissible(admissible, 'AUTOQUALOK', flagValue(automatic), `overall_request_status "${args.overall_request_status}"`);
    if (automatic && /<openHubDestination\b[^>]*\brequestStateSetExternally="true"/.test(ctx.xml)) {
      throw new Error('overall_request_status "automatic" is not possible: the Open Hub Destination sets the request status externally, so it stays "manual".');
    }
    setDtpAttr(ctx, 'execution', 'overallStatusOfRequest', automatic ? 'A' : 'M');
    applied.push(`overall request status ${args.overall_request_status}`);
  }
  if (args.repeat_red_requests_in_process_chain !== undefined) {
    setDtpAttr(ctx, 'execution', 'automaticallyRepeatRedRequestsInProcessChain', String(args.repeat_red_requests_in_process_chain));
    applied.push(`repeat red requests in process chain ${args.repeat_red_requests_in_process_chain}`);
  }
}

/** Request selection: the delta-only flags are greyed out and reset on a full DTP. */
function applyRequestSelection(ctx: DtpSettingsContext): void {
  const requestFlags: Array<[keyof UpdateDtpArgs, string, string, boolean]> = [
    ['extract_all_green_requests', 'IGNORE_QUALOK', 'extractAllGreenRequests', false],
    ['retrieve_until_no_more_new_data', 'FETCHUNTILEOF', 'retrieveUntilNoMoreNewData', false],
    ['get_all_new_data_request_by_request', 'SINGLEREQUEST', 'getAllNewDataRequestByRequest', true],
    ['delta_init_without_data', 'INITSIMU', 'deltaInitWithoutData', true],
    ['only_retrieve_last_request', 'ONLYLASTREQUEST', 'onlyRetrieveLastRequest', false],
    ['only_get_delta_once', 'DELTAONLYONCE', 'onlyGetDeltaOnce', true],
  ];
  const extractionMode = elementAttr(ctx.xml, 'extractionSettings', 'extractionMode');
  for (const [arg, attribute, feature, deltaOnly] of requestFlags) {
    const value = ctx.args[arg] as boolean | undefined;
    if (value === undefined) continue;
    if (deltaOnly && value && extractionMode === 'F') {
      throw new Error(`${arg} is only available on a delta DTP; this DTP extracts in full mode.`);
    }
    assertAdmissible(ctx.admissible, attribute, flagValue(value), `${arg} ${value}`);
    // The server leaves the element out while no flag is set; the model places it before the
    // extraction settings.
    if (!/<requestSelection\b/.test(ctx.xml)) {
      ctx.xml = ctx.xml.replace(/<extractionSettings\b/, '<requestSelection/><extractionSettings');
    }
    setDtpAttr(ctx, 'requestSelection', feature, String(value));
    ctx.applied.push(`${arg.replaceAll('_', ' ')} ${value}`);
  }
}

function applyRequestHandling(ctx: DtpSettingsContext, requestHandling: NonNullable<UpdateDtpArgs['request_handling']>): void {
  const literal = REQUEST_HANDLING_LITERAL[requestHandling];
  const allowed = ctx.admissible.get('ERRORHANDLING');
  if (allowed) {
    const normalized = allowed.map((v) => (v === '' ? '0' : v));
    if (!normalized.includes(literal)) {
      assertAdmissible(new Map([['ERRORHANDLING', normalized]]), 'ERRORHANDLING', literal, `request_handling "${requestHandling}"`);
    }
  }
  setDtpAttr(ctx, 'errorHandling', 'requestHandling', literal);
  ctx.applied.push(`request handling ${requestHandling}`);
}

/** The error count a new request handling defaults to: 100 with an error stack (unless already set), 0 without. */
function defaultErrorsPerPackage(writesErrorStack: boolean, current: number): number {
  if (!writesErrorStack) return 0;
  return current === 0 ? 100 : current;
}

function applyErrorsPerPackage(ctx: DtpSettingsContext, writesErrorStack: boolean): void {
  const { args } = ctx;
  if (args.number_of_errors_per_package !== undefined) {
    if (!writesErrorStack) {
      throw new Error('number_of_errors_per_package applies only when an error stack is written (request_handling "red_write_error_stack" or "green_write_error_stack").');
    }
    assertRange('number_of_errors_per_package', args.number_of_errors_per_package, 0, 2147483647);
    setDtpAttr(ctx, 'errorHandling', 'numberOfErrorsPerPackage', String(args.number_of_errors_per_package));
    ctx.applied.push(`errors per package ${args.number_of_errors_per_package}`);
  } else if (args.request_handling !== undefined) {
    const current = Number(elementAttr(ctx.xml, 'errorHandling', 'numberOfErrorsPerPackage') ?? '0');
    const next = defaultErrorsPerPackage(writesErrorStack, current);
    if (next !== current) {
      setDtpAttr(ctx, 'errorHandling', 'numberOfErrorsPerPackage', String(next));
      ctx.applied.push(`errors per package ${next} (default for this request handling)`);
    }
  }
}

function applyTrackRecords(ctx: DtpSettingsContext, handlingNow: string | undefined): void {
  const { args } = ctx;
  if (args.track_records !== undefined) {
    if (args.track_records && handlingNow !== '0') {
      throw new Error('track_records is only possible with request_handling "cancel_no_track".');
    }
    assertAdmissible(ctx.admissible, 'TRACK_RECORDS', flagValue(args.track_records), `track_records ${args.track_records}`);
    setDtpAttr(ctx, 'errorHandling', 'trackRecords', String(args.track_records));
    ctx.applied.push(`track records ${args.track_records}`);
  } else if (args.request_handling !== undefined && handlingNow !== '0' && elementAttr(ctx.xml, 'errorHandling', 'trackRecords') === 'true') {
    setDtpAttr(ctx, 'errorHandling', 'trackRecords', 'false');
    ctx.applied.push('track records false (not possible with this request handling)');
  }
}

/**
 * Error handling: the error count is 100 by default when an error stack is written and 0
 * otherwise; record tracking is possible only when the request is cancelled without one.
 */
function applyErrorHandling(ctx: DtpSettingsContext): void {
  if (ctx.args.request_handling !== undefined) applyRequestHandling(ctx, ctx.args.request_handling);
  const handlingNow = elementAttr(ctx.xml, 'errorHandling', 'requestHandling');
  const writesErrorStack = handlingNow === '1' || handlingNow === '2';
  applyErrorsPerPackage(ctx, writesErrorStack);
  applyTrackRecords(ctx, handlingNow);
}

/**
 * Runtime: HANA execution is offered only when the server allows it; the level of detail
 * belongs to the temporary storage, which exists only without HANA execution.
 */
function applyRuntime(ctx: DtpSettingsContext): void {
  const { args } = ctx;
  if (args.hana_execution !== undefined) {
    const allowedHana = elementAttr(ctx.xml, 'sapHANAExecution', 'allowed') === 'true' || elementAttr(ctx.xml, 'sapHANAExecution', 'selected') === 'true';
    if (args.hana_execution && !allowedHana) {
      throw new Error('hana_execution is not offered for this DTP (the server does not allow SAP HANA execution here).');
    }
    setDtpAttr(ctx, 'sapHANAExecution', 'selected', String(args.hana_execution));
    ctx.applied.push(`SAP HANA execution ${args.hana_execution}`);
  }
  const hanaSelected = elementAttr(ctx.xml, 'sapHANAExecution', 'selected') === 'true';
  if (args.level_of_detail !== undefined) {
    if (hanaSelected) {
      throw new Error('level_of_detail belongs to the temporary storage, which a DTP with SAP HANA execution does not have.');
    }
    setDtpAttr(ctx, 'runtimeProperties', 'levelOfDetail', LEVEL_OF_DETAIL_LITERAL[args.level_of_detail]);
    ctx.applied.push(`level of detail ${args.level_of_detail}`);
  }
}

function applyBatchManager(ctx: DtpSettingsContext): void {
  const { args, applied } = ctx;
  if (args.parallel_processes !== undefined) {
    assertRange('parallel_processes', args.parallel_processes, 1, 99);
    setDtpAttr(ctx, 'batchManager', 'parallelProcesses', String(args.parallel_processes));
    applied.push(`parallel processes ${args.parallel_processes}`);
  }
  if (args.batch_class !== undefined) {
    setDtpAttr(ctx, 'batchManager', 'batchClass', BATCH_CLASS_LITERAL[args.batch_class]);
    applied.push(`batch class ${args.batch_class}`);
  }
  if (args.server_type !== undefined) {
    setDtpAttr(ctx, 'batchManager', 'serverType', SERVER_TYPE_LITERAL[args.server_type]);
    applied.push(`server type ${args.server_type}`);
  }
  if (args.server_name !== undefined) {
    setDtpAttr(ctx, 'batchManager', 'serverName', args.server_name);
    applied.push(`server name ${args.server_name || '(none)'}`);
  }
}

/**
 * Apply the execution settings of a DTP as the modeling tools' editor pages do: every value
 * is checked against the admissible values the server lists for this DTP, and the rules that
 * grey out or reset controls in the editor are applied before the PUT.
 */
function applyDtpExecutionSettings(xml: string, args: UpdateDtpArgs, dtpName: string): { xml: string; applied: string[] } {
  const ctx: DtpSettingsContext = { xml, applied: [], args, admissible: parseAdmissibleAttributes(xml), dtpName };
  applyExtractionAndExecution(ctx);
  applyRequestSelection(ctx);
  applyErrorHandling(ctx);
  applyRuntime(ctx);
  applyBatchManager(ctx);
  return { xml: ctx.xml, applied: ctx.applied };
}

/**
 * Rewrite the <semanticGroup> element of a DTP document so that exactly the requested
 * fields are the semantic group (replace semantics; an empty list clears the selection).
 *
 * The selection lives solely in the keyField attribute of the <groupField> elements,
 * which the server already lists for every groupable field of the source — no element is
 * ever added or removed. The serialization is asymmetric: a GET carries keyField only on
 * the selected fields, while the Eclipse client sends an explicit keyField="false" on
 * every entry. Replacing keyField="false" would therefore silently hit nothing on a GET
 * document, so all keyField attributes are stripped and re-added instead.
 *
 * Throws when the document has no semantic group, or when a requested field name is not
 * among the groupable fields — the server would answer HTTP 200 and keep the old
 * selection, which is indistinguishable from success for the caller.
 */
export function applySemanticGroup(xml: string, fields: string, dtpName: string): string {
  const sgMatch = /<semanticGroup>[\s\S]*?<\/semanticGroup>/.exec(xml);
  if (!sgMatch) {
    throw new Error(
      `DTP '${dtpName}' has no <semanticGroup> element — semantic groups are not available ` +
      `for this source/target combination.`
    );
  }

  const requested = [...new Set(
    fields.split(',').map((f) => f.trim()).filter(Boolean)
  )];

  let sgXml = sgMatch[0].replaceAll(
    /(<groupField\b[^>]*?)\s+keyField="(?:true|false)"/g,
    '$1'
  );

  const missing: string[] = [];
  for (const field of requested) {
    const re = new RegExp(String.raw`(<groupField\b[^>]*\bname="${escapeRegExp(field)}"[^>]*?)(\s*/>)`);
    if (!re.test(sgXml)) {
      missing.push(field);
      continue;
    }
    sgXml = sgXml.replace(re, '$1 keyField="true"$2');
  }

  if (missing.length > 0) {
    throw new Error(
      `Semantic group field(s) not found in DTP '${dtpName}': ${missing.join(', ')}. ` +
      `Use bw_get_dtp to list the available group fields with their exact names.`
    );
  }

  // Replacer function, not a plain string: field descriptions may contain '$'.
  return xml.replace(sgMatch[0], () => sgXml);
}

/**
 * bw_update_dtp — update a DTP (description, filter, extraction mode, semantic group).
 *
 * Flow: Lock → GET (fresh) → PUT (fresh) → bwActivate (handles unlock).
 */
export async function bwUpdateDtp(
  client: BwClient,
  args: UpdateDtpArgs
): Promise<string> {
  const dtpName  = args.dtp_name.toUpperCase();
  const dtpLower = args.dtp_name.toLowerCase();

  // Resolved before the lock so an invalid filter never takes a lock or writes a document.
  const filterSelections = resolveFilterSelections(args);

  // Lock (stateful_enqueue — same pattern as bwUpdateInfoObject)
  const lockHandle = await client.lock('dtpa', dtpLower, {}, 'stateful_enqueue');

  // The enqueue lock (SM12: RSBKDTP) must be released on success AND error;
  // bwActivate does not release it for dtpa, so it is freed in the finally block.
  try {
    // GET current DTP XML (fresh client) — read timestamp
    const getClient = createClientFromEnv();
    const getResponse = await getClient.get(`/sap/bw/modeling/dtpa/${bwSeg(dtpLower)}/m`, MEDIA_TYPES['dtpa']);
    const timestamp = getResponse.headers['timestamp'] ?? '';

    // Apply modifications
    let putXml = getResponse.body;
    if (args.description !== undefined) {
      putXml = putXml.replace(
        /(<dtpa:dataTransferProcess\b[^>]*\bdescription=)"[^"]*"/,
        `$1"${args.description}"`
      );
    }
    if (filterSelections) {
      putXml = applyDtpFilterSelections(putXml, args.filter_field!, filterSelections, dtpName);
    }

    if (args.filter_clear_fields) {
      const fieldsToClear = args.filter_clear_fields.split(',').map((f) => f.trim()).filter(Boolean);
      for (const fieldName of fieldsToClear) {
        putXml = clearDtpFilterField(putXml, fieldName, dtpName);
      }
    }

    // Extraction mode: rewrite only extractionMode + deltaSettingStatus on the <extractionSettings>
    // element (Full = F/0, Delta = D/2). allowedExtractionModes, packageSize and parallelExtraction
    // are left unchanged; attributes may appear in any order.
    if (args.extraction_mode !== undefined) {
      const extractionMode = args.extraction_mode === 'full' ? 'F' : 'D';
      const deltaSettingStatus = args.extraction_mode === 'full' ? '0' : '2';
      assertAdmissible(parseAdmissibleAttributes(putXml), 'UPDMODE', extractionMode, `extraction_mode "${args.extraction_mode}"`);
      putXml = putXml.replace(
        /<extractionSettings\b[^>]*\/>/,
        (tag) => tag
          .replace(/\bextractionMode="[^"]*"/, `extractionMode="${extractionMode}"`)
          .replace(/\bdeltaSettingStatus="[^"]*"/, `deltaSettingStatus="${deltaSettingStatus}"`)
      );
    }

    if (args.semantic_group_fields !== undefined) {
      putXml = applySemanticGroup(putXml, args.semantic_group_fields, dtpName);
    }

    const execution = applyDtpExecutionSettings(putXml, args, dtpName);
    putXml = execution.xml;

    // PUT on a fresh stateless client — Eclipse uses a separate stateless session for PUT
    const putClient = createClientFromEnv();
    await putClient.put('dtpa', dtpName, lockHandle, putXml, timestamp, args.transport, args.transport_lock_holder);

    // Activate
    await bwActivate(client, 'dtpa', dtpName, lockHandle, args.transport);

    return JSON.stringify({
      success: true,
      dtp_name: dtpName,
      ...(execution.applied.length ? { settings: execution.applied } : {}),
      // Reported per field so a truncated value set is visible in the result itself:
      // the selection is replaced as a whole, it is not appended to.
      filter: filterSelections
        ? {
            field: args.filter_field,
            selections: filterSelections.map((s) => ({
              sign: s.sign ?? 'I',
              operator: s.operator ?? 'Equal',
              low: s.low,
              ...(s.high !== undefined ? { high: s.high } : {}),
            })),
          }
        : undefined,
      message: `DTP '${dtpName}' updated and activated successfully.`,
    });
  } finally {
    // Best-effort release of the DTP enqueue lock — never mask the operation result/error.
    await bwUnlockDtp(client, dtpLower).catch(() => {/* lock may already be released */});
  }
}

// ── bwSetDtpFilterRoutine ─────────────────────────────────────────────────────

/**
 * Splice user routine code (and optional global code) into the live
 * RSBC_SEL_ROUTINE_TPL skeleton fetched from the ADT program source, keeping the
 * marker lines and everything outside the markers verbatim.
 */
function spliceRoutineSource(skeleton: string, routineCode: string, globalCode?: string): string {
  const splice = (src: string, beginMarker: string, endMarker: string, code: string): string => {
    const lines = src.split('\n');
    const begin = lines.findIndex((l) => l.includes(beginMarker));
    const end = lines.findIndex((l) => l.includes(endMarker));
    if (begin === -1 || end === -1 || end <= begin) {
      throw new Error(`Routine template marker not found: ${beginMarker}`);
    }
    return [...lines.slice(0, begin + 1), ...code.split('\n'), ...lines.slice(end)].join('\n');
  };
  let out = splice(skeleton, 'begin of routine - insert your code', 'end of routine - insert your code', routineCode);
  if (globalCode) {
    out = splice(out, 'begin of global - insert your declaration', 'end of global - insert your declaration', globalCode);
  }
  return out;
}

interface AbapCheckMessage {
  type: string; // 'E' | 'W' | 'I'
  line?: string;
  column?: string;
  text: string;
}

function decodeXmlEntities(s: string): string {
  return s
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

/**
 * Run an ADT ABAP syntax check on the generated routine program's INACTIVE version
 * and return the reported messages. This mirrors exactly what the BW Modeling Tools
 * do when a filter routine is opened (POST /sap/bc/adt/checkruns?reporters=abapCheckRun
 * with a checkObjectList referencing the program at version="inactive").
 *
 * The generated FORM signature exposes the DTP request as
 * IF_RSBK_REQUEST_ADMINTAB_VIEW, which has no get_dtp( ) method — patterns copied from
 * existing DTP routines that call cl_rsbk_dtp=>factory( i_r_request->get_dtp( ) ) fail
 * the syntax check here rather than silently activating a broken program.
 */
async function checkRoutineProgramSyntax(
  client: BwClient,
  adtEncoded: string
): Promise<AbapCheckMessage[]> {
  const csrf = await client.getCsrfToken();
  const body =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<chkrun:checkObjectList xmlns:adtcore="http://www.sap.com/adt/core" xmlns:chkrun="http://www.sap.com/adt/checkrun">\n` +
    `  <chkrun:checkObject adtcore:uri="/sap/bc/adt/programs/programs/${adtEncoded}" chkrun:version="inactive"/>\n` +
    `</chkrun:checkObjectList>`;

  const resp = await client.rawPost(
    '/sap/bc/adt/checkruns?reporters=abapCheckRun',
    body,
    {
      'Content-Type': 'application/vnd.sap.adt.checkobjects+xml',
      'Accept': 'application/vnd.sap.adt.checkmessages+xml',
      'x-csrf-token': csrf,
    }
  );

  const messages: AbapCheckMessage[] = [];
  for (const m of resp.body.matchAll(/<chkrun:checkMessage\b([^>]*)\/>/g)) {
    const attrs = m[1];
    const type = (/chkrun:type="([^"]*)"/.exec(attrs))?.[1] ?? '';
    const shortText = (/chkrun:shortText="([^"]*)"/.exec(attrs))?.[1] ?? '';
    const start = /#start=(\d+),(\d+)/.exec(attrs);
    messages.push({
      type,
      line: start?.[1],
      column: start?.[2],
      text: decodeXmlEntities(shortText),
    });
  }
  return messages;
}

/**
 * Error/abort messages of an ADT activation response. A generated routine program that fails
 * to activate is exactly the state in which the following routineReports read cannot succeed,
 * so the response is inspected instead of discarded. Warnings (type W/I) are not failures.
 */
function parseAdtActivationErrors(body: string): string[] {
  const errors: string[] = [];
  for (const m of body.matchAll(/<msg\b([^>]*)>([\s\S]*?)<\/msg>/g)) {
    const type = (/\btype="([^"]*)"/.exec(m[1]))?.[1] ?? '';
    if (!/^[EAX]$/i.test(type)) continue;
    const text = (/<txt>([\s\S]*?)<\/txt>/.exec(m[2]))?.[1] ?? m[1];
    errors.push(decodeXmlEntities(text.trim()));
  }
  return errors;
}

/**
 * Build the <routine> element of the DTP document from the routine code as supplied by the
 * caller. The DTP holds exactly the lines between the routine markers, one <code> element per
 * line, which is what the caller passed in — so this is the fallback when reading the code
 * back from the generated report fails (see payloads/dtp_filter_selections.md).
 */
function buildRoutineElementFromCode(routineCode: string): string {
  const codeElements = routineCode
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .map((line) => (line ? `<code>${escapeXmlAttr(line)}</code>` : `<code xsi:nil="true"/>`))
    .join('\n        ');
  return `<routine>\n        ${codeElements}\n      </routine>`;
}

function buildGlobalRoutineElementsFromCode(globalCode: string): string {
  return globalCode
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .map((line) => `    <globalRoutineCode>${escapeXmlAttr(line)}</globalRoutineCode>`)
    .join('\n');
}

export interface SetDtpFilterRoutineArgs {
  dtp_name: string;
  field_name: string;
  routine_code: string;
  global_code?: string;
}

/**
 * The <routine> and <globalRoutineCode> elements for the DTP document: from the routine report
 * read back from the server when it holds code lines, otherwise from the supplied code.
 */
function routineElementsFromReport(
  routineXml: string,
  args: SetDtpFilterRoutineArgs
): { usedReadBack: boolean; routineInjection: string; globalElements: string } {
  // Extract code lines from <code>...</code>
  const codeSection = (/<code>([\s\S]*?)<\/code>/.exec(routineXml))?.[1] ?? '';
  const extractedCodeLines = [...codeSection.matchAll(/<line>([\s\S]*?)<\/line>/g)].map(m => m[1]);

  // Extract global lines from <globalCode>...</globalCode>
  const globalSection = (/<globalCode>([\s\S]*?)<\/globalCode>/.exec(routineXml))?.[1] ?? '';
  const extractedGlobalLines = [...globalSection.matchAll(/<line>([\s\S]*?)<\/line>/g)].map(m => m[1]);

  const usedReadBack = extractedCodeLines.length > 0;
  if (!usedReadBack) {
    return {
      usedReadBack,
      routineInjection: buildRoutineElementFromCode(args.routine_code),
      globalElements: args.global_code ? buildGlobalRoutineElementsFromCode(args.global_code) : '',
    };
  }

  // <line> → <code>, empty lines → <code xsi:nil="true"/>
  const codeElements = extractedCodeLines
    .map(line => (line ? `<code>${line}</code>` : `<code xsi:nil="true"/>`))
    .join('\n        ');

  return {
    usedReadBack,
    routineInjection: `<routine>\n        ${codeElements}\n      </routine>`,
    // <globalCode><line> → <globalRoutineCode>
    globalElements: extractedGlobalLines
      .map(line => `    <globalRoutineCode>${line}</globalRoutineCode>`)
      .join('\n'),
  };
}

function injectFilterRoutine(
  xml: string,
  fieldName: string,
  dtpUpper: string,
  routineInjection: string,
  globalElements: string
): string {
  let putXml = xml;

  // The /m deserializer is sequence-sensitive: <routine> must be the FIRST child
  // of the target <fields> element. Operate on the whole field block so the
  // routine lands before <selection>/<infoObject>/<operators>. Existing value
  // selections are kept — routine and values coexist on a field.
  const { regex: fieldsBlockRegex, block: fieldsBlock } = extractFieldBlock(putXml, fieldName, dtpUpper);
  const { openAttrs, body } = splitFieldBlock(fieldsBlock);
  const { rest } = extractRoutineElement(body);
  const newBlock =
    `<fields${setSelectedAttr(openAttrs, true)}>\n      ${routineInjection}` +
    `${rest.replace(/^\s*/, '\n      ')}</fields>`;
  putXml = putXml.replace(fieldsBlockRegex, () => newBlock);

  // Fix 2: Remove all existing <globalRoutineCode> elements before inserting new ones
  putXml = putXml.replaceAll(/<globalRoutineCode>[^<]*<\/globalRoutineCode>\s*/g, '');

  // Append globalRoutineCode elements before </filter>
  if (globalElements) {
    putXml = putXml.replace('</filter>', `${globalElements}\n  </filter>`);
  }
  return putXml;
}

/**
 * bw_set_dtp_filter_routine — set an ABAP filter routine on a DTP filter field.
 *
 * Flow (mirrors the working Eclipse trace, see payloads/set_dtp_filter_routine.md):
 *   1.  Lock the DTP (no CREA)
 *   2a. POST generateRoutineProgram with an EMPTY body (ID allocation only) →
 *       ABAP program name from Location header
 *   2b. GET the generated program skeleton, splice the user code into it, then
 *       lock/PUT-source/unlock on ONE dedicated ADT client (shared enqueue session)
 *   3.  ADT activate the ABAP program (reusing that client)
 *   4.  GET routineReports → read back routine XML (now populated)
 *   5.  DELETE routineReports (mandatory cleanup)
 *   6.  GET DTP XML (fresh client, read timestamp)
 *   7.  Convert routineReports XML → DTP PUT format, inject as the FIRST child of
 *       the target <fields> block
 *   8.  PUT DTP XML (fresh client)
 *   9.  bwActivate with lockHandle
 */
export async function bwSetDtpFilterRoutine(
  client: BwClient,
  args: SetDtpFilterRoutineArgs
): Promise<string> {
  const dtpUpper = args.dtp_name.toUpperCase();
  const dtpLower = args.dtp_name.toLowerCase();
  const fieldName = args.field_name;
  const fieldNameEncoded = encodeURIComponent(fieldName);

  // Step 1: Lock (no CREA)
  const lockCsrf = await client.getCsrfToken();
  const lockResponse = await client.rawPost(
    `/sap/bw/modeling/dtpa/${bwSeg(dtpLower)}?action=lock`,
    '',
    {
      'Accept': MEDIA_TYPES['dtpa'],
      'x-csrf-token': lockCsrf,
    }
  );
  const lockHandle = (/<LOCK_HANDLE>([^<]+)<\/LOCK_HANDLE>/.exec(lockResponse.body))?.[1] ?? '';
  if (!lockHandle) {
    throw new Error(`No <LOCK_HANDLE> in lock response:\n${lockResponse.body}`);
  }

  // The enqueue lock (SM12: RSBKDTP) must be released on success AND error;
  // bwActivate does not release it for dtpa, so it is freed in the finally block.
  try {
    // Step 2a: POST generateRoutineProgram with an EMPTY body — the server only
    // allocates the program ID here and ignores any routine content.
    const routineBody = '<?xml version="1.0" encoding="UTF-8"?><routine></routine>';

    const genCsrf = await client.getCsrfToken();
    const genResponse = await client.rawPost(
      `/sap/bw/modeling/dtpa/${bwSegUpper(dtpUpper)}/${fieldNameEncoded}/generateRoutineProgram`,
      routineBody,
      {
        'Content-Type': 'application/vnd.sap.bw.modeling.dtpa.routine.code-v1_0_0+xml',
        'Accept': MEDIA_TYPES['dtpa'],
        'x-csrf-token': genCsrf,
      }
    );

    const genLocation = genResponse.headers['location'] ?? genResponse.headers['Location'] ?? '';
    if (!genLocation) {
      throw new Error(`generateRoutineProgram returned no Location header. Headers: ${JSON.stringify(genResponse.headers)}`);
    }
    const encodedProgram = genLocation.split('/routineReports/').pop() ?? '';
    const programName = decodeURIComponent(encodedProgram);
    const adtEncoded = encodeURIComponent(programName).toLowerCase();

    // A generated report is now registered on the field. Its name is derived from the DTP and
    // the field and therefore stable, so a registration left behind by a failed attempt is the
    // one every later attempt reads again — which is how a single failure can block a field
    // permanently. The registration is removed in the finally block, on every path.
    let reportDeleted = false;
    const deleteRoutineReport = async () => {
      if (reportDeleted) return;
      reportDeleted = true;
      await client.rawDelete(
        `/sap/bw/modeling/dtpa/${bwSegUpper(dtpUpper)}/${fieldNameEncoded}/routineReports/${encodedProgram}`,
        {
          'Content-Type': MEDIA_TYPES['dtpa'],
          'Accept': MEDIA_TYPES['dtpa'],
        }
      );
    };

    try {
      // Step 2b: write the ABAP source into the generated program. The lock, source
      // PUT and unlock must share one client so the stateful enqueue session cookies
      // (sap-contextid) are reused; the same client then activates the program.
      const programClient = createClientFromEnv();

      const skeletonResp = await programClient.rawGet(
        `/sap/bc/adt/programs/programs/${adtEncoded}/source/main`,
        { 'Accept': 'text/plain' }
      );
      const splicedSource = spliceRoutineSource(skeletonResp.body, args.routine_code, args.global_code);

      const progLockCsrf = await programClient.getCsrfToken();
      const progLockResp = await programClient.rawPost(
        `/sap/bc/adt/programs/programs/${adtEncoded}?_action=LOCK&accessMode=MODIFY`,
        '',
        {
          'Accept': 'application/vnd.sap.as+xml;charset=UTF-8;dataname=com.sap.adt.lock.result;q=0.8, application/vnd.sap.as+xml;charset=UTF-8;dataname=com.sap.adt.lock.result2;q=0.9',
          'X-sap-adt-sessiontype': 'stateful',
          'x-csrf-token': progLockCsrf,
        }
      );
      const progLockHandle = (/<LOCK_HANDLE>([^<]+)<\/LOCK_HANDLE>/.exec(progLockResp.body))?.[1] ?? '';
      if (!progLockHandle) {
        throw new Error(`No <LOCK_HANDLE> in program lock response:\n${progLockResp.body}`);
      }

      // The generated program's EU (ADT) enqueue lock must be released on success AND on
      // any error before activation, otherwise it leaks and can only be cleared via SM12.
      let syntaxErrors: AbapCheckMessage[] = [];
      try {
        const putSrcCsrf = await programClient.getCsrfToken();
        await programClient.rawPut(
          `/sap/bc/adt/programs/programs/${adtEncoded}/source/main?lockHandle=${progLockHandle}`,
          splicedSource,
          { 'Content-Type': 'text/plain; charset=utf-8', 'x-csrf-token': putSrcCsrf }
        );

        // Gate: syntax-check the just-written inactive version before activating. A broken
        // routine (e.g. i_r_request->get_dtp( ), which does not exist on the request
        // interface) is caught here instead of being silently reported as "activated".
        const checkMessages = await checkRoutineProgramSyntax(programClient, adtEncoded);
        syntaxErrors = checkMessages.filter((m) => m.type === 'E');
      } finally {
        const unlockCsrf = await programClient.getCsrfToken();
        await programClient.rawPost(
          `/sap/bc/adt/programs/programs/${adtEncoded}?_action=UNLOCK&lockHandle=${progLockHandle}`,
          '',
          { 'x-csrf-token': unlockCsrf }
        ).catch(() => {/* lock may already be gone; never mask the real error/result */});
      }

      if (syntaxErrors.length > 0) {
        // Abort before touching the DTP, and keep the report registration: the program now
        // holds an inactive version, and deleting the registration in that state leaves an
        // ADT object the next source write is rejected for with HTTP 404 "does not exist"
        // (verified against a BW/4HANA system). Keeping it is the resumable state — the next
        // call writes over the same program and activates it.
        reportDeleted = true;
        return JSON.stringify({
          success: false,
          dtp_name: dtpUpper,
          field_name: fieldName,
          program_name: programName,
          message:
            `Filter routine for field '${fieldName}' has ${syntaxErrors.length} ABAP syntax error(s) and was NOT activated. ` +
            `The DTP was left unchanged. Fix the routine code and call the tool again.`,
          syntax_errors: syntaxErrors.map((m) => ({
            line: m.line,
            column: m.column,
            text: m.text,
          })),
        }, null, 2);
      }

      // Step 3: ADT activate the ABAP program (reuse programClient after the unlock)
      const adtCsrf = await programClient.getCsrfToken();
      const adtBody =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<adtcore:objectReferences xmlns:adtcore="http://www.sap.com/adt/core">\n` +
        `  <adtcore:objectReference adtcore:uri="/sap/bc/adt/programs/programs/${adtEncoded}"\n` +
        `                           adtcore:name="${programName.toUpperCase()}"/>\n` +
        `</adtcore:objectReferences>`;
      const adtActivationResp = await programClient.rawPost(
        '/sap/bc/adt/activation?method=activate&preauditRequested=true',
        adtBody,
        {
          'Content-Type': 'application/xml',
          'Accept': 'application/xml',
          'x-csrf-token': adtCsrf,
        }
      );
      const adtActivationErrors = parseAdtActivationErrors(adtActivationResp.body);
      if (adtActivationErrors.length > 0) {
        return JSON.stringify({
          success: false,
          dtp_name: dtpUpper,
          field_name: fieldName,
          program_name: programName,
          message:
            `The generated routine program failed to activate, so the filter routine was NOT set. ` +
            `The DTP was left unchanged.`,
          activation_messages: adtActivationErrors,
        }, null, 2);
      }

      // Step 4: GET routineReports (read back routine code as XML). The read only returns the
      // lines that were just written, so a failure here is not a reason to abort after the ABAP
      // program has already been written and activated — the routine element is then built from
      // the supplied code instead (see payloads/dtp_filter_selections.md).
      let routineXml = '';
      let readBackError = '';
      try {
        const routineGetClient = createClientFromEnv();
        const routineGetResponse = await routineGetClient.get(
          `/sap/bw/modeling/dtpa/${bwSegUpper(dtpUpper)}/${fieldNameEncoded}/routineReports/${encodedProgram}`,
          MEDIA_TYPES['dtpa']
        );
        routineXml = routineGetResponse.body;
      } catch (error) {
        readBackError = error instanceof Error ? error.message : String(error);
      }

      // Step 5: DELETE routineReports (mandatory cleanup)
      await deleteRoutineReport();

      // Step 6: GET current DTP XML (fresh client, read timestamp)
      const dtpGetClient = createClientFromEnv();
      const dtpGetResponse = await dtpGetClient.get(
        `/sap/bw/modeling/dtpa/${bwSeg(dtpLower)}/m`,
        MEDIA_TYPES['dtpa']
      );
      const timestamp = dtpGetResponse.headers['timestamp'] ?? '';

      // Step 7: Convert routineReports XML → DTP PUT format
      const { usedReadBack, routineInjection, globalElements } = routineElementsFromReport(routineXml, args);

      // Step 8: Inject into DTP XML
      const putXml = injectFilterRoutine(dtpGetResponse.body, fieldName, dtpUpper, routineInjection, globalElements);

      // PUT with fresh client
      const putClient = createClientFromEnv();
      await putClient.put('dtpa', dtpUpper, lockHandle, putXml, timestamp);

      // Step 9: Activate — surface any activation error instead of claiming success.
      const activationResult = await bwActivate(client, 'dtpa', dtpUpper, lockHandle);
      const activation = JSON.parse(activationResult) as { success?: boolean; messages?: unknown };
      if (activation.success === false) {
        return JSON.stringify({
          success: false,
          dtp_name: dtpUpper,
          field_name: fieldName,
          program_name: programName,
          message: `Filter routine source was syntactically valid, but DTP activation failed.`,
          activation_messages: activation.messages ?? [],
        }, null, 2);
      }

      return JSON.stringify({
        success: true,
        dtp_name: dtpUpper,
        field_name: fieldName,
        routine_source: usedReadBack ? 'server_readback' : 'supplied_code',
        ...(readBackError ? { read_back_warning: readBackError } : {}),
        message:
          `Filter routine for field '${fieldName}' on DTP '${dtpUpper}' set and activated successfully.` +
          (usedReadBack
            ? ''
            : ` Reading the code back from the generated report failed, so the routine was written ` +
              `from the supplied code — verify it with bw_get_dtp.`),
      });
    } finally {
      // The generated report registration is removed on every path: it is named after the DTP
      // and the field, so one left behind blocks every later attempt on that field.
      await deleteRoutineReport().catch(() => {/* cleanup is best-effort */});
    }
  } finally {
    // Best-effort release of the DTP enqueue lock — never mask the operation result/error.
    await bwUnlockDtp(client, dtpLower).catch(() => {/* lock may already be released */});
  }
}
