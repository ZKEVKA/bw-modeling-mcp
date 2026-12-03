import {
  BwClient,
  MEDIA_TYPES,
  resolveMasterSystem,
  bwSeg,
  bwSegUpper,
  bwEscapeName,
  lockSessionHeader,
  decodeXmlEntities,
} from '../bw-client.js';
import { resolveLogonUser } from './logon_user.js';
import { cachedPlatform } from '../platform.js';

const BASE = '/sap/bw/modeling/repo/datasourcestructure';
const BASE_PREFIX = `${BASE}/`;

interface ParsedEntry {
  objectName: string;
  objectType: string;
  objectSubtype: string | null;
  objectStatus: string | null;
  displayObjectName: string | null;
  title: string;
  selfHref: string | null;
  childrenHref: string | null;
}

function parseEntries(xml: string): ParsedEntry[] {
  const entries: ParsedEntry[] = [];
  const entryRegex = /<atom:entry\b[^>]*>([\s\S]*?)<\/atom:entry>/g;
  let em: RegExpExecArray | null;

  while ((em = entryRegex.exec(xml)) !== null) {
    const body = em[1];

    const bwObjMatch = /<bwModel:object\b([\s\S]*?)(?:\/>|>)/.exec(body);
    const bwAttrs = bwObjMatch?.[1] ?? '';
    const objectName = (/\bobjectName="([^"]*)"/.exec(bwAttrs))?.[1] ?? '';
    const objectType = (/\bobjectType="([^"]*)"/.exec(bwAttrs))?.[1] ?? '';
    const objectSubtype = (/\bobjectSubtype="([^"]*)"/.exec(bwAttrs))?.[1] ?? null;
    const objectStatus = (/\bobjectStatus="([^"]*)"/.exec(bwAttrs))?.[1] ?? null;
    const displayObjectName = (/\bdisplayObjectName="([^"]*)"/.exec(bwAttrs))?.[1] ?? null;

    const title = (/<atom:title[^>]*>([^<]*)<\/atom:title>/.exec(body))?.[1] ?? '';

    let selfHref: string | null = null;
    let childrenHref: string | null = null;

    const linkRegex = /<atom:link\b([\s\S]*?)(?:\/>|>)/g;
    let lm: RegExpExecArray | null;
    while ((lm = linkRegex.exec(body)) !== null) {
      const attrs = lm[1];
      const rel = (/\brel="([^"]*)"/.exec(attrs))?.[1] ?? '';
      const href = (/\bhref="([^"]*)"/.exec(attrs))?.[1] ?? '';
      if (rel === 'self') selfHref = href || null;
      else if (rel === 'http://www.sap.com/bw/modeling/relations:children') childrenHref = href || null;
    }

    entries.push({ objectName, objectType, objectSubtype, objectStatus, displayObjectName, title, selfHref, childrenHref });
  }

  return entries;
}

function stripBase(href: string): string {
  return href.startsWith(BASE_PREFIX) ? href.slice(BASE_PREFIX.length) : href;
}

function parseSourceSystems(body: string): object[] {
  const sourceSystems: object[] = [];
  for (const e of parseEntries(body)) {
    if (e.objectType !== 'LSYS') continue;
    sourceSystems.push({
      name: e.objectName,
      description: e.title,
      source_system_type: e.objectSubtype,
      status: e.objectStatus,
      self_url: e.selfHref,
      children_path: e.childrenHref ? stripBase(e.childrenHref) : null,
    });
  }
  return sourceSystems;
}

export async function bwListSourceSystems(
  client: BwClient,
  sourceSystemType?: string
): Promise<string> {
  const ssysUrls: string[] = [];

  if (sourceSystemType) {
    ssysUrls.push(`${BASE}/ssys/${sourceSystemType.toLowerCase()}`);
  } else {
    const { body: rootBody } = await client.get(BASE, 'application/atom+xml');
    for (const e of parseEntries(rootBody)) {
      if (e.childrenHref) ssysUrls.push(e.childrenHref);
    }
  }

  const sourceSystems: object[] = [];
  for (const url of ssysUrls) {
    const { body } = await client.get(url, 'application/atom+xml');
    sourceSystems.push(...parseSourceSystems(body));
  }

  return JSON.stringify({ count: sourceSystems.length, source_systems: sourceSystems }, null, 2);
}

export async function bwListDatasources(
  client: BwClient,
  sourceSystem: string,
  format: 'text' | 'raw' = 'text',
  apcoPathFilter?: string,
): Promise<string> {
  interface DatasourceEntry {
    name: string;
    description: string;
    status: string | null;
    self_url: string | null;
    apco_path: string[];
  }

  const filterSegments: string[] = apcoPathFilter
    ? apcoPathFilter.split('>').map(s => s.trim().toLowerCase()).filter(s => s.length > 0)
    : [];
  const filterLen = filterSegments.length;

  const segmentMatches = (title: string, name: string, idx: number): boolean => {
    const seg = filterSegments[idx];
    return title.trim().toLowerCase() === seg || name.trim().toLowerCase() === seg;
  };

  const advanceMatch = (currentPtr: number, title: string, name: string): number => {
    if (filterLen === 0) return 0;
    if (currentPtr >= filterLen) return currentPtr;
    if (segmentMatches(title, name, currentPtr)) return currentPtr + 1;
    if (currentPtr > 0 && segmentMatches(title, name, 0)) return 1;
    return 0;
  };

  const datasources: DatasourceEntry[] = [];
  const rawBlocks: string[] = [];
  const sourceSystemUpper = sourceSystem.toUpperCase();

  const isApcoWithChildren = (e: ParsedEntry): boolean => e.objectType === 'APCO' && Boolean(e.childrenHref);

  const descend = async (e: ParsedEntry, apcoPath: string[], matchPtr: number): Promise<void> => {
    const nextPtr = advanceMatch(matchPtr, e.title, e.objectName);
    await recurse(e.childrenHref!, [...apcoPath, e.title], nextPtr);
  };

  const datasourceEntry = (e: ParsedEntry, apcoPath: string[]): DatasourceEntry => {
    const name = e.displayObjectName
      ? e.displayObjectName.split(' (')[0]
      : e.objectName.trim().split(' ')[0];
    return {
      name,
      description: e.title,
      status: e.objectStatus,
      self_url: e.selfHref,
      apco_path: [...apcoPath],
    };
  };

  async function recurse(url: string, apcoPath: string[], matchPtr: number): Promise<void> {
    const { body } = await client.get(url, 'application/atom+xml');
    const inside = matchPtr >= filterLen;

    if (format === 'raw') {
      if (inside) rawBlocks.push(`Source System: ${sourceSystemUpper}\n${body}`);
      for (const e of parseEntries(body)) {
        if (isApcoWithChildren(e)) await descend(e, apcoPath, matchPtr);
      }
      return;
    }

    for (const e of parseEntries(body)) {
      if (e.objectType === 'RSDS') {
        if (!inside) continue;
        datasources.push(datasourceEntry(e, apcoPath));
      } else if (isApcoWithChildren(e)) {
        await descend(e, apcoPath, matchPtr);
      }
    }
  }

  await recurse(`${BASE}/lsys/${sourceSystem.toLowerCase()}`, [], 0);

  if (format === 'raw') return rawBlocks.join('\n\n');

  const p = (s: string, n: number) => s.padEnd(n);
  const header = `${p('NAME', 30)} ${p('STATUS', 9)} ${p('APCO PATH', 32)} ${p('DESCRIPTION', 36)} URL`;
  const sep = '-'.repeat(header.length);

  const headerLines: string[] = [
    `Source System: ${sourceSystemUpper}`,
    `DataSources: ${datasources.length}`,
  ];
  if (apcoPathFilter) headerLines.push(`APCO Path Filter: ${apcoPathFilter}`);

  const lines: string[] = [
    ...headerLines,
    '',
    header,
    sep,
  ];

  for (const ds of datasources) {
    const apco = ds.apco_path.join(' > ');
    lines.push(
      `${p(ds.name, 30)} ${p(ds.status ?? '', 9)} ${p(apco, 32)} ${p(ds.description, 36)} ${ds.self_url ?? ''}`
    );
  }

  return lines.join('\n');
}

const RSDS_ACCEPT =
  'application/vnd.sap.bw.modeling.rsds-v1_0_0+xml, application/vnd.sap.bw.modeling.rsds-v1_1_0+xml';

interface DatasourceField {
  name: string;
  description: string | null;
  type: string | null;
  length: number | null;
  transfer: boolean | null;
  selection_options: number | null;
  position: number | null;
  is_key: boolean;
  precision?: number;
  scale?: number;
  conversion_exit?: string;
  unit_currency_ref?: string;
}

interface DatasourceData {
  name: string | null;
  source_system: string | null;
  type: string | null;
  application_component: string | null;
  direct_access: string | null;
  delta: string | null;
  description: string | null;
  status: string | null;
  changed_at: string | null;
  changed_by: string | null;
  created_at: string | null;
  created_by: string | null;
  package: string | null;
  field_count: number;
  fields: DatasourceField[];
  adapter: Record<string, unknown>;
}

/** Length of a field as the summary shows it: the length, or precision/scale for packed numbers. */
function fieldLengthLabel(f: DatasourceField): string {
  if (f.length !== null) return String(f.length);
  return f.precision !== undefined && f.scale !== undefined ? `P${f.precision}/S${f.scale}` : '';
}

function notTransferredLines(notTransferred: DatasourceField[]): string[] {
  const ntLabels = notTransferred.map((f) => `${f.name}(${f.type ?? ''}/${fieldLengthLabel(f)})`);
  if (ntLabels.length === 0) return [`Not transferred (0):`];
  const chunks: string[][] = [];
  for (let i = 0; i < ntLabels.length; i += 10) chunks.push(ntLabels.slice(i, i + 10));
  if (chunks.length === 1) return [`Not transferred (${notTransferred.length}): ${chunks[0].join(', ')}`];
  return [`Not transferred (${notTransferred.length}):`, ...chunks.map((chunk) => `  ${chunk.join(', ')}`)];
}

function transferredFieldLine(f: DatasourceField): string {
  const pe = (s: string, n: number) => s.padEnd(n);
  const pr = (s: string, n: number) => s.padStart(n);
  const pos    = String(f.position ?? 0).padStart(4, '0');
  const lenStr = fieldLengthLabel(f);
  const keyStr = f.is_key ? 'key' : '';
  const selStr = String(f.selection_options ?? '');
  let desc = f.description ?? '';
  if (f.conversion_exit)   desc += ` [conv: ${f.conversion_exit}]`;
  if (f.unit_currency_ref) desc += ` [unit: ${f.unit_currency_ref}]`;

  return `  ${pos}  ${pe(f.name, 30)} ${pe(f.type ?? '', 7)} ${pr(lenStr, 5)}  ${pe(keyStr, 4)} ${pe(selStr, 4)} ${desc}`;
}

function adapterLines(adapter: Record<string, unknown>): string[] {
  const lines: string[] = [];
  if (Object.keys(adapter).length === 0) {
    // Seen on classic file DataSources: the definition holds only an unused converter entry,
    // and the file settings are part of the InfoPackage.
    lines.push('(no active adapter in the DataSource definition)',
      'On a classic release the file settings of a file DataSource are kept in its InfoPackages: ' +
        'bw_read_metadata_tables with object_type="ISIP" and this DataSource name lists them.',
    );
  }
  for (const [key, value] of Object.entries(adapter)) {
    lines.push(`${key}: ${value ?? ''}`);
  }
  return lines;
}

function summarizeDatasource(d: DatasourceData): string {
  const lines: string[] = [];

  lines.push(`DataSource: ${d.name ?? ''}`);
  lines.push(`Source System: ${d.source_system ?? ''}`);
  // An empty delta process is a DataSource without one: it loads in full only.
  const delta = d.delta ? d.delta : 'none (full loads only)';
  lines.push(`Status: ${d.status ?? ''} | Type: ${d.type ?? ''} | Delta: ${delta} | Direct Access: ${d.direct_access ?? ''}`);
  lines.push(`Description: ${d.description ?? ''}`);
  lines.push(`Application Component: ${d.application_component ?? ''}`);
  lines.push(`Changed: ${d.changed_at ?? ''} by ${d.changed_by ?? ''}`);
  lines.push(`Created: ${d.created_at ?? ''} by ${d.created_by ?? ''}`);
  lines.push(`Package: ${d.package ?? ''}`);

  // ── Fields ────────────────────────────────────────────────────────────────
  lines.push('');
  lines.push(`── Fields (${d.field_count}) ──`);

  const compactLabel = (f: DatasourceField): string => `${f.name}(${f.type ?? ''}/${fieldLengthLabel(f)})`;

  const notTransferred = d.fields.filter(f => f.transfer === false);
  const keyFields      = d.fields.filter(f => f.is_key);
  const transferred    = d.fields.filter(f => f.transfer === true)
                                  .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

  lines.push(
    ...notTransferredLines(notTransferred),
    `Key fields (${keyFields.length}): ${keyFields.map(compactLabel).join(', ')}`,
  );

  lines.push('');
  lines.push(`Transferred (${transferred.length}):`);
  lines.push(`  ${'POS'.padEnd(4)}  ${'NAME'.padEnd(30)} ${'TYPE'.padEnd(7)} ${'LEN'.padStart(5)}  ${'KEY'.padEnd(4)} ${'SEL'.padEnd(4)} DESCRIPTION`);

  for (const f of transferred) lines.push(transferredFieldLine(f));

  // ── Adapter ────────────────────────────────────────────────────────────────
  lines.push('', '── Adapter ──', ...adapterLines(d.adapter));

  return lines.join('\n');
}

function parseDescLabel(xml: string): string | null {
  const re = /<description\b([^>]*)\/>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const attrs = m[1];
    if (attrs.includes('textType="3"')) return (/\blabel="([^"]*)"/.exec(attrs))?.[1] ?? null;
  }
  return null;
}

/** "true" / "false" as a boolean, anything else as null. */
function parseBoolAttr(raw: string | null | undefined): boolean | null {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
}

function parseIntAttr(raw: string | undefined): number | null {
  return raw !== undefined ? parseInt(raw, 10) : null;
}

function parseDatasourceKeyFields(segBody: string): Set<string> {
  const keyFields = new Set<string>();
  const kfRe = /<keyField>([^<]*)<\/keyField>/g;
  let kfm: RegExpExecArray | null;
  while ((kfm = kfRe.exec(segBody)) !== null) {
    const kv = /^#\/\/\/0001\/(.+)$/.exec(kfm[1].trim());
    if (kv) keyFields.add(kv[1]);
  }
  return keyFields;
}

function parseDatasourceField(fTag: string, fBody: string, keyFields: Set<string>): DatasourceField {
  const fieldName = (/\bname="([^"]*)"/.exec(fTag))?.[1] ?? '';

  const itMatch = /<inlineType\b([\s\S]*?)(?:\/>|>)/.exec(fBody);
  const itAttrs = itMatch?.[1] ?? '';
  const fType = (/\bname="([^"]*)"/.exec(itAttrs))?.[1] ?? null;
  const lengthRaw = (/\blength="([^"]*)"/.exec(itAttrs))?.[1];
  const length = parseIntAttr(lengthRaw);
  const precisionRaw = (/\bprecision="([^"]*)"/.exec(itAttrs))?.[1];
  const scaleRaw = (/\bscale="([^"]*)"/.exec(itAttrs))?.[1];

  const fpMatch = /<fieldProperties\b([\s\S]*?)(?:\/>|>)/.exec(fBody);
  const fpAttrs = fpMatch?.[1] ?? '';
  const transferRaw = (/\btransfer="([^"]*)"/.exec(fpAttrs))?.[1];
  const selOptRaw = (/\bselectionOptions="([^"]*)"/.exec(fpAttrs))?.[1];
  const posRaw = (/\bposition="([^"]*)"/.exec(fpAttrs))?.[1];
  const convExit = (/\bconversionExitSource="([^"]*)"/.exec(fpAttrs))?.[1] || undefined;

  const ucRaw = (/<unitCurrencyElement>([^<]*)<\/unitCurrencyElement>/.exec(fBody))?.[1];

  const field: Record<string, unknown> = {
    name: fieldName,
    description: parseDescLabel(fBody),
    type: fType,
    length,
    transfer: parseBoolAttr(transferRaw),
    selection_options: parseIntAttr(selOptRaw),
    position: parseIntAttr(posRaw),
    is_key: keyFields.has(fieldName),
  };
  if (precisionRaw !== undefined) field['precision'] = parseInt(precisionRaw, 10);
  if (scaleRaw !== undefined) field['scale'] = parseInt(scaleRaw, 10);
  if (convExit) field['conversion_exit'] = convExit;
  if (ucRaw) field['unit_currency_ref'] = ucRaw.replace(/^#\/\/\/0001\//, '');

  return field as unknown as DatasourceField;
}

function parseDatasourceFields(segBody: string): DatasourceField[] {
  const keyFields = parseDatasourceKeyFields(segBody);

  const fields: DatasourceField[] = [];
  const fieldRe = /<field\b([\s\S]*?)>([\s\S]*?)<\/field>/g;
  let fm: RegExpExecArray | null;
  while ((fm = fieldRe.exec(segBody)) !== null) {
    fields.push(parseDatasourceField(fm[1], fm[2], keyFields));
  }
  return fields;
}

/** Settings of an active extractor adapter, by adapter type. */
function applyExtractorAdapter(adapter: Record<string, unknown>, aAttrs: string, aType: string): void {
  const extObj = (/\bexternalObject="([^"]*)"/.exec(aAttrs))?.[1] || null;

  adapter['adapter_name'] = (/(?:^|\s)name="([^"]*)"/.exec(aAttrs))?.[1] ?? null;
  adapter['adapter_type'] = aType;
  if (extObj) adapter['external_object'] = extObj;

  if (aType === 'ExtractorODP') {
    adapter['context_description'] = (/\bcontextDescription="([^"]*)"/.exec(aAttrs))?.[1] ?? null;
    adapter['semantics'] = (/\bsemantics="([^"]*)"/.exec(aAttrs))?.[1] ?? null;
  } else if (aType === 'ExtractorHANA') {
    adapter['hana_type'] = (/\bhanaType="([^"]*)"/.exec(aAttrs))?.[1] ?? null;
    adapter['schema'] = (/\bschema="([^"]*)"/.exec(aAttrs))?.[1] ?? null;
    adapter['remote_source'] = (/\bremoteSource="([^"]*)"/.exec(aAttrs))?.[1] ?? null;
  } else if (aType.startsWith('ExtractorFile')) {
    const ignoreLines = (/\bignoreLines="([^"]*)"/.exec(aAttrs))?.[1] || null;
    if (ignoreLines !== null) adapter['ignore_lines'] = ignoreLines;
  }
}

function applyConverterAdapter(adapter: Record<string, unknown>, aAttrs: string): void {
  const dataSep = (/\bdataSeparator="([^"]*)"/.exec(aAttrs))?.[1] ?? null;
  const escChar = (/\bescapeCharacter="([^"]*)"/.exec(aAttrs))?.[1] ?? null;
  if (dataSep !== null) adapter['data_separator'] = dataSep;
  if (escChar !== null) adapter['escape_character'] = escChar;
}

function parseActiveAdapters(body: string): Record<string, unknown> {
  const adapter: Record<string, unknown> = {};
  const adapterTagRe = /<adapter\b([\s\S]*?)(?:\/>|>)/g;
  let adm: RegExpExecArray | null;
  while ((adm = adapterTagRe.exec(body)) !== null) {
    const aAttrs = adm[1];
    if (!aAttrs.includes('currentlyUsed="true"')) continue;

    const rawAType = (/\bxsi:type="([^"]*)"/.exec(aAttrs))?.[1] ?? '';
    const aType = rawAType.replace(/^rsds:/, '');

    if (aType === 'ConverterCSVFL') applyConverterAdapter(adapter, aAttrs);
    else applyExtractorAdapter(adapter, aAttrs, aType);
  }
  return adapter;
}

export async function bwGetDatasource(
  client: BwClient,
  datasourceName: string,
  sourceSystem: string,
  format: 'text' | 'raw' = 'text',
): Promise<string> {
  const url = `/sap/bw/modeling/rsds/${encodeURIComponent(bwEscapeName(datasourceName))}/${sourceSystem.toUpperCase()}/m`;
  const { body, headers } = await client.get(url, RSDS_ACCEPT);

  if (format === 'raw') return body;

  // Root element attributes
  const rootMatch = /<rsds:dataSource\b([\s\S]*?)>/.exec(body);
  const rootAttrs = rootMatch?.[1] ?? '';
  const name = (/(?:^|\s)name="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;
  const sourceSystemAttr = (/\bsourceSystemName="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;
  const type = (/(?<![a-zA-Z:])type="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;
  const applicationComponent = (/\bapplicationComponent="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;
  const directAccess = (/\bdirectAccess="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;

  // delta from <deltaProperties>
  const delta = (/<deltaProperties\b[\s\S]*?\bdelta="([^"]*)"/.exec(body))?.[1] ?? null;

  // DataSource-level description (header section, before first <segment>)
  const segStart = body.indexOf('<segment');
  const headerSection = segStart >= 0 ? body.slice(0, segStart) : body;
  const description = parseDescLabel(headerSection);

  // Status from response header (axios lowercases all header names)
  const status = (headers['object_status'] as string | undefined) ?? null;

  // tlogoProperties
  const tlogoMatch = /<tlogoProperties\b([\s\S]*?)>/.exec(body);
  const tlogoAttrs = tlogoMatch?.[1] ?? '';
  const changedAt = (/\badtcore:changedAt="([^"]*)"/.exec(tlogoAttrs))?.[1] ?? null;
  const changedBy = (/\badtcore:changedBy="([^"]*)"/.exec(tlogoAttrs))?.[1] ?? null;
  const createdAt = (/\badtcore:createdAt="([^"]*)"/.exec(tlogoAttrs))?.[1] ?? null;
  const createdBy = (/\badtcore:createdBy="([^"]*)"/.exec(tlogoAttrs))?.[1] ?? null;

  // Package from <adtcore:packageRef adtcore:name="...">
  const pkg = (/<adtcore:packageRef\b[\s\S]*?\badtcore:name="([^"]*)"/.exec(body))?.[1] ?? null;

  // Segment ID="0001" — key fields and field list
  const segMatch = /<segment\b[^>]*ID="0001"[^>]*>([\s\S]*?)<\/segment>/.exec(body);
  const segBody = segMatch?.[1] ?? '';

  const fields = parseDatasourceFields(segBody);

  // Active adapter(s)
  const adapter = parseActiveAdapters(body);

  const data: DatasourceData = {
    name,
    source_system: sourceSystemAttr,
    type,
    application_component: applicationComponent,
    direct_access: directAccess,
    delta,
    description,
    status,
    changed_at: changedAt,
    changed_by: changedBy,
    created_at: createdAt,
    created_by: createdBy,
    package: pkg,
    field_count: fields.length,
    fields,
    adapter,
  };

  return summarizeDatasource(data);
}

const LSYS_ACCEPT =
  'application/vnd.sap.bw.modeling.lsys-v1_0_0+xml, application/vnd.sap.bw.modeling.lsys-v1_1_0+xml';

function deriveSourceSystemType(xsiType: string, context: string | null, hanaType: string | null): string {
  if (xsiType === 'SourceSystemFILE') return 'FILE';
  if (xsiType === 'SourceSystemHANA') {
    return hanaType === '1' ? 'HANA_LOCAL' : 'HANA_SDA';
  }
  if (xsiType === 'SourceSystemODP') {
    if (context === 'SAPI') return 'ODP_SAP';
    if (context === 'ABAP_CDS') return 'ODP_CDS';
    if (context === 'BW') return 'ODP_BW';
    return 'ODP';
  }
  return xsiType;
}

/** `<description textType="3" label="..."/>` */
function parseSourceSystemDescription(body: string): string | null {
  const descRegex = /<description\b([^>]*?)(?:\/>|>)/g;
  let dm: RegExpExecArray | null;
  while ((dm = descRegex.exec(body)) !== null) {
    const dAttrs = dm[1];
    if (dAttrs.includes('textType="3"')) {
      return (/\blabel="([^"]*)"/.exec(dAttrs))?.[1] ?? null;
    }
  }
  return null;
}

export async function bwGetSourceSystem(client: BwClient, sourceSystem: string): Promise<string> {
  const url = `/sap/bw/modeling/lsys/${encodeURIComponent(sourceSystem.toLowerCase())}/a`;
  const { body, headers } = await client.get(url, LSYS_ACCEPT);

  // Root element opening tag attributes (up to first closing >)
  const rootMatch = /<lsys:sourceSystem\b([\s\S]*?)>/.exec(body);
  const rootAttrs = rootMatch?.[1] ?? '';

  const name = (/(?:^|\s)name="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;
  const rawXsiType = (/\bxsi:type="([^"]*)"/.exec(rootAttrs))?.[1] ?? '';
  const xsiType = rawXsiType.replace(/^lsys:/, '');
  // Use negative lookbehind to avoid matching xsi:type or adtcore:type
  const type = (/(?<![a-zA-Z:])type="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;

  // ODP-specific root attributes
  const context = (/\bcontext="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;
  const destination = (/\bdestination="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;
  const destinationValid = (/\bdestinationValid="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;
  const treeRemote = (/\btreeRemote="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;
  const treeReplicatable = (/\btreeReplicatable="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;

  // HANA-specific root attributes
  const hanaType = (/\bhanaType="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;
  const remoteSource = (/\bremoteSource="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;
  const database = (/\bdatabase="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;
  const schema = (/\bschema="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;
  const sdiAdapter = (/\bsdiAdapter="([^"]*)"/.exec(rootAttrs))?.[1] ?? null;

  const description = parseSourceSystemDescription(body);

  // tlogoProperties attributes
  const tlogoMatch = /<tlogoProperties\b([\s\S]*?)>/.exec(body);
  const tlogoAttrs = tlogoMatch?.[1] ?? '';
  const changedAt = (/\badtcore:changedAt="([^"]*)"/.exec(tlogoAttrs))?.[1] ?? null;
  const changedBy = (/\badtcore:changedBy="([^"]*)"/.exec(tlogoAttrs))?.[1] ?? null;

  // <objectStatus> text content
  const objectStatus = (/<objectStatus>([^<]*)<\/objectStatus>/.exec(body))?.[1] ?? null;

  // Response header (axios lowercases header names)
  const status = (headers['object_status'] as string | undefined) ?? null;

  const sourceSystemType = deriveSourceSystemType(xsiType, context, hanaType);

  const result: Record<string, unknown> = {
    name,
    xsi_type: xsiType,
    type,
    status,
    description,
    changed_at: changedAt,
    changed_by: changedBy,
    object_status: objectStatus,
    source_system_type: sourceSystemType,
  };

  if (xsiType === 'SourceSystemODP') {
    result['context'] = context;
    result['destination'] = destination;
    result['destination_valid'] = parseBoolAttr(destinationValid);
    result['tree_remote'] = parseBoolAttr(treeRemote);
    result['tree_replicatable'] = parseBoolAttr(treeReplicatable);
  } else if (xsiType === 'SourceSystemHANA') {
    result['hana_type'] = hanaType;
    result['remote_source'] = remoteSource;
    result['database'] = database;
    result['schema'] = schema;
    result['sdi_adapter'] = sdiAdapter;
  }

  return JSON.stringify(result, null, 2);
}

/**
 * Full Accept header for the remote-entity value help (multiple supported versions).
 * Built per call, not once at import — see the note on adsoAccept() in adso.ts.
 */
const valuehelpAccept = (): string => [
  'application/vnd.sap-bw-modeling.valuehelp2-v1_0_0+xml',
  MEDIA_TYPES['valuehelp'],
  'application/vnd.sap-bw-modeling.isvaluehelp-v1_0_0+xml',
].join(', ');

interface RemoteEntity {
  technical_name: string;
  entity_type: string | null;
  path_suffix: string | null;
}

/**
 * BW/4HANA value help: one `<row>` per entity, the name in `<technicalName>` and the rest
 * as `<attribute name="…" value="…"/>`.
 */
function parseValueHelp(body: string): RemoteEntity[] {
  const entities: RemoteEntity[] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(body)) !== null) {
    const rowBody = rm[1];
    const technicalName = (/<technicalName>([^<]*)<\/technicalName>/.exec(rowBody))?.[1] ?? '';

    let entityType: string | null = null;
    let pathSuffix: string | null = null;
    const attrRe = /<attribute\b([^>]*)\/>/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(rowBody)) !== null) {
      const aAttrs = am[1];
      const aName = (/\bname="([^"]*)"/.exec(aAttrs))?.[1] ?? '';
      const aValue = (/\bvalue="([^"]*)"/.exec(aAttrs))?.[1] ?? '';
      if (aName === 'ENTITY_TYPE') entityType = aValue;
      else if (aName === 'PATH_SUFFIX') pathSuffix = aValue;
    }

    entities.push({ technical_name: technicalName, entity_type: entityType, path_suffix: pathSuffix });
  }
  return entities;
}

/**
 * Classic value help: positional. A `<valueHelpCatalog>` names the columns, and each
 * `<row>` carries one bare `<value>` per column in that order — so the column list decides
 * which value is the entity name and which the type, and a release that adds a column in
 * front does not shift the result.
 */
function parseClassicValueHelp(body: string): RemoteEntity[] {
  const catalog = (/<valueHelpCatalog>([\s\S]*?)<\/valueHelpCatalog>/.exec(body))?.[1] ?? '';
  const columns = [...catalog.matchAll(/<columnname>([^<]*)<\/columnname>/g)].map((m) => m[1].trim());
  const idxEntity = columns.indexOf('ENTITY');
  const idxType = columns.indexOf('ENTITY_TYPE');
  const idxPath = columns.indexOf('PATH_SUFFIX');

  const entities: RemoteEntity[] = [];
  const values = (/<valueHelpValues>([\s\S]*?)<\/valueHelpValues>/.exec(body))?.[1] ?? '';
  for (const rm of values.matchAll(/<row>([\s\S]*?)<\/row>/g)) {
    const cells = [...rm[1].matchAll(/<value\s*\/>|<value>([\s\S]*?)<\/value>/g)]
      .map((m) => decodeXmlEntities(m[1] ?? ''));
    const at = (i: number) => (i >= 0 && cells[i] ? cells[i] : null);
    const technicalName = at(idxEntity) ?? cells[0] ?? '';
    if (!technicalName) continue;
    entities.push({ technical_name: technicalName, entity_type: at(idxType), path_suffix: at(idxPath) });
  }
  return entities;
}

/**
 * bw_list_remote_entities — read-only discovery of the remote entities (HANA views /
 * virtual tables) exposed by a source system, as offered on the DataSource proposal page.
 *
 * The returned technical_name is exactly what binds into the adapter externalObject when
 * creating a DataSource via bw_create_datasource.
 */
export async function bwListRemoteEntities(
  client: BwClient,
  sourceSystem: string,
  searchPattern: string = '*',
  resultSize: number = 200,
): Promise<string> {
  const ssUpper = sourceSystem.toUpperCase();
  const classic = cachedPlatform()?.platform === 'classic';

  // The value help sits at a different address on a classic release, with different
  // parameter names — `rsdsint` is not published there and answers HTTP 404, which made
  // this look like a resource a 7.5 system simply does not have. It does; it is `is`.
  const url = classic
    ? `/sap/bw/modeling/is/values/hanaentity` +
      `?sourcesystem=${encodeURIComponent(ssUpper)}` +
      `&pattern=${encodeURIComponent(searchPattern)}` +
      `&maxrows=${resultSize}`
    : `/sap/bw/modeling/rsdsint/values/hanaentity` +
      `?searchPattern=${encodeURIComponent(searchPattern)}` +
      `&sourcesystem=${encodeURIComponent(ssUpper)}` +
      `&resultSize=${resultSize}`;

  const { body } = await client.rawGet(url, { Accept: valuehelpAccept() });

  // Root <vh:valueHelp size="..." resultComplete="..."> — surface truncation info.
  const rootAttrs = (/<vh:valueHelp\b([^>]*)>/.exec(body))?.[1] ?? '';
  const sizeRaw = (/\bsize="([^"]*)"/.exec(rootAttrs))?.[1];
  const resultComplete = (/\bresultComplete="([^"]*)"/.exec(rootAttrs))?.[1] === 'true';

  const entities: RemoteEntity[] = classic ? parseClassicValueHelp(body) : parseValueHelp(body);
  const size = sizeRaw !== undefined
    ? parseInt(sizeRaw, 10)
    : parseInt((/\bvalueHelpLines="\s*(\d+)/.exec(body))?.[1] ?? '', 10) || null;

  return JSON.stringify({
    source_system: ssUpper,
    search_pattern: searchPattern,
    result_size: size,
    result_complete: resultComplete,
    count: entities.length,
    entities,
  }, null, 2);
}

/**
 * bw_create_datasource — create a DataSource on top of a remote entity, from the server's
 * field proposal, and leave it inactive. v1: local objects only ($TMP), no field/key/
 * partitioning editing. Activation is a separate step via bw_activate (object_type "rsds").
 *
 * Sequence (lock → create → unlock on the SAME session, via rawPost because the rsds compound
 * key and the copyFrom query params do not fit client.lock/create/unlock):
 *   1. POST ?action=lock with activity_context CREA → lockHandle
 *   2. POST the minimal proposal body to
 *      ?copyFromObjectName=initial&copyFromObjectType=_proposal&lockHandle=...
 *      (server derives the full segment + field structure from the remote entity)
 *   3. POST ?action=unlock
 *
 * The remote entity binds via the adapter externalObject attribute, not by name equality —
 * hanaEntity is its own parameter (defaulting to the DataSource name only as a convenience).
 */
export async function bwCreateDatasource(
  client: BwClient,
  datasourceName: string,
  sourceSystem: string,
  applicationComponent: string,
  hanaEntity?: string,
  description?: string,
): Promise<string> {
  const dsUpper = datasourceName.toUpperCase();
  const dsLower = datasourceName.toLowerCase();
  const ssUpper = sourceSystem.toUpperCase();
  const apco = applicationComponent.toUpperCase();
  // externalObject must match the remote entity's technicalName exactly — do NOT transform case.
  const externalObject = hanaEntity ?? datasourceName;
  const desc = description ?? externalObject;

  const language = process.env.BW_LANGUAGE ?? 'DE';
  const masterSystem = await resolveMasterSystem(client);
  const responsible = await resolveLogonUser(client);

  const lockUrl   = `/sap/bw/modeling/rsds/${bwSeg(dsLower)}/${ssUpper}?action=lock`;
  const unlockUrl = `/sap/bw/modeling/rsds/${bwSeg(dsLower)}/${ssUpper}?action=unlock`;

  // Step 1: Lock (CREA) — establishes the enqueue session + CSRF on this client.
  const csrf = await client.getCsrfToken();
  const lockResponse = await client.rawPost(lockUrl, '', {
    'activity_context': 'CREA',
    'Accept': RSDS_ACCEPT,
    'x-csrf-token': csrf,
  });
  const lockHandle = (/<LOCK_HANDLE>([^<]+)<\/LOCK_HANDLE>/.exec(lockResponse.body))?.[1] ?? '';
  if (!lockHandle) {
    throw new Error(`No <LOCK_HANDLE> in CREA lock response:\n${lockResponse.body}`);
  }

  // Step 2: Create from proposal (with lockHandle). Server materialises the full structure.
  const createUrl =
    `/sap/bw/modeling/rsds/${bwSeg(dsLower)}/${ssUpper}` +
    `?copyFromObjectName=initial&copyFromObjectType=_proposal&lockHandle=${encodeURIComponent(lockHandle)}`;

  const postBody = `<?xml version="1.0" encoding="UTF-8"?>
<dataSource:dataSource
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xmlns:adtcore="http://www.sap.com/adt/core"
  xmlns:dataSource="http://www.sap.com/bw/modeling/DataSource.ecore"
  applicationComponent="${apco}"
  name="${dsUpper}"
  sourceSystemName="${ssUpper}"
  type="D">
  <description label="${desc}" textType="3"/>
  <adapter xsi:type="dataSource:ExtractorHANA" category="E" currentlyUsed="true"
           name="HANA" externalObject="${externalObject}" pathSuffix=""/>
  <tlogoProperties adtcore:language="${language}" adtcore:name="${dsUpper}"
                   adtcore:type="RSDS" adtcore:masterLanguage="${language}"
                   adtcore:masterSystem="${masterSystem}" adtcore:responsible="${responsible}">
    <adtcore:packageRef adtcore:name="$TMP"/>
  </tlogoProperties>
</dataSource:dataSource>`;

  try {
    await client.rawPost(createUrl, postBody, {
      'Development-Class': '$TMP',
      'Content-Type': MEDIA_TYPES['rsds'],
      'Accept': MEDIA_TYPES['rsds'],
      'x-csrf-token': csrf,
    });
  } finally {
    // Step 3: Unlock on the same session, even if create failed.
    await client.rawPost(unlockUrl, '', {
      'Content-Type': MEDIA_TYPES['rsds'],
      'Accept': MEDIA_TYPES['rsds'],
      'x-csrf-token': csrf,
    });
  }

  // Read back the derived structure so the caller sees what the proposal produced.
  const structure = await bwGetDatasource(client, dsLower, ssUpper, 'text');

  const header = [
    `DataSource created (inactive): ${dsUpper} / ${ssUpper}`,
    `Package: $TMP (local)`,
    `Application Component: ${apco}`,
    `HANA entity bound (adapter externalObject): ${externalObject}`,
    '',
    `Next step: activate with bw_activate — object_type "rsds", object_name "${dsUpper}", ` +
      `source_system "${ssUpper}", lock_handle "".`,
    '',
    '── Read-back (GET .../m) ──',
  ].join('\n');

  return `${header}\n${structure}`;
}

export async function bwPreviewDatasource(
  client: BwClient,
  datasourceName: string,
  sourceSystem: string,
  records: number = 20,
): Promise<string> {
  const structureUrl = `/sap/bw/modeling/rsds/${bwSeg(datasourceName)}/${sourceSystem.toUpperCase()}/m`;
  const { body: structureBody } = await client.get(structureUrl, RSDS_ACCEPT);

  const segMatch = /<segment\b[^>]*ID="0001"[^>]*>([\s\S]*?)<\/segment>/.exec(structureBody);
  const segBody = segMatch?.[1] ?? '';

  const fieldEntries: Array<{ name: string; position: number }> = [];
  const fieldRe = /<field\b([\s\S]*?)>([\s\S]*?)<\/field>/g;
  let fm: RegExpExecArray | null;
  while ((fm = fieldRe.exec(segBody)) !== null) {
    const fTag = fm[1];
    const fBody = fm[2];
    const fieldName = (/\bname="([^"]*)"/.exec(fTag))?.[1] ?? '';
    const fpMatch = /<fieldProperties\b([\s\S]*?)(?:\/>|>)/.exec(fBody);
    const fpAttrs = fpMatch?.[1] ?? '';
    const transferRaw = (/\btransfer="([^"]*)"/.exec(fpAttrs))?.[1];
    if (transferRaw === 'false') continue;
    const posRaw = (/\bposition="([^"]*)"/.exec(fpAttrs))?.[1];
    const position = posRaw !== undefined ? parseInt(posRaw, 10) : 0;
    fieldEntries.push({ name: fieldName, position });
  }
  fieldEntries.sort((a, b) => a.position - b.position);
  const fieldNames = fieldEntries.map(f => f.name);

  const url = `/sap/bw/modeling/rsdsint/dataprev/${bwSegUpper(datasourceName)}/${sourceSystem.toUpperCase()}?records=${records}&external=true`;
  const csrfToken = await client.getCsrfToken();
  const { body: previewBody } = await client.rawPost(url, '', {
    'x-csrf-token': csrfToken,
    'X-sap-adt-profiling': 'server-time',
  });

  const contentMatch = /<simpleParams\b[^>]*\bcontent="([^"]*)"/.exec(previewBody);
  const content = contentMatch?.[1] ?? '';
  const decoded = Buffer.from(content, 'base64').toString('utf-8');
  // An empty content is the system saying "nothing to show" — a file DataSource whose file is
  // not on the application server answers like this — not a malformed answer.
  const parsed = (decoded.trim() ? JSON.parse(decoded) : {}) as { T_DATA_0001?: string[][] };
  const rows: string[][] = parsed['T_DATA_0001'] ?? [];

  const summaryHeader = [
    `DataSource: ${datasourceName.toUpperCase()} / Source System: ${sourceSystem.toUpperCase()}`,
    `Records: ${rows.length} (requested: ${records})`,
  ].join('\n');

  if (rows.length === 0) {
    return `${summaryHeader}\n(no data returned)`;
  }

  const columnCount = rows[0].length;
  let headers: string[];
  let mismatchWarning: string | null = null;
  if (fieldNames.length !== columnCount) {
    headers = Array.from({ length: columnCount }, (_, i) => `COL_${i + 1}`);
    mismatchWarning = `Warning: field count mismatch (fields: ${fieldNames.length}, columns: ${columnCount}) — column names may be incorrect.`;
  } else {
    headers = fieldNames;
  }

  const MAX_WIDTH = 30;
  const truncate = (s: string): string => (s.length > MAX_WIDTH ? s.slice(0, 27) + '...' : s);

  const truncatedRows = rows.map(row => row.map(truncate));
  const truncatedHeaders = headers.map(truncate);

  const widths: number[] = truncatedHeaders.map((h, i) => {
    let w = h.length;
    for (const row of truncatedRows) {
      const cell = row[i] ?? '';
      if (cell.length > w) w = cell.length;
    }
    return Math.min(w, MAX_WIDTH);
  });

  const formatRow = (cells: string[]): string =>
    cells.map((c, i) => c.padEnd(widths[i])).join(' ');

  const headerLine = formatRow(truncatedHeaders);
  const sepLine = widths.map(w => '-'.repeat(w)).join(' ');

  const lines: string[] = [summaryHeader, '', headerLine, sepLine];
  for (const row of truncatedRows) {
    const cells = headers.map((_, i) => row[i] ?? '');
    lines.push(formatRow(cells));
  }
  if (mismatchWarning) {
    lines.push('');
    lines.push(mismatchWarning);
  }

  return lines.join('\n');
}

// ── bwChangeDatasourceDelta ─────────────────────────────────────────────────────

export interface ChangeDatasourceDeltaArgs {
  datasourceName: string;
  sourceSystem: string;
  deltaProcess: string;
}

/**
 * bw_change_datasource_delta — change the delta process (deltaProperties@delta) of a
 * DataSource. Full read-modify-write on the RSDS /m resource. Activation is separate
 * (bw_activate, object_type "rsds"). See payloads/change_datasource_delta.md.
 */
export async function bwChangeDatasourceDelta(
  client: BwClient,
  args: ChangeDatasourceDeltaArgs
): Promise<string> {
  const dsUpper = args.datasourceName.toUpperCase();
  const dsLower = args.datasourceName.toLowerCase();
  const ssUpper = args.sourceSystem.toUpperCase();
  const mUrl = `/sap/bw/modeling/rsds/${bwSegUpper(dsUpper)}/${ssUpper}/m`;

  // 1. Read current full body (this exact XML is PUT back with one attribute changed).
  const { body: current } = await client.rawGet(mUrl, { Accept: RSDS_ACCEPT });

  const dpMatch = /<deltaProperties\b[^>]*\bdelta="([^"]*)"[^>]*>/.exec(current);
  if (!dpMatch) {
    return JSON.stringify({
      success: false,
      message: 'No <deltaProperties delta="..."> element found in the DataSource body.',
    }, null, 2);
  }
  const currentDelta = dpMatch[1];

  // Validate against the admissible delta values enumerated in the adapter block.
  const admBlock = (/<admissibleAttributes>([\s\S]*?)<\/admissibleAttributes>/.exec(current))?.[1] ?? '';
  const allowed: string[] = [];
  const deltaRe = /<delta>([^<]*)<\/delta>/g;
  let dm: RegExpExecArray | null;
  while ((dm = deltaRe.exec(admBlock)) !== null) allowed.push(dm[1]);
  // The empty string means "remove the delta process", which the tool documents and which
  // is not one of the admissible values — checking it against that list made the documented
  // way back from a delta impossible, so a delta could be set and never taken off again.
  if (args.deltaProcess !== '' && allowed.length > 0 && !allowed.includes(args.deltaProcess)) {
    return JSON.stringify({
      success: false,
      current_delta: currentDelta,
      requested_delta: args.deltaProcess,
      allowed_deltas: allowed,
      message: 'Requested delta process is not admissible for this DataSource.',
    }, null, 2);
  }

  // 2. Lock; capture LOCK_HANDLE and the timestamp response header for the PUT.
  // Writing requests (lock, PUT, unlock) must carry a fetched CSRF token — rawPost/rawPut
  // do not add one automatically. Reuse the same token across the whole sequence, on the
  // same cookie session (same pattern as bwCreateDatasource).
  const lockUrl = `/sap/bw/modeling/rsds/${bwSeg(dsLower)}/${ssUpper}?action=lock`;
  const unlockUrl = `/sap/bw/modeling/rsds/${bwSeg(dsLower)}/${ssUpper}?action=unlock`;
  const csrf = await client.getCsrfToken();
  const lockRes = await client.rawPost(lockUrl, '', { Accept: RSDS_ACCEPT, 'x-csrf-token': csrf, ...lockSessionHeader() });
  const lockHandle = (/<LOCK_HANDLE>([^<]+)<\/LOCK_HANDLE>/.exec(lockRes.body))?.[1] ?? '';
  if (!lockHandle) {
    return JSON.stringify({
      success: false,
      message: `No <LOCK_HANDLE> in lock response:\n${lockRes.body}`,
    }, null, 2);
  }
  const timestamp = (lockRes.headers['timestamp'] as string | undefined) ?? '';

  try {
    // 3. Replace only deltaProperties@delta (anchored so the adapter's delta="" is untouched).
    const modified = current.replace(
      /(<deltaProperties\b[^>]*\bdelta=")[^"]*(")/,
      `$1${args.deltaProcess}$2`
    );

    // 4. PUT the full modified body.
    const putUrl = `${mUrl}?lockHandle=${encodeURIComponent(lockHandle)}`;
    const putRes = await client.rawPut(putUrl, modified, {
      'Content-Type': `application/xml, ${MEDIA_TYPES['rsds']}`,
      Accept: MEDIA_TYPES['rsds'],
      'x-csrf-token': csrf,
      ...(timestamp ? { timestamp } : {}),
    });

    const hasError = putRes.body.includes('messageType="Error"');
    const title = (/<atom:title>([^<]*)<\/atom:title>/.exec(putRes.body))?.[1] ?? '';

    const result: Record<string, unknown> = {
      success: !hasError,
      datasource: dsUpper,
      source_system: ssUpper,
      previous_delta: currentDelta,
      new_delta: args.deltaProcess,
    };
    if (title) result['message'] = title;
    if (!hasError) {
      result['next_step'] =
        'DataSource is inactive. Activate with bw_activate (object_type "rsds", pass source_system).';
    }
    return JSON.stringify(result, null, 2);
  } finally {
    // 5. Release the enqueue (best-effort, also on failure).
    try {
      await client.rawPost(unlockUrl, '', { Accept: RSDS_ACCEPT, 'x-csrf-token': csrf });
    } catch {
      // ignore unlock failure
    }
  }
}

// ── bwSetDatasourceFields ────────────────────────────────────────────────────────

export interface SetDatasourceFieldsArgs {
  datasourceName: string;
  sourceSystem: string;
  fields?: Array<{ name: string; transfer: boolean }>;
  languageField?: string;
  transport?: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type TransferChange = { name: string; transfer: boolean; previous: boolean };
type SkippedField = { name: string; reason: string };
type SegmentChange = { languageField: string; previous: string };

/** Set the transfer flag of one field in the RSDS body, or record why it is skipped. */
function applyFieldTransfer(
  modified: string,
  f: { name: string; transfer: boolean },
  changed: TransferChange[],
  skipped: SkippedField[]
): string {
  const nameEsc = escapeRegExp(f.name);
  const fpRe = new RegExp(
    String.raw`<field name="${nameEsc}"[^>]*>[\s\S]*?<fieldProperties\b([^>]*)\/>`
  );
  const fpMatch = modified.match(fpRe);
  if (!fpMatch) {
    skipped.push({ name: f.name, reason: 'field not found' });
    return modified;
  }
  const fpAttrs = fpMatch[1];
  const previous = /\btransfer="true"/.test(fpAttrs);
  const transferNotAllowed = /\btransferNotAllowed="true"/.test(fpAttrs);
  if (f.transfer && transferNotAllowed) {
    skipped.push({ name: f.name, reason: 'transfer not allowed for this field' });
    return modified;
  }
  // Replace transfer only within this field's fieldProperties element.
  const replaceRe = new RegExp(
    String.raw`(<field name="${nameEsc}"[^>]*>[\s\S]*?<fieldProperties\b[^>]*\btransfer=")[^"]*(")`
  );
  const updated = modified.replace(replaceRe, `$1${f.transfer ? 'true' : 'false'}$2`);
  changed.push({ name: f.name, transfer: f.transfer, previous });
  return updated;
}

function datasourceFieldsPutHeaders(timestamp: string, transport: string | undefined, csrf: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': `application/xml, ${MEDIA_TYPES['rsds']}`,
    Accept: MEDIA_TYPES['rsds'],
  };
  if (timestamp) headers['timestamp'] = timestamp;
  if (transport) headers['Transport-Lock-Holder'] = transport;
  headers['x-csrf-token'] = csrf;
  return headers;
}

function datasourceFieldsResult(
  putBody: string,
  dsUpper: string,
  ssUpper: string,
  changed: TransferChange[],
  skipped: SkippedField[],
  segmentChange: SegmentChange | undefined
): string {
  const hasError = putBody.includes('messageType="Error"');
  const title = (/<atom:title>([^<]*)<\/atom:title>/.exec(putBody))?.[1] ?? '';

  const result: Record<string, unknown> = {
    success: !hasError,
    datasource: dsUpper,
    source_system: ssUpper,
    changed,
  };
  if (segmentChange) result['segment_change'] = segmentChange;
  if (skipped.length > 0) result['skipped'] = skipped;
  if (title) result['message'] = title;
  if (!hasError) {
    result['next_step'] =
      'DataSource is inactive. Activate with bw_activate (object_type "rsds", pass source_system and, if transportable, transport).';
  }
  return JSON.stringify(result, null, 2);
}

/**
 * bw_set_datasource_fields — set the transfer flag (fieldProperties@transfer) of one or
 * more DataSource fields. Full read-modify-write on the RSDS /m resource. Only
 * fieldProperties@transfer is changed; the adapter fieldMapping is left untouched.
 * Activation is separate (bw_activate, object_type "rsds"). See payloads/set_datasource_fields.md.
 */
export async function bwSetDatasourceFields(
  client: BwClient,
  args: SetDatasourceFieldsArgs
): Promise<string> {
  const dsUpper = args.datasourceName.toUpperCase();
  const dsLower = args.datasourceName.toLowerCase();
  const ssUpper = args.sourceSystem.toUpperCase();
  const mUrl = `/sap/bw/modeling/rsds/${bwSegUpper(dsUpper)}/${ssUpper}/m`;

  const hasFields = !!args.fields && args.fields.length > 0;
  if (!hasFields && args.languageField === undefined) {
    return JSON.stringify({ success: false, message: 'Neither fields nor language_field given.' }, null, 2);
  }

  // 1. Read current full body.
  const { body: current } = await client.rawGet(mUrl, { Accept: RSDS_ACCEPT });

  // Resolve each requested field against its <field>/<fieldProperties>.
  const changed: TransferChange[] = [];
  const skipped: SkippedField[] = [];
  let modified = current;

  for (const f of args.fields ?? []) {
    modified = applyFieldTransfer(modified, f, changed, skipped);
  }

  // Segment-level languageField patch (primary segment only). The GET serialization
  // is round-tripped back with just this one attribute value changed.
  let segmentChange: SegmentChange | undefined;
  if (args.languageField !== undefined) {
    const prev = (/<segment\b[^>]*\blanguageField="([^"]*)"/.exec(modified))?.[1];
    if (prev === undefined) {
      skipped.push({ name: 'languageField', reason: 'no languageField attribute on segment' });
    } else {
      modified = modified.replace(
        /(<segment\b[^>]*\blanguageField=")[^"]*(")/,
        `$1${args.languageField}$2`
      );
      segmentChange = { languageField: args.languageField, previous: prev };
    }
  }

  if (changed.length === 0 && segmentChange === undefined) {
    return JSON.stringify({
      success: false,
      datasource: dsUpper,
      source_system: ssUpper,
      skipped,
      message: 'No fields were changed.',
    }, null, 2);
  }

  // 2. Lock; capture LOCK_HANDLE and the timestamp response header.
  const lockUrl = `/sap/bw/modeling/rsds/${bwSeg(dsLower)}/${ssUpper}?action=lock`;
  const unlockUrl = `/sap/bw/modeling/rsds/${bwSeg(dsLower)}/${ssUpper}?action=unlock`;
  const csrf = await client.getCsrfToken();
  const lockRes = await client.rawPost(lockUrl, '', { Accept: RSDS_ACCEPT, 'x-csrf-token': csrf, ...lockSessionHeader() });
  const lockHandle = (/<LOCK_HANDLE>([^<]+)<\/LOCK_HANDLE>/.exec(lockRes.body))?.[1] ?? '';
  if (!lockHandle) {
    return JSON.stringify({
      success: false,
      message: `No <LOCK_HANDLE> in lock response:\n${lockRes.body}`,
    }, null, 2);
  }
  const timestamp = (lockRes.headers['timestamp'] as string | undefined) ?? '';

  try {
    // 3. PUT. corrNr (camelCase!) + Transport-Lock-Holder only when a transport is used.
    const query = args.transport
      ? `?corrNr=${encodeURIComponent(args.transport)}&lockHandle=${encodeURIComponent(lockHandle)}`
      : `?lockHandle=${encodeURIComponent(lockHandle)}`;
    const headers = datasourceFieldsPutHeaders(timestamp, args.transport, csrf);

    const putRes = await client.rawPut(`${mUrl}${query}`, modified, headers);
    return datasourceFieldsResult(putRes.body, dsUpper, ssUpper, changed, skipped, segmentChange);
  } finally {
    try {
      await client.rawPost(unlockUrl, '', { Accept: RSDS_ACCEPT, 'x-csrf-token': csrf });
    } catch {
      // ignore unlock failure
    }
  }
}
