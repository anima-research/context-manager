/**
 * postStripEstimates prices the messages an append adds, not the history
 * again, and what it gives is what pricing the whole history gives.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { AutobiographicalStrategy } from '../src/index.js';
import type { ContentBlock } from '@animalabs/membrane';

type Message = { id: string; sequence: number; participant: string; content: ContentBlock[] };

/** A store view that gives a new listing after each write and keeps each message's object until an edit, as MessageStore does. */
class View {
  listing: Message[] = [];
  calibration = 1;
  /** Ids of the messages priced since this was last emptied. */
  readonly priced = new Set<string>();
  getAll = () => this.listing as never[];
  get = (id: string) => this.listing.find((m) => m.id === id) ?? null;
  length = () => this.listing.length;
  getTokenCalibration = () => this.calibration;
  estimateTokens = (m: { id?: string; content: ContentBlock[] }): number => {
    if (m.id !== undefined) this.priced.add(m.id);
    return m.content.reduce((sum, b) => sum + Math.round(this.raw(b) * this.calibration), 0);
  };
  private raw(b: ContentBlock): number {
    if (b.type === 'image') return (b as { tokenEstimate?: number }).tokenEstimate ?? 1600;
    if (b.type === 'text') return Math.ceil(b.text.length / 4);
    if (b.type === 'tool_use') return Math.ceil(JSON.stringify(b.input).length / 4);
    if (b.type !== 'tool_result') return 0;
    return typeof b.content === 'string'
      ? Math.ceil(b.content.length / 4)
      : (b.content as ContentBlock[]).reduce((sum, x) => sum + this.raw(x), 0);
  }
}

/** The prices and image verdicts `strategy` gives for `view`. */
function given(strategy: AutobiographicalStrategy, view: View) {
  const s = strategy as any;
  const prices: number[] = [...s.postStripEstimates(view)];
  const verdicts = [...s.postStripVerdicts(view)].map(([at, groups]) => [at, [...groups.values()]]);
  return { prices, verdicts };
}

/** Messages of text, images, tool calls and results, the same ones for the same seed. */
function writer(seed: number) {
  let state = seed;
  const random = (n: number): number => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % n;
  };
  let sequence = 0;
  let call: string | undefined;
  const image = (): ContentBlock => ({
    type: 'image', source: { type: 'base64', data: 'A'.repeat(1 + random(40)), mediaType: 'image/png' },
    ...(random(2) ? { tokenEstimate: random(3000) } : {}),
  }) as ContentBlock;
  const next = (): Message => {
    const n = ++sequence;
    const content: ContentBlock[] = [{ type: 'text', text: `${n} `.repeat(1 + random(60)) }];
    if (call !== undefined) {
      const body = random(2) ? 'r'.repeat(random(400)) : [image(), ...(random(2) ? [image()] : [])];
      content.unshift({ type: 'tool_result', toolUseId: call, content: body } as ContentBlock);
      call = undefined;
    } else if (random(3) === 0) {
      call = `call-${n}`;
      content.push({ type: 'tool_use', id: call, name: `tool-${random(2)}`, input: { q: 'q'.repeat(random(300)) } } as ContentBlock);
    }
    if (random(4) === 0) content.push(image());
    return { id: `m${n}`, sequence: n, participant: random(2) ? 'agent' : 'user', content };
  };
  return { random, next };
}

describe('what an append costs postStripEstimates', () => {
  it('prices only the message that was added', () => {
    const view = new View();
    const strategy = new AutobiographicalStrategy({ maxLiveImages: 3, imageStripDepthTokens: 5000 } as never);
    const { next } = writer(1);
    view.listing = Array.from({ length: 500 }, next);
    given(strategy, view);
    for (let i = 0; i < 20; i++) {
      const added = next();
      view.listing = [...view.listing, added];
      view.priced.clear();
      given(strategy, view);
      assert.deepEqual([...view.priced], [added.id]);
    }
  });

  it('gives what a strategy that has seen nothing yet gives, whatever happens to the history', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const { random, next } = writer(seed);
      const view = new View();
      const config: Record<string, unknown> = { maxLiveImages: 3 };
      const strategy = new AutobiographicalStrategy(config as never);
      const set = (key: string, value: unknown): void => {
        config[key] = value;
        (strategy as unknown as { config: Record<string, unknown> }).config[key] = value;
      };
      for (let step = 0; step < 120; step++) {
        const at = random(Math.max(1, view.listing.length));
        const what = random(24);
        let did = 'append';
        if (what === 0) {
          // An edit: every message comes back as a new object.
          did = 'edit';
          view.listing = view.listing.map((m, i) => ({ ...m, content: i === at ? next().content : m.content }));
        } else if (what === 1) {
          did = 'remove';
          view.listing = view.listing.filter((_, i) => i !== at);
        } else if (what === 2) {
          did = 'calibrate';
          view.calibration = 0.6 + random(10) / 10;
        } else if (what === 3) {
          did = 'image limits';
          set('maxLiveImages', random(5));
          set('imageStripDepthTokens', random(2) * random(6000));
          set('maxLiveImageBytes', random(2) * random(120));
        } else if (what === 4) {
          did = 'message cap';
          set('maxMessageTokens', random(2) * (20 + random(80)));
        } else if (what === 5) {
          did = 'tool pruning';
          set('toolUseInputMaxTokens', random(2) * (10 + random(40)));
          set('toolResultMaxLastN', random(3) === 0 ? random(6) : undefined);
        } else {
          view.listing = [...view.listing, ...Array.from({ length: 1 + random(3) }, next)];
        }
        const fresh = new AutobiographicalStrategy(config as never);
        assert.deepEqual(given(strategy, view), given(fresh, view), `seed ${seed}, step ${step}: ${did}`);
      }
    }
  });
});
