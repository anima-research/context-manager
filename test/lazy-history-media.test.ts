/**
 * A message read from the store holds no media of its own: an image's (or
 * other media's) base64 is read when its `data` is read, through the resolve
 * cache, so a history of hundreds of images isn't all in memory for as long
 * as the store is open. What reads it gets what it got before; the image
 * strip's estimates, which weigh and tell apart every image in a history,
 * do it without reading any image's data.
 */

import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, existsSync } from 'node:fs';
import type { ContentBlock } from '@animalabs/membrane';
import { JsStore } from '@animalabs/chronicle';
import { AutobiographicalStrategy, ContextManager, PassthroughStrategy, blockAsStored } from '../src/index.js';
import { imagePayload, inlineImageBytes } from '../src/inline-images.js';

const STORE = './test-lazy-history-media';
function cleanup(): void {
  if (existsSync(STORE)) rmSync(STORE, { recursive: true, force: true });
}

/** A PNG-signed payload of `size` bytes, distinct per `seed`. */
function png(seed: number, size = 4096): string {
  const bytes = Buffer.alloc(size, seed & 0xff);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
  bytes.writeUInt32BE(seed, 8);
  return bytes.toString('base64');
}
function image(seed: number, size?: number): ContentBlock {
  return { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: png(seed, size) } } as ContentBlock;
}

/** Counts the store's blob reads while `run` runs. */
function countingBlobReads<T>(run: () => T): { result: T; reads: number } {
  const proto = JsStore.prototype as unknown as { getBlob: (hash: string) => Buffer | null };
  const original = proto.getBlob;
  let reads = 0;
  proto.getBlob = function (this: unknown, hash: string) { reads++; return original.call(this, hash); };
  try {
    return { result: run(), reads };
  } finally {
    proto.getBlob = original;
  }
}

/**
 * Runs `run` on a chronicle whose stores answer getBlobLen with `len`, or,
 * without it, on one that doesn't have the call.
 */
function withBlobLen<T>(len: (() => number | null) | undefined, run: () => T): T {
  const proto = JsStore.prototype as unknown as { getBlobLen?: (hash: string) => number | null };
  const original = Object.getOwnPropertyDescriptor(proto, 'getBlobLen');
  Object.defineProperty(proto, 'getBlobLen', { value: len, configurable: true, writable: true });
  try {
    return run();
  } finally {
    if (original) Object.defineProperty(proto, 'getBlobLen', original);
    else delete proto.getBlobLen;
  }
}

/** A store of `count` messages, each with one image, reopened so nothing of the writes is cached. */
async function historyOfImages(count: number, size?: number): Promise<void> {
  const manager = await ContextManager.open({ path: STORE, strategy: new PassthroughStrategy() });
  for (let i = 0; i < count; i++) {
    manager.addMessage(i % 2 ? 'assistant' : 'user', [{ type: 'text', text: `message ${i}` }, image(i, size)]);
  }
  manager.close();
}

describe('media read lazily from the store', () => {
  beforeEach(cleanup);
  after(cleanup);

  it('materializes a history of images without reading one', async () => {
    await historyOfImages(30);
    const manager = await ContextManager.open({ path: STORE, strategy: new PassthroughStrategy() });
    try {
      const { result: messages, reads } = countingBlobReads(() => manager.getAllMessages());
      assert.equal(messages.length, 30);
      assert.equal(reads, 0, 'no image was read to materialize the history');
      const source = (messages[3]!.content[1] as { source: object }).source;
      assert.equal(typeof Object.getOwnPropertyDescriptor(source, 'data')?.get, 'function', 'the view holds an accessor, not the data');
    } finally {
      manager.close();
    }
  });

  it('reads back what it read back before, through a spread, JSON and deep equality', async () => {
    await historyOfImages(3);
    const manager = await ContextManager.open({ path: STORE, strategy: new PassthroughStrategy() });
    try {
      const block = manager.getAllMessages()[1]!.content[1]!;
      const expected = blockAsStored(image(1));
      assert.deepStrictEqual(block, expected);
      assert.deepStrictEqual({ ...block }, expected);
      assert.deepStrictEqual(structuredClone(block), expected);
      assert.equal(JSON.stringify(block), JSON.stringify(expected), 'same keys, same order');
      assert.deepStrictEqual(Object.keys((block as { source: object }).source), ['type', 'data', 'mediaType']);
    } finally {
      manager.close();
    }
  });

  it('weighs and keys an image without reading its data, as its data would', async () => {
    await historyOfImages(4, 3001);
    const manager = await ContextManager.open({ path: STORE, strategy: new PassthroughStrategy() });
    try {
      const images = manager.getAllMessages().map((m) => m.content[1]!);
      // Without getBlobLen the first weighing reads each blob's bytes once for its length; none is encoded.
      const first = countingBlobReads(() => withBlobLen(undefined, () => images.map((b) => inlineImageBytes(b))));
      assert.equal(first.reads, images.length);
      const again = countingBlobReads(() => images.map((b) => [inlineImageBytes(b), imagePayload(b)]));
      assert.equal(again.reads, 0, 'weighing again and keying read nothing');
      // The weight is the data's length, padding included.
      for (const [i, b] of images.entries()) {
        assert.equal(first.result[i], png(i, 3001).length);
        assert.equal(first.result[i], (b as { source: { data: string } }).source.data.length);
      }
      // The same blob keys the same, a copy of its block too; another blob keys otherwise.
      const sameBlob = manager.getAllMessages().map((m) => m.content[1]!);
      assert.equal(imagePayload(sameBlob[2]!), imagePayload(images[2]!));
      assert.equal(imagePayload({ ...images[2]! } as ContentBlock), imagePayload(images[2]!));
      assert.notEqual(imagePayload(images[1]!), imagePayload(images[2]!));
      // Data assigned replaces the blob's: the source is keyed and weighed by it from then on.
      const assigned = images[0] as { source: { data: string } };
      assigned.source.data = 'AAAA';
      assert.equal(imagePayload(images[0]!), 'AAAA');
      assert.equal(inlineImageBytes(images[0]!), 4);
    } finally {
      manager.close();
    }
  });

  it('asks a store that can say it for an image\'s length, and reads no image to weigh it', async () => {
    await historyOfImages(4, 3001);
    const manager = await ContextManager.open({ path: STORE, strategy: new PassthroughStrategy() });
    try {
      const images = manager.getAllMessages().map((m) => m.content[1]!);
      const { result, reads } = countingBlobReads(() => withBlobLen(() => 3001, () => images.map((b) => inlineImageBytes(b))));
      assert.equal(reads, 0);
      assert.deepEqual(result, images.map((_, i) => png(i, 3001).length));
    } finally {
      manager.close();
    }
  });

  it('gives each reference to one unsigned blob the type it declares, whichever is read first', async () => {
    const types = ['image/bmp', 'image/x-ms-bmp'];
    const blocks = types.map((mediaType) => ({ type: 'image', source: { type: 'base64', mediaType, data: Buffer.from('BM made up').toString('base64') } }) as ContentBlock);
    const writer = await ContextManager.open({ path: STORE, strategy: new PassthroughStrategy() });
    writer.addMessage('user', blocks);
    writer.close();
    for (const order of [[0, 1], [1, 0]]) {
      const manager = await ContextManager.open({ path: STORE, strategy: new PassthroughStrategy() });
      try {
        const content = manager.getAllMessages()[0]!.content as Array<{ source: { mediaType: string } }>;
        for (const i of order) assert.equal(content[i]!.source.mediaType, types[i], `read in the order ${order}`);
      } finally {
        manager.close();
      }
    }
  });

  it('lets go of the media it cached when its manager closes, but not of a parent\'s when a derived one does', async () => {
    await historyOfImages(1);
    const store = JsStore.openOrCreate({ path: STORE });
    try {
      const manager = await ContextManager.open({ store, strategy: new PassthroughStrategy() });
      const block = manager.getAllMessages()[0]!.content[1] as { source: { data: string } };
      const read = () => countingBlobReads(() => block.source.data);
      assert.equal(read().reads, 1);
      const child = await manager.derive({ branch: 'child', strategy: new PassthroughStrategy() });
      child.close();
      assert.equal(read().reads, 0, 'the parent still has what it cached');
      manager.close();
      const after = read();
      assert.equal(after.reads, 1, 'nothing is cached past the close');
      assert.equal(after.result, png(0), 'the store its host still has open is read');
    } finally {
      store.close();
    }
  });

  it('strips a history of images by its estimates encoding only the images it sends', async () => {
    await historyOfImages(40, 20_000);
    const strategy = new AutobiographicalStrategy({
      headWindowTokens: 0,
      recentWindowTokens: 1_000_000,
      maxLiveImages: 3,
      autoTickOnNewMessage: false,
      maxSpeculativeL1s: 0,
    } as never);
    // An image's base64 exists in memory once its bytes are encoded: count
    // the encodes of image-sized buffers from the open through a compile.
    const original = Buffer.prototype.toString;
    let encoded = 0;
    Buffer.prototype.toString = function (this: Buffer, ...args: unknown[]) {
      if (args[0] === 'base64' && this.length >= 20_000) encoded++;
      return (original as (...a: unknown[]) => string).apply(this, args);
    } as typeof original;
    let manager: ContextManager | undefined;
    try {
      manager = await ContextManager.open({ path: STORE, strategy: strategy as never });
      const result = await manager.compile({ maxTokens: 1_000_000, reserveForResponse: 1000 });
      const sent = result.messages.flatMap((m) => m.content).filter((b) => b.type === 'image').length;
      assert.equal(sent, 3, 'the strip keeps maxLiveImages');
      assert.ok(encoded <= sent, `encoded ${encoded} of the history's 40 images for the ${sent} the compile sends`);
    } finally {
      Buffer.prototype.toString = original;
      manager?.close();
    }
  });

  it('reads its media from the store, so not once the store is closed', async () => {
    await historyOfImages(2);
    const manager = await ContextManager.open({ path: STORE, strategy: new PassthroughStrategy() });
    const [first, second] = manager.getAllMessages().map((m) => m.content[1] as { source: { data: string } });
    const copy = structuredClone(first!); // a copy taken while it is open keeps its data
    manager.close();
    assert.equal(copy.source.data, png(0));
    // Read before the close or not: nothing is cached past it.
    assert.throws(() => first!.source.data, /closed/i);
    assert.throws(() => second!.source.data, /closed/i);
  });

  it('throws for a blob the store lost when its data is read or it is weighed', async () => {
    await historyOfImages(1);
    const manager = await ContextManager.open({ path: STORE, strategy: new PassthroughStrategy() });
    try {
      const block = manager.getAllMessages()[0]!.content[1] as { source: { data: string } };
      const proto = JsStore.prototype as unknown as { getBlob: (hash: string) => Buffer | null };
      const original = proto.getBlob;
      proto.getBlob = () => null;
      try {
        assert.throws(() => block.source.data, /Blob not found/);
        assert.throws(() => withBlobLen(() => null, () => inlineImageBytes(block)), /Blob not found/);
      } finally {
        proto.getBlob = original;
      }
    } finally {
      manager.close();
    }
  });
});
