import { describeThrown } from './describe-thrown.js';

/**
 * A call met chronicle's lost durability: an fsync of its log failed, and the
 * failure stands. `cause` is chronicle's error, whose message this one has;
 * `code` is the one chronicle gives it from 0.7.
 *
 * Thrown by ContextManager's addMessage, editMessage, removeMessage(s),
 * presentRows, the retractions, acceptRound and sync, which also log a line,
 * at most one in five minutes for each manager. The manager looks only at the
 * error the outermost of these calls is about to throw:
 * - WriteLandedError, WriteOutcomeUnknownError and
 *   WindowWriteOutcomeUnknownError are thrown as themselves, since they say
 *   what the write left. Their `cause` is still chronicle's own error, and the
 *   line is logged for it.
 * - One of these calls made inside another on the same manager, from a
 *   listener or a hook, throws chronicle's own error, and logs nothing.
 * - It can't tell which store the error came from: another store's loss, thrown
 *   by host code the write runs (a hook, a getter of the arguments), is named
 *   and logged too.
 * - A loss the call catches, as a removal does its tombstone's, is logged as
 *   any other failure there, and the call succeeds.
 * The manager's other calls pass chronicle's error on.
 *
 * It doesn't mean nothing changed: chronicle refused one write, and the call's
 * earlier ones stand. An edit or a removal can have changed the message before
 * the context entries that copy it.
 *
 * On chronicle 0.8 or later each sync, and each write but a blob's, tries the
 * fsync again, and durable writes resume when one succeeds; on 0.6 and 0.7
 * only reopening the store resumes them. Reopening is the host's to do.
 *
 * From acceptRound, the round's record may be in the log already, its receipt
 * not announced. If the open store recovers, retry on the same manager with
 * the same provenance and the original arguments. After a reopen, first verify
 * that the state the compile describes survived (its branch, messages, window
 * and summaries), which acceptance doesn't check; if unsure, don't replay it.
 */
export class DurabilityLostError extends Error {
  readonly code = 'DurabilityLost';

  constructor(cause: unknown) {
    super(describeThrown(cause), { cause });
    this.name = 'DurabilityLostError';
  }
}

/**
 * Whether this is chronicle's error for a failed fsync of its log, not yet
 * named: by its code, or by its message for 0.6, which gives napi's
 * GenericFailure. The same message with another code is another error.
 */
export function isDurabilityLost(err: unknown): boolean {
  try {
    const { code } = err as { code?: unknown };
    if (code === 'DurabilityLost') return !(err instanceof DurabilityLostError);
    if (code !== undefined && code !== 'GenericFailure') return false;
    const { message } = err as { message?: unknown };
    return typeof message === 'string' && message.startsWith('Durability lost: fsync of the record log failed');
  } catch {
    return false; // a thrown value that can't be read isn't chronicle's
  }
}
