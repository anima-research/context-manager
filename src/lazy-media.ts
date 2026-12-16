/**
 * What a media source read from the store (BlobManager's lazy read of a
 * blob reference) says about itself without reading its data: the key that
 * identifies its image (imagePayload) and its inline size
 * (inlineImageBytes). A source that has it reads `data` only when `data` is
 * read, so the code that weighs and tells apart every image in a history
 * (the image strip's estimates) doesn't encode every image to do it.
 *
 * Kept under a symbol, not enumerable: spreads, `JSON.stringify`,
 * `structuredClone` and deep equality see the source as before. A copy of
 * the source (a spread of it) is a plain one: it has the data, read once,
 * and no marker, so it is keyed by its data, as before.
 */
export const LAZY_BLOB: unique symbol = Symbol('context-manager.lazyBlob');

export interface LazyBlob {
  /** What identifies the image: the blob's hash, in a form no base64 data
   *  can equal (':' isn't in the base64 alphabet). */
  readonly key: string;
  /** The length its `data` has once read, without reading it after the first time. */
  base64Length(): number;
}

/** The marker of a source read lazily from the store, if it is one. */
export function lazyBlobOf(source: unknown): LazyBlob | undefined {
  return typeof source === 'object' && source !== null
    ? (source as { [LAZY_BLOB]?: LazyBlob })[LAZY_BLOB]
    : undefined;
}
