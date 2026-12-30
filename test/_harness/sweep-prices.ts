import {
  AnthropicAdapter, OpenAIResponsesAPIAdapter, OpenAIResponsesFormatter,
  type NormalizedMessage, type ProviderAdapter, type ProviderRequest,
} from '@animalabs/membrane';
import { partsOf, read, shownRaw, type Call, type Invariant, type StoreView, type Violation } from './sweep-view.js';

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
  tool_use_id?: string; toolUseId?: string; source?: { data?: string; url?: string }; data?: string; tokenEstimate?: number; rawItem?: { result?: string }; isOpaque?: boolean;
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
    case 'image_generation_call': return [{ type: 'image', source: { data: item.result! }, isOpaque: true }];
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

/** What a request holds once its adapter has built the body, the images among `given` that it sends, and what that route leaves out or changes. */
interface Sent { blocks: Block[]; tokens: number; images: Block[]; mediaCauses: Cause[] }
/** `excess` is what the cause alone puts between the price and the request: above 0, the price is too high. */
interface Cause { kind: string; excess: number }

/** What the store asks for `blocks`, with each type apart: a price can be cured for one type of media and stay wrong for another. */
const pricesByType = (kind: string, blocks: readonly Block[]): Cause[] =>
  ['image', ...FILE_TYPES].map((type) => ({ kind, excess: sum(blocks.filter((b) => b.type === type), storePrice) }));

const besides = (system: string | Block[] = '', tools?: unknown): number =>
  (typeof system === 'string' ? count(system) : tokensIn(system)) + (tools === undefined ? 0 : count(JSON.stringify(tools), DENSE));

const anthropic = new AnthropicAdapter({ apiKey: 'none', cacheKeepalive: { enabled: false } });
const responses = new OpenAIResponsesAPIAdapter({ apiKey: 'none' });
const responsesFormatter = new OpenAIResponsesFormatter();
const ASSISTANT = 'Claude';

function sentToAnthropic(request: ProviderRequest, given: readonly NormalizedMessage[]): Sent {
  const { messages, system, tools } = bodyFrom<{ messages: unknown[]; system?: string | Block[]; tools?: unknown }>(anthropic, request);
  const blocks = messages.flatMap(blocksOf);
  const all = flat(given.flatMap(blocksOf));
  const dropped = given.flatMap(blocksOf).filter((b) => isImage(b) && !b.source!.data);
  return {
    blocks, tokens: tokensIn(blocks) + besides(system, tools), images: all.filter((b) => isImage(b) && !dropped.includes(b)),
    mediaCauses: [
      ...pricesByType('a document, clip or generated image is priced, and nothing of it reaches Anthropic', all.filter(isFile)),
      { kind: 'an image given by URL in a message is priced, and the native formatter leaves it out', excess: sum(dropped, storePrice) },
    ],
  };
}

function sentToResponses({ system, tools, maxTokens }: Pick<ProviderRequest, 'system' | 'tools' | 'maxTokens'>, given: readonly NormalizedMessage[]): Sent {
  const { messages } = responsesFormatter.buildMessages([...given], { participantMode: 'multiuser', assistantParticipant: ASSISTANT });
  const body = bodyFrom<{ input: Item[]; instructions?: string; tools?: unknown }>(responses, { model: 'gpt-5.6', messages, system, tools, maxTokens });
  const blocks = body.input.flatMap(blocksOfItem);
  const unsent = given.flatMap((m) => blocksOf(m).filter((b) => isFile(b) || (isImage(b) && m.participant === ASSISTANT)));
  const results = given.flatMap(blocksOf).filter(isInBlocks);
  const files = results.flatMap(inner).filter(isFile);
  const asJson = (result: Block): number => (inner(result).some(isImage) ? -sum(inner(result).filter(isFile), (b) => count(JSON.stringify(b)))
    : sum(inner(result).filter((b) => !isFile(b)), storePrice) - count(JSON.stringify(result.content), DENSE));
  const inJson = 'a tool result given in blocks goes to the Responses API as JSON, its base64 included';
  return {
    blocks, tokens: tokensIn(blocks) + besides(body.instructions, body.tools), images: flat(given.flatMap(blocksOf)).filter((b) => isImage(b) && !unsent.includes(b)),
    mediaCauses: [
      ...pricesByType('media in a message is priced, and nothing of it reaches the Responses API', unsent),
      ...pricesByType(inJson, files), { kind: inJson, excess: sum(results, asJson) },
      { kind: 'an image in an opaque Responses item is not priced', excess: -tokensIn(blocks.filter((b) => b.isOpaque)) },
    ],
  };
}

/** Each way of pricing the strategy may use has its own causes: what one way leaves out can't excuse another. */
interface Priced { by: string; price: number | null; sent: number; slack: number; ways: Cause[][] }

const NAME = /^(User|Context Manager|system_context:sweep): /;
const sizeCauses = (images: Block[]): Cause[] => [true, false].map((isInline) => ({
  kind: 'an image is priced at 1,600 tokens, whatever its size',
  excess: sum(images.filter((b) => (b.source!.data !== undefined) === isInline), (b) => storePrice(b) - imageTokens(b)),
}));
/** The causes any request can have. Images by URL and documents stand apart from the rest of their kind, as each can be cured alone. */
const formCauses = ({ blocks, images, mediaCauses }: Sent): Cause[] => {
  const all = flat(blocks);
  const onWire = new Set(all.filter((b) => isImage(b) && !b.isOpaque).map(dataOf));
  return [
    ...mediaCauses, ...sizeCauses(images.filter((b) => onWire.has(dataOf(b)))),
    { kind: 'the name before a message is not priced', excess: -sum(all, (b) => (b.type === 'text' ? b.text!.match(NAME)?.[0].length ?? 0 : 0) / PROSE) },
  ];
};

const slackOf = ({ blocks, tokens }: Sent): number => {
  const all = flat(blocks);
  return 8 + all.length + 6 * all.filter((b) => b.type === 'tool_use').length + 0.01 * tokens;
};

const REPAIR_NOTE = /\[tool call omitted\]$|\[tool result moved during context repair\]$/;
const IMAGE_PLACEHOLDER = '[image not shown: this context keeps only some images]';
const CUT = /\n\n\[truncated — original was \d+ tokens\]/;

function compiledRequest(view: StoreView): Priced[] {
  const { compiled, compileError, rawRequest, pricedTokens, stored } = view.now.turn;
  if (!compiled) return [];
  const { renderStats: stats } = compiled;
  const contents = new Map(view.now.turn.snapshot.summaries.map((s) => [s.id, s.content]));
  const recalled = compiled.messages.flatMap((message, i) => {
    const source = compiled.provenance!.messages[i]!;
    return source.kind === 'summary' ? [{ blocks: blocksOf(message), summaries: source.summaries }] : [];
  });
  const isPair = view.store.combinedRecall && view.store.mode.endsWith('hierarchical');
  const inPair = new Set(recalled.flatMap(({ summaries }) => summaries.map(({ id }) => id)));
  const uncut = ({ blocks, summaries }: (typeof recalled)[number]): number => sum(blocks.filter((b) => CUT.test(b.text!)), ({ text }) => {
    const whole = contents.get(summaries[0]!.id)!;
    return count(text!.slice(0, text!.indexOf(whole.slice(0, 20))) + whole + text!.split(CUT)[1]) - count(text!);
  });
  const given = flat(compiled.messages.flatMap(blocksOf));

  const priced = (by: string, sent: Sent): Priced => {
    const all = flat(sent.blocks);
    const texts = all.filter((b) => b.type === 'text');
    const added = [...all.filter((b) => b.type === 'tool_result' && reading.stubbed.has(b.tool_use_id!)), ...texts.filter((b) => REPAIR_NOTE.test(b.text!))];
    return {
      by, price: pricedTokens!, sent: sent.tokens, slack: slackOf(sent),
      ways: [[
        ...formCauses(sent),
        { kind: 'a call or result is priced, and the pairing repair leaves it out', excess: sum(lost, storePrice) },
        { kind: 'a stub the pairing repair adds is not priced', excess: -tokensIn(added) },
        ...['image', 'generated_image'].map((type) => ({
          kind: 'a stripped image is priced whole',
          excess: sum(stripped.filter((b) => b.type === type), (b) => sizeOfPicture(b) - (placeholders.length / stripped.length) * count(IMAGE_PLACEHOLDER)),
        })),
        ...sizeCauses(stripped.filter(isImage)),
        { kind: 'a recall pair is priced whole, and the message cap cuts it', excess: sum(recalled, uncut) },
        { kind: 'a combined recall pair is counted by its summaries, not as it goes out',
          excess: isPair ? sum([...inPair], (id) => count(contents.get(id)!, STATED)) - sum(recalled, ({ blocks }) => tokensIn(blocks)) : 0 },
      ]],
    };
  };

  const isRefused = compileError !== undefined;
  const { messages } = rawRequest as { messages: unknown[] };
  const reading = read(messages);
  const raw = new Set(compiled.provenance!.messages.flatMap((s) => (s.kind === 'raw' ? s.bodies.map((b) => b.messageId) : [])));
  const lost = stored.filter((row) => raw.has(row.id)).flatMap((row) => partsOf(row).flatMap((p): Block[] =>
    (p.type === 'text' || (shownRaw(p, reading) === 'raw' && !reading.stubbed.has(p.id)) ? []
      : (row.content as Block[]).filter((b) => (p.type === 'call' ? b.type === 'tool_use' && b.id === p.id : b.type === 'tool_result' && b.toolUseId === p.id)))));
  const placeholders = given.filter((b) => b.type === 'text' && b.text!.endsWith(IMAGE_PLACEHOLDER));
  const kept = (stored.filter((row) => raw.has(row.id)).flatMap((row) => row.content) as Block[]).filter((b) => !lost.includes(b));

  const shown = given.filter(isPicture).map(pictureOf);
  const stripped = !view.store.mode.endsWith('hierarchical') ? [] : flat(kept).filter(isPicture).filter((b) => {
    const at = shown.indexOf(pictureOf(b));
    if (at >= 0) shown.splice(at, 1);
    return at < 0;
  });

  const asked = rawRequest as ProviderRequest;
  const native = isRefused ? [] : [priced('compile', sentToAnthropic(asked, compiled.messages))];
  const plan = stats?.planVsActual;
  return [
    ...native,
    ...(plan ? native.map((sent): Priced => ({
      ...sent, by: 'the plan of a compile', price: plan.planned + stats.request!.overheadTokens + stats.request!.injectedTokens,
    })) : []),
    priced('compile, sent to the Responses API', sentToResponses(asked, compiled.messages)),
  ];
}

function summarizerRequest({ record: { callIndex, statedTokens, request, asked }, asked: isChunk }: Call): Priced[] {
  const json = JSON.stringify(asked).length;
  const base64 = sum(flat(asked.messages.flatMap(blocksOf)), (b) => (b.source?.data ?? b.source?.url ?? b.data ?? b.rawItem?.result ?? '').length);
  const priced = (by: string, sent: Sent): Priced => {
    const media = tokensIn(flat(sent.blocks).filter(isImage));
    return {
      by: `${isChunk ? 'call' : 'merge call'} ${callIndex}${by}`, price: statedTokens, sent: sent.tokens, slack: slackOf(sent),
      ways: [formCauses(sent), [
        { kind: 'a summarizer request is stated by its JSON, at four characters a token', excess: (json - base64) / STATED - (sent.tokens - media) },
        { kind: 'media in a summarizer request is stated by its base64', excess: base64 / STATED - media },
      ]],
    };
  };
  return [priced('', sentToAnthropic(request, asked.messages)), priced(', sent to the Responses API', sentToResponses(request, asked.messages))];
}

export const pricedRequests = (view: StoreView): Priced[] => [...compiledRequest(view), ...view.now.calls.flatMap(summarizerRequest)];

/** A cause explains a gap only where the gap is there. A cure takes its cause out of the price, so any of them may be gone: the most that
 *  together leave the gap within the bound are what is wrong, and undefined says that no choice of them does. */
function causesOf(off: number, slack: number, causes: readonly Cause[]): Cause[] | undefined {
  const possible = causes.filter(({ excess }) => excess !== 0);
  let choices: Array<{ chosen: Cause[]; left: number }> = [{ chosen: [], left: off }];
  for (const cause of possible) choices = choices.flatMap(({ chosen, left }) => [{ chosen, left }, { chosen: [...chosen, cause], left: left - cause.excess }]);
  return choices.filter(({ left }) => Math.abs(left) <= slack).sort((a, b) => b.chosen.length - a.chosen.length)[0]?.chosen;
}

export const pricesMatchRequests: Invariant = (view) => pricedRequests(view).flatMap(({ by, price, sent, slack, ways }): Violation[] => {
  const as = (kind: string, more = ''): Violation => ({ tracker: '#459', kind, detail: `${by}: priced at ${price}, sent as ${Math.round(sent)}${more}` });
  if (price === null) return [as(by.startsWith('merge') ? 'a merge request is sent, and no price is recorded for it' : 'a summarizer request has no recorded price')];
  let off = price - sent;
  if (Math.abs(off) <= slack) return [];
  const present = ways.map((causes) => causesOf(off, slack, causes)).find((found) => found !== undefined);
  if (!present) return [as('a request costs other than its price', `; ${Math.round(off - sum(ways.at(-1)!, ({ excess }) => excess))} has no known cause`)];
  return present.sort((a, b) => Math.abs(b.excess) - Math.abs(a.excess)).flatMap(({ kind, excess }) => {
    if (Math.abs(off) <= slack) return [];
    off -= excess;
    return [as(kind, `, ${Math.round(excess)} of it by this`)];
  });
});
