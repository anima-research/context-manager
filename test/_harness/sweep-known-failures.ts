import type { SweepOp, SweepStore } from './sweep.js';

export interface KnownFailure {
  issue: string;
  kind: string;
  modes: RegExp;
  avoided?: boolean;
  shownBy: SweepStore;
}

type Mark = 'refused' | 'refused once recalled';
export const say = (tokens: number, mark?: Mark): SweepOp => ({ op: 'say', tokens, ...(mark ? { mark } : {}) });
const together = (calls: number, tokens: number, text: number): SweepOp => ({ op: 'round', calls, apart: false, tokens, text });
const apart = (calls: number, tokens: number, text: number): SweepOp => ({ op: 'round', calls, apart: true, tokens, text });
const pin = (back: number): SweepOp => ({ op: 'pin', back });
const pinHalf = (back: number): SweepOp => ({ op: 'pin', back, alone: true });
const remove = (back: number): SweepOp => ({ op: 'remove', back });
const reopen = (head?: number): SweepOp => ({ op: 'reopen', ...(head === undefined ? {} : { head }) });
const image = (tokens: number, from?: 'a URL' | 'a Responses item'): SweepOp => ({ op: 'image', tokens, ...(from ? { from } : {}) });
export const pdf = (text?: number): SweepOp => ({ op: 'file', type: 'document', bytes: 3_000, ...(text === undefined ? {} : { text }) });
const newTopic: SweepOp = { op: 'new topic' };

export const inStore = (mode: string, ops: SweepOp[], settings: Partial<SweepStore> = {}): SweepStore =>
  ({ mode, head: 0, budget: 20_000, calls: 2, sourceOnlyFallback: false, ...settings, ops });

const AUTOBIOGRAPHICAL = /^autobiographical/;
const KNOWLEDGE = /^knowledge/;
const FOLDING = /^(autobiographical|knowledge)/;
const ADAPTIVE = /flat-profile|oldest-first|kv-/;
const HIERARCHICAL = /hierarchical/;
const EVERY = /./;

export const KNOWN_FAILURES: readonly KnownFailure[] = [
  {
    issue: '#354', kind: 'a chunk closes between the results of a call', modes: AUTOBIOGRAPHICAL,
    shownBy: inStore('autobiographical/hierarchical', [apart(4, 68, 9), together(4, 57, 29)]),
  },
  {
    issue: '#354', kind: 'a chunk closes between the results of a call', modes: KNOWLEDGE,
    shownBy: inStore('knowledge/hierarchical', [apart(3, 32, 560), apart(2, 91, 21)]),
  },
  {
    issue: '#303', kind: 'a chunk closes while results of its last call are still to come', modes: KNOWLEDGE,
    shownBy: inStore('knowledge/hierarchical', [apart(1, 29, 560)]),
  },
  {
    issue: '#303', kind: 'a chunk stays raw: it overlaps the summary of an unfinished call', modes: KNOWLEDGE,
    shownBy: inStore('knowledge/hierarchical', [apart(3, 88, 3), say(8_500)]),
  },
  {
    issue: '#303', kind: 'the overlap guard fires: it overlaps the summary of an unfinished call', modes: KNOWLEDGE,
    shownBy: inStore('knowledge/hierarchical', [apart(3, 88, 3), say(8_500)]),
  },
  {
    issue: '#303', kind: 'a chunk stays raw: its request carries a refused chunk that overlaps the summary of an unfinished call', modes: KNOWLEDGE,
    shownBy: inStore('knowledge/hierarchical', [apart(2, 72, 11), apart(1, 57, 9), say(40), say(70, 'refused'), together(4, 60, 17)]),
  },
  {
    issue: '#303', kind: 'a chunk stays raw: its request is too long with a chunk in it that overlaps the summary of an unfinished call', modes: KNOWLEDGE,
    shownBy: inStore('knowledge/hierarchical', [
      say(37), apart(4, 87, 13), say(25), apart(3, 77, 21), say(8_500), say(73), say(59), together(1, 81, 8),
    ]),
  },
  {
    issue: '#303', kind: 'a merge is held: its request is too long with a chunk in it that overlaps the summary of an unfinished call', modes: KNOWLEDGE,
    shownBy: inStore('knowledge/hierarchical', [
      apart(1, 35, 2), say(50), say(57), say(40), say(659), apart(3, 36, 12), apart(2, 49, 28), say(64), say(72),
      say(8_500), apart(1, 55, 14), together(3, 53, 560), say(54, 'refused'), together(1, 25, 2),
    ], { calls: 1, sourceOnlyFallback: true }),
  },
  {
    issue: '#315', kind: 'the head window ends between the results of a call', modes: FOLDING,
    shownBy: inStore('autobiographical/hierarchical', [say(38), apart(3, 27, 10), together(4, 74, 3)], { head: 150 }),
  },
  {
    issue: '#319', kind: 'a result sent far from its call is replaced by a stub', modes: FOLDING,
    shownBy: inStore('autobiographical/oldest-first', [
      together(4, 20, 300), apart(3, 80, 11), reopen(300), newTopic, apart(4, 80, 13), say(66), apart(2, 27, 0),
    ], { budget: 1_500 }),
  },
  {
    issue: '#457', kind: 'a compile is refused because its recent window starts among the results of a call', modes: FOLDING,
    shownBy: inStore('autobiographical/hierarchical', [apart(3, 88, 3)]),
  },
  {
    issue: '#457', kind: 'a compile is refused because its newest message, larger than the recent window, is folded', modes: ADAPTIVE,
    shownBy: inStore('autobiographical/kv-stable', [say(25), apart(4, 93, 21), together(1, 45, 18), say(584), together(4, 99, 3)], { budget: 1_500 }),
  },
  {
    issue: '#427', kind: 'nothing is sent once every message of the window is removed', modes: /^windowed/,
    shownBy: inStore('windowed-passthrough', [say(717), say(695), remove(0)], { budget: 1_500 }),
  },
  {
    issue: '#456', kind: 'a chunk stays raw: its request carries a refused message in the head window', modes: FOLDING,
    shownBy: inStore('autobiographical/hierarchical', [say(30, 'refused'), together(2, 56, 560), apart(2, 24, 13), together(4, 39, 16)], { head: 150 }),
  },
  {
    issue: '#456', kind: 'a chunk stays raw: its request carries a refused message under a pin', modes: FOLDING,
    shownBy: inStore('autobiographical/hierarchical', [say(74, 'refused'), pin(0), together(4, 24, 6), apart(4, 93, 7)]),
  },
  {
    issue: '#456', kind: 'a chunk stays raw: its request recalls a refused summary', modes: FOLDING,
    shownBy: inStore('autobiographical/hierarchical', [together(2, 50, 28), say(37, 'refused once recalled'), apart(4, 46, 26), say(571)]),
  },
  {
    issue: '#456', kind: 'a chunk stays raw: one message in it is too large for the summarizer', modes: /hierarchical$/,
    shownBy: inStore('autobiographical/hierarchical', [say(8_500), say(60, 'refused'), say(60), say(60), say(400)]),
  },
  {
    issue: '#456', kind: 'a chunk stays raw: its request recalls a refused summary that a merge record holds', modes: KNOWLEDGE,
    shownBy: inStore('knowledge/hierarchical', [say(600), say(63, 'refused once recalled'), say(600), remove(0), say(740)], { calls: 1 }),
  },
  {
    issue: '#459', kind: 'old messages are in no chunk: the text of a result given in blocks is not counted', modes: AUTOBIOGRAPHICAL,
    shownBy: inStore('autobiographical/hierarchical', [pdf(400), ...Array.from({ length: 6 }, () => say(20)), say(120), say(120)]),
  },
  {
    issue: '#456', kind: 'a merge is held: its request is too long with the head window in it', modes: FOLDING,
    shownBy: inStore('knowledge/hierarchical', [
      apart(3, 20, 17), newTopic, say(79, 'refused once recalled'), say(29), say(40), say(44), newTopic, say(8_500),
      say(27), say(34), say(30), say(50), say(23), together(1, 63, 23), reopen(300), say(77),
    ], { sourceOnlyFallback: true }),
  },
  {
    issue: '#332', kind: 'a chunk stays raw: its request is too long with the pinned messages in it', modes: FOLDING,
    shownBy: inStore('knowledge/kv-stable', [say(8_500), pin(9), say(687)], { calls: 1 }),
  },
  {
    issue: '#332', kind: 'a merge is held: its request is too long with the pinned messages in it', modes: FOLDING,
    shownBy: inStore('knowledge/kv-stable', [say(8_500), pin(10), say(677), say(674)], { sourceOnlyFallback: true }),
  },
  {
    issue: '#428', kind: 'a pin or the head window keeps part of a merged summary raw, and the next open rejects the store', modes: KNOWLEDGE,
    shownBy: inStore('knowledge/kv-stable', [say(600), say(600), say(300), pin(2), say(300), reopen()], { calls: 3 }),
  },
  {
    issue: '#428', kind: 'a merged summary lost a message, and the next open rejects the store', modes: KNOWLEDGE,
    shownBy: inStore('knowledge/kv-stable', [
      together(3, 54, 5), say(549), say(52), together(4, 95, 9), say(71), remove(3), apart(4, 46, 11), reopen(),
    ]),
  },
  {
    issue: '#428', kind: 'a summary lost a message, and a call it covers is sent apart from its results', modes: KNOWLEDGE,
    shownBy: inStore('knowledge/hierarchical', [say(538), apart(3, 73, 8), say(505), say(63), remove(1)], { calls: 1 }),
  },
  {
    issue: '#460', kind: 'a chunk goes over messages that a pin or the head window keeps raw, and every compile is refused', modes: /^knowledge\/kv-unified/,
    shownBy: inStore('knowledge/kv-unified', [say(78), newTopic, say(8_500)], { head: 150 }),
  },
  {
    issue: '#460', kind: 'the head window starts inside a summary, and every compile is refused', modes: /kv-unified/,
    shownBy: inStore('autobiographical/kv-unified', [say(42), newTopic, apart(4, 42, 19), together(3, 81, 23), say(615), reopen(450)], { budget: 1_500 }),
  },
  {
    issue: '#459', kind: 'an image is priced at 1,600 tokens, whatever its size', modes: EVERY,
    shownBy: inStore('autobiographical/kv-stable', [image(100)]),
  },
  {
    issue: '#459', kind: 'an image given by URL in a message is priced, and the native formatter leaves it out', modes: EVERY,
    shownBy: inStore('autobiographical/kv-stable', [image(100, 'a URL')]),
  },
  {
    issue: '#374', kind: 'an image in an opaque Responses item is not priced', modes: EVERY,
    shownBy: inStore('autobiographical/kv-stable', [image(400, 'a Responses item')]),
  },
  {
    issue: '#376', kind: 'a document, clip or generated image is priced, and nothing of it reaches Anthropic', modes: EVERY,
    shownBy: inStore('autobiographical/kv-stable', [pdf()]),
  },
  {
    issue: '#376', kind: 'a tool result given in blocks goes to the Responses API as JSON, its base64 included', modes: EVERY,
    shownBy: inStore('autobiographical/kv-stable', [pdf()]),
  },
  {
    issue: '#376', kind: 'media in a message is priced, and nothing of it reaches the Responses API', modes: EVERY,
    shownBy: inStore('autobiographical/kv-stable', [{ op: 'file', type: 'video', bytes: 3_000, inMessage: true }]),
  },
  {
    issue: '#376', kind: 'a compile fails: the native formatter refuses a document in a message', modes: EVERY, avoided: true,
    shownBy: inStore('autobiographical/kv-stable', [{ op: 'file', type: 'document', bytes: 3_000, inMessage: true }]),
  },
  {
    issue: '#283', kind: 'a stripped image is priced whole', modes: HIERARCHICAL,
    shownBy: inStore('autobiographical/hierarchical', [image(1_600), image(1_600)], { liveImages: 1 }),
  },
  {
    issue: '#459', kind: 'a call or result is priced, and the pairing repair leaves it out', modes: FOLDING,
    shownBy: inStore('autobiographical/hierarchical', [apart(4, 68, 9), together(4, 57, 29)]),
  },
  {
    issue: '#459', kind: 'a stub the pairing repair adds is not priced', modes: FOLDING,
    shownBy: inStore('autobiographical/hierarchical', [say(38), apart(3, 27, 10), together(4, 74, 3)], { head: 150 }),
  },
  {
    issue: '#459', kind: 'the name before a message is not priced', modes: EVERY,
    shownBy: inStore('knowledge/hierarchical', Array.from({ length: 6 }, () => say(400)), { calls: 1 }),
  },
  {
    issue: '#459', kind: 'a combined recall pair is counted by its summaries, not as it goes out', modes: HIERARCHICAL,
    shownBy: inStore('autobiographical/hierarchical', [say(600), say(600), say(600), say(600)], { combinedRecall: true }),
  },
  {
    issue: '#305', kind: 'a recall pair is priced whole, and the message cap cuts it', modes: HIERARCHICAL, avoided: true,
    shownBy: inStore('autobiographical/hierarchical', [say(400), say(400), say(400), say(400)], { messageCap: 10 }),
  },
  {
    issue: '#459', kind: 'a summarizer request is stated by its JSON, at four characters a token', modes: FOLDING,
    shownBy: inStore('knowledge/hierarchical', [say(600)]),
  },
  {
    issue: '#459', kind: 'media in a summarizer request is stated by its base64', modes: FOLDING,
    shownBy: inStore('knowledge/hierarchical', [image(1_600)]),
  },
  {
    issue: '#459', kind: 'a merge request is sent, and no price is recorded for it', modes: FOLDING,
    shownBy: inStore('knowledge/hierarchical', [say(600), say(600), say(600), say(600)], { calls: 1 }),
  },
  {
    issue: '#457', kind: 'a chunk closes between the shards of a call', modes: ADAPTIVE, avoided: true,
    shownBy: inStore('knowledge/kv-stable', [together(1, 60, 560)]),
  },
  {
    issue: '#457', kind: 'a chunk closes between a sharded call and its results', modes: ADAPTIVE, avoided: true,
    shownBy: inStore('autobiographical/kv-stable', [say(120), together(1, 60, 560), say(150), say(150)]),
  },
  {
    issue: '#457', kind: 'a pin covers only part of a call and its results', modes: FOLDING, avoided: true,
    shownBy: inStore('autobiographical/kv-stable', [together(1, 60, 15), pinHalf(0), say(150), say(150)]),
  },
];
