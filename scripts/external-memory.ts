/**
 * Install or edit an autobiographical memory whose text was written outside
 * the strategy's own compression calls, for work the provider refuses on
 * every attempt. For a STOPPED resident's store. The tree's shape stays the
 * strategy's: the operator supplies the text of work the strategy would do
 * itself, never a grouping of their own.
 *
 * Usage:
 *   node dist/scripts/external-memory.js export-request <store-path> --namespace <ns> [--message-slot isolated|shared]
 *       (--level <n> | --chunk <chunk-record-id>) --out <file> --model <model> --participant <name>
 *       [--recipe <recipe.json>] [--tools-log <log>]
 *   node dist/scripts/external-memory.js import <store-path> --namespace <ns> [--message-slot isolated|shared]
 *       --descriptor <file> --body-file <file> --by <who> [--note <text>] [--apply]
 *   node dist/scripts/external-memory.js edit <store-path> --namespace <ns> [--message-slot isolated|shared]
 *       --id <summary-id> --body-file <file> --by <who> [--note <text>] [--drop-response-content]
 *       [--expected-prior-sha256 <sha256>] [--apply]
 *
 * The invocation is checked whole before anything is opened, as
 * inspect-store's is: the subcommand, the store path, then only that
 * subcommand's options, each at most once and each with its value. The files
 * it names are read before the store is opened too. `--message-slot` is
 * settled as inspect-store settles it. `import` and `edit` are DRY RUNS
 * without `--apply`.
 *
 * export-request writes one JSON file to --out and nothing to the store's
 * memory:
 *   - `workItem`: the work, as `import` requires it back (level, ordered
 *     source ids, source level, the message id range, for an L1 its chunk
 *     record, and the sha256 of the request);
 *   - `request`: the request the strategy would send for it now, as it hands
 *     it to membrane (system, messages by participant, tools, model
 *     settings), to give to whatever writes the text instead;
 *   - `settings`: the strategy options, system prompt and tool definitions
 *     the request was built under, which `import` opens the store with.
 *   `--level <n>` is the next merge into L<n>, the first of: the group of
 *   the oldest merge-quarantine record at that level that holds its sources;
 *   the first queued merge into it that would still run; the group the merge
 *   check would queue now. `--chunk <id>` is the L1 of a chunk record no L1
 *   covers yet, quarantined or not. The request is the resident's only under
 *   its settings: --model and --participant, --tools-log for its tool
 *   definitions, and --recipe for its system prompt and for the strategy
 *   options resident-settings.ts reads from `agent.strategy` (an option it
 *   doesn't read keeps the strategy's default, whatever the recipe says),
 *   all as drain-autobiographical reads them.
 *
 * import installs the text of --body-file as the summary of the work in
 * --descriptor (the file export-request wrote). It is refused unless the
 * strategy, under the same settings, would do that same work now and builds
 * the same request for it: a text written for a request whose history or
 * recalled memories have changed since (another import or an edit landed,
 * the resident ran) isn't its answer, and the request is exported again. A
 * dry run builds the request and makes the same checks. The text takes the
 * place of the provider's answer, so the summary is written as a native one
 * is, its sources parented, its chunk record marked and the quarantine of
 * its chunk or merge paid off, and the merge check runs after it as after
 * any summary. It carries no reasoning and no `provenance`, which records a
 * model's answer: `external` ({ by, at, note, requestHash }) records who
 * supplied it and the request it answers.
 *
 * edit replaces the text of one summary by id: lineage untouched, tokens
 * stamped from the new text, `external` ({ by, at, note }) set, and what
 * described the call that wrote the old text dropped (its `provenance`, its
 * split-stitch record). A summary that holds verbatim response blocks, or
 * that an entry carrying it holds them on, is refused unless
 * --drop-response-content drops them too, from it and each entry that
 * carries it. It refuses to edit a carrier
 * whose carried summary it holds. It prints the old
 * text's sha256 and length, and the summaries merged over the old text,
 * which it leaves as they are. With --expected-prior-sha256, it refuses the
 * edit where the old text has another sha256: a dry run ends by saying to
 * run the same command again with --apply, and with --expected-prior-sha256
 * and the sha256 of the old text that it read in place of any given before.
 * The store's history keeps the old text: the line printed after an applied
 * edit names the sequence to read the summaries state at (chronicle's
 * getStateJsonAt).
 *
 * For both, the text stored is the body file's, less the whitespace that
 * ends it: nothing is read out of it or stripped from it (a model's answer
 * loses a leading <thinking> wrapper; this text doesn't), and the line
 * printed gives the length and sha256 of what is stored.
 *
 * The store is opened audit-only (no frontier chunking), under a lock, and
 * the open still writes what any audit-only open does (see `auditOnly`),
 * with a note on stderr when it wrote; export-request and a dry run write
 * nothing else. Work the strategy would reach only by changing its own state
 * first (a merge group with a held source, which it would skip, queuing the
 * merge beside it) is refused with that reason, and the change isn't made.
 * Back the store up before --apply.
 *
 * Exit codes: 0 = done (or a dry run that would be); 2 = the store doesn't
 * settle the namespace or its message slot; 1 = a malformed invocation, an
 * unreadable file or store, or work refused, with the reason on stderr.
 */

import { main } from './external-memory-main.js';

main().then((code) => { process.exitCode = code; }, (error) => {
  console.error('FATAL:', error);
  process.exitCode = 1;
});
