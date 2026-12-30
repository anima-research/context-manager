/**
 * PassthroughStrategy keeps the images it sends within the image ceilings
 * (#379): 500 images and 24 MiB of inline payload, newest message first, the
 * rest sent as the placeholder, and priced as it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnthropicXmlFormatter, NativeFormatter } from '@animalabs/membrane';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager, PassthroughStrategy, WindowedPassthroughStrategy, type ContextStrategy } from '../src/index.js';
import { defaultTokenEstimator } from '../src/message-store.js';
import { imagesIn, inlineImageBytes, replaceLiveImages } from '../src/inline-images.js';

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

async function withManager(run: (cm: ContextManager) => Promise<void>, strategy: ContextStrategy = new PassthroughStrategy()): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'cm-passthrough-images-'));
  const cm = await ContextManager.open({ path: join(dir, 'store'), strategy });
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
      assert.equal(old.rawItem, undefined, 'a formatter would replay the stale output instead of the edited result');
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

/**
 * A round as membrane's XML tool loop stores it when a result returned
 * images: the results share the <function_results> text, which holds no
 * image, and the one with images says where in the text they were sent.
 */
describe('a tool result membrane split around its images still sends the images it has left', () => {
  const png = (id: string): ContentBlock =>
    ({ type: 'image', source: { type: 'base64', data: `iVBORw0KGgo${id}`.padEnd(32, 'A'), mediaType: 'image/png' } }) as ContentBlock;
  const open = '<result>\n<tool_name>shot</tool_name>\n<stdout>\n';
  const close = '\n</stdout>\n</result>\n';
  /** Three calls and their results: one of `said` and the images, between two of text. */
  const round = (key: string, said: string, images: ContentBlock[]): ContentBlock[] => {
    const head = `<function_results>\n${open}plain${close}${open}${said}`;
    const rawXml = `${head}${close}${open}tail${close}</function_results>`;
    const result = (id: string, content: ContentBlock[], at?: number) =>
      ({ type: 'tool_result', toolUseId: key + id, toolName: 'shot', content, rawXml, ...(at && { rawXmlImagesAt: at }) }) as ContentBlock;
    return [
      ...['a', 'b', 'c'].map((id) => ({ type: 'tool_use', id: key + id, name: 'shot', input: {} }) as ContentBlock),
      result('a', [text('plain')]),
      result('b', [...(said ? [text(said)] : []), ...images], head.length),
      result('c', [text('tail')]),
    ];
  };
  /** The compiled request in each format: the ids of the images sent, and the XML text with <image> where one goes. */
  const sent = async (cm: ContextManager) => {
    const { messages } = await cm.compile(OPEN);
    const options = { participantMode: 'multiuser' as const, assistantParticipant: 'Claude' };
    const ids = (request: unknown) => [...JSON.stringify(request).matchAll(/iVBORw0KGgo([ab]\d)/g)].map((m) => m[1]);
    const xml = new AnthropicXmlFormatter().buildMessages(messages, options).messages as Array<{ content: unknown }>;
    const xmlText = xml.flatMap(({ content }) => typeof content === 'string' ? [content]
      : (content as Array<{ type: string; text?: string }>).map((b) => b.type === 'image' ? '<image>' : b.text ?? '')).join('');
    return { messages, xml: ids(xml), native: ids(new NativeFormatter().buildMessages(messages, options).messages), xmlText };
  };
  const occurrences = (whole: string, part: string) => whole.split(part).length - 1;

  it('past the ceiling: some of its images, all of them, or none, in both formats', async () => {
    for (const [newer, kept] of [[497, ['a1', 'a2', 'a3']], [498, ['a1', 'a2']], [499, ['a1']], [500, []]] as const) {
      for (const said of ['', 'three shots']) {
        await withManager(async (cm) => {
          cm.addMessage('User', [text('go')]);
          const stored = round('r', said, [png('a1'), png('a2'), png('a3')]);
          cm.addMessage('Claude', stored);
          cm.addMessage('User', Array.from({ length: newer }, () => png('z0')));
          const { messages, xml, native, xmlText } = await sent(cm);
          assert.equal(imagesOf(messages).length, Math.min(newer + 3, 500));
          assert.deepEqual(xml, kept);
          assert.deepEqual(native, kept);
          const lines = [...(said ? [said] : []), ...Array(3 - kept.length).fill(PLACEHOLDER)].join('\n');
          const expected = `<function_results>\n${open}plain${close}${open}${lines}${'<image>'.repeat(kept.length)}${close}${open}tail${close}</function_results>`;
          // The formatter trims the newline a turn would end with, before the images.
          assert.ok(xmlText.includes(expected.replace('\n<image>', '<image>')), xmlText.slice(0, 1000));
          assert.equal(occurrences(xmlText, '<function_results>'), 1, 'the results replay once');
          if (kept.length === 3) assert.deepEqual(messages.slice(1, -1).flatMap((m) => m.content), stored, 'and one that loses no image replays as stored');
        });
      }
    }
  });

  it('a round that reads the same keeps its own text and images, under each strategy', async () => {
    const limits = { maxLiveImages: 1 };
    for (const strategy of [new PassthroughStrategy(), new WindowedPassthroughStrategy(limits), new AutobiographicalStrategy(limits),
      new AutobiographicalStrategy({ ...limits, adaptiveResolution: true })]) {
      await withManager(async (cm) => {
        const passthrough = strategy instanceof PassthroughStrategy;
        cm.addMessage('User', [text('go')]);
        cm.addMessage('Claude', [...round('r', '', [png('a1')]), ...round('s', '', [png('b1'), png('b2')])]);
        if (passthrough) cm.addMessage('User', Array.from({ length: 499 }, () => png('z0')));
        const { xml, native, xmlText } = await sent(cm);
        assert.deepEqual(native, ['a1'], strategy.name);
        assert.deepEqual(xml, ['a1'], strategy.name);
        assert.equal(occurrences(xmlText, PLACEHOLDER), 2, strategy.name);
        assert.equal(occurrences(xmlText, '<function_results>'), 2, strategy.name);
      }, strategy);
    }
  });

  it('releases the text where the offset is not at a split', () => {
    const [split] = round('r', 'a shot', [png('a1'), png('a2')]).filter((b) => 'rawXmlImagesAt' in b);
    let asked = 0;
    const [out] = replaceLiveImages([{ ...split!, rawXmlImagesAt: 5 } as ContentBlock], () => asked++ === 0, PLACEHOLDER);
    assert.deepEqual(out, { type: 'tool_result', toolUseId: 'rb', toolName: 'shot', content: [text('a shot'), text(PLACEHOLDER), png('a2')], rawXmlImagesAt: 5 });
  });

  it('leaves another split result that reads the same as it was, right beside it', () => {
    const [split] = round('r', '', [png('a1')]).filter((b) => 'rawXmlImagesAt' in b);
    const beside = { ...split! };
    let asked = 0;
    const out = replaceLiveImages([split!, beside], () => asked++ === 0, PLACEHOLDER);
    assert.equal(out[1], beside);
  });
});
