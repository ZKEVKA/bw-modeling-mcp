import { BwClient, MEDIA_TYPES, createClientFromEnv, freshRead, bwSeg, bwEscapeName } from '../bw-client.js';
import { resolveLogonUser } from './logon_user.js';
import { cachedPlatform } from '../platform.js';
import {
  applyKeyFigureProperties, applyCharacteristicProperties as applyCharacteristicGeneralProperties, applyAttributeOnly, applyInfoProvider, applyXxlAttributes,
  KEY_FIGURE_PROPERTY_KEYS, CHARACTERISTIC_PROPERTY_KEYS, type KeyFigureProperties, type CharacteristicProperties,
} from './infoobject_properties.js';

/**
 * The full characteristic document a classic backend expects in the create POST.
 *
 * BW/4HANA ignores the create body and takes its values from the PUT that follows; a
 * classic release reads the body and refuses a stub. The element order and the empty
 * elements are not decoration — they are the document the resource validates against,
 * taken from an Eclipse BWMT trace of the same operation on 7.5.
 */
function characteristicCreateXml(o: {
  name: string;
  infoArea: string;
  description: string;
  dataType: string;
  length: number;
  conversionRoutine: string;
  withMasterData: boolean;
  withTexts: boolean;
  language: string;
  responsible: string;
  referencedXml?: string;
}): string {
  const conv = o.conversionRoutine ? ` conversionRoutine="${o.conversionRoutine}"` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<InfoObject:infoObject xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:InfoObject="http://www.sap.com/bw/modeling/BwIobj.ecore" xmlns:adtcore="http://www.sap.com/adt/core" xsi:type="InfoObject:Characteristic" name="${o.name}" shortDescriptionSet="false"${conv} objectSpecificDataType="${o.dataType}">
  <infoObjectType>CHA</infoObjectType>
  <dataElement/>
  <dataType>${o.dataType}</dataType>
  <longDescription>${o.description}</longDescription>
  <shortDescription>${o.description}</shortDescription>
  <tlogoProperties adtcore:language="${o.language}" adtcore:name="${o.name}" adtcore:type="IOBJ" adtcore:masterLanguage="${o.language}" adtcore:responsible="${o.responsible}">
    <infoArea>${o.infoArea}</infoArea>
  </tlogoProperties>
  ${o.referencedXml ?? '<referencedInfoObject/>'}
  <length>${o.length}</length>
  <displayProperties><display>2</display><selection>0</selection></displayProperties>
  <queryFilterValue forQueryDefinition="D"/>
  <baseUnitOfMeasure/>
  <unitsOfMeasureForCharacteristic/>
  <currencyAttribute/>
  <dataStoreObjectForAuthorityCheck/>
  <masterDataProperties withMasterData="${o.withMasterData}"><timeDependentAttributeSIDTable/><attributeSIDTable/><xxlAttributeTable/><masterDataView/><masterDataTable/><timeDependentMasterDataTable/></masterDataProperties>
  <textProperties languageDependentTextAvailable="false" shortTextAvailable="${o.withTexts}" withTexts="${o.withTexts}"><textTable/></textProperties>
  <masterDataAccess readClass="" sapHanaPackage="" sapHanaView=""/>
  <hierarchyProperties/>
  <bexMap><geographicalAttribute/></bexMap>
  <externalSAPHANAView><masterDataView/><infoProviderView/></externalSAPHANAView>
  <runtimeProperties/>
  <sidTable/>
  <masterDataRoutine/>
</InfoObject:infoObject>`;
}

// ── KYF: objectSpecificDataType → keyfigureType / semantics ──────────────────

export const KYF_TYPE_MAP: Record<string, { keyfigureType: string; semantics: string }> = {
  DEC:  { keyfigureType: 'NUM', semantics: 'NUM' },
  CURR: { keyfigureType: 'AMO', semantics: 'AMO' },
  FLTP: { keyfigureType: 'NUM', semantics: 'NUM' },
  QUAN: { keyfigureType: 'QUA', semantics: 'QUA' },
  DATS: { keyfigureType: 'DAT', semantics: 'DAT' },
  INT4: { keyfigureType: 'INT', semantics: 'INT4' },
  INT8: { keyfigureType: 'INT', semantics: 'INT8' },
  TIMS: { keyfigureType: 'NUM', semantics: 'NUM' },
};

// ── CHA: lower case flag (RSDCHABAS-LOWERCASE) ───────────────────────────────

/**
 * Set withLowerCaseLetters on the Characteristic root element.
 *
 * The attribute is absent from the XML of a characteristic that does not allow lower
 * case, so it has to be added rather than replaced in that case.
 */
export function setLowerCase(xml: string, lowerCase: boolean): string {
  if (/\bwithLowerCaseLetters="/.test(xml)) {
    return xml.replace(/\bwithLowerCaseLetters="[^"]*"/, `withLowerCaseLetters="${lowerCase}"`);
  }
  if (!lowerCase) return xml;
  return xml.replace(/(<\w+:infoObject\b)/, `$1 withLowerCaseLetters="true"`);
}

// ── bwCreateInfoObject ────────────────────────────────────────────────────────

export interface CreateInfoObjectArgs {
  infoobject_type?: 'CHA' | 'KYF' | 'UNI' | 'XXL';
  /** UNI: a currency (data type CUKY) or a unit of measure (data type UNIT). */
  unit_type?: 'currency' | 'unit';
  /** XXL: STRG (string), SSTR (short string) or RSTR (raw string). */
  xxl_data_type?: string;
  /** XXL: the MIME type of the content, for a raw string. */
  mime_type?: string;
  name: string;
  info_area: string;
  description: string;
  // CHA
  data_type?: string;
  length?: number;
  conversion_routine?: string;
  with_master_data?: boolean;
  with_texts?: boolean;
  lower_case?: boolean;
  referenced_infoobject?: string;
  // KYF
  object_specific_data_type?: string;
  aggregation_type?: string;
  fixed_unit?: string;
  fixed_currency?: string;
  unit_currency_infoobject?: string;
  // compound parent InfoObjects — CHA only; order matters (matches BW compound order)
  compound_infoobjects?: string[];
  // common
  package?: string;
  transport?: string;
}

function validateUnitCurrencyArgs(
  args: { fixed_unit?: string; fixed_currency?: string; unit_currency_infoobject?: string },
  isKyf: boolean
): void {
  if (!args.unit_currency_infoobject) return;
  if (!isKyf) {
    throw new Error('unit_currency_infoobject applies to Key Figures (KYF) only.');
  }
  if (args.fixed_unit || args.fixed_currency) {
    throw new Error(
      'unit_currency_infoobject and fixed_unit/fixed_currency exclude each other: a key figure has either ' +
      'a fixed unit/currency or takes it from a unit characteristic.'
    );
  }
}

/**
 * Point a key figure at the unit characteristic that supplies its unit or currency, the way
 * BWMT writes it, and drop any fixed unit or currency — BW accepts only one of the two.
 */
export function setUnitCurrencyReference(xml: string, infoObject: string): string {
  const ref = `<unitCurrencyInfoObjectRef name="${infoObject.toUpperCase()}" infoObjectType="UNI"/>`;
  const out = xml
    .replace(/<fixedUnit>[^<]*<\/fixedUnit>/, '')
    .replace(/<fixedCurrency>[^<]*<\/fixedCurrency>/, '')
    .replace(/<fixedUnit\s*\/>/, '')
    .replace(/<fixedCurrency\s*\/>/, '');
  const pattern = /<unitCurrencyInfoObjectRef\b[^>]*?(?:\/>|>[\s\S]*?<\/unitCurrencyInfoObjectRef>)/;
  if (pattern.test(out)) return out.replace(pattern, ref);
  if (out.includes('<displayProperties')) return out.replace('<displayProperties', `${ref}<displayProperties`);
  throw new Error('Cannot place the unit/currency reference: the key figure XML has no <unitCurrencyInfoObjectRef> or <displayProperties> element.');
}

/**
 * bw_create_infoobject — create a new InfoObject (CHA or KYF, inactive).
 *
 * KYF flow (POST body accepted by API — no PUT needed):
 * 1. Lock (CREA, stateful_enqueue)  → lockHandle
 * 2. Create-POST with full KYF body → object created with correct values
 * 3. Unlock
 * 4. Return lockHandle="" (KYF activation requires no lock)
 *
 * CHA flow (POST body ignored — PUT required):
 * 1. Lock (CREA, stateful_enqueue)  → lockHandle
 * 2. Create-POST (minimal body)     → object created with server defaults
 * 3. GET /iobj/{name}/m             → server-enriched XML + timestamp header
 * 4. Lock (normal, no CREA)         → same lockHandle returned (CREA lock still active)
 * 5. PUT /iobj/{name}/m             → GET response with desired values substituted
 * 6. Return lockHandle for caller to use with bw_activate
 */
/** What a new characteristic takes from the characteristic it references. */
export interface CharacteristicReference {
  name: string;
  dataType: string;
  length: number;
  conversionRoutine: string;
  lowerCase: boolean;
  withMasterData: boolean;
  withTexts: boolean;
  /** The `<textProperties>` open tag of the referenced characteristic. */
  textTag?: string;
}

/**
 * Read what a reference characteristic takes over, and check that the reference can be made.
 * Type, length, conversion routine, lowercase handling, master data and texts belong to the
 * referenced characteristic; an argument that says otherwise is refused, not overwritten.
 */
export function characteristicReference(name: string, xml: string, args: CreateInfoObjectArgs): CharacteristicReference {
  const facts = parseInfoObjectFacts(name, xml);
  if (facts.objectType !== 'CHA') {
    throw new Error(`referenced_infoobject '${facts.name}' is of type ${facts.objectType}; a reference needs a characteristic (CHA).`);
  }
  if (facts.referencedInfoObject) {
    throw new Error(
      `referenced_infoobject '${facts.name}' is itself a reference to ${facts.referencedInfoObject}. ` +
      `Reference ${facts.referencedInfoObject} instead.`
    );
  }
  const props = parseInfoObjectProps(xml);
  const root = (/<\w+:infoObject\b[^>]*>/.exec(xml))?.[0] ?? '';
  const textTag = (/<textProperties(\s[^>]*)?>/.exec(xml))?.[0];
  const ref: CharacteristicReference = {
    name: facts.name,
    dataType: props.dataType.toUpperCase(),
    length: Number(props.length),
    conversionRoutine: props.conversionRoutine,
    lowerCase: /\blowerCase="true"/.test(root),
    withMasterData: /\bwithMasterData="true"/.test((/<masterDataProperties(\s[^>]*)?>/.exec(xml))?.[0] ?? ''),
    withTexts: /\bwithTexts="true"/.test(textTag ?? ''),
    textTag,
  };
  const clash: string[] = [];
  const differs = (label: string, given: string | number | boolean | undefined, taken: string | number | boolean) => {
    if (given === undefined) return;
    if (String(given).toUpperCase() !== String(taken).toUpperCase()) clash.push(`${label} ${given === '' ? '""' : given} (${ref.name}: ${taken === '' ? '""' : taken})`);
  };
  differs('data_type', args.data_type, ref.dataType);
  differs('length', args.length, ref.length);
  differs('conversion_routine', args.conversion_routine, ref.conversionRoutine);
  differs('lower_case', args.lower_case, ref.lowerCase);
  differs('with_master_data', args.with_master_data, ref.withMasterData);
  differs('with_texts', args.with_texts, ref.withTexts);
  if (clash.length) {
    throw new Error(
      `A reference characteristic takes its type, master data and texts from ${ref.name}. ` +
      `Leave these out or match them: ${clash.join(', ')}.`
    );
  }
  return ref;
}

const referencedInfoObjectXml = (ref: CharacteristicReference): string =>
  `<referencedInfoObject name="${ref.name}" infoObjectType="CHA"/>`;

/** What every step of a create needs. */
interface CreateContext {
  client: BwClient;
  args: CreateInfoObjectArgs;
  nameLower: string;
  nameUpper: string;
  pkg: string;
  desc: string;
  infoArea: string;
  responsible: string;
  lockHandle: string;
}

function validateCreateArgs(args: CreateInfoObjectArgs, isobjType: string): void {
  if (isobjType === 'KYF' && args.lower_case !== undefined) {
    throw new Error('lower_case applies to Characteristics (CHA) only — remove it for a Key Figure.');
  }
  validateUnitCurrencyArgs(args, isobjType === 'KYF');
  if (args.referenced_infoobject && isobjType !== 'CHA') {
    throw new Error('referenced_infoobject applies to Characteristics (CHA) only.');
  }
}

/** Read the referenced characteristic through its own session, before anything is locked. */
async function readCharacteristicReference(args: CreateInfoObjectArgs): Promise<CharacteristicReference | undefined> {
  if (!args.referenced_infoobject) return undefined;
  const refName = args.referenced_infoobject.toUpperCase();
  let refXml: string;
  try {
    refXml = (await createClientFromEnv().get(`/sap/bw/modeling/iobj/${bwSeg(refName.toLowerCase())}/a`, MEDIA_TYPES['iobj'])).body;
  } catch (err) {
    if (/HTTP 404/.test(String((err as Error).message))) {
      throw new Error(`referenced_infoobject '${refName}' does not exist in an active version.`);
    }
    throw err;
  }
  return characteristicReference(refName, refXml, args);
}

const createdMessage = (nameUpper: string, lockHandle: string): string =>
  `InfoObject '${nameUpper}' created (inactive). Call bw_activate with lock_handle="${lockHandle}" to activate.`;

// ── UNI and XXL: the POST body is the whole definition ──────────────────────

function unitOrXxlHeader(c: CreateContext, xsiType: string, attributes: string, typeElements: string): string {
  const language = process.env.BW_LANGUAGE ?? 'DE';
  const text = c.desc.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<InfoObject:infoObject xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ` +
    `xmlns:InfoObject="http://www.sap.com/bw/modeling/BwIobj.ecore" xmlns:adtcore="http://www.sap.com/adt/core" ` +
    `xsi:type="InfoObject:${xsiType}" name="${c.nameUpper}" shortDescriptionSet="false"${attributes}>` +
    `${typeElements}<longDescription>${text}</longDescription><shortDescription>${text}</shortDescription>` +
    `<tlogoProperties adtcore:language="${language}" adtcore:name="${c.nameUpper}" adtcore:type="IOBJ" ` +
    `adtcore:masterLanguage="${language}" adtcore:responsible="${c.responsible}"><infoArea>${c.infoArea}</infoArea></tlogoProperties>`;
}

function unitCreateXml(c: CreateContext, result: Record<string, unknown>): string {
  // A unit InfoObject refers to the currency or the unit of measure of the system, as the wizard sets it.
  const currency = (c.args.unit_type ?? 'currency') === 'currency';
  result['unitType'] = currency ? 'currency' : 'unit';
  return unitOrXxlHeader(c, 'Unit', ` unitType="${currency ? 'CUR' : 'UNI'}"`,
    `<infoObjectType>UNI</infoObjectType><dataElement/><dataType>${currency ? 'CUKY' : 'UNIT'}</dataType>`) +
    `<referencedInfoObject name="${currency ? '0CURRENCY' : '0UNIT'}"/><displayProperties/><sidTable/></InfoObject:infoObject>`;
}

function xxlCreateXml(c: CreateContext, result: Record<string, unknown>): string {
  const dataType = (c.args.xxl_data_type ?? 'STRG').toUpperCase();
  if (!['STRG', 'SSTR', 'RSTR'].includes(dataType)) {
    throw new Error(`An XXL InfoObject has the data type STRG, SSTR or RSTR, not ${dataType}.`);
  }
  const mime = c.args.mime_type ? ` mimeType="${c.args.mime_type.replaceAll('"', '&quot;')}"` : '';
  result['dataType'] = dataType;
  return unitOrXxlHeader(c, 'XXLInfoObject', ` objectSpecificDataType="${dataType}"${mime}`,
    `<infoObjectType>XXL</infoObjectType><dataElement/><dataType>${dataType}</dataType>`) +
    `<referencedInfoObject/></InfoObject:infoObject>`;
}

async function createUnitOrXxl(c: CreateContext, isobjType: 'UNI' | 'XXL'): Promise<string> {
  const result: Record<string, unknown> = {
    success: true, infoobjectType: isobjType, name: c.nameUpper, infoArea: c.args.info_area, description: c.desc, package: c.pkg, lockHandle: '',
  };
  const body = isobjType === 'UNI' ? unitCreateXml(c, result) : xxlCreateXml(c, result);
  await c.client.create('iobj', c.nameLower, c.lockHandle, body, { 'Development-Class': c.pkg });
  await c.client.unlock('iobj', c.nameLower);
  result['message'] = createdMessage(c.nameUpper, '');
  return JSON.stringify(result);
}

// ── KYF: POST body accepted — fixedUnit/fixedCurrency via GET+PUT ────────────

function keyFigureCreateXml(c: CreateContext, ost: string, keyfigureType: string, semantics: string, aggregationType: string): string {
  const language = process.env.BW_LANGUAGE ?? 'DE';
  return `<?xml version="1.0" encoding="UTF-8"?>
  <InfoObject:infoObject
    xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
    xmlns:InfoObject="http://www.sap.com/bw/modeling/BwIobj.ecore"
    xmlns:adtcore="http://www.sap.com/adt/core"
    xsi:type="InfoObject:Keyfigure"
    name="${c.nameUpper}"
    shortDescriptionSet="false"
    keyFigureSemantic="_"
    keyfigureType="${keyfigureType}"
    objectSpecificDataType="${ost}">
    <infoObjectType>KYF</infoObjectType>
    <dataElement/>
    <longDescription>${c.desc}</longDescription>
    <shortDescription>${c.desc}</shortDescription>
    <tlogoProperties adtcore:language="${language}" adtcore:name="${c.nameUpper}" adtcore:type="IOBJ"
      adtcore:masterLanguage="${language}" adtcore:responsible="${c.responsible}">
      <infoArea>${c.infoArea}</infoArea>
    </tlogoProperties>
    <referencedInfoObject/>
    <semantics>${semantics}</semantics>
    <aggregationType>${aggregationType}</aggregationType>
    <exceptionAggregation>
      <referencedCharacteristic/>
    </exceptionAggregation>
    <displayProperties/>
    <inventoryContext/>
    <elimination/>
    <stockCoverageProperties calculationType="B">
      <referencedStockKeyfigure/>
      <referencedDemandKeyfigure/>
      <timeGranularityOfStockCoverage/>
    </stockCoverageProperties>
  </InfoObject:infoObject>`;
}

/** fixedUnit / fixedCurrency / unit-currency reference: SAP only accepts these via PUT after creation */
async function putKeyFigureUnitCurrency(c: CreateContext): Promise<void> {
  const { args, client, nameLower } = c;
  const freshClient = createClientFromEnv();
  const getResult = await freshClient.get(`/sap/bw/modeling/iobj/${bwSeg(nameLower)}/m`, MEDIA_TYPES['iobj']);
  const timestamp = getResult.headers['timestamp'] ?? getResult.headers['TIMESTAMP'];
  let xml = getResult.body;

  const putLockHandle = await client.lock('iobj', nameLower, undefined, 'stateful_enqueue');

  if (args.fixed_unit) {
    const unit = args.fixed_unit.toUpperCase();
    xml = xml.replace('<unitCurrencyInfoObjectRef', `<fixedUnit>${unit}</fixedUnit><unitCurrencyInfoObjectRef`);
  }
  if (args.fixed_currency) {
    const cur = args.fixed_currency.toUpperCase();
    xml = xml.replace('<unitCurrencyInfoObjectRef', `<fixedCurrency>${cur}</fixedCurrency><unitCurrencyInfoObjectRef`);
  }
  if (args.unit_currency_infoobject) {
    xml = setUnitCurrencyReference(xml, args.unit_currency_infoobject);
  }

  await freshClient.put('iobj', nameLower, putLockHandle, xml, timestamp, args.transport);
  await client.unlock('iobj', nameLower);
}

async function createKeyFigure(c: CreateContext): Promise<string> {
  const { args } = c;
  const ost = (args.object_specific_data_type ?? 'DEC').toUpperCase();
  const mapped = KYF_TYPE_MAP[ost];
  const keyfigureType = mapped?.keyfigureType ?? ost;
  const semantics = mapped?.semantics ?? ost;
  const aggregationType = (args.aggregation_type ?? 'SUM').toUpperCase();

  // SAP ignores fixedUnit/fixedCurrency in the POST body — omit them here
  const kyfXml = keyFigureCreateXml(c, ost, keyfigureType, semantics, aggregationType);

  await c.client.create('iobj', c.nameLower, c.lockHandle, kyfXml, { 'Development-Class': c.pkg });
  await c.client.unlock('iobj', c.nameLower);

  if (args.fixed_unit || args.fixed_currency || args.unit_currency_infoobject) {
    await putKeyFigureUnitCurrency(c);
  }

  const kyfResult: Record<string, unknown> = {
    success: true,
    infoobjectType: 'KYF',
    name: c.nameUpper,
    infoArea: args.info_area,
    description: c.desc,
    package: c.pkg,
    lockHandle: '',
    objectSpecificDataType: ost,
    keyfigureType,
    semantics,
    aggregationType,
  };
  if (args.fixed_unit) kyfResult['fixedUnit'] = args.fixed_unit.toUpperCase();
  if (args.fixed_currency) kyfResult['fixedCurrency'] = args.fixed_currency.toUpperCase();
  if (args.unit_currency_infoobject) kyfResult['unitCurrencyInfoObject'] = args.unit_currency_infoobject.toUpperCase();
  kyfResult['message'] = createdMessage(c.nameUpper, '');

  return JSON.stringify(kyfResult);
}

// ── CHA: POST body ignored — GET + PUT required ────────────────────────────

/** The values of a new characteristic: those of the referenced characteristic, else the arguments with their defaults. */
interface CharacteristicSettings {
  dataType: string;
  length: number;
  conversionRoutine: string;
  withMasterData: boolean;
  withTexts: boolean;
  lowerCase: boolean;
}

function characteristicSettings(args: CreateInfoObjectArgs, reference: CharacteristicReference | undefined): CharacteristicSettings {
  const dataType = reference?.dataType ?? (args.data_type ?? 'CHAR').toUpperCase();
  const defaultConv = (dataType === 'CHAR' || dataType === 'NUMC') ? 'ALPHA' : '';
  if (reference) {
    return {
      dataType,
      length: reference.length,
      conversionRoutine: reference.conversionRoutine,
      withMasterData: reference.withMasterData,
      withTexts: reference.withTexts,
      lowerCase: reference.lowerCase,
    };
  }
  return {
    dataType,
    length: args.length ?? 10,
    conversionRoutine: args.conversion_routine ?? defaultConv,
    withMasterData: args.with_master_data ?? false,
    withTexts: args.with_texts ?? false,
    lowerCase: args.lower_case ?? false,
  };
}

/**
 * Step 2: Create-POST — API ignores body, creates object with defaults
 *
 * Except on a classic release, which reads it: there the minimal body is rejected
 * outright ("the object name must not be empty"), because nothing can be derived from
 * it. The wizard in Eclipse BWMT posts the whole object on 7.5, so this does too — the
 * GET and PUT below still run and apply everything this body does not carry.
 */
function characteristicCreateBody(c: CreateContext, s: CharacteristicSettings, reference: CharacteristicReference | undefined): string {
  const minimalXml = `<?xml version="1.0" encoding="UTF-8"?><iobj:infoObject xmlns:iobj="http://www.sap.com/bw/modeling/BwIobj.ecore" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="iobj:Characteristic" name="${c.nameUpper}"/>`;
  if (cachedPlatform()?.platform !== 'classic') return minimalXml;
  return characteristicCreateXml({
    name: c.nameUpper,
    infoArea: c.infoArea,
    description: c.desc,
    dataType: s.dataType,
    length: s.length,
    conversionRoutine: s.conversionRoutine,
    withMasterData: s.withMasterData,
    withTexts: s.withTexts,
    language: process.env.BW_LANGUAGE ?? 'DE',
    responsible: c.responsible,
    referencedXml: reference ? referencedInfoObjectXml(reference) : undefined,
  });
}

/** Root element attributes, lower case, type and length, master data. */
function patchCharacteristicDefinition(putXml: string, s: CharacteristicSettings): string {
  // Root element attributes
  putXml = putXml.replace(/\bobjectSpecificDataType="[^"]*"/, `objectSpecificDataType="${s.dataType}"`);
  putXml = putXml.replace(/\boutputLength="[^"]*"/, `outputLength="${s.length}"`);
  if (/\bconversionRoutine="/.test(putXml)) {
    putXml = putXml.replace(/\bconversionRoutine="[^"]*"/, `conversionRoutine="${s.conversionRoutine}"`);
  } else if (s.conversionRoutine) {
    // Add conversionRoutine attribute to root element if not present
    putXml = putXml.replace(/(<iobj:infoObject\b)/, `$1 conversionRoutine="${s.conversionRoutine}"`);
  }
  putXml = setLowerCase(putXml, s.lowerCase);
  // CHA child elements
  putXml = putXml.replace(/<dataType>[^<]*<\/dataType>/, `<dataType>${s.dataType}</dataType>`);
  putXml = putXml.replace(/<length>[^<]*<\/length>/, `<length>${s.length}</length>`);

  // masterDataProperties — GET response has NO withMasterData attribute; PUT must add it
  return putXml.replace(
    /<masterDataProperties(\s[^>]*)?>/,
    `<masterDataProperties withMasterData="${s.withMasterData}">`
  );
}

function placeReference(putXml: string, reference: CharacteristicReference): string {
  const element = referencedInfoObjectXml(reference);
  const pattern = /<referencedInfoObject\b[^>]*?(?:\/>|>[\s\S]*?<\/referencedInfoObject>)/;
  if (pattern.test(putXml)) return putXml.replace(pattern, element);
  if (putXml.includes('<length>')) return putXml.replace('<length>', `${element}<length>`);
  throw new Error('Cannot place the reference: the characteristic XML has no <referencedInfoObject> or <length> element.');
}

/** textProperties — set withTexts / shortTextAvailable / languageDependentTextAvailable */
function patchCreatedTextProperties(putXml: string, reference: CharacteristicReference | undefined, withTexts: boolean): string {
  if (reference?.textTag) {
    return putXml.replace(/<textProperties(\s[^>]*)?>/, reference.textTag);
  }
  if (withTexts) {
    return putXml.replace(
      /<textProperties(\s[^>]*)?>/,
      `<textProperties shortTextAvailable="true" withTexts="true">`
    );
  }
  return putXml.replace(
    /<textProperties(\s[^>]*)?>/,
    `<textProperties languageDependentTextAvailable="false" shortTextAvailable="false" withTexts="false">`
  );
}

/** Common substitutions — descriptions, InfoArea, texts element, hana mapping */
function patchCreatedTexts(putXml: string, desc: string, infoArea: string): string {
  // SAP XML texts use 1-letter language codes (D, E, F…); BW_LANGUAGE may be ISO (DE, EN…)
  const ISO_TO_SAP: Record<string, string> = {
    DE: 'D', EN: 'E', FR: 'F', IT: 'I', ES: 'S', NL: 'N', PT: 'P',
    RU: 'R', JA: 'J', KO: 'K', ZH: '1', PL: 'L', CS: 'C',
  };
  const bwLangRaw = process.env.BW_LANGUAGE;
  const bwLangSap = bwLangRaw
    ? (ISO_TO_SAP[bwLangRaw.toUpperCase()] ?? bwLangRaw)
    : undefined;
  putXml = putXml.replace(/<longDescription>[^<]*<\/longDescription>/, `<longDescription>${desc}</longDescription>`);
  putXml = putXml.replace(/<shortDescription>[^<]*<\/shortDescription>/, `<shortDescription>${desc}</shortDescription>`);
  putXml = putXml.replace(/(<texts\b[^/]*?)longText="[^"]*"/, `$1longText="${desc}"`);
  putXml = putXml.replace(/(<texts\b[^/]*?)shortText="[^"]*"/, `$1shortText="${desc}"`);
  if (bwLangSap) {
    putXml = putXml.replace(/(<texts\b[^/]*?)language="[^"]*"/, `$1language="${bwLangSap}"`);
  }
  putXml = putXml.replace(/\badtcore:description="[^"]*"/, `adtcore:description="${desc}"`);
  putXml = putXml.replace(/<infoArea>[^<]*<\/infoArea>/, `<infoArea>${infoArea}</infoArea>`);
  putXml = putXml.replace(/(<sourceField\b[^/]*?)\bdescription="[^"]*"/, `$1description="${desc}"`);
  putXml = putXml.replace(/(<sourceField\b[^/]*?)\bshortDescription="[^"]*"/, `$1shortDescription="${desc}"`);
  return putXml;
}

/** Step 5: Build PUT body — substitute desired values into the GET response */
function characteristicPutXml(
  served: string, s: CharacteristicSettings, reference: CharacteristicReference | undefined, desc: string, infoArea: string
): string {
  let putXml = served;

  // Remove fieldName attribute — it tells SAP the DDIC field already exists with the old
  // type/length, causing SAP to ignore dataType/length changes in the PUT body.
  putXml = putXml.replace(/\s+fieldName="[^"]*"/, '');
  // Normalise masterDataAccess — GET returns type="GEN" but PUT expects explicit empty attrs
  putXml = putXml.replace(/<masterDataAccess[^/]*\/>/, '<masterDataAccess readClass="" sapHanaPackage="" sapHanaView=""/>');

  putXml = patchCharacteristicDefinition(putXml, s);
  if (reference) putXml = placeReference(putXml, reference);
  putXml = patchCreatedTextProperties(putXml, reference, s.withTexts);
  return patchCreatedTexts(putXml, desc, infoArea);
}

async function compoundParentElement(freshClient: BwClient, parent: string): Promise<string> {
  const parentLower = parent.toLowerCase();
  const parentUpper = parent.toUpperCase();
  const parentGet = await freshClient.get(`/sap/bw/modeling/iobj/${bwSeg(parentLower)}/a`, MEDIA_TYPES['iobj']);
  const parentXml = parentGet.body;
  const parentProps = parseInfoObjectProps(parentXml);
  const parentLongDescMatch = /<longDescription>([^<]+)<\/longDescription>/.exec(parentXml);
  const parentDescription = parentLongDescMatch?.[1] ?? parentProps.label;
  return `<compoundParent` +
    ` description="${parentDescription}"` +
    ` infoObjectType="CHA"` +
    ` name="${parentUpper}"` +
    ` ref="../../${bwEscapeName(parentLower)}/a/model.iobj#//"` +
    ` dataType="${parentProps.dataType}"` +
    ` length="${parentProps.length}">` +
    `<referencedCharacteristic xsi:type="iobj:ReferencedInfoObject" description=""/>` +
    `</compoundParent>`;
}

/** Step 6: Insert compoundParent elements if compound_infoobjects is provided (CHA only) */
async function insertCompoundParents(putXml: string, parents: string[]): Promise<string> {
  const freshClient = createClientFromEnv();
  const compoundParentElements: string[] = [];
  for (const parent of parents) {
    compoundParentElements.push(await compoundParentElement(freshClient, parent));
  }
  const compoundParentXml = compoundParentElements.join('\n') + '\n';
  const insertionPoints = [
    '<externalSAPHANAView',
    '<runtimeProperties',
    '<sidTable',
    '</iobj:infoObject>',
  ];
  const point = insertionPoints.find((p) => putXml.includes(p));
  if (!point) {
    throw new Error('Could not find insertion point for compoundParent elements in PUT XML');
  }
  return putXml.replace(point, compoundParentXml + point);
}

/** BW accepts a reference it does not keep, so the result names only what a read confirms. */
async function assertReferenceKept(nameLower: string, nameUpper: string, reference: CharacteristicReference): Promise<void> {
  const back = await createClientFromEnv().get(`/sap/bw/modeling/iobj/${bwSeg(nameLower)}/m?forceCacheUpdate=true`, MEDIA_TYPES['iobj']);
  const kept = parseInfoObjectFacts(nameUpper, back.body).referencedInfoObject;
  if (kept !== reference.name) {
    throw new Error(
      `BW did not keep the reference: after the save '${nameUpper}' references ${kept ?? 'nothing'}, not ${reference.name}. ` +
      `'${nameUpper}' exists as an inactive stand-alone characteristic; delete it with bw_delete before trying again.`
    );
  }
}

async function createCharacteristic(c: CreateContext, reference: CharacteristicReference | undefined): Promise<string> {
  const { args, client, nameLower, nameUpper, lockHandle } = c;
  const s = characteristicSettings(args, reference);

  // Step 2: Create-POST (see characteristicCreateBody)
  await client.create('iobj', nameLower, lockHandle, characteristicCreateBody(c, s, reference), { 'Development-Class': c.pkg });

  // Step 3: GET server-created object (defaults) to obtain enriched XML + timestamp
  const getResult = await client.get(`/sap/bw/modeling/iobj/${bwSeg(nameLower)}/m`, MEDIA_TYPES['iobj']);
  const timestamp = getResult.headers['timestamp'] ?? getResult.headers['TIMESTAMP'];

  // Step 4: Lock again (stateful_enqueue) — same session, server returns same lockHandle
  await client.lock('iobj', nameLower, undefined, 'stateful_enqueue');

  let putXml = characteristicPutXml(getResult.body, s, reference, c.desc, c.infoArea);
  if (args.compound_infoobjects && args.compound_infoobjects.length > 0) {
    putXml = await insertCompoundParents(putXml, args.compound_infoobjects);
  }

  // Step 7: PUT — applies the correct values
  await client.put('iobj', nameLower, lockHandle, putXml, timestamp, args.transport);

  if (reference) await assertReferenceKept(nameLower, nameUpper, reference);

  const resultExtra: Record<string, unknown> = {
    dataType: s.dataType,
    length: s.length,
    conversionRoutine: s.conversionRoutine,
    withMasterData: s.withMasterData,
    withTexts: s.withTexts,
    lowerCase: s.lowerCase,
  };
  if (reference) resultExtra['referencedInfoObject'] = reference.name;
  if (args.compound_infoobjects?.length) resultExtra['compoundParents'] = args.compound_infoobjects.map(p => p.toUpperCase());

  return JSON.stringify({
    success: true,
    infoobjectType: 'CHA',
    name: nameUpper,
    infoArea: args.info_area,
    description: c.desc,
    package: c.pkg,
    lockHandle,
    ...resultExtra,
    message: createdMessage(nameUpper, lockHandle),
  });
}

export async function bwCreateInfoObject(
  client: BwClient,
  args: CreateInfoObjectArgs
): Promise<string> {
  const isobjType = (args.infoobject_type ?? 'CHA').toUpperCase() as 'CHA' | 'KYF' | 'UNI' | 'XXL';
  const nameLower = args.name.toLowerCase();
  const infoArea = args.info_area.toUpperCase();

  validateCreateArgs(args, isobjType);
  const reference = await readCharacteristicReference(args);
  const responsible = await resolveLogonUser(client);

  // Step 1: Lock with CREA headers (stateful_enqueue session)
  const lockHandle = await client.lock('iobj', nameLower, {
    activity_context: 'CREA',
    parent_name: infoArea,
    parent_type: 'AREA',
  }, 'stateful_enqueue');

  const c: CreateContext = {
    client, args, nameLower, nameUpper: args.name.toUpperCase(), pkg: args.package ?? '$TMP', desc: args.description,
    infoArea, responsible, lockHandle,
  };

  // A failed step must not leave the CREA lock behind; on success a characteristic keeps it
  // for bw_activate, as before.
  try {
    if (isobjType === 'UNI' || isobjType === 'XXL') return await createUnitOrXxl(c, isobjType);
    if (isobjType === 'KYF') return await createKeyFigure(c);
    return await createCharacteristic(c, reference);
  } catch (err) {
    await client.unlock('iobj', nameLower).catch(() => {/* best effort */});
    throw err;
  }
}

// ── InfoObject props (used by adso/transformation tools) ─────────────────────

export interface InfoObjectProps {
  conversionRoutine: string;
  label: string;
  dataType: string;
  length: string;
}

/**
 * Parse key properties from an InfoObject XML response.
 * Used by bw_update_adso and bw_update_transformation.
 */
export function parseInfoObjectProps(xml: string): InfoObjectProps {
  const convMatch = /conversionRoutine="([^"]+)"/.exec(xml);
  const shortDescMatch = /<shortDescription>([^<]+)<\/shortDescription>/.exec(xml);
  const dataTypeMatch = /<dataType>([^<]+)<\/dataType>/.exec(xml);
  const lengthMatch = /<length>([^<]+)<\/length>/.exec(xml);

  return {
    conversionRoutine: convMatch?.[1] ?? '',
    label: shortDescMatch?.[1] ?? '',
    dataType: dataTypeMatch?.[1] ?? 'CHAR',
    length: lengthMatch?.[1] ?? '20',
  };
}

/** What the editors need to know about an InfoObject before they use it as a field or an attribute. */
export interface InfoObjectFacts {
  name: string;
  /** CHA, KYF, TIM, UNI or XXL. */
  objectType: string;
  /** Compounding parents of the InfoObject itself, in compounding order. */
  compoundParents: string[];
  compounded: boolean;
  attributeOnly: boolean;
  highCardinality: boolean;
  /** Unit InfoObject of a key figure that takes its unit or currency per record. */
  unitInfoObject?: string;
  /** InfoObject this one references, if any; its attributes are then inherited and fixed. */
  referencedInfoObject?: string;
  xml: string;
}

export function parseInfoObjectFacts(name: string, xml: string): InfoObjectFacts {
  const root = (/<\w+:infoObject\b[^>]*>/.exec(xml))?.[0] ?? '';
  // An attribute carries the compounding parents of its own InfoObject; only the ones
  // outside the attribute elements belong to this InfoObject.
  const own = xml.replaceAll(/<attributeN\b[^>]*[^/]>[\s\S]*?<\/attributeN>/g, '');
  const compoundParents = [...own.matchAll(/<compoundParent\b[^>]*\bname="([^"]+)"/g)].map((m) => m[1].toUpperCase());
  return {
    name: name.toUpperCase(),
    objectType: (/<infoObjectType>([^<]+)<\/infoObjectType>/.exec(xml))?.[1] ?? 'CHA',
    compoundParents,
    compounded: compoundParents.length > 0,
    attributeOnly: /\battributeOnly="true"/.test(root),
    highCardinality: /<highCardinality>true<\/highCardinality>/.test(xml),
    unitInfoObject: (/<unitCurrencyInfoObjectRef\b[^>]*\bname="([^"]+)"/.exec(xml))?.[1]?.toUpperCase(),
    referencedInfoObject: (/<referencedInfoObject\b[^>]*\bname="([^"]+)"/.exec(xml))?.[1]?.toUpperCase(),
    xml,
  };
}

// ── bwUpdateInfoObject ────────────────────────────────────────────────────────

export interface AttributeDef {
  name: string;
  type: 'DIS' | 'NAV';
  timeDependent?: boolean;
  displayInQuery?: boolean;
  useTextOfOriginalCharacteristic?: boolean;
  /** Navigation attribute: its own description in place of the text of the characteristic. */
  navigationDescription?: string;
  /** Navigation attribute: its own short description (up to 20 characters). */
  navigationShortDescription?: string;
  /** Navigation attribute: relevant for the authorization check. */
  authorizationRelevant?: boolean;
  /** Position of the attribute in the value help; 0 leaves it out. */
  f4HelpOrder?: number;
}

export interface UpdateInfoObjectArgs extends KeyFigureProperties, CharacteristicProperties {
  name: string;
  attribute_only?: boolean;
  usable_as_infoprovider?: boolean;
  /** Replaces the compounding: the complete list of compounding parents in order; [] removes it. */
  compound_infoobjects?: string[];
  /** Replaces the whole list of XXL attributes; [] removes them, undefined keeps them. */
  xxl_attributes?: string[];
  /** Replaces the whole attribute list; [] removes all attributes, undefined keeps them. */
  attributes?: AttributeDef[];
  description?: string;
  lower_case?: boolean;
  fixed_unit?: string;
  fixed_currency?: string;
  unit_currency_infoobject?: string;
  with_master_data?: boolean;
  with_texts?: boolean;
  short_text?: boolean;
  medium_text?: boolean;
  long_text?: boolean;
  extra_long_text?: boolean;
  texts_language_dependent?: boolean;
  texts_time_dependent?: boolean;
  with_hierarchies?: boolean;
  hierarchy_version_dependent?: boolean;
  hierarchy_time_dependency?: 'none' | 'entire_hierarchy' | 'structure';
  hierarchy_intervals?: boolean;
  hierarchy_reverse_sign?: boolean;
  transport?: string;
}

/**
 * Set the description in the logon language only. The server serves one <texts> element per
 * maintained language (D, E, …); writing into the first one, as this tool used to, overwrote the
 * text of the original language whenever the logon language was another one (an English text
 * landed in the German entry and the English one stayed empty). The entry of the logon language
 * is changed, or added when the object has none yet; all other languages stay as they are.
 * The logon language comes from the served document (adtcore:language), else BW_LANGUAGE.
 */
export function patchDescriptionInLogonLanguage(xml: string, description: string): string {
  const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const desc = esc(description);
  const shortText = esc(description.slice(0, 20));
  const ISO_TO_SAP: Record<string, string> = {
    DE: 'D', EN: 'E', FR: 'F', IT: 'I', ES: 'S', NL: 'N', PT: 'P',
    RU: 'R', JA: 'J', KO: 'K', ZH: '1', PL: 'L', CS: 'C',
  };
  const iso = ((/\badtcore:language="([^"]+)"/.exec(xml))?.[1] ?? process.env.BW_LANGUAGE ?? 'DE').toUpperCase();
  const lang = ISO_TO_SAP[iso] ?? iso;

  // Top-level descriptions and adtcore:description reflect the logon language.
  xml = xml.replace(/<longDescription>[^<]*<\/longDescription>/, `<longDescription>${desc}</longDescription>`);
  xml = xml.replace(/<shortDescription>[^<]*<\/shortDescription>/, `<shortDescription>${shortText}</shortDescription>`);
  xml = xml.replace(/\badtcore:description="[^"]*"/, `adtcore:description="${desc}"`);

  const entry = new RegExp(String.raw`<texts\b(?=[^>]*\blanguage="${lang}")[^>]*/>`);
  const newEntry = `<texts language="${lang}" shortText="${shortText}" longText="${desc}"/>`;
  if (entry.test(xml)) {
    xml = xml.replace(entry, newEntry);
  } else {
    const all = [...xml.matchAll(/<texts\b[^>]*\/>/g)];
    if (all.length > 0) {
      const last = all[all.length - 1];
      const at = (last.index ?? 0) + last[0].length;
      xml = xml.slice(0, at) + newEntry + xml.slice(at);
    } else {
      xml = xml.replace(/(<\/shortDescription>)/, `$1${newEntry}`);
    }
  }
  return xml;
}

/** Value of an attribute on the opening tag of the first element of that name. */
function openTagAttr(xml: string, element: string, attr: string): string | undefined {
  const open = (new RegExp(String.raw`<${element}\b[^>]*>`).exec(xml))?.[0];
  return open?.match(new RegExp(String.raw`\b${attr}="([^"]*)"`))?.[1];
}

/** Set attributes on the opening tag of the first element of that name; the rest of it stays. */
export function patchOpenTag(xml: string, element: string, attrs: Record<string, string | undefined>): string {
  const re = new RegExp(String.raw`<${element}\b[^>]*>`);
  const open = xml.match(re)?.[0];
  if (!open) return xml;
  let patched = open;
  for (const [attr, value] of Object.entries(attrs)) {
    if (value === undefined) continue;
    const existing = new RegExp(String.raw`\b${attr}="[^"]*"`);
    patched = existing.test(patched)
      ? patched.replace(existing, `${attr}="${value}"`)
      : patched.replace(/\s*(\/?>)$/, ` ${attr}="${value}"$1`);
  }
  return xml.replace(open, patched);
}

const HIERARCHY_TIME_DEPENDENCY: Record<string, string> = {
  none: 'NONE',
  entire_hierarchy: 'TIME_DEPENDENT',
  structure: 'TIME_DEPENDENT_STRUCTURE',
};

const textArgsGiven = (args: UpdateInfoObjectArgs): boolean =>
  [args.with_texts, args.short_text, args.medium_text, args.long_text, args.extra_long_text,
    args.texts_language_dependent, args.texts_time_dependent].some((v) => v !== undefined);

const hierarchyArgsGiven = (args: UpdateInfoObjectArgs): boolean =>
  [args.with_hierarchies, args.hierarchy_version_dependent, args.hierarchy_time_dependency,
    args.hierarchy_intervals, args.hierarchy_reverse_sign].some((v) => v !== undefined);

const boolAttr = (v: boolean | undefined) => (v === undefined ? undefined : String(v));

/** The extra long text goes with the long text: it is switched off with it, and refused without it. */
function extraLongText(args: UpdateInfoObjectArgs, current: boolean, longText: boolean, notes: string[]): boolean {
  const extraLong = args.extra_long_text ?? current;
  if (!extraLong || longText) return extraLong;
  if (args.extra_long_text) {
    throw new Error('extra_long_text needs the long text: pass long_text true as well.');
  }
  notes.push('The extra long text was switched off with the long text.');
  return false;
}

function applyTextProperties(xml: string, args: UpdateInfoObjectArgs, notes: string[]): string {
  const flag = (attr: string) => openTagAttr(xml, 'textProperties', attr) === 'true';
  const withTexts = args.with_texts ?? flag('withTexts');
  const lengths = {
    shortTextAvailable: args.short_text ?? flag('shortTextAvailable'),
    mediumTextAvailable: args.medium_text ?? flag('mediumTextAvailable'),
    longTextAvailable: args.long_text ?? flag('longTextAvailable'),
  };
  const extraLong = extraLongText(args, flag('longTextXLAvailable'), lengths.longTextAvailable, notes);
  const anyLength = lengths.shortTextAvailable || lengths.mediumTextAvailable || lengths.longTextAvailable;
  if (!withTexts && [args.short_text, args.medium_text, args.long_text, args.extra_long_text,
    args.texts_language_dependent, args.texts_time_dependent].includes(true)) {
    throw new Error('The text settings need texts: pass with_texts true as well.');
  }
  if (withTexts && !anyLength) {
    if ([args.short_text, args.medium_text, args.long_text].includes(false) && args.with_texts !== true) {
      throw new Error('A characteristic with texts needs at least one text length (short_text, medium_text or long_text).');
    }
    lengths.shortTextAvailable = true;
    notes.push('The short text was selected, since a characteristic with texts needs a text length.');
  }
  return patchOpenTag(xml, 'textProperties', {
    withTexts: String(withTexts),
    shortTextAvailable: String(withTexts && lengths.shortTextAvailable),
    mediumTextAvailable: String(withTexts && lengths.mediumTextAvailable),
    longTextAvailable: String(withTexts && lengths.longTextAvailable),
    longTextXLAvailable: String(withTexts && extraLong),
    languageDependentTextAvailable: withTexts ? boolAttr(args.texts_language_dependent) : 'false',
    timeDependentTextAvailable: withTexts ? boolAttr(args.texts_time_dependent) : 'false',
  });
}

const hierarchySettingsAsked = (args: UpdateInfoObjectArgs): boolean =>
  Boolean(args.hierarchy_version_dependent || args.hierarchy_intervals || args.hierarchy_reverse_sign ||
    (args.hierarchy_time_dependency !== undefined && args.hierarchy_time_dependency !== 'none'));

/** The temporal join exists for a time-dependent structure only. */
function temporalHierarchyJoin(xml: string, timeDependentStructure: boolean): string | undefined {
  if (timeDependentStructure) return undefined;
  return openTagAttr(xml, 'hierarchyProperties', 'temporalHierarchyJoin') !== undefined ? 'false' : undefined;
}

function applyHierarchyProperties(xml: string, args: UpdateInfoObjectArgs): string {
  const withHierarchies = args.with_hierarchies ?? openTagAttr(xml, 'hierarchyProperties', 'withHierarchies') === 'true';
  if (!withHierarchies && hierarchySettingsAsked(args)) {
    throw new Error('The hierarchy settings need hierarchies: pass with_hierarchies true as well.');
  }
  const timeDependency = args.hierarchy_time_dependency !== undefined
    ? HIERARCHY_TIME_DEPENDENCY[args.hierarchy_time_dependency]
    : undefined;
  const structure = (timeDependency ?? openTagAttr(xml, 'hierarchyProperties', 'timeDependency')) === 'TIME_DEPENDENT_STRUCTURE';
  return patchOpenTag(xml, 'hierarchyProperties', {
    withHierarchies: String(withHierarchies),
    versionDependent: withHierarchies ? boolAttr(args.hierarchy_version_dependent) : 'false',
    timeDependency: withHierarchies ? timeDependency : 'NONE',
    invervalsPermitted: withHierarchies ? boolAttr(args.hierarchy_intervals) : 'false',
    reverseSignForNodes: withHierarchies ? boolAttr(args.hierarchy_reverse_sign) : 'false',
    temporalHierarchyJoin: temporalHierarchyJoin(xml, withHierarchies && structure),
  });
}

/**
 * Master data, text and hierarchy properties of a characteristic, with the rules of the
 * modeling tools: switching texts on selects the short text when no text length is chosen,
 * the extra long text goes with the long text, a hierarchy that is not time-dependent has
 * no temporal join.
 */
export function applyCharacteristicProperties(xml: string, args: UpdateInfoObjectArgs): { xml: string; notes: string[] } {
  const notes: string[] = [];
  if (args.with_master_data !== undefined) {
    xml = patchOpenTag(xml, 'masterDataProperties', { withMasterData: String(args.with_master_data) });
  }
  if (textArgsGiven(args)) xml = applyTextProperties(xml, args, notes);
  if (hierarchyArgsGiven(args)) xml = applyHierarchyProperties(xml, args);
  return { xml, notes };
}

/**
 * One attribute element, self-closing or with child elements. The attribute part must not run
 * over the slash of a self-closing tag, or that element swallows everything up to the closing
 * tag of the next attribute that has children.
 */
const ATTRIBUTE_ELEMENT = /<attributeN\b(?:[^>/]|\/(?!>))*(?:\/>|>[\s\S]*?<\/attributeN>)/g;

interface ActivationOutcome {
  ok: boolean;
  messages: string[];
}

/** Activate and say what the server said: an activation that fails returns a feed, not an HTTP error. */
async function activateInfoObject(nameLower: string, lockHandle: string): Promise<ActivationOutcome> {
  const feed = await createClientFromEnv().activate('iobj', nameLower, lockHandle);
  const decode = (s: string) =>
    s.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
  const entries = [...feed.matchAll(/<atom:entry>([\s\S]*?)<\/atom:entry>/g)].map((m) => ({
    error: /messageType=["']Error["']/.test(m[1]),
    text: decode((/<atom:title>([^<]*)<\/atom:title>/.exec(m[1]))?.[1] ?? ''),
  }));
  const failed = entries.some((e) => e.error) || /messageType=["']Error["']/.test(feed);
  return {
    ok: !failed,
    messages: [...new Set((failed ? entries.filter((e) => e.error) : entries).map((e) => e.text).filter(Boolean))],
  };
}

function notActivated(nameUpper: string, outcome: ActivationOutcome): string {
  return JSON.stringify({
    success: false,
    name: nameUpper,
    saved: true,
    activated: false,
    messages: outcome.messages,
    message:
      `InfoObject '${nameUpper}' was saved but not activated: ${outcome.messages.join(' ') || 'the activation reported an error.'} ` +
      'The active version is unchanged; the inactive version holds the change. Correct it with another call.',
  });
}

/** The arguments that only a characteristic takes. */
const CHARACTERISTIC_ONLY_ARGS: ReadonlyArray<keyof UpdateInfoObjectArgs> = [
  'lower_case', 'attributes', 'with_master_data', 'with_texts', 'short_text', 'medium_text', 'long_text',
  'extra_long_text', 'texts_language_dependent', 'texts_time_dependent', 'with_hierarchies',
  'hierarchy_version_dependent', 'hierarchy_time_dependency', 'hierarchy_intervals', 'hierarchy_reverse_sign',
  'usable_as_infoprovider',
];

/** "a, b apply" or "a applies". */
const appliesTo = (names: readonly string[]): string => `${names.join(', ')} appl${names.length === 1 ? 'ies' : 'y'}`;

const escapeAttribute = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** What every step of an update needs, and what it collects for the result. */
interface UpdateContext {
  args: UpdateInfoObjectArgs;
  nameLower: string;
  nameUpper: string;
  lockHandle: string;
  freshClient: BwClient;
  timestamp: string | undefined;
  replaceAttributes: boolean;
  requested: AttributeDef[];
  attributes: AttributeDef[];
  notes: string[];
  propertyChanges: string[];
  addedDependencies: Array<{ attribute: string; needed_by: string; as: string }>;
}

type FactsReader = (name: string) => Promise<InfoObjectFacts>;

function assertAttributeList(requested: AttributeDef[], nameUpper: string): void {
  const seen = new Set<string>();
  for (const attr of requested) {
    if (attr.name === nameUpper) throw new Error(`InfoObject '${nameUpper}' cannot be its own attribute.`);
    if (seen.has(attr.name)) throw new Error(`Attribute ${attr.name} is listed twice.`);
    seen.add(attr.name);
  }
}

/** Set a fixed unit or currency, in place of the one there is or in front of the unit reference. */
function setFixedElement(xml: string, element: 'fixedUnit' | 'fixedCurrency', value: string): string {
  if (xml.includes(`<${element}>`)) {
    return xml.replace(new RegExp(`<${element}>[^<]*</${element}>`), `<${element}>${value}</${element}>`);
  }
  return xml.replace('<unitCurrencyInfoObjectRef', `<${element}>${value}</${element}><unitCurrencyInfoObjectRef`);
}

// ── KYF fast path: only patch fixedUnit / fixedCurrency / description ─────

async function updateKeyFigure(c: UpdateContext, xml: string): Promise<string> {
  const { args, nameUpper } = c;
  const given = CHARACTERISTIC_ONLY_ARGS.filter((key) => args[key] !== undefined).map(String);
  if (given.length > 0) {
    throw new Error(`InfoObject '${nameUpper}' is a Key Figure — ${appliesTo(given)} to Characteristics (CHA) only.`);
  }
  if (args.description) {
    xml = patchDescriptionInLogonLanguage(xml, args.description);
  }
  if (args.fixed_unit) xml = setFixedElement(xml, 'fixedUnit', args.fixed_unit.toUpperCase());
  if (args.fixed_currency) xml = setFixedElement(xml, 'fixedCurrency', args.fixed_currency.toUpperCase());
  if (args.unit_currency_infoobject) {
    xml = setUnitCurrencyReference(xml, args.unit_currency_infoobject);
  }
  const characteristicProps: string[] = CHARACTERISTIC_PROPERTY_KEYS.filter((key) => args[key] !== undefined);
  if (args.xxl_attributes !== undefined) characteristicProps.push('xxl_attributes');
  if (characteristicProps.length > 0) {
    throw new Error(`InfoObject '${nameUpper}' is a Key Figure — ${appliesTo(characteristicProps)} to Characteristics (CHA) only.`);
  }
  const keyFigure = applyKeyFigureProperties(xml, args);
  const onlyAttribute = applyAttributeOnly(keyFigure.xml, args.attribute_only);
  xml = onlyAttribute.xml;
  keyFigure.changes.push(...onlyAttribute.changes);
  await c.freshClient.put('iobj', c.nameLower, c.lockHandle, xml, c.timestamp, args.transport);
  const outcome = await activateInfoObject(c.nameLower, c.lockHandle);
  if (!outcome.ok) return notActivated(nameUpper, outcome);
  return JSON.stringify({
    success: true,
    name: nameUpper,
    message:
      `InfoObject '${nameUpper}' (KYF) updated and activated` +
      `${keyFigure.changes.length > 0 ? `: ${keyFigure.changes.join(', ')}` : ''}.`,
    ...(keyFigure.changes.length > 0 ? { changed: keyFigure.changes } : {}),
  });
}

// ── CHA: attributes ───────────────────────────────────────────────────────────

interface ExistingAttributes {
  /** Opening tag of each attribute, self-closed. */
  elements: Map<string, string>;
  parents: Map<string, string[]>;
}

/**
 * The server serves a compounded attribute with its compounding parents as child elements.
 * Those are derived and are not accepted back, so an attribute is kept as its opening tag
 * only; the parents are remembered for the dependency rules.
 */
function existingAttributesOf(xml: string): ExistingAttributes {
  const elements = new Map<string, string>();
  const parents = new Map<string, string[]>();
  for (const m of xml.matchAll(ATTRIBUTE_ELEMENT)) {
    const open = (/^<attributeN\b[^>]*>/.exec(m[0]))?.[0] ?? m[0];
    const name = (/\bname="([^"]+)"/.exec(open))?.[1] ?? '';
    elements.set(name, open.endsWith('/>') ? open : open.replace(/>$/, '/>'));
    parents.set(name, [...m[0].matchAll(/<compoundParent\b[^>]*\bname="([^"]+)"/g)].map((p) => p[1].toUpperCase()));
  }
  return { elements, parents };
}

function assertMasterDataKept(c: UpdateContext, existingCount: number): void {
  if (c.args.with_master_data !== false) return;
  const remaining = c.replaceAttributes ? c.requested.length : existingCount;
  if (remaining > 0) {
    throw new Error(
      `InfoObject '${c.nameUpper}' has ${remaining} attribute(s), which need master data. ` +
      'Pass attributes: [] in the same call to remove them with the master data.',
    );
  }
}

/** Reads the active version of an InfoObject once per update. */
function factsReader(freshClient: BwClient): FactsReader {
  const facts = new Map<string, InfoObjectFacts>();
  return async (name: string): Promise<InfoObjectFacts> => {
    let f = facts.get(name);
    if (!f) {
      const got = await freshClient.get(`/sap/bw/modeling/iobj/${bwSeg(name.toLowerCase())}/a`, MEDIA_TYPES['iobj']);
      f = parseInfoObjectFacts(name, got.body);
      facts.set(name, f);
    }
    return f;
  };
}

async function dependenciesOf(
  attr: AttributeDef, existing: ExistingAttributes, readFacts: FactsReader, parentsOf: (name: string) => Promise<string[]>
): Promise<Array<[string, string]>> {
  const dependencies: Array<[string, string]> =
    (await parentsOf(attr.name)).map((p) => [p, 'compounding parent'] as [string, string]);
  if (!existing.elements.has(attr.name)) {
    const f = await readFacts(attr.name);
    if (f.objectType === 'KYF' && f.unitInfoObject) dependencies.push([f.unitInfoObject, 'unit or currency']);
  }
  return dependencies;
}

/** The modeling tools bring along what an attribute cannot stand without. */
async function withDependencies(
  c: UpdateContext, existing: ExistingAttributes, readFacts: FactsReader, parentsOf: (name: string) => Promise<string[]>
): Promise<AttributeDef[]> {
  const listed = new Set(c.requested.map((a) => a.name));
  const complete: AttributeDef[] = [];
  for (const attr of c.requested) {
    for (const [dependency, as] of await dependenciesOf(attr, existing, readFacts, parentsOf)) {
      if (listed.has(dependency) || dependency === c.nameUpper) continue;
      // The compounding parent of a navigation attribute has to navigate as well.
      complete.push({ name: dependency, type: as === 'compounding parent' && attr.type === 'NAV' ? 'NAV' : 'DIS' });
      listed.add(dependency);
      c.addedDependencies.push({ attribute: dependency, needed_by: attr.name, as });
    }
    complete.push(attr);
  }
  return complete;
}

async function assertNavigationParents(c: UpdateContext, parentsOf: (name: string) => Promise<string[]>): Promise<void> {
  for (const attr of c.attributes.filter((a) => a.type === 'NAV')) {
    const displayParents = (await parentsOf(attr.name)).filter((p) =>
      p !== c.nameUpper && c.attributes.find((a) => a.name === p)?.type !== 'NAV');
    if (displayParents.length > 0) {
      throw new Error(
        `${attr.name} is compounded to ${displayParents.join(', ')}: a navigation attribute needs its compounding ` +
        `parent as navigation attribute too. List ${displayParents.join(', ')} with type "NAV" as well.`,
      );
    }
  }
}

function assertNavigable(name: string, f: InfoObjectFacts): void {
  if (f.objectType !== 'CHA' && f.objectType !== 'TIM') {
    throw new Error(
      `${name} cannot be a navigation attribute: it is a ${f.objectType} InfoObject, and only ` +
      'characteristics and time characteristics navigate. Use type "DIS".',
    );
  }
  if (f.attributeOnly) {
    throw new Error(
      `${name} cannot be a navigation attribute: the InfoObject is defined as attribute only. Use type "DIS".`,
    );
  }
}

function assertAttributeSettings(attr: AttributeDef): void {
  const navigationOnly = [
    ['navigation_description', attr.navigationDescription],
    ['navigation_short_description', attr.navigationShortDescription],
    ['authorization_relevant', attr.authorizationRelevant],
  ].filter(([, value]) => value !== undefined).map(([key]) => key as string);
  if (attr.type !== 'NAV' && navigationOnly.length > 0) {
    throw new Error(`${attr.name} is a display attribute — ${appliesTo(navigationOnly)} to navigation attributes (type "NAV") only.`);
  }
  if ((attr.navigationShortDescription?.length ?? 0) > 20) {
    throw new Error(`The short description of navigation attribute ${attr.name} can have 20 characters, not ${attr.navigationShortDescription?.length}.`);
  }
  if (attr.f4HelpOrder !== undefined && (!Number.isInteger(attr.f4HelpOrder) || attr.f4HelpOrder < 0 || attr.f4HelpOrder > 99)) {
    throw new Error(`f4_help_order of ${attr.name} is a whole number from 0 to 99.`);
  }
}

/** An own description replaces the text of the characteristic, as the editor's switch does. */
function useOriginalTextOf(attr: AttributeDef): boolean | undefined {
  const ownText = attr.navigationDescription !== undefined || attr.navigationShortDescription !== undefined;
  const useOriginalText = attr.useTextOfOriginalCharacteristic ?? (ownText ? false : undefined);
  if (ownText && useOriginalText === true) {
    throw new Error(`${attr.name}: a navigation description of its own does not go with use_text_of_original_characteristic true.`);
  }
  return useOriginalText;
}

const definedOr = <T>(value: T | undefined, map: (v: T) => string): string | undefined =>
  value === undefined ? undefined : map(value);

function attributeDetail(attr: AttributeDef): Array<[string, string | undefined]> {
  return [
    ['navigationAttributeDescription', definedOr(attr.navigationDescription, escapeAttribute)],
    ['navigationAttributeShortDescription', definedOr(attr.navigationShortDescription, escapeAttribute)],
    ['shortDescriptionSet', definedOr(attr.navigationShortDescription, () => 'true')],
    ['authorizationRelevant', definedOr(attr.authorizationRelevant, String)],
    ['f4HelpOrder', definedOr(attr.f4HelpOrder, String)],
  ];
}

/** Set an attribute on an attribute element; undefined leaves it as it is. */
function setAttributeValue(element: string, key: string, value: string | boolean | undefined): string {
  if (value === undefined) return element;
  const existing = new RegExp(String.raw`\b${key}="[^"]*"`);
  return existing.test(element)
    ? element.replace(existing, `${key}="${value}"`)
    : element.replace(/^<attributeN\b/, `<attributeN ${key}="${value}"`);
}

/** An attribute that stays with the same type: kept as served, with only the properties named changed. */
function patchExistingAttribute(
  existing: string, attr: AttributeDef, useOriginalText: boolean | undefined, detail: Array<[string, string | undefined]>
): string {
  const overridden =
    attr.displayInQuery !== undefined ||
    useOriginalText !== undefined ||
    attr.timeDependent !== undefined ||
    detail.some(([, value]) => value !== undefined);
  let patched = existing.replace(/\bref="[^"]*"/, `ref="${bwEscapeName(attr.name)}.iobj#//"`);
  if (!overridden) return patched;
  // Same attribute, same type: only the properties named change.
  patched = setAttributeValue(patched, 'timeDependent', attr.timeDependent);
  patched = setAttributeValue(patched, 'displayInQuery', attr.displayInQuery);
  if (attr.type === 'NAV') patched = setAttributeValue(patched, 'useTextOfOriginalCharacteristic', useOriginalText);
  for (const [key, value] of detail) {
    patched = setAttributeValue(patched, key, value);
  }
  return patched;
}

function newAttributeElement(
  attr: AttributeDef, f: InfoObjectFacts, useOriginalText: boolean | undefined, detail: Array<[string, string | undefined]>
): string {
  const propsOfAttr = parseInfoObjectProps(f.xml);
  const esc = (s: string) => s.replaceAll('"', '&quot;');
  const description = (/<longDescription>([^<]+)<\/longDescription>/.exec(f.xml))?.[1] ?? propsOfAttr.label;
  const lengthAttr = /<length>[^<]+<\/length>/.test(f.xml) ? ` length="${propsOfAttr.length}"` : '';
  return `<attributeN` +
    ` description="${esc(description)}"` +
    ` infoObjectType="${f.objectType}"` +
    ` name="${attr.name}"` +
    ` ref="../../${bwEscapeName(attr.name.toLowerCase())}/a/model.iobj#//"` +
    ` shortDescription="${esc(propsOfAttr.label)}"` +
    ` dataType="${propsOfAttr.dataType}"` +
    ` displayInQuery="${attr.displayInQuery ?? true}"` +
    ` f4HelpOrder="${attr.f4HelpOrder ?? 0}"` +
    detail.filter(([key, value]) => key !== 'f4HelpOrder' && value !== undefined).map(([key, value]) => ` ${key}="${value}"`).join('') +
    ` hasAttributes="false"` +
    lengthAttr +
    ` partOfIndex="false"` +
    ` sidKeyFigure="false"` +
    (attr.timeDependent ? ` timeDependent="true"` : '') +
    ` type="${attr.type}"` +
    ` useTextOfOriginalCharacteristic="${useOriginalText ?? true}"/>`;
}

async function attributeElement(attr: AttributeDef, existing: string | undefined, readFacts: FactsReader): Promise<string> {
  const existingType = existing?.match(/\btype="([^"]+)"/)?.[1] ?? (existing ? 'DIS' : undefined);
  if (attr.type === 'NAV' && existingType !== 'NAV') {
    assertNavigable(attr.name, await readFacts(attr.name));
  }
  assertAttributeSettings(attr);
  const useOriginalText = useOriginalTextOf(attr);
  const detail = attributeDetail(attr);
  if (existing && existingType === attr.type) {
    return patchExistingAttribute(existing, attr, useOriginalText, detail);
  }
  return newAttributeElement(attr, await readFacts(attr.name), useOriginalText, detail);
}

/**
 * Step 6: The server keeps one hanaAttributeMapping type="02" block per attribute and
 * adds the blocks of new attributes itself on activation, as BWMT relies on. A single
 * block listing several attributes, as this tool used to write, fails the save; only
 * the blocks of dropped attributes are removed here.
 */
function dropMappingsOfRemovedAttributes(xml: string, attributes: AttributeDef[]): string {
  const kept = new Set(attributes.map((a) => a.name));
  return xml.replaceAll(/\s*<hanaAttributeMapping type="02">([\s\S]*?)<\/hanaAttributeMapping>/g, (block, body: string) => {
    const name = (/<sourceField\b[^>]*\bname="([^"]+)"/.exec(body))?.[1];
    return name && kept.has(name) ? block : '';
  });
}

/** Step 4: Build the attribute elements and put them in place of the served ones. */
async function replaceAttributeList(
  c: UpdateContext, xml: string, own: InfoObjectFacts, existing: ExistingAttributes, withMasterDataNow: boolean
): Promise<string> {
  const changesList =
    c.requested.length !== existing.elements.size || c.requested.some((a) => !existing.elements.has(a.name));
  if (own.referencedInfoObject && changesList) {
    throw new Error(
      `InfoObject '${c.nameUpper}' references ${own.referencedInfoObject} and takes its attributes from there; ` +
      'attributes cannot be added or removed here. Change them on the referenced InfoObject.',
    );
  }

  const readFacts = factsReader(c.freshClient);
  const parentsOf = async (name: string): Promise<string[]> =>
    existing.parents.get(name) ?? (await readFacts(name)).compoundParents;
  c.attributes = await withDependencies(c, existing, readFacts, parentsOf);
  await assertNavigationParents(c, parentsOf);

  const attrXmlParts: string[] = [];
  for (const attr of c.attributes) {
    attrXmlParts.push(await attributeElement(attr, existing.elements.get(attr.name), readFacts));
  }

  if (c.attributes.length > 0 && c.args.with_master_data === undefined && !withMasterDataNow) {
    xml = patchOpenTag(xml, 'masterDataProperties', { withMasterData: 'true' });
    c.notes.push('Master data was switched on, since attributes need it.');
  }

  // Step 5: Remove all existing attribute elements
  xml = xml.replace(new RegExp(String.raw`\s*${ATTRIBUTE_ELEMENT.source}`, 'g'), '');

  xml = dropMappingsOfRemovedAttributes(xml, c.attributes);

  // Step 7: Insert new attributeN elements before <runtimeProperties
  if (attrXmlParts.length > 0) {
    const attrBlock = attrXmlParts.join('\n') + '\n';
    xml = xml.replace(/(<runtimeProperties)/, attrBlock + '$1');
  }
  return xml;
}

// ── CHA: general settings and compounding ────────────────────────────────────

function applyGeneralCharacteristicChanges(c: UpdateContext, xml: string): string {
  const { args } = c;
  if (args.lower_case !== undefined) {
    xml = setLowerCase(xml, args.lower_case);
  }
  const general = applyCharacteristicGeneralProperties(xml, args);
  const onlyAttribute = applyAttributeOnly(general.xml, args.attribute_only);
  const asProvider = applyInfoProvider(onlyAttribute.xml, args.usable_as_infoprovider);
  const xxl = applyXxlAttributes(asProvider.xml, args.xxl_attributes);
  c.propertyChanges.push(...general.changes, ...onlyAttribute.changes, ...asProvider.changes, ...xxl.changes);
  return xxl.xml;
}

async function checkedCompoundParentElement(freshClient: BwClient, parent: string): Promise<string> {
  const got = await freshClient.get(`/sap/bw/modeling/iobj/${bwSeg(parent.toLowerCase())}/a`, MEDIA_TYPES['iobj']);
  const type = (/<infoObjectType>([^<]+)<\/infoObjectType>/.exec(got.body))?.[1] ?? '';
  if (type !== 'CHA' && type !== 'TIM' && type !== 'UNI') {
    throw new Error(`${parent} cannot be a compounding parent: it is a ${type || 'unknown'} InfoObject, not a characteristic.`);
  }
  if (/<iobj:infoObject\b[^>]*\sattributeOnly="true"/.test(got.body)) {
    throw new Error(`${parent} cannot be a compounding parent: the InfoObject is defined as attribute only.`);
  }
  const props = parseInfoObjectProps(got.body);
  const text = ((/<longDescription>([^<]+)<\/longDescription>/.exec(got.body))?.[1] ?? props.label).replaceAll('"', '&quot;');
  return `<compoundParent description="${text}" infoObjectType="${type}" name="${parent}" ` +
    `ref="../../${bwEscapeName(parent.toLowerCase())}/a/model.iobj#//" dataType="${props.dataType}" length="${props.length}">` +
    `<referencedCharacteristic xsi:type="iobj:ReferencedInfoObject" description=""/></compoundParent>`;
}

/** Replaces the compounding parents of the InfoObject when the list differs from the served one. */
async function applyCompounding(c: UpdateContext, xml: string, compound: string[]): Promise<string> {
  const parents = compound.map((p) => p.trim().toUpperCase()).filter(Boolean);
  if (parents.includes(c.nameUpper)) throw new Error(`InfoObject '${c.nameUpper}' cannot be compounded to itself.`);
  const twice = parents.find((p, i) => parents.indexOf(p) !== i);
  if (twice) throw new Error(`Compounding parent ${twice} is listed twice.`);
  // The compounding parents of the InfoObject itself are the ones outside its attributes;
  // a compounded attribute carries its own parents as child elements.
  const attributeRanges = [...xml.matchAll(new RegExp(ATTRIBUTE_ELEMENT.source, 'g'))].map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length]);
  const own = [...xml.matchAll(/<compoundParent\b(?:[^>\/]|\/(?!>))*(?:\/>|>[\s\S]*?<\/compoundParent>)/g)]
    .filter((m) => !attributeRanges.some(([from, to]) => (m.index ?? 0) >= from && (m.index ?? 0) < to));
  const now = own.map((m) => (/\bname="([^"]+)"/.exec(m[0]))?.[1]?.toUpperCase() ?? '');
  if (now.length === parents.length && now.every((p, i) => p === parents[i])) return xml;
  const elements: string[] = [];
  for (const parent of parents) {
    elements.push(await checkedCompoundParentElement(c.freshClient, parent));
  }
  for (const m of [...own].reverse()) xml = xml.slice(0, m.index ?? 0) + xml.slice((m.index ?? 0) + m[0].length);
  const point = ['<attributeN', '<externalSAPHANAView', '<runtimeProperties', '<sidTable', '</iobj:infoObject>'].find((p) => xml.includes(p));
  if (!point) throw new Error('Could not find the place of the compounding in the InfoObject document.');
  xml = xml.replace(point, elements.join('') + point);
  c.propertyChanges.push(parents.length > 0 ? `compounded to ${parents.join(', ')}` : 'compounding removed');
  return xml;
}

// ── CHA: activation and result ───────────────────────────────────────────────

/** Step 9: Activate — another fresh session (mirrors TRFN pattern) */
async function activateUpdated(c: UpdateContext): Promise<ActivationOutcome> {
  let outcome = await activateInfoObject(c.nameLower, c.lockHandle);
  // A changed compounding rebuilds the master data tables. Together with other table changes
  // the first activation can stop at a field the rebuild has not created yet, and the next
  // one goes through, so it is tried once more before the failure is reported.
  if (!outcome.ok && c.propertyChanges.some((change) => change.startsWith('compound'))) {
    outcome = await activateInfoObject(c.nameLower, c.lockHandle);
    if (outcome.ok) c.notes.push('The activation took two runs, as BW rebuilt the master data tables for the new compounding.');
  }
  return outcome;
}

/** BW derives the output length for some data types, so the stored one is reported. */
async function noteStoredOutputLength(c: UpdateContext): Promise<void> {
  if (c.args.output_length === undefined) return;
  const active = await createClientFromEnv().get(`/sap/bw/modeling/iobj/${bwSeg(c.nameLower)}/a`, MEDIA_TYPES['iobj']);
  const stored = (/<iobj:infoObject\b[^>]*\soutputLength="(\d+)"/.exec(active.body))?.[1];
  if (stored !== undefined && stored !== String(c.args.output_length)) {
    c.notes.push(`BW set the output length to ${stored}, not ${c.args.output_length}: it derives it from the data type and the length.`);
  }
}

function updateChanges(c: UpdateContext): string[] {
  const { args } = c;
  const changes: string[] = [];
  if (c.replaceAttributes) changes.push(`${c.attributes.length} attribute(s)`);
  if (args.lower_case !== undefined) changes.push(`lowerCase=${args.lower_case}`);
  if (args.description) changes.push('description');
  changes.push(...c.propertyChanges);
  if (args.with_master_data !== undefined) changes.push(`master data ${args.with_master_data ? 'on' : 'off'}`);
  if (textArgsGiven(args)) changes.push('text properties');
  if (hierarchyArgsGiven(args)) changes.push('hierarchy properties');
  return changes;
}

function characteristicUpdatedResult(c: UpdateContext): string {
  const { args, nameUpper, notes } = c;
  const changes = updateChanges(c);
  const result: Record<string, unknown> = { success: true, name: nameUpper };
  if (c.replaceAttributes) {
    result['attributeCount'] = c.attributes.length;
    result['attributes'] = c.attributes.map((a) => ({ name: a.name, type: a.type }));
  }
  if (c.addedDependencies.length > 0) {
    result['added_dependencies'] = c.addedDependencies;
    notes.push(
      'Also added as attributes: ' +
      c.addedDependencies.map((d) => `${d.attribute} (${d.as} of ${d.needed_by})`).join(', ') + '.',
    );
  }
  if (args.lower_case !== undefined) result['lowerCase'] = args.lower_case;
  result['message'] =
    `InfoObject '${nameUpper}' updated and activated` +
    (changes.length > 0 ? ` (${changes.join(', ')}).` : '.') +
    (notes.length > 0 ? ` ${notes.join(' ')}` : '');

  return JSON.stringify(result);
}

async function updateCharacteristic(c: UpdateContext, xml: string): Promise<string> {
  const { args, nameUpper } = c;
  const keyFigureOnly = KEY_FIGURE_PROPERTY_KEYS.filter((key) => key !== 'data_type' && args[key] !== undefined);
  if (keyFigureOnly.length > 0) {
    throw new Error(`InfoObject '${nameUpper}' is not a Key Figure — ${appliesTo(keyFigureOnly)} to Key Figures (KYF) only.`);
  }

  const own = parseInfoObjectFacts(nameUpper, xml);
  const existing = existingAttributesOf(xml);

  // Step 3: Master data, texts, hierarchies
  const withMasterDataNow = openTagAttr(xml, 'masterDataProperties', 'withMasterData') === 'true';
  assertMasterDataKept(c, existing.elements.size);
  const props = applyCharacteristicProperties(xml, args);
  xml = props.xml;
  c.notes.push(...props.notes);

  if (c.replaceAttributes) {
    xml = await replaceAttributeList(c, xml, own, existing, withMasterDataNow);
  }

  xml = applyGeneralCharacteristicChanges(c, xml);
  if (args.compound_infoobjects !== undefined) {
    xml = await applyCompounding(c, xml, args.compound_infoobjects);
  }

  // Patch description if provided
  if (args.description) {
    xml = patchDescriptionInLogonLanguage(xml, args.description);
  }

  // Step 8: PUT full XML — same fresh session as GET
  await c.freshClient.put('iobj', c.nameLower, c.lockHandle, xml, c.timestamp, args.transport);

  const outcome = await activateUpdated(c);
  if (!outcome.ok) return notActivated(nameUpper, outcome);

  await noteStoredOutputLength(c);
  return characteristicUpdatedResult(c);
}

/**
 * bw_update_infoobject — change a characteristic (attributes, master data, texts, hierarchies,
 * description, lower case) or a key figure (unit, currency, description), then activate.
 *
 * Flow: lock → GET /m → apply → PUT → activate → unlock (in finally). The activation result is
 * read: a refused activation leaves the change in the inactive version and is reported as such.
 *
 * Attributes follow the modeling tools:
 * - an attribute that stays with the same type is kept as the server serves it; a new one, or
 *   one whose type changes, is written as a new attribute and the server derives the rest;
 * - the InfoObject type of the attribute comes from the attribute InfoObject (a key figure, a
 *   unit or a time characteristic can be a display attribute);
 * - a navigation attribute must be a characteristic or time characteristic that is not
 *   attribute-only;
 * - the compounding parents of an attribute and the unit InfoObject of a key figure attribute
 *   come along as display attributes;
 * - attributes need master data, which is switched on with the first attribute.
 */
export async function bwUpdateInfoObject(
  client: BwClient,
  args: UpdateInfoObjectArgs
): Promise<string> {
  const nameLower = args.name.toLowerCase();
  const nameUpper = args.name.toUpperCase();
  // Omitting attributes leaves the existing list untouched — otherwise a change to any
  // other property (description, lower_case) would silently drop every attribute.
  const replaceAttributes = args.attributes !== undefined;
  const requested = (args.attributes ?? []).map((a) => ({ ...a, name: a.name.trim().toUpperCase() }));

  if (replaceAttributes) assertAttributeList(requested, nameUpper);

  // Step 1: Lock with the original client (holds the lock session)
  const lockHandle = await client.lock('iobj', nameLower, undefined, 'stateful_enqueue');

  try {
    // Step 2: GET current XML — fresh session to avoid SAP session state pollution
    const freshClient = createClientFromEnv();
    const getResult = await freshClient.get(`/sap/bw/modeling/iobj/${bwSeg(nameLower)}/m`, MEDIA_TYPES['iobj']);
    const c: UpdateContext = {
      args, nameLower, nameUpper, lockHandle, freshClient,
      timestamp: getResult.headers['timestamp'] ?? getResult.headers['TIMESTAMP'],
      replaceAttributes, requested, attributes: requested, notes: [], propertyChanges: [], addedDependencies: [],
    };

    const isKyf = /<infoObjectType>KYF<\/infoObjectType>/.test(getResult.body);
    validateUnitCurrencyArgs(args, isKyf);
    if (isKyf) return await updateKeyFigure(c, getResult.body);
    return await updateCharacteristic(c, getResult.body);
  } finally {
    // Unlock with the original lock-session client
    await client.unlock('iobj', nameLower).catch(() => undefined);
  }
}

// ─────────────────────────────────────────────────────────────────────────────

/**
 * bw_get_infoobject — read an InfoObject definition (inactive version).
 * Returns raw XML + object status from response headers.
 */
export async function bwGetInfoObject(
  client: BwClient,
  infoObjectName: string
): Promise<string> {
  const accept = MEDIA_TYPES['iobj'];
  const path = `/sap/bw/modeling/iobj/${bwSeg(infoObjectName)}/m`;
  const result = await freshRead(path, accept);
  const status = result.headers['object_status'] ?? result.headers['OBJECT_STATUS'] ?? 'unknown';
  return `InfoObject: ${infoObjectName.toUpperCase()}\nStatus: ${status}\n\n${result.body}`;
}
