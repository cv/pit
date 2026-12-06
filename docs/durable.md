# Pit on pi-durable hosts

Pit is a Pi extension, but its `typescript` tool also runs on hosts built on [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable), such as [pi-action](https://github.com/cv/pi-action), which keeps one durable conversation per GitHub issue or pull request. The `pit/durable` entry point exports a pi-durable extension: the tool, its usage guidelines, and the user and project function catalogs as prompt sections.

This page covers what works there, what doesn't, and the security differences from Pi. The [reference](reference.md) describes the globals themselves.

## Install and load

Install Pit next to pi-durable in the host project. Pit is not published to npm; install it from GitHub, pinned to a release tag (`github:cv/pit#vX.Y.Z`) for reproducible hosts:

```sh
npm install @earendil-works/pi-durable github:cv/pit
```

Pit has no install scripts, so `--ignore-scripts` installs it completely.

Pit runs from its TypeScript sources, so the host loads it through a TypeScript-aware loader such as [jiti](https://github.com/unjs/jiti), or Node's type stripping with a resolver that maps `./module.js` imports to `.ts` files. Then install the extension in the Harness registry:

```ts
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { createPitDurableExtension } from "pit/durable";

const registry = createRegistry();
registry.install(createPitDurableExtension({ trustProject: false }));
const harness = await Harness.open(storage, { models, registry }, context);
```

Hosts that load extensions generically find the entry in `package.json` under `pi.durable` and call its `createPiDurableExtension` export, an alias of `createPitDurableExtension`. Pi itself keeps loading `pi.extensions`.

The durable entry imports neither Pi's coding agent, Pi's TUI, nor TypeBox, and needs pi-durable only for types. npm still installs Pit's required peer dependencies (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox`) unless the host installs with `--legacy-peer-deps`; the durable entry never loads them.

## Options

| Option         | Default                                                                        | Effect                                                                                                                                                                                                                                                                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cwd`          | the call's environment, then the agent's, then the process's working directory | Working directory for programs, commands, and project functions.                                                                                                                                                                                                                                                                                                                     |
| `agentDir`     | `PI_CODING_AGENT_DIR`, else `~/.pi/agent`                                      | Where user functions (`functions/`) and the user-wide `pit.json` load from, as on Pi.                                                                                                                                                                                                                                                                                                |
| `trustProject` | `false`                                                                        | Loads the project's `.pi/pit.json` and `.pi/functions` and lets programs save project functions. Set it only for repositories whose code you would run anyway.                                                                                                                                                                                                                       |
| `ui`           | none                                                                           | How people answer questions: `ask` for asynchronous hosts, or blocking `confirm`, `select`, and `input` with the signatures of Pi's `ctx.ui`, plus `notify`. Without any, `ui.*` throws `UI is not available in this mode`, as on Pi without a UI. See [Questions](#questions).                                                                                                      |
| `log`          | none                                                                           | `info` and `warning` callbacks for what Pi would show as notifications: saved functions that failed to load, an unreadable `pit.json`, and project functions left unloaded by trust.                                                                                                                                                                                                 |
| `images`       | none                                                                           | An `ImageProcessor` that resizes and converts the images `workspace.viewImage` attaches to fit the model, such as `await createNodePiImages()` from `@earendil-works/pi-durable/images/pi-images/node` (or `createNodePhotonImages()` from `@earendil-works/pi-durable/images/node`). Without one, supported images within the byte limit attach as they are. See [Images](#images). |
| `hideTools`    | `true`                                                                         | Tools to stop offering to the model; they stay enabled for other tools. `true` hides pi-durable's coding tools (`read`, `write`, `edit`, `bash`, `powershell`), an array names the tools instead, and `false` hides none. See [Tools the model sees](#tools-the-model-sees).                                                                                                         |
| `collapse`     | `{ keepRuns: 1, minTokens: 32000 }`                                            | After each run, collapses the tool calls of finished runs older than the newest `keepRuns` to one line each, once the conversation's messages pass `minTokens`. `false` turns it off. See [Collapsing finished runs](#collapsing-finished-runs).                                                                                                                                     |

## Pi vs. pi-durable at a glance

| Area                        | On pi-durable hosts                                                                                                                                                                                                                                             |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Core globals**            | `workspace.*`, `shell.*`, `git.*`, `npm.*`, `gh.*`, `http.*`, and `runtime.*` run in the host process in the conversation's working directory. `runtime.completedCalls` stays in memory per host process.                                                       |
| **Saved functions**         | All scopes work (`functions.*`). Session functions persist as conversation entries; user and project functions load from disk.                                                                                                                                  |
| **Other tools (`tools.*`)** | Runs through `executeTool()` with Harness validation and hooks. Omits `typescript`, orchestrators (`codemode`, `tool_search`), and Pi/pi-durable coding built-ins (`read`, `write`, `edit`, `bash`, `powershell`, `grep`, `find`, `ls`). Listed in `pit_tools`. |
| **`context.get()`**         | Reports `mode: "durable"`, no session file, and an extra `hasUI` boolean (read with a cast until the shared type includes it).                                                                                                                                  |
| **`models.*`**              | `current` and `list` read the host catalog (every model is in scope). `models.set`, `listOfType`, `classify`, and `generateImages` throw `PitDurableUnavailableError`.                                                                                          |
| **`session.*`**             | `info`, `outline`, `inspectEntry`, `elide`, `summarize`, `setNote`, and `notes` work (see [Context editing and notes](#context-editing-and-notes)). `getName`, `setName`, and `compact` throw `PitDurableUnavailableError`.                                     |
| **`ui.*` & confirmations**  | Routed through the `ui` option (see [Questions](#questions)). Without `ui`, dialogs throw `UI is not available in this mode`.                                                                                                                                   |
| **Images**                  | `workspace.viewImage` and nested-tool images follow Pi's limits (10 MiB source, 5 MiB encoded, 8 images / 16 MiB per call). See [Images](#images).                                                                                                              |
| **Pi-only features**        | `commands.*` throws `PitDurableUnavailableError`. TUI renderers, `/functions`, `/pit-reflect`, Pit's skills, and catalog cache holding are absent (pi-durable sends changed sections as transcript deltas).                                                     |

Results are plain text for the model plus the same JSON `details` Pi's renderers read (value, progress, traces, timings, and saved-function changes). Command output streams through `output()` while a call runs, and failed calls return an error result whose text is the root error.

The `typescript` tool also attaches a `present` field (ignored by pi-durable) for hosts that render tool logs such as [pi-action's workflow log](https://github.com/cv/pi-action/blob/main/docs/extensions.md#show-tool-calls-in-the-workflow-log): `present.call(args)` formats the call title and body (program without the `// @pit:` header, plus `params`, `functionId`, and `saveOnly`), and `present.result(args, result)` formats the summary, injected functions, and returned value or error. Both accept stored pi-durable arguments and results even without Pit's `details`.

### Images

Pit recognizes PNG, JPEG, GIF, WebP, and BMP files by their magic bytes. How it prepares them depends on the `images` option:

- **With a processor**, such as `await createNodePiImages()` from `@earendil-works/pi-durable/images/pi-images/node` (or `createNodePhotonImages()` from `@earendil-works/pi-durable/images/node`), Pit hands it each image with the model's limits: pi-durable's defaults (2000×2000 pixels, 4.5 MiB encoded), overridden by the model's `inputLimits.images.resize` and capped at 5 MiB. The processor resizes and converts the image, and the result notes what changed and how to map coordinates back.
- **Without one**, PNG, JPEG, GIF, and WebP images within the encoded limit attach as they are, as pi-durable's `read` does without a processor. BMP and larger images fail with an error that says no processor is configured.

```ts
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";

registry.install(createPitDurableExtension({ images: await createNodePiImages() }));
```

### Tools the model sees

As on Pi, the model sees `typescript` and not the coding tools. By default Pit stops offering pi-durable's coding tools to the model: `read`, `write`, `edit`, `bash`, and `powershell`. It does this with pi-durable wraps that take `"model"` out of each tool's `callers`. The tools stay enabled, and other tools, such as `codemode`, can still call them through `executeTool()`.

- **`allowedTools`** from the user's `<agentDir>/pit.json` and, with `trustProject` and an explicit `cwd`, the project's `.pi/pit.json` names exceptions that stay offered, with the same precedence as on Pi: a project's list replaces the user's, `[]` clears it, and an invalid project file grants no exceptions. Pit reads these files once, when the host creates the extension. Without `cwd` the conversation's directory isn't known yet, so only the user file applies, and Pit warns through `log.warning` if `trustProject` is set.
- **`hideTools`** replaces the hide list, or turns hiding off with `false`. Pit never hides `typescript`, `codemode`, or `tool_search`.
- **Only named tools.** A wrap targets one exact tool name, so tools from other extensions stay offered unless `hideTools` names them. Pi instead hides every tool that isn't an explicit choice. A replacement `bash` from another extension is hidden too: wraps apply after every extension's tools are composed.
- **Model-only and deferred tools stay unchanged.** Hiding a tool that only the model may call (`callers: ["model"]`) would make it uncallable, and a deferred tool could no longer be loaded by `tool_search`, so Pit leaves both as they are.
- **The host can only narrow.** `AgentState.modelTools` filters the offered tools further, but can't offer a tool Pit hid; use `allowedTools` or `hideTools` instead. A host that removes `typescript` with `AgentState.tools` while keeping Pit selected leaves the model with no file or shell tools at all.
- **Pit owns the wrapped tools.** pi-durable names the last extension that provides or wraps a tool in its error reports, so a problem with `bash`, such as `invalid_structured_output`, names Pit.
- **Not a security boundary.** Hidden tools still run when another tool calls them, and Pit's own globals read files and run commands. Hiding changes what the model is offered, not what it can do.
- **Host effects move to Pit's process.** pi-durable's coding tools act in the host's `ExecutionEnv`; Pit's `workspace.*` and `shell.*` act in the process that runs the Harness. On a host whose environment is a container or remote machine, offer the coding tools with `allowedTools` or `hideTools: false`.

Existing conversations keep their history: earlier calls to a tool that is no longer offered stay in the transcript, and the next request offers the new tool set.

## Questions

A program asks a person through `ui.confirm`, `ui.select`, and `ui.input`, and Pit asks before `functions.promote` and project function removal. How the answer arrives depends on the host's `ui` option.

**Asynchronous hosts** implement `ask(question)`. A GitHub thread is one: people may answer hours later, so nothing waits on a timer, and no program is replayed.

1. Pit derives the question's key: the first 16 hex characters of `sha256(JSON.stringify([kind, title, detail]))`, where `detail` is the confirm message, the select options array, or the input placeholder (`null` without one).
2. If the conversation has an unused answer with that key, the call returns it. An answer is an entry of kind `ui.answer` with data `{ key, kind, answer, by?, url? }`: `answer` is a boolean for confirm and a string for select and input. pi-action writes it as the user message that delivers the answer. An answer of the wrong type is skipped.
3. Otherwise Pit calls `ask({ kind, key, title, message | options | placeholder })`, which posts the question and returns at once with `{ url? }`. Pit stops the program, so it cannot catch the question and carry on, and returns a result that is not an error: `Question posted: <title> (<url>). The answer will arrive as a later message; end your turn now.` The result sets `control: { terminate: true }`, so the run ends after this tool round. Calls the program completed before asking keep their effects, and `runtime.completedCalls` recovers their results. Staged context edits and saved-function changes of the stopped program are dropped, as for any program that does not finish.
4. When the answer arrives, the model runs the step again, and the same question returns the answer.

An answer is used once. Pit records each answer a call used as a `ui.answer-consumed` entry with data `{ key }`, but only if the call succeeds: a program that fails after reading an answer gets the same answer when it runs again. After a successful call used it, the same question is asked anew.

**Interactive hosts** implement blocking `confirm`, `select`, and `input`, which Pit uses only when `ask` is absent. While one waits for its answer, the program's `timeoutMs` deadline is paused; other host calls running meanwhile still count. On Pi the deadline does not pause.

`notify` works the same way on both kinds of host. `context.get().hasUI` is `true` when the host implements `ask` or any blocking dialog.

## Session functions

A saved session function is written to the conversation as a data-only entry of kind `pit-function-definitions`, with the same data as Pi's custom entry: `{ name, source }`, or `{ name, deleted: true }` for a removal. pi-durable appends data-only writes at once, even during a run, and the call waits for them before it reports the change.

The first call in a conversation, per host process, replays these entries from the conversation's whole fork-aware history, so a reopened Harness and a fork see what earlier calls saved, and a fork's later changes stay in the fork. Conversations stay in memory up to a bound, least recently used first out; an evicted conversation replays again on its next call.

## Context editing and notes

`session.*` reads the conversation's active context, from the newest compaction head through the tail, and rewrites it with pi-durable's context edits: an entry whose `edits` omit or replace earlier entries' model messages. Entry IDs are pi-durable's entry numbers, as strings. Entries stay append-only: `session.inspectEntry` still reads an edited entry's original.

- **`elide(ids)`** replaces a tool result with a stub that names its size and how to read the original, keeping the call answered. An assistant entry's tool calls become one plain-text note, and their results leave the context with them, so the model sees neither a call to copy nor an unanswered one. User messages, compaction summaries, host messages, and the turn running the call are protected.
- **`summarize({ from, to, summary })`** replaces a contiguous range: its first entry carries the summary and the rest are omitted. A range must keep each tool call with its result, and the summary must be shorter than what it replaces.
- **`setNote(key, content)`** keeps notes in a conversation document, rendered as the `pit_notes` prompt section. Notes need no compaction hook: pi-durable sends sections again after a compaction head, so notes outlive compaction without depending on its summary, and a fork starts with the notes its parent had at the fork point. Each change sends the whole section again, so notes have Pi's budget (the larger of 4,096 tokens and 10% of the context window) and at most 32 keys.

When edits apply, as on Pi:

- **Only after the call succeeds.** `elide`, `summarize`, and `setNote` stage their change in the running `typescript` call; the call writes it after the program and its saved-function changes succeed, and a failed call drops it. A target can be staged once: a second elide of a staged entry fails until the first applies.
- **`when: "end"`, the default for `elide` and `summarize`:** when the run answers. The call writes the edit as a data-only entry, which changes nothing the model sees; an `afterRun` hook applies what the run staged in one write before the next input. A run that fails or is aborted drops its staged edits.
- **`when: "now"`:** after the current tool round. pi-durable places a write with `edits` at the next boundary, so the run's next request sees it.
- **`setNote`:** after the current tool round, like `when: "now"`: the next request renders the notes section again. `notes()` shows a change the running call staged as `pending: true`.

| Receipt `appliesAt` | Meaning                                                    |
| ------------------- | ---------------------------------------------------------- |
| `turn_end`          | Applies after the current tool round, if the call succeeds |
| `run_end`           | Applies when the run answers, if the call succeeds         |

Receipts report `appliesAt` (`turn_end` or `run_end`), the estimated tokens freed, and `cacheMode: "unknown"`: pi-durable does not report the provider's cache, so the re-prefill estimate assumes the whole conversation is sent again.

### Collapsing finished runs

A durable conversation (such as a pi-action thread) keeps every tool call and result until compaction runs, and follow-up turns resend the whole thread on a cold prompt cache. After each completed run, Pit collapses tool calls from older runs into one-line records:

```text
[Pit: collapsed typescript call · "Read npm and git global and command sources" · workspace.read, workspace.search · ok · ~18.2K tokens · originals: session.inspectEntry("212"), session.inspectEntry("213")]
```

| `collapse` option | Default  | Behavior                                                                                                                  |
| ----------------- | -------- | ------------------------------------------------------------------------------------------------------------------------- |
| `keepRuns`        | `1`      | Keeps the newest `keepRuns` finished runs whole (a run starts at the user/host messages after the previous run).          |
| `minTokens`       | `32_000` | Leaves conversations whose messages are below this threshold verbatim (does not count system prompt, tools, or sections). |
| `false`           | —        | Disables automatic collapsing completely.                                                                                 |

Key rules:

- **What collapses:** Assistant tool calls and their matching results (keeping text and signed thinking intact). User/host messages, final answers, compaction summaries, notes, already-edited or model-targeted entries, and entries no larger than their collapsed line stay untouched.
- **Line format & bounds:** Each collapsed line is capped at 512 bytes (preserving token size and `session.inspectEntry` IDs) and names the call's label, injected functions, outcome (`ok`, `failed: …`, `asked: …`, or `saved <name>`), size, and original entry IDs.
- **When it runs:** Applied in the same `afterRun` write as staged `run_end` edits (`operation: "collapse"`), never crossing the newest compaction head. Failed or aborted runs collapse nothing; runs ending on a posted question count as finished.
- **Prompt guidance:** With collapse enabled, `pit_guidelines` instructs the model to write specific call labels and self-contained answers for later runs.

## Security notes

Read the [security model](security.md) first; everything there applies. On pi-durable, also:

- **Host effects run in the host process.** Pit's globals read and write files and run commands with Node in the process that runs the Harness, with that process's user, environment, and network access. They do not go through pi-durable's `ExecutionEnv`: a host that gives the agent a container or remote environment does not confine Pit. Run such hosts with Pit only where host-process effects are acceptable.
- **Treat prompts as code.** Whoever can write to the conversation, for example by commenting on an issue that pi-action answers, can ask the model to run commands. Limit who can drive the conversation, and keep secrets the job does not need out of the host's environment.
- **Project trust is off by default.** An untrusted project's `.pi/functions` and `.pi/pit.json` do not load, and programs cannot save project functions. Pull-request checkouts in particular should stay untrusted.
- **Project function files ask first.** On pi-durable, `functions.promote` to the project and `functions.remove` of a project function ask through the host's `ui` before they write or delete `.pi/functions`, even in a trusted project; Pi asks only for user-scope changes. Programs in a trusted project can still write any project file with `workspace.edit`, so this guards the saved-function workflow, not the repository.
- **Promoted files live in the working tree.** A project promotion writes `.pi/functions/<name>.ts` in the host's checkout and the function leaves the session. A host that checks the repository out fresh for each run, as CI runners do, loses it unless a program commits and pushes the file; the promotion's result says so.
- **No dialogs, no confirmation.** Without `ui`, every operation that asks (user-scope promotion and removal, and project function promotion and removal) fails instead of proceeding.
