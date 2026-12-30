/**
 * PassthroughStrategy keeps the images it sends within the image ceilings
 * (#379): 500 images and 24 MiB of inline base64, newest kept, the rest sent
 * as the placeholder, and priced as it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { ContextManager, PassthroughStrategy } from '../src/index.js';
import { defaultTokenEstimator } from '../src/message-store.js';
import { imagesIn, inlineImageBytes } from '../src/inline-images.js';

const MiB = 1024 * 1024;
const PLACEHOLDER = '[image not shown: this context keeps only some images]';
const OPEN = { maxTokens: 100_000_000, reserveForResponse: 0 };

const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const image = (bytes = 4): ContentBlock =>
  ({ type: 'image', source: { type: 'base64', data: 'A'.repeat(bytes), mediaType: 'image/png' } }) as ContentBlock;

type Sent = ReadonlyArray<{ content: ContentBlock[] }>;
/** Each message in order: 'I' where every image is sent, '.' where one is the placeholder, '-' where it holds neither. */
const pattern = (messages: Sent): string => messages.map(({ content }) =>
  JSON.stringify(content).includes(PLACEHOLDER) ? '.' : imagesIn(content).next().done ? '-' : 'I').join('');
const imagesOf = (messages: Sent): ContentBlock[] => messages.flatMap((m) => [...imagesIn(m.content)]);

async function withManager(run: (cm: ContextManager) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'cm-passthrough-images-'));
  const cm = await ContextManager.open({ path: join(dir, 'store'), strategy: new PassthroughStrategy() });
  try {
    await run(cm);
  } finally {
    cm.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('PassthroughStrategy keeps its images within the image ceilings', () => {
  it('reports the ceilings it applies', () => {
    assert.deepEqual(new PassthroughStrategy().imageCeilings(), { imageCeiling: 500, imageByteCeiling: 24 * MiB });
  });

  it('sends the newest 500 images and placeholders for the rest, and leaves the store as it was', async () => {
    await withManager(async (cm) => {
      for (let i = 0; i < 500; i++) cm.addMessage('User', [image(), text(`img-${i}`)]);
      assert.equal(pattern((await cm.compile(OPEN)).messages), 'I'.repeat(500), 'every image up to the ceiling');
      for (let i = 500; i < 503; i++) cm.addMessage('User', [image(), text(`img-${i}`)]);
      const before = JSON.stringify(cm.getAllMessages());
      const { messages } = await cm.compile(OPEN);
      assert.equal(pattern(messages), '...' + 'I'.repeat(500));
      assert.deepEqual(messages[0]!.content.map((b) => (b as { text?: string }).text), [PLACEHOLDER, 'img-0']);
      assert.equal(JSON.stringify(cm.getAllMessages()), before);
      assert.equal(imagesOf(cm.getAllMessages()).length, 503);
    });
  });

  it('sends the newest images that fit in 24 MiB of base64', async () => {
    await withManager(async (cm) => {
      cm.addMessage('User', [image(13 * MiB), text('older')]);
      cm.addMessage('Claude', [text('Seen.')]);
      cm.addMessage('User', [image(13 * MiB), text('newer')]);
      cm.addMessage('User', [image(11 * MiB), text('newest, to exactly 24 MiB')]);
      const { messages } = await cm.compile(OPEN);
      assert.equal(pattern(messages), '.-II');
      assert.equal(imagesOf(messages).reduce((n, b) => n + inlineImageBytes(b), 0), 24 * MiB);
    });
  });

  it('counts and replaces images nested in a tool result, whose raw replay form goes with them', async () => {
    await withManager(async (cm) => {
      cm.addMessage('Claude', [{ type: 'tool_use', id: 't1', name: 'shot', input: {} } as ContentBlock]);
      cm.addMessage('User', [{
        type: 'tool_result', toolUseId: 't1', content: [image(), text('old shot')],
        rawItem: { type: 'function_call_output', call_id: 't1', output: 'with an image' },
      } as unknown as ContentBlock]);
      cm.addMessage('Claude', [{ type: 'tool_use', id: 't2', name: 'shots', input: {} } as ContentBlock]);
      cm.addMessage('User', [{ type: 'tool_result', toolUseId: 't2', content: Array.from({ length: 500 }, () => image()) } as ContentBlock]);
      const { messages } = await cm.compile(OPEN);
      assert.equal(pattern(messages), '-.-I');
      const old = messages[1]!.content[0] as unknown as { content: ContentBlock[]; rawItem?: unknown };
      assert.deepEqual(old.content, [text(PLACEHOLDER), text('old shot')]);
      assert.equal(old.rawItem, undefined, 'a formatter would replay the image from it');
    });
  });

  it('replaces only the images past the ceiling in a message that holds more, a generated image counted too', async () => {
    await withManager(async (cm) => {
      const generated = { type: 'generated_image', data: 'AAAA', mimeType: 'image/png' } as unknown as ContentBlock;
      cm.addMessage('Claude', [generated, text('older')]);
      cm.addMessage('User', [generated, image(), text('split')]);
      cm.addMessage('User', Array.from({ length: 499 }, () => image()));
      const { messages } = await cm.compile(OPEN);
      assert.deepEqual(messages[0]!.content, [text(PLACEHOLDER), text('older')]);
      assert.deepEqual(messages[1]!.content.map((b) => b.type), ['generated_image', 'text', 'text']);
      assert.deepEqual(messages[1]!.content.slice(1), [text(PLACEHOLDER), text('split')]);
      assert.equal(imagesOf(messages).length, 500);
    });
  });

  it('prices the placeholder, not the image, whether every message fits or only the newest do', async () => {
    await withManager(async (cm) => {
      for (let i = 0; i < 600; i++) cm.addMessage('User', [image()]);
      // As the store prices them: an image at 1,600, so 960,000 as stored.
      const placeholder = defaultTokenEstimator(PLACEHOLDER);
      const live = 500 * 1600;
      const all = live + 100 * placeholder;
      const compiled = async (maxTokens: number) => pattern((await cm.compile({ maxTokens, reserveForResponse: 0 })).messages);
      assert.equal(await compiled(all), '.'.repeat(100) + 'I'.repeat(500), 'select: all fit exactly');
      assert.equal(await compiled(all - 1), '.'.repeat(99) + 'I'.repeat(500), 'selectFromEnd: one token less leaves out one message');
      assert.equal(await compiled(live + 3 * placeholder), '...' + 'I'.repeat(500));
    });
  });
});
