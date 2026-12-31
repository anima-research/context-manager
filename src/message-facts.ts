/**
 * What planning a context asks of a message's content, kept beside the message so that the content
 * itself can stay in the store until something reads it.
 *
 * Facts hold what was measured, never what a setting made of it: a block's estimate is the raw one,
 * before calibration. They are derived from the message as stored, and kept under its place in the
 * store's log, which never comes to hold anything else, so they can be thrown away and never go stale.
 */
import type { JsStore } from '@animalabs/chronicle';
import type { ContentBlock } from '@animalabs/membrane';
import type { MessageMetadata, StoredMessage, StoredMessageInternal } from './types/index.js';
import { imagesIn, inlineImageBytes } from './inline-images.js';
import { holdsSystemChange } from './system-changes.js';

/** A tool call or result: its place in the content, whether it's a result, its id, and a call's tool. */
export type ToolFact = [index: number, result: boolean, id: string, name?: string];
/** An image: the tool result that holds it, or null; its inline characters; its price. */
export type ImageFact = [group: string | null, bytes: number, price: number];

export interface MessageFacts {
  /** Each block's raw estimate; a number where there is one block. */
  tokens: number | number[];
  /** estimateTextOnlyTokens. */
  text: number;
  salience: number;
  tools?: ToolFact[];
  images?: ImageFact[];
  systemChange?: true;
}

/** Marks an object as made from a light message. A private field, so that no copy, comparison or listing of the object sees it. */
class Mark extends (function (object: object) { return object; } as unknown as new (object: object) => object) {
  #light: LightMessage;
  constructor(object: object, light: LightMessage) {
    super(object);
    this.#light = light;
  }
  static of(object: object): LightMessage | undefined { return #light in object ? object.#light : undefined; }
}

/** A message's facts, where it is one whose content is in the store. A copy of it, whose content may differ, has none. */
export function factsOf(message: object): MessageFacts | undefined { return Mark.of(message); }

export function messageHoldsSystemChange(message: { content: readonly ContentBlock[] }): boolean {
  const facts = factsOf(message);
  return facts ? facts.systemChange === true : holdsSystemChange(message.content);
}

/** The estimate a message cap is held against. */
export function textOnlyTokens(msg: StoredMessage): number {
  let tokens = 0;
  for (const block of msg.content) {
    if (block.type === 'text') {
      tokens += Math.ceil(block.text.length / 4);
    } else if (block.type === 'thinking') {
      tokens += Math.ceil(block.thinking.length / 4);
    } else if (block.type === 'tool_use') {
      tokens += Math.ceil(JSON.stringify(block.input).length / 4) + 20;
    } else if (block.type === 'tool_result') {
      if (typeof block.content === 'string') {
        tokens += Math.ceil(block.content.length / 4);
      }
    }
  }
  return tokens;
}

/** How far a message's payload is kept nowhere but here (the strategy's staticSalience). */
export function staticSalience(msg: StoredMessage): number {
  let totalChars = 0;
  let externalChars = 0;
  for (const block of msg.content) {
    const b = block as {
      type?: string;
      text?: string;
      input?: unknown;
      content?: unknown;
    };
    switch (b.type) {
      case 'text': {
        const t = b.text ?? '';
        totalChars += t.length;
        // Fenced code blocks.
        const fences = t.split('```');
        for (let i = 1; i < fences.length; i += 2) externalChars += fences[i].length;
        // Bare link-drop lines (the URL is the payload).
        for (const line of t.split('\n')) {
          const trimmed = line.trim();
          if (/^https?:\/\/\S+$/.test(trimmed)) externalChars += trimmed.length;
        }
        break;
      }
      case 'tool_use': {
        const n = JSON.stringify(b.input ?? {}).length;
        totalChars += n;
        externalChars += n;
        break;
      }
      case 'tool_result': {
        const n =
          typeof b.content === 'string'
            ? b.content.length
            : JSON.stringify(b.content ?? '').length;
        totalChars += n;
        externalChars += n;
        break;
      }
      case 'image':
      case 'generated_image': {
        // Estimate parity with the renderer's flat image cost. An image is
        // payload a summary can't carry, so it counts as fully externalized,
        // wherever its bytes sit: an image's in a blob, at a URL or inline,
        // a generated image's always inline. A generated image goes to the
        // provider as an image and is priced as one.
        totalChars += 6400; // ≈1600 tokens × 4 chars
        externalChars += 6400;
        break;
      }
      default: {
        const t = (b as { text?: string }).text ?? '';
        totalChars += t.length;
      }
    }
  }
  if (totalChars <= 0) return 1;
  const externalized = Math.min(1, externalChars / totalChars);
  // Fully-externalized content bottoms out at 0.2 — cheap, never free
  // (hard protections, not salience, are what make content unfoldable).
  return Math.max(0.2, 1 - 0.8 * externalized);
}

export function measure(message: StoredMessage, rawTokens: (block: ContentBlock) => number): MessageFacts {
  const { content } = message;
  const tokens = content.map(rawTokens);
  const facts: MessageFacts = {
    tokens: tokens.length === 1 ? tokens[0]! : tokens,
    text: textOnlyTokens(message),
    salience: staticSalience(message),
  };
  const tools: ToolFact[] = [];
  const images: ImageFact[] = [];
  content.forEach((block, i) => {
    if (block.type === 'tool_use') tools.push([i, false, block.id, block.name]);
    else if (block.type === 'tool_result') tools.push([i, true, block.toolUseId]);
    for (const image of imagesIn([block])) {
      const price = image.type === 'generated_image' ? 1600 : (image as { tokenEstimate?: number }).tokenEstimate ?? 1600;
      images.push([block.type === 'tool_result' ? block.toolUseId : null, inlineImageBytes(image), price]);
    }
  });
  if (tools.length > 0) facts.tools = tools;
  if (images.length > 0) facts.images = images;
  if (holdsSystemChange(content)) facts.systemChange = true;
  return facts;
}

/** A message's content and metadata as read from the store. */
export interface Loaded { internal: StoredMessageInternal; content: ContentBlock[] }

/** A chronicle that says where each item of a list is kept, and reads items there. */
export interface PlacedStore {
  getStateItemPlaces?(stateId: string): Buffer | null;
  getItemsAtPlaces(places: number[]): Buffer;
  putDerived(name: string, data: Buffer, replace: boolean): void;
  getDerived(name: string): Buffer[];
}

export function placesOf(store: PlacedStore, stateId: string): number[] | null {
  const buffer = store.getStateItemPlaces?.(stateId);
  return buffer ? Array.from(new BigUint64Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length) as ArrayBuffer), Number) : null;
}

export function itemsAt(store: PlacedStore, places: number[]): unknown[] {
  return JSON.parse(store.getItemsAtPlaces(places).toString('utf8')) as unknown[];
}

/** Whether a handle can no longer read: it was closed, or its branch deleted. Older chronicles say that a handle is closed without a code. */
const isGone = (error: unknown): boolean => {
  const { code, message } = error as { code?: string; message?: string };
  return code === 'StoreClosed' || code === 'BranchNotFound' || /has been closed|^Branch not found/i.test(message ?? '');
};

/**
 * The handle light messages are read through. A derived store shares its parent's messages, and either's
 * handle may go first, so when this one is gone another store's that still has them takes its place.
 */
export class Handles {
  private others: Array<WeakRef<JsStore>> = [];
  constructor(private store: JsStore) {}
  add(store: JsStore): void {
    this.others = this.others.filter((other) => other.deref());
    this.others.push(new WeakRef(store));
  }
  use<T>(read: (store: JsStore) => T): T {
    try {
      return read(this.store);
    } catch (error) {
      if (!isGone(error)) throw error;
      for (const other of this.others) {
        const store = other.deref();
        if (!store) continue;
        try {
          const value = read(store);
          this.store = store;
          return value;
        } catch (failure) {
          if (!isGone(failure)) throw failure;
        }
      }
      throw error;
    }
  }
}

/** A whole number JSON.parse can't give as the store's own read does, which gives a BigInt. */
const LONG_NUMBER = /[\[:,]\s*-?\d{16}/;
function holdsLongNumber(value: unknown): boolean {
  if (typeof value === 'number') return Number.isInteger(value) && !Number.isSafeInteger(value);
  return typeof value === 'object' && value !== null && Object.values(value).some(holdsLongNumber);
}

/** Items as JSON.parse reads them, with null for one that holds a number it reads another way than the store does. */
export function itemsAlikeAt(store: PlacedStore, places: number[]): unknown[] {
  const text = store.getItemsAtPlaces(places).toString('utf8');
  const items = JSON.parse(text) as unknown[];
  return LONG_NUMBER.test(text) ? items.map((item) => (holdsLongNumber(item) ? null : item)) : items;
}

const RECENT_BYTES = 32 << 20;

/** Keeps a message's loaded form as long as its content or a block of it, so rereading gives the same objects. */
const heldBy = new WeakMap<object, Loaded>();

/** The characters of the media in a message's content. */
function mediaSize(content: readonly ContentBlock[]): number {
  let size = 0;
  for (const block of content) {
    const { source, data, content: inner } = block as { source?: { data?: string }; data?: unknown; content?: unknown };
    size += (source?.data?.length ?? 0) + (typeof data === 'string' ? data.length : 0) + (Array.isArray(inner) ? mediaSize(inner as ContentBlock[]) : 0);
  }
  return size;
}

/** Reads light messages' content. It holds the store's handles and nothing of the listing, since every light message holds it. */
export class LightReader {
  private readonly recent: Array<[Loaded, number]> = [];
  private recentBytes = 0;

  constructor(readonly handles: Handles, private readonly contentOf: (internal: StoredMessageInternal) => ContentBlock[]) {}

  private fetch(light: LightMessage): [Loaded, number] {
    const text = this.handles.use((store) => (store as JsStore & PlacedStore).getItemsAtPlaces([light.place])).toString('utf8');
    const internal = (JSON.parse(text) as StoredMessageInternal[])[0]!;
    return [{ internal, content: this.contentOf(internal) }, text.length];
  }

  /** The content for one reader alone. */
  own(light: LightMessage): Loaded { return this.fetch(light)[0]; }

  /** The content, which stays while anyone holds it or a block of it. */
  read(light: LightMessage): Loaded {
    const [loaded, length] = this.fetch(light);
    light.loaded = new WeakRef(loaded);
    heldBy.set(loaded.content, loaded);
    for (const block of loaded.content) heldBy.set(block, loaded);
    // The latest ones stay too: one pass of a compile often comes back to what another read.
    const size = length + mediaSize(loaded.content);
    this.recent.push([loaded, size]);
    this.recentBytes += size;
    while (this.recentBytes > RECENT_BYTES) this.recentBytes -= this.recent.shift()![1];
    return loaded;
  }
}

/** A property that is read when it's first asked for, and is the object's own from then on. */
function whenAsked(object: object, key: string, read: () => unknown): void {
  const own = (value: unknown): void => { Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true }); };
  Object.defineProperty(object, key, { enumerable: true, configurable: true, get() { const value = read(); own(value); return value; }, set: own });
}

const CONTENT: PropertyDescriptor = {
  enumerable: true, configurable: true,
  get(this: object) { return Mark.of(this)!.load().content; },
};

/**
 * A stored message whose content and larger metadata are in the store, read when asked for. It stands
 * for the record in the store's listing, and `toStored` gives the message its readers see.
 */
export class LightMessage implements MessageFacts {
  /** The message readers see, once made. */
  view: StoredMessage | null = null;
  loaded: WeakRef<Loaded> | null = null;
  tokens: number | number[];
  text: number;
  salience: number;
  tools: ToolFact[] | undefined;
  images: ImageFact[] | undefined;
  systemChange: true | undefined;

  constructor(
    readonly place: number, readonly id: string, readonly sequence: number, readonly timestamp: number, readonly participant: string,
    /** Its other small fields, where it has any. */
    readonly rest: Partial<StoredMessageInternal> | undefined,
    /** Its metadata: a shape and a place in the table; a shape of -1 where it has none. */
    readonly table: MetadataTable, readonly shape: number, readonly at: number,
    facts: MessageFacts,
    private readonly reader: LightReader,
  ) {
    ({ tokens: this.tokens, text: this.text, salience: this.salience, tools: this.tools, images: this.images, systemChange: this.systemChange } = facts);
  }

  load(): Loaded { return this.loaded?.deref() ?? this.reader.read(this); }

  get content(): StoredMessageInternal['content'] { return this.load().internal.content; }
  get metadata(): MessageMetadata | undefined { return this.view ? this.view.metadata : this.table.make(this); }
  get causedBy(): string[] | undefined { return this.rest?.causedBy; }
  get bodyGroupId(): string | undefined { return this.rest?.bodyGroupId; }
  get shardIndex(): number | undefined { return this.rest?.shardIndex; }
  get shardCount(): number | undefined { return this.rest?.shardCount; }
  get currentResolution(): number | undefined { return this.rest?.currentResolution; }
  get lockedByAgent(): boolean | undefined { return this.rest?.lockedByAgent; }

  /** The message every reader of the listing shares. */
  toStored(): StoredMessage {
    if (this.view) return this.view;
    this.view = this.make((view) => {
      Object.defineProperty(view, 'content', CONTENT);
      view.metadata = this.table.make(this);
    });
    new Mark(this.view, this);
    return this.view;
  }

  /** A message of its own, as a lookup gives: changing it changes nothing here. */
  toOwn(): StoredMessage {
    let loaded: Loaded | undefined;
    const load = (): Loaded => (loaded ??= this.reader.own(this));
    return this.make((message) => {
      whenAsked(message, 'content', () => load().content);
      if (this.shape < 0) message.metadata = undefined;
      else whenAsked(message, 'metadata', () => load().internal.metadata);
    });
  }

  private make(fill: (view: StoredMessage) => void): StoredMessage {
    const view = { id: this.id, sequence: this.sequence, participant: this.participant } as StoredMessage;
    fill(view);
    view.timestamp = new Date(this.timestamp);
    view.causedBy = this.rest?.causedBy;
    if (this.rest) {
      const { bodyGroupId, shardIndex, shardCount, currentResolution, lockedByAgent } = this.rest;
      if (bodyGroupId !== undefined) view.bodyGroupId = bodyGroupId;
      if (shardIndex !== undefined) view.shardIndex = shardIndex;
      if (shardCount !== undefined) view.shardCount = shardCount;
      if (currentResolution !== undefined) view.currentResolution = currentResolution;
      if (lockedByAgent !== undefined) view.lockedByAgent = lockedByAgent;
    }
    return view;
  }
}

/** A metadata value whose JSON is longer than this stays in the store. */
const SMALL = 64;

/** Which fields a message's metadata has, in order, and which of them are small. */
interface Shape { keys: string[]; small: boolean[] }

/**
 * The small metadata of many messages, each value kept once. A message's metadata made from it has
 * every field, in order; one that isn't small is read from the store when asked for.
 */
export class MetadataTable {
  readonly shapes: Shape[] = [];
  /** A list or an object as its JSON in a list, so that each message gets its own. */
  readonly values: unknown[] = [];
  at: Int32Array | number[] = [];
  private readonly getters = new Map<string, PropertyDescriptor>();

  static from(saved: { shapes: Shape[]; values: unknown[]; at: number[] }): MetadataTable {
    const table = new MetadataTable();
    (table as { shapes: Shape[] }).shapes = saved.shapes;
    (table as { values: unknown[] }).values = saved.values;
    table.at = Int32Array.from(saved.at);
    return table;
  }

  make(light: LightMessage): MessageMetadata | undefined {
    if (light.shape < 0) return undefined;
    const { keys, small } = this.shapes[light.shape]!;
    let at = light.at;
    const out: Record<string, unknown> = {};
    let whole = true;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (small[i]) {
        const value = this.values[this.at[at++]!];
        out[key] = Array.isArray(value) ? JSON.parse(value[0] as string) : value;
        continue;
      }
      let getter = this.getters.get(key);
      if (!getter) {
        getter = { enumerable: true, configurable: true, get(this: object) { return (Mark.of(this)!.load().internal.metadata as Record<string, unknown>)[key]; } };
        this.getters.set(key, getter);
      }
      Object.defineProperty(out, key, getter);
      whole = false;
    }
    if (!whole) new Mark(out, light);
    return out as MessageMetadata;
  }
}

/** Fills a table. Separate from it, since finding a value again takes as much memory as the values. */
export class TableBuilder {
  readonly table = new MetadataTable();
  private readonly shapeIds = new Map<string, number>();
  private readonly valueIds = new Map<string, number>();

  add(metadata: object | undefined): [shape: number, at: number] {
    if (!metadata) return [-1, 0];
    const keys = Object.keys(metadata);
    const json = keys.map((key) => JSON.stringify((metadata as Record<string, unknown>)[key]));
    return this.keep(keys, json.map((text) => text !== undefined && text.length <= SMALL), json);
  }

  /** A message's metadata from the table it has. */
  take({ table, shape, at }: LightMessage): [shape: number, at: number] {
    if (shape < 0) return [-1, 0];
    const { keys, small } = table.shapes[shape]!;
    return this.keep(keys, small, keys.map((_, i) => {
      if (!small[i]) return '';
      const value = table.values[table.at[at++]!];
      return Array.isArray(value) ? value[0] as string : JSON.stringify(value);
    }));
  }

  private keep(keys: string[], small: boolean[], json: string[]): [shape: number, at: number] {
    const { shapes, values } = this.table;
    const places = this.table.at as number[];
    const name = JSON.stringify([keys, small]);
    let shape = this.shapeIds.get(name);
    if (shape === undefined) {
      this.shapeIds.set(name, (shape = shapes.length));
      shapes.push({ keys, small });
    }
    const at = places.length;
    json.forEach((text, i) => {
      if (!small[i]) return;
      let id = this.valueIds.get(text);
      if (id === undefined) {
        this.valueIds.set(text, (id = values.length));
        values.push(/^[[{]/.test(text) ? [text] : JSON.parse(text));
      }
      places.push(id);
    });
    return [shape, at];
  }
}

interface Columns {
  version: number;
  place: number[]; id: string[]; sequence: number[]; timestamp: number[]; participant: number[]; participants: string[];
  tokens: Array<number | number[]>; text: number[]; salience: number[]; shape: number[]; at: number[];
  table: { shapes: Shape[]; values: unknown[]; at: number[] };
  sparse: Record<number, Pick<LightMessage, 'rest' | 'tools' | 'images' | 'systemChange'>>;
}

/** Counts up whenever what a fact holds, or how one is measured, changes. */
const VERSION = 6;

export function encode(messages: readonly LightMessage[]): string {
  const seen = new Map<string, number>();
  const builder = new TableBuilder();
  const c: Columns = {
    version: VERSION, place: [], id: [], sequence: [], timestamp: [], participant: [], participants: [],
    tokens: [], text: [], salience: [], shape: [], at: [], sparse: {}, table: { shapes: builder.table.shapes, values: builder.table.values, at: builder.table.at as number[] },
  };
  messages.forEach((m, i) => {
    let p = seen.get(m.participant);
    if (p === undefined) { seen.set(m.participant, (p = seen.size)); c.participants.push(m.participant); }
    const [shape, at] = builder.take(m);
    c.place.push(m.place); c.id.push(m.id); c.sequence.push(m.sequence); c.timestamp.push(m.timestamp); c.participant.push(p);
    c.tokens.push(m.tokens); c.text.push(m.text); c.salience.push(m.salience); c.shape.push(shape); c.at.push(at);
    const { rest, tools, images, systemChange } = m;
    if (rest || tools || images || systemChange) c.sparse[i] = { rest, tools, images, systemChange };
  });
  return JSON.stringify(c);
}

export function decode(text: string, reader: LightReader): LightMessage[] {
  const c = JSON.parse(text) as Columns;
  if (c.version !== VERSION) return [];
  const table = MetadataTable.from(c.table);
  return c.place.map((place, i) => {
    const s = c.sparse[i];
    return new LightMessage(place, c.id[i]!, c.sequence[i]!, c.timestamp[i]!, c.participants[c.participant[i]!]!, s?.rest, table, c.shape[i]!, c.at[i]!,
      { tokens: c.tokens[i]!, text: c.text[i]!, salience: c.salience[i]!, tools: s?.tools, images: s?.images, systemChange: s?.systemChange }, reader);
  });
}

const positionsOf = new WeakMap<object, readonly number[]>();

/** systemChangePositions (system-changes.ts), from the facts where a message has them. */
export function systemChangePositions(messages: readonly StoredMessage[]): readonly number[] {
  const known = positionsOf.get(messages);
  if (known) return known;
  const positions: number[] = [];
  for (let i = 0; i < messages.length; i++) if (messageHoldsSystemChange(messages[i]!)) positions.push(i);
  positionsOf.set(messages, positions);
  return positions;
}
