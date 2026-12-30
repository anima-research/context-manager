import type {
  ContextStrategy,
  StrategyContext,
  ReadinessState,
  MessageStoreView,
  ContextLogView,
  TokenBudget,
  ContextEntry,
  StoredMessage,
  SelectOptions,
} from '../types/index.js';
import { OverBudgetError } from '../adaptive/picker.js';
import { roomUnderRequestLimit } from '../request-limit.js';
import { holdsSystemChange, systemChangePositions } from '../system-changes.js';
import { cleanStarts, stripUnpairedToolBlocks } from '../normalize-tool-messages.js';

/**
 * Simple passthrough strategy that copies all messages to context, but for
 * a tool_result that answers no tool_use before it in the view, which it
 * leaves out (a message that held nothing else sends `[tool call omitted]`).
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
    const messages = stripUnpairedToolBlocks(store.getAll(), { keepCalls: true });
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
