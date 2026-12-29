import type { StoredMessage } from '../../src/index.js';
import type { OverBudgetError, UncoveredDropError } from '../../src/index.js';
import type { StoreTopologyError } from '../../src/strategies/autobiographical.js';
import type { StrategySnapshot, Windows } from './strategy-runner.js';
import {
  CHUNK_TOKENS, has, idsOf, inHead, isFullChunk, leavesUnder, ownersIn, partsOf, read, RECENT_TOKENS, RESERVE, shownRaw, sizeOf, startWithin, wasInHead, wasReady,
  type Invariant, type Part, type Reading, type Shown, type Step, type StoreView, type Unit, type Violation,
} from './sweep-view.js';

const PAIR_TOKENS = 35;
const LOOK_AHEAD = 6;
const RE_ANCHOR = 0.5;
const sum = (tokens: readonly number[]): number => tokens.reduce((total, t) => total + t, 0);

interface Request extends Reading { by: string; windows: Windows | null; owners: ReadonlyMap<string, string> }

const isHeadEdge = ({ now }: StoreView, { windows }: Request, b: StoredMessage): boolean =>
  [windows!.headStart, windows!.headEnd].includes(now.turn.stored.indexOf(b));

const isEdge = (view: StoreView, request: Request, a: StoredMessage, b: StoredMessage): boolean =>
  view.now.pinned.has(a) !== view.now.pinned.has(b) || isHeadEdge(view, request, b) || request.owners.get(a.id) !== request.owners.get(b.id)
  || (request.by !== 'compile' && !request.owners.has(a.id) && view.steps.some((step) =>
    step.owners.has(b.id) && step.owners.get(a.id) !== step.owners.get(b.id) && (step.owners.has(a.id) || wasInHead(step, a))));

function causeOf(view: StoreView, request: Request, a: StoredMessage, b: StoredMessage | undefined): string {
  if (b && view.now.pinned.has(a) !== view.now.pinned.has(b)) return 'a pin covers only part of a call and its results';
  if (b && isHeadEdge(view, request, b)) return `the head window ends ${has(a, 'call') ? 'between a call and its results' : 'between the results of a call'}`;
  if (b?.bodyGroupId !== undefined && a.bodyGroupId === b.bodyGroupId) return 'a chunk closes between the shards of a call';
  if (view.store.mode.startsWith('knowledge') && !wasReady(view, a, b)) return 'a chunk closes while results of its last call are still to come';
  if (!has(a, 'result')) return `a chunk closes between a ${a.bodyGroupId ? 'sharded ' : ''}call and its results`;
  if (view.steps.some((step) => closedWhenFull(view, step, a, b))) return 'a chunk closes between the results of a call';
  const parted = view.steps.findIndex(({ owners }) => owners.get(a.id) !== owners.get(b?.id ?? ''));
  return view.steps.slice(Math.max(0, parted - 1), parted + 1).some((step) => wasInHead(step, a) !== wasInHead(step, b))
    ? 'the head window ends between the results of a call' : 'a half-empty chunk closes between the results of a call';
}

function closedWhenFull(view: StoreView, { turn: { snapshot } }: Step, a: StoredMessage, b: StoredMessage | undefined): boolean {
  const full = view.store.mode.startsWith('knowledge') ? [2, 1.5 * CHUNK_TOKENS] : [];
  return snapshot.chunks.some(({ messageIds }) => messageIds.includes(a.id) && !(b && messageIds.includes(b.id))
    && isFullChunk(messageIds.map((id) => view.rows.get(id)!), ...full));
}

interface Pieces { edges: Array<readonly [StoredMessage, StoredMessage]>; places: Shown[][]; isParted: (part: Part) => boolean }

function piecesOf({ rows: all }: Unit, show: (part: Part) => Shown, isCut: (a: StoredMessage, b: StoredMessage) => boolean): Pieces {
  const edges: Array<readonly [StoredMessage, StoredMessage]> = [];
  const pieces: StoredMessage[][] = [];
  all.forEach((row, i) => {
    const before = all[i - 1];
    if (before && !isCut(before, row)) return void pieces.at(-1)!.push(row);
    pieces.push([row]);
    if (before) edges.push([before, row]);
  });
  const pieceOf = new Map(pieces.flatMap((rows, i) => rows.flatMap(partsOf).map((p) => [`${p.type} ${p.id}`, i] as const)));
  const isParted = (p: Part): boolean => p.type !== 'text' && pieceOf.get(`call ${p.id}`) !== pieceOf.get(`result ${p.id}`);
  const places = pieces.map((rows) => {
    const own = rows.flatMap(partsOf);
    const whole = own.filter((p) => !isParted(p));
    return [...new Set((whole.length > 0 ? whole : own).map(show))];
  });
  return { edges, places, isParted };
}

function isLeftApart({ now: { turn: { stored, snapshot } } }: StoreView, unit: Unit, show: (part: Part) => Shown): boolean {
  const summary = snapshot.summaries.find((s) => s.level === 1 && unit.rows.every((r) => s.sourceIds.includes(r.id)));
  if (!summary || summary.sourceIds.every((id) => stored.some((r) => r.id === id))) return false;
  const chunkOf = (row: StoredMessage): unknown => snapshot.chunks.find((c) => c.messageIds.includes(row.id));
  const { edges, places } = piecesOf(unit, show, (a, b) => chunkOf(a) !== chunkOf(b));
  return edges.length > 0 && places.every((shown) => shown.length === 1 && shown[0] !== 'cut');
}

function isFarFromCall({ now: { turn: { compiled } } }: StoreView, { rows }: Unit, id: string): boolean {
  const { messages, provenance } = compiled!;
  const call = messages.findIndex((m) => m.content.some((b) => b.type === 'tool_use' && b.id === id));
  const row = rows.find((r) => partsOf(r).some((p) => p.type === 'result' && p.id === id));
  const bodiesAt = (at: number): string[] => {
    const sources = provenance!.messages[at];
    return sources?.kind === 'raw' ? sources.bodies.map((body) => body.messageId) : [];
  };
  const result = messages.findIndex((_, at) => row !== undefined && bodiesAt(at).includes(row.id));
  const inserted = bodiesAt(call + 1).length === 0 ? 1 : 0;
  return result - inserted > call + 1 + LOOK_AHEAD;
}

function brokenUnit(view: StoreView, request: Request, unit: Unit, show: (part: Part) => Shown): Violation[] {
  const { edges, places, isParted } = piecesOf(unit, show, (a, b) => isEdge(view, request, a, b));
  const parts = unit.rows.flatMap(partsOf);
  const as = (kind: string): Violation => ({ tracker: '#457', kind, detail: `${request.by}: ${parts.map((p) => `${p.key} ${show(p)}`).join(', ')}` });
  const allRaw = places.every((shown) => shown.length === 1 && shown[0] === 'raw');
  if (parts.some((p) => show(p) === 'cut') || places.some((shown) => shown.length > 1) || (allRaw && unit.waiting.size === 0 && parts.some((p) => show(p) !== 'raw'))) {
    const odd = parts.filter((p) => show(p) !== 'raw' && !(p.type === 'result' && request.by === 'compile' && request.stubbed.has(p.id) && isFarFromCall(view, unit, p.id)));
    if (edges.length > 0 && odd.length === 0) return [{ ...as('a result sent far from its call is replaced by a stub'), tracker: '#319' }];
    if (isLeftApart(view, unit, show)) return [as('a summary lost a message, and a call it covers is sent apart from its results')];
    const lost = unit.rows[0]!.bodyGroupId !== undefined && parts.every((p) => (p.type === 'text') === (show(p) === 'raw'));
    return [as(lost ? 'a call stored in shards is sent as text alone' : 'a call and its results are cut where nothing ends')];
  }
  const partedAndLost = parts.some((p) => isParted(p) && show(p) === 'absent');
  const broken = edges.filter((_, i) => places[i]![0] !== places[i + 1]![0] || (places[i]![0] === 'folded' && partedAndLost))
    .map(([a, b]) => causeOf(view, request, a, b));
  if (unit.waiting.size > 0 && places.at(-1)![0] !== 'absent') broken.push(causeOf(view, request, unit.rows.at(-1)!, undefined));
  return broken.map(as);
}

function foldingRequest(view: StoreView, request: Request): Violation[] {
  const { turn: { stored }, units, unitOf } = view.now;
  const folded = view.folded(request);
  const seen = new Map<Part, Shown>();
  const show = (part: Part): Shown => {
    let shown = seen.get(part);
    if (!shown) {
      shown = shownRaw(part, request);
      if (shown === 'absent' && folded.has(part.key)) shown = 'folded';
      seen.set(part, shown);
    }
    return shown;
  };
  const compiled = request.by === 'compile';
  const lost = stored.filter((r) => {
    const parts = unitOf.has(r) ? unitOf.get(r)!.rows.flatMap(partsOf) : partsOf(r);
    return (compiled && (parts.every((p) => show(p) === 'absent') || partsOf(r).some((p) => p.type === 'text' && show(p) === 'absent'))) || (!unitOf.has(r) && parts.some((p) => show(p) === 'cut'));
  });
  return [
    ...(lost.length > 0 ? [{ tracker: '#457', kind: 'a message is left out or cut', detail: `${request.by}: ${idsOf(lost)}` }] : []),
    ...(request.twice.length > 0 ? [{ tracker: '#457', kind: 'a memory is sent twice in one request', detail: `${request.by}: kept-${request.twice.join(', kept-')}` }] : []),
    ...units.flatMap((unit) => brokenUnit(view, request, unit, show)),
  ];
}

function whereCutsStart({ store, now, steps }: StoreView): number {
  const room = store.budget - RESERVE;
  if (store.mode === 'passthrough') return startWithin(now.turn.storedTokens, room);
  let anchor = 0;
  let start = 0;
  for (const { turn: { callOpen, stored, storedTokens } } of steps) {
    if (callOpen) continue;
    start = stored.filter((r) => r.sequence < anchor).length;
    if (sum(storedTokens.slice(start)) <= room) continue;
    start = Math.min(startWithin(storedTokens, room * RE_ANCHOR), stored.length - 1);
    anchor = stored[start]!.sequence;
  }
  return start;
}

function windowRequest(view: StoreView, request: Request): Violation[] {
  const { turn: { stored, storedTokens }, unitOf } = view.now;
  if (stored.length === 0) return [];
  const start = stored.findIndex((r) => partsOf(r).some((p) => shownRaw(p, request) !== 'absent'));
  if (start < 0) {
    const isGone = view.store.mode !== 'passthrough' && whereCutsStart(view) === stored.length;
    return [{ tracker: '#457', kind: isGone ? 'nothing is sent once every message of the window is removed' : 'nothing is sent', detail: `stored: ${idsOf(stored)}` }];
  }
  const firstOf = (at: number): number => stored.indexOf(unitOf.get(stored[at]!)?.rows[0] ?? stored[at]!);
  const lost = stored.slice(start).filter((r) => partsOf(r).some((p) => shownRaw(p, request) !== 'raw'));
  const fits = view.store.mode === 'passthrough' && start > 0 && sum(storedTokens.slice(firstOf(start - 1))) <= view.store.budget - RESERVE;
  const as = (kind: string, detail: string): Violation => ({ tracker: '#457', kind, detail: `compile: starts at ${stored[start]?.id}; ${detail}` });
  return [
    ...(firstOf(start) < start ? [as(`${start === whereCutsStart(view) ? 'a budget cut starts the window' : 'the window starts'} inside a call and its results`, `call ${stored[firstOf(start)]!.id}`)] : []),
    ...(lost.length > 0 ? [as('a message is left out or cut', idsOf(lost))] : []),
    ...(fits ? [as('messages that fit are left out', idsOf(stored.slice(firstOf(start - 1), start)))] : []),
  ];
}

function leastTokens(view: StoreView, tailStart: number): number {
  const { turn: { stored, storedTokens, snapshot }, pinned } = view.now;
  const kept = view.kept();
  const loose = new Set(snapshot.chunks.filter((c) => !c.compressed).flatMap((c) => c.messageIds));
  const raw = new Set(stored.filter((r, i) => i >= tailStart || inHead(view.now, i) || pinned.has(r) || loose.has(r.id) || !partsOf(r).some((p) => kept.has(p.key))).map((r) => r.id));
  const tokens = new Map(stored.map((r, i) => [r.id, storedTokens[i]!]));
  const summaries = new Map(snapshot.summaries.map((s) => [s.id, s]));
  const under = leavesUnder(snapshot.summaries);
  const cost = (id: string): number => {
    const summary = summaries.get(id);
    if (!summary) return tokens.get(id) ?? 0;
    const own = sizeOf(summary.content) + PAIR_TOKENS;
    if (!under(id).some((row) => raw.has(row))) return own;
    const isSentBeside = summary.level === 1 && (view.store.mode.endsWith('hierarchical') || summary.sourceIds.some((s) => loose.has(s)));
    return summary.sourceIds.reduce((sum, s) => sum + cost(s), isSentBeside ? own : 0);
  };
  const roots = snapshot.summaries.filter((s) => !s.parentId).map((s) => s.id);
  const covered = new Set(roots.flatMap(under));
  return [...roots, ...[...raw].filter((id) => !covered.has(id))].reduce((sum, id) => sum + cost(id), 0);
}

const everRaw = (view: StoreView, row: StoredMessage): boolean => view.steps.some((step) => step.pinned.has(row) || wasInHead(step, row));

const REJECTED = 'the next open rejects the store';
const KEPT_RAW = `a pin or the head window keeps part of a merged summary raw, and ${REJECTED}`;
const SHRUNK = `a merged summary lost a message, and ${REJECTED}`;

export function rejectedStore(view: StoreView, { message, violations }: StoreTopologyError, opened: StrategySnapshot, opensWithHead: boolean): Violation {
  const { stored, snapshot, windows } = view.now.turn;
  const isStored = new Set(stored.map((r) => r.id));
  const isRaw = (id: string): boolean => everRaw(view, view.rows.get(id)!) || (opensWithHead && stored[windows!.headStart]?.id === id);
  const l1Of = new Map(snapshot.summaries.filter((s) => s.level === 1).flatMap((s) => s.sourceIds.map((id) => [id, s.sourceIds] as const)));
  const linked = new Set(opened.chunks.flatMap((c) => c.summaryId ?? []));
  const live = opened.summaries.filter((s) => s.level > 1 || linked.size === 0 || linked.has(s.id));
  const chunked = new Set([...opened.chunks.flatMap((c) => c.messageIds), ...live.flatMap((s) => (s.level === 1 ? s.sourceIds : []))]);
  const kinds = violations.flatMap(({ id, span, holes, holeSample, holeOwners }) => {
    const owned = new Set(leavesUnder(snapshot.summaries)(id));
    const whyHole = (hole: string): string => {
      const l1 = owned.has(hole) ? l1Of.get(hole)! : [hole];
      return l1.some(isRaw) ? KEPT_RAW : l1.some((row) => !isStored.has(row)) ? SHRUNK : REJECTED;
    };
    const ids = stored.map((r) => r.id);
    const covered = new Set(leavesUnder(live)(id));
    const actual = ids.slice(ids.indexOf(span.first), ids.indexOf(span.last) + 1).filter((row) => chunked.has(row) && !covered.has(row));
    const isExact = actual.length === holes && holeSample.every((row) => actual.includes(row));
    return holeOwners.length > 0 || !isExact ? [REJECTED] : actual.map(whyHole);
  });
  return { tracker: '#460', kind: [REJECTED, SHRUNK, KEPT_RAW].find((kind) => kinds.includes(kind))!, detail: message };
}

function spanOf(view: StoreView, id: string): { rows: Set<string>; first: number; last: number } {
  const { stored, snapshot } = view.now.turn;
  const rows = new Set(leavesUnder(snapshot.summaries)(id));
  const at = stored.flatMap((r, i) => (rows.has(r.id) ? [i] : []));
  return { rows, first: at[0] ?? 0, last: at.at(-1) ?? -1 };
}

function goesOverRawRows(view: StoreView, id: string): boolean {
  const { rows, first, last } = spanOf(view, id);
  const gap = view.now.turn.stored.slice(first, last + 1).filter((r) => !rows.has(r.id));
  return gap.length > 0 && gap.every((r) => everRaw(view, r));
}

function hasHeadInside(view: StoreView, id: string): boolean {
  const { first, last } = spanOf(view, id);
  const { headStart, headEnd } = view.now.turn.windows!;
  return first < headStart && headStart < headEnd && headEnd <= last;
}

function refusedCompile(view: StoreView): Violation[] {
  const { turn: { compileThrew, compileError, stored, storedTokens, windows }, unitOf } = view.now;
  if (compileError === undefined) return [];
  const { name, issues } = (compileThrew ?? {}) as { name?: string; issues?: Array<{ code: string; summaryIds: string[] }> };
  const as = (kind: string): Violation[] => [{ tracker: '#457', kind, detail: compileError }];
  if (name === 'CanonicalForestError') {
    const causes = issues!.map(({ code, summaryIds }) => code !== 'non-contiguous-ownership' ? 'a compile is refused over the summary tree' : summaryIds.some((id) => goesOverRawRows(view, id)) ? 'a chunk goes over messages that a pin or the head window keeps raw, and every compile is refused'
      : summaryIds.some((id) => hasHeadInside(view, id)) ? 'the head window starts inside a summary, and every compile is refused' : 'a compile is refused over the summary tree');
    return [...new Set(causes)].flatMap(as);
  }
  if (name !== 'OverBudgetError' && name !== 'UncoveredDropError') return as(`a compile fails: ${name ?? 'the request is malformed'}`);
  const room = view.store.budget - RESERVE;
  if (!windows) {
    const newest = stored.indexOf(unitOf.get(stored.at(-1)!)?.rows[0] ?? stored.at(-1)!);
    return sum(storedTokens.slice(newest)) > room ? [] : as('a compile is refused though its newest message, or call with its results, fits');
  }
  const start = startWithin(storedTokens, RECENT_TOKENS);
  if (leastTokens(view, Math.min(start, windows.recentStart)) > room) return [];
  const error = compileThrew as OverBudgetError | UncoveredDropError;
  const tail = Math.max(windows.recentStart, windows.headEnd);
  const isResult = (r: StoredMessage | undefined): boolean => has(r, 'result');
  const leading = stored.slice(tail).findIndex((r) => !isResult(r));
  const cutResults = stored.slice(tail, leading < 0 ? undefined : tail + leading);
  const isOver = 'actual' in error ? error.actual > error.budget : error.droppedIds.some((id) => !cutResults.some((r) => r.id === id));
  if (!isOver && cutResults.length > 0 && (windows.headEnd > windows.recentStart || (tail === start - 1 && isResult(stored[start])))) {
    return as('a compile is refused because its recent window starts among the results of a call');
  }
  const kept = view.kept();
  return as(!isOver && start === stored.length && partsOf(stored.at(-1)!).some((p) => kept.has(p.key))
    ? 'a compile is refused because its newest message, larger than the recent window, is folded' : 'a compile is refused though it fits');
}

export const requestsKeepUnitsWhole: Invariant = (view) => {
  const { turn: { windows, compiled, compileError, rawRequest }, owners, calls } = view.now;
  const sent = compiled && compileError === undefined ? [{ by: 'compile', windows, owners, ...read((rawRequest as { messages: unknown[] }).messages) }] : [];
  const requests = [...sent, ...calls.map(({ all, record }) => ({ by: `call ${record.callIndex}`, windows: record.windows, owners: ownersIn(record.snapshot), ...all }))];
  return [...refusedCompile(view), ...requests.flatMap((request) => (windows ? foldingRequest : windowRequest)(view, request))];
};
