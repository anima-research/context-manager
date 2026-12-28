import { OpenAIResponsesFormatter } from '@animalabs/membrane';
import { AGENT_SYSTEM_PROMPT, type WatchedCall } from './strategy-runner.js';
import { partsOf, read, shownRaw, type Invariant, type StoreView, type Violation } from './sweep-view.js';

/** The store's own rates, written again here, so what a request is off by is what was left out or counted twice. */
const PROSE = 2.9;
const DENSE = 2.3;
const STATED = 4;
export const PIXELS_PER_TOKEN = 750;
/** The least Anthropic names for a PDF page: 1,500 tokens of text, and the page as an image. */
const PAGE_TOKENS = 3_100;
const IMAGE_PRICE = 1_600;
const DOCUMENT_PRICE = 1_000;
const CALL_OVERHEAD = 20;

interface Block {
  type?: string; text?: string; id?: string; name?: string; input?: unknown; content?: unknown;
  tool_use_id?: string; toolUseId?: string; source?: { data?: string }; isOpaque?: boolean;
}

const count = (text: string, rate = PROSE): number => Math.ceil(text.length / rate);
const sum = <T>(items: readonly T[], of: (item: T) => number): number => items.reduce((total, item) => total + of(item), 0);
const bytesOf = (block: Block): Buffer => Buffer.from(block.source!.data!, 'base64');

function mediaTokens(block: Block): number {
  const bytes = bytesOf(block);
  return block.type === 'image' ? Math.ceil((bytes.readUInt32BE(16) * bytes.readUInt32BE(20)) / PIXELS_PER_TOKEN)
    : PAGE_TOKENS * (bytes.toString('latin1').match(/\/Type \/Page\b/g)?.length ?? 0);
}

/** A block as the store prices it: a call by its input and 20 more, a result without the id of its call. */
function storePrice(block: Block): number {
  switch (block.type) {
    case 'image': return IMAGE_PRICE;
    case 'document': return DOCUMENT_PRICE;
    case 'tool_use': return count(JSON.stringify(block.input), DENSE) + CALL_OVERHEAD;
    case 'tool_result': return typeof block.content === 'string' ? count(block.content, DENSE) : sum(block.content as Block[], storePrice);
    default: return count(block.text!);
  }
}

function tokensOf(block: Block): number {
  switch (block.type) {
    case 'text': return count(block.text!);
    case 'image': case 'document': return mediaTokens(block);
    case 'tool_use': return count(JSON.stringify([block.id, block.name, block.input]), DENSE);
    case 'tool_result': return count(block.tool_use_id ?? block.toolUseId!, DENSE)
      + (typeof block.content === 'string' ? count(block.content, DENSE) : tokensIn(block.content as Block[]));
    default: throw new Error(`a block of type ${block.type} has no measure`);
  }
}
const tokensIn = (blocks: readonly Block[]): number => sum(blocks, tokensOf);

const blocksOf = (message: unknown): Block[] => {
  const { content } = message as { content: string | Block[] };
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
};
const flat = (blocks: readonly Block[]): Block[] =>
  blocks.flatMap((b) => (b.type === 'tool_result' && Array.isArray(b.content) ? [b, ...flat(b.content as Block[])] : [b]));

interface Item { type: string; content?: Part[]; call_id?: string; name?: string; arguments?: string; output?: string | Part[]; result?: string }
interface Part { type: string; text?: string; image_url?: string }

const responses = new OpenAIResponsesFormatter();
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

/** `excess` is what the cause alone puts between the price and the request: above 0, the price is too high. */
interface Cause { kind: string; excess: number }
interface Priced { by: string; price: number; sent: number; slack: number; causes: Cause[] }

const NAME = /^(User|Context Manager|system_context:sweep): /;
const REPAIR_NOTE = /\[tool call omitted\]$|\[tool result moved during context repair\]$/;
const IMAGE_PLACEHOLDER = '[image not shown: this context keeps only some images]';

function compiledRequest(view: StoreView): Priced[] {
  const { compiled, compileError, rawRequest, pricedTokens, stored } = view.now.turn;
  if (!compiled || compileError !== undefined) return [];
  const { messages } = rawRequest as { messages: unknown[] };
  const { renderStats: stats } = compiled;
  const reading = read(messages);
  const sources = compiled.provenance!.messages;
  const given = flat(compiled.messages.flatMap(blocksOf));
  const raw = new Set(sources.flatMap((s) => (s.kind === 'raw' ? s.bodies.map((b) => b.messageId) : [])));
  const lost = stored.filter((row) => raw.has(row.id)).flatMap((row) => partsOf(row).flatMap((p): Block[] =>
    (p.type === 'text' || (shownRaw(p, reading) === 'raw' && !reading.stubbed.has(p.id)) ? []
      : (row.content as Block[]).filter((b) => (p.type === 'call' ? b.type === 'tool_use' && b.id === p.id : b.type === 'tool_result' && b.toolUseId === p.id)))));
  const recalled = sum(compiled.messages.filter((_, i) => sources[i]!.kind === 'summary'), (m) => tokensIn(blocksOf(m)));
  const pairsPrice = stats ? stats.summaries.l1.tokens + stats.summaries.l2.tokens + stats.summaries.l3.tokens : 0;
  const isCut = sources.some((s) => s.kind === 'summary' && s.summaries.some(({ partial }) => partial));

  const inForm = (by: string, blocks: Block[], native: boolean): Priced => {
    const all = flat(blocks);
    const sent = tokensIn(blocks) + count(AGENT_SYSTEM_PROMPT);
    const texts = all.filter((b) => b.type === 'text');
    const images = all.filter((b) => b.type === 'image');
    const documents = all.filter((b) => b.type === 'document');
    const asText = given.filter((b) => Array.isArray(b.content) && b.content.some((inner: Block) => inner.type === 'document'));
    const added = [...all.filter((b) => b.type === 'tool_result' && reading.stubbed.has(b.tool_use_id!)), ...texts.filter((b) => REPAIR_NOTE.test(b.text!))];
    const stripped = texts.filter((b) => b.text!.endsWith(IMAGE_PLACEHOLDER)).length;
    const cause = (kind: string, excess: number): Cause => ({ kind, excess });
    return {
      by, price: pricedTokens!, sent, slack: 8 + all.length + 6 * all.filter((b) => b.type === 'tool_use').length + 0.01 * sent,
      causes: [
        cause('a call or result is priced, and the pairing repair leaves it out', sum(lost, storePrice)),
        cause('a stub the pairing repair adds is not priced', -tokensIn(added)),
        cause('the name before a message is not priced', -sum(texts, (b) => (b.text!.match(NAME)?.[0].length ?? 0) / PROSE)),
        native ? cause('a document is priced at 1,000 tokens, whatever it holds', sum(documents, (b) => DOCUMENT_PRICE - tokensOf(b)))
          : cause('a document is priced at 1,000 tokens, and the Responses API gets its base64 as text', sum(asText, (b) => storePrice(b) - count(JSON.stringify(b.content), DENSE))),
        cause('an image is priced at 1,600 tokens, whatever its size', sum(images.filter((b) => !b.isOpaque), (b) => IMAGE_PRICE - tokensOf(b))),
        cause('an image in an opaque Responses item is not priced', -tokensIn(images.filter((b) => b.isOpaque))),
        cause('an image given by URL is priced, and the native formatter leaves it out', native ? IMAGE_PRICE * given.filter((b) => b.type === 'image' && !b.source!.data).length : 0),
        cause('a stripped image is priced whole', view.store.mode.endsWith('hierarchical') ? stripped * (IMAGE_PRICE - count(IMAGE_PLACEHOLDER)) : 0),
        cause('a recall pair is priced whole, and the message cap cuts it', isCut ? pairsPrice - recalled : 0),
        cause('a combined recall pair is counted by its summaries, not as it goes out', stats && !isCut && view.store.combinedRecall ? pairsPrice - recalled : 0),
      ],
    };
  };

  const native = inForm('compile', messages.flatMap(blocksOf), true);
  const items = responses.buildMessages(compiled.messages, { participantMode: 'multiuser', assistantParticipant: 'Claude' }).messages as unknown as Item[];
  const plan = stats?.planVsActual;
  return [
    native,
    ...(plan ? [{ ...native, by: 'the plan of a compile', price: native.price - plan.actual + plan.planned }] : []),
    inForm('compile, as Responses items', items.flatMap(blocksOfItem), false),
  ];
}

function summarizerRequest({ callIndex, statedTokens, request, inputMessages }: WatchedCall): Priced {
  const { system, tools } = request as { system?: unknown; tools?: unknown };
  const besides = [system, tools].flatMap((part) => (part === undefined ? [] : [JSON.stringify(part)]));
  const blocks = flat(inputMessages.flatMap(blocksOf));
  const media = blocks.filter((b) => b.type === 'image' || b.type === 'document');
  const sent = tokensIn(inputMessages.flatMap(blocksOf)) + sum(besides, (text) => count(text, DENSE));
  const base64 = sum(media, (b) => b.source!.data!.length);
  const json = JSON.stringify(inputMessages).length + sum(besides, (text) => text.length) - base64;
  return {
    by: `call ${callIndex}`, price: statedTokens!, sent, slack: 50 + 6 * blocks.length + 0.02 * sent,
    causes: [
      { kind: 'a summarizer request is stated by its JSON, at four characters a token', excess: json / STATED - (sent - tokensIn(media)) },
      { kind: 'an image or document in a summarizer request is stated by its base64', excess: base64 / STATED - tokensIn(media) },
    ],
  };
}

export const pricedRequests = (view: StoreView): Priced[] => [...compiledRequest(view), ...view.now.calls.map(({ record }) => summarizerRequest(record))];

export const pricesMatchRequests: Invariant = (view) => pricedRequests(view).flatMap(({ by, price, sent, slack, causes }): Violation[] => {
  const as = (kind: string, more = ''): Violation => ({ tracker: '#459', kind, detail: `${by}: priced at ${price}, sent as ${Math.round(sent)}${more}` });
  let off = price - sent;
  const unexplained = off - sum(causes, ({ excess }) => excess);
  if (Math.abs(unexplained) > slack) return [as('a request costs other than its price', `; ${Math.round(unexplained)} has no known cause`)];
  const largestFirst = causes.filter(({ excess }) => excess !== 0).sort((a, b) => Math.abs(b.excess) - Math.abs(a.excess));
  return largestFirst.flatMap(({ kind, excess }) => {
    if (Math.abs(off) <= slack) return [];
    off -= excess;
    return [as(kind, `, ${Math.round(excess)} of it by this`)];
  });
});
