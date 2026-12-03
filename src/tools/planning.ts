import {
  BwClient,
  MEDIA_TYPES,
  freshRead,
  decodeXmlEntities,
  bwSeg,
  bwSegUpper,
  bwEscapeName,
  bwUnescapeName,
  stripInfoAreaSentinel,
} from '../bw-client.js';
import { RELATION_TYPES, readDataSlices, readPlanningProperties } from './metadata_planning.js';
import { parseQueryDocument, renderVariablesAndFilter } from './query.js';

function attr(tag: string, attrName: string): string {
  const m = new RegExp(String.raw`\b${attrName}="([^"]*)"`).exec(tag);
  return m ? m[1] : '';
}

interface AggLevelCharacteristic {
  name: string;
  infoObjectName: string;
  label: string;
  typeName: string;
  length?: string;
  precision?: string;
  scale?: string;
  conversionRoutine?: string;
  baseInfoObjectName?: string;
  compounding: string[];
  dimensionName: string;
  dimensionLabel: string;
  objectType: string;
}

interface AggLevelKeyfigure {
  name: string;
  infoObjectName: string;
  label: string;
  typeName: string;
  precision?: string;
  scale?: string;
  conversionRoutine?: string;
  baseInfoObjectName?: string;
  compounding: string[];
  dimensionName: string;
  dimensionLabel: string;
  aggregationBehavior: string;
  semantics: string;
  unitCurrencyElement?: string;
  fixedUnit?: string;
  fixedCurrency?: string;
}

interface AggLevelInfo {
  name: string;
  description: string;
  status: string;
  infoArea: string;
  package: string;
  infoProvider: string;
  characteristics: AggLevelCharacteristic[];
  keyfigures: AggLevelKeyfigure[];
}

/** Everything after the last `/` of a reference, or the whole value when it has none. */
function afterLastSlash(raw: string): string {
  const lastSlash = raw.lastIndexOf('/');
  return lastSlash >= 0 ? raw.slice(lastSlash + 1) : raw;
}

/** The body of the one view node of an ALVL document; any other count is refused. */
function aggLevelViewNodeBody(xml: string): string {
  const viewNodeCount = (xml.match(/<viewNode\b/g) ?? []).length;
  if (viewNodeCount === 0) {
    throw new Error('No <viewNode> element found. Cannot parse this ALVL structure.');
  }
  if (viewNodeCount > 1) {
    throw new Error(
      `Multiple viewNode elements found (${viewNodeCount}). Expected exactly one. ` +
      'Cannot parse this ALVL structure — revisit the parser.'
    );
  }

  const viewNodeBodyMatch = /<viewNode\b[^>]*>([\s\S]*?)<\/viewNode>/.exec(xml);
  if (!viewNodeBodyMatch) {
    throw new Error('Could not extract <viewNode> body.');
  }
  return viewNodeBodyMatch[1];
}

/** Dimension name → label. */
function aggLevelDimensionLabels(xml: string): Map<string, string> {
  const dimensionMap = new Map<string, string>();
  const dimRegex = /<dimension\b[^>]*\bname="([^"]*)"[^>]*>([\s\S]*?)<\/dimension>/g;
  let dm: RegExpExecArray | null;
  while ((dm = dimRegex.exec(xml)) !== null) {
    const dimName = dm[1];
    const dimLabel = (/<descriptions\b[^>]*\blabel="([^"]*)"/.exec(dm[2]))?.[1] ?? dimName;
    dimensionMap.set(dimName, dimLabel);
  }
  return dimensionMap;
}

/** The type attributes of an element's `<inlineType>`. */
function aggLevelInlineType(elBody: string): { typeName: string; length?: string; precision?: string; scale?: string } {
  const inlineMatch = /<inlineType\b([^>]*)\/?>/.exec(elBody);
  const inlineAttrs = inlineMatch?.[1] ?? '';
  return {
    typeName: attr(inlineAttrs, 'name'),
    length: attr(inlineAttrs, 'length') || undefined,
    precision: attr(inlineAttrs, 'precision') || undefined,
    scale: attr(inlineAttrs, 'scale') || undefined,
  };
}

/** Compounding: strip everything up to and including the last / */
function aggLevelCompounding(elBody: string): string[] {
  const compounding: string[] = [];
  const compRegex = /<compoundInfoObject>([^<]+)<\/compoundInfoObject>/g;
  let cm: RegExpExecArray | null;
  while ((cm = compRegex.exec(elBody)) !== null) {
    compounding.push(afterLastSlash(cm[1].trim()));
  }
  return compounding;
}

function aggLevelUnitCurrency(elBody: string): string | undefined {
  const unitCurrencyRaw = (/<unitCurrencyElement>([^<]+)<\/unitCurrencyElement>/.exec(elBody))?.[1] ?? '';
  if (!unitCurrencyRaw) return undefined;
  return afterLastSlash(unitCurrencyRaw) || undefined;
}

/** The attributes characteristics and key figures of an aggregation level share. */
interface AggLevelElementCommon {
  elName: string;
  infoObjectName: string;
  aggregationBehavior: string;
  baseInfoObjectName?: string;
  conversionRoutine?: string;
  dimensionName: string;
  dimensionLabel: string;
  label: string;
}

function aggLevelElementCommon(elAttrs: string, elBody: string, dimensionMap: Map<string, string>): AggLevelElementCommon {
  // dimension="#///<DIM>§" → extract DIM
  const dimensionRaw = attr(elAttrs, 'dimension');
  const dimMatch = /#\/\/\/([^§]+)§/.exec(dimensionRaw);
  const dimensionName = dimMatch ? dimMatch[1] : '';

  const labelMatch = /<endUserTexts\b[^>]*\blabel="([^"]*)"/.exec(elBody);
  return {
    elName: attr(elAttrs, 'name'),
    infoObjectName: attr(elAttrs, 'infoObjectName'),
    aggregationBehavior: attr(elAttrs, 'aggregationBehavior'),
    baseInfoObjectName: attr(elAttrs, 'baseInfoObjectName') || undefined,
    conversionRoutine: attr(elAttrs, 'conversionRoutine') || undefined,
    dimensionName,
    dimensionLabel: dimensionMap.get(dimensionName) ?? dimensionName,
    label: decodeXmlEntities(labelMatch ? labelMatch[1] : ''),
  };
}

function aggLevelKeyfigure(c: AggLevelElementCommon, elBody: string): AggLevelKeyfigure {
  const { typeName, precision, scale } = aggLevelInlineType(elBody);
  return {
    name: c.elName,
    infoObjectName: c.infoObjectName,
    label: c.label,
    typeName,
    precision,
    scale,
    conversionRoutine: c.conversionRoutine,
    baseInfoObjectName: c.baseInfoObjectName,
    compounding: aggLevelCompounding(elBody),
    dimensionName: c.dimensionName,
    dimensionLabel: c.dimensionLabel,
    aggregationBehavior: c.aggregationBehavior,
    semantics: (/<semantics>([^<]+)<\/semantics>/.exec(elBody))?.[1] ?? '',
    unitCurrencyElement: aggLevelUnitCurrency(elBody),
    fixedUnit: (/<fixedUnit\b[^>]*\bintValue="([^"]*)"/.exec(elBody))?.[1] ?? undefined,
    fixedCurrency: (/<fixedCurrency>([^<]+)<\/fixedCurrency>/.exec(elBody))?.[1] ?? undefined,
  };
}

function aggLevelCharacteristic(c: AggLevelElementCommon, elBody: string): AggLevelCharacteristic {
  const { typeName, length, precision, scale } = aggLevelInlineType(elBody);
  const cvpMatch = /<consumptionViewProperties\b([^>]*)/.exec(elBody);
  const objectType = cvpMatch ? (attr(cvpMatch[1], 'objectType') || 'CHA') : 'CHA';
  return {
    name: c.elName,
    infoObjectName: c.infoObjectName,
    label: c.label,
    typeName,
    length,
    precision,
    scale,
    conversionRoutine: c.conversionRoutine,
    baseInfoObjectName: c.baseInfoObjectName,
    compounding: aggLevelCompounding(elBody),
    dimensionName: c.dimensionName,
    dimensionLabel: c.dimensionLabel,
    objectType,
  };
}

export function parseAggLevelXml(xml: string, status: string): AggLevelInfo {
  const rootMatch = /<Alvl:aggregationLevel([^>]*)>/.exec(xml);
  if (!rootMatch) {
    throw new Error('Unexpected XML: <Alvl:aggregationLevel> root element not found.');
  }
  const name = attr(rootMatch[1], 'name');

  const descMatch = /<endUserTexts\b[^>]*\blabel="([^"]*)"/.exec(xml);
  const description = decodeXmlEntities(descMatch ? descMatch[1] : '');

  const viewNodeBody = aggLevelViewNodeBody(xml);

  const compositeInputMatch = /<input\b[^>]*xsi:type="Composite:CompositeInput"[^>]*>/.exec(viewNodeBody);
  if (!compositeInputMatch) {
    throw new Error(
      'No <input xsi:type="Composite:CompositeInput"> found in viewNode. ' +
      'Cannot determine underlying InfoProvider.'
    );
  }
  const infoProvider = attr(compositeInputMatch[0], 'name');

  const tlogoPkg = (/<adtcore:packageRef\b[^>]*\bname="([^"]*)"/.exec(xml))?.[1] ?? '';
  const infoArea = stripInfoAreaSentinel((/<infoArea[^>]*>([^<]+)<\/infoArea>/.exec(xml))?.[1]?.trim() ?? '');

  const dimensionMap = aggLevelDimensionLabels(xml);

  const characteristics: AggLevelCharacteristic[] = [];
  const keyfigures: AggLevelKeyfigure[] = [];

  const elementRegex = /<element\b([^>]*)>([\s\S]*?)<\/element>/g;
  let em: RegExpExecArray | null;
  while ((em = elementRegex.exec(viewNodeBody)) !== null) {
    const elBody = em[2];
    const common = aggLevelElementCommon(em[1], elBody, dimensionMap);

    // Decision signal: localProperties xsi:type
    const localPropMatch = /<localProperties\b[^>]*xsi:type="([^"]*)"/.exec(elBody);
    const isKeyFigure = localPropMatch
      ? localPropMatch[1].includes('LocalKeyfigureProperties')
      : common.aggregationBehavior !== '';

    if (isKeyFigure) keyfigures.push(aggLevelKeyfigure(common, elBody));
    else characteristics.push(aggLevelCharacteristic(common, elBody));
  }

  return { name, description, status, infoArea, package: tlogoPkg, infoProvider, characteristics, keyfigures };
}

/** The line of a characteristic, then its compounding when it has one. */
function aggLevelCharacteristicLines(c: AggLevelCharacteristic): string[] {
  let typeInfo = c.typeName;
  if (c.precision !== undefined && c.scale !== undefined) {
    typeInfo += `(${c.precision},${c.scale})`;
  } else if (c.length !== undefined) {
    typeInfo += `(${c.length})`;
  }
  let line = `  ${c.name}  ${typeInfo}`;
  if (c.label) line += `  "${c.label}"`;
  if (c.infoObjectName && c.infoObjectName !== c.name) line += `  [IOBJ: ${c.infoObjectName}]`;
  if (c.objectType && c.objectType !== 'CHA') line += `  [${c.objectType}]`;
  if (c.conversionRoutine) line += `  [conv: ${c.conversionRoutine}]`;
  if (c.baseInfoObjectName) line += `  [base: ${c.baseInfoObjectName}]`;
  if (c.dimensionLabel) line += `  [dim: ${c.dimensionLabel}]`;
  return c.compounding.length > 0 ? [line, `    Compounding: ${c.compounding.join(', ')}`] : [line];
}

function keyfigureUnitInfo(k: AggLevelKeyfigure): string {
  if (k.unitCurrencyElement) return `  [unit/curr: ${k.unitCurrencyElement}]`;
  if (k.fixedUnit) return `  [unit: ${k.fixedUnit}]`;
  if (k.fixedCurrency) return `  [currency: ${k.fixedCurrency}]`;
  return '';
}

/** The line of a key figure, then its compounding when it has one. */
function aggLevelKeyfigureLines(k: AggLevelKeyfigure): string[] {
  let typeInfo = k.typeName;
  if (k.precision !== undefined && k.scale !== undefined) {
    typeInfo += `(${k.precision},${k.scale})`;
  } else if (k.precision !== undefined) {
    typeInfo += `(${k.precision})`;
  }
  let line = `  ${k.name}  ${typeInfo}`;
  if (k.label) line += `  "${k.label}"`;
  if (k.infoObjectName && k.infoObjectName !== k.name) line += `  [IOBJ: ${k.infoObjectName}]`;
  if (k.aggregationBehavior) line += `  [agg: ${k.aggregationBehavior}]`;
  if (k.semantics) line += `  [sem: ${k.semantics}]`;
  if (k.conversionRoutine) line += `  [conv: ${k.conversionRoutine}]`;
  if (k.baseInfoObjectName) line += `  [base: ${k.baseInfoObjectName}]`;
  if (k.dimensionLabel) line += `  [dim: ${k.dimensionLabel}]`;
  line += keyfigureUnitInfo(k);
  return k.compounding.length > 0 ? [line, `    Compounding: ${k.compounding.join(', ')}`] : [line];
}

export async function bwGetAggregationLevel(
  client: BwClient,
  alvlName: string,
  format: 'text' | 'raw' = 'text',
): Promise<string> {
  const path = `/sap/bw/modeling/alvl/${bwSeg(alvlName)}/m`;
  const result = await client.get(path, MEDIA_TYPES['alvl']);
  if (format === 'raw') return result.body;
  const status = result.headers['object_status'] ?? result.headers['OBJECT_STATUS'] ?? 'unknown';

  const info = parseAggLevelXml(result.body, status);

  const lines: string[] = [
    `Aggregation Level: ${info.name}`,
    `Status:            ${info.status}`,
    `Description:       ${info.description}`,
    `InfoArea:          ${info.infoArea || '(none)'}`,
    `Package:           ${info.package}`,
    `InfoProvider:      ${info.infoProvider}`,
    '',
    `── Characteristics (${info.characteristics.length}) ──`,
  ];

  if (info.characteristics.length === 0) {
    lines.push('  (none)');
  } else {
    for (const c of info.characteristics) lines.push(...aggLevelCharacteristicLines(c));
  }

  lines.push('', `── Key Figures (${info.keyfigures.length}) ──`);

  if (info.keyfigures.length === 0) {
    lines.push('  (none)');
  } else {
    for (const k of info.keyfigures) lines.push(...aggLevelKeyfigureLines(k));
  }

  return lines.join('\n');
}

// ── bwCreateAggregationLevel ──────────────────────────────────────────────────

const ALVL_XMLNS =
  'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
  'xmlns:Alvl="http://www.sap.com/bw/modeling/AlvlModel.ecore" ' +
  'xmlns:Composite="http://www.sap.com/bw/modeling/CompositeModel.ecore" ' +
  'xmlns:View="http://www.sap.com/ndb/ViewModelView.ecore" ' +
  'xmlns:adtcore="http://www.sap.com/adt/core"';

/**
 * Escape a free-text value for an XML attribute. Labels reach the server verbatim, so an
 * unescaped `&` makes the create fail with HTTP 500 and no usable message.
 */
function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

const IPROV_ACCEPT = [
  'application/vnd.sap.bw.modeling.iprov-v1_0_0+xml',
  'application/vnd.sap.bw.modeling.iprov-v1_4_0+xml',
  'application/vnd.sap.bw.modeling.iprov-v1_7_0+xml',
  'application/vnd.sap.bw.modeling.iprov-v1_8_0+xml',
  'application/vnd.sap.bw.modeling.iprov-v1_9_0+xml',
  'application/vnd.sap.bw.modeling.iprov-v1_10_0+xml',
  'application/vnd.sap.bw.modeling.iprov-v1_11_0+xml',
  'application/vnd.sap.bw.modeling.iprov-v1_12_0+xml',
  'application/vnd.sap.bw.modeling.iprov-v1_13_0+xml',
  'application/vnd.sap.bw.modeling.iprov-v1_14_0+xml',
  'application/vnd.sap.bw.modeling.iprov-v9_99_9+xml',
].join(',');

/**
 * Administrative fields an aggregation level cannot expose: the record count is maintained
 * by BW itself as an internal attribute of the generated column view, and the request TSN
 * belongs to the provider's administration. The modelling UI leaves both out, and the server
 * drops them from a submitted field list without saying so — which would make the reported
 * field list of this tool a lie.
 */
const ALVL_EXCLUDED_FIELDS = new Set(['1ROWCOUNT', '0REQTSN']);

interface ProviderElement {
  name: string;
  /**
   * `name` without the provider's generated field prefix. On an aDSO both are the same; a
   * CompositeProvider names its fields "<prefix>-<FIELD>" while every other tool and the
   * modelling UI show the bare name, so a caller has to be able to use either.
   */
  bareName: string;
  infoObjectName: string;
  aggregationBehavior?: string;
  isKeyFigure: boolean;
}

/**
 * Read the fields an aggregation level can expose from its underlying InfoProvider.
 *
 * Same source the modelling UI uses before it writes the element list. Only the field's
 * identity and its characteristic/key-figure role are needed — every other property (data
 * type, label, conversion routine, semantics, dimension group) is derived by the server from
 * the InfoObject when the aggregation level is activated.
 */
async function fetchAlvlProviderElements(infoProvider: string): Promise<ProviderElement[]> {
  const xml = (await freshRead(`/sap/bw/modeling/infoprov/${bwSegUpper(infoProvider)}/A`, IPROV_ACCEPT)).body;
  const fieldNamePrefix = (/\bfieldNamePrefix="([^"]*)"/.exec(xml))?.[1] ?? '';
  const elements: ProviderElement[] = [];
  const elemRegex = /<element\b([\s\S]*?)(?:\/>|>([\s\S]*?)<\/element>)/g;
  let em: RegExpExecArray | null;
  while ((em = elemRegex.exec(xml)) !== null) {
    const elemAttrs = em[1];
    const elemBody = em[2] ?? '';
    const name = attr(elemAttrs, 'name');
    if (!name || ALVL_EXCLUDED_FIELDS.has(name)) continue;
    const prefix = `${fieldNamePrefix}-`;
    elements.push({
      name,
      bareName: fieldNamePrefix && name.startsWith(prefix) ? name.slice(prefix.length) : name,
      infoObjectName: attr(elemAttrs, 'infoObjectName') || name,
      aggregationBehavior: attr(elemAttrs, 'aggregationBehavior') || undefined,
      isKeyFigure: /LocalKeyfigureProperties/.test(elemBody),
    });
  }
  return elements;
}

/**
 * Resolve caller-supplied field names against the provider's fields.
 *
 * Both spellings are accepted: the field's own name, and — on a CompositeProvider — the bare
 * name that the other read tools and the modelling UI show for it. A caller copying names out
 * of bw_get_composite_provider would otherwise never hit a single field.
 */
function resolveAlvlFields(
  fields: string[],
  available: ProviderElement[],
  providerUpper: string
): ProviderElement[] {
  const byName = new Map<string, ProviderElement>();
  for (const e of available) {
    byName.set(e.name.toUpperCase(), e);
    if (!byName.has(e.bareName.toUpperCase())) byName.set(e.bareName.toUpperCase(), e);
  }
  const wanted = fields.map((f) => f.trim().toUpperCase());
  const missing = wanted.filter((w) => !byName.has(w));
  if (missing.length > 0) {
    throw new Error(
      `Field(s) ${missing.join(', ')} not found on InfoProvider ${providerUpper} ` +
      `(available: ${available.map((e) => e.bareName).join(', ')}).`
    );
  }
  // De-duplicate, so naming a field by both spellings does not emit it twice.
  return [...new Set(wanted.map((w) => byName.get(w)!))];
}

/**
 * `0INFOPROV` is added by the server on a CompositeProvider-based aggregation level to say
 * which part provider a planning write goes to. It is not a modelling choice, so it does not
 * count towards the "at least one characteristic" rule.
 */
const SERVER_SUPPLIED_FIELDS = new Set(['0INFOPROV']);

/**
 * Both are activation requirements, checked before anything is written rather than surfacing
 * afterwards as an inconsistent aggregation level.
 */
function assertAlvlFieldMix(elements: Array<{ name: string; isKeyFigure: boolean }>): void {
  const characteristics = elements.filter(
    (e) => !e.isKeyFigure && !SERVER_SUPPLIED_FIELDS.has(e.name.toUpperCase())
  );
  if (characteristics.length === 0) {
    throw new Error('An aggregation level needs at least one characteristic.');
  }
  if (!elements.some((e) => e.isKeyFigure)) {
    throw new Error('An aggregation level needs at least one key figure.');
  }
}

/** One `<element>` block in the aggregation level's view node. */
function buildAlvlElementXml(element: ProviderElement): string {
  const localType = element.isKeyFigure ? 'LocalKeyfigureProperties' : 'LocalCharacteristicProperties';
  return (
    `    <element xsi:type="BwCore:BwElement" name="${element.name}"` +
    (element.aggregationBehavior ? ` aggregationBehavior="${element.aggregationBehavior}"` : '') +
    ` infoObjectName="${element.infoObjectName}">\n` +
    `      <localProperties xsi:type="BwCore:${localType}"/>\n` +
    `      <associationType>1</associationType>\n` +
    `    </element>`
  );
}

export interface AggregationLevelCreateOptions {
  label: string;
  infoArea: string;
  /** Planning-enabled InfoProvider the aggregation level is built on (aDSO or CompositeProvider). */
  infoProvider: string;
  package?: string;
  /**
   * Characteristics and key figures to expose, by their name on the InfoProvider. Omit to
   * expose every field of the provider.
   */
  fields?: string[];
  transport?: string;
}

/**
 * bw_create_aggregation_level — create a new Aggregation Level (TLOGO ALVL).
 *
 * Two phases, mirroring the captured request sequence in `payloads/alvl_create.md`:
 * lock (CREA) → POST the shell → unlock, then lock → PUT the field list → unlock. Activation
 * stays a separate step through bw_activate with object_type "alvl" and an empty lock handle.
 *
 * Both phases are mandatory. The create POST accepts an `<element>` list, answers HTTP 200
 * and then silently drops it — the shell it persists carries `selectAll="true"` and no
 * fields, and an aggregation level without fields cannot be activated ("select at least one
 * characteristic" / "select at least one key figure"). The field list only sticks through the
 * PUT on the inactive version.
 *
 * Element blocks are deliberately minimal: name, `infoObjectName`, `aggregationBehavior` and
 * the local-properties marker that says characteristic or key figure. Everything else — data
 * type, label, conversion routine, semantics, dimension group, consumption view properties —
 * is derived by the server from the InfoObject during activation, so none of it is worth
 * copying out of the InfoProvider and risking a mismatch.
 *
 * Other details that are easy to get wrong: the single view node is always named `ALVL` (not
 * derived from the object name, unlike a CompositeProvider's J1/U1), the entity reference
 * goes through `infoprov` rather than the CompositeProvider's `infoprov_dt`, and the package
 * travels in the `Development-Class` header instead of the body.
 *
 * Works on an aDSO and on a CompositeProvider alike; both are verified. On a CompositeProvider
 * the fields carry its generated prefix, which is the only name the element list is allowed to
 * use and the one name no other read tool shows, hence the bare-name fallback in the field
 * resolution. The server then adds `0INFOPROV` to the element list on its own — it identifies
 * the part provider a planning write goes to — so the read-back has one characteristic more
 * than was requested.
 */
export async function bwCreateAggregationLevel(
  client: BwClient,
  alvlName: string,
  options: AggregationLevelCreateOptions
): Promise<string> {
  const { label, infoArea, infoProvider, package: pkg = '$TMP', fields, transport } = options;

  const nameUpper = alvlName.toUpperCase();
  const infoAreaUpper = infoArea.toUpperCase();
  const providerUpper = infoProvider.trim().toUpperCase();
  // Captured creates carry the system's logon language. A language that is not installed
  // makes the create fail with an unconditional 500.
  const language = process.env.BW_LANGUAGE ?? 'EN';

  const available = await fetchAlvlProviderElements(providerUpper);
  if (available.length === 0) {
    throw new Error(
      `InfoProvider ${providerUpper} reports no fields that an aggregation level could expose.`
    );
  }

  const selected = fields && fields.length > 0
    ? resolveAlvlFields(fields, available, providerUpper)
    : available;

  assertAlvlFieldMix(selected);

  const shellBody =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Alvl:aggregationLevel ${ALVL_XMLNS} schemaVersion="1.14" name="${nameUpper}"` +
    ` defaultNode="#///ALVL">\n` +
    `  <endUserTexts label="${escapeXmlAttr(label)}"/>\n` +
    `  <viewNode xsi:type="View:Projection" name="ALVL">\n` +
    `    <input xsi:type="Composite:CompositeInput" selectAll="true">\n` +
    `      <entity>../../../infoprov/a/${bwEscapeName(providerUpper)}.composite#//</entity>\n` +
    `    </input>\n` +
    `  </viewNode>\n` +
    `  <tlogoProperties adtcore:language="${language}" adtcore:name="${nameUpper}"` +
    ` adtcore:type="ALVL" adtcore:masterLanguage="${language}">\n` +
    `    <infoArea>${infoAreaUpper}</infoArea>\n` +
    `  </tlogoProperties>\n` +
    `</Alvl:aggregationLevel>`;

  const createLock = await client.lock('alvl', alvlName, { 'activity_context': 'CREA' });
  try {
    await client.create('alvl', alvlName, createLock, shellBody, {
      'Development-Class': pkg,
    });
  } catch (err) {
    await client.unlock('alvl', alvlName).catch(() => {/* ignore */});
    throw err;
  }
  await client.unlock('alvl', alvlName);

  // Phase two: add the field list to the inactive version the create just persisted.
  const alvlPath = `/sap/bw/modeling/alvl/${bwSeg(alvlName)}/m`;
  const shell = await freshRead(alvlPath, MEDIA_TYPES['alvl']);
  const timestamp = shell.headers['timestamp'] ?? shell.headers['TIMESTAMP'];
  const elementsXml = selected.map(buildAlvlElementXml).join('\n');
  const xml = shell.body.replace(/(<viewNode\b[^>]*>)/, `$1\n${elementsXml}\n`);
  if (xml === shell.body) {
    throw new Error(
      `Aggregation Level ${nameUpper} was created but its view node could not be located, ` +
      `so no fields were added. The object exists and is inactive.`
    );
  }

  const putLock = await client.lock('alvl', alvlName);
  try {
    await client.put('alvl', alvlName, putLock, xml, timestamp, transport);
  } finally {
    // Unlike the update tools, the lock is not handed on to the activation. An aggregation
    // level activates fine with an empty lock handle, and holding the lock would leave the
    // object stuck whenever the caller never gets round to activating: the enqueue belongs to
    // this ABAP session, so a later unlock from anywhere else reports success without
    // releasing anything.
    await client.unlock('alvl', alvlName).catch(() => {/* ignore */});
  }

  const characteristicCount = selected.filter((e) => !e.isKeyFigure).length;
  return JSON.stringify({
    success: true,
    message:
      `Aggregation Level ${nameUpper} created on InfoProvider ${providerUpper} in package ${pkg} ` +
      `with ${characteristicCount} characteristic(s) and ${selected.length - characteristicCount} ` +
      `key figure(s). Call bw_activate with object_type "alvl" and lock_handle "" to activate.`,
    aggregation_level_name: nameUpper,
    object_type: 'alvl',
    info_provider: providerUpper,
    fields: selected.map((e) => e.name),
  });
}

// ── bwUpdateAggregationLevelFields ────────────────────────────────────────────

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The elements an aggregation level currently exposes, read from its own definition. */
function parseAlvlElements(xml: string): Array<{ name: string; isKeyFigure: boolean }> {
  const viewNodeBody = (/<viewNode\b[^>]*>([\s\S]*?)<\/viewNode>/.exec(xml))?.[1] ?? '';
  const elements: Array<{ name: string; isKeyFigure: boolean }> = [];
  const elemRegex = /<element\b([\s\S]*?)(?:\/>|>([\s\S]*?)<\/element>)/g;
  let em: RegExpExecArray | null;
  while ((em = elemRegex.exec(viewNodeBody)) !== null) {
    const name = attr(em[1], 'name');
    if (!name) continue;
    elements.push({ name, isKeyFigure: /LocalKeyfigureProperties/.test(em[2] ?? '') });
  }
  return elements;
}

/** Deletes the element block of each requested field, recording what was removed and what was not there. */
function removeAlvlFields(
  xmlIn: string,
  requested: ProviderElement[],
  existing: Array<{ name: string; isKeyFigure: boolean }>,
  existingNames: Set<string>,
  applied: string[],
  skipped: string[],
): string {
  let xml = xmlIn;
  const remaining = existing.filter(
    (e) => !requested.some((r) => r.name.toUpperCase() === e.name.toUpperCase())
  );
  assertAlvlFieldMix(remaining);

  for (const field of requested) {
    if (!existingNames.has(field.name.toUpperCase())) {
      skipped.push(field.name);
      continue;
    }
    const blockRegex = new RegExp(
      String.raw`[ \t]*<element\b(?=[^>]*\bname="${escapeRegex(field.name)}")` +
      `[^>]*(?:\\/>|>[\\s\\S]*?<\\/element>)\\n?`
    );
    const stripped = xml.replace(blockRegex, '');
    if (stripped === xml) {
      skipped.push(field.name);
      continue;
    }
    xml = stripped;
    applied.push(field.name);
  }
  return xml;
}

/** Injects an element block for each requested field the level does not expose yet. */
function addAlvlFields(
  xml: string,
  requested: ProviderElement[],
  existingNames: Set<string>,
  applied: string[],
  skipped: string[],
  nameUpper: string,
): string {
  const toAdd = requested.filter((f) => {
    if (existingNames.has(f.name.toUpperCase())) {
      skipped.push(f.name);
      return false;
    }
    return true;
  });
  if (toAdd.length === 0) return xml;
  const elementsXml = toAdd.map(buildAlvlElementXml).join('\n');
  const injected = xml.replace(/(<viewNode\b[^>]*>)/, `$1\n${elementsXml}\n`);
  if (injected === xml) {
    throw new Error(
      `Could not locate the view node of Aggregation Level ${nameUpper}. No fields were added.`
    );
  }
  applied.push(...toAdd.map((f) => f.name));
  return injected;
}

export type AggregationLevelFieldAction = 'add_fields' | 'remove_fields';

/**
 * bw_update_aggregation_level — add fields to or remove fields from an existing Aggregation
 * Level.
 *
 * Same mechanism as phase two of the create: the exposed fields are the `<element>` list of
 * the view node, and changing it is a full-object PUT on the inactive version. Removing a
 * field deletes its element block, adding one rebuilds it in the minimal form and lets the
 * server derive the rest from the InfoObject on activation. `selectAll` on the input stays
 * `"true"` either way; it does not express the selection.
 *
 * Field names resolve the same way as on the create, so on a CompositeProvider both the
 * prefixed and the bare spelling work.
 *
 * The lock is released before returning, so activation runs through bw_activate with
 * object_type "alvl" and an empty lock handle.
 */
export async function bwUpdateAggregationLevelFields(
  client: BwClient,
  alvlName: string,
  action: AggregationLevelFieldAction,
  fields: string[],
  opts: { transport?: string } = {}
): Promise<string> {
  const { transport } = opts;
  const nameUpper = alvlName.toUpperCase();
  if (!fields || fields.length === 0) {
    throw new Error(`${action} requires at least one field.`);
  }

  const alvlPath = `/sap/bw/modeling/alvl/${bwSeg(alvlName)}/m`;
  const current = await freshRead(alvlPath, MEDIA_TYPES['alvl']);
  const timestamp = current.headers['timestamp'] ?? current.headers['TIMESTAMP'];
  let xml = current.body;

  const providerName =
    (/<input\b[^>]*\bname="([^"]*)"/.exec(xml))?.[1] ??
    (bwUnescapeName((/<entity>(?:.*\/)?([A-Za-z0-9_$!]+)\.composite#\/\//.exec(xml))?.[1] ?? '') || undefined);
  if (!providerName) {
    throw new Error(`Could not determine the underlying InfoProvider of Aggregation Level ${nameUpper}.`);
  }
  const providerUpper = providerName.toUpperCase();

  // Resolved against the provider rather than the aggregation level, so that both spellings
  // work for either action and a name that the provider does not have at all is rejected
  // with the list of what it does have.
  const available = await fetchAlvlProviderElements(providerUpper);
  const requested = resolveAlvlFields(fields, available, providerUpper);

  const existing = parseAlvlElements(xml);
  const existingNames = new Set(existing.map((e) => e.name.toUpperCase()));

  const applied: string[] = [];
  const skipped: string[] = [];

  if (action === 'remove_fields') {
    xml = removeAlvlFields(xml, requested, existing, existingNames, applied, skipped);
  } else {
    xml = addAlvlFields(xml, requested, existingNames, applied, skipped, nameUpper);
  }

  if (applied.length === 0) {
    return JSON.stringify({
      success: false,
      message:
        `No change to Aggregation Level ${nameUpper}: ` +
        (action === 'remove_fields'
          ? `none of the requested field(s) are exposed by it (${skipped.join(', ')}).`
          : `it already exposes the requested field(s) (${skipped.join(', ')}).`),
      aggregation_level_name: nameUpper,
      object_type: 'alvl',
    });
  }

  const lockHandle = await client.lock('alvl', alvlName);
  try {
    await client.put('alvl', alvlName, lockHandle, xml, timestamp, transport);
  } finally {
    await client.unlock('alvl', alvlName).catch(() => {/* ignore */});
  }

  const verb = action === 'remove_fields' ? 'removed from' : 'added to';
  return JSON.stringify({
    success: true,
    message:
      `${applied.length} field(s) ${verb} Aggregation Level ${nameUpper}. ` +
      `Call bw_activate with object_type "alvl" and lock_handle "" to activate.`,
    aggregation_level_name: nameUpper,
    object_type: 'alvl',
    info_provider: providerUpper,
    fields_applied: applied,
    ...(skipped.length > 0 ? { fields_skipped: skipped } : {}),
  });
}

// ── bwGetPlanningProperties ───────────────────────────────────────────────────

interface PlanningPropertiesInfo {
  name: string;
  status: string;
  infoArea: string;
  package: string;
  providerName: string;
  providerHref: string;
  providerMediaType: string;
  keyDateType: string;
  maxCombinations: string;
  saveStrategySequence?: string;
  saveStrategyDeltaRead?: string;
  relations: CharacteristicRelation[];
}

function parsePlcrXml(xml: string, status: string): PlanningPropertiesInfo {
  const rootMatch = /<plIprov:planningProperties([^>]*)>/.exec(xml);
  if (!rootMatch) {
    throw new Error('Unexpected XML: <plIprov:planningProperties> root element not found.');
  }

  // infoProvider="NAME.composite#//" → strip from the first dot onward
  const infoProviderRaw = attr(rootMatch[1], 'infoProvider');
  const dotIdx = infoProviderRaw.indexOf('.');
  const providerName = dotIdx >= 0 ? infoProviderRaw.slice(0, dotIdx) : infoProviderRaw;

  // tlogoProperties: adtcore:name, package, infoArea
  const tlMatch = /<tlogoProperties([^>]*)>/.exec(xml);
  const name = tlMatch ? (attr(tlMatch[1], 'adtcore:name') || providerName) : providerName;
  const tlogoPkg = (/<adtcore:packageRef\b[^>]*\bname="([^"]*)"/.exec(xml))?.[1] ?? '';
  const infoArea = stripInfoAreaSentinel((/<infoArea[^>]*>([^<]+)<\/infoArea>/.exec(xml))?.[1]?.trim() ?? '');

  // atom:link rel="up" — underlying provider's resource URL and media type
  const upLinkMatch = /<atom:link\b[^>]*\brel="up"[^>]*>/.exec(xml);
  const providerHref = upLinkMatch ? attr(upLinkMatch[0], 'href') : '';
  const providerMediaType = upLinkMatch ? attr(upLinkMatch[0], 'type') : '';

  // generalSettings — tolerate absence gracefully
  const gsBody = (/<generalSettings>([\s\S]*?)<\/generalSettings>/.exec(xml))?.[1] ?? '';

  const keyDateMatch = /<keyDate\b([^>]*)\/?>/.exec(gsBody);
  const keyDateType = keyDateMatch ? attr(keyDateMatch[1], 'type') : '';

  const maxCombinations =
    (/<maxNumberOfCombinations>([^<]+)<\/maxNumberOfCombinations>/.exec(gsBody))?.[1]?.trim() ?? '';

  const ssMatch = /<saveStrategy\b([^>]*)\/?>/.exec(gsBody);
  const saveStrategySequence = ssMatch ? (attr(ssMatch[1], 'planningSequence') || undefined) : undefined;
  const saveStrategyDeltaRead = ssMatch ? (attr(ssMatch[1], 'deltaRead') || undefined) : undefined;

  return {
    name,
    status,
    infoArea,
    package: tlogoPkg,
    providerName,
    providerHref,
    providerMediaType,
    keyDateType,
    maxCombinations,
    saveStrategySequence,
    saveStrategyDeltaRead,
    relations: parseCharacteristicRelations(xml),
  };
}

export interface CharacteristicRelation {
  type: string;
  active: boolean;
  derivation: boolean;
  characteristic: string;
  exitClass: string;
  sources: string[];
  targets: string[];
}

/** `NAME.composite#///IOBJ` → `IOBJ` */
const iobjOf = (ref: string) => ref.slice(ref.lastIndexOf('/') + 1);

export function parseCharacteristicRelations(xml: string): CharacteristicRelation[] {
  return [...xml.matchAll(/<characteristicRelation\b([^>]*)>([\s\S]*?)<\/characteristicRelation>/g)].map((m) => {
    const constraints = [...m[2].matchAll(/<constraint\b([^>]*)\/?>/g)].map((c) => ({
      iobj: iobjOf(attr(c[1], 'attribute')),
      role: attr(c[1], 'role'),
    }));
    return {
      type: attr(m[1], 'type'),
      active: attr(m[1], 'active') !== 'false',
      derivation: attr(m[1], 'derivation') === 'true',
      characteristic: iobjOf((/<characteristic>([^<]*)<\/characteristic>/.exec(m[2]))?.[1] ?? ''),
      exitClass: (/<exitClass\b[^>]*\bname="([^"]*)"/.exec(m[2]))?.[1] ?? '',
      sources: constraints.filter((c) => c.role === 'S').map((c) => c.iobj),
      targets: constraints.filter((c) => c.role === 'T').map((c) => c.iobj),
    };
  });
}

export function formatCharacteristicRelations(relations: CharacteristicRelation[]): string[] {
  const lines = [`── Characteristic Relationships (${relations.length}) ──`];
  if (relations.length === 0) return [...lines, '  (none)'];
  relations.forEach((r, i) => {
    lines.push(`  ${i + 1}. ${RELATION_TYPES[r.type] ?? `[type ${r.type}]`}${r.active ? '' : '  (inactive)'}`);
    if (r.characteristic) lines.push(`       Characteristic: ${r.characteristic}`);
    if (r.exitClass) lines.push(`       Exit class:     ${r.exitClass}`);
    lines.push(`       Derivation:     ${r.derivation ? 'yes — target values are derived' : 'no — combinations are only checked'}`);
    if (r.sources.length > 0) lines.push(`       Source:         ${r.sources.join(', ')}`);
    if (r.targets.length > 0) lines.push(`       Target:         ${r.targets.join(', ')}`);
  });
  return lines;
}

export async function bwGetPlanningProperties(
  client: BwClient,
  providerName: string,
  format: 'text' | 'raw' = 'text',
): Promise<string> {
  const path = `/sap/bw/modeling/plcr/${bwSeg(providerName)}/a`;
  let result;
  try {
    result = await client.get(path, MEDIA_TYPES['plcr']);
  } catch (err) {
    // A provider whose planning properties were never maintained has no PLCR object at all.
    if (/HTTP 404/.test((err as Error).message)) {
      return (
        `${providerName.toUpperCase()} has no planning properties: no characteristic relationships, data slices or ` +
        'settings were ever maintained for it. A planning-enabled provider works without them.'
      );
    }
    // Seen for providers with an exit data slice: the resource fails to build, the tables are fine.
    if (format === 'raw' || !/HTTP 5\d\d/.test((err as Error).message)) throw err;
    return [
      `The planning properties resource failed on the server (${(err as Error).message.split('\n')[0]}); ` +
        'read from the metadata tables instead.',
      '',
      await readPlanningProperties(client, providerName),
      '',
      '── Data Slices ──',
      ...(await readDataSlices(client, providerName, true)).split('\n').map((l) => (l ? `  ${l}` : l)),
    ].join('\n');
  }
  if (format === 'raw') return result.body;
  const status = result.headers['object_status'] ?? result.headers['OBJECT_STATUS'] ?? 'unknown';

  const info = parsePlcrXml(result.body, status);

  const lines: string[] = [
    `Planning Properties: ${info.name}`,
    `Status:              ${info.status}`,
    `InfoArea:            ${info.infoArea || '(none)'}`,
    `Package:             ${info.package}`,
    '',
    `── Provider ──`,
    `  Name:     ${info.providerName}`,
    `  Resource: ${info.providerHref}`,
    `  Type:     ${info.providerMediaType}`,
    '',
    `── General Settings ──`,
    `  Key-date type:    ${info.keyDateType || '(not set)'}`,
    `  Max combinations: ${info.maxCombinations || '(not set)'}`,
  ];

  if (info.saveStrategySequence !== undefined || info.saveStrategyDeltaRead !== undefined) {
    lines.push(
      `  Save strategy:`,
      `    Planning sequence: ${info.saveStrategySequence ?? '(none)'}`,
      `    Delta read:        ${info.saveStrategyDeltaRead ?? '(not set)'}`,
    );
  } else {
    lines.push(`  Save strategy:    (not configured)`);
  }

  lines.push('', ...formatCharacteristicRelations(info.relations));

  // The data slice resource reports neither the selection nor whether a slice is active, and
  // fails for an exit slice; the tables carry all of it.
  lines.push('', '── Data Slices ──');
  try {
    lines.push(...(await readDataSlices(client, info.providerName || providerName, true)).split('\n').map((l) => (l ? `  ${l}` : l)));
  } catch (err) {
    lines.push(
      `  Not readable from the metadata tables: ${(err as Error).message.split('\n')[0]}`,
      '  (needs ADT DataPreview access; bw_read_metadata_tables with object_type "PLDS" is the same read)',
    );
  }

  return lines.join('\n');
}

// ── bwGetPlanningSequence ─────────────────────────────────────────────────────

interface PlsqStep {
  type: string;
  alvl: string;
  planningService: string;
  filterName: string;
}

interface PlsqInfo {
  name: string;
  description: string;
  status: string;
  infoArea: string;
  package: string;
  steps: PlsqStep[];
}

function parsePlsqXml(xml: string, status: string): PlsqInfo {
  const rootMatch = /<PlanningSequence:planningSequence([^>]*)>/.exec(xml);
  if (!rootMatch) {
    throw new Error('Unexpected XML: <PlanningSequence:planningSequence> root element not found.');
  }
  const name = attr(rootMatch[1], 'name');

  const description = decodeXmlEntities((/<description\b[^>]*\blabel="([^"]*)"/.exec(xml))?.[1] ?? '');
  const tlogoPkg = (/<adtcore:packageRef\b[^>]*\bname="([^"]*)"/.exec(xml))?.[1] ?? '';
  const infoArea = stripInfoAreaSentinel((/<infoArea[^>]*>([^<]+)<\/infoArea>/.exec(xml))?.[1]?.trim() ?? '');

  // Steps are self-closing <step .../> elements; preserve document order
  const steps: PlsqStep[] = [];
  const stepRegex = /<step\b([^>]*)(?:\/>|>[\s\S]*?<\/step>)/g;
  let sm: RegExpExecArray | null;
  while ((sm = stepRegex.exec(xml)) !== null) {
    const sa = sm[1];
    const alvlRaw = attr(sa, 'alvl');
    const plseRaw = attr(sa, 'planningService');
    // Strip "NAME.alvl#//" → "NAME", "NAME.plse#//" → "NAME"
    const dotAlvl = alvlRaw.indexOf('.');
    const dotPlse = plseRaw.indexOf('.');
    steps.push({
      type: attr(sa, 'type'),
      alvl: dotAlvl >= 0 ? alvlRaw.slice(0, dotAlvl) : alvlRaw,
      planningService: dotPlse >= 0 ? plseRaw.slice(0, dotPlse) : plseRaw,
      filterName: attr(sa, 'filterName'),
    });
  }

  return { name, description, status, infoArea, package: tlogoPkg, steps };
}

/** RSPLS_STEPTYPE: a type-1 step only opens its filter for input; a type-2 step runs a function. */
export function stepTypeText(type: string): string {
  if (type === '1') return 'Manual input (input template: the filter only, no function)';
  if (type === '2') return 'Planning function';
  return `[type ${type}]`;
}

export async function bwGetPlanningSequence(
  client: BwClient,
  seqName: string,
  format: 'text' | 'raw' = 'text',
): Promise<string> {
  const path = `/sap/bw/modeling/plsq/${bwSeg(seqName)}/a`;
  const result = await client.get(path, MEDIA_TYPES['plsq']);
  if (format === 'raw') return result.body;
  const status = result.headers['object_status'] ?? result.headers['OBJECT_STATUS'] ?? 'unknown';

  const info = parsePlsqXml(result.body, status);

  const lines: string[] = [
    `Planning Sequence: ${info.name}`,
    `Status:            ${info.status}`,
    `Description:       ${info.description}`,
    `InfoArea:          ${info.infoArea || '(none)'}`,
    `Package:           ${info.package}`,
    '',
    `── Steps (${info.steps.length}) ──`,
  ];

  if (info.steps.length === 0) {
    lines.push('  (no steps)');
  } else {
    for (let i = 0; i < info.steps.length; i++) {
      const s = info.steps[i];
      lines.push(`  ${i + 1}. ${stepTypeText(s.type)}`);
      if (s.alvl) lines.push(`       Aggregation Level: ${s.alvl}`);
      if (s.planningService) lines.push(`       Planning Function: ${s.planningService}`);
      if (s.filterName) lines.push(`       Filter:            ${s.filterName}`);
    }
  }

  return lines.join('\n');
}

// ── bwGetPlanningFunction ─────────────────────────────────────────────────────

interface PlseSelectionRange {
  selectionType: string;
  operator: string;
  /** `exclude="true"` on the constraint — the difference between "is X" and "is not X". */
  exclude: boolean;
  fromType: string;
  fromValue: string;
  toType?: string;
  toValue?: string;
}

interface PlseParameter {
  name: string;
  parameterType: string;
  multiselection: string;
  children: PlseParameter[];
  selections: PlseSelectionRange[];
  /** A data-selection parameter (type 3) restricts characteristics, not a single value. */
  fieldSelections: PlseCondition[];
  /** Key figures named by a key figure selection (type 5) or, one per table row, an InfoObject parameter (type 2). */
  restrictions: string[];
  /** A key figure selection flagged for every key figure of the level. */
  allKeyFigures: boolean;
}

/** parameterType of a planning function parameter. */
const PARAMETER_TYPES: Record<string, string> = {
  '1': 'value',
  '2': 'key figure',
  '3': 'data selection',
  '4': 'table',
  '5': 'key figure selection',
};

interface PlseCharUsage {
  infoObject: string;
  fieldUsage: string;
  isChangeable: string;
}

interface PlseQryValue {
  type: string;
  value: string;
  variable?: string;
}

interface PlseConditionConstraint {
  selectionType: string;
  operator: string;
  /** `exclude="true"` on the constraint — without it a condition reads as its own opposite. */
  exclude: boolean;
  from: PlseQryValue;
  to?: PlseQryValue;
}

interface PlseCondition {
  characteristic: string;
  constraints: PlseConditionConstraint[];
}

/**
 * One rule of a planning function: its conditions and its parameter values.
 *
 * A function type that supports several rules repeats the whole set per rule, and the
 * resource writes one `<condition>` block per rule. Reading only the first one — which is
 * what a non-global regex does — drops every later rule silently, conditions and parameters
 * alike, and the answer looks complete.
 */
interface PlseRule {
  conditions: PlseCondition[];
  parameters: PlseParameter[];
}

interface PlseInfo {
  name: string;
  description: string;
  planningServiceType: string;
  alvl: string;
  documentation: string;
  status: string;
  infoArea: string;
  package: string;
  charUsages: PlseCharUsage[];
  rules: PlseRule[];
}

function parseQryValue(block: string): PlseQryValue {
  return {
    type: (/<qry:type>([^<]*)<\/qry:type>/.exec(block))?.[1] ?? '',
    // Decoded: a value carries the characters of the model, and FOX source is a value here —
    // an operator written `==>` came back as `==&gt;`, which is not the code that runs.
    value: decodeXmlEntities((/<qry:value>([\s\S]*?)<\/qry:value>/.exec(block))?.[1] ?? ''),
    variable: (/<qry:variable>([^<]*)<\/qry:variable>/.exec(block))?.[1] || undefined,
  };
}

/** Whether the open tag at `index` closes itself, and the offset just past it. */
function scanOpenTag(xml: string, index: number): { isSelfClosing: boolean; next: number } {
  const tagEnd = xml.indexOf('>', index);
  const isSelfClosing = tagEnd > 0 && xml.slice(index, tagEnd + 1).endsWith('/>');
  return { isSelfClosing, next: (tagEnd >= 0 ? tagEnd : index) + 1 };
}

// Find the index of the matching </tagName> for an open tag whose body starts at bodyStart.
// Tracks nesting depth so nested same-name elements are handled correctly.
function findMatchingClose(xml: string, tagName: string, bodyStart: number): number {
  const closeStr = `</${tagName}>`;
  const openRe = new RegExp(String.raw`<${tagName}\b`, 'g');
  let depth = 1;
  let pos = bodyStart;

  while (pos < xml.length && depth > 0) {
    openRe.lastIndex = pos;
    const openMatch = openRe.exec(xml);
    const closeIdx = xml.indexOf(closeStr, pos);

    if (closeIdx === -1) return -1;

    if (openMatch && openMatch.index < closeIdx) {
      const open = scanOpenTag(xml, openMatch.index);
      // Only count non-self-closing open tags
      if (!open.isSelfClosing) depth++;
      pos = open.next;
    } else {
      depth--;
      if (depth === 0) return closeIdx;
      pos = closeIdx + closeStr.length;
    }
  }

  return -1;
}

/** The `<constraint>` children of one characteristic, as conditions and data selections share them. */
function parseConstraints(body: string): PlseConditionConstraint[] {
  const constraints: PlseConditionConstraint[] = [];
  const constrRe = /<constraint\b([^>]*?)(\/>|>([\s\S]*?)<\/constraint>)/g;
  let cm: RegExpExecArray | null;
  while ((cm = constrRe.exec(body)) !== null) {
    const inner = cm[3] ?? '';
    const fromBlock = (/<qry:fromValue>([\s\S]*?)<\/qry:fromValue>/.exec(inner))?.[1] ?? '';
    const toBlock = (/<qry:toValue>([\s\S]*?)<\/qry:toValue>/.exec(inner))?.[1];
    constraints.push({
      selectionType: attr(cm[1], 'selectionType'),
      operator: attr(cm[1], 'operator'),
      exclude: attr(cm[1], 'exclude') === 'true',
      from: parseQryValue(fromBlock),
      to: toBlock ? parseQryValue(toBlock) : undefined,
    });
  }
  return constraints;
}

/**
 * The characteristic restrictions of one element, whether it is a function condition
 * (`<fieldSelection>`) or the content of a data-selection parameter (`<FieldSelection>`
 * inside `<fieldSelectionSet>` — same shape, different capitalisation in the schema).
 */
function parseFieldSelections(body: string, tag: 'fieldSelection' | 'FieldSelection'): PlseCondition[] {
  const out: PlseCondition[] = [];
  const re = new RegExp(String.raw`<${tag}\b([^>]*)>([\s\S]*?)</${tag}>`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const charRaw = attr(m[1], 'characteristic');
    const lastSlash = charRaw.lastIndexOf('/');
    out.push({
      characteristic: lastSlash >= 0 ? charRaw.slice(lastSlash + 1) : charRaw,
      constraints: parseConstraints(m[2]),
    });
  }
  return out;
}

/** The `<selectionRange>` values of a parameter body. */
function parseSelectionRanges(body: string): PlseSelectionRange[] {
  const selections: PlseSelectionRange[] = [];
  const selRe = /<selectionRange\b([^>]*)>([\s\S]*?)<\/selectionRange>/g;
  let sm: RegExpExecArray | null;
  while ((sm = selRe.exec(body)) !== null) {
    const fromBlock = (/<qry:fromValue>([\s\S]*?)<\/qry:fromValue>/.exec(sm[2]))?.[1] ?? '';
    const toBlock = (/<qry:toValue>([\s\S]*?)<\/qry:toValue>/.exec(sm[2]))?.[1];
    const fromQry = parseQryValue(fromBlock);
    const toQry = toBlock ? parseQryValue(toBlock) : undefined;
    selections.push({
      selectionType: attr(sm[1], 'selectionType'),
      operator: attr(sm[1], 'operator'),
      exclude: attr(sm[1], 'exclude') === 'true',
      fromType: fromQry.type,
      fromValue: fromQry.value,
      toType: toQry?.type,
      toValue: toQry?.value,
    });
  }
  return selections;
}

// Parse <parameter> elements from xml, returning only top-level ones (nested handled by recursion).
function parsePlseParameters(xml: string): PlseParameter[] {
  const params: PlseParameter[] = [];
  // The second alternative matches a self-closing tag. Without it such a tag was taken for an
  // opening one, the search for its `</parameter>` ran into the *next* parameter's closing tag,
  // and everything in between was skipped — a key figure selection written as `<parameter …/>`
  // swallowed the whole from/to table that followed it.
  const openRe = /<parameter\b([^>]*?)(\/>|>)/g;
  let match: RegExpExecArray | null;

  while ((match = openRe.exec(xml)) !== null) {
    const attrs = match[1];
    const base = {
      name: attr(attrs, 'name'),
      parameterType: attr(attrs, 'parameterType'),
      multiselection: attr(attrs, 'multiselection'),
      allKeyFigures: attr(attrs, 'allKeyfigures') === 'true',
    };

    if (match[2] === '/>') {
      params.push({ ...base, children: [], selections: [], fieldSelections: [], restrictions: [] });
      continue;
    }

    const bodyStart = match.index + match[0].length;
    const closeIdx = findMatchingClose(xml, 'parameter', bodyStart);
    if (closeIdx === -1) break;

    const body = xml.slice(bodyStart, closeIdx);
    const children = parsePlseParameters(body);

    const selections = children.length === 0 ? parseSelectionRanges(body) : [];

    params.push({
      ...base,
      children,
      selections,
      // A data-selection parameter carries its restrictions in a fieldSelectionSet rather
      // than in a selectionRange; without this the from/to selections of a copy or a
      // distribution function came back empty. Only read where the parameter has no child
      // parameters, as with selectionRange above: the body of a structure parameter contains
      // its children, whose selections would otherwise be repeated on the parent.
      fieldSelections: children.length === 0 ? parseFieldSelections(body, 'FieldSelection') : [],
      restrictions: children.length === 0
        ? [...body.matchAll(/<restriction\b[^>]*?\bcharacteristic="([^"]*)"/g)].map((r) => r[1].slice(r[1].lastIndexOf('/') + 1))
        : [],
    });

    // Advance past the closing tag so the outer loop skips nested parameters
    openRe.lastIndex = closeIdx + '</parameter>'.length;
  }

  return params;
}

/** One characteristic value, with the variable spelled out where the value is a reference. */
function formatQryValue(v: PlseQryValue): string {
  return v.type === 'VariableCIN' ? `variable: ${v.value}` : `${v.type}: "${v.value}"`;
}

/**
 * The operator of a constraint. `exclude` inverts it, and leaving it out prints a condition
 * as its own opposite — an "everything but the unassigned value" restriction read as
 * "exactly the unassigned value".
 */
function formatOperator(operator: string, selectionType: string, exclude: boolean): string {
  return `[${exclude ? 'exclude ' : ''}${operator} | ${selectionType}]`;
}

/** One value of a parameter; a value spanning several lines (FOX code) is printed as a block. */
function formatPlseSelection(s: PlseSelectionRange, pad: string): string[] {
  const lines: string[] = [];
  const op = formatOperator(s.operator, s.selectionType, s.exclude);
  if (s.fromValue.includes('\n')) {
    lines.push(`${pad}  = ${op} ${s.fromType}:`);
    for (const codeLine of s.fromValue.split('\n')) {
      lines.push(`${pad}    | ${codeLine}`);
    }
  } else {
    lines.push(`${pad}  = ${op} ${s.fromType}: "${s.fromValue}"`);
  }
  if (s.toValue !== undefined) {
    lines.push(`${pad}    to ${s.toType}: "${s.toValue}"`);
  }
  return lines;
}

function formatPlseFieldSelection(fs: PlseCondition, pad: string): string[] {
  const lines = [`${pad}  ${fs.characteristic}`];
  for (const c of fs.constraints) {
    let line = `${pad}    ${formatOperator(c.operator, c.selectionType, c.exclude)}  ${formatQryValue(c.from)}`;
    if (c.to) line += `  to  ${formatQryValue(c.to)}`;
    lines.push(line);
  }
  return lines;
}

function formatPlseParameters(params: PlseParameter[], indent: number): string[] {
  const lines: string[] = [];
  const pad = '  '.repeat(indent);

  for (const p of params) {
    let header = `${pad}${p.name}  [${PARAMETER_TYPES[p.parameterType] ?? `type ${p.parameterType}`}]`;
    if (p.multiselection === 'true') header += '  [multi]';
    lines.push(header);

    if (p.children.length > 0) {
      lines.push(...formatPlseParameters(p.children, indent + 1));
    }

    for (const s of p.selections) lines.push(...formatPlseSelection(s, pad));

    if (p.allKeyFigures) lines.push(`${pad}  = all key figures`);
    for (const r of p.restrictions) {
      lines.push(`${pad}  = ${r}`);
    }

    for (const fs of p.fieldSelections) lines.push(...formatPlseFieldSelection(fs, pad));
  }

  return lines;
}

/** Test seam: the parser is where the defects were, and it needs no system to exercise. */
export function parsePlseXmlForTest(xml: string, status: string): PlseInfo {
  return parsePlseXml(xml, status);
}

function parsePlseXml(xml: string, status: string): PlseInfo {
  const rootMatch = /<bwPlanningService:planningService([^>]*)>/.exec(xml);
  if (!rootMatch) {
    throw new Error('Unexpected XML: <bwPlanningService:planningService> root element not found.');
  }
  const rootAttrs = rootMatch[1];
  const name = attr(rootAttrs, 'name');

  const pstRaw = attr(rootAttrs, 'planningServiceType');
  const dotPst = pstRaw.indexOf('.');
  const planningServiceType = dotPst >= 0 ? pstRaw.slice(0, dotPst) : pstRaw;

  const alvlRaw = attr(rootAttrs, 'alvl');
  const dotAlvl = alvlRaw.indexOf('.');
  const alvl = dotAlvl >= 0 ? alvlRaw.slice(0, dotAlvl) : alvlRaw;

  const documentation = decodeDocumentation(attr(rootAttrs, 'documentation'));

  const description = decodeXmlEntities((/<description\b[^>]*\blabel="([^"]*)"/.exec(xml))?.[1] ?? '');
  const tlogoPkg = (/<adtcore:packageRef\b[^>]*\bname="([^"]*)"/.exec(xml))?.[1] ?? '';
  const infoArea = stripInfoAreaSentinel((/<infoArea[^>]*>([^<]+)<\/infoArea>/.exec(xml))?.[1]?.trim() ?? '');

  const charUsages: PlseCharUsage[] = [];
  const cuRe = /<charUsage\b([^>]*)(?:\/>|>[\s\S]*?<\/charUsage>)/g;
  let cum: RegExpExecArray | null;
  while ((cum = cuRe.exec(xml)) !== null) {
    const ioRaw = attr(cum[1], 'infoObject');
    const lastSlash = ioRaw.lastIndexOf('/');
    charUsages.push({
      infoObject: lastSlash >= 0 ? ioRaw.slice(lastSlash + 1) : ioRaw,
      fieldUsage: attr(cum[1], 'fieldUsage'),
      isChangeable: attr(cum[1], 'isChangeable'),
    });
  }

  // PLSE has no OBJECT_STATUS header; derive from body when the caller found nothing
  let resolvedStatus = status;
  if (!resolvedStatus || resolvedStatus === 'unknown') {
    const contentState = (/<contentState>([^<]+)<\/contentState>/.exec(xml))?.[1]?.trim();
    resolvedStatus = contentState === 'ACT' ? 'active'
      : contentState ? contentState.toLowerCase()
      : ((/adtcore:version="([^"]*)"/.exec(xml))?.[1] ?? 'unknown');
  }

  // Every <condition> block, not just the first: each one is a rule.
  const rules: PlseRule[] = [...xml.matchAll(/<condition>([\s\S]*?)<\/condition>/g)].map((m) => ({
    // <fieldSelection> siblings inside <condition> are the conditions of that rule.
    conditions: parseFieldSelections(m[1], 'fieldSelection'),
    parameters: parsePlseParameters(m[1]),
  }));

  return { name, description, planningServiceType, alvl, documentation, status: resolvedStatus, infoArea, package: tlogoPkg, charUsages, rules };
}

export interface FunctionTypeParameter {
  name: string;
  kind: string;
  description: string;
  multiple: boolean;
  infoObject: string;
  defaultValue: string;
  variablesAllowed: boolean;
  children: FunctionTypeParameter[];
}

export interface FunctionType {
  name: string;
  description: string;
  exitClass: string;
  referenceData: boolean;
  emptyRecords: boolean;
  parameters: FunctionTypeParameter[];
}

const PARAMETER_KINDS: Record<string, string> = {
  ElementaryParameter: 'value',
  SelectionParameter: 'selection',
  KeyfigureSelectionParameter: 'key figure selection',
  StructureParameter: 'table',
  InfoObjectParameter: 'InfoObject',
};

function typeParameter(attrs: string, body: string, children: FunctionTypeParameter[]): FunctionTypeParameter {
  const xsiType = attr(attrs, 'xsi:type');
  const kind = xsiType.slice(xsiType.indexOf(':') + 1);
  return {
    name: attr(attrs, 'name'),
    kind: PARAMETER_KINDS[kind] ?? kind,
    description: decodeXmlEntities((/<description\b[^>]*\blabel="([^"]*)"/.exec(body))?.[1] ?? ''),
    multiple: attr(attrs, 'multiselection') === 'true',
    infoObject: attr(attrs, 'infoObject'),
    defaultValue: decodeXmlEntities(attr(attrs, 'internalDefaultValue')),
    variablesAllowed: attr(attrs, 'variablesAllowed') === 'true' || attr(attrs, 'varAllowed') === 'true',
    children,
  };
}

/** A planning function type (PLST): the class that runs it and the parameters it takes. */
export function parseFunctionType(xml: string): FunctionType {
  const root = (/<bwPlanningServiceType:planningServiceType\b([^>]*)>/.exec(xml))?.[1] ?? '';
  const ownDescription = (/<\/tlogoProperties>\s*<description\b[^>]*\blabel="([^"]*)"/.exec(xml))?.[1] ?? '';
  const parameters = [...xml.matchAll(/<parameter\b([^>]*)>([\s\S]*?)<\/parameter>/g)].map((p) => {
    const children = [...p[2].matchAll(/<(elementaryParameter|selectionParameter)\b([^>]*)>([\s\S]*?)<\/\1>/g)].map((c) =>
      typeParameter(c[2], c[3], []),
    );
    return typeParameter(p[1], p[2], children);
  });
  return {
    name: attr(root, 'name'),
    description: decodeXmlEntities(ownDescription),
    exitClass: (/<exitClass\b[^>]*\bname="([^"]*)"/.exec(xml))?.[1] ?? '',
    referenceData: attr(root, 'refData') === 'true',
    emptyRecords: attr(root, 'emptyRecords') === 'true',
    parameters,
  };
}

export function formatFunctionType(t: FunctionType): string[] {
  const lines = [`── Function Type: ${t.name}${t.description ? ` — ${t.description}` : ''} ──`];
  if (t.exitClass) lines.push(`  Class:            ${t.exitClass}`);
  lines.push(`  Reference data:   ${t.referenceData ? 'yes' : 'no'}`);
  lines.push(`  Empty records:    ${t.emptyRecords ? 'processed' : 'not processed'}`);
  const param = (p: FunctionTypeParameter, pad: string) => {
    const details = [p.kind + (p.multiple ? ', multiple' : '')];
    if (p.infoObject) details.push(p.infoObject);
    if (p.defaultValue) details.push(`default ${p.defaultValue}`);
    if (p.variablesAllowed) details.push('variables allowed');
    lines.push(`${pad}${p.name}  [${details.join('; ')}]${p.description ? `  "${p.description}"` : ''}`);
    for (const c of p.children) param(c, pad + '  ');
  };
  lines.push(`  Parameters (${t.parameters.length}):`);
  if (t.parameters.length === 0) lines.push('    (none)');
  for (const p of t.parameters) param(p, '    ');
  return lines;
}

/**
 * The backend escapes a planning function's documentation twice before writing it into the
 * attribute, so its line breaks arrive as `&amp;amp;#xD;&amp;amp;#xA;`.
 */
export function decodeDocumentation(value: string): string {
  let text = value;
  for (let i = 0; i < 3 && /&(?:amp|lt|gt|quot|apos);/.test(text); i++) text = decodeXmlEntities(text);
  return text
    .replaceAll(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replaceAll(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replaceAll(/\r\n?/g, '\n');
}

function plseCharUsageLines(charUsages: PlseCharUsage[]): string[] {
  if (charUsages.length === 0) return ['  (none)'];
  const lines: string[] = [];
  for (const c of charUsages) {
    let line = `  ${c.infoObject}  [${c.fieldUsage}]`;
    if (c.isChangeable === 'true') line += '  changeable';
    lines.push(line);
  }

  // Easy to overlook in the list above, and the usual reason why records that a function is
  // meant to combine never reach it together.
  const block = charUsages.filter((c) => c.fieldUsage !== 'FIELDS_TO_BE_CHANGED');
  lines.push('', `── Block Characteristics (${block.length}) ──`);
  if (block.length === 0) {
    lines.push('  (none — every characteristic is to be changed)');
  } else {
    lines.push(
      '  Not to be changed, so the function runs once per combination of their values:',
      '  records that differ in one of them are never processed in the same call.',
      `  ${block.map((c) => c.infoObject).join(', ')}`,
    );
  }
  return lines;
}

function plseConditionLines(rules: PlseRule[], multiRule: boolean): string[] {
  const conditionCount = rules.reduce((n, r) => n + r.conditions.length, 0);
  if (conditionCount === 0) return [];
  const lines = ['', `── Conditions (${conditionCount}) ──`];
  rules.forEach((rule, i) => {
    if (multiRule) lines.push(`  Rule ${i + 1}`);
    // Same layout as the field selections of a parameter, one level further in per rule.
    const pad = multiRule ? '  ' : '';
    for (const cond of rule.conditions) lines.push(...formatPlseFieldSelection(cond, pad));
  });
  return lines;
}

export async function bwGetPlanningFunction(
  client: BwClient,
  funcName: string,
  format: 'text' | 'raw' = 'text',
): Promise<string> {
  const path = `/sap/bw/modeling/plse/${bwSeg(funcName)}/a`;
  const result = await client.get(path, MEDIA_TYPES['plse']);
  if (format === 'raw') return result.body;
  const headerStatus = result.headers['object_status'] ?? result.headers['OBJECT_STATUS'] ?? '';

  const info = parsePlseXml(result.body, headerStatus);

  const lines: string[] = [
    `Planning Function: ${info.name}`,
    `Status:            ${info.status}`,
    `Description:       ${info.description}`,
    `Function Type:     ${info.planningServiceType}`,
    `Aggregation Level: ${info.alvl}`,
    `InfoArea:          ${info.infoArea || '(none)'}`,
    `Package:           ${info.package}`,
  ];

  if (info.documentation) {
    lines.push('', `── Documentation ──`, info.documentation);
  }

  lines.push('', `── Characteristic Usage (${info.charUsages.length}) ──`, ...plseCharUsageLines(info.charUsages));

  const multiRule = info.rules.length > 1;
  lines.push(...plseConditionLines(info.rules, multiRule), '', `── Parameter Tree ──`);
  if (info.rules.every((r) => r.parameters.length === 0)) {
    lines.push('  (no parameters)');
  } else {
    info.rules.forEach((rule, i) => {
      if (multiRule) lines.push(`  Rule ${i + 1}`);
      lines.push(...formatPlseParameters(rule.parameters, multiRule ? 2 : 1));
    });
  }

  if (info.planningServiceType) {
    lines.push('');
    try {
      const type = await client.get(`/sap/bw/modeling/plst/${bwSeg(info.planningServiceType)}/a`, MEDIA_TYPES['plst']);
      lines.push(...formatFunctionType(parseFunctionType(type.body)));
    } catch (err) {
      lines.push(`── Function Type: ${info.planningServiceType} ──`, `  Not readable: ${(err as Error).message.split('\n')[0]}`);
    }
  }

  return lines.join('\n');
}

// ── bwGetPlanningFilter ───────────────────────────────────────────────────────

/**
 * A planning filter is a query document whose main component is the filter itself: its
 * selections sit on the main component, the variables it uses travel along as subcomponents.
 */
export async function bwGetPlanningFilter(
  client: BwClient,
  filterName: string,
  format: 'text' | 'raw' = 'text',
): Promise<string> {
  const result = await client.get(`/sap/bw/modeling/filter/${bwSeg(filterName)}/a`, MEDIA_TYPES['filter']);
  if (format === 'raw') return result.body;
  const f = parseQueryDocument(result.body, filterName);
  // The main component carries its description twice, which leaves the parsed one empty.
  if (!f['description']) {
    const desc = (/<Qry:mainComponent\b[\s\S]*?<Qry:entityProperties\b[^>]*?\badt[Cc]ore:description="([^"]*)"/.exec(result.body))?.[1];
    if (desc) f['description'] = decodeXmlEntities(desc);
  }
  const lines = [
    `Planning Filter:   ${f['name']}${f['description'] ? ` — ${f['description']}` : ''}`,
    `Aggregation Level: ${f['infoProvider'] || '(none)'}`,
    `InfoArea:          ${f['infoArea'] || '(none)'}`,
    `Package:           ${f['package'] || '(none)'}`,
    `Changed:           ${f['changedAt'] || '—'}`,
  ];
  renderVariablesAndFilter(f, lines);
  if (((f['filter'] as unknown[]) ?? []).length === 0) lines.push('', '── Filter ──', '  (no restriction)');
  return lines.join('\n');
}
