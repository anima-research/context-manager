import type { StoredMessage } from '../../src/index.js';
import type { WatchedTurn } from './strategy-runner.js';
import {
  has, idsOf, inHead, isFullChunk, isRefusable, leavesUnder, memoryIn, ownersIn, partsOf, RECENT_TOKENS, shownRaw, sizeOf, SUMMARIZER_LIMIT, wasInHead, wasReady, withoutBlockResults,
  type Alarm, type Call, type Invariant, type Step, type StoreView, type Violation,
} from './sweep-view.js';

// checkMergeThreshold in src/strategies/autobiographical.ts merges up to L3; higher levels, which only the adaptive modes have, aren't judged.
const TOP_LEVEL = 3;
const UNFINISHED = 'it overlaps the summary of an unfinished call';

function whyRefused(view: StoreView, { record, turn, all, asked }: Call): string {
  const { now } = view;
  const from = asked ? turn.stored.findIndex((r) => partsOf(r).some((p) => shownRaw(p, asked) === 'raw')) : turn.stored.length;
  const before = new Set(turn.stored.slice(0, from).map((r) => r.id));
  const isPinnedBefore = (r: StoredMessage): boolean => now.pinned.has(r) && before.has(r.id);
  const history = turn.stored.filter((r) => partsOf(r).some((p) => shownRaw(p, all) === 'raw' && !(asked && shownRaw(p, asked) === 'raw')));
  const size = sizeOf(record.inputMessages);
  if (size > SUMMARIZER_LIMIT) {
    const isTooLongFor = (test: (row: StoredMessage) => boolean): boolean =>
      size - history.filter(test).reduce((sum, r) => sum + sizeOf(r.content), 0) <= SUMMARIZER_LIMIT;
    // #332: pinned messages go into every request, whatever they cost.
    if (isTooLongFor(isPinnedBefore)) return 'its request is too long with the pinned messages in it';
    // #456: so does the head window.
    if (isTooLongFor((r) => wasInHead(now, r))) return 'its request is too long with the head window in it';
    // #303: a chunk that can't be compressed is raw in every later request.
    return `its request is too long${isTooLongFor((r) => isInOverlappingChunk(view, turn, r)) ? ' with a chunk in it that overlaps the summary of an unfinished call' : ''}`;
  }
  if (!record.refused) return 'it was answered, and nothing was kept';
  // #456: a summary with refused text is recalled in later requests. Once a merge record holds it, it must be left out (#553).
  const last = view.steps[turn.turnIndex - 1]?.turn.snapshot;
  const under = leavesUnder(turn.snapshot.summaries);
  const memory = turn.snapshot.summaries.find((s) => isRefusable(s.content) && all.memories.has(memoryIn(s.content)) && under(s.id).some((id) => before.has(id)));
  if (memory) return `its request recalls a refused summary${last?.heldMerges.some((held) => held.includes(memory.id)) ? ' that a merge record holds' : ''}`;
  const refused = history.find((r) => isRefusable(r.content));
  if (!refused) return 'its request was refused for nothing in it';
  // The request changed, so the chunk must be tried again.
  if (!now.turn.stored.includes(refused)) return 'the refused message in its request is gone, and it is not tried again';
  // #456, for a refused message in the parts every request carries.
  if (isPinnedBefore(refused)) return 'its request carries a refused message under a pin';
  const isLoose = !now.turn.snapshot.chunks.some((c) => c.messageIds.includes(refused.id));
  if (wasInHead(now, refused) || (isLoose && view.steps.some((earlier) => wasInHead(earlier, refused)))) return 'its request carries a refused message in the head window';
  if (isLoose) return 'its request carries a refused message that no chunk holds';
  return `its request carries a refused chunk${isInOverlappingChunk(view, turn, refused) ? ' that overlaps the summary of an unfinished call' : ''}`;
}

function isInOverlappingChunk(view: StoreView, turn: WatchedTurn, row: StoredMessage): boolean {
  const chunk = turn.snapshot.chunks.find((c) => c.messageIds.includes(row.id));
  return chunk !== undefined && overlap(view, chunk.messageIds.map((id) => view.rows.get(id)!)) === UNFINISHED;
}

// #303: the rest of a unit whose chunk closed too early is in a chunk with later messages, and the overlap guard in compressChunk refuses that chunk for good.
function overlap(view: StoreView, rows: readonly StoredMessage[], owners = view.now.owners): string | undefined {
  const { unitOf } = view.now;
  const owned = rows.map((r) => (owners.get(r.id)?.startsWith('L') ? owners.get(r.id) : undefined));
  const at = owned.findIndex((owner, i) => owner !== undefined && i + 1 < rows.length && owned[i + 1] !== owner);
  if (at < 0) return undefined;
  const [a, b] = [rows[at]!, rows[at + 1]!];
  return view.store.mode.startsWith('knowledge') && unitOf.get(a) !== undefined && unitOf.get(a) === unitOf.get(b) && !wasReady(view, a, b)
    ? UNFINISHED : 'it overlaps a summary';
}

function stuckChunks(view: StoreView, kept: ReadonlySet<string>): Violation[] {
  const { turn, unitOf, owners } = view.now;
  const stored = new Set(turn.stored);
  const isKept = (r: StoredMessage): boolean => partsOf(r).some((p) => kept.has(p.key));
  return turn.idleBeforeCompile!.chunks.flatMap(({ messageIds, compressed }) => {
    const rows = messageIds.flatMap((id) => view.rows.get(id) ?? []).filter((r) => stored.has(r));
    const lacking = rows.filter((r) => {
      const call = unitOf.get(r)?.rows[0];
      // A result without its call is no loss of the chunk: requestsKeepUnitsWhole judges the cut.
      const isParted = has(r, 'result') && call !== undefined && (!rows.includes(call) || owners.get(call.id) !== owners.get(r.id));
      return !isParted && !isKept(r);
    });
    if (lacking.length === 0) return [];
    const as = (kind: string): Violation[] => [{ tracker: '#456', kind, detail: `messages ${idsOf(rows)}` }];
    if (compressed) return as('a chunk counts as compressed, and no memory holds it');
    const overlaps = overlap(view, rows);
    if (overlaps) return as(`a chunk stays raw: ${overlaps}`);
    const call = view.calls.filter(({ asked }) => asked && rows.some((r) => partsOf(r).some((p) => shownRaw(p, asked) === 'raw'))).at(-1);
    if (!call) return as('a chunk stays raw: it was never asked for');
    // Size comes first, as in the summarizer: a chunk too large for it is never read, so never refused.
    if (call.askedSize > SUMMARIZER_LIMIT) {
      return as(`a chunk stays raw: ${rows.some((r) => sizeOf(r.content) > SUMMARIZER_LIMIT) ? 'one message in it' : 'the whole of it, but no message alone,'} is too large for the summarizer`);
    }
    // The one excuse: the summarizer refuses the chunk itself. A request over its limit fails before that (record.refused).
    if (call.record.refused && (isRefusable(call.asked!.text) || isRefusable([...call.asked!.answered.values()]))) return [];
    return as(`a chunk stays raw: ${whyRefused(view, call)}`);
  });
}

function unchunked(view: StoreView): Violation[] {
  const { turn: { stored, storedTokens, idleBeforeCompile }, unitOf, pinned } = view.now;
  const owned = new Set(idleBeforeCompile!.chunks.flatMap((c) => c.messageIds));
  // As getUnheldRecentWindowStart, but one message more, and a whole unit: an old message is one before both.
  let recent = stored.length;
  for (let sum = 0; recent > 0 && sum <= RECENT_TOKENS;) sum += storedTokens[--recent]!;
  const unit = unitOf.get(stored[recent]!);
  if (unit) recent = stored.indexOf(unit.rows[0]!);
  let run: StoredMessage[] = [];
  for (const [i, row] of stored.slice(0, recent).entries()) {
    run = owned.has(row.id) || pinned.has(row) || inHead(view.now, i) ? [] : [...run, row];
    if (isFullChunk(run) && !has(row, 'call')) {
      const isCounted = isFullChunk(run, undefined, undefined, withoutBlockResults);
      return [{ tracker: '#456', kind: `old messages are in no chunk${isCounted ? '' : ': the text of a result given in blocks is not counted'}`, detail: `messages ${idsOf(run)}` }];
    }
  }
  return [];
}

function heldMerges(view: StoreView): Violation[] {
  const { turn: { idleBeforeCompile, stored } } = view.now;
  const summaries = new Map(idleBeforeCompile!.summaries.map((s) => [s.id, s]));
  const isStored = new Set(stored.map((r) => r.id));
  const under = leavesUnder(idleBeforeCompile!.summaries);
  return idleBeforeCompile!.heldMerges.flatMap((held) => {
    const sources = held.flatMap((id) => summaries.get(id) ?? []);
    const sent = sources.flatMap((s) => (s.level === 1 ? [] : s.sourceIds.map((id) => summaries.get(id)?.content ?? '')));
    // Excused: refused text in what the merge sends, or a source that lost a message, whose merge is held on purpose.
    if (sources.length < held.length || isRefusable(sent)) return [];
    const rows = new Set(held.flatMap(under));
    if ([...rows].some((id) => !isStored.has(id))) return [];
    const parts = [...view.folded({ memories: sources.map((s) => memoryIn(s.content)) })];
    const byKey = new Map(stored.flatMap(partsOf).map((p) => [p.key, p]));
    const end = Math.max(...stored.map((r, i) => (rows.has(r.id) ? i : -1)));
    const later = stored.slice(end + 1).flatMap(partsOf);
    const call = view.calls.filter(({ record, asked, all }) => {
      if (view.made.has(record.callIndex)) return false;
      const folded = view.folded(all);
      const isIn = (part: (typeof later)[number]): boolean => folded.has(part.key) || shownRaw(part, all) === 'raw';
      return !asked && !later.some(isIn) && parts.every((key) => !byKey.has(key) || isIn(byKey.get(key)!));
    }).at(-1);
    if (call && sources.some((s) => isRefusable(s.content) && call.all.memories.has(memoryIn(s.content)))) return [];
    return [{ tracker: '#456', kind: `a merge is held: ${call ? whyRefused(view, call) : 'it was never asked for'}`, detail: held.join(',') }];
  });
}

function unmerged(view: StoreView): Violation[] {
  const { stored, idleBeforeCompile } = view.now.turn;
  const { summaries, heldMerges: held } = idleBeforeCompile!;
  const at = new Map(stored.map((r, i) => [r.id, i]));
  const under = leavesUnder(summaries);
  // Summaries that no merge took, over messages without a gap; mergeThreshold is 2, so of three side by side two must merge.
  const free = summaries.filter((s) => !s.parentId && s.level < TOP_LEVEL && !held.flat().includes(s.id)).map(({ id, level }) => {
    const rows = under(id).map((row) => at.get(row) ?? NaN);
    return { id, level, first: Math.min(...rows), last: Math.max(...rows), count: rows.length };
  }).filter(({ first, last, count }) => last - first + 1 === count).sort((a, b) => a.first - b.first);
  const isNext = (i: number): boolean => free[i + 1]?.level === free[i]!.level && free[i + 1]!.first === free[i]!.last + 1;
  return free.flatMap(({ id }, i) => (i + 2 < free.length && isNext(i) && isNext(i + 1)
    ? [{ tracker: '#456', kind: 'summaries side by side are never merged', detail: `from ${id}` }] : []));
}

export function alarms(view: StoreView, raised: readonly Alarm[]): Violation[] {
  return raised.map(({ line, snapshot }) => {
    const covered = line.match(/OVERLAP GUARD.*\(first: ([^)]+)\)/s)?.[1];
    if (covered === undefined) return { tracker: '#461', kind: 'a strategy fails when it is told of a change', detail: line };
    const chunk = snapshot.chunks.find((c) => !c.compressed && c.messageIds.includes(covered));
    const why = chunk && overlap(view, chunk.messageIds.map((id) => view.rows.get(id)!), ownersIn(snapshot));
    return { tracker: '#456', kind: `the overlap guard fires: ${why ?? 'the sweep sees no overlap'}`, detail: line };
  });
}

const stuckAt = new WeakMap<Step, Violation[]>();

export const everyLaterChunkCompresses: Invariant = (view, last) => {
  const { turn, calls } = view.now;
  if (turn.drainCutOff) return [{ tracker: '#456', kind: 'the lane never goes idle', detail: 'its queue keeps changing, with calls to spare' }];
  if (last && !turn.idleBeforeCompile) return [{ tracker: '#456', kind: 'the lane never goes idle', detail: 'calls to spare, and more to make' }];
  if (last && calls.length > 0) return [{ tracker: '#456', kind: 'the lane still makes calls after the drain', detail: `calls ${calls.map(({ record }) => record.callIndex).join(',')}` }];
  if (!turn.idleBeforeCompile || !turn.windows) return [];
  const stuck = [...stuckChunks(view, view.kept()), ...unchunked(view), ...heldMerges(view), ...unmerged(view)];
  stuckAt.set(view.now, stuck);
  if (calls.length > 0) return [];
  // The compile can queue work after the lane went idle, so only what stands for two idle steps counts.
  const earlier = new Set((stuckAt.get(view.steps.at(-2)!) ?? []).map(({ kind, detail }) => `${kind} ${detail}`));
  return stuck.filter(({ kind, detail }) => earlier.has(`${kind} ${detail}`));
};
