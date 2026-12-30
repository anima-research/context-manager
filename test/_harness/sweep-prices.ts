import {
  AnthropicAdapter, OpenAIResponsesAPIAdapter, OpenAIResponsesFormatter,
  type NormalizedMessage, type NormalizedRequest, type ProviderAdapter, type ProviderRequest,
} from '@animalabs/membrane';
import { buildRecallEnvelopeTags } from '../../src/recall-envelope.js';
import { COMBINED_RECALL_SEPARATOR_TEXT } from '../../src/strategies/autobiographical.js';
import type { SummarySnapshot } from './strategy-runner.js';
import { partsOf, read, shownRaw, STUB, type Call, type Invariant, type StoreView, type Violation } from './sweep-view.js';

/** The store's own rates, written again here, so what a request is off by is what was left out or counted twice. */
const PROSE = 2.9;
const DENSE = 2.3;
/** What the strategy's traces, and the mock provider's usage, count a token as. */
const STATED = 4;
export const PIXELS_PER_TOKEN = 750;
const IMAGE_PRICE = 1_600;
const FILE_PRICE = 1_000;
const CALL_OVERHEAD = 20;

interface Block {
  type?: string; text?: string; id?: string; name?: string; input?: unknown; content?: unknown;
  tool_use_id?: string; toolUseId?: string; source?: { data?: string; url?: string }; data?: string; tokenEstimate?: number; rawItem?: { result?: string };
}

const count = (text: string, rate = PROSE): number => Math.ceil(text.length / rate);
const sum = <T>(items: readonly T[], of: (item: T) => number): number => items.reduce((total, item) => total + of(item), 0);
const isImage = (block: Block): boolean => block.type === 'image';
const FILE_TYPES = ['document', 'audio', 'video', 'generated_image'];
const isFile = (block: Block): boolean => FILE_TYPES.includes(block.type!);
/** What a limit on live images counts, and strips. */
const isPicture = (block: Block): boolean => isImage(block) || block.type === 'generated_image';
const isInBlocks = (block: Block): boolean => block.type === 'tool_result' && Array.isArray(block.content);
const inner = (block: Block): Block[] => (isInBlocks(block) ? block.content as Block[] : []);

const dataOf = ({ source }: Block): string => source!.data ?? source!.url!.split(',')[1]!;

function imageTokens(block: Block): number {
  const bytes = Buffer.from(dataOf(block), 'base64');
  return Math.ceil((bytes.readUInt32BE(16) * bytes.readUInt32BE(20)) / PIXELS_PER_TOKEN);
}

const pictureOf = (block: Block): string => block.data ?? dataOf(block);
/** A generated image is data without a size here, so it counts as the store prices it. */
const sizeOfPicture = (block: Block): number => (isImage(block) ? imageTokens(block) : IMAGE_PRICE);

/** A block as the store prices it: a call by its input and 20 more, a result without the id of its call. An image in a message has lost its estimate. */
function storePrice(block: Block): number {
  switch (block.type) {
    case 'image': case 'generated_image': return block.tokenEstimate ?? IMAGE_PRICE;
    case 'document': case 'audio': case 'video': return FILE_PRICE;
    case 'tool_use': return count(JSON.stringify(block.input), DENSE) + CALL_OVERHEAD;
    case 'tool_result': return typeof block.content === 'string' ? count(block.content, DENSE) : sum(inner(block), storePrice);
    default: return count(block.text!);
  }
}

function tokensOf(block: Block): number {
  switch (block.type) {
    case 'text': return count(block.text!);
    case 'image': return imageTokens(block);
    case 'tool_use': return count(JSON.stringify([block.id, block.name, block.input]), DENSE);
    case 'tool_result': return count(block.tool_use_id!, DENSE) + (typeof block.content === 'string' ? count(block.content, DENSE) : tokensIn(inner(block)));
    default: throw new Error(`a block of type ${block.type} has no measure`);
  }
}
const tokensIn = (blocks: readonly Block[]): number => sum(blocks, tokensOf);

const blocksOf = (message: unknown): Block[] => {
  const { content } = message as { content: string | Block[] };
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
};
const flat = (blocks: readonly Block[]): Block[] => blocks.flatMap((b) => [b, ...flat(inner(b))]);

interface Item { type: string; content?: Part[]; call_id?: string; name?: string; arguments?: string; output?: string | Part[]; result?: string }
interface Part { type: string; text?: string; image_url?: string }

const blockOfPart = ({ type, text, image_url }: Part): Block =>
  (type === 'input_image' ? { type: 'image', source: { data: image_url!.split(',')[1]! } } : { type: 'text', text: text! });

function blocksOfItem(item: Item): Block[] {
  switch (item.type) {
    case 'message': return item.content!.map(blockOfPart);
    case 'function_call': return [{ type: 'tool_use', id: item.call_id!, name: item.name!, input: JSON.parse(item.arguments!) }];
    case 'function_call_output':
      return [{ type: 'tool_result', tool_use_id: item.call_id!, content: typeof item.output === 'string' ? item.output : item.output!.map(blockOfPart) }];
    case 'image_generation_call': return [{ type: 'image', source: { data: item.result! } }];
    default: throw new Error(`a Responses item of type ${item.type} has no measure`);
  }
}

const NOT_SENT = new Error('not sent');
/** The body an adapter would post. It builds one before it first waits, and the error keeps it from being sent. */
function bodyFrom<Body>(adapter: ProviderAdapter, request: ProviderRequest): Body {
  let body: unknown;
  adapter.complete(request, { onRequest: (built) => { body = built; throw NOT_SENT; } }).catch(() => undefined);
  if (body === undefined) throw new Error(`the ${adapter.name} adapter built no request`);
  return body as Body;
}

type Handed = Pick<NormalizedRequest, 'system' | 'tools' | 'messages'>;
/** What the body an adapter built costs. The rest is worked out from what was handed over, as it was before anything could change it, and
 *  from what is known of the route: the causes any request on it can have, what the body is due to cost, and by how much it may differ.
 *  None of that may be read from the body, since a new cost in there would then excuse itself. */
interface Sent { tokens: number; causes: Cause[]; due: number; slack: number }
/** `excess` is what the cause alone puts between the price and the request: above 0, the price is too high. */
interface Cause { kind: string; excess: number }

/** What the store asks for `blocks`, with each type apart: a price can be cured for one type of media and stay wrong for another. */
const pricesByType = (kind: string, blocks: readonly Block[]): Cause[] =>
  ['image', ...FILE_TYPES].map((type) => ({ kind, excess: sum(blocks.filter((b) => b.type === type), storePrice) }));

const besides = (system: string | Block[] = '', tools?: unknown): number =>
  (typeof system === 'string' ? count(system) : tokensIn(system)) + (tools === undefined ? 0 : count(JSON.stringify(tools), DENSE));

const toolsIn = (tools: unknown): number => (tools as unknown[] | undefined)?.length ?? 0;

const anthropic = new AnthropicAdapter({ apiKey: 'none', cacheKeepalive: { enabled: false } });
const responses = new OpenAIResponsesAPIAdapter({ apiKey: 'none' });
const responsesFormatter = new OpenAIResponsesFormatter();
const ASSISTANT = 'Claude';

/** An API wraps each tool it defines in about 15 tokens of its own. */
const slackOf = (blocks: readonly Block[], tokens: number, tools: unknown): number => {
  const all = flat(blocks);
  return 8 + all.length + 6 * all.filter((b) => b.type === 'tool_use').length + 16 * toolsIn(tools) + 0.01 * tokens;
};

/** Images by URL stand apart from the rest, as each can be cured alone. */
const sizeCauses = (images: readonly Block[]): Cause[] => [true, false].map((isInline) => ({
  kind: 'an image is priced at 1,600 tokens, whatever its size',
  excess: sum(images.filter((b) => (b.source!.data !== undefined) === isInline), (b) => storePrice(b) - imageTokens(b)),
}));

/** The native formatter puts the name before the first text of each message that isn't the agent's. */
const nameTokens = ({ participant, content }: NormalizedMessage): number =>
  (participant !== ASSISTANT && content.some((b) => b.type === 'text' && b.text !== '') ? `${participant}: `.length / PROSE : 0);

/** `tokens` as sent, against what was handed over: at the store's price, less every cause of the route. Nothing here is the strategy's own figure. */
function against({ system, tools, messages }: Handed, tokens: number, causes: Cause[]): Sent {
  const blocks = messages.flatMap(blocksOf);
  const due = besides(system as string, tools) + sum(blocks, storePrice) - sum(causes, ({ excess }) => excess);
  return { tokens, causes, due, slack: slackOf(blocks, due, tools) };
}

function sentToAnthropic(request: ProviderRequest, handed: Handed): Sent {
  const { messages, system, tools } = bodyFrom<{ messages: unknown[]; system?: string | Block[]; tools?: unknown }>(anthropic, request);
  const given = handed.messages.flatMap(blocksOf);
  const all = flat(given);
  const dropped = given.filter((b) => isImage(b) && !b.source!.data);
  return against(handed, tokensIn(messages.flatMap(blocksOf)) + besides(system, tools), [
    ...pricesByType('a document, clip or generated image is priced, and nothing of it reaches Anthropic', all.filter(isFile)),
    { kind: 'an image given by URL in a message is priced, and the native formatter leaves it out', excess: sum(dropped, storePrice) },
    ...sizeCauses(all.filter((b) => isImage(b) && !dropped.includes(b))),
    { kind: 'the name before a message is not priced', excess: -sum(handed.messages, nameTokens) },
  ]);
}

function sentToResponses({ system, tools, maxTokens }: Pick<ProviderRequest, 'system' | 'tools' | 'maxTokens'>, sent: readonly NormalizedMessage[], handed: Handed): Sent {
  const { messages } = responsesFormatter.buildMessages([...sent], { participantMode: 'multiuser', assistantParticipant: ASSISTANT });
  const body = bodyFrom<{ input: Item[]; instructions?: string; tools?: unknown }>(responses, { model: 'gpt-5.6', messages, system, tools, maxTokens });
  const given = handed.messages.flatMap(blocksOf);
  const unsent = handed.messages.flatMap((m) => blocksOf(m).filter((b) => isFile(b) || (isImage(b) && m.participant === ASSISTANT)));
  const results = given.filter(isInBlocks);
  const files = results.flatMap(inner).filter(isFile);
  const asJson = (result: Block): number => (inner(result).some(isImage) ? -sum(inner(result).filter(isFile), (b) => count(JSON.stringify(b)))
    : sum(inner(result).filter((b) => !isFile(b)), storePrice) - count(JSON.stringify(result.content), DENSE));
  const inJson = 'a tool result given in blocks goes to the Responses API as JSON, its base64 included';
  return against(handed, tokensIn(body.input.flatMap(blocksOfItem)) + besides(body.instructions, body.tools), [
    ...pricesByType('media in a message is priced, and nothing of it reaches the Responses API', unsent),
    ...pricesByType(inJson, files), { kind: inJson, excess: sum(results, asJson) },
    { kind: 'an image in an opaque Responses item is not priced', excess: -sum(given, ({ rawItem }) => (rawItem?.result ? imageTokens({ source: { data: rawItem.result } }) : 0)) },
    ...sizeCauses(flat(given).filter((b) => isImage(b) && !unsent.includes(b))),
  ]);
}

/** Each way of pricing the strategy may use has its own causes: what one way leaves out can't excuse another.
 *  No cause may be measured on the body, or as the rest of it, since it would then excuse whatever else is wrong with the request. */
interface Priced { by: string; price: number | null; sent: number; slack: number; ways: Cause[][] }

const REPAIR_NOTE = /\[tool call omitted\]$|\[tool result moved during context repair\]$/;
const IMAGE_PLACEHOLDER = '[image not shown: this context keeps only some images]';
const CUT = /\n\n\[truncated — original was \d+ tokens\]/;
// The default of `summaryContextLabel` (recallLabel in src/strategies/autobiographical.ts).
const RECALL_QUESTION = 'What do you remember from earlier?';

/** A recall pair as its summaries make it, before any cap: the question, then the answer's blocks. */
function wholePair(summaries: readonly SummarySnapshot[], isEnveloped: boolean): string[] {
  const answers = summaries.map((summary) => {
    if (!isEnveloped) return summary.content;
    const { open, close } = buildRecallEnvelopeTags(summary as Parameters<typeof buildRecallEnvelopeTags>[0]);
    return `${open}\n${summary.content}\n${close}`;
  });
  return [RECALL_QUESTION, ...answers.flatMap((answer, i) => (i === 0 ? [answer] : [COMBINED_RECALL_SEPARATOR_TEXT, answer]))];
}

/** Whether what was handed over is what goes out. */
const goesOutAsHandedOver = (by: string, { tokens, due, slack }: Sent): Violation[] => (Math.abs(due - tokens) <= slack ? []
  : [{ tracker: '#459', kind: 'a request goes out other than it was handed over', detail: `${by}: ${Math.round(due)} handed over, sent as ${Math.round(tokens)}` }]);

/** The messages as `read` takes them: each run of one role together, and a result naming its call as Anthropic's API has it. */
function inTurns(messages: readonly NormalizedMessage[]): Array<{ content: Block[] }> {
  const turns: Array<{ content: Block[]; isAgent: boolean }> = [];
  for (const message of messages) {
    const isAgent = message.participant === ASSISTANT;
    if (turns.at(-1)?.isAgent !== isAgent) turns.push({ content: [], isAgent });
    turns.at(-1)!.content.push(...blocksOf(message).map((b) => (b.type === 'tool_result' ? { ...b, tool_use_id: b.toolUseId } : b)));
  }
  return turns;
}

interface Checked { priced: Priced[]; changed: Violation[] }

function compiledRequest(view: StoreView): Checked {
  const { compiled, compileError, rawRequest, pricedTokens, handedOver, stored, snapshot } = view.now.turn;
  if (!compiled) return { priced: [], changed: [] };
  const summaries = new Map(snapshot.summaries.map((s) => [s.id, s]));
  // The injections come last in what was handed over, and the generator makes no message that the compile splits.
  const recalled = compiled.provenance!.messages.filter(({ kind }) => kind !== 'injection').flatMap((source, i) => (
    source.kind === 'summary' ? [{ blocks: blocksOf(handedOver.messages[i]), ids: source.summaries.map(({ id }) => id) }] : []));
  const isEnveloped = view.store.envelope === true;
  const uncut = ({ blocks, ids }: (typeof recalled)[number]): number => sum(blocks.filter((b) => CUT.test(b.text!)), ({ text }) => {
    const [before, after] = text!.split(CUT) as [string, string];
    const whole = wholePair(ids.map((id) => summaries.get(id)!), isEnveloped).find((answer) => answer.startsWith(before) && answer.endsWith(after));
    return whole === undefined ? 0 : count(whole) - count(text!);
  });
  const isPair = view.store.combinedRecall && view.store.mode.endsWith('hierarchical');
  const inPair = isPair ? [...new Set(recalled.flatMap(({ ids }) => ids))].map((id) => summaries.get(id)!) : [];
  const pairCause: Cause = {
    kind: 'a combined recall pair is counted by its summaries, not as it goes out',
    excess: inPair.length === 0 ? 0 : sum(inPair, ({ content }) => count(content, STATED)) - sum(wholePair(inPair, isEnveloped), (text) => count(text)),
  };

  const given = flat(handedOver.messages.flatMap(blocksOf));
  const reading = read(inTurns(handedOver.messages));
  const raw = new Set(compiled.provenance!.messages.flatMap((s) => (s.kind === 'raw' ? s.bodies.map((b) => b.messageId) : [])));
  const lost = stored.filter((row) => raw.has(row.id)).flatMap((row) => partsOf(row).flatMap((p): Block[] =>
    (p.type === 'text' || (shownRaw(p, reading) === 'raw' && !reading.stubbed.has(p.id)) ? []
      : (row.content as Block[]).filter((b) => (p.type === 'call' ? b.type === 'tool_use' && b.id === p.id : b.type === 'tool_result' && b.toolUseId === p.id)))));
  const added: Block[] = [
    ...[...reading.stubbed].map((id) => ({ type: 'tool_result', tool_use_id: id, content: STUB })),
    ...given.flatMap((b) => (b.type === 'text' ? REPAIR_NOTE.exec(b.text!) ?? [] : [])).map((text) => ({ type: 'text', text })),
  ];
  const placeholders = given.filter((b) => b.type === 'text' && b.text!.endsWith(IMAGE_PLACEHOLDER));
  const kept = (stored.filter((row) => raw.has(row.id)).flatMap((row) => row.content) as Block[]).filter((b) => !lost.includes(b));
  const shown = given.filter(isPicture).map(pictureOf);
  const stripped = !view.store.mode.endsWith('hierarchical') ? [] : flat(kept).filter(isPicture).filter((b) => {
    const at = shown.indexOf(pictureOf(b));
    if (at >= 0) shown.splice(at, 1);
    return at < 0;
  });
  const causes = [
    { kind: 'a call or result is priced, and the pairing repair leaves it out', excess: sum(lost, storePrice) },
    { kind: 'a stub the pairing repair adds is not priced', excess: -tokensIn(added) },
    ...['image', 'generated_image'].map((type) => ({
      kind: 'a stripped image is priced whole',
      excess: sum(stripped.filter((b) => b.type === type), (b) => sizeOfPicture(b) - (placeholders.length / stripped.length) * count(IMAGE_PLACEHOLDER)),
    })),
    ...sizeCauses(stripped.filter(isImage)),
    { kind: 'a recall pair is priced whole, and the message cap cuts it', excess: sum(recalled, uncut) },
    pairCause,
  ];

  const asked = rawRequest as ProviderRequest;
  const routes: Array<[name: string, sent: Sent]> = [
    ...(compileError === undefined ? [['', sentToAnthropic(asked, handedOver)] as [string, Sent]] : []),
    [', sent to the Responses API', sentToResponses(asked, compiled.messages, handedOver)],
  ];
  const { planVsActual: plan, request } = compiled.renderStats ?? {};
  const prices: Array<[by: string, price: number]> = [
    ['compile', pricedTokens!],
    ...(plan ? [['the plan of a compile', plan.planned + request!.overheadTokens + request!.injectedTokens] as [string, number]] : []),
  ];
  return {
    priced: routes.flatMap(([route, sent]) => prices.map(([by, price]): Priced => (
      { by: by + route, price, sent: sent.tokens, slack: sent.slack, ways: [[...sent.causes, ...causes]] }))),
    changed: routes.flatMap(([route, sent]) => goesOutAsHandedOver(`compile${route}`, sent)),
  };
}

/** The trace's figure is held against what was asked, and what was asked against each body. So no body explains its own cost. */
function summarizerRequest({ record: { callIndex, statedTokens, request, asked }, asked: isChunk }: Call): Checked {
  const by = `${isChunk ? 'call' : 'merge call'} ${callIndex}`;
  const blocks = asked.messages.flatMap(blocksOf);
  const all = flat(blocks);
  const [images, files] = [all.filter(isImage), all.filter(isFile)];
  const base64 = sum(all, (b) => (b.source?.data ?? b.source?.url ?? b.data ?? b.rawItem?.result ?? '').length);
  const media = sum(images, imageTokens);
  const words = besides(asked.system as string, asked.tools) + sum(blocks, storePrice) - sum([...images, ...files], storePrice);
  const priced: Priced = {
    by, price: statedTokens, sent: words + media, slack: slackOf(blocks, words + media, asked.tools),
    ways: [
      [...sizeCauses(images), ...pricesByType('a document, clip or generated image is priced, and nothing of it reaches Anthropic', files)],
      [
        { kind: 'a summarizer request is stated by its JSON, at four characters a token', excess: (JSON.stringify(asked).length - base64) / STATED - words },
        { kind: 'media in a summarizer request is stated by its base64', excess: base64 / STATED - media },
      ],
    ],
  };
  return {
    priced: [priced],
    changed: [
      ...goesOutAsHandedOver(by, sentToAnthropic(request, asked)),
      ...goesOutAsHandedOver(`${by}, sent to the Responses API`, sentToResponses(request, request.extra!.normalizedMessages as NormalizedMessage[], asked)),
    ],
  };
}

/** A cause explains a gap only where the gap is there. A cure takes its cause out of the price, so any of them may be gone: the most that
 *  together leave the gap within the bound are what is wrong, and undefined says that no choice of them does. */
function causesOf(off: number, slack: number, causes: readonly Cause[]): Cause[] | undefined {
  const possible = causes.filter(({ excess }) => excess !== 0);
  let choices: Array<{ chosen: Cause[]; left: number }> = [{ chosen: [], left: off }];
  for (const cause of possible) choices = choices.flatMap(({ chosen, left }) => [{ chosen, left }, { chosen: [...chosen, cause], left: left - cause.excess }]);
  return choices.filter(({ left }) => Math.abs(left) <= slack).sort((a, b) => b.chosen.length - a.chosen.length)[0]?.chosen;
}

function wrongPrice({ by, price, sent, slack, ways }: Priced): Violation[] {
  const as = (kind: string, more = ''): Violation => ({ tracker: '#459', kind, detail: `${by}: priced at ${price}, costs ${Math.round(sent)}${more}` });
  if (price === null) return [as(by.startsWith('merge') ? 'a merge request is sent, and no price is recorded for it' : 'a summarizer request has no recorded price')];
  let off = price - sent;
  if (Math.abs(off) <= slack) return [];
  const present = ways.map((causes) => causesOf(off, slack, causes)).find((found) => found !== undefined);
  if (!present) return [as('a request costs other than its price', '; no known causes explain it')];
  return present.sort((a, b) => Math.abs(b.excess) - Math.abs(a.excess)).flatMap(({ kind, excess }) => {
    if (Math.abs(off) <= slack) return [];
    off -= excess;
    return [as(kind, `, ${Math.round(excess)} of it by this`)];
  });
}

export const pricesMatchRequests: Invariant = (view) => [compiledRequest(view), ...view.now.calls.map(summarizerRequest)]
  .flatMap(({ priced, changed }) => [...changed, ...priced.flatMap(wrongPrice)]);
