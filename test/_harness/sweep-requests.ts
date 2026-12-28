import type { StoredMessage } from '../../src/index.js';
import type { StoreTopologyError } from '../../src/strategies/autobiographical.js';
import type { Windows } from './strategy-runner.js';
import {
  has, idsOf, inHead, isFullChunk, leavesUnder, ownersIn, partsOf, read, RECENT_TOKENS, RESERVE, shownRaw, sizeOf, wasInHead, wasReady,
  type Invariant, type Part, type Reading, type Shown, type StoreView, type Unit, type Violation,
} from './sweep-view.js';

const PAIR_TOKENS = 35;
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
  if ((view.store.mode.startsWith('knowledge') && view.firstOwned.has(a.id)) || view.steps.some(({ owners }) => closedWhenFull(view, owners, a, b))) return 'a chunk closes between the results of a call';
  return view.steps.some((step) => wasInHead(step, a) !== wasInHead(step, b))
    ? 'the head window ends between the results of a call' : 'a half-empty chunk closes between the results of a call';
}

function closedWhenFull(view: StoreView, owners: ReadonlyMap<string, string>, a: StoredMessage, b: StoredMessage | undefined): boolean {
  const owner = owners.get(a.id);
  if (owner === undefined || (b && owners.get(b.id) === owner)) return false;
  const chunk = [...view.rows.values()].filter((r) => owners.get(r.id) === owner);
  return isFullChunk(chunk);
}

function isLeftApart({ now: { turn: { stored, snapshot } } }: StoreView, { rows }: Unit): boolean {
  const summary = snapshot.summaries.find((s) => s.level === 1 && rows.every((r) => s.sourceIds.includes(r.id)));
  const chunks = new Set(rows.map((r) => snapshot.chunks.find((c) => c.messageIds.includes(r.id))));
  return chunks.size > 1 && summary !== undefined && summary.sourceIds.some((id) => !stored.some((r) => r.id === id));
}

function brokenUnit(view: StoreView, request: Request, unit: Unit, show: (part: Part) => Shown): Violation[] {
  const edges: Array<readonly [StoredMessage, StoredMessage]> = [];
  const pieces: StoredMessage[][] = [];
  unit.rows.forEach((row, i) => {
    const before = unit.rows[i - 1];
    if (before && !isEdge(view, request, before, row)) return void pieces.at(-1)!.push(row);
    pieces.push([row]);
    if (before) edges.push([before, row]);
  });
  const parts = unit.rows.flatMap(partsOf);
  const pieceOf = new Map(pieces.flatMap((rows, i) => rows.flatMap(partsOf).map((p) => [`${p.type} ${p.id}`, i] as const)));
  const isParted = (p: Part): boolean => p.type !== 'text' && pieceOf.get(`call ${p.id}`) !== pieceOf.get(`result ${p.id}`);
  const as = (kind: string): Violation => ({ tracker: '#457', kind, detail: `${request.by}: ${parts.map((p) => `${p.key} ${show(p)}`).join(', ')}` });
  const places = pieces.map((rows) => {
    const own = rows.flatMap(partsOf);
    const whole = own.filter((p) => !isParted(p));
    return [...new Set((whole.length > 0 ? whole : own).map(show))];
  });
  const allRaw = places.every((shown) => shown.length === 1 && shown[0] === 'raw');
  if (parts.some((p) => show(p) === 'cut') || places.some((shown) => shown.length > 1) || (allRaw && unit.waiting.size === 0 && parts.some((p) => show(p) !== 'raw'))) {
    const odd = parts.filter((p) => show(p) !== 'raw' && !(p.type === 'result' && request.stubbed.has(p.id)));
    if (edges.length > 0 && odd.length === 0) return [{ ...as('a result sent far from its call is replaced by a stub'), tracker: '#319' }];
    if (isLeftApart(view, unit)) return [as('a summary lost a message, and a call it covers is sent apart from its results')];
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
    return (compiled && parts.every((p) => show(p) === 'absent')) || (!unitOf.has(r) && parts.some((p) => show(p) === 'cut'));
  });
  return [
    ...(lost.length > 0 ? [{ tracker: '#457', kind: 'a message is left out or cut', detail: `${request.by}: ${idsOf(lost)}` }] : []),
    ...units.flatMap((unit) => brokenUnit(view, request, unit, show)),
  ];
}

function windowRequest(view: StoreView, request: Request): Violation[] {
  const { turn: { stored, storedTokens }, unitOf } = view.now;
  if (stored.length === 0) return [];
  const start = stored.findIndex((r) => partsOf(r).some((p) => shownRaw(p, request) !== 'absent'));
  if (start < 0) {
    const before = [...view.steps].reverse().find(({ turn }) => turn.compiled && turn !== view.now.turn)?.turn;
    const sent = before && read((before.rawRequest as { messages: unknown[] }).messages);
    const isGone = sent !== undefined && !stored.some((r) => partsOf(r).some((p) => shownRaw(p, sent) !== 'absent'));
    return [{ tracker: '#457', kind: isGone ? 'nothing is sent once every message of the window is removed' : 'nothing is sent', detail: `stored: ${idsOf(stored)}` }];
  }
  const cut = unitOf.get(stored[start]!);
  const isCut = cut !== undefined && cut.rows[0] !== stored[start];
  const lost = stored.slice(start).filter((r) => !(isCut && cut.rows.includes(r)) && partsOf(r).some((p) => shownRaw(p, request) !== 'raw'));
  const firstOf = (at: number): number => stored.indexOf(unitOf.get(stored[at]!)?.rows[0] ?? stored[at]!);
  const fits = view.store.mode === 'passthrough' && start > 0 && sum(storedTokens.slice(firstOf(start - 1))) <= view.store.budget - RESERVE;
  const as = (kind: string, detail: string): Violation => ({ tracker: '#457', kind, detail: `compile: starts at ${stored[start]?.id}; ${detail}` });
  return [
    ...(isCut ? [as('the window starts inside a call and its results', `call ${cut.rows[0]!.id}`)] : []),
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

export function rejectedStore(view: StoreView, { message, violations }: StoreTopologyError, opensWithHead: boolean): Violation {
  const { stored, snapshot, windows } = view.now.turn;
  const at = (id: string): number => stored.findIndex((r) => r.id === id);
  const isRaw = (id: string): boolean => everRaw(view, view.rows.get(id)!) || (opensWithHead && at(id) === windows!.headStart);
  const under = (test: (id: string) => boolean): Set<string> =>
    new Set(snapshot.summaries.filter((s) => s.level === 1 && s.sourceIds.some(test)).flatMap((s) => s.sourceIds));
  const [partlyRaw, shrunk] = [under(isRaw), under((id) => at(id) < 0)];
  const holesFrom = (cause: (row: StoredMessage) => boolean): boolean => violations.every(({ span, holes, holeOwners }) =>
    holeOwners.length === 0 && stored.slice(at(span.first), at(span.last) + 1).filter(cause).length >= holes);
  const kind = holesFrom((r) => partlyRaw.has(r.id) || isRaw(r.id)) ? 'a pin or the head window keeps part of a merged summary raw, and the next open rejects the store'
    : holesFrom((r) => partlyRaw.has(r.id) || isRaw(r.id) || shrunk.has(r.id)) ? 'a merged summary lost a message, and the next open rejects the store'
      : 'the next open rejects the store';
  return { tracker: '#460', kind, detail: message };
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
  const { name, issues } = (compileThrew ?? {}) as { name?: string; issues?: Array<{ summaryIds: string[] }> };
  const as = (kind: string): Violation[] => [{ tracker: '#457', kind, detail: compileError }];
  if (name === 'CanonicalForestError') {
    const causes = issues!.map(({ summaryIds }) => summaryIds.some((id) => goesOverRawRows(view, id)) ? 'a chunk goes over messages that a pin or the head window keeps raw, and every compile is refused'
      : summaryIds.some((id) => hasHeadInside(view, id)) ? 'the head window starts inside a summary, and every compile is refused' : 'a compile is refused over the summary tree');
    return [...new Set(causes)].flatMap(as);
  }
  if (name !== 'OverBudgetError' && name !== 'UncoveredDropError') return as(`a compile fails: ${name ?? 'the request is malformed'}`);
  const room = view.store.budget - RESERVE;
  if (!windows) {
    const newest = stored.indexOf(unitOf.get(stored.at(-1)!)?.rows[0] ?? stored.at(-1)!);
    return sum(storedTokens.slice(newest)) > room ? [] : as('a compile is refused though its newest message, or call with its results, fits');
  }
  let start = stored.length;
  for (let tokens = 0; start > 0 && (tokens += storedTokens[start - 1]!) <= RECENT_TOKENS;) start--;
  if (leastTokens(view, Math.min(start, windows.recentStart)) > room) return [];
  const amongResults = (at: number): boolean => has(stored[at], 'result') && has(stored[at - 1], 'result');
  if (windows.headEnd > windows.recentStart ? has(stored[windows.headEnd], 'result') : windows.recentStart === start - 1 && amongResults(start)) {
    return as('a compile is refused because its recent window starts among the results of a call');
  }
  const kept = view.kept();
  return as(start === stored.length && partsOf(stored.at(-1)!).some((p) => kept.has(p.key))
    ? 'a compile is refused because its newest message, larger than the recent window, is folded' : 'a compile is refused though it fits');
}

export const requestsKeepUnitsWhole: Invariant = (view) => {
  const { turn: { windows, compiled, compileError, rawRequest }, owners, calls } = view.now;
  const sent = compiled && compileError === undefined ? [{ by: 'compile', windows, owners, ...read((rawRequest as { messages: unknown[] }).messages) }] : [];
  const requests = [...sent, ...calls.map(({ all, record }) => ({ by: `call ${record.callIndex}`, windows: record.windows, owners: ownersIn(record.snapshot), ...all }))];
  return [...refusedCompile(view), ...requests.flatMap((request) => (windows ? foldingRequest : windowRequest)(view, request))];
};
