import {
  BwClient,
  MEDIA_TYPES,
  createClientFromEnv,
  freshRead,
  bwSeg,
  bwEscapeName,
  bwUnescapeName,
} from '../bw-client.js';
import { enterScope, leaveScope } from './composite_provider_nodes.js';
import {
  NameUsage,
  NewElementDefaults,
  compositeInlineType,
  directlyUsedNames,
  ensureGroupDeclared,
  groupRef,
  joinKeyTargets,
  resolveGroup,
  resolveNameUsage,
  withGlobalElementName,
} from './composite_provider.js';

/** Resolved per call, not once at import — see the note on adsoAccept() in adso.ts. */
const hcprAccept = (): string => MEDIA_TYPES['hcpr'];
const IPROV_ACCEPT = 'application/vnd.sap.bw.modeling.iprov-v1_14_0+xml';

export type CompositeProviderFieldAction = 'add_field' | 'remove_field';

interface CompositeInput {
  /** Full `<input ...>...</input>` block as it appears in the model. */
  block: string;
  alias: string;
  providerName: string;
}

function attr(source: string, key: string): string {
  return (new RegExp(String.raw`\b${key.replace(':', '\\:')}="([^"]*)"`).exec(source))?.[1] ?? '';
}

/** Literal replace of the first occurrence — String.replace would expand `$` patterns. */
function replaceOnce(haystack: string, needle: string, replacement: string): string {
  const idx = haystack.indexOf(needle);
  if (idx === -1) return haystack;
  return haystack.slice(0, idx) + replacement + haystack.slice(idx + needle.length);
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim().toUpperCase())
    .filter(Boolean);
}

/**
 * Split the model into the part before the first `<input` (holding all `<element>` blocks)
 * and the rest. Elements placed after an input are not part of the CP field list.
 */
function splitAtFirstInput(xml: string): { head: string; tail: string } {
  const idx = xml.indexOf('<input');
  if (idx === -1) return { head: xml, tail: '' };
  return { head: xml.slice(0, idx), tail: xml.slice(idx) };
}

function parseInputs(xml: string): CompositeInput[] {
  const inputs: CompositeInput[] = [];
  const re = /<input\b[\s\S]*?<\/input>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const block = m[0];
    const openTag = (/<input\b[^>]*>/.exec(block))?.[0] ?? '';
    const entity = (/<entity>([^<]*)<\/entity>/.exec(block))?.[1] ?? '';
    const providerName = bwUnescapeName(
      attr(openTag, 'name') || (entity.split('/').pop()?.replace(/\.composite#\/\/$/, '') ?? ''));
    inputs.push({ block, alias: attr(openTag, 'alias'), providerName: providerName.toUpperCase() });
  }
  return inputs;
}

/** Extract the `<element>` block of one field from a part provider or CP model. */
function findElement(xml: string, fieldName: string): string | null {
  const re = new RegExp(String.raw`<element\b[^>]*\bname="${fieldName}"[^>]*>[\s\S]*?<\/element>`, 'g');
  const match = re.exec(xml);
  if (match) return match[0];
  const selfClosing = new RegExp(String.raw`<element\b[^>]*\bname="${fieldName}"[^>]*\/>`).exec(xml);
  return selfClosing ? selfClosing[0] : null;
}

/**
 * Build the CP `<element>` from the corresponding element of a part provider
 * (`/infoprov/{name}/a?view=dt`).
 *
 * The provider view carries more than the CP model accepts: `<dataElementName>` inside
 * `<inlineType>`, the display / selection entries of `<localProperties>`, `<atom:link>` and
 * `<consumptionViewProperties>` are all server-side annotations and are left out.
 * `<semantics>` is deliberately not generated — the server derives it.
 */
function isKeyFigureElement(providerElement: string): boolean {
  return (
    /consumptionViewProperties\b[^>]*objectType="KYF"/.test(providerElement) ||
    /<localProperties\b[^>]*LocalKeyfigureProperties/.test(providerElement)
  );
}

function buildCompositeElement(
  providerElement: string,
  fieldName: string,
  nameUsage: NameUsage | undefined,
  group: string
): string {
  const openTag = (/<element\b[^>]*?>/.exec(providerElement))?.[0] ?? '';
  const isKeyFigure = isKeyFigureElement(providerElement);

  const aggregationBehavior = attr(openTag, 'aggregationBehavior');
  const conversionRoutine = attr(openTag, 'conversionRoutine');
  const outputLengthRaw = attr(openTag, 'outputLength');
  const outputLength = outputLengthRaw.replace(/^0+(?=\d)/, '');
  const label = (/<endUserTexts\b[^>]*\blabel="([^"]*)"/.exec(providerElement))?.[1] ?? '';

  const inlineOpen = compositeInlineType(providerElement);
  const inlineAttrs = ['name', 'length', 'precision', 'scale', 'semanticType']
    .map((key) => {
      const value = attr(inlineOpen, key);
      return value ? ` ${key}="${value}"` : '';
    })
    .join('');
  const direct = nameUsage === 'direct';
  const inlineType = withGlobalElementName(`<inlineType${inlineAttrs}/>`, direct ? fieldName : undefined);

  const attrs = [
    ` xsi:type="BwCore:BwElement"`,
    ` name="${fieldName}"`,
    ` infoObjectName="${fieldName}"`,
    ` dimension="${groupRef(group)}"`,
    aggregationBehavior ? ` aggregationBehavior="${aggregationBehavior}"` : '',
    conversionRoutine ? ` conversionRoutine="${conversionRoutine}"` : '',
    outputLength ? ` outputLength="${outputLength}"` : '',
  ].join('');

  // A directly used InfoObject brings its authorization relevance along, so the local
  // override is left out the way BWMT drops it when switching to direct usage.
  const localProperties = isKeyFigure
    ? '<localProperties xsi:type="BwCore:LocalKeyfigureProperties"/>'
    : direct
      ? '<localProperties xsi:type="BwCore:LocalCharacteristicProperties"/>'
      : '<localProperties xsi:type="BwCore:LocalCharacteristicProperties">' +
        '<authorizationRelevant>N</authorizationRelevant>' +
        '</localProperties>';

  return (
    `<element${attrs}>` +
    `<endUserTexts label="${label}"/>` +
    inlineType +
    localProperties +
    '<associationType>1</associationType>' +
    '</element>'
  );
}

function buildMapping(fieldName: string): string {
  return `<mapping xsi:type="Type:ElementMapping" targetName="${fieldName}" sourceName="${fieldName}"/>`;
}

/** Append a mapping as the last child of one specific `<input>` block. */
function appendMapping(xml: string, input: CompositeInput, fieldName: string): string {
  const updatedBlock = input.block.replace(/<\/input>$/, `${buildMapping(fieldName)}</input>`);
  const result = replaceOnce(xml, input.block, updatedBlock);
  input.block = updatedBlock;
  return result;
}

function removeCompositeElement(xml: string, fieldName: string): string {
  const { head, tail } = splitAtFirstInput(xml);
  const element = findElement(head, fieldName);
  const strippedHead = element ? replaceOnce(head, element, '') : head;
  const mappingRe = new RegExp(String.raw`<mapping\b[^>]*\btargetName="${fieldName}"[^>]*\/>`, 'g');
  return strippedHead + tail.replace(mappingRe, '');
}

interface FieldChangeState {
  xml: string;
  processed: string[];
  skipped: Array<{ field: string; reason: string }>;
  mapped: Array<{ field: string; part_providers: string[] }>;
  compoundingParents: Array<{ field: string; parent: string }>;
}

type ProviderHit = { input: CompositeInput; element: string };

/** A compounded field needs its compounding parent as a field of the CompositeProvider. */
function assertNoCompoundedChildren(head: string, field: string, fieldNames: string[]): void {
  const children = [...head.matchAll(/<element\b[^>]*>[\s\S]*?<\/element>/g)]
    .filter((e) => new RegExp(String.raw`<compoundInfoObject>#\/\/\/[^<]*\/${field}<\/compoundInfoObject>`).test(e[0]))
    .map((e) => attr((/<element\b[^>]*>/.exec(e[0]))?.[0] ?? '', 'name'))
    .filter((name) => name && !fieldNames.includes(name));
  if (children.length > 0) {
    throw new Error(
      `${field} is the compounding parent of ${children.join(', ')}; a compounded field needs it. ` +
      'Remove the compounded fields in the same call, or first.',
    );
  }
}

/**
 * A join key pair needs a target field both sides are mapped onto; without it the
 * CompositeProvider does not activate.
 */
function assertNotJoinTarget(xml: string, field: string): void {
  const carried = joinKeyTargets(xml).filter((k) => k.commonTargets.length === 1 && k.commonTargets[0] === field);
  if (carried.length > 0) {
    throw new Error(
      `${field} is the common target field of the join condition ` +
      carried.map((k) => `${k.leftKey} (${k.leftAlias}) = ${k.rightKey} (${k.rightAlias})`).join(', ') +
      `; the join needs it. Remove or change the join condition first ("remove_join" or "update_join").`,
    );
  }
}

function removeFields(state: FieldChangeState, fieldNames: string[], cpUpper: string): void {
  for (const field of fieldNames) {
    const { head } = splitAtFirstInput(state.xml);
    if (!findElement(head, field)) {
      state.skipped.push({ field, reason: `not present in CompositeProvider ${cpUpper}` });
      continue;
    }
    assertNoCompoundedChildren(head, field, fieldNames);
    assertNotJoinTarget(state.xml, field);
    state.xml = removeCompositeElement(state.xml, field);
    state.processed.push(field);
  }
}

function selectCandidates(inputs: CompositeInput[], providerFilter: string[]): CompositeInput[] {
  if (!providerFilter.length) return inputs;
  return inputs.filter(
    (input) =>
      providerFilter.includes(input.providerName) ||
      providerFilter.includes(input.alias.toUpperCase())
  );
}

/**
 * One fresh reader session for all part provider reads: a provider changed earlier through
 * the shared client could otherwise be served from a stale session buffer.
 */
function createProviderReader(): (name: string) => Promise<string> {
  const providerReader = createClientFromEnv();
  const providerViews = new Map<string, string>();
  return async (name: string): Promise<string> => {
    const cached = providerViews.get(name);
    if (cached !== undefined) return cached;
    const result = await providerReader.get(
      `/sap/bw/modeling/infoprov/${encodeURIComponent(bwEscapeName(name))}/a?view=dt`,
      IPROV_ACCEPT
    );
    providerViews.set(name, result.body);
    return result.body;
  };
}

async function findProviderHits(
  candidates: CompositeInput[],
  field: string,
  readProvider: (name: string) => Promise<string>
): Promise<ProviderHit[]> {
  const hits: ProviderHit[] = [];
  for (const input of candidates) {
    const providerElement = findElement(await readProvider(input.providerName), field);
    if (providerElement) hits.push({ input, element: providerElement });
  }
  return hits;
}

function missingCompoundingParents(hits: ProviderHit[], head: string, queuedParents: Set<string>): string[] {
  if (hits.length === 0) return [];
  return [...hits[0].element.matchAll(/<compoundInfoObject>#\/\/\/([^<]+)<\/compoundInfoObject>/g)]
    .map((c) => c[1])
    .filter((parent) => !findElement(head, parent) && !queuedParents.has(parent));
}

/** Insert the CP element for `field` and map it in every part provider that has it. */
function insertField(
  state: FieldChangeState,
  field: string,
  hits: ProviderHit[],
  cpUpper: string,
  defaults: NewElementDefaults
): void {
  const nameUsage = resolveNameUsage(defaults.nameUsage, field, field);
  if (nameUsage === 'direct' && directlyUsedNames(state.xml).has(field)) {
    state.skipped.push({ field, reason: `InfoObject ${field} is already used directly by another element` });
    return;
  }
  let xml = state.xml;
  const group = resolveGroup(xml, defaults.dimension, isKeyFigureElement(hits[0].element), cpUpper);
  const elementXml = buildCompositeElement(hits[0].element, field, nameUsage, group);
  const idx = xml.indexOf('<input');
  xml = idx === -1 ? xml.replace('</viewNode>', () => `${elementXml}</viewNode>`)
                   : xml.slice(0, idx) + elementXml + xml.slice(idx);
  xml = ensureGroupDeclared(xml, group);

  for (const hit of hits) xml = appendMapping(xml, hit.input, field);
  state.xml = xml;

  state.processed.push(field);
  state.mapped.push({ field, part_providers: hits.map((h) => h.input.providerName) });
}

async function addFields(
  state: FieldChangeState,
  fieldNames: string[],
  candidates: CompositeInput[],
  cpUpper: string,
  defaults: NewElementDefaults
): Promise<void> {
  const readProvider = createProviderReader();

  // A compounded field needs its compounding parent as a field of the CompositeProvider;
  // the modeling tools add the parents along with it.
  const queue = [...fieldNames];
  const queuedParents = new Set<string>();
  while (queue.length > 0) {
    const field = queue.shift()!;
    const { head } = splitAtFirstInput(state.xml);
    if (findElement(head, field)) {
      if (!queuedParents.has(field)) state.skipped.push({ field, reason: `already present in CompositeProvider ${cpUpper}` });
      continue;
    }

    const hits = await findProviderHits(candidates, field, readProvider);

    const missingParents = missingCompoundingParents(hits, head, queuedParents);
    if (missingParents.length > 0) {
      for (const parent of missingParents) {
        queuedParents.add(parent);
        state.compoundingParents.push({ field, parent });
      }
      queue.unshift(...missingParents, field);
      continue;
    }

    if (hits.length === 0) {
      state.skipped.push({
        field,
        reason: `not found in part provider(s) ${candidates.map((i) => i.providerName).join(', ')}`,
      });
      continue;
    }

    insertField(state, field, hits, cpUpper, defaults);
  }
}

async function writeCompositeModel(
  client: BwClient,
  compositeProviderName: string,
  xml: string,
  timestamp: string | undefined,
  transport: string | undefined
): Promise<string> {
  const lockHandle = await client.lock('hcpr', compositeProviderName);
  try {
    await client.put('hcpr', compositeProviderName, lockHandle, leaveScope(xml), timestamp, transport);
  } catch (err) {
    await client.unlock('hcpr', compositeProviderName).catch(() => {/* ignore unlock error */});
    throw err;
  }
  return lockHandle;
}

function buildFieldChangeResult(
  state: FieldChangeState,
  action: CompositeProviderFieldAction,
  cpUpper: string,
  lockHandle: string
): string {
  const { processed, skipped, mapped, compoundingParents } = state;
  const verb = action === 'remove_field' ? 'removed from' : 'added to';
  const result: Record<string, unknown> = {
    success: true,
    message:
      `${processed.join(', ')} ${verb} CompositeProvider ${cpUpper}. Call bw_activate to activate.` +
      (compoundingParents.length
        ? ' Added along, since a compounded field needs its compounding parent: ' +
          compoundingParents.map((c) => `${c.parent} (parent of ${c.field})`).join(', ') + '.'
        : ''),
    lock_handle: lockHandle,
    composite_provider_name: cpUpper,
    object_type: 'hcpr',
    processed,
  };
  if (mapped.length > 0) result['mapped'] = mapped;
  if (compoundingParents.length > 0) result['compounding_parents_added'] = compoundingParents;
  if (skipped.length > 0) result['skipped'] = skipped;
  return JSON.stringify(result);
}

/**
 * bw_update_composite_provider — add or remove one or more fields of a CompositeProvider.
 *
 * Read-modify-write on the complete `/m` model: the PUT body is the model as read, with the
 * `<element>` list and the `<mapping>` entries of the affected `<input>` blocks edited.
 * A field needs both parts — an element without a mapping stays empty at runtime, and
 * activation does not warn about it.
 *
 * Metadata for a new element comes from the part provider view (`/infoprov/{name}/a?view=dt`),
 * not from the InfoObject: that is where aggregation behaviour and output length are defined as
 * the provider sees them, and reading it proves the field exists in that provider.
 *
 * Returns the lockHandle so the caller can invoke bw_activate next.
 */
export async function bwUpdateCompositeProvider(
  client: BwClient,
  compositeProviderName: string,
  infoObjectName: string,
  action: CompositeProviderFieldAction = 'add_field',
  sourceProviders?: string,
  transport?: string,
  defaults: NewElementDefaults = {}
): Promise<string> {
  const cpUpper = compositeProviderName.toUpperCase();
  const fieldNames = splitList(infoObjectName);
  const providerFilter = splitList(sourceProviders).map(bwUnescapeName);

  if (fieldNames.length === 0) {
    return JSON.stringify({
      success: false,
      message: 'No field name given. Pass one or more InfoObject names in info_object_name.',
    });
  }

  const cpPath = `/sap/bw/modeling/hcpr/${bwSeg(compositeProviderName)}/m`;
  const cpResult = await freshRead(cpPath, hcprAccept());
  const timestamp = cpResult.headers['timestamp'] ?? cpResult.headers['TIMESTAMP'];
  const state: FieldChangeState = {
    xml: enterScope(cpResult.body),
    processed: [],
    skipped: [],
    mapped: [],
    compoundingParents: [],
  };

  const inputs = parseInputs(state.xml);

  if (action === 'remove_field') {
    removeFields(state, fieldNames, cpUpper);
  } else {
    const candidates = selectCandidates(inputs, providerFilter);

    if (candidates.length === 0) {
      return JSON.stringify({
        success: false,
        message:
          `None of the given source providers is a part provider of ${cpUpper}. ` +
          `Available: ${inputs.map((i) => `${i.providerName} (${i.alias})`).join(', ')}`,
      });
    }

    await addFields(state, fieldNames, candidates, cpUpper, defaults);
  }

  if (state.processed.length === 0) {
    return JSON.stringify({
      success: false,
      message: `No field changed in CompositeProvider ${cpUpper}.`,
      skipped: state.skipped,
    });
  }

  const lockHandle = await writeCompositeModel(client, compositeProviderName, state.xml, timestamp, transport);
  return buildFieldChangeResult(state, action, cpUpper, lockHandle);
}
