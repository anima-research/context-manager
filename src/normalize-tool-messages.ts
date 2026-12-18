import { isDeepStrictEqual } from 'node:util';
import type { ContentBlock } from '@animalabs/membrane';
import { releaseEditedRawForms } from './raw-forms.js';

/**
 * Anthropic-API shape requires `tool_use` blocks in assistant turns and
 * `tool_result` blocks in user turns, with each tool_result in the message
 * *immediately following* its tool_use. claude.ai exports bundle the entire
 * tool cycle into a single assistant message, and any downstream consumer
 * that ferries those messages through unchanged hits a 400.
 *
 * This helper walks a list of messages and, for every non-user message
 * containing one or more `tool_result` blocks, splits it so:
 *
 *   - blocks before the first tool_result stay under the original participant
 *   - each run of consecutive tool_results becomes its own `user` message
 *   - blocks after the tool_results go back to the original participant
 *
 * Messages that are already user-side or that don't contain tool_results
 * pass through unchanged. The participant-name check is case-insensitive
 * (matching the convention used elsewhere in CM) so it works regardless
 * of whether the session uses 'user', 'User', or some custom label.
 *
 * Called by:
 *   - `ContextManager.compile()` — live session path, prevents the
 *     bundled-cycle 400 for already-imported sessions.
 *   - `AutobiographicalStrategy.compressChunkHierarchical()` — defense in
 *     depth at the compression LLM call site.
 *   - `AutobiographicalStrategy.executeMerge()` — same, at the merge call site.
 *
 * For new imports, conhost's `scripts/import-claudeai-export.ts` already
 * splits at ingest time so Chronicle stores hold API-shape messages. This
 * runtime pass handles legacy sessions imported before that fix landed,
 * and acts as a safety net for any future bundling source.
 */
export function splitMixedToolMessages<T extends { participant: string; content: ContentBlock[] }>(
  messages: readonly T[],
): Array<{ participant: string; content: ContentBlock[] }> {
  const out: Array<{ participant: string; content: ContentBlock[] }> = [];
  for (const msg of messages) {
    const isUser = msg.participant.toLowerCase() === 'user';
    if (isUser || !msg.content.some((b) => b.type === 'tool_result')) {
      out.push({ participant: msg.participant, content: msg.content });
      continue;
    }
    let preTool: ContentBlock[] = [];
    let pendingResults: ContentBlock[] = [];
    const flushPre = () => {
      if (preTool.length > 0) {
        out.push({ participant: msg.participant, content: preTool });
        preTool = [];
      }
    };
    const flushResults = () => {
      if (pendingResults.length > 0) {
        out.push({ participant: 'user', content: pendingResults });
        pendingResults = [];
      }
    };
    for (const block of msg.content) {
      if (block.type === 'tool_result') {
        flushPre();
        pendingResults.push(block);
      } else {
        flushResults();
        preTool.push(block);
      }
    }
    flushResults();
    flushPre();
  }
  return out;
}

/**
 * Which call each tool result answers, for blocks in send order. A result
 * answers the nearest call before it with its id. So a call is answered only
 * by results that come before the next call with its id, and a result with no
 * call before it with its id answers none. Ids can repeat: a provider that
 * leaves a streamed call's id out can mint the same id in every response.
 *
 * Returns, for each block, the index of the call it answers, or undefined for
 * a call, a result that answers none, and any other block. The count of
 * answered calls, this module's strip and pairing repair's look-ahead all
 * pair by it.
 */
export function answeredCallIndexes(blocks: readonly ContentBlock[]): Array<number | undefined> {
  const latest = new Map<string, number>();
  return blocks.map((block, i) => {
    if (block.type === 'tool_use') {
      latest.set((block as { id: string }).id, i);
      return undefined;
    }
    return block.type === 'tool_result' ? latest.get((block as { toolUseId: string }).toolUseId) : undefined;
  });
}

/**
 * Strip each `tool_use` that no `tool_result` in the message list answers,
 * and each `tool_result` that answers no `tool_use` there. A result answers
 * the nearest call before it with its id (answeredCallIndexes), so a call is
 * kept only if a result with its id follows it before the next call with
 * that id, and a result only if a call with its id comes before it. If
 * stripping leaves a message with no blocks, replace its content with a
 * placeholder text block so the message stays structurally valid
 * (collapse/rendering paths assume non-empty content).
 *
 * Why this exists: the Anthropic API requires every `tool_use` to be
 * followed by its `tool_result` in the immediately-next message (and every
 * `tool_result` to follow its `tool_use`). Two ways this becomes a problem
 * in compression:
 *
 *   - chunk boundaries: the chunker can cut a cycle, leaving a `tool_use`
 *     at the tail of chunk N and its `tool_result` at the head of N+1.
 *     `rebuildChunks` defers closing on a `tool_use`, so a result in the
 *     next message rides along. The cut still comes between them where
 *     parallel results are stored one to a message, or where a long reply
 *     is stored in pieces, whose calls are on the first. A `tool_use` in
 *     the very last message of the store has no result yet.
 *   - any future call site that builds a request from raw messages without
 *     also handling cycle pairing.
 *
 * The placeholder is intentionally generic ("[tool call omitted]") rather
 * than naming a specific cause: this function fires for the chunk-boundary
 * case AND the very-last-message case AND any future not-yet-anticipated
 * source of unpaired blocks. Anything more specific would mislead the
 * debugger reading the compressed conversation later.
 *
 * A result with its call before it in `stored`, the store's messages, goes as
 * text instead of being dropped, or the summarizer would never see it. A call
 * in one of the `held` messages is given by its id alone: the request leaves
 * those out.
 */
export function stripUnpairedToolBlocks<T extends { participant: string; content: ContentBlock[] }>(
  messages: readonly T[],
  stored: ReadonlyArray<{ id: string; content: ContentBlock[] }> = [],
  held: ReadonlySet<string> = new Set(),
): Array<{ participant: string; content: ContentBlock[] }> {
  const starts: number[] = [];
  const blocks: ContentBlock[] = [];
  for (const msg of messages) {
    starts.push(blocks.length);
    for (const block of msg.content) blocks.push(block);
  }
  const paired = new Set<number>();
  answeredCallIndexes(blocks).forEach((call, at) => {
    if (call === undefined) return;
    paired.add(call);
    paired.add(at);
  });
  let results: ReturnType<typeof storedResults> | undefined;
  return messages.map((msg, m) => {
    let stripped = false;
    const trimmed = msg.content.flatMap((block, b): ContentBlock[] => {
      if ((block.type !== 'tool_use' && block.type !== 'tool_result') || paired.has(starts[m]! + b)) return [block];
      stripped = true;
      return block.type === 'tool_result' ? lateResultAsText(block, (results ??= storedResults(stored, held))) : [];
    });
    if (!stripped) {
      return { participant: msg.participant, content: msg.content };
    }
    return {
      participant: msg.participant,
      // A dropped block may share its raw replay form with a block that stays
      // (one <function_calls> holds several invokes); the survivors give it up
      // so the dropped block doesn't ship with them (see raw-forms.ts).
      content: trimmed.length > 0
        ? releaseEditedRawForms(msg.content, trimmed)
        : [{ type: 'text', text: '[tool call omitted]' }],
    };
  });
}

type ToolUse = Extract<ContentBlock, { type: 'tool_use' }>;
type ToolResult = Extract<ContentBlock, { type: 'tool_result' }>;

/**
 * The stored results under their ids, each with the call it answers
 * (answeredCallIndexes): null where a held message has it, undefined where
 * none comes before it.
 */
function storedResults(stored: ReadonlyArray<{ id: string; content: ContentBlock[] }>, held: ReadonlySet<string>) {
  const latest = new Map<string, ToolUse | null>();
  const results = new Map<string, Array<{ result: ToolResult; call: ToolUse | null | undefined }>>();
  for (const msg of stored) {
    for (const block of msg.content) {
      if (block.type === 'tool_use') latest.set(block.id, held.has(msg.id) ? null : block);
      else if (block.type === 'tool_result') {
        const sameId = results.get(block.toolUseId) ?? [];
        sameId.push({ result: block, call: latest.get(block.toolUseId) });
        results.set(block.toolUseId, sameId);
      }
    }
  }
  return results;
}

/** A result sent apart from its call, as text that names the call or gives its id, or nothing where no stored call with its id comes before it. */
function lateResultAsText(result: ToolResult, stored: ReturnType<typeof storedResults>): ContentBlock[] {
  const sameId = stored.get(result.toolUseId) ?? [];
  // The request can hold a copy of the store's block: a clone, or one read before a removal. The stored
  // results equal to it decide then, or all with its id, and the call is named only if they agree on it.
  const own = sameId.filter((one) => one.result === result);
  const equal = own.length > 0 ? own : sameId.filter((one) => isDeepStrictEqual(one.result, result));
  const calls = [...new Set((equal.length > 0 ? equal : sameId).map((one) => one.call))];
  if (calls.every((call) => call === undefined)) return [];
  const call = calls.length === 1 ? calls[0] : null;
  const named = call ? `${call.name} ${JSON.stringify(call.input)}` : result.toolUseId;
  const content: ContentBlock[] = typeof result.content === 'string' ? [{ type: 'text', text: result.content }] : result.content;
  return [
    { type: 'text', text: `[${result.isError ? 'Error' : 'Result'} from an earlier tool call: ${named}]\n` },
    // Quoted, so no line of a tool's output can pass for a message. Formatters can refuse other blocks outside a result.
    ...content.map((block): ContentBlock => block.type === 'image' ? block
      : { type: 'text', text: block.type === 'text' ? JSON.stringify(block.text) : `[${block.type} not shown]` }),
  ];
}
