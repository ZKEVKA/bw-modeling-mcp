/**
 * Property changes on an InfoObject document that are plain edits of the document: the settings
 * of the General and BI Clients pages of the modeling tools. Each function takes the document and
 * the requested values and returns the changed document with one line per change, or throws with
 * the reason a value does not apply. No I/O, so the rules can be tested without a backend.
 */

export interface KeyFigureProperties {
  aggregation?: string;
  /** An aggregation type, or "none" to remove the exception aggregation. */
  exception_aggregation?: string;
  exception_aggregation_reference?: string;
  decimal_places?: number | 'default';
  display_scaling?: number | 'default';
  data_type?: string;
  high_precision?: boolean;
}

export const KEY_FIGURE_PROPERTY_KEYS: ReadonlyArray<keyof KeyFigureProperties> = [
  'aggregation', 'exception_aggregation', 'exception_aggregation_reference', 'decimal_places',
  'display_scaling', 'data_type', 'high_precision',
];

/** The standard aggregations of a key figure, by key figure type and data type. */
const STANDARD_AGGREGATIONS = ['SUM', 'MIN', 'MAX', 'NO2'];
const DATE_TIME_AGGREGATIONS = ['MIN', 'MAX'];

/** Every aggregation BW knows; an exception aggregation is one of these other than the standard one. */
const AGGREGATION_TYPES = [
  'MAX', 'MIN', 'SUM', 'NOP', 'NO1', 'NO2', 'AV0', 'AV1', 'AV2', 'AVG', 'CN0', 'CNT', 'FIR', 'LAS', 'STD', 'VAR',
  'NHA', 'NGA', 'MED', 'SLS', 'SLI', 'SLC',
];

/** The data types a key figure type can have, the first being the one BW falls back to. */
const KEY_FIGURE_DATA_TYPES: Record<string, string[]> = {
  AMO: ['CURR', 'FLTP'],
  NUM: ['FLTP', 'DEC'],
  DAT: ['DEC', 'DATS'],
  QUA: ['FLTP', 'QUAN'],
  INT: ['INT4', 'INT8'],
  TIM: ['DEC', 'TIMS'],
};

const HIGH_PRECISION_DATA_TYPES = ['CURR', 'QUAN', 'DEC'];

function elementText(xml: string, name: string): string | undefined {
  return (new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml))?.[1];
}

/** Set the text of a simple element, inserting it in front of the first anchor that exists. */
function setElement(xml: string, name: string, value: string, anchors: string[]): string {
  const element = `<${name}>${value}</${name}>`;
  const existing = new RegExp(`<${name}>[^<]*</${name}>|<${name}/>`);
  if (existing.test(xml)) return xml.replace(existing, element);
  for (const anchor of anchors) {
    const at = xml.search(new RegExp(String.raw`<${anchor}[\s/>]`));
    if (at >= 0) return xml.slice(0, at) + element + xml.slice(at);
  }
  throw new Error(`Cannot place <${name}>: the document has none of ${anchors.join(', ')}.`);
}

function removeElement(xml: string, name: string): string {
  return xml.replace(new RegExp(String.raw`<${name}\b[^>]*/>|<${name}\b[^>]*>[\s\S]*?</${name}>`), '');
}

function rootAttribute(xml: string, name: string): string | undefined {
  return (/<iobj:infoObject\b[^>]*>/.exec(xml))?.[0].match(new RegExp(String.raw`\s${name}="([^"]*)"`))?.[1];
}

function setRootAttribute(xml: string, name: string, value: string): string {
  return xml.replace(/<iobj:infoObject\b[^>]*>/, (root) =>
    new RegExp(String.raw`\s${name}="[^"]*"`).test(root)
      ? root.replace(new RegExp(String.raw`\s${name}="[^"]*"`), ` ${name}="${value}"`)
      : root.replace(/^<iobj:infoObject\b/, `<iobj:infoObject ${name}="${value}"`),
  );
}

/** A value inside <displayProperties>, which every InfoObject document has. */
function setDisplayProperty(xml: string, name: string, value: string | undefined): string {
  const block = /<displayProperties>([\s\S]*?)<\/displayProperties>|<displayProperties\/>/.exec(xml);
  if (!block) throw new Error('The document has no <displayProperties> element.');
  let inner = (block[1] ?? '').replace(new RegExp(`<${name}>[^<]*</${name}>`), '');
  if (value !== undefined) inner += `<${name}>${value}</${name}>`;
  return xml.replace(block[0], `<displayProperties>${inner}</displayProperties>`);
}

function digitSetting(value: number | 'default', what: string): string | undefined {
  if (value === 'default') return undefined;
  if (!Number.isInteger(value) || value < 0 || value > 9) throw new Error(`${what} is a whole number from 0 to 9, or "default".`);
  return String(value);
}

/** A key figure document under change, with the values the later rules depend on. */
interface KeyFigureEdit {
  out: string;
  changes: string[];
  type: string;
  dataType: string;
}

function applyKeyFigureDataType(s: KeyFigureEdit, args: KeyFigureProperties): void {
  if (args.data_type === undefined) return;
  const wanted = args.data_type.trim().toUpperCase();
  const allowed = KEY_FIGURE_DATA_TYPES[s.type] ?? [];
  if (!allowed.includes(wanted)) {
    throw new Error(`A key figure of type ${s.type} has the data type ${allowed.join(' or ')}, not ${wanted}.`);
  }
  if (wanted === s.dataType) return;
  s.out = setRootAttribute(setElement(s.out, 'dataType', wanted, ['longDescription']), 'objectSpecificDataType', wanted);
  s.changes.push(`data type ${s.dataType} → ${wanted}`);
  s.dataType = wanted;
  if (!HIGH_PRECISION_DATA_TYPES.includes(wanted) && elementText(s.out, 'highPrecision') === 'true' && args.high_precision === undefined) {
    s.out = setElement(s.out, 'highPrecision', 'false', ['aggregationType']);
    s.changes.push('high precision off (not available for this data type)');
  }
}

/** Returns the aggregation the key figure has afterwards. */
function applyKeyFigureAggregation(s: KeyFigureEdit, args: KeyFigureProperties, dateOrTime: boolean): string {
  const aggregation = elementText(s.out, 'aggregationType') ?? 'SUM';
  if (args.aggregation === undefined) return aggregation;
  const wanted = args.aggregation.trim().toUpperCase();
  const allowed = dateOrTime ? DATE_TIME_AGGREGATIONS : STANDARD_AGGREGATIONS;
  if (!allowed.includes(wanted)) {
    throw new Error(
      `Aggregation ${wanted} is not available for this key figure: ${allowed.join(', ')}` +
      `${dateOrTime ? ' (a date or time key figure has only the minimum and the maximum)' : ''}.`,
    );
  }
  if (wanted === aggregation) return aggregation;
  s.out = setElement(s.out, 'aggregationType', wanted, ['exceptionAggregation', 'fixedCurrency', 'fixedUnit', 'unitCurrencyInfoObjectRef']);
  s.changes.push(`aggregation ${aggregation} → ${wanted}`);
  return wanted;
}

function applyExceptionAggregation(s: KeyFigureEdit, args: KeyFigureProperties, aggregation: string): void {
  const exception = /<exceptionAggregation\b[^>]*>([\s\S]*?)<\/exceptionAggregation>/.exec(s.out);
  const exceptionNow = exception?.[1].match(/<aggregationType>([^<]*)<\/aggregationType>/)?.[1];
  const referenceNow = exception?.[1].match(/<referencedCharacteristic\b[^>]*\bname="([^"]*)"/)?.[1];
  const wantsException = args.exception_aggregation !== undefined || args.exception_aggregation_reference !== undefined;
  if (aggregation === 'NO2' && wantsException && args.exception_aggregation?.trim().toLowerCase() !== 'none') {
    throw new Error('A key figure with the aggregation NO2 (no aggregation) has no exception aggregation.');
  }
  if (aggregation === 'NO2' && exceptionNow) {
    s.out = removeElement(s.out, 'exceptionAggregation');
    s.changes.push(`exception aggregation ${exceptionNow} removed (the key figure is not aggregated)`);
    return;
  }
  if (!wantsException) return;
  const wanted = (args.exception_aggregation ?? exceptionNow ?? '').trim().toUpperCase();
  if (wanted === 'NONE') {
    if (args.exception_aggregation_reference) throw new Error('exception_aggregation "none" takes no exception_aggregation_reference.');
    if (exceptionNow) {
      s.out = removeElement(s.out, 'exceptionAggregation');
      s.changes.push(`exception aggregation ${exceptionNow} removed`);
    }
    return;
  }
  const reference = checkedExceptionReference(args, wanted, aggregation, referenceNow);
  if (wanted !== exceptionNow || reference !== referenceNow) {
    const element =
      `<exceptionAggregation><aggregationType>${wanted}</aggregationType>` +
      `<referencedCharacteristic name="${reference}"/></exceptionAggregation>`;
    s.out = removeElement(s.out, 'exceptionAggregation');
    const at = s.out.indexOf('</aggregationType>') + '</aggregationType>'.length;
    s.out = s.out.slice(0, at) + element + s.out.slice(at);
    s.changes.push(`exception aggregation ${wanted} along ${reference}`);
  }
}

/** The reference characteristic of a wanted exception aggregation, once the aggregation itself is checked. */
function checkedExceptionReference(args: KeyFigureProperties, wanted: string, aggregation: string, referenceNow: string | undefined): string {
  if (!wanted) throw new Error('exception_aggregation_reference needs exception_aggregation, the aggregation along that characteristic.');
  if (!AGGREGATION_TYPES.includes(wanted)) {
    throw new Error(`Unknown exception aggregation ${wanted}. Valid values: ${AGGREGATION_TYPES.join(', ')}, or "none".`);
  }
  if (wanted === aggregation) {
    throw new Error(`The exception aggregation has to differ from the standard aggregation ${aggregation}.`);
  }
  const reference = (args.exception_aggregation_reference ?? referenceNow ?? '').trim().toUpperCase();
  if (!reference) {
    throw new Error('An exception aggregation needs exception_aggregation_reference, the characteristic it aggregates along.');
  }
  return reference;
}

function applyHighPrecision(s: KeyFigureEdit, args: KeyFigureProperties): void {
  if (args.high_precision === undefined) return;
  if (args.high_precision && !HIGH_PRECISION_DATA_TYPES.includes(s.dataType)) {
    throw new Error(`High precision is available for the data types ${HIGH_PRECISION_DATA_TYPES.join(', ')}, not for ${s.dataType}.`);
  }
  const value = String(args.high_precision);
  if ((elementText(s.out, 'highPrecision') ?? 'false') !== value) {
    s.out = setElement(s.out, 'highPrecision', value, ['aggregationType']);
    s.changes.push(`high precision ${args.high_precision ? 'on' : 'off'}`);
  }
}

function applyDigitSettings(s: KeyFigureEdit, args: KeyFigureProperties): void {
  for (const [arg, element, what] of [
    ['decimal_places', 'decimalPlaces', 'decimal places'],
    ['display_scaling', 'digitsToDisplay', 'display scaling'],
  ] as const) {
    const value = args[arg];
    if (value === undefined) continue;
    if (s.type === 'DAT' || s.type === 'TIM') throw new Error(`${arg} does not apply to a date or time key figure.`);
    const wanted = digitSetting(value, arg);
    const block = (/<displayProperties>([\s\S]*?)<\/displayProperties>/.exec(s.out))?.[1] ?? '';
    const now = (new RegExp(`<${element}>([^<]*)</${element}>`).exec(block))?.[1];
    if (now !== wanted) {
      s.out = setDisplayProperty(s.out, element, wanted);
      s.changes.push(`${what} ${wanted ?? 'default'}`);
    }
  }
}

/**
 * The settings of a key figure the modeling tools offer on its General page, with their rules: a
 * date or time key figure only takes the minimum or the maximum, an exception aggregation differs
 * from the standard aggregation and needs a reference characteristic, a key figure that is not
 * aggregated has none, decimal places and scaling do not apply to dates and times, and each key
 * figure type has its data types.
 */
export function applyKeyFigureProperties(xml: string, args: KeyFigureProperties): { xml: string; changes: string[] } {
  const type = rootAttribute(xml, 'keyfigureType') ?? '';
  const s: KeyFigureEdit = { out: xml, changes: [], type, dataType: elementText(xml, 'dataType') ?? '' };

  applyKeyFigureDataType(s, args);
  const dateOrTime = (type === 'DAT' && s.dataType === 'DATS') || (type === 'TIM' && s.dataType === 'TIMS');
  const aggregation = applyKeyFigureAggregation(s, args, dateOrTime);
  applyExceptionAggregation(s, args, aggregation);
  applyHighPrecision(s, args);
  applyDigitSettings(s, args);

  return { xml: s.out, changes: s.changes };
}

export interface CharacteristicProperties {
  data_type?: string;
  length?: number;
  output_length?: number;
  /** A conversion routine such as "ALPHA"; an empty text removes it. */
  conversion_routine?: string;
  high_cardinality?: boolean;
  authorization_relevant?: boolean;
  display?: string;
  filter_values_query_definition?: string;
  filter_values_query_execution?: string;
  filter_value_display?: string;
}

export const CHARACTERISTIC_PROPERTY_KEYS: ReadonlyArray<keyof CharacteristicProperties> = [
  'length', 'output_length', 'conversion_routine', 'high_cardinality', 'authorization_relevant', 'display',
  'filter_values_query_definition', 'filter_values_query_execution', 'filter_value_display',
];

const CHARACTERISTIC_DATA_TYPES = ['CHAR', 'NUMC', 'DATS', 'TIMS', 'CUKY', 'LANG', 'UNIT', 'RAW', 'INT1', 'INT2', 'INT4', 'INT8'];

/** How a characteristic is shown in a query, as the BI Clients page names it. */
const DISPLAY_CODES: Record<string, string> = {
  key_and_text: '0', text: '1', key: '2', text_and_key: '3', long_text: '4', medium_text: '5', no_display: '6', short_text: '7',
};
const FILTER_DEFINITION_CODES: Record<string, string> = { master_data: 'M', infoprovider: 'D' };
const FILTER_EXECUTION_CODES: Record<string, string> = { navigation: 'Q', infoprovider: 'D', master_data: 'M' };
const FILTER_DISPLAY_CODES: Record<string, string> = {
  without_values: '_', with_values: '0', field_only: '1', with_input_help: '2', radio_button: '3', dropdown_box: '4',
  combo_box: '5', input_help_only: '6', checkboxes: '7',
};

function codeOf(table: Record<string, string>, value: string, argument: string): string {
  const code = table[value.trim().toLowerCase()];
  if (code === undefined) throw new Error(`Unknown ${argument} "${value}". Valid values: ${Object.keys(table).join(', ')}.`);
  return code;
}

function setBooleanElement(xml: string, name: string, value: boolean, anchors: string[]): { xml: string; changed: boolean } {
  const now = elementText(xml, name) ?? 'false';
  if (now === String(value)) return { xml, changed: false };
  return { xml: setElement(xml, name, String(value), anchors), changed: true };
}

/** A characteristic document under change. */
interface CharacteristicEdit {
  out: string;
  changes: string[];
}

function applyCharacteristicDataType(s: CharacteristicEdit, dataType: string | undefined): void {
  if (dataType === undefined) return;
  const wanted = dataType.trim().toUpperCase();
  if (!CHARACTERISTIC_DATA_TYPES.includes(wanted)) {
    throw new Error(`A characteristic has one of the data types ${CHARACTERISTIC_DATA_TYPES.join(', ')}, not ${wanted}.`);
  }
  const now = elementText(s.out, 'dataType') ?? '';
  if (wanted !== now) {
    s.out = setRootAttribute(setElement(s.out, 'dataType', wanted, ['longDescription']), 'objectSpecificDataType', wanted);
    s.changes.push(`data type ${now} → ${wanted}`);
  }
}

function applyLength(s: CharacteristicEdit, args: CharacteristicProperties): void {
  if (args.length === undefined) return;
  if (!Number.isInteger(args.length) || args.length < 1 || args.length > 250) throw new Error('length is a whole number from 1 to 250.');
  const now = Number(elementText(s.out, 'length') ?? 0);
  if (args.length === now) return;
  s.out = setElement(s.out, 'length', String(args.length), ['displayProperties']);
  s.changes.push(`length ${now} → ${args.length}`);
  const output = Number(rootAttribute(s.out, 'outputLength') ?? 0);
  if (args.output_length === undefined && args.length > output) {
    s.out = setRootAttribute(s.out, 'outputLength', String(args.length));
    s.changes.push(`output length ${output} → ${args.length}`);
  }
}

function applyOutputLength(s: CharacteristicEdit, outputLength: number | undefined): void {
  if (outputLength === undefined) return;
  if (!Number.isInteger(outputLength) || outputLength < 0 || outputLength > 250) {
    throw new Error('output_length is a whole number from 0 to 250.');
  }
  const now = rootAttribute(s.out, 'outputLength') ?? '0';
  if (String(outputLength) !== now) {
    s.out = setRootAttribute(s.out, 'outputLength', String(outputLength));
    s.changes.push(`output length ${now} → ${outputLength}`);
  }
}

function applyConversionRoutine(s: CharacteristicEdit, conversionRoutine: string | undefined): void {
  if (conversionRoutine === undefined) return;
  const wanted = conversionRoutine.trim().toUpperCase();
  if (!/^[A-Z0-9_/]{0,5}$/.test(wanted)) throw new Error('conversion_routine is the name of a conversion exit of up to five characters, such as "ALPHA".');
  const now = rootAttribute(s.out, 'conversionRoutine') ?? '';
  if (wanted === now) return;
  if (wanted) {
    s.out = setRootAttribute(s.out, 'conversionRoutine', wanted);
    s.changes.push(`conversion routine ${now || '(none)'} → ${wanted}`);
  } else {
    s.out = s.out.replace(/<iobj:infoObject\b[^>]*>/, (root) => root.replace(/\sconversionRoutine="[^"]*"/, ''));
    s.changes.push(`conversion routine ${now} removed`);
  }
}

function applyBooleanSetting(s: CharacteristicEdit, value: boolean | undefined, name: string, anchors: string[], what: string): void {
  if (value === undefined) return;
  const set = setBooleanElement(s.out, name, value, anchors);
  s.out = set.xml;
  if (set.changed) s.changes.push(`${what} ${value ? 'on' : 'off'}`);
}

function applyDisplay(s: CharacteristicEdit, display: string | undefined): void {
  if (display === undefined) return;
  const code = codeOf(DISPLAY_CODES, display, 'display');
  const block = (/<displayProperties>([\s\S]*?)<\/displayProperties>/.exec(s.out))?.[1] ?? '';
  if ((/<display>([^<]*)<\/display>/.exec(block))?.[1] === code) return;
  const inner = /<display>[^<]*<\/display>/.test(block)
    ? block.replace(/<display>[^<]*<\/display>/, `<display>${code}</display>`)
    : block.replace(/(<selection>|$)/, `<display>${code}</display>$1`);
  s.out = s.out.replace(/<displayProperties>[\s\S]*?<\/displayProperties>/, `<displayProperties>${inner}</displayProperties>`);
  s.changes.push(`display ${display.trim().toLowerCase()}`);
}

function applyQueryFilterValues(s: CharacteristicEdit, args: CharacteristicProperties): void {
  const filter = (/<queryFilterValue\b[^>]*\/>/.exec(s.out))?.[0];
  let newFilter = filter;
  for (const [arg, attribute, table] of [
    ['filter_values_query_definition', 'forQueryDefinition', FILTER_DEFINITION_CODES],
    ['filter_values_query_execution', 'forQueryExecution', FILTER_EXECUTION_CODES],
    ['filter_value_display', 'duringQueryExecution', FILTER_DISPLAY_CODES],
  ] as const) {
    const value = args[arg];
    if (value === undefined) continue;
    if (!newFilter) throw new Error('The document has no <queryFilterValue> element.');
    const code = codeOf(table, value, arg);
    if ((new RegExp(String.raw`\s${attribute}="([^"]*)"`).exec(newFilter))?.[1] === code) continue;
    newFilter = new RegExp(String.raw`\s${attribute}="[^"]*"`).test(newFilter)
      ? newFilter.replace(new RegExp(String.raw`\s${attribute}="[^"]*"`), ` ${attribute}="${code}"`)
      : newFilter.replace(/\/>$/, ` ${attribute}="${code}"/>`);
    s.changes.push(`${arg.replaceAll('_', ' ')} ${value.trim().toLowerCase()}`);
  }
  if (filter && newFilter && newFilter !== filter) s.out = s.out.replace(filter, newFilter);
}

/**
 * The settings of a characteristic on the General and BI Clients pages: data type, length, output
 * length and conversion routine, high cardinality, authorization relevance, the display in a
 * query and where the filter values of a query come from. The output length follows a longer
 * length, as in the editor; whether a data type or length change is possible with the data that
 * exists is decided by the activation.
 */
export function applyCharacteristicProperties(xml: string, args: CharacteristicProperties): { xml: string; changes: string[] } {
  const s: CharacteristicEdit = { out: xml, changes: [] };

  applyCharacteristicDataType(s, args.data_type);
  applyLength(s, args);
  applyOutputLength(s, args.output_length);
  applyConversionRoutine(s, args.conversion_routine);
  applyBooleanSetting(s, args.authorization_relevant, 'authorizationRelevant', ['documentProperty', 'displayProperties'], 'authorization relevant');
  applyBooleanSetting(s, args.high_cardinality, 'highCardinality', ['bexMap', 'compoundParent', 'attributeN', 'runtimeProperties'], 'high cardinality');
  applyDisplay(s, args.display);
  applyQueryFilterValues(s, args);

  return { xml: s.out, changes: s.changes };
}

/**
 * The XXL attributes of a characteristic: the complete list of XXL InfoObjects that hold long
 * texts or binary content per value. They sit behind the master data elements of the document.
 */
export function applyXxlAttributes(xml: string, names: string[] | undefined): { xml: string; changes: string[] } {
  if (names === undefined) return { xml, changes: [] };
  const wanted = names.map((n) => n.trim().toUpperCase()).filter(Boolean);
  const duplicate = wanted.find((n, i) => wanted.indexOf(n) !== i);
  if (duplicate) throw new Error(`XXL attribute ${duplicate} is listed twice.`);
  const element = /<xxlAttribute\b(?:[^>\/]|\/(?!>))*(?:\/>|>[\s\S]*?<\/xxlAttribute>)/g;
  const now = [...xml.matchAll(element)].map((m) => (/\bname="([^"]+)"/.exec(m[0]))?.[1] ?? '');
  if (now.length === wanted.length && now.every((n, i) => n === wanted[i])) return { xml, changes: [] };
  if (wanted.length > 0 && !/<masterDataProperties\b[^>]*\bwithMasterData="true"/.test(xml)) {
    throw new Error('XXL attributes need master data: pass with_master_data true in the same call.');
  }
  const kept = new Map([...xml.matchAll(element)].map((m) => [(/\bname="([^"]+)"/.exec(m[0]))?.[1] ?? '', m[0]]));
  const list = wanted.map((n) => kept.get(n) ?? `<xxlAttribute name="${n}"/>`).join('');
  let out = xml.replaceAll(element, '');
  const at = out.search(/<semantics[\s/>]/);
  out = at >= 0 ? out.slice(0, at) + list + out.slice(at) : out.replace('</iobj:infoObject>', `${list}</iobj:infoObject>`);
  return { xml: out, changes: [`XXL attributes ${wanted.join(', ') || '(none)'}`] };
}

/** Whether an InfoObject can only be an attribute, a switch every InfoObject type has. */
export function applyAttributeOnly(xml: string, attributeOnly: boolean | undefined): { xml: string; changes: string[] } {
  if (attributeOnly === undefined) return { xml, changes: [] };
  if ((rootAttribute(xml, 'attributeOnly') ?? 'false') === String(attributeOnly)) return { xml, changes: [] };
  return { xml: setRootAttribute(xml, 'attributeOnly', String(attributeOnly)), changes: [`attribute only ${attributeOnly ? 'on' : 'off'}`] };
}

/** Whether a characteristic with master data is offered as a provider, for a query or as an input of a CompositeProvider. */
export function applyInfoProvider(xml: string, infoProvider: boolean | undefined): { xml: string; changes: string[] } {
  if (infoProvider === undefined) return { xml, changes: [] };
  if ((rootAttribute(xml, 'infoProvider') ?? 'false') === String(infoProvider)) return { xml, changes: [] };
  return { xml: setRootAttribute(xml, 'infoProvider', String(infoProvider)), changes: [`usable as InfoProvider ${infoProvider ? 'on' : 'off'}`] };
}
