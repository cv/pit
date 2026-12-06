# Context management

[Documentation index](README.md) · [`session` reference](reference.md#session)

Long coding sessions accumulate old file reads, build logs, and applied edits that get resent on every request. Pit exposes `session.*` methods so the agent can inspect what is in context, drop or summarize stale entries, and keep compact working notes without losing raw session history.

## Overview

A typical cleanup reads the outline, saves facts worth keeping in a note, and elides absorbed entries in one call:

```ts
async ({ session: { outline, setNote, elide } }) => {
  const view = await outline({ limit: 40 });
  const stale = view.entries
    .filter((entry) => entry.editable && entry.tokens > 2_000 && entry.role === "toolResult")
    .map((entry) => entry.id);

  await setNote("findings", "API routes live in src/http/; auth middleware is in src/auth.ts.");
  return stale.length > 0 ? elide(stale, { reason: "absorbed reads" }) : { kept: view.entries.length };
}
```

| Method                       | Purpose                                                        | Default timing           |
| ---------------------------- | -------------------------------------------------------------- | ------------------------ |
| `session.outline(options?)`  | Page model-visible entries with roles, tokens, and editability | Read-only                |
| `session.inspectEntry(id)`   | Page an entry's original text, even after elide or compaction  | Read-only                |
| `session.elide(ids, opts?)`  | Replace tool results or tool-calling turns with compact stubs  | End of run (`run_end`)   |
| `session.summarize(input)`   | Replace a closed range of completed agent turns with a summary | End of run (`run_end`)   |
| `session.setNote(key, text)` | Append, update, or remove (`null`) a keyed working note        | End of turn (`turn_end`) |
| `session.notes()`            | List live notes, pending changes, and remaining note budget    | Read-only                |
| `session.info()`             | Read session metadata, context usage, and prompt-cache state   | Read-only                |

## Eliding and summarizing

### `elide(ids, options?)`

Stages replacing up to 200 entries with compact stubs pointing back to `session.inspectEntry(id)`:

- **Tool results** become a stub such as `[Elided by the model · ~4.2K tokens · reason: stale log · original: session.inspectEntry("c3d4e5f6")]`.
- **Assistant tool calls** keep their text and signed thinking; their tool calls and matching tool results become one plain-text record ending in `already ran; writing this text runs nothing`. Eliding a call always elides its results together so no tool call is left unanswered and no stale call remains to copy.
- An optional `reason` is one line of at most 200 characters. Entries no larger than their stub and assistant entries without tool calls are rejected.
- If a model later ends a reply with an elided-call record written as text and makes no tool call, Pit appends a `pit.imitated-call` notice explaining that nothing ran and asks once for another response.

### `summarize({ from, to, summary, when? })`

Stages replacing a contiguous range of completed agent turns with a summary written by the model:

- The range must start at an assistant entry, keep every tool call paired with its results, and exclude user messages, notes, other extensions' messages, and the running turn.
- The range's first assistant entry keeps its tool calls and carries the summary, its results become elision stubs, and the rest of the range is omitted.
- The summary must be smaller than the entries it replaces and at most `0.8 ×` the compaction `reserveTokens`, capped at the model's output limit (`13,107` tokens with default settings).
- A range that contains an earlier summary absorbs it, so a lossy summary can be replaced cleanly. `inspectEntry` on the first entry lists every entry the summary covers.

## Timing and prompt-cache cost

Context edits are staged while a TypeScript call runs and apply only if that call succeeds. A failed call, `/tree` change, new session, or reload discards staged edits. A target can be staged only once until its edit applies.

| `when` option                                 | Receipt `appliesAt` | Behavior                                                                                                                                                                                       |
| --------------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"end"` _(default for `elide` / `summarize`)_ | `run_end`           | Waits until the agent settles, so the rewrite lands on the next prompt (often after cache expiry). Once context reaches 50% of the window, deferred edits apply at the next turn end instead.  |
| `"now"` _(always used for `setNote`)_         | `turn_end`          | Applies before the next model request in the current run. Worthwhile early in a long run when the smaller prompt pays back the cache rewrite (~`15 × reprefillTokens ÷ tokensFreed` requests). |

### How `cacheMode` estimates re-prefill cost

`session.outline()`, edit receipts, and applied `pit.context-edit` entries report `reprefillTokens` and the `cacheMode` assumed for the active model's API:

| `cacheMode`   | Applies to                                                                                      | Re-prefill estimate                                                                                               |
| ------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `breakpoints` | Anthropic Messages, Bedrock Converse, and OpenAI-compatible APIs with Anthropic `cache_control` | Whole conversation after the system prompt (Pi places breakpoints at tools, system prompt, and last user message) |
| `prefix`      | OpenAI Responses and other Chat Completions APIs                                                | From the earliest changed entry through the leaf                                                                  |
| `unknown`     | Other APIs                                                                                      | Whole conversation as an upper bound                                                                              |

Adding a new note appends at the end of context, so it re-prefills only the note in every mode.

`session.info().cache` and `session.outline().cache` also report whether the prompt cache is `warm` (idle time under the model's `promptCache` lifetime for the active retention tier: `long` when `PI_CACHE_RETENTION=long`, else `short`), `cold` (expired, compacted, or after another model's request), or `unknown`. During a tool call the request just ran, so it usually reads `warm`.

## Working notes

`session.setNote(key, content)` stores keyed working memory rendered to the model as `<model-note key="…">`:

- **Append-only updates:** Changing a note appends a new entry (`version="n" replaces="earlier"`) without mutating earlier entries, preserving the cached prefix. Passing `null` appends a removal entry.
- **Garbage collection:** `session.notes()` returns only each key's newest version, and `session.outline()` marks older versions `superseded`. Superseded entries drop automatically during a context rewrite in the same batch (under `prefix` caching, only those after the earliest change) or when adding a version would push total visible versions over budget (`droppedEntries`). All versions of a removed key drop together.
- **Limits and durability:** Keys are 1–64 letters, digits, `.`, `_`, or `-`. Each branch keeps at most 32 live notes, sharing a token budget of `max(4,096, 10% of the context window)`. Notes are branch-local and automatically re-appended if compaction summarizes them away.

## Pressure notices and history guarantees

- **Pressure notices:** When context first crosses 50% or 75% of the window—or 200K tokens in windows larger than 400K—Pit appends a short `pit.context-pressure` notice at turn end pointing to these methods. Notices are skipped on turns that already apply edits or were aborted, and reset after compaction removes them.
- **Protected entries:** User messages, other extensions' messages, compaction summaries, notes, and the running turn cannot be elided or summarized.
- **Non-destructive history:** Edits are recorded as branch-local `context_edit` entries and summarized in a `pit.context-edit` transcript row. The chat view, raw history, exports, and usage accounting stay unchanged, and `/tree` back to before an edit restores the originals. For the model, edits are one-way: `inspectEntry` reads original text without putting it back into context.

On [pi-durable hosts](durable.md#context-editing-and-notes), the same `session.*` APIs work on durable conversations, plus older finished runs collapse automatically.
