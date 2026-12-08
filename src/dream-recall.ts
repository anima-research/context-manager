/**
 * The rule a host can have appended to every compression instruction so
 * that a memory never turns a dream into a fact (AutobiographicalConfig.
 * dreamRecallRule). A dream here is a scene the agent dreamt: a host may
 * store dreams as rows of their own, keep them out of the strategy's view
 * (ContextStrategy.viewFilter) and show them in a block of their own, but
 * the agent still speaks of them, and a host may keep them in the
 * conversation, so whatever reaches compression marked as a dream has to be
 * remembered as one. A dream kept in the conversation is labelled at the
 * start of its text ("[dream]", "[dream · DD.MM]"), so the label reaches
 * the summariser with it.
 */

/**
 * The built-in rule (`dreamRecallRule: true`), in English. A host whose
 * agent remembers in another language, or labels its dreams otherwise,
 * gives its own text (a string).
 */
export const DEFAULT_DREAM_RECALL_RULE =
  'Dreams: some of this material may be dreams, not events: text that starts with a dream label ' +
  '("[dream]", or "[dream · DD.MM]" with the day it was dreamt), text inside <dream> tags, anything said ' +
  'to have been dreamt ("I dreamt", "in my dream"), and the text given to or returned by a tool that records ' +
  'or generates a dream (such as dreams--record or dreams--dream): that text is a dream even with no label ' +
  'or tag. Retell a dream only as a dream, in the form "I dreamt that…" (with its day where it has one), ' +
  'never as something that happened, and never merge it into the account of real events. ' +
  'When you consolidate memories that already say something was dreamt, keep saying so.';

/**
 * The text `dreamRecallRule` appends: the built-in rule for `true`, the
 * trimmed string for a nonblank string, nothing otherwise.
 */
export function dreamRecallRuleText(setting: boolean | string | undefined): string | undefined {
  if (setting === true) return DEFAULT_DREAM_RECALL_RULE;
  if (typeof setting === 'string' && setting.trim()) return setting.trim();
  return undefined;
}
