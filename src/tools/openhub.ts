import { BwClient, MEDIA_TYPES, bwSeg, stripInfoAreaSentinel } from '../bw-client.js';
import { queryAccept } from './query.js';

interface OpenHubField {
  name: string;
  label: string;
  infoObjectName?: string;
  typeName: string;
  length?: string;
  precision?: string;
  scale?: string;
  conversionRoutine?: string;
  compoundInfoObjects: string[];
  fieldName?: string;
  key: boolean;
  externalFormat: boolean;
  outputLength?: string;
  outputDataType?: string;
}

interface FileProperties {
  fileName: string;
  separator: string;
  fileType: string;
  isFileOnAppserver: boolean;
  serverName: string;
  isLogicalFileNameSet: boolean;
  logicalFileName: string;
  path: string;
  isHdfsFile: boolean;
  httpConnection: string;
  isSapStandardXml: boolean;
  isStandardBinaryXml: boolean;
  targetCodePage: string;
  targetCodePageDescr: string;
}

interface DatabaseProperties {
  writeMode: string;
  useTechnicalKey: boolean;
  connectionType: string;
  dbConnectionName: string;
}

interface OpenHubInfo {
  name: string;
  description: string;
  status: string;
  destinationType: string;
  sourceTlogo: string;
  sourceObjectName: string;
  dbTable: string;
  infoArea: string;
  package: string;
  systemCodePage: string;
  sendNotificationRFC: boolean;
  sendNotificationRFCDest: string;
  dtpExternalProgram: boolean;
  fields: OpenHubField[];
  fileProperties?: FileProperties;
  databaseProperties?: DatabaseProperties;
  thirdPartyProperties: Array<{ name: string; value: string }>;
}

function decodeXmlEntities(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function attr(tag: string, attrName: string): string {
  const m = new RegExp(String.raw`\b${attrName}="([^"]*)"`).exec(tag);
  return m ? decodeXmlEntities(m[1]) : '';
}

function parseOpenHubField(elAttrs: string, elBody: string, keyNames: Set<string>): OpenHubField {
  const fieldName = attr(elAttrs, 'name');
  const infoObjectName = attr(elAttrs, 'infoObjectName') || undefined;
  const conversionRoutine = attr(elAttrs, 'conversionRoutine') || undefined;

  const labelMatch = /<endUserTexts\b[^>]*\blabel="([^"]*)"/.exec(elBody);
  const label = labelMatch ? decodeXmlEntities(labelMatch[1]) : '';

  const inlineMatch = /<inlineType\b([^>]*)\/?>/.exec(elBody);
  const inlineAttrs = inlineMatch?.[1] ?? '';
  const typeName = attr(inlineAttrs, 'name');
  const length = attr(inlineAttrs, 'length') || undefined;
  const precision = attr(inlineAttrs, 'precision') || undefined;
  const scale = attr(inlineAttrs, 'scale') || undefined;

  const cvpMatch = /<consumptionViewProperties\b([^>]*)/.exec(elBody);
  const cvpFieldName = cvpMatch ? (attr(cvpMatch[1], 'fieldName') || undefined) : undefined;

  const compoundInfoObjects: string[] = [];
  const compRegex = /<compoundInfoObject>([^<]+)<\/compoundInfoObject>/g;
  let cm: RegExpExecArray | null;
  while ((cm = compRegex.exec(elBody)) !== null) {
    const compValue = cm[1].trim();
    compoundInfoObjects.push(compValue.startsWith('#///') ? compValue.slice(4) : compValue);
  }

  return {
    name: fieldName,
    label,
    infoObjectName,
    typeName,
    length,
    precision,
    scale,
    conversionRoutine,
    compoundInfoObjects,
    fieldName: cvpFieldName,
    key: keyNames.has(fieldName),
    externalFormat: attr(elAttrs, 'externalFormat') === 'true',
    outputLength: attr(elAttrs, 'outputLength') || undefined,
    outputDataType: attr(elAttrs, 'outputDataType') || undefined,
  };
}

function parseFileProperties(xml: string): FileProperties | undefined {
  const fpMatch = /<fileProperties\b([^>]*)\/?>/.exec(xml);
  if (!fpMatch) return undefined;
  const fp = fpMatch[1];
  return {
    fileName: attr(fp, 'fileName'),
    separator: attr(fp, 'separator'),
    fileType: attr(fp, 'fileType'),
    isFileOnAppserver: attr(fp, 'isFileOnAppserver') === 'true',
    serverName: attr(fp, 'serverName'),
    isLogicalFileNameSet: attr(fp, 'isLogicalFileNameSet') === 'true',
    logicalFileName: attr(fp, 'logicalFileName'),
    path: attr(fp, 'path'),
    isHdfsFile: attr(fp, 'isHdfsFile') === 'true',
    httpConnection: attr(fp, 'httpConnection'),
    isSapStandardXml: attr(fp, 'isSapStandardXml') === 'true',
    isStandardBinaryXml: attr(fp, 'isStandardBinaryXml') === 'true',
    targetCodePage: attr(fp, 'targetCodePage'),
    targetCodePageDescr: attr(fp, 'targetCodePageDescr'),
  };
}

function parseDatabaseProperties(xml: string): DatabaseProperties | undefined {
  const dbMatch = /<databaseProperties\b([^>]*)\/?>/.exec(xml);
  if (!dbMatch) return undefined;
  const db = dbMatch[1];
  return {
    writeMode: attr(db, 'writeMode'),
    useTechnicalKey: attr(db, 'useTechnicalKey') === 'true',
    connectionType: attr(db, 'connectionType'),
    dbConnectionName: attr(db, 'dbConnectionName'),
  };
}

function parseOpenHubXml(xml: string, status: string): OpenHubInfo {
  const rootMatch = /<dest:destination([^>]*)>/.exec(xml);
  if (!rootMatch) {
    throw new Error('Unexpected XML structure: <dest:destination> root element not found. Cannot parse Open Hub Destination.');
  }
  const rootAttrs = rootMatch[1];
  const name = attr(rootAttrs, 'name');
  const destinationType = attr(rootAttrs, 'destinationType');
  const sourceTlogo = attr(rootAttrs, 'sourceTlogo');
  const sourceObjectName = attr(rootAttrs, 'sourceObjectName') || attr(rootAttrs, 'sourceObjnm');
  const dbTable = attr(rootAttrs, 'dbTable');
  const systemCodePage = [attr(rootAttrs, 'systemCodePage'), attr(rootAttrs, 'systemCodePageDescr')].filter(Boolean).join(' ');
  // A classic release sends no object_status header; the status then comes from the body.
  if (status === 'unknown') {
    status = (/<objectStatus>([^<]*)<\/objectStatus>/.exec(xml))?.[1] ?? status;
  }
  const sendNotificationRFC = attr(rootAttrs, 'sendNotificationRFC') === 'true';
  const sendNotificationRFCDest = attr(rootAttrs, 'sendNotificationRFCDest');
  const dtpExternalProgram = attr(rootAttrs, 'dtpExternalProgram') === 'true';

  const descMatch = /<endUserTexts\b[^>]*\blabel="([^"]*)"/.exec(xml);
  const description = descMatch ? decodeXmlEntities(descMatch[1]) : '';

  const tlogoPkg = (/<adtcore:packageRef\b[^>]*\bname="([^"]*)"/.exec(xml))?.[1] ?? '';
  const infoArea = stripInfoAreaSentinel((/<infoArea[^>]*>([^<]+)<\/infoArea>/.exec(xml))?.[1]?.trim() ?? '');

  const keyNames = new Set<string>();
  const keyRegex = /<keyElement>[^<]*#\/\/\/([^<]+)<\/keyElement>/g;
  let km: RegExpExecArray | null;
  while ((km = keyRegex.exec(xml)) !== null) {
    keyNames.add(km[1]);
  }

  const fields: OpenHubField[] = [];
  const elementRegex = /<element\b([^>]*)>([\s\S]*?)<\/element>/g;
  let em: RegExpExecArray | null;
  while ((em = elementRegex.exec(xml)) !== null) {
    fields.push(parseOpenHubField(em[1], em[2], keyNames));
  }

  const fileProperties = parseFileProperties(xml);
  const databaseProperties = parseDatabaseProperties(xml);

  const thirdPartyProperties: Array<{ name: string; value: string }> = [];
  for (const tp of xml.matchAll(/<thirdPartyProperties\b([^>]*)\/?>/g)) {
    thirdPartyProperties.push({ name: attr(tp[1], 'propertyName'), value: attr(tp[1], 'propertyValue') });
  }

  return {
    name,
    description,
    status,
    destinationType,
    sourceTlogo,
    sourceObjectName,
    dbTable,
    infoArea,
    package: tlogoPkg,
    systemCodePage,
    sendNotificationRFC,
    sendNotificationRFCDest,
    dtpExternalProgram,
    fields,
    fileProperties,
    databaseProperties,
    thirdPartyProperties,
  };
}

const DESTINATION_TYPE_LABELS: Record<string, string> = {
  TAB: 'Database table',
  FILE: 'Flat file',
  TAB3: 'Third-party tool',
};

const FILE_TYPE_LABELS: Record<string, string> = {
  FILE: 'CSV',
  FILE_FIX: 'fixed length (TXT)',
  FILE_XML: 'XML',
};

/** A code followed by its readable label in parentheses, where one is known. */
function withLabel(code: string, labels: Record<string, string>): string {
  return `${code}${labels[code] ? ` (${labels[code]})` : ''}`;
}

function formatDatabaseProperties(db: DatabaseProperties): string[] {
  return [
    '',
    `── Database Properties ──`,
    `  Write mode:      ${db.writeMode}`,
    `  Technical key:   ${db.useTechnicalKey ? 'yes' : 'no (semantic key from the key fields)'}`,
    `  Connection type: ${db.connectionType}${db.dbConnectionName ? ` (${db.dbConnectionName})` : ''}`,
  ];
}

function fileLocation(fp: FileProperties): string {
  if (fp.isHdfsFile) return `HDFS (${fp.httpConnection || 'no HTTP connection'})`;
  if (fp.isFileOnAppserver) return `application server${fp.serverName ? ` ${fp.serverName}` : ''}`;
  return 'local workstation';
}

function xmlFlavour(fp: FileProperties): string {
  if (fp.isSapStandardXml) return 'SAP standard XML';
  return fp.isStandardBinaryXml ? 'SAP binary protocol XML' : 'plain';
}

function formatFileProperties(fp: FileProperties): string[] {
  const lines: string[] = [
    '',
    `── File Properties ──`,
    `  File type:      ${withLabel(fp.fileType, FILE_TYPE_LABELS)}`,
    `  File name:      ${fp.isLogicalFileNameSet ? `${fp.logicalFileName} (logical file name)` : fp.fileName}`,
    `  Location:       ${fileLocation(fp)}`,
  ];
  if (fp.path) lines.push(`  Directory:      ${fp.path}`);
  if (fp.fileType === 'FILE') lines.push(`  Separator:      ${fp.separator}`);
  if (fp.fileType === 'FILE_XML') lines.push(`  XML flavour:    ${xmlFlavour(fp)}`);
  if (fp.targetCodePage) lines.push(`  Target code page: ${fp.targetCodePage} ${fp.targetCodePageDescr}`.trimEnd());
  return lines;
}

function fieldTypeInfo(f: OpenHubField): string {
  if (f.precision !== undefined && f.scale !== undefined) return `${f.typeName}(${f.precision},${f.scale})`;
  if (f.precision !== undefined) return `${f.typeName}(${f.precision})`;
  if (f.length !== undefined) return `${f.typeName}(${f.length})`;
  return f.typeName;
}

function formatOpenHubField(f: OpenHubField): string[] {
  const keyMark = f.key ? '[KEY] ' : '      ';
  let line = `  ${keyMark}${f.name}  ${fieldTypeInfo(f)}`;
  if (f.label) line += `  "${f.label}"`;
  if (f.infoObjectName) line += `  [IOBJ: ${f.infoObjectName}]`;
  if (f.conversionRoutine) line += `  [conv: ${f.conversionRoutine}]`;
  if (f.fieldName && f.fieldName !== f.name) line += `  [col: ${f.fieldName}]`;
  if (f.externalFormat) line += `  [external: ${f.outputDataType ?? 'CHAR'}(${f.outputLength ?? '?'})]`;
  return f.compoundInfoObjects.length > 0
    ? [line, `           Compounding: ${f.compoundInfoObjects.join(', ')}`]
    : [line];
}

function formatOpenHub(info: OpenHubInfo, rawXml: string): string {
  const lines: string[] = [
    `Open Hub Destination: ${info.name}`,
    `Status:              ${info.status}`,
    `Description:         ${info.description}`,
    `Destination Type:    ${withLabel(info.destinationType, DESTINATION_TYPE_LABELS)}`,
    '',
    `InfoArea: ${info.infoArea || '(none)'}`,
    `Package:  ${info.package}`,
    `DB Table: ${info.dbTable}${info.destinationType === 'FILE' && info.dbTable ? ' (reserved name only: a file destination has no database table)' : ''}`,
  ];
  if (info.sourceObjectName) lines.push(`Source:   ${info.sourceTlogo} ${info.sourceObjectName}`);
  if (info.systemCodePage) lines.push(`System code page: ${info.systemCodePage}`);
  if (info.sendNotificationRFC) lines.push(`RFC notification after load: yes (${info.sendNotificationRFCDest || 'no destination'})`);
  if (info.dtpExternalProgram) lines.push(`DTP started by external program: yes`);

  if (info.databaseProperties) lines.push(...formatDatabaseProperties(info.databaseProperties));
  if (info.fileProperties) lines.push(...formatFileProperties(info.fileProperties));

  if (info.thirdPartyProperties.length > 0) {
    lines.push('', `── Third-Party Properties ──`);
    for (const p of info.thirdPartyProperties) lines.push(`  ${p.name}: ${p.value}`);
  }

  lines.push('', `── Fields (${info.fields.length}) ──`);
  for (const f of info.fields) lines.push(...formatOpenHubField(f));

  lines.push('', `── Raw XML ──`, rawXml);
  return lines.join('\n');
}

export async function bwGetOpenHub(client: BwClient, openHubName: string): Promise<string> {
  const path = `/sap/bw/modeling/dest/${bwSeg(openHubName)}/m`;
  const result = await client.get(path, MEDIA_TYPES['dest']);
  const status = result.headers['object_status'] ?? result.headers['OBJECT_STATUS'] ?? 'unknown';
  return formatOpenHub(parseOpenHubXml(result.body, status), result.body);
}

// ── Update ───────────────────────────────────────────────────────────────────

export interface OpenHubFieldInput {
  name: string;
  infoObjectName?: string;
  type: string;
  length: number;
  label: string;
  isKey?: boolean;
}

export interface OpenHubUpdateOptions {
  description?: string;
  writeMode?: OpenHubWriteMode;
  useTechnicalKey?: boolean;
  connectionType?: OpenHubConnectionType;
  dbConnectionName?: string;
  fileType?: OpenHubFileType;
  fileName?: string;
  separator?: string;
  fileOnAppServer?: boolean;
  serverName?: string;
  logicalFileName?: string;
  directory?: string;
  keyFields?: string[];
  externalFormatOn?: string[];
  externalFormatOff?: string[];
  sendNotificationRfc?: boolean;
  rfcDestination?: string;
  dtpExternalProgram?: boolean;
  fields?: OpenHubFieldInput[];
  removeFields?: string[];
  /** Current field name to new field name. */
  renameFields?: Record<string, string>;
  transport?: string;
}

/**
 * The output length of a field in external format, as the modeling tools compute it from the
 * inline type when the external format is switched on.
 */
function externalOutputLength(inlineTypeTag: string): number {
  const type = attr(inlineTypeTag, 'name');
  const length = Number(attr(inlineTypeTag, 'length') || 0);
  const precision = Number(attr(inlineTypeTag, 'precision') || 0);
  const scale = Number(attr(inlineTypeTag, 'scale') || 0);
  switch (type) {
    case 'CHAR': case 'NUMC': return length;
    case 'STRG': case 'SSTR': case 'RSTR': return 0;
    case 'CUKY': return 5;
    case 'UNIT': return 3;
    case 'DEC': case 'CURR': case 'QUAN': {
      let charLength = 31;
      if (length !== 0) charLength = Math.floor(length / 2) * 2 + 1;
      if (precision !== 0) {
        charLength = Math.floor(precision / 2) * 2 + 1;
        if (scale > 0) {
          charLength += 1 + scale;
          if (scale > 31) charLength -= 31;
        }
      }
      return charLength;
    }
    case 'FLTP': return 23;
    case 'INT1': return 3;
    case 'INT2': return 5;
    case 'INT4': return 10;
    case 'INT8': return 19;
    case 'LANG': return 2;
    case 'DATS': return 10;
    case 'TIMS': return 8;
    case 'CLNT': return 3;
    default: return 10;
  }
}

function setTagAttr(tag: string, name: string, value: string): string {
  const re = new RegExp(String.raw`\s${name}="[^"]*"`);
  return re.test(tag) ? tag.replace(re, ` ${name}="${value}"`) : tag.replace(/(\s*\/?>)$/, ` ${name}="${value}"$1`);
}

function setElementAttr(xml: string, element: string, name: string, value: string, destName: string): string {
  const re = new RegExp(String.raw`<${element}\b[^>]*>`);
  const m = xml.match(re);
  if (!m) throw new Error(`Open Hub Destination ${destName} has no <${element}> element; this option applies to the other destination type.`);
  return xml.replace(re, () => setTagAttr(m[0], name, value));
}

function elementBlock(xml: string, fieldName: string): RegExpMatchArray | null {
  const esc = fieldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(String.raw`<element\b[^>]*\bname="${esc}"[^>]*>[\s\S]*?</element>`).exec(xml);
}

const MAX_FIELD_NAME_LENGTH = 16;
const RESERVED_FIELD_NAMES = new Set(['OHREQUID', 'REQTSN', 'DATAPAKID', 'RECORD']);

/** The rules the activation check applies to the field name of a table destination. */
function assertValidFieldName(fieldName: string): void {
  if (fieldName.length > MAX_FIELD_NAME_LENGTH) {
    throw new Error(`Field name ${fieldName} is longer than ${MAX_FIELD_NAME_LENGTH} characters; the activation check refuses it.`);
  }
  if (!/^[A-Z][A-Z0-9_]*$/.test(fieldName)) {
    throw new Error(`Field name ${fieldName} must start with a letter and consist of letters, digits and underscores.`);
  }
  if (RESERVED_FIELD_NAMES.has(fieldName)) {
    throw new Error(`Field name ${fieldName} is reserved for the technical key of a table destination.`);
  }
}

function renameField(xml: string, from: string, to: string, destName: string): string {
  const block = elementBlock(xml, from);
  if (!block) throw new Error(`field ${from} is not a field of Open Hub Destination ${destName}.`);
  if (elementBlock(xml, to)) throw new Error(`Open Hub Destination ${destName} already has a field ${to}.`);
  const openTag = /<element\b[^>]*>/.exec(block[0])![0];
  const renamed = block[0].replace(openTag, () => setTagAttr(openTag, 'name', to));
  return xml
    .replace(block[0], () => renamed)
    .split(`<keyElement>#///${from}</keyElement>`)
    .join(`<keyElement>#///${to}</keyElement>`);
}

function buildDestElement(field: OpenHubFieldInput): string {
  const name = field.name.toUpperCase();
  const label = escapeXmlAttr(field.label);
  if (field.infoObjectName) {
    const iobj = field.infoObjectName.toUpperCase();
    return (
      `<element externalFormat="false" xsi:type="dest:DestElement" name="${name}" infoObjectName="${iobj}">` +
      `<endUserTexts label="${label}"/>` +
      `<inlineType name="${field.type}" globalElementName="${iobj}" length="${field.length}"/>` +
      `<localProperties xsi:type="BwCore:LocalCharacteristicProperties"/>` +
      `<associationType>1</associationType>` +
      `</element>`
    );
  }
  return (
    `<element externalFormat="false" xsi:type="dest:DestElement" name="${name}">` +
    `<endUserTexts label="${label}"/>` +
    `<inlineType name="${field.type}" length="${field.length}"/>` +
    `<localProperties xsi:type="BwCore:LocalCharacteristicProperties"/>` +
    `</element>`
  );
}

/** The destination document being changed, with one line per applied change. */
interface DestEdit {
  xml: string;
  name: string;
  applied: string[];
}

function rootTag(xml: string): string {
  return (/<dest:destination\b[^>]*>/.exec(xml))?.[0] ?? '';
}

function databaseTag(xml: string): string {
  return (/<databaseProperties\b[^>]*>/.exec(xml))?.[0] ?? '';
}

function filePropertiesTag(xml: string): string {
  return (/<fileProperties\b[^>]*>/.exec(xml))?.[0] ?? '';
}

function applyDescription(e: DestEdit, o: OpenHubUpdateOptions): void {
  if (o.description === undefined) return;
  const at = e.xml.indexOf('<element');
  const head = at >= 0 ? e.xml.slice(0, at) : e.xml;
  const tag = `<endUserTexts label="${escapeXmlAttr(o.description)}"/>`;
  e.xml = /<endUserTexts\b[^>]*\/>/.test(head)
    ? head.replace(/<endUserTexts\b[^>]*\/>/, tag) + (at >= 0 ? e.xml.slice(at) : '')
    : e.xml.replace(/(<dest:destination\b[^>]*>)/, `$1${tag}`);
  e.applied.push('description');
}

function assertOptionsFitType(o: OpenHubUpdateOptions, name: string, destType: string): void {
  const dbOptions = o.writeMode !== undefined || o.useTechnicalKey !== undefined || o.connectionType !== undefined || o.dbConnectionName !== undefined;
  if (dbOptions && destType !== 'TAB') throw new Error(`Open Hub Destination ${name} is a ${destType} destination; the database options apply to a table destination only.`);
  const fileOptions = o.fileType !== undefined || o.fileName !== undefined || o.separator !== undefined || o.fileOnAppServer !== undefined || o.serverName !== undefined || o.logicalFileName !== undefined || o.directory !== undefined;
  if (fileOptions && destType !== 'FILE') throw new Error(`Open Hub Destination ${name} is a ${destType} destination; the file options apply to a file destination only.`);
}

function applyTechnicalKey(e: DestEdit, o: OpenHubUpdateOptions, writeMode: string): void {
  if (o.useTechnicalKey === undefined) return;
  e.xml = setElementAttr(e.xml, 'databaseProperties', 'useTechnicalKey', String(o.useTechnicalKey), e.name);
  e.applied.push(`technical key ${o.useTechnicalKey}`);
  if (!o.useTechnicalKey) return;
  // The editor clears the semantic key and turns overwrite into delete-and-insert.
  if (/<keyElement>/.test(e.xml)) {
    e.xml = e.xml.replaceAll(/<keyElement>[^<]*<\/keyElement>/g, '');
    e.applied.push('semantic key removed (technical key)');
  }
  if (writeMode === 'OVERWRITE' && o.writeMode === undefined) {
    e.xml = setElementAttr(e.xml, 'databaseProperties', 'writeMode', 'DEL_INSERT', e.name);
    e.applied.push('write mode DEL_INSERT (overwrite needs a semantic key)');
  }
}

function applyWriteMode(e: DestEdit, o: OpenHubUpdateOptions, technicalKey: boolean): void {
  if (o.writeMode === undefined) return;
  if (technicalKey && o.writeMode === 'OVERWRITE') {
    throw new Error('write_mode "OVERWRITE" needs a semantic key; with a technical key only "INSERT" or "DEL_INSERT" are possible.');
  }
  e.xml = setElementAttr(e.xml, 'databaseProperties', 'writeMode', o.writeMode, e.name);
  e.applied.push(`write mode ${o.writeMode}`);
}

function applyConnection(e: DestEdit, o: OpenHubUpdateOptions): void {
  if (o.connectionType !== undefined) {
    const connectionName = o.dbConnectionName ?? attr(databaseTag(e.xml), 'dbConnectionName');
    if (o.connectionType !== 'LOCAL' && !connectionName) throw new Error(`connection_type "${o.connectionType}" requires db_connection_name.`);
    e.xml = setElementAttr(e.xml, 'databaseProperties', 'connectionType', o.connectionType, e.name);
    if (o.connectionType === 'LOCAL' && o.dbConnectionName === undefined) e.xml = setElementAttr(e.xml, 'databaseProperties', 'dbConnectionName', '', e.name);
    e.applied.push(`connection type ${o.connectionType}`);
  }
  if (o.dbConnectionName !== undefined) {
    e.xml = setElementAttr(e.xml, 'databaseProperties', 'dbConnectionName', escapeXmlAttr(o.dbConnectionName), e.name);
    e.applied.push(`connection name ${o.dbConnectionName || '(none)'}`);
  }
}

function applyKeyFields(e: DestEdit, o: OpenHubUpdateOptions, technicalKey: boolean): void {
  if (o.keyFields === undefined) return;
  if (technicalKey) throw new Error('key_fields cannot be set while the technical key is used; set use_technical_key false first.');
  const names = o.keyFields.map((f) => f.trim()).filter(Boolean);
  for (const f of names) {
    if (!elementBlock(e.xml, f) && !(o.fields ?? []).some((n) => n.name.toUpperCase() === f.toUpperCase())) {
      throw new Error(`key field ${f} is not a field of Open Hub Destination ${e.name}. bw_get_open_hub lists the field names, including any $BIC$ prefix.`);
    }
  }
  e.xml = e.xml.replaceAll(/<keyElement>[^<]*<\/keyElement>/g, '');
  const keyXml = names.map((f) => `<keyElement>#///${f}</keyElement>`).join('');
  e.xml = e.xml.replace(/<tlogoProperties\b/, `${keyXml}<tlogoProperties`);
  e.applied.push(`key fields ${names.join(', ') || '(none)'}`);
}

function applyTableOptions(e: DestEdit, o: OpenHubUpdateOptions): void {
  const technicalKey = o.useTechnicalKey ?? attr(databaseTag(e.xml), 'useTechnicalKey') === 'true';
  const writeMode = o.writeMode ?? attr(databaseTag(e.xml), 'writeMode');
  applyTechnicalKey(e, o, writeMode);
  applyWriteMode(e, o, technicalKey);
  applyConnection(e, o);
  applyKeyFields(e, o, technicalKey);
}

function applyFileType(e: DestEdit, o: OpenHubUpdateOptions): void {
  if (o.fileType === undefined) return;
  const lit = FILE_TYPE_LITERALS[o.fileType];
  e.xml = setElementAttr(e.xml, 'fileProperties', 'fileType', lit.literal, e.name);
  const current = attr(filePropertiesTag(e.xml), 'fileName');
  if (o.fileName === undefined && current.includes('.')) {
    e.xml = setElementAttr(e.xml, 'fileProperties', 'fileName', current.replace(/\.[^.]*$/, '') + lit.extension, e.name);
  }
  if (o.fileType === 'XML' && attr(filePropertiesTag(e.xml), 'isSapStandardXml') !== 'true' && attr(filePropertiesTag(e.xml), 'isStandardBinaryXml') !== 'true') {
    e.xml = setElementAttr(e.xml, 'fileProperties', 'isSapStandardXml', 'true', e.name);
  }
  e.applied.push(`file type ${o.fileType}`);
}

function applyFileNameAndSeparator(e: DestEdit, o: OpenHubUpdateOptions): void {
  if (o.fileName !== undefined) {
    e.xml = setElementAttr(e.xml, 'fileProperties', 'fileName', escapeXmlAttr(o.fileName), e.name);
    e.applied.push(`file name ${o.fileName}`);
  }
  if (o.separator !== undefined) {
    if (attr(filePropertiesTag(e.xml), 'fileType') !== 'FILE') throw new Error('separator applies to a CSV file only.');
    if (o.separator.length !== 1) throw new Error('separator must be exactly one character.');
    e.xml = setElementAttr(e.xml, 'fileProperties', 'separator', escapeXmlAttr(o.separator), e.name);
    e.applied.push(`separator ${o.separator}`);
  }
}

function applyFileOnAppServer(e: DestEdit, o: OpenHubUpdateOptions): void {
  if (o.fileOnAppServer === undefined) return;
  e.xml = setElementAttr(e.xml, 'fileProperties', 'isFileOnAppserver', String(o.fileOnAppServer), e.name);
  if (!o.fileOnAppServer) {
    // The editor drops the logical file name and the directory when the file leaves the server.
    e.xml = setElementAttr(e.xml, 'fileProperties', 'isLogicalFileNameSet', 'false', e.name);
    e.xml = setElementAttr(e.xml, 'fileProperties', 'path', o.directory !== undefined ? escapeXmlAttr(o.directory) : '', e.name);
  }
  e.applied.push(`file on application server ${o.fileOnAppServer}`);
}

function applyFileLocation(e: DestEdit, o: OpenHubUpdateOptions): void {
  const onServer = attr(filePropertiesTag(e.xml), 'isFileOnAppserver') === 'true';
  if (o.serverName !== undefined) {
    if (!onServer) throw new Error('server_name applies to a file on the application server.');
    e.xml = setElementAttr(e.xml, 'fileProperties', 'serverName', escapeXmlAttr(o.serverName), e.name);
    e.applied.push(`server ${o.serverName}`);
  }
  if (o.logicalFileName !== undefined) {
    if (!onServer) throw new Error('logical_file_name applies to a file on the application server.');
    e.xml = setElementAttr(e.xml, 'fileProperties', 'isLogicalFileNameSet', String(o.logicalFileName !== ''), e.name);
    e.xml = setElementAttr(e.xml, 'fileProperties', 'logicalFileName', escapeXmlAttr(o.logicalFileName), e.name);
    e.applied.push(o.logicalFileName ? `logical file name ${o.logicalFileName}` : 'logical file name removed');
  }
  if (o.directory !== undefined && o.fileOnAppServer !== false) {
    // The server keeps its work directory for a file on the application server, whatever is sent.
    if (onServer) throw new Error('directory applies to a file on the local workstation; on the application server the server always uses its work directory.');
    e.xml = setElementAttr(e.xml, 'fileProperties', 'path', escapeXmlAttr(o.directory), e.name);
    e.applied.push(`directory ${o.directory || '(none)'}`);
  }
}

function applyFileOptions(e: DestEdit, o: OpenHubUpdateOptions): void {
  applyFileType(e, o);
  applyFileNameAndSeparator(e, o);
  applyFileOnAppServer(e, o);
  applyFileLocation(e, o);
}

function applyNotification(e: DestEdit, o: OpenHubUpdateOptions): void {
  if (o.sendNotificationRfc !== undefined || o.rfcDestination !== undefined) {
    const send = o.sendNotificationRfc ?? attr(rootTag(e.xml), 'sendNotificationRFC') === 'true';
    if (send && !(o.rfcDestination ?? attr(rootTag(e.xml), 'sendNotificationRFCDest'))) {
      throw new Error('send_notification_rfc needs rfc_destination, the RFC destination that is notified after a load.');
    }
    e.xml = setElementAttr(e.xml, 'dest:destination', 'sendNotificationRFC', String(send), e.name);
    e.xml = setElementAttr(e.xml, 'dest:destination', 'sendNotificationRFCDest', send ? escapeXmlAttr(o.rfcDestination ?? '') : '', e.name);
    e.applied.push(send ? `RFC notification to ${o.rfcDestination}` : 'RFC notification off');
  }
  if (o.dtpExternalProgram !== undefined) {
    e.xml = setElementAttr(e.xml, 'dest:destination', 'dtpExternalProgram', String(o.dtpExternalProgram), e.name);
    e.applied.push(`DTP started by external program ${o.dtpExternalProgram}`);
  }
}

function applyRenamesAndRemovals(e: DestEdit, o: OpenHubUpdateOptions): void {
  const renames = Object.entries(o.renameFields ?? {});
  if (renames.length) {
    for (const [from, toRaw] of renames) {
      const to = toRaw.trim().toUpperCase();
      assertValidFieldName(to);
      e.xml = renameField(e.xml, from, to, e.name);
    }
    e.applied.push(`fields renamed ${renames.map(([from, to]) => `${from} to ${to.trim().toUpperCase()}`).join(', ')}`);
  }

  if (o.removeFields?.length) {
    for (const raw of o.removeFields) {
      const block = elementBlock(e.xml, raw);
      if (!block) throw new Error(`field ${raw} is not a field of Open Hub Destination ${e.name}.`);
      e.xml = e.xml.replace(block[0], '');
      e.xml = e.xml.replace(new RegExp(`<keyElement>#///${raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</keyElement>`), '');
    }
    e.applied.push(`fields removed ${o.removeFields.join(', ')}`);
  }
}

function applyNewFields(e: DestEdit, o: OpenHubUpdateOptions, isTable: boolean): void {
  if (!o.fields?.length) return;
  const added: string[] = [];
  const keys: string[] = [];
  for (const f of o.fields) {
    if (elementBlock(e.xml, f.name.toUpperCase())) continue;
    e.xml = e.xml.replace(/<keyElement>|<tlogoProperties\b/, (m) => buildDestElement(f) + m);
    added.push(f.name.toUpperCase());
    if (f.isKey) keys.push(f.name.toUpperCase());
  }
  if (keys.length) {
    if (!isTable || attr(databaseTag(e.xml), 'useTechnicalKey') === 'true') {
      throw new Error('is_key needs a table destination with a semantic key.');
    }
    e.xml = e.xml.replace(/<tlogoProperties\b/, keys.map((k) => `<keyElement>#///${k}</keyElement>`).join('') + '<tlogoProperties');
  }
  e.applied.push(added.length ? `fields added ${added.join(', ')}` : 'no new fields (all exist)');
}

function setExternalFormat(e: DestEdit, raw: string, on: boolean): void {
  const block = elementBlock(e.xml, raw);
  if (!block) throw new Error(`field ${raw} is not a field of Open Hub Destination ${e.name}.`);
  let el = block[0];
  const openTag = /<element\b[^>]*>/.exec(el)![0];
  let newTag = setTagAttr(openTag, 'externalFormat', String(on));
  if (on) {
    const inlineTag = (/<inlineType\b[^>]*>/.exec(el))?.[0] ?? '';
    newTag = setTagAttr(newTag, 'outputLength', String(externalOutputLength(inlineTag)));
    newTag = setTagAttr(newTag, 'outputDataType', /name="(STRG|SSTR|RSTR)"/.test(inlineTag) ? 'STRG' : 'CHAR');
  } else {
    newTag = newTag.replace(/\soutputDataType="[^"]*"/, '');
  }
  el = el.replace(openTag, newTag);
  e.xml = e.xml.replace(block[0], () => el);
}

function applyExternalFormats(e: DestEdit, o: OpenHubUpdateOptions): void {
  const formatChanges: Array<[string[] | undefined, boolean]> = [[o.externalFormatOn, true], [o.externalFormatOff, false]];
  for (const [list, on] of formatChanges) {
    for (const raw of list ?? []) setExternalFormat(e, raw, on);
    if (list?.length) e.applied.push(`external format ${on ? 'on' : 'off'} for ${list.join(', ')}`);
  }
}

/** The editor refuses a key whose external output lengths exceed 449 characters. */
function assertKeyOutputLength(xml: string): void {
  const keyNames = [...xml.matchAll(/<keyElement>#\/\/\/([^<]+)<\/keyElement>/g)].map((m) => m[1]);
  let sum = 0;
  for (const k of keyNames) {
    const tag = elementBlock(xml, k)?.[0].match(/<element\b[^>]*>/)?.[0] ?? '';
    if (attr(tag, 'externalFormat') === 'true') sum += Number(attr(tag, 'outputLength') || 0);
  }
  if (sum > 449) throw new Error(`The external output lengths of the key fields add up to ${sum}, more than the 449 characters the modeling tools allow.`);
}

/** Apply every requested change to the document, in the order the editor applies them. */
function applyUpdateOptions(e: DestEdit, o: OpenHubUpdateOptions): void {
  const destType = attr(rootTag(e.xml), 'destinationType');
  const isTable = destType === 'TAB';
  const isFile = destType === 'FILE';

  applyDescription(e, o);
  assertOptionsFitType(o, e.name, destType);

  if (isTable) {
    applyTableOptions(e, o);
  } else if (o.keyFields !== undefined) {
    throw new Error(`key_fields apply to a table destination only; ${e.name} is a ${destType} destination.`);
  }
  if (isFile) applyFileOptions(e, o);

  applyNotification(e, o);
  applyRenamesAndRemovals(e, o);
  applyNewFields(e, o, isTable);
  applyExternalFormats(e, o);
  if (isTable && o.externalFormatOn?.length) assertKeyOutputLength(e.xml);
}

/**
 * Change an Open Hub Destination as the modeling tools' editor does: the document is read,
 * changed in place and written back. The destination type itself is not switched here, since
 * the editor drops every property and the key on a switch; create a new destination instead.
 */
export async function bwUpdateOpenHub(client: BwClient, openHubName: string, o: OpenHubUpdateOptions): Promise<string> {
  const name = openHubName.toUpperCase();
  const destMedia = MEDIA_TYPES['dest'];
  const path = `/sap/bw/modeling/dest/${bwSeg(name)}/m`;
  const applied: string[] = [];

  const lockHandle = await client.lock('dest', name);
  try {
    const got = await client.get(`${path}?forceCacheUpdate=true`, destMedia);
    const timestamp = got.headers['timestamp'] ?? got.headers['TIMESTAMP'];
    const edit: DestEdit = { xml: got.body, name, applied };
    applyUpdateOptions(edit, o);
    let xml = edit.xml;

    if (applied.length === 0) {
      return JSON.stringify({ success: true, open_hub_name: name, message: 'Nothing to change.' });
    }
    xml = xml.replaceAll(/<consumptionViewProperties\b[^>]*\/>/g, '');
    xml = xml.replace(/<contentState>[^<]*<\/contentState>/, '<contentState>REV</contentState>');
    await client.put('dest', name, lockHandle, xml, timestamp, o.transport);
  } finally {
    await client.unlock('dest', name).catch(() => {/* the result of the write decides */});
  }

  const result = await client.get(path, destMedia);
  const status = result.headers['object_status'] ?? result.headers['OBJECT_STATUS'] ?? 'unknown';
  const info = parseOpenHubXml(result.body, status);
  return JSON.stringify(
    {
      success: true,
      open_hub_name: name,
      status: info.status,
      applied,
      field_count: info.fields.length,
      key_fields: info.fields.filter((f) => f.key).map((f) => f.name),
      database_properties: info.databaseProperties,
      file_properties: info.fileProperties,
      message:
        `Open Hub Destination ${name} updated (${applied.join('; ')}). Activate it with bw_activate (object_type "dest", lock_handle ""). ` +
        `The activation recreates the database table and is refused while the table holds data: delete the requests of ${name} first (bw_delete_request with target_type "DEST").`,
    },
    null,
    2,
  );
}

// ── Create ───────────────────────────────────────────────────────────────────

export type OpenHubDestinationType = 'TAB' | 'FILE';
export type OpenHubWriteMode = 'INSERT' | 'DEL_INSERT' | 'OVERWRITE';
export type OpenHubConnectionType = 'LOCAL' | 'SDA' | 'DBCON';
export type OpenHubFileType = 'CSV' | 'FIXED' | 'XML';

export type OpenHubTemplateType = 'ADSO' | 'HCPR' | 'QUERY';

// The wizard sends the TLOGO of the template; a query is an ELEM.
const TEMPLATE_TLOGO: Record<OpenHubTemplateType, string> = { ADSO: 'ADSO', HCPR: 'HCPR', QUERY: 'ELEM' };

export interface OpenHubCreateOptions {
  description: string;
  infoArea: string;
  pkg?: string;
  destinationType: OpenHubDestinationType;
  templateObjectName: string;
  templateObjectType: OpenHubTemplateType;
  writeMode?: OpenHubWriteMode;
  useTechnicalKey?: boolean;
  connectionType?: OpenHubConnectionType;
  dbConnectionName?: string;
  fileType?: OpenHubFileType;
  fileName?: string;
  separator?: string;
  fileOnAppServer?: boolean;
  serverName?: string;
  logicalFileName?: string;
  directory?: string;
}

const FILE_TYPE_LITERALS: Record<OpenHubFileType, { literal: string; extension: string }> = {
  CSV: { literal: 'FILE', extension: '.CSV' },
  FIXED: { literal: 'FILE_FIX', extension: '.TXT' },
  XML: { literal: 'FILE_XML', extension: '.XML' },
};

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('"', '&quot;');
}

function validateTableCreateOptions(o: OpenHubCreateOptions): void {
  if (o.useTechnicalKey && o.writeMode === 'OVERWRITE') {
    throw new Error('write_mode "OVERWRITE" needs a semantic key: with use_technical_key the modeling tools only allow "INSERT" or "DEL_INSERT".');
  }
  if (o.connectionType && o.connectionType !== 'LOCAL' && !o.dbConnectionName) {
    throw new Error(`connection_type "${o.connectionType}" requires db_connection_name.`);
  }
  if (o.fileType || o.fileName || o.separator || o.fileOnAppServer !== undefined || o.serverName || o.logicalFileName || o.directory) {
    throw new Error('File options are only valid for destination_type "FILE".');
  }
}

function validateFileCreateOptions(o: OpenHubCreateOptions): void {
  if (o.writeMode || o.useTechnicalKey !== undefined || o.connectionType || o.dbConnectionName) {
    throw new Error('Database options are only valid for destination_type "TAB".');
  }
  if (o.logicalFileName && !o.fileOnAppServer) {
    throw new Error('logical_file_name is only available for a file on the application server (file_on_app_server: true).');
  }
  if (o.directory && o.fileOnAppServer) {
    throw new Error('directory applies to a file on the local workstation only: on the application server the server always uses its work directory on create.');
  }
  if (!o.fileOnAppServer && !o.directory) {
    throw new Error('A file on the local workstation needs directory (the activation check refuses an empty path).');
  }
  if (o.separator !== undefined && o.fileType && o.fileType !== 'CSV') {
    throw new Error('separator applies to file_type "CSV" only.');
  }
  if (o.separator !== undefined && o.separator.length !== 1) {
    throw new Error('separator must be exactly one character.');
  }
}

function validateCreateOptions(o: OpenHubCreateOptions): void {
  if (o.destinationType === 'TAB') {
    validateTableCreateOptions(o);
  } else {
    validateFileCreateOptions(o);
  }
}

function buildDatabasePropertiesXml(o: OpenHubCreateOptions): string {
  const attrs: string[] = [];
  if (o.writeMode) attrs.push(`writeMode="${o.writeMode}"`);
  if (o.useTechnicalKey !== undefined) attrs.push(`useTechnicalKey="${o.useTechnicalKey}"`);
  if (o.connectionType) attrs.push(`connectionType="${o.connectionType}"`);
  if (o.dbConnectionName) attrs.push(`dbConnectionName="${escapeXmlAttr(o.dbConnectionName)}"`);
  return `  <databaseProperties${attrs.length ? ' ' + attrs.join(' ') : ''}/>\n`;
}

function fileLocationAttrs(o: OpenHubCreateOptions): string[] {
  const attrs: string[] = [];
  if (o.fileOnAppServer) {
    attrs.push(`isFileOnAppserver="true"`);
    if (o.serverName) attrs.push(`serverName="${escapeXmlAttr(o.serverName)}"`);
    if (o.logicalFileName) {
      attrs.push(`isLogicalFileNameSet="true" logicalFileName="${escapeXmlAttr(o.logicalFileName)}"`);
    }
  } else if (o.directory) {
    attrs.push(`path="${escapeXmlAttr(o.directory)}"`);
  }
  return attrs;
}

function buildPropertiesXml(name: string, o: OpenHubCreateOptions): string {
  if (o.destinationType === 'TAB') return buildDatabasePropertiesXml(o);
  const attrs: string[] = [];
  const fileType = o.fileType ?? 'CSV';
  const lit = FILE_TYPE_LITERALS[fileType];
  attrs.push(`fileType="${lit.literal}"`);
  // The modeling tools name the file after the destination and swap the extension with the type.
  const baseName = (o.fileName ?? name).replace(/\.[^.]*$/, '');
  attrs.push(`fileName="${escapeXmlAttr(o.fileName && /\.[^.]+$/.test(o.fileName) ? o.fileName : baseName + lit.extension)}"`);
  if (fileType === 'CSV') attrs.push(`separator="${escapeXmlAttr(o.separator ?? ';')}"`);
  if (fileType === 'XML') attrs.push(`isSapStandardXml="true" isStandardBinaryXml="false"`);
  attrs.push(...fileLocationAttrs(o));
  return `  <fileProperties ${attrs.join(' ')}/>\n`;
}

/**
 * The server only copies the fields of a query that is released as an InfoProvider, and
 * answers anything else with a message in the logon language. Checking the flag up front
 * gives the caller the way out.
 */
async function assertQueryIsInfoProvider(client: BwClient, queryName: string): Promise<void> {
  const query = queryName.toUpperCase();
  let body: string;
  try {
    body = (await client.get(`/sap/bw/modeling/query/${bwSeg(query)}/a`, queryAccept())).body;
  } catch (err) {
    throw new Error(`Template query ${query} could not be read in its active version: ${err instanceof Error ? err.message : String(err)}`);
  }
  const runtimeProps = /<Qry:runtimeProperties\b([^>]*)>/.exec(body)?.[1] ?? '';
  if (attr(runtimeProps, 'infoProviderSupport') !== 'true') {
    throw new Error(
      `Query ${query} is not released as an InfoProvider, so it cannot be the template of an Open Hub Destination. ` +
      `Release it with bw_update_query_settings (used_as_infoprovider: true) and create the destination again.`,
    );
  }
}

/**
 * Create an Open Hub Destination the way the BW modeling tools' wizard does: a lock with
 * activity CREA, then a POST of the destination shell with the template object as
 * copyFrom parameters. The server copies the template's fields and key, generates the
 * DB table name and fills the defaults of the chosen destination type; the properties
 * given here are written into the same POST and are kept by the server.
 */
export async function bwCreateOpenHub(client: BwClient, openHubName: string, o: OpenHubCreateOptions): Promise<string> {
  validateCreateOptions(o);
  const name = openHubName.toUpperCase();
  if (o.templateObjectType === 'QUERY') await assertQueryIsInfoProvider(client, o.templateObjectName);
  const pkg = o.pkg ?? '$TMP';
  const destMedia = MEDIA_TYPES['dest'];
  const language = process.env.BW_LANGUAGE ?? 'DE';

  const body =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<dest:destination\n` +
    `  xmlns:adtcore="http://www.sap.com/adt/core"\n` +
    `  xmlns:dest="http://www.sap.com/bw/modeling/dest.ecore"\n` +
    `  name="${name}" destinationType="${o.destinationType}">\n` +
    `  <endUserTexts label="${escapeXmlAttr(o.description)}"/>\n` +
    `  <tlogoProperties\n` +
    `    adtcore:language="${language}"\n` +
    `    adtcore:name="${name}"\n` +
    `    adtcore:type="DEST"\n` +
    `    adtcore:masterLanguage="${language}">\n` +
    `    <infoArea>${o.infoArea.toUpperCase()}</infoArea>\n` +
    `  </tlogoProperties>\n` +
    buildPropertiesXml(name, o) +
    `</dest:destination>`;

  const lockHandle = await client.lock('dest', name, { activity_context: 'CREA' });
  const url =
    `/sap/bw/modeling/dest/${bwSeg(name)}` +
    `?copyFromObjectName=${encodeURIComponent(o.templateObjectName.toUpperCase())}` +
    `&copyFromObjectType=${TEMPLATE_TLOGO[o.templateObjectType]}` +
    `&lockHandle=${lockHandle}`;
  try {
    await client.postWithCsrf(url, body, `application/xml, ${destMedia}`, {
      'Development-Class': pkg,
      Accept: destMedia,
    });
  } finally {
    await client.unlock('dest', name).catch(() => {/* the create result decides, not the unlock */});
  }

  let result = await client.get(`/sap/bw/modeling/dest/${bwSeg(name)}/m`, destMedia);
  const status = result.headers['object_status'] ?? result.headers['OBJECT_STATUS'] ?? 'unknown';
  let info = parseOpenHubXml(result.body, status);

  // The server names the key figures of a query after the id of their structure member, which
  // is longer than the field name of a table destination may be. They get a numbered name, as
  // the fields of a query have no InfoObject to be named after. A file destination keeps them.
  const renamedFields: Array<{ name: string; label: string; transformation_source_field: string }> = [];
  const tooLong = o.destinationType === 'TAB' ? info.fields.filter((f) => f.name.length > MAX_FIELD_NAME_LENGTH) : [];
  if (tooLong.length) {
    const taken = new Set(info.fields.map((f) => f.name));
    const renameFields: Record<string, string> = {};
    let n = 0;
    for (const f of tooLong) {
      let to: string;
      do {
        n += 1;
        to = `FIELDNM${String(n).padStart(3, '0')}`;
      } while (taken.has(to));
      taken.add(to);
      renameFields[f.name] = to;
      renamedFields.push({ name: to, label: f.label, transformation_source_field: `@${f.name}` });
    }
    await bwUpdateOpenHub(client, name, { renameFields });
    result = await client.get(`/sap/bw/modeling/dest/${bwSeg(name)}/m?forceCacheUpdate=true`, destMedia);
    info = parseOpenHubXml(result.body, result.headers['object_status'] ?? result.headers['OBJECT_STATUS'] ?? status);
  }

  // The activation check refuses a table destination without any key: the template's key is
  // copied, but a CompositeProvider has none. The technical key is the way out on create.
  const keyFields = info.fields.filter((f) => f.key).map((f) => f.name);
  const warning =
    info.destinationType === 'TAB' && keyFields.length === 0 && !info.databaseProperties?.useTechnicalKey
      ? 'No key field: the activation check will refuse this destination. Recreate it with use_technical_key: true, or use a template that carries a key.'
      : undefined;
  const fromQuery = o.templateObjectType === 'QUERY';

  return JSON.stringify(
    {
      success: true,
      ...(warning ? { warning } : {}),
      open_hub_name: info.name,
      destination_type: info.destinationType,
      status: info.status,
      db_table: info.dbTable,
      template: `${o.templateObjectType} ${o.templateObjectName.toUpperCase()}`,
      field_count: info.fields.length,
      key_fields: keyFields,
      ...(renamedFields.length ? { renamed_fields: renamedFields } : {}),
      database_properties: info.databaseProperties,
      file_properties: info.fileProperties,
      message:
        `Open Hub Destination ${info.name} created inactive in InfoArea ${info.infoArea} with ${info.fields.length} fields ` +
        `copied from ${o.templateObjectType} ${o.templateObjectName.toUpperCase()}. ` +
        `Activate it with bw_activate (object_type "dest", lock_handle ""); ` +
        (fromQuery
          ? `then create the transformation with bw_create_transformation (source_object_type "ELEM", source_object_name the query, ` +
            `target_object_type "DEST") and the DTP on it with bw_create_dtp (source_type "ELEM", target_type "DEST"). ` +
            (renamedFields.length
              ? `The key figures of the query and their unit and currency fields were renamed (renamed_fields), because a table ` +
                `destination allows 16 characters per field name; the transformation proposes no rule for them, so map each ` +
                `transformation_source_field to its field with bw_update_transformation. bw_update_open_hub (rename_fields) gives them other names.`
              : `The key figures of the query are fields named after the id of their structure member, each with its unit or currency field.`)
          : `a DTP into it is created with bw_create_dtp (target_type "DEST").`),
    },
    null,
    2,
  );
}
