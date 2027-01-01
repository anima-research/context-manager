import type { StoredMessage } from '../../src/index.js';
import type { CompressionCallRecord, StrategySnapshot, SummarySnapshot, WatchedCall, WatchedTurn } from './strategy-runner.js';

export const REFUSED = 'zz-refused';
export const REFUSED_ONCE_RECALLED = 'zz-echo';
export const SUMMARIZER_LIMIT = 8_000;
export const CHUNK_TOKENS = 200;
export const RECENT_TOKENS = 300;
export const RESERVE = 200;
// rebuildChunks in src/strategies/autobiographical.ts: `currentChunk.length >= 4`.
const CHUNK_ROWS = 4;
// estimateBlockTokensRaw in src/message-store.ts: 20 for a call's name and id, and here 2 for its input.
const CALL_TOKENS = 22;
export const sizeOf = (value: unknown): number => Math.ceil(JSON.stringify(value).length / 4);
export const isRefusable = (value: unknown): boolean => JSON.stringify(value).includes(REFUSED);

const MEMORY = /\bkept-(\d+)\b[^]*?\bend-\1\b/g;
export const memoryText = (call: number, extra: string): string => `kept-${call} ${extra} ${'remembered '.repeat(12)}end-${call}`;
export const memoryIn = (text: string): number => Number(text.match(/\bkept-(\d+)\b/)?.[1] ?? 0);

interface Block { type: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown }

const blocksOf = (message: unknown): Block[] => {
  const { content } = message as { content: string | Block[] };
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
};
const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : Array.isArray(content) ? (content as Block[]).flatMap((b) => b.text ?? []).join('\n') : '';

// The turn before the asked part, in src/strategies/autobiographical.ts.
const ASKED = 'You will soon form a new memory';

export function askedPart({ inputMessages }: CompressionCallRecord): unknown[] | undefined {
  const at = inputMessages.findIndex((m) => blocksOf(m).some((b) => b.text?.includes(ASKED)));
  if (at < 0) return undefined;
  const blocks = blocksOf(inputMessages[at]);
  const from = blocks.findIndex((b) => b.text?.includes(ASKED));
  return [{ content: [{ type: 'text', text: blocks[from]!.text!.split(ASKED)[1] }, ...blocks.slice(from + 1)] }, ...inputMessages.slice(at + 1)];
}

const callText = ({ name, input }: Pick<Block, 'name' | 'input'>): string => JSON.stringify([name, input]);

// STUB_TOOL_RESULT_TEXT in src/strategies/autobiographical.ts.
export const STUB = "[this call's result isn't shown in this context. If you need its output and the tool only reads, call it again; you'll get what it returns now.]";

export interface Reading {
  text: string; words: ReadonlySet<string>; called: ReadonlyMap<string, string>; answered: ReadonlyMap<string, string>;
  memories: ReadonlySet<number>; twice: readonly number[]; stubbed: ReadonlySet<string>;
}

const readings = new WeakMap<readonly unknown[], Reading>();

export function read(messages: readonly unknown[]): Reading {
  const known = readings.get(messages);
  if (known) return known;
  const texts: string[] = [];
  const called = new Map<string, string>();
  const answered = new Map<string, string>();
  let open = new Set<string>();
  for (const message of messages) {
    const blocks = blocksOf(message);
    for (const b of blocks) {
      if (b.type === 'text') texts.push(b.text!);
      if (b.type === 'tool_use') called.set(b.id!, callText(b));
      if (b.type === 'tool_result' && open.has(b.tool_use_id!)) answered.set(b.tool_use_id!, textOf(b.content));
    }
    open = new Set(blocks.flatMap((b) => (b.type === 'tool_use' ? [b.id!] : [])));
  }
  const text = texts.join('\n');
  const stubbed = new Set([...answered].flatMap(([id, content]) => (content.startsWith(STUB) ? [id] : [])));
  const recalled = [...text.matchAll(MEMORY)].map((m) => Number(m[1]));
  const memories = new Set(recalled);
  const reading = { text, words: new Set(text.split(/\s+/)), called, answered, stubbed, memories, twice: recalled.filter((n, i) => recalled.indexOf(n) !== i) };
  readings.set(messages, reading);
  return reading;
}

export interface Part { key: string; type: 'text' | 'call' | 'result'; id: string; text: string }
export type Shown = 'raw' | 'folded' | 'absent' | 'cut';

export function shownRaw({ type, id, text }: Part, { text: sent, words, called, answered }: Reading): Shown {
  if (type === 'call') return !answered.has(id) ? 'absent' : called.get(id) === text ? 'raw' : 'cut';
  const answer = type === 'result' ? answered.get(id) : undefined;
  if (answer === undefined && !words.has(text.trimStart().split(/\s/, 1)[0]!)) return 'absent';
  if ((answer ?? sent).includes(text)) return 'raw';
  return (answer ?? sent).includes(`${text.split(' ', 2).join(' ')} `) ? 'cut' : 'absent';
}

const partsByRow = new WeakMap<StoredMessage, Part[]>();

export function partsOf(row: StoredMessage): Part[] {
  const known = partsByRow.get(row);
  if (known) return known;
  const parts = row.content.flatMap((b, i): Part[] => {
    const part = (type: Part['type'], id: string, text: string): Part[] => [{ key: `${row.id} ${type} ${id}`, type, id, text }];
    if (b.type === 'text') return b.text.trim() ? part('text', String(i), b.text) : [];
    if (b.type === 'tool_use') return part('call', b.id, callText(b));
    return b.type === 'tool_result' ? part('result', b.toolUseId, textOf(b.content)) : [];
  });
  partsByRow.set(row, parts);
  return parts;
}

export interface Unit { rows: StoredMessage[]; waiting: ReadonlySet<string> }

export function unitsOf(stored: readonly StoredMessage[]): Unit[] {
  const units: Array<{ rows: StoredMessage[]; waiting: Set<string> }> = [];
  stored.forEach((row, i) => {
    const open = units.at(-1);
    const parts = partsOf(row);
    const calls = parts.flatMap((p) => (p.type === 'call' ? [p.id] : []));
    if (calls.length > 0) {
      units.push({ rows: [row], waiting: new Set(calls) });
    } else if (open && open.rows.at(-1) === stored[i - 1]
      && (parts.some((p) => p.type === 'result' && open.waiting.has(p.id)) || (row.bodyGroupId !== undefined && row.bodyGroupId === stored[i - 1]!.bodyGroupId))) {
      open.rows.push(row);
      for (const p of parts) if (p.type === 'result') open.waiting.delete(p.id);
    }
  });
  return units;
}

export interface Call { record: WatchedCall; turn: WatchedTurn; asked?: Reading; askedSize: number; all: Reading }

/** A line CM logged, and the strategy's state then: the same step can cut the chunks anew. */
export interface Alarm { line: string; snapshot: StrategySnapshot }

export interface Step {
  turn: WatchedTurn;
  units: Unit[];
  unitOf: ReadonlyMap<StoredMessage, Unit>;
  pinned: ReadonlySet<StoredMessage>;
  owners: ReadonlyMap<string, string>;
  calls: Call[];
  alarms: readonly Alarm[];
}

export function ownersIn({ chunks, summaries }: StrategySnapshot): Map<string, string> {
  return new Map([
    ...chunks.flatMap((c, i) => c.messageIds.map((id) => [id, `chunk ${i}`] as const)),
    ...summaries.filter((s) => s.level === 1).flatMap((s) => s.sourceIds.map((id) => [id, s.id] as const)),
  ]);
}

// A pin covers every shard of the messages it names (pinPositions).
function pinnedIn({ stored, pins }: WatchedTurn): Set<StoredMessage> {
  const at = new Map(stored.map((r, i) => [r.id, i]));
  const named = pins.flatMap(([first, last]) => stored.slice(at.get(first) ?? 0, (at.get(last) ?? -1) + 1));
  const bodies = new Set(named.flatMap((r) => r.bodyGroupId ?? []));
  return new Set([...named, ...stored.filter((r) => r.bodyGroupId !== undefined && bodies.has(r.bodyGroupId))]);
}

export class StoreView {
  readonly steps: Step[] = [];
  readonly calls: Call[] = [];
  readonly rows = new Map<string, StoredMessage>();
  readonly made = new Set<number>();
  readonly firstOwned = new Map<string, Step>();
  /** The windowed strategy's own reAnchorFraction. */
  reAnchor = NaN;
  private readonly memories = new Map<number, ReadonlySet<string>>();

  constructor(readonly store: { mode: string; budget: number; combinedRecall?: boolean; envelope?: boolean }) {}

  get now(): Step { return this.steps.at(-1)!; }

  folded({ memories }: { memories: Iterable<number> }): Set<string> {
    return new Set([...memories].flatMap((n) => [...this.memories.get(n) ?? []]));
  }

  kept(): Set<string> { return this.folded({ memories: this.now.turn.snapshot.summaries.map((s) => memoryIn(s.content)) }); }

  take(record: WatchedTurn, alarms: readonly Alarm[]): WatchedTurn {
    for (const row of record.stored) if (!this.rows.has(row.id)) this.rows.set(row.id, row);
    const turn = { ...record, stored: record.stored.map((row) => this.rows.get(row.id)!) };
    const { stored, snapshot } = turn;
    const units = unitsOf(stored);
    const calls = turn.compressionsThisTurn.map((call): Call => {
      const asked = askedPart(call);
      return { record: call, turn, all: read(call.inputMessages), askedSize: asked ? sizeOf(asked) : 0, ...(asked ? { asked: read(asked) } : {}) };
    });
    const step: Step = {
      turn, units, calls, alarms, pinned: pinnedIn(turn),
      unitOf: new Map(units.flatMap((u) => u.rows.map((r) => [r, u] as const))),
      owners: ownersIn(snapshot),
    };
    this.steps.push(step);
    this.calls.push(...calls);
    for (const id of step.owners.keys()) if (!this.firstOwned.has(id)) this.firstOwned.set(id, step);
    const texts = new Map(snapshot.summaries.map((s) => [s.id, s.content]));
    for (const { content, sourceIds } of snapshot.summaries) {
      const n = memoryIn(content);
      const call = this.calls[n - 1];
      this.made.add(n);
      if (this.memories.has(n) || !call) continue;
      const raw = stored.flatMap(partsOf).filter((p) => shownRaw(p, call.asked ?? call.all) === 'raw').map((p) => p.key);
      const shown = new Set([...raw, ...this.folded(call.all)]);
      // A memory holds only what its request showed: the chunk asked for, or for a merge what its sources held and the request still had.
      const merged = this.folded({ memories: sourceIds.map((id) => memoryIn(texts.get(id) ?? '')) });
      this.memories.set(n, call.asked ? new Set(raw) : new Set([...merged].filter((key) => shown.has(key))));
    }
    return turn;
  }
}

export interface Violation { tracker: string; kind: string; detail: string }
export type Invariant = (view: StoreView, last: boolean) => Violation[];

export const has = (row: StoredMessage | undefined, type: Part['type']): boolean => row !== undefined && partsOf(row).some((p) => p.type === type);
export const idsOf = (rows: readonly StoredMessage[]): string => rows.map((r) => r.id).join(',');
const isInBlocks = (row: StoredMessage): boolean => row.content.some((b) => b.type === 'tool_result' && Array.isArray(b.content));
export const withoutBlockResults = (row: StoredMessage): Part[] => (isInBlocks(row) ? [] : partsOf(row));

export const isFullChunk = (rows: readonly StoredMessage[], least = CHUNK_ROWS, size = CHUNK_TOKENS, counted = partsOf): boolean => rows.length >= least
  && rows.flatMap((row) => counted(row)).reduce((sum, p) => sum + (p.type === 'call' ? CALL_TOKENS : Math.ceil(p.text.length / 4)), 0) >= size;

export function startWithin(tokens: readonly number[], limit: number): number {
  let start = tokens.length;
  for (let sum = 0; start > 0 && (sum += tokens[start - 1]!) <= limit;) start--;
  return start;
}

export const inHead = ({ turn: { windows } }: Step, at: number): boolean => windows !== null && at >= windows.headStart && at < windows.headEnd;
export const wasInHead = (step: Step, row: StoredMessage | undefined): boolean => inHead(step, step.turn.stored.findIndex((r) => r === row));

// Whether `b` was stored before the recent window when the chunk of `a` was first seen.
export function wasReady(view: StoreView, a: StoredMessage, b: StoredMessage | undefined): boolean {
  const { turn } = view.firstOwned.get(a.id) ?? view.now;
  const at = turn.stored.findIndex((r) => r.id === b?.id);
  return at >= 0 && at < turn.windows!.recentStart;
}

export function leavesUnder(summaries: readonly SummarySnapshot[]): (id: string) => string[] {
  const byId = new Map(summaries.map((s) => [s.id, s]));
  const under = (id: string): string[] => byId.get(id)?.sourceIds.flatMap(under) ?? [id];
  return under;
}
