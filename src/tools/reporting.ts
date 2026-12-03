import { BwClient } from '../bw-client.js';
import { resolveLogonUser } from './logon_user.js';
import { statisticsForCall, statObjectName } from './query_statistics.js';

const BICS_ACCEPT = 'application/vnd.sap.bw.modeling.bicsresponse-v1_1_0+xml';
const BICS_CONTENT_TYPE = 'application/vnd.sap.bw.modeling.bicsrequest-v1_1_0+xml';
const VALUE_HELP_ACCEPT = 'application/vnd.sap-bw-modeling.isvaluehelp-v1_0_0+xml';

export interface InfoObjectState {
  name: string;
  id: string;
  axis: string;
  hierarchy?: {
    id: string;
    name: string;
    hryId: string;
    hryDateFrom?: string;
    hryDateTo?: string;
  };
  filterValues?: Array<{
    low?: string;
    lowInt?: string;
    lowText?: string;
    high?: string;
    op?: string;
    sign?: string;
    nodeId?: number;
    /** InfoObject of a hierarchy node: 0HIER_NODE for a text node, else the characteristic. */
    nodeType?: string;
  }>;
}

/**
 * The node type a filter value goes out with, or undefined for a plain member.
 *
 * The reporting endpoint selects a hierarchy node only through the `nodeName` attribute of a
 * selectValue, which it looks up among the node types of the query's hierarchy; `nodeId` is
 * read and not used. A value sent with nodeId=1 alone is filtered as an ordinary member —
 * "No data available" for a node key. Without an explicit type, a node is taken to be a
 * characteristic value: of the characteristic itself, or of the attribute for a navigation
 * attribute (CHAR__ATTR).
 */
export function nodeTypeOf(iobjName: string, fv: { nodeId?: number; nodeType?: string }): string | undefined {
  if (fv.nodeType) return fv.nodeType;
  if (fv.nodeId !== 1) return undefined;
  const sep = iobjName.lastIndexOf('__');
  return sep >= 0 ? iobjName.slice(sep + 2) : iobjName;
}

export interface DrillOperation {
  axis: 'ROWS' | 'COLUMNS';
  drill_state: 3 | 2;
  tuple_idx: number;
  element_idx: number;
}

export interface VariableInput {
  name: string;
  id: string;
  txt?: string;
  altName?: string;
  type?: string;
  inputEnabled?: boolean;
  mandatory?: boolean;
  iobj?: string;
  values: Array<{
    low: string;
    high?: string;
    op?: string;
    sign?: string;
  }>;
}

// ── XML helpers ────────────────────────────────────────────────────────────────

function attr(s: string, name: string): string | null {
  const m = s.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m
    ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    : null;
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Parsing ────────────────────────────────────────────────────────────────────

interface TupleValue {
  id: string;
  sid: string;
  selType: string;
  extKey: string;
  intKey: string;
  txt: string;
  drillSt?: string;
  dispLvl?: string;
}

interface Tuple {
  tid: string;
  values: TupleValue[];
}

interface TupleSection {
  headers: Array<{ name: string; txt: string; id: string }>;
  tuples: Tuple[];
}

function parseQueryViewAttrs(xml: string): Record<string, string | null> {
  const m = xml.match(/<queryView\b([\s\S]*?)>/);
  const a = m?.[1] ?? '';
  return {
    name: attr(a, 'name'),
    txt: attr(a, 'txt'),
    dataRollup: attr(a, 'dataRollup'),
  };
}

interface MetaData {
  infoProvider: string | null;
  infoProviderText: string | null;
  keyFigures: Array<{ name: string; txt: string; id: string; dataType: string }>;
  characteristics: Array<{ name: string; txt: string; id: string; axis: string; isStructure: string }>;
}

function parseMetaData(xml: string): MetaData | null {
  const mdMatch = xml.match(/<metaData\b([\s\S]*?)>([\s\S]*?)<\/metaData>/);
  if (!mdMatch) return null;
  const mdAttrs = mdMatch[1];
  const mdBody = mdMatch[2];

  const keyFigures: MetaData['keyFigures'] = [];
  const kfBlock = mdBody.match(/<keyFigures>([\s\S]*?)<\/keyFigures>/)?.[1] ?? '';
  const entryRe = /<entry\b([\s\S]*?)(?:\/>|>)/g;
  let em: RegExpExecArray | null;
  while ((em = entryRe.exec(kfBlock)) !== null) {
    const a = em[1];
    keyFigures.push({
      name: attr(a, 'name') ?? '',
      txt: attr(a, 'txt') ?? '',
      id: attr(a, 'id') ?? '',
      dataType: attr(a, 'dataType') ?? '',
    });
  }

  const characteristics: MetaData['characteristics'] = [];
  const chaBlock = mdBody.match(/<characteristics>([\s\S]*?)<\/characteristics>/)?.[1] ?? '';
  entryRe.lastIndex = 0;
  while ((em = entryRe.exec(chaBlock)) !== null) {
    const a = em[1];
    characteristics.push({
      name: attr(a, 'name') ?? '',
      txt: attr(a, 'txt') ?? '',
      id: attr(a, 'id') ?? '',
      axis: attr(a, 'axis') ?? '',
      isStructure: attr(a, 'isStructure') ?? 'false',
    });
  }

  return {
    infoProvider: attr(mdAttrs, 'infoProvider'),
    infoProviderText: attr(mdAttrs, 'infoProviderText'),
    keyFigures,
    characteristics,
  };
}

interface SelectValue {
  low: string;
  high?: string;
  op: string;
  sign: string;
  presentationMode: string;
}

interface Variable {
  id: string;
  name: string;
  altName: string;
  txt: string;
  iobj: string;
  mandatory: string;
  inputEnabled: string;
  selectValues: SelectValue[];
}

interface VariablesContainer {
  size: string | null;
  inputRequired: string | null;
  variables: Variable[];
}

function parseVariablesContainer(xml: string): VariablesContainer | null {
  const vcMatch = xml.match(/<variablesContainer\b([\s\S]*?)>([\s\S]*?)<\/variablesContainer>/);
  if (!vcMatch) return null;
  const vcAttrs = vcMatch[1];
  const vcBody = vcMatch[2];

  const variables: Variable[] = [];
  const varRe = /<variable\b([\s\S]*?)>([\s\S]*?)<\/variable>/g;
  let vm: RegExpExecArray | null;
  while ((vm = varRe.exec(vcBody)) !== null) {
    const vAttrs = vm[1];
    const vBody = vm[2];
    const selectValues: SelectValue[] = [];
    const svRe = /<selectValue\b([\s\S]*?)(?:\/>|>)/g;
    let sv: RegExpExecArray | null;
    while ((sv = svRe.exec(vBody)) !== null) {
      const svA = sv[1];
      const high = attr(svA, 'high');
      const svObj: SelectValue = {
        low: attr(svA, 'low') ?? '',
        op: attr(svA, 'op') ?? '',
        sign: attr(svA, 'sign') ?? '',
        presentationMode: attr(svA, 'presentationMode') ?? '',
      };
      if (high !== null) svObj.high = high;
      selectValues.push(svObj);
    }
    variables.push({
      id: attr(vAttrs, 'id') ?? '',
      name: attr(vAttrs, 'name') ?? '',
      altName: attr(vAttrs, 'altName') ?? '',
      txt: attr(vAttrs, 'txt') ?? '',
      iobj: attr(vAttrs, 'iobj') ?? '',
      mandatory: attr(vAttrs, 'mandatory') ?? '',
      inputEnabled: attr(vAttrs, 'inputEnabled') ?? '',
      selectValues,
    });
  }

  return {
    size: attr(vcAttrs, 'size'),
    inputRequired: attr(vcAttrs, 'inputRequired'),
    variables,
  };
}

interface SpaceFilter {
  id: string;
  name: string;
  selectValues: Array<{ lowInt: string; op: string; sign: string }>;
}

function parseSpace(xml: string): SpaceFilter[] {
  const spaceMatch = xml.match(/<space>([\s\S]*?)<\/space>/);
  if (!spaceMatch) return [];
  const result: SpaceFilter[] = [];
  const ioRe = /<infoObject\b([\s\S]*?)>([\s\S]*?)<\/infoObject>/g;
  let io: RegExpExecArray | null;
  while ((io = ioRe.exec(spaceMatch[1])) !== null) {
    const ioAttrs = io[1];
    const ioBody = io[2];
    const selectValues: SpaceFilter['selectValues'] = [];
    const svRe = /<selectValue\b([\s\S]*?)(?:\/>|>)/g;
    let sv: RegExpExecArray | null;
    while ((sv = svRe.exec(ioBody)) !== null) {
      const svA = sv[1];
      selectValues.push({
        lowInt: attr(svA, 'lowInt') ?? attr(svA, 'low') ?? '',
        op: attr(svA, 'op') ?? '',
        sign: attr(svA, 'sign') ?? '',
      });
    }
    result.push({
      id: attr(ioAttrs, 'id') ?? '',
      name: attr(ioAttrs, 'name') ?? '',
      selectValues,
    });
  }
  return result;
}

interface ResultSet {
  fromRow: string;
  toRow: string;
  columnHeaders: Array<{ name: string; txt: string; id: string }>;
  columnTuples: Tuple[];
  rowHeaders: Array<{ name: string; txt: string; id: string }>;
  rowTuples: Tuple[];
  cells: Array<{ crv: string; txt: string; row: string; col: string; mcu?: boolean }>;
}

function parseTupleSection(sectionXml: string): TupleSection {
  const headersBlock = sectionXml.match(/<headers>([\s\S]*?)<\/headers>/)?.[1] ?? '';
  const headers: TupleSection['headers'] = [];
  const hRe = /<entry\b([\s\S]*?)(?:\/>|>)/g;
  let hm: RegExpExecArray | null;
  while ((hm = hRe.exec(headersBlock)) !== null) {
    const ha = hm[1];
    headers.push({ name: attr(ha, 'name') ?? '', txt: attr(ha, 'txt') ?? '', id: attr(ha, 'id') ?? '' });
  }

  const tuplesBlock = sectionXml.match(/<tuples\b[^>]*>([\s\S]*?)<\/tuples>/)?.[1] ?? '';
  const tuples: Tuple[] = [];
  const tRe = /<tuple\b([\s\S]*?)>([\s\S]*?)<\/tuple>/g;
  let tm: RegExpExecArray | null;
  while ((tm = tRe.exec(tuplesBlock)) !== null) {
    const tAttrs = tm[1];
    const tBody = tm[2];
    const values: TupleValue[] = [];
    const vRe = /<value\b([\s\S]*?)(?:\/>|>)/g;
    let vm: RegExpExecArray | null;
    while ((vm = vRe.exec(tBody)) !== null) {
      const va = vm[1];
      const v: TupleValue = {
        id: attr(va, 'id') ?? '',
        sid: attr(va, 'sid') ?? '',
        selType: attr(va, 'selType') ?? '',
        extKey: attr(va, 'extKey') ?? '',
        intKey: attr(va, 'intKey') ?? '',
        txt: attr(va, 'txt') ?? '',
      };
      const drillSt = attr(va, 'drillSt');
      const dispLvl = attr(va, 'dispLvl');
      if (drillSt !== null) v.drillSt = drillSt;
      if (dispLvl !== null) v.dispLvl = dispLvl;
      values.push(v);
    }
    tuples.push({ tid: attr(tAttrs, 'tid') ?? '', values });
  }

  return { headers, tuples };
}

function parseResultSet(xml: string): ResultSet {
  if (/<resultSet\s*\/>/.test(xml)) {
    return {
      fromRow: '0',
      toRow: '1000',
      columnHeaders: [],
      columnTuples: [],
      rowHeaders: [],
      rowTuples: [],
      cells: [],
    };
  }

  const rsMatch = xml.match(/<resultSet\b([\s\S]*?)>([\s\S]*?)<\/resultSet>/);
  const rsAttrs = rsMatch?.[1] ?? '';
  const rsBody = rsMatch?.[2] ?? '';

  const columnsMatch = rsBody.match(/<columns\b[^>]*>([\s\S]*?)<\/columns>/);
  const rowsMatch = rsBody.match(/<rows\b[^>]*>([\s\S]*?)<\/rows>/);
  const colParsed = columnsMatch ? parseTupleSection(columnsMatch[1]) : { headers: [], tuples: [] };
  const rowParsed = rowsMatch ? parseTupleSection(rowsMatch[1]) : { headers: [], tuples: [] };

  const cells: ResultSet['cells'] = [];
  const dataBlock = rsBody.match(/<data\b[^>]*>([\s\S]*?)<\/data>/)?.[1] ?? '';
  const cellRe = /<cell\b([\s\S]*?)(?:\/>|>)/g;
  let cm: RegExpExecArray | null;
  while ((cm = cellRe.exec(dataBlock)) !== null) {
    const ca = cm[1];
    cells.push({
      crv: attr(ca, 'crv') ?? '',
      txt: attr(ca, 'txt') ?? '',
      row: attr(ca, 'row') ?? '',
      col: attr(ca, 'col') ?? '',
      mcu: attr(ca, 'mcu') === 'true',
    });
  }

  return {
    fromRow: attr(rsAttrs, 'fromRow') ?? '0',
    toRow: attr(rsAttrs, 'toRow') ?? '1000',
    columnHeaders: colParsed.headers,
    columnTuples: colParsed.tuples,
    rowHeaders: rowParsed.headers,
    rowTuples: rowParsed.tuples,
    cells,
  };
}

function parseMessages(xml: string): Array<{ type: string; txt: string }> {
  const msgMatch = xml.match(/<messages>([\s\S]*?)<\/messages>/);
  if (!msgMatch) return [];
  const msgs: Array<{ type: string; txt: string }> = [];
  const eRe = /<entry\b([\s\S]*?)(?:\/>|>)/g;
  let em: RegExpExecArray | null;
  while ((em = eRe.exec(msgMatch[1])) !== null) {
    const ea = em[1];
    msgs.push({ type: attr(ea, 'type') ?? '', txt: attr(ea, 'txt') ?? '' });
  }
  return msgs;
}

// ── Text rendering ──────────────────────────────────────────────────────────────

// Renders a human-readable label for a tuple's values.
// Handles: normal members, hierarchy nodes (negative sid), TOTAL rows,
// structure members (selType STRU1/STRU2 — identical rendering for both),
// and REST_H (not assigned) nodes.
// When a tuple has multiple values (multi-dimension drilldown), labels are
// joined with ' / '.
function tupleLabel(values: TupleValue[]): string {
  return values.map(v => {
    if (v.selType === 'TOTAL' || v.intKey === 'SUMME') return 'Total';
    if (v.intKey === 'REST_H') return '(not assigned)';
    const sid = parseInt(v.sid, 10);
    const label = v.txt || v.extKey || v.intKey;
    if (sid < 0) {
      const lvl = parseInt(v.dispLvl ?? '0', 10);
      const indent = '  '.repeat(lvl);
      const prefix = v.drillSt === '3' ? '+' : '+--';
      return `${indent}${prefix} ${label}`;
    }
    if ((v.selType === 'STRU1' || v.selType === 'STRU2') && v.dispLvl !== undefined) {
      const lvl = parseInt(v.dispLvl, 10);
      const indent = '  '.repeat(lvl);
      const prefix = v.drillSt === '3' ? 'v ' : v.drillSt === '2' ? '> ' : '';
      return `${indent}${prefix}${label}`;
    }
    return label;
  }).filter(s => s).join(' / ');
}

export interface Paging {
  fromRow: number;
  toRow: number;
  /** One row beyond the page was requested to learn whether the result continues. */
  probed: boolean;
}

function renderQueryDataText(xml: string, isGet: boolean, findings: string[] = [], paging?: Paging): string {
  const lines: string[] = [];

  // 1. Header
  const metaData = isGet ? parseMetaData(xml) : null;
  pushHeader(lines, xml, metaData);

  const rs = parseResultSet(xml);
  pushPaging(lines, rs, paging);

  // 2. Variables
  pushVariables(lines, parseVariablesContainer(xml));

  // 3. Background filters from <space>
  pushSpaceFilters(lines, parseSpace(xml));

  // 4. Result table
  pushResultTable(lines, rs);

  if (findings.length > 0) {
    lines.push('');
    lines.push('── Not applied ──');
    for (const f of findings) lines.push(`  ${f}`);
  }

  // 5. Messages
  pushMessages(lines, parseMessages(xml));

  // 6. Metadata (GET only)
  if (isGet && metaData) pushMetaData(lines, metaData);

  return lines.join('\n');
}

function pushHeader(lines: string[], xml: string, metaData: MetaData | null): void {
  const viewAttrs = parseQueryViewAttrs(xml);
  lines.push(`Query/Provider: ${viewAttrs.name ?? ''}`);
  if (viewAttrs.txt) lines.push(`Description: ${viewAttrs.txt}`);

  if (metaData) {
    lines.push(`InfoProvider: ${metaData.infoProvider ?? ''}${metaData.infoProviderText ? ` (${metaData.infoProviderText})` : ''}`);
  }
  if (viewAttrs.dataRollup) lines.push(`Data as of: ${viewAttrs.dataRollup}`);
}

function pushPaging(lines: string[], rs: ResultSet, paging?: Paging): void {
  // BICS reports no total row count; the extra row asked for says whether the result goes on.
  let more: boolean | undefined;
  if (paging?.probed) {
    const pageSize = paging.toRow - paging.fromRow;
    more = rs.rowTuples.length > pageSize;
    if (more) rs.rowTuples = rs.rowTuples.slice(0, pageSize);
  }
  lines.push(`Row range: ${paging?.fromRow ?? rs.fromRow}–${paging?.toRow ?? rs.toRow}`);
  if (more !== undefined) {
    lines.push(more ? `More rows: yes — continue with from_row=${paging!.toRow}` : 'More rows: no');
  }
}

function variableValues(v: Variable): string {
  if (v.selectValues.length === 0) return '(not set)';
  return v.selectValues
    .map(sv => `${sv.sign}${sv.op} ${sv.low}${sv.high ? `..${sv.high}` : ''}`)
    .join(', ');
}

function pushVariables(lines: string[], vc: VariablesContainer | null): void {
  if (!vc || vc.variables.length === 0) return;
  lines.push('');
  lines.push(`── Variables (inputRequired=${vc.inputRequired}) ──`);
  const allEmpty = vc.variables.every(v => v.selectValues.length === 0);
  if (vc.inputRequired === 'true' && allEmpty) {
    lines.push('  NOTE: Input required — fill variables via POST before data is available.');
    lines.push('        Use bw_get_filter_values to look up valid characteristic values.');
  }
  for (const v of vc.variables) {
    const req = v.mandatory === 'true' ? ' [REQUIRED]' : '';
    lines.push(`  ${v.name.trimEnd()} (${v.txt})${req}: ${variableValues(v)}`);
  }
}

function pushSpaceFilters(lines: string[], spaceFilters: SpaceFilter[]): void {
  if (spaceFilters.length === 0) return;
  lines.push('');
  lines.push('── Background Filters (query-defined, read-only) ──');
  for (const f of spaceFilters) {
    const vals = f.selectValues.map(sv => `${sv.sign}${sv.op} ${sv.lowInt}`).join(', ');
    lines.push(`  ${f.name}: ${vals}`);
  }
}

function pushResultTable(lines: string[], rs: ResultSet): void {
  lines.push('');
  lines.push(`── Result (${rs.rowTuples.length} rows × ${rs.columnTuples.length} columns) ──`);

  if (rs.columnTuples.length === 0 && rs.rowTuples.length === 0) {
    lines.push('  (no data)');
    return;
  }

  const cellMap = new Map<string, { txt: string; mcu?: boolean }>();
  for (const c of rs.cells) {
    cellMap.set(`${c.row}:${c.col}`, { txt: c.txt, mcu: c.mcu });
  }

  const colLabels = rs.columnTuples.map(ct => tupleLabel(ct.values));
  const rowAxisLabels = rs.rowHeaders.map(h => h.txt || h.name);

  lines.push([...rowAxisLabels, ...colLabels].join(' | '));
  lines.push('-'.repeat(Math.min(200, [...rowAxisLabels, ...colLabels].join(' | ').length)));

  for (let ri = 0; ri < rs.rowTuples.length; ri++) {
    const rt = rs.rowTuples[ri];
    const rowIdx = ri + 1;
    const isTotal = rt.values.some(v => v.selType === 'TOTAL' || v.intKey === 'SUMME');
    if (isTotal) lines.push('');

    const rowLabel = tupleLabel(rt.values);
    const cellValues = rs.columnTuples.map((_, ci) => cellText(cellMap.get(`${rowIdx}:${ci + 1}`)));
    lines.push([rowLabel, ...cellValues].join(' | '));
  }
}

function cellText(cell: { txt: string; mcu?: boolean } | undefined): string {
  if (!cell) return '-';
  return cell.mcu ? '* (multi-currency)' : cell.txt;
}

function pushMessages(lines: string[], msgs: Array<{ type: string; txt: string }>): void {
  if (msgs.length === 0) return;
  lines.push('');
  lines.push('── Messages ──');
  for (const m of msgs) {
    lines.push(`  [${m.type}] ${m.txt}`);
  }
}

function pushMetaData(lines: string[], metaData: MetaData): void {
  if (metaData.keyFigures.length > 0) {
    lines.push('');
    lines.push('── Available Key Figures ──');
    for (const kf of metaData.keyFigures) {
      lines.push(`  ${kf.name} (${kf.txt}) [${kf.dataType}] id=${kf.id}`);
    }
  }
  if (metaData.characteristics.length > 0) {
    lines.push('');
    lines.push('── Available Characteristics ──');
    for (const cha of metaData.characteristics) {
      const struct = cha.isStructure === 'true' ? ' [structure]' : '';
      lines.push(`  ${cha.name} (${cha.txt}) axis=${cha.axis}${struct} id=${cha.id}`);
    }
  }
}

// ── What BW did not apply ──────────────────────────────────────────────────────

interface AppliedValue {
  low: string;
  lowInt: string;
  high: string;
  op: string;
  sign: string;
}

function infoObjectBlocks(section: string): Array<{ name: string; attrs: string; body: string }> {
  const out: Array<{ name: string; attrs: string; body: string }> = [];
  const re = /<infoObject\b([^>]*?)(?:\/>|>([\s\S]*?)<\/infoObject>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(section)) !== null) {
    out.push({ name: attr(m[1], 'name') ?? '', attrs: m[1], body: m[2] ?? '' });
  }
  return out;
}

function describeValue(v: { low?: string; lowInt?: string; high?: string; op?: string; sign?: string }): string {
  const sign = (v.sign ?? 'I') === 'E' ? 'exclude' : 'include';
  return `${sign} ${v.op ?? 'EQ'} ${v.lowInt || v.low || ''}${v.high ? `..${v.high}` : ''}`;
}

/**
 * State requests BW answered differently without an error. The reporting endpoint
 * quietly rewrites some of them — an excluded hierarchy node comes back included, and the
 * hierarchy of a state entry is never applied — and only the effective selection and the
 * state of the response show it.
 */
export function notApplied(state: { infoObjects: InfoObjectState[] }, xml: string): string[] {
  const findings: string[] = [];
  const responseState = new Map(
    infoObjectBlocks(xml.match(/<state>([\s\S]*?)<\/state>/)?.[1] ?? '').map((b) => [b.name, b]),
  );
  const effective = effectiveSelection(xml.match(/<effective>([\s\S]*?)<\/effective>/)?.[1] ?? '');

  for (const io of state.infoObjects) {
    findings.push(...stateFindings(io, responseState.get(io.name)));

    // An empty effective selection is not judged: BW leaves it empty when a state filter
    // meets a query-defined restriction on the same characteristic and nothing is left.
    if (!io.filterValues?.length || effective.size === 0) continue;
    const applied = effective.get(io.name);
    if (!applied) {
      findings.push(`${io.name}: the requested filter is not in the effective selection.`);
      continue;
    }
    findings.push(...filterFindings(io.name, io.filterValues, applied));
  }
  return findings;
}

function effectiveSelection(effectiveXml: string): Map<string, AppliedValue[]> {
  const effective = new Map<string, AppliedValue[]>();
  for (const b of infoObjectBlocks(effectiveXml)) {
    const values: AppliedValue[] = [];
    const svRe = /<selectValue\b([^>]*?)\/?>/g;
    let sv: RegExpExecArray | null;
    while ((sv = svRe.exec(b.body)) !== null) {
      values.push({
        low: attr(sv[1], 'low') ?? '',
        lowInt: attr(sv[1], 'lowInt') ?? '',
        high: attr(sv[1], 'highInt') ?? attr(sv[1], 'high') ?? '',
        op: attr(sv[1], 'op') ?? 'EQ',
        sign: attr(sv[1], 'sign') ?? 'I',
      });
    }
    effective.set(b.name, values);
  }
  return effective;
}

/** Axis and display hierarchy of one requested InfoObject, against the state BW answered with. */
function stateFindings(io: InfoObjectState, answered: { attrs: string; body: string } | undefined): string[] {
  const findings: string[] = [];
  if (answered) {
    const axis = attr(answered.attrs, 'axis');
    if (axis && axis !== io.axis) findings.push(`${io.name}: axis ${io.axis} was requested, BW placed it on ${axis}.`);
  }
  if (io.hierarchy) {
    const shown = answered ? attr(answered.body.match(/<hierarchy\b([^>]*)/)?.[1] ?? '', 'name') : null;
    if (shown !== io.hierarchy.name) {
      findings.push(
        `${io.name}: hierarchy ${io.hierarchy.name} was requested, BW ${shown ? `uses ${shown}` : 'shows none'}. ` +
          'The display hierarchy comes from the query definition; change it with bw_update_query_characteristic.',
      );
    }
  }
  return findings;
}

type FilterValue = NonNullable<InfoObjectState['filterValues']>[number];

function filterFindings(name: string, filterValues: FilterValue[], applied: AppliedValue[]): string[] {
  const findings: string[] = [];
  for (const fv of filterValues) {
    const match = fv.lowInt
      ? applied.find((a) => a.lowInt === fv.lowInt)
      : applied.find((a) => a.low === fv.low || a.lowInt === fv.low);
    if (!match) {
      // An external key may have been converted, so only an internal one is reported missing.
      if (fv.lowInt) findings.push(`${name}: ${describeValue(fv)} was requested and is not in the effective selection.`);
      continue;
    }
    const differs =
      (fv.sign ?? 'I') !== match.sign || (fv.op ?? 'EQ') !== match.op || (fv.high ?? '') !== (fv.high ? match.high : '');
    if (differs) {
      findings.push(
        `${name}: ${describeValue(fv)} was requested, BW applied ` +
          `${describeValue({ lowInt: match.lowInt || match.low, high: match.high, op: match.op, sign: match.sign })}.`,
      );
    }
  }
  return findings;
}

// ── POST body builder ──────────────────────────────────────────────────────────

export function buildPostBody(
  compId: string,
  state?: { infoObjects: InfoObjectState[] },
  variables?: VariableInput[],
  drillOperations?: DrillOperation[]
): string {
  const parts: string[] = [];
  parts.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  parts.push(`<querySelector name="${xmlEscape(compId)}">`);
  parts.push(`  <selection>`);

  if (variables && variables.length > 0) {
    parts.push(`    <variablesContainer>`);
    for (const v of variables) parts.push(...variableXml(v));
    parts.push(`    </variablesContainer>`);
  }

  if (state && state.infoObjects.length > 0) {
    parts.push(`    <state>`);
    for (const io of state.infoObjects) parts.push(...infoObjectXml(io));
    parts.push(`    </state>`);
  }

  if (drillOperations && drillOperations.length > 0) {
    parts.push(`    <drillOps>`);
    drillOperations.forEach((op, i) => {
      parts.push(
        `      <operation step="${i + 1}" axis="${op.axis}" drillSt="${op.drill_state}" ` +
        `drillLvl="1" tupleIdx="${op.tuple_idx}" elementIdx="${op.element_idx}"/>`
      );
    });
    parts.push(`    </drillOps>`);
  }

  parts.push(`  </selection>`);
  parts.push(`</querySelector>`);
  return parts.join('\n');
}

function variableXml(v: VariableInput): string[] {
  const parts: string[] = [];
  const txt = v.txt ? ` txt="${xmlEscape(v.txt)}"` : '';
  const altName = v.altName ? ` altName="${xmlEscape(v.altName)}"` : '';
  const type = ` type="${xmlEscape(v.type ?? 'charMember')}"`;
  const inputEnabled = ` inputEnabled="${v.inputEnabled !== undefined ? v.inputEnabled : true}"`;
  const mandatory = v.mandatory !== undefined ? ` mandatory="${v.mandatory}"` : '';
  const iobj = v.iobj ? ` iobj="${xmlEscape(v.iobj)}"` : '';
  parts.push(`      <variable name="${xmlEscape(v.name)}" id="${xmlEscape(v.id)}"${txt}${altName}${type}${inputEnabled}${mandatory}${iobj}>`);
  let svId = 0;
  for (const sv of v.values) {
    const op = sv.op ?? 'EQ';
    const sign = sv.sign ?? 'I';
    const high = sv.high ? ` high="${xmlEscape(sv.high)}"` : '';
    parts.push(`        <selectValue id="${svId++}" low="${xmlEscape(sv.low)}"${high} nodeId="0" hryMinLvl="0" op="${op}" sign="${sign}" presentationMode="EXT"/>`);
  }
  parts.push(`      </variable>`);
  return parts;
}

function infoObjectXml(io: InfoObjectState): string[] {
  const hasFilter = io.filterValues && io.filterValues.length > 0;
  if (!hasFilter && !io.hierarchy) {
    return [`      <infoObject name="${xmlEscape(io.name)}" id="${xmlEscape(io.id)}" axis="${xmlEscape(io.axis)}" pos="0"/>`];
  }
  const parts: string[] = [];
  parts.push(`      <infoObject name="${xmlEscape(io.name)}" id="${xmlEscape(io.id)}" axis="${xmlEscape(io.axis)}" pos="0">`);
  if (io.hierarchy) {
    const hFrom = io.hierarchy.hryDateFrom ?? '00000000';
    const hTo = io.hierarchy.hryDateTo ?? '99991231';
    parts.push(`        <hierarchy id="${xmlEscape(io.hierarchy.id)}" name="${xmlEscape(io.hierarchy.name)}" hryId="${xmlEscape(io.hierarchy.hryId)}" hryDateFrom="${hFrom}" hryDateTo="${hTo}"/>`);
  }
  let svId = 0;
  for (const fv of (io.filterValues ?? [])) {
    parts.push(filterValueXml(io.name, fv, svId++));
  }
  parts.push(`      </infoObject>`);
  return parts;
}

function filterValueXml(iobjName: string, fv: FilterValue, svId: number): string {
  const op = fv.op ?? 'EQ';
  const sign = fv.sign ?? 'I';
  const lowText = fv.lowText ? ` lowText="${xmlEscape(fv.lowText)}"` : '';
  // The upper bound is read in the format of the lower one: with an internal low the
  // endpoint takes highInt and ignores high, so "BT 01..03" arrived as "BT 01".
  const high = fv.high ? ` ${fv.lowInt ? 'highInt' : 'high'}="${xmlEscape(fv.high)}"` : '';
  const nodeId = fv.nodeId ?? 0;
  const nodeType = nodeTypeOf(iobjName, fv);
  const nodeName = nodeType ? ` nodeName="${xmlEscape(nodeType)}"` : '';
  if (fv.lowInt) {
    return `        <selectValue id="${svId}" lowInt="${xmlEscape(fv.lowInt)}"${high} nodeId="${nodeId}"${nodeName} hryMinLvl="0" op="${op}" sign="${sign}" presentationMode="INT"/>`;
  }
  return `        <selectValue id="${svId}" low="${xmlEscape(fv.low ?? '')}"${lowText}${high} nodeId="${nodeId}"${nodeName} hryMinLvl="0" op="${op}" sign="${sign}" presentationMode="EXT_NC"/>`;
}

// ── Exported functions ─────────────────────────────────────────────────────────

async function postQuery(
  client: BwClient,
  url: string,
  postBody: string,
  fromRow: number,
  requestToRow: number,
): Promise<string> {
  const doPost = async (): Promise<string> => {
    const csrfToken = await client.getCsrfToken();
    const postResult = await client.rawPost(url, postBody, {
      'Content-Type': BICS_CONTENT_TYPE,
      'X-CSRF-Token': csrfToken,
      Accept: BICS_ACCEPT,
      InclMetadata: 'false',
      InclExceptDef: 'true',
      InclObjectValues: 'true',
      HryLvlAbsRs: 'false',
      FromRow: String(fromRow),
      ToRow: String(requestToRow),
      'X-sap-adt-sessiontype': 'stateless',
    });
    return postResult.body;
  };
  try {
    return await doPost();
  } catch (err) {
    // SAP returns HTTP 403 when the CSRF token has expired (session idle timeout).
    // Retry once with a fresh token.
    if (/csrf|403/i.test(String(err))) {
      client.clearCsrfToken();
      return await doPost();
    }
    throw err;
  }
}

async function getQuery(client: BwClient, url: string, fromRow: number, requestToRow: number): Promise<string> {
  const { body } = await client.rawGet(url, {
    Accept: BICS_ACCEPT,
    InclMetadata: 'true',
    InclExceptDef: 'true',
    InclObjectValues: 'true',
    CompactMode: 'false',
    HryLvlAbsRs: 'false',
    FromRow: String(fromRow),
    ToRow: String(requestToRow),
    'X-sap-adt-sessiontype': 'stateless',
  });
  return body;
}

export async function bwQueryData(
  client: BwClient,
  compId: string,
  isProvider: boolean = false,
  format: 'text' | 'raw' = 'text',
  state?: { infoObjects: InfoObjectState[] },
  variables?: VariableInput[],
  fromRow: number = 0,
  toRow: number = 1000,
  drillOperations?: DrillOperation[],
  withStatistics = false,
): Promise<string> {
  const started = new Date();
  const effectiveCompId = isProvider ? `!${compId}` : compId;
  // The text answer asks for one row more than the page, to say whether the result continues.
  const probed = format === 'text';
  const requestToRow = probed ? toRow + 1 : toRow;
  const url = `/sap/bw/modeling/comp/reporting?compid=${encodeURIComponent(effectiveCompId)}`;
  const isPost = !!(state || variables || (drillOperations && drillOperations.length > 0));

  let responseXml: string;
  let requestBytes = 0;
  const httpStart = Date.now();

  if (isPost) {
    const postBody = buildPostBody(compId, state, variables, drillOperations);
    requestBytes = Buffer.byteLength(postBody);
    responseXml = await postQuery(client, url, postBody, fromRow, requestToRow);
  } else {
    responseXml = await getQuery(client, url, fromRow, requestToRow);
  }

  const httpMs = Date.now() - httpStart;

  const renderStart = Date.now();
  const rendered =
    format === 'raw'
      ? responseXml
      : renderQueryDataText(responseXml, !isPost, state ? notApplied(state, responseXml) : [], { fromRow, toRow, probed });
  if (!withStatistics) return rendered;

  const finished = new Date();
  const user = await resolveLogonUser(client).catch(() => undefined);
  const stats = await statisticsForCall(
    client,
    statObjectName(compId, isProvider),
    {
      started,
      finished,
      httpMs,
      requestBytes,
      responseBytes: Buffer.byteLength(responseXml),
      renderMs: format === 'raw' ? undefined : Date.now() - renderStart,
    },
    user,
  );
  return format === 'raw'
    ? `${rendered}\n<!--\n${stats.join('\n').replace(/--/g, '- -')}\n-->`
    : `${rendered}\n\n${stats.join('\n')}`;
}

export async function bwGetFilterValues(
  client: BwClient,
  characteristicName: string,
  searchString: string,
  infoProvider?: string,
  maxRows: number = 201
): Promise<string> {
  let url =
    `/sap/bw/modeling/is/values/characteristicvalues` +
    `?characteristicname=${encodeURIComponent(characteristicName)}` +
    `&maxrows=${maxRows}` +
    `&readtexts=x` +
    `&searchstring=${encodeURIComponent(searchString)}`;
  if (infoProvider) {
    url += `&infoprovider=${encodeURIComponent(infoProvider)}&readmode=d`;
  }

  const { body } = await client.rawGet(url, { Accept: VALUE_HELP_ACCEPT, 'X-sap-adt-sessiontype': 'stateless' });

  // Parse metadata
  const metaAttrs = body.match(/<valueHelpMetaInformation\b([^>]*?)(?:\/>|>)/)?.[1] ?? '';
  const totalCount = attr(metaAttrs, 'valueHelpLines') ?? '';
  const refChar = attr(metaAttrs, 'referenceCharacteristic') ?? characteristicName;

  // Parse column names
  const colNames: string[] = [];
  const colRe = /<columnname>([^<]*)<\/columnname>/g;
  let cm: RegExpExecArray | null;
  while ((cm = colRe.exec(body)) !== null) {
    colNames.push(cm[1].trim());
  }

  // Parse rows
  const rows: string[][] = [];
  const rowRe = /<row>([\s\S]*?)<\/row>/g;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(body)) !== null) {
    const vals: string[] = [];
    const valRe = /<value>([^<]*)<\/value>/g;
    let vm: RegExpExecArray | null;
    while ((vm = valRe.exec(rm[1])) !== null) {
      vals.push(vm[1]);
    }
    rows.push(vals);
  }

  const lines: string[] = [];
  lines.push(`Characteristic: ${refChar}`);
  lines.push(`Search: "${searchString}"${infoProvider ? ` | Provider: ${infoProvider}` : ''}`);
  lines.push(`Results: ${rows.length}${totalCount ? ` of ${totalCount}` : ''}`);
  lines.push('');
  lines.push('NOTE: Use CHAVL_EXT for state filters (presentationMode="EXT"). Use CHAVL_INT for variable inputs. When CHAVL_EXT and CHAVL_INT are identical, either works.');
  lines.push('');

  if (rows.length === 0) {
    lines.push('(no values returned)');
    return lines.join('\n');
  }

  // Column widths
  const widths: number[] = colNames.map(n => n.length);
  for (const row of rows) {
    for (let i = 0; i < row.length; i++) {
      widths[i] = Math.max(widths[i] ?? 0, (row[i] ?? '').length);
    }
  }

  const pad = (s: string, w: number) => s.padEnd(w);
  lines.push(colNames.map((n, i) => pad(n, widths[i])).join('  '));
  lines.push(widths.map(w => '-'.repeat(w)).join('  '));
  for (const row of rows) {
    lines.push(row.map((v, i) => pad(v, widths[i] ?? 0)).join('  '));
  }

  return lines.join('\n');
}
