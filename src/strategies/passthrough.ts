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
import { hasImage, inlineImageBytes, replaceLiveImages } from '../inline-images.js';
import { DEFAULT_IMAGE_BYTE_CEILING, DEFAULT_IMAGE_CEILING } from '../live-image-limits.js';
import { IMAGE_PLACEHOLDER } from './windowed-passthrough.js';

/**
 * The messages with every image past the image ceilings replaced by the
 * placeholder, decided as the other strategies' live windows decide it:
 * newest message first, every image counted, nested in a tool_result or not,
 * and an image that would pass a ceiling replaced. A message that loses no
 * image is returned as it is, and one that does as a copy, so the store's
 * own is untouched.
 */
function withinImageCeilings(messages: readonly StoredMessage[]): readonly StoredMessage[] {
  let images = 0;
  let bytes = 0;
  const pastCeiling = (image: ContentBlock): boolean => {
    const size = inlineImageBytes(image);
    if (images >= DEFAULT_IMAGE_CEILING || bytes + size > DEFAULT_IMAGE_BYTE_CEILING) return true;
    images++;
    bytes += size;
    return false;
  };
  const out = [...messages];
  for (let i = out.length - 1; i >= 0; i--) {
    const msg = out[i]!;
    if (!hasImage(msg.content)) continue;
    const content = replaceLiveImages(msg.content, pastCeiling, IMAGE_PLACEHOLDER);
    if (content === msg.content) continue;
    // Read by name, since a spread misses a field a class holds behind a getter.
    const { id, sequence, participant, timestamp } = msg;
    out[i] = { ...msg, id, sequence, participant, timestamp, content };
  }
  return out;
}

/**
 * Simple passthrough strategy that copies all messages to context, but for
 * a tool_result that answers no tool_use before it in the view, which it
 * leaves out (a message that held nothing else sends `[tool call omitted]`),
 * and for the images past the image ceilings (500 images and 24 MiB of
 * inline payload: base64 characters, or the payload characters of a data
 * URL, not final request bytes; see live-image-limits.ts), counted newest
 * message first, which it sends as the other strategies' text placeholder.
 * It has no smaller live-image window of its own, and the ceilings aren't
 * settings here. Messages are priced as they're sent, placeholders included.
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

  /** The image ceilings select keeps the images it sends within (see ContextStrategy.imageCeilings). */
  imageCeilings(): ImageCeilings {
    return { imageCeiling: DEFAULT_IMAGE_CEILING, imageByteCeiling: DEFAULT_IMAGE_BYTE_CEILING };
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
    const messages = withinImageCeilings(stripUnpairedToolBlocks(store.getAll(), { keepCalls: true }));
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
