/**
 * An L1 attempt hashes and prices one request per recall variant before it
 * calls the model. Each was turned into JSON whole four times over, tools
 * included. The variants repeat nearly all of each other, so their JSON is
 * now put together from pieces written once. The hashes are stored
 * (quarantine keys), so the text must be JSON.stringify's own.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import { withoutRawForms } from '../src/raw-forms.js';
import { SharedRequestJson } from '../src/request-json.js';

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const bound = (request: NormalizedRequest) => Buffer.byteLength(JSON.stringify(request), 'utf8') + 512 + request.messages.length * 128;

describe('SharedRequestJson', () => {
  it("is JSON.stringify's text for requests that share blocks and fields", () => {
    let state = 11;
    const pick = (n: number) => ((state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff) >> 8) % n;
    const strings = ['plain', 'quote " \\ slash', 'line\nbreak ', 'snow ☃ \u{1f600}', 'lone \ud800 half', '"messages":[]', ''];
    const block = (): ContentBlock => [
      () => ({ type: 'text', text: strings[pick(7)] }),
      () => ({ type: 'text', text: strings[pick(7)], rawXml: '<a>', cache_control: undefined }),
      () => ({ type: 'tool_use', id: `t${pick(9)}`, name: 'n', input: { a: [1, null, undefined, { b: strings[pick(7)] }], d: undefined } }),
      () => ({ type: 'tool_result', toolUseId: 't1', content: [{ type: 'text', text: strings[pick(7)] }] }),
      () => ({ type: 'thinking', thinking: strings[pick(7)], signature: 's' }),
    ][pick(5)]!() as unknown as ContentBlock;
    const blocks = Array.from({ length: 30 }, block);
    const tools = [{ name: 'messages', inputSchema: { messages: [], when: new Date(0) } }];
    const json = new SharedRequestJson();
    const sent = new SharedRequestJson(withoutRawForms);
    for (let n = 0; n < 300; n++) {
      const request = {
        ...(pick(2) ? { system: strings[pick(7)] } : {}),
        shedOversizeImages: true,
        messages: Array.from({ length: pick(6) }, () => ({
          participant: ['user', 'Claude'][pick(2)],
          content: Array.from({ length: pick(4) }, () => blocks[pick(30)]),
          ...(pick(3) ? {} : { cacheBreakpoint: true }),
          ...(pick(3) ? {} : { metadata: undefined }),
        })),
        ...(pick(2) ? { cacheTtl: pick(2) ? '1h' : undefined } : {}),
        config: { model: 'm', maxTokens: pick(3), temperature: undefined },
        tools: pick(3) ? tools : undefined,
      } as unknown as NormalizedRequest;
      assert.equal(json.of(request), JSON.stringify(request));
      assert.equal(sent.of(request), JSON.stringify({
        ...request, messages: request.messages.map((message) => ({ ...message, content: message.content.map((b) => withoutRawForms(b)) })),
      }));
    }
  });
});

interface Variant { request: NormalizedRequest; requestHash: string; deterministicInputBoundTokens: number }
interface Planned { requestHash: string; canonicalRequestBoundTokens: number; deterministicInputBoundTokens: number; expansionDeltaTokens: number }
interface Internals {
  buildRecallCurveVariants(...args: unknown[]): Variant[];
  compressionRefusalPlan(request: NormalizedRequest, variants: Variant[]): Planned[];
  enqueueMerge(merge: { level: number }, ...rest: unknown[]): void;
  summaries: Array<{ level: number; mergedInto?: string }>;
}

describe('the recall variants of an L1 attempt', () => {
  it('keep their hashes and bounds, and are not turned into JSON one by one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-request-json-'));
    const strategy = new AutobiographicalStrategy({
      adaptiveResolution: true, hierarchical: true, autoTickOnNewMessage: false, compressionModel: 'mock',
      headWindowTokens: 100, recentWindowTokens: 300, targetChunkTokens: 120, summaryTargetTokens: 60,
      minChunkCharsForLLM: 1, mergeThreshold: 2, compressionContextBudgetTokens: 1_000,
    });
    const s = strategy as unknown as Internals;
    // L2s stay unmerged, so the recall holds many of them.
    const enqueue = s.enqueueMerge.bind(strategy);
    s.enqueueMerge = (merge, ...rest) => { if (merge.level === 2) enqueue(merge, ...rest); };
    let calls = 0;
    const membrane = { complete: async () => ({
      // Answers replay their reasoning, whose raw form the sent bound leaves out.
      content: [{ type: 'thinking', thinking: `why ${calls}`, signature: 'sig' }, { type: 'text', text: `memory ${calls++} "quoted" ☃`, rawXml: '<x/>' }],
      stopReason: 'end_turn', usage: { inputTokens: 500, outputTokens: 20 },
    }) } as never;
    const manager = await ContextManager.open({ path: join(dir, 'store'), strategy, membrane });
    const stringify = JSON.stringify;
    try {
      const tools = Array.from({ length: 60 }, (_, i) => ({ name: `tool_${i}`, description: 'd'.repeat(300), inputSchema: { type: 'object', properties: {} } }));
      manager.setToolDefinitions(tools as never);
      for (let n = 0; n < 260; n++) manager.addMessage(n % 2 ? 'Claude' : 'user', [{ type: 'text', text: `${n} ${'word '.repeat(30)}` }]);
      let chars = 0;
      const attempts: Array<{ canonical: NormalizedRequest; variants: Variant[]; plan: Planned[]; chars: number }> = [];
      const build = s.buildRecallCurveVariants.bind(strategy);
      const plan = s.compressionRefusalPlan.bind(strategy);
      let built = 0;
      s.buildRecallCurveVariants = (...args) => { chars = 0; const variants = build(...args); built = chars; return variants; };
      s.compressionRefusalPlan = (canonical, variants) => {
        chars = 0;
        const planned = plan(canonical, variants);
        attempts.push({ canonical, variants, plan: planned, chars: built + chars });
        return planned;
      };
      JSON.stringify = ((...args: Parameters<typeof stringify>) => { const text = stringify(...args); chars += text?.length ?? 0; return text; }) as typeof stringify;
      // L1s go before merges, so the recall holds L2s only for messages that follow.
      for (const more of [0, 40]) {
        for (let n = 0; n < more; n++) manager.addMessage(n % 2 ? 'Claude' : 'user', [{ type: 'text', text: `later ${n} ${'word '.repeat(30)}` }]);
        for (let quiet = 0; quiet < 3;) { const before = calls; await manager.tick(); quiet = calls === before ? quiet + 1 : 0; }
      }
      JSON.stringify = stringify;

      const sentBound = (request: NormalizedRequest) => bound({
        ...request, messages: request.messages.map((message) => ({ ...message, content: message.content.map((b) => withoutRawForms(b)) })),
      });
      for (const { canonical, variants, plan: planned } of attempts) {
        assert.equal(planned.length, variants.length, 'no variant fits the budget, so each is planned');
        variants.forEach((variant, i) => {
          assert.equal(variant.requestHash, sha(JSON.stringify(variant.request)));
          assert.equal(variant.deterministicInputBoundTokens, bound(variant.request));
          assert.equal(planned[i]!.canonicalRequestBoundTokens, bound(canonical));
          assert.equal(planned[i]!.expansionDeltaTokens, Math.max(1, sentBound(variant.request) - sentBound(canonical)));
        });
      }
      const last = attempts.at(-1)!;
      assert.ok(last.variants.length >= 10, `premise: ${last.variants.length} variants`);
      const requestChars = JSON.stringify(last.canonical).length;
      assert.ok(last.chars < 8 * requestChars, `${last.variants.length} variants took ${(last.chars / requestChars).toFixed(1)} requests' worth of JSON`);
    } finally {
      JSON.stringify = stringify;
      manager.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
