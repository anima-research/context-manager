/**
 * PassthroughStrategy keeps the images it sends within the image ceilings
 * (#379), by default 500 images and 24 MiB of inline payload: past one, the
 * oldest are sent as the placeholder, in batches, and priced as it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnthropicXmlFormatter, NativeFormatter } from '@animalabs/membrane';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager, PassthroughStrategy, WindowedPassthroughStrategy, type ContextStrategy, type PassthroughOptions } from '../src/index.js';
import { defaultTokenEstimator } from '../src/message-store.js';
import { imagesIn, inlineImageBytes, replaceLiveImages } from '../src/inline-images.js';

const MiB = 1024 * 1024;
const PLACEHOLDER = '[image not shown: this context keeps only some images]';
const OPEN = { maxTokens: 100_000_000, reserveForResponse: 0 };

const text = (t: string): ContentBlock => ({ type: 'text', text: t });
/** `bytes` a multiple of 4: the store encodes base64 anew, whole. */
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
    const ceilings = (options?: PassthroughOptions) => Object.values(new PassthroughStrategy(options).imageCeilings());
    assert.deepEqual(new PassthroughStrategy().imageCeilings(), { imageCeiling: 500, imageByteCeiling: 24 * MiB });
    assert.deepEqual(ceilings({ imageCeiling: 20 }), [20, 24 * MiB]);
    assert.deepEqual(ceilings({ imageByteCeiling: 1000.5 }), [500, 1000]);
    assert.deepEqual(ceilings({ imageCeiling: 0, imageByteCeiling: 0 }), [0, 0], 'none');
    assert.deepEqual(ceilings({ imageCeiling: -1, imageByteCeiling: NaN }), [500, 24 * MiB], 'as the other strategies read a malformed one');
  });

  it('applies the ceilings it is given, and with both at 0 sends every image', async () => {
    const images = [image(12), image(12), image(12)];
    for (const [options, expected] of [
      [{ imageCeiling: 2 }, '..I'], [{ imageByteCeiling: 32 }, '.II'],
      [{ imageCeiling: 0, imageByteCeiling: 32 }, '.II'], [{ imageCeiling: 2, imageByteCeiling: 0 }, '..I'],
    ] as const) {
      await withManager(async (cm) => {
        for (const i of images) cm.addMessage('User', [i]);
        assert.equal(pattern((await cm.compile(OPEN)).messages), expected, JSON.stringify(options));
      }, new PassthroughStrategy(options));
    }
    await withManager(async (cm) => {
      for (let i = 0; i < 501; i++) cm.addMessage('User', [image(i < 2 ? 13 * MiB : 4)]);
      assert.equal(pattern((await cm.compile(OPEN)).messages), 'I'.repeat(501));
    }, new PassthroughStrategy({ imageCeiling: 0, imageByteCeiling: 0 }));
  });

  it('sends up to 500 images, trims the oldest to 400 past that, and leaves the store as it was', async () => {
    await withManager(async (cm) => {
      const addTo = (n: number) => {
        for (let i = cm.getAllMessages().length; i < n; i++) cm.addMessage('User', [image(), text(`img-${i}`)]);
      };
      const sent = async () => pattern((await cm.compile(OPEN)).messages);
      addTo(500);
      assert.equal(await sent(), 'I'.repeat(500), 'every image up to the ceiling');
      addTo(501);
      const before = JSON.stringify(cm.getAllMessages());
      const { messages } = await cm.compile(OPEN);
      assert.equal(pattern(messages), '.'.repeat(101) + 'I'.repeat(400));
      assert.deepEqual(messages[0]!.content.map((b) => (b as { text?: string }).text), [PLACEHOLDER, 'img-0']);
      assert.equal(JSON.stringify(cm.getAllMessages()), before);
      assert.equal(imagesOf(cm.getAllMessages()).length, 501);
      addTo(601);
      assert.equal(await sent(), '.'.repeat(101) + 'I'.repeat(500), 'the same cut until the ceiling is passed again');
      addTo(602);
      assert.equal(await sent(), '.'.repeat(202) + 'I'.repeat(400));
    });
  });

  // What a provider's prompt cache and a model that binds its thinking see: how far a request repeats the one before it.
  for (const [name, options, size, trims] of [
    ['the image ceiling', { imageCeiling: 20 }, 4, [21, 26, 31, 36]],
    ['the byte ceiling', { imageByteCeiling: 1600 }, 100, [17, 22, 27, 32, 37]],
  ] as const) {
    it(`held at ${name}, a request only adds to the one before it, but for a trim every fifth image`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cm-passthrough-images-'));
      const open = () => ContextManager.open({ path: join(dir, 'store'), strategy: new PassthroughStrategy(options) });
      let cm = await open();
      try {
        const changedAt: number[] = [];
        let last: string[] = [];
        let replaced = 0;
        for (let turn = 1; turn <= 40; turn++) {
          cm.addMessage('User', [image(size), text(`shot ${turn}`)]);
          const { messages } = await cm.compile(OPEN);
          const now = messages.map((m) => JSON.stringify(m.content));
          if (last.some((m, i) => m !== now[i])) changedAt.push(turn);
          const sent = pattern(messages).replaceAll('-', '');
          assert.match(sent, /^\.*I+$/, 'the newest images, and none older');
          assert.ok(sent.indexOf('I') >= replaced, 'an image once replaced stays so');
          replaced = sent.indexOf('I');
          cm.addMessage('Claude', [text(`seen ${turn}`)]);
          last = [...now, JSON.stringify([text(`seen ${turn}`)])];
          if (turn % 7 === 0) {
            cm.close();
            cm = await open();
            const reopened = (await cm.compile(OPEN)).messages.map((m) => JSON.stringify(m.content));
            assert.deepEqual(reopened, last, 'a restart gives the same cut');
          }
        }
        assert.deepEqual(changedAt, trims);
      } finally {
        cm.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it('does not send an image again that it replaced, when smaller ones follow', async () => {
    await withManager(async (cm) => {
      const sent: string[] = [];
      for (const size of [4, 20, 4, 1]) {
        cm.addMessage('User', [image(size * 100)]);
        sent.push(pattern((await cm.compile(OPEN)).messages));
      }
      assert.deepEqual(sent, ['I', 'II', '..I', '..II']);
    }, new PassthroughStrategy({ imageByteCeiling: 2400 }));
  });

  it('replaces an image larger than the whole byte ceiling, and keeps the others', async () => {
    await withManager(async (cm) => {
      const sent: string[] = [];
      for (const size of [80, 104, 20, 104, 100]) {
        cm.addMessage('User', [image(size)]);
        sent.push(pattern((await cm.compile(OPEN)).messages));
      }
      assert.deepEqual(sent, ['I', 'I.', 'I.I', 'I.I.', '....I'], 'one of exactly the ceiling fits');
    }, new PassthroughStrategy({ imageByteCeiling: 100 }));
  });

  it('replaces the newest message\'s own images only as far as the ceiling asks', async () => {
    for (const [held, kept] of [[9, 9], [10, 10], [12, 10]] as const) {
      await withManager(async (cm) => {
        for (let i = 0; i < 3; i++) cm.addMessage('User', [image()]);
        cm.addMessage('User', Array.from({ length: held }, () => image()));
        const { messages } = await cm.compile(OPEN);
        assert.equal(pattern(messages).slice(0, 3), '...');
        assert.deepEqual(messages[3]!.content.map((b) => b.type), [...Array(held - kept).fill('text'), ...Array(kept).fill('image')]);
      }, new PassthroughStrategy({ imageCeiling: 10 }));
    }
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

  it('replaces only the oldest images of a message the cut falls in, a generated image counted too', async () => {
    await withManager(async (cm) => {
      const generated = { type: 'generated_image', data: 'AAAA', mimeType: 'image/png' } as unknown as ContentBlock;
      cm.addMessage('Claude', [generated, text('older')]);
      cm.addMessage('User', [generated, image(), text('split')]);
      cm.addMessage('User', Array.from({ length: 3 }, () => image()));
      const { messages } = await cm.compile(OPEN);
      assert.deepEqual(messages[0]!.content, [text(PLACEHOLDER), text('older')]);
      assert.deepEqual(messages[1]!.content.map((b) => b.type), ['text', 'image', 'text']);
      assert.deepEqual(messages[1]!.content[0], text(PLACEHOLDER));
      assert.equal(imagesOf(messages).length, 4);
    }, new PassthroughStrategy({ imageCeiling: 5 }));
  });

  it('prices the placeholder, not the image, whether every message fits or only the newest do', async () => {
    await withManager(async (cm) => {
      for (let i = 0; i < 600; i++) cm.addMessage('User', [image()]);
      // As the store prices them: an image at 1,600, so 960,000 as stored.
      const placeholder = defaultTokenEstimator(PLACEHOLDER);
      const live = 499 * 1600;
      const all = live + 101 * placeholder;
      const compiled = async (maxTokens: number) => pattern((await cm.compile({ maxTokens, reserveForResponse: 0 })).messages);
      assert.equal(await compiled(all), '.'.repeat(101) + 'I'.repeat(499), 'select: all fit exactly');
      assert.equal(await compiled(all - 1), '.'.repeat(100) + 'I'.repeat(499), 'selectFromEnd: one token less leaves out one message');
      assert.equal(await compiled(live + 3 * placeholder), '...' + 'I'.repeat(499));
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
  const IDS = ['a', 'b', 'c'];
  const calls = (key: string): ContentBlock[] =>
    IDS.map((id) => ({ type: 'tool_use', id: key + id, name: 'shot', input: {} }) as ContentBlock);
  /** Three results in one text, the one at `place` of `said` and the images, the others of text. */
  const results = (key: string, said: string, images: ContentBlock[], place = 1): ContentBlock[] => {
    const says = IDS.map((id, k) => k === place ? said : `plain ${id}`);
    const head = `<function_results>\n${says.slice(0, place).map((t) => open + t + close).join('')}${open}${said}`;
    const rawXml = `${head}${close}${says.slice(place + 1).map((t) => open + t + close).join('')}</function_results>`;
    return IDS.map((id, k) => ({
      type: 'tool_result', toolUseId: key + id, toolName: 'shot', rawXml,
      content: k === place ? [...(said ? [text(said)] : []), ...images] : [text(says[k]!)],
      ...(k === place && { rawXmlImagesAt: head.length }),
    }) as ContentBlock);
  };
  const round = (key: string, said: string, images: ContentBlock[]): ContentBlock[] => [...calls(key), ...results(key, said, images)];
  /** The text of a round as it should be sent, `lines` being what its split result says. */
  const expectedRound = (lines: string, place = 1): string =>
    `<function_results>\n${IDS.map((id, k) => open + (k === place ? lines : `plain ${id}`) + close).join('')}</function_results>`
      // The formatter trims the newline a turn would end with, before the images.
      .replace('\n<image>', '<image>');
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
    for (const [ceiling, newer, kept] of [[5, 2, ['a1', 'a2', 'a3']], [2, 0, ['a2', 'a3']], [5, 3, ['a3']], [5, 4, []]] as const) {
      for (const said of ['', 'three shots']) {
        await withManager(async (cm) => {
          cm.addMessage('User', [text('go')]);
          const stored = round('r', said, [png('a1'), png('a2'), png('a3')]);
          cm.addMessage('Claude', stored);
          if (newer > 0) cm.addMessage('User', Array.from({ length: newer }, () => png('z0')));
          const { messages, xml, native, xmlText } = await sent(cm);
          assert.equal(imagesOf(messages).length, kept.length + newer);
          assert.deepEqual(xml, kept);
          assert.deepEqual(native, kept);
          const lines = [...(said ? [said] : []), ...Array(3 - kept.length).fill(PLACEHOLDER)].join('\n');
          assert.ok(xmlText.includes(expectedRound(lines + '<image>'.repeat(kept.length))), xmlText.slice(0, 1000));
          assert.equal(occurrences(xmlText, '<function_results>'), 1, 'the results replay once');
          if (kept.length === 3) assert.deepEqual(messages.slice(1, -1).flatMap((m) => m.content), stored, 'and one that loses no image replays as stored');
        }, new PassthroughStrategy({ imageCeiling: ceiling }));
      }
    }
  });

  it('a round right beside one that reads the same keeps its own text and images, under each strategy', async () => {
    const limits = { maxLiveImages: 3 };
    for (const strategy of [() => new PassthroughStrategy({ imageCeiling: 3 }), () => new WindowedPassthroughStrategy(limits),
      () => new AutobiographicalStrategy(limits), () => new AutobiographicalStrategy({ ...limits, adaptiveResolution: true })]) {
      for (const place of [0, 1, 2]) {
        const used = strategy();
        await withManager(async (cm) => {
          cm.addMessage('User', [text('go')]);
          // Calls in one message and results in the next, so the rounds' results are one run.
          cm.addMessage('Claude', [...calls('r'), ...calls('s')]);
          cm.addMessage('User', [...results('r', 'shots', [png('a1'), png('a2')], place), ...results('s', 'shots', [png('b1'), png('b2')], place)]);
          const { xml, native, xmlText } = await sent(cm);
          // Passthrough replaces a message's first images, the live windows its last.
          const first = used instanceof PassthroughStrategy;
          const kept = first ? ['a2', 'b1', 'b2'] : ['a1', 'a2', 'b1'];
          assert.deepEqual(native, kept, `${used.name}, split at ${place}`);
          assert.deepEqual(xml, kept, `${used.name}, split at ${place}`);
          const whole = expectedRound('shots<image><image>', place);
          const edited = expectedRound(`shots\n${PLACEHOLDER}<image>`, place);
          const two = first ? edited + whole : whole + edited;
          assert.equal(xmlText.slice(xmlText.indexOf('<function_results>')).replaceAll('</function_results>\n', '</function_results>').slice(0, two.length), two, `${used.name}, split at ${place}`);
          assert.equal(occurrences(xmlText, '<function_results>'), 2, `${used.name}, split at ${place}`);
          assert.equal(occurrences(xmlText, PLACEHOLDER), 1, `${used.name}, split at ${place}`);
        }, used);
      }
    }
  });

  it('releases the text where the results that share it are not whole rounds', () => {
    const shared = [...results('r', 'shots', [png('a1')]), ...results('s', 'shots', [png('b1'), png('b2')])];
    const strip = (content: ContentBlock[]) => replaceLiveImages(content, (i) => JSON.stringify(i).includes('b1'), PLACEHOLDER);
    const carriesRaw = (content: ContentBlock[]) => content.map((b) => 'rawXml' in b);
    assert.deepEqual(carriesRaw(strip(shared)), Array(6).fill(true));
    assert.deepEqual(carriesRaw(strip(shared.slice(1))), Array(5).fill(false), 'a result short');
    // Three and three, but with both splits in the first three: membrane would start its second block at the fourth.
    const moved = [shared[1]!, shared[4]!, shared[0]!, shared[2]!, shared[3]!, shared[5]!];
    assert.deepEqual(carriesRaw(strip(moved)), Array(6).fill(false), 'two splits in one round');
  });

  it('releases the text where the offset is not at a split', () => {
    const shared = results('r', 'a shot', [png('a1'), png('a2')]);
    const strip = (content: ContentBlock[]) => replaceLiveImages(content, (i) => JSON.stringify(i).includes('a1'), PLACEHOLDER);
    assert.ok(strip(shared).every((b) => 'rawXml' in b), 'a whole round, kept where the offset is right');
    const out = strip(shared.map((b) => 'rawXmlImagesAt' in b ? { ...b, rawXmlImagesAt: 5 } as ContentBlock : b));
    assert.ok(out.every((b) => !('rawXml' in b)));
    assert.deepEqual((out[1] as { content: unknown }).content, [text('a shot'), text(PLACEHOLDER), png('a2')]);
  });

  it('writes the placeholder into an error result split around its images too', () => {
    const head = '<function_results>\n<result>\n<tool_name>shot</tool_name>\n<error>\nfailed';
    const tail = '\n</error>\n</result>\n</function_results>';
    const failed = { type: 'tool_result', toolUseId: 'ra', isError: true, content: [text('failed'), png('a1'), png('a2')], rawXml: head + tail, rawXmlImagesAt: head.length };
    const [out] = replaceLiveImages([failed as unknown as ContentBlock], (i) => JSON.stringify(i).includes('a1'), PLACEHOLDER);
    const noted = `${head}\n${PLACEHOLDER}`;
    assert.deepEqual(out, { ...failed, content: [text('failed'), text(PLACEHOLDER), png('a2')], rawXml: noted + tail, rawXmlImagesAt: noted.length });
  });
});
