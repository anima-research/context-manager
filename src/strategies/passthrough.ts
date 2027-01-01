import type {
  ContextStrategy,
  ImageCeilings,
  StrategyContext,
  ReadinessState,
  MessageStoreView,
  ContextLogView,
  TokenBudget,
  ContextEntry,
  StoredMessage,
  SelectOptions,
} from '../types/index.js';
import type { ContentBlock } from '@animalabs/membrane';
import { OverBudgetError } from '../adaptive/picker.js';
import { roomUnderRequestLimit } from '../request-limit.js';
import { holdsSystemChange, systemChangePositions } from '../system-changes.js';
import { cleanStarts, stripUnpairedToolBlocks } from '../normalize-tool-messages.js';
import { imagesIn, inlineImageBytes, replaceLiveImages } from '../inline-images.js';
import { DEFAULT_IMAGE_BYTE_CEILING, DEFAULT_IMAGE_CEILING, resolveLiveImageLimits } from '../live-image-limits.js';
import { IMAGE_PLACEHOLDER } from './windowed-passthrough.js';

/** Options for {@link PassthroughStrategy}. */
export interface PassthroughOptions {
  /**
   * The image ceilings, as `AutobiographicalConfig.imageCeiling` and
   * `imageByteCeiling`: the most images, and the most of their inline
   * payload, the strategy sends of the agent's window. They don't bound a
   * whole request: documents, images inside opaque provider items, and what
   * a caller injects or appends aren't counted. `imageCeilings()` reports them.
   * Defaults 500 images and 24 MiB; 0 = no ceiling, and a value that isn't 0
   * or a finite number above it takes the default.
   */
  imageCeiling?: number;
  imageByteCeiling?: number;
}

/** The share of each ceiling that older messages' images are trimmed to when one is passed. */
const TRIM_TO = 0.8;

/**
 * The messages with the images past the image ceilings replaced by the
 * placeholder, every image counted, nested in a tool_result or not.
 *
 * Were only the excess replaced, each new image at a ceiling would replace
 * one more old one: the request would change from there, which rewrites the
 * prompt cache, and with thinking binding costs the replies after it their
 * thinking, at every image. So the images go in batches, as the memory
 * strategy's imageStripHysteresisRatio takes them (stripReplayAtLimits): the
 * messages are replayed oldest first, and a message that brings the images
 * past a ceiling has the oldest replaced until both ceilings are met at
 * TRIM_TO. That message's own images are replaced only as far as the
 * ceilings themselves ask. The cut rests on the messages up to it alone, so
 * it's the same after a restart, and as messages are added it only moves
 * forward: an image once replaced stays so. Only an edit or a removal of a
 * message, older or newer, can bring one back. An image larger than the
 * whole byte ceiling is always replaced, and not counted.
 *
 * A message that loses no image is returned as it is, and one that does as a
 * copy, so the store's own is untouched.
 */
function withinImageCeilings(messages: readonly StoredMessage[], ceilings: ImageCeilings): readonly StoredMessage[] {
  const maxImages = ceilings.imageCeiling || Infinity;
  const maxBytes = ceilings.imageByteCeiling || Infinity;
  const fitsAlone = (image: ContentBlock): boolean => inlineImageBytes(image) <= maxBytes;
  /** Every image that fits alone, oldest first: the message it's in, and its size. */
  const images: Array<{ at: number; size: number }> = [];
  let cut = 0; // images[cut..] are sent
  let bytes = 0;
  messages.forEach(({ content }, at) => {
    for (const image of imagesIn(content)) {
      if (!fitsAlone(image)) continue;
      const size = inlineImageBytes(image);
      images.push({ at, size });
      bytes += size;
    }
    const over = (share: number): boolean => images.length - cut > maxImages * share || bytes > maxBytes * share;
    if (!over(1)) return;
    // Ends at this message's newest image at the latest, which fits alone.
    while (over(images[cut]!.at < at ? TRIM_TO : 1)) bytes -= images[cut++]!.size;
  });

  let seen = 0;
  const pastCeiling = (image: ContentBlock): boolean => !fitsAlone(image) || seen++ < cut;
  return messages.map((msg) => {
    const stored = msg.content;
    const content = replaceLiveImages(stored, pastCeiling, IMAGE_PLACEHOLDER);
    if (content === stored) return msg;
    // Read by name, since a spread misses a field a class holds behind a getter.
    const { id, sequence, participant, timestamp } = msg;
    return { ...msg, id, sequence, participant, timestamp, content };
  });
}

/**
 * Simple passthrough strategy that copies all messages to context, but for
 * a tool_result that answers no tool_use before it in the view, which it
 * leaves out (a message that held nothing else sends `[tool call omitted]`),
 * and for images past the image ceilings (by default 500 images and 24 MiB
 * of inline payload: base64 characters, or the payload characters of a data
 * URL, not final request bytes; see live-image-limits.ts), which it sends as
 * the other strategies' text placeholder. When a new message passes a
 * ceiling, the oldest images go, until those left fit 80% of both, so the
 * request then only grows until a ceiling is passed again. Each such trim
 * changes the request from the first image it replaces: the prompt cache is
 * rewritten from there, and with thinking binding on, the replies after it
 * lose their thinking for good. The images are counted over the agent's
 * whole window, messages the token budget then leaves out included. There
 * is no smaller live-image limit here. Messages are priced as they're sent,
 * placeholders included.
 * When they don't all fit, the most recent that do, from a message where no
 * tool_result it sends has its tool_use left out (cleanStarts).
 * No compression, no background work. Always ready.
 * Good for testing and simple use cases.
 */
export class PassthroughStrategy implements ContextStrategy {
  readonly name = 'passthrough';
  /**
   * Renders history raw; when it cannot all fit, the oldest is not rendered,
   * but for its system changes, and when those alone, or those and the
   * newest conversation message, can't fit, a committing select refuses with
   * OverBudgetError. It refuses the same way without changes where the newest
   * message answers a call in an earlier message and doesn't fit with every
   * message back to the latest start that keeps every tool result with its
   * call: the messages between the call and its result count too.
   */
  readonly renderedForms = ['raw', 'omitted'] as const;

  private readonly ceilings: ImageCeilings;

  constructor(options: PassthroughOptions = {}) {
    const { ceiling } = resolveLiveImageLimits({
      maxLiveImages: 0,
      maxLiveImageBytes: 0,
      imageCeiling: options.imageCeiling ?? DEFAULT_IMAGE_CEILING,
      imageByteCeiling: options.imageByteCeiling ?? DEFAULT_IMAGE_BYTE_CEILING,
    });
    this.ceilings = { imageCeiling: ceiling.images, imageByteCeiling: ceiling.bytes };
  }

  /**
   * The image ceilings select keeps the images it sends within (see
   * ContextStrategy.imageCeilings), as it applies them: a malformed one at
   * its default, a fraction floored.
   */
  imageCeilings(): ImageCeilings {
    return { ...this.ceilings };
  }

  checkReadiness(): ReadinessState {
    return { ready: true };
  }

  async onNewMessage(message: StoredMessage, ctx: StrategyContext): Promise<void> {
    // No-op: context is rebuilt on select(). There is deliberately no
    // onPresented beside it, so a subclass that overrides this still hears
    // each row of this manager's slot as it enters the window, at the add
    // in legacy mode and at its presentation once a host presents rows (a
    // row of an auxiliary slot is heard only when a host presents it:
    // ContextStrategy.onNewMessage).
  }

  select(
    store: MessageStoreView,
    _log: ContextLogView,
    budget: TokenBudget,
    opts?: SelectOptions,
  ): ContextEntry[] {
    // Before anything is priced, here or in selectFromEnd, so the budget counts what is sent.
    const messages = withinImageCeilings(stripUnpairedToolBlocks(store.getAll(), { keepCalls: true }), this.ceilings);
    const entries: ContextEntry[] = [];
    let totalTokens = 0;
    const maxTokens = roomUnderRequestLimit(store, budget.reserveForResponse, budget.maxTokens - budget.reserveForResponse, opts);

    // Add messages until we hit the budget
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      const tokens = store.estimateTokens(msg);

      if (totalTokens + tokens > maxTokens) {
        // If we're over budget, start from the end and work backwards
        break;
      }

      entries.push({
        index: i,
        sourceMessageId: msg.id,
        sourceRelation: 'copy',
        participant: msg.participant,
        content: msg.content,
      });

      totalTokens += tokens;
    }

    // If we hit the limit before adding all messages,
    // keep the most recent ones that fit
    if (entries.length < messages.length) {
      return this.selectFromEnd(store, messages, maxTokens, opts);
    }

    return entries;
  }

  /**
   * Select messages from the end when we can't fit everything. A system
   * change before the cut is kept too, in its order ahead of the rest: it
   * changes the tools and system text everything after it was read with
   * (system-changes.ts). Its tokens are set aside first, and when they alone
   * exceed the budget a committing select refuses: only the caller, by
   * consolidating its changes, can clear that. A change is no conversation
   * message, so when the newest conversation message doesn't fit beside
   * them a committing select refuses too, as the windowed strategy does: a
   * budget refusal, which a newer conversation message that fits clears
   * while they leave room, unless a tool result in it answers a call in what
   * was refused. Without changes, it refuses only where the newest message
   * holds a tool result whose call is in an earlier message, and the
   * messages from that call (or an earlier one, where pairs overlap) through
   * the newest, those between included, don't fit together: the result
   * doesn't go out alone, and a request with no message fails at the
   * provider for a reason that doesn't name the budget. Any other newest
   * message that doesn't fit leaves a request with no message. Where a change
   * can go in a request is membrane's to say (after a user turn): this
   * strategy can't tell a user participant from another, and membrane refuses
   * a request holding a change it can't place. The window starts only where no
   * tool_result it sends has its tool_use left out (cleanStarts), so a cut
   * across a call and its result leaves both out, and the newest conversation
   * message counts with every message back to the latest start that keeps
   * every tool result with its call.
   */
  private selectFromEnd(store: MessageStoreView, messages: readonly StoredMessage[], maxTokens: number, opts?: SelectOptions): ContextEntry[] {
    const clean = cleanStarts(messages);
    const changes = systemChangePositions(messages);
    let changeTokens = 0;
    for (const i of changes) changeTokens += store.estimateTokens(messages[i]!);
    let totalTokens = changeTokens;
    if (totalTokens > maxTokens && changes.length > 0 && !opts?.dryRun) {
      throw new OverBudgetError({
        budget: maxTokens,
        actual: totalTokens,
        stage: 'Passthrough kept only its system changes',
        clearedBy: [],
        diagnostics: { headTokens: totalTokens, tailTokens: 0, middleTokens: 0, middleChunkCount: 0, deepestLevel: 0 },
      });
    }

    // Work backwards from the most recent
    let start = messages.length;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]!;
      if (holdsSystemChange(msg.content)) continue; // counted above
      const tokens = store.estimateTokens(msg);

      if (totalTokens + tokens > maxTokens) {
        break;
      }

      totalTokens += tokens;
      if (clean[i]) start = i;
    }
    // A store of changes alone gets here only when they're over the budget:
    // select() sends every message when all fit. A committing select refused
    // them above, and a dry one skips this refusal too.
    if (start === messages.length && !opts?.dryRun) {
      let newest = messages.length - 1;
      while (holdsSystemChange(messages[newest]!.content)) newest--;
      let unit = newest;
      while (unit > 0 && (!clean[unit] || holdsSystemChange(messages[unit]!.content))) unit--;
      if (changes.length > 0 || unit < newest) {
        let unitTokens = 0;
        for (let i = unit; i < messages.length; i++) if (!holdsSystemChange(messages[i]!.content)) unitTokens += store.estimateTokens(messages[i]!);
        const what = changes.length > 0 ? 'its system changes and the newest conversation message' : 'the newest message';
        const back = unit < newest ? ', back to the latest start that keeps every tool result with its call' : '';
        throw new OverBudgetError({
          budget: maxTokens,
          actual: changeTokens + unitTokens,
          stage: `Passthrough: ${what}${back}`,
          clearedBy: changeTokens < maxTokens ? ['newer-message'] : [],
          diagnostics: { headTokens: changeTokens, tailTokens: unitTokens, middleTokens: 0, middleChunkCount: 0, deepestLevel: 0 },
        });
      }
    }

    const entries: ContextEntry[] = [];
    const add = (i: number): void => {
      const msg = messages[i]!;
      entries.push({
        index: i,
        sourceMessageId: msg.id,
        sourceRelation: 'copy',
        participant: msg.participant,
        content: msg.content,
      });
    };
    for (const i of changes) if (i < start) add(i);
    for (let i = start; i < messages.length; i++) add(i);
    return entries;
  }
}
