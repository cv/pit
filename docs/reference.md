# Reference

[Documentation index](README.md) · [Usage guide](usage.md)

This page describes the public tool and its global functions. For exact TypeScript declarations, see the generated [global contract](../src/generated/global-contract.d.ts). Saved definitions and their effective signatures can also be inspected through [`functions.getSaved`](#functions).

## Tool parameters

| Parameter    | Contract                                                                                                                      |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `code`       | Required TypeScript expression or named function declaration; no imports or Node globals                                      |
| `params`     | Optional JSON input supplied as the second function argument, whose type must be annotated                                    |
| `label`      | Optional short description of the action for the terminal                                                                     |
| `functionId` | Optional dotted identity for a named definition; its leaf must match the declaration name; not valid on anonymous submissions |
| `saveOnly`   | Validate and save a named function without executing; cannot be combined with `params`                                        |
| `timeoutMs`  | Invocation deadline in milliseconds, 1–300,000; default 30,000                                                                |

Destructure every direct dependency in the first parameter. A function using none may omit parameters, or use `({})` when it also takes input. Return a JSON-compatible value. Host functions are asynchronous.

### Source header options (`// @pit:`)

Providers with grammar-constrained tool input (such as OpenAI's Responses API) receive a grammar and write `code` as raw TypeScript instead of a JSON-escaped string. An optional first line sets the other tool parameters as one JSON object:

```ts
// @pit: {"label": "Check status", "timeoutMs": 60000, "params": {"files": ["a.ts"]}}
async ({ git: { status } }) => status(["--short"])
```

Pit moves those values into the call and leaves an empty first line so diagnostics keep the line numbers as written. The header works with any provider, but setting the same parameter both in `// @pit:` and as a tool argument is an error.

### JSON input normalization

- `params` declares an explicit JSON type for every kind of value so clients send objects and arrays as JSON rather than encoded strings.
- If a client still sends a JSON-encoded string, Pit decodes an object/array string when the declared input type does not accept strings; a JSON string literal (including quotes and `\n` escapes) is decoded for every input unless it is not valid JSON.
- Clients using strict JSON schemas send `null` for omitted optional parameters; `null` for `params`, `label`, `functionId`, `saveOnly`, or `timeoutMs` is treated as omitted.

## What Pit can do

Pit injects only the functions that submitted code requests.

| Namespace   | Purpose                                                                                      |
| ----------- | -------------------------------------------------------------------------------------------- |
| `workspace` | Read, search, list, create, edit, and delete files with bounded results and revision checks. |
| `git`       | Run common Git operations without shell interpolation.                                       |
| `npm`       | Run scripts, tests, installs, audits, package checks, and package queries.                   |
| `gh`        | Work with GitHub issues, pull requests, Actions runs, releases, and the GitHub API.          |
| `shell`     | Run a shell command or an argument-safe executable call with output limits.                  |
| `http`      | Send an HTTP request and receive a bounded response body.                                    |
| `ui`        | Ask for confirmation, text, or a selection, and show notifications.                          |
| `context`   | Inspect the active Pi and Pit context.                                                       |
| `session`   | Inspect session metadata, context usage, and model-visible context; manage its display name. |
| `commands`  | List extension, prompt-template, and skill slash commands with provenance.                   |
| `models`    | List configured models, inspect the current model, and select a model.                       |
| `runtime`   | Inspect runtime state.                                                                       |
| `functions` | Inspect definitions across scopes and manage authored functions.                             |
| `tools`     | Call tools from other extensions and MCP servers as typed functions.                         |
| `toolIndex` | Search and describe the tools available under `tools`.                                       |

See [Global function reference](#global-function-reference) for method details.

## Global function reference

### `workspace`

- `read(file, { format?: "hashed" | "raw", offset?, limit? })` reads a file. Hashed format is the default and includes edit-ready anchors and a whole-file revision; it returns at most 2,000 lines and Pi's 50 KB output budget, marking a shortened read `truncated`. Raw format is data for a program: it returns the whole file, or the lines that `offset` and `limit` select, up to 4,000,000 bytes, and fails rather than return part of a larger selection.
- `read(file, { ranges: [[start, end], ...] })` reads up to 20 line ranges in one call. They come back hashed, sorted, and merged where they meet, with one revision, and share a hashed read's 2,000-line and 50 KB budget; `truncated` marks a cut.
- `viewImage(file)` attaches a local image to the successful tool result. See [image viewing and limits](usage.md#view-workspace-images).
- `edit(file, { revision, changes, context? })` applies revision-checked anchored or file-level changes. With `context: n` (0–20), the result's `ranges` hold the hashed lines around each change, for a follow-up edit without a read; at most 200 lines per edit and 400 per batch, with `rangesTruncated` when cut.
- `batch(operations, options?)` runs a homogeneous read batch (supporting `format`, `offset`, `limit`, or `ranges`) or edit batch and returns ordered `{ results }` with `{ kind, index, file, ok, value?, error? }`. Only read batches accept `{ failure?: "fail-fast" | "settled" }`; mixed batches are rejected.
- `search(query, options?)` returns bounded matches with revisions, anchors, and context. Regex matching is interruptible.
- `list(path?)` lists directory entries directly as `Array<{ name, type }>` (not `{ entries }`).
- `glob(patterns?, options?)` returns deterministic bounded matches and truncation metadata.
- `stat(path)` returns file metadata.

### `git`

- `status(args?, options?)`, `diff(args?, options?)`, `log(args?, options?)`, `add(args?, options?)`, `commit(args?, options?)`, `show(args?, options?)`, `push(args?, options?)`, `tag(args?, options?)`, `switchBranch(args?, options?)`, `fetch(args?, options?)`, `pull(args?, options?)`, `revParse(args?, options?)`, and `lsRemote(args?, options?)`.

Arguments follow the fixed subcommand without shell interpolation (`switchBranch` runs `git switch`, `revParse` runs `git rev-parse`, and `lsRemote` runs `git ls-remote`). Use `shell.execFile("git", ...)` for other Git subcommands.

### `npm`

- `run(script, options?)` or `run(script, args?, options?)` runs a package script with argument-safe arguments.
- `test({ args?, coverage?, ...options }?)` runs the `test` or `coverage` package script.
- `install(packages?, { dev?, exact?, packageLockOnly?, ignoreScripts?, ...options }?)` installs dependencies.
- `ci({ includeDev?, ignoreScripts?, ...options }?)` runs `npm ci` (`includeDev: false` passes `--omit=dev`, `true` passes `--include=dev`).
- `audit({ omitDev?, ...options }?)` requests bounded JSON audit output.
- `outdated(options?)` requests bounded JSON outdated-package output.
- `pack({ dryRun?, ...options }?)` requests JSON package metadata and uses a dry run by default.

Use `shell.execFile("npm", ...)` for unsupported npm commands. npm lifecycle scripts run with the permissions of the Pi process. Use `ignoreScripts` when an install must suppress them.

### `gh`

- `issueList(options?)`, `issueView(number, options?)`, `issueCreate(input)`, `issueComment(number, body, options?)`, and `issueClose(number, options?)` manage issues.
- `prList(options?)` and `prView(number, options?)` inspect pull requests.
- `prCreate(input)` and `prMerge(number, { method, deleteBranch?, auto? })` open and merge pull requests without interactive prompts: a missing body is sent empty, and the merge method is required.
- `runList(options?)` and `runView(id, options?)` inspect GitHub Actions runs and jobs.
- `releaseView(tag?, options?)` and `releaseCreate(tag, input)` inspect and create releases.
- `api(endpoint, args?, options?)` is a bounded, argument-safe escape hatch.

List and view methods return structured JSON and accept `json` to select fields. List methods expose common typed filters, while supported workflows accept argument-safe `args` for other CLI options. Applicable methods also accept `repo`; use `shell.execFile("gh", ...)` only for unsupported GitHub CLI commands.

### `shell`

- `exec(command, options?)` runs a command through the shell.
- `execFile(program, args, options?)` runs a program with an argument array.

Git, npm, and shell process methods support `cwd`, `timeoutMs`, `raise`, `maxBytes`, `maxLines`, and `truncate`. Each stream keeps 50 KB and 2,000 lines by default; a program that parses large output can raise `maxBytes` to 4,000,000 and `maxLines` to 1,000,000. Only the program's return value reaches the model, and Pi's output budget bounds it. A result cut to fit is marked `… N omitted …`, and its complete value is written as JSON to a new private temporary file that the result names (`Full result: /tmp/pit-result-….json`), so a later call can read what was cut. A nonzero exit is result data by default. Set `raise` to `true` to make a nonzero exit stop the function.

### `http`

- `request(url, { method?, headers?, body?, maxBytes? })` sends an HTTP request and returns a bounded body.

### `ui`

- `confirm(title, message)` asks for confirmation.
- `input(title, placeholder?)` asks for text.
- `select(title, options)` asks for one selection.
- `notify(message, level?)` shows a notification.

UI methods require a mode that provides a UI.

### `context`

- `get()` returns the working directory, mode, model, thinking level, session file, effective/user/project/session function names, and user/project enablement.

### `session`

- `info()` returns session ID, file, display name, entry counts, leaf ID, context usage, and prompt-cache state (`cache`: `warm`, `cold`, or `unknown`, with `idleSeconds`, `ttlSeconds`, and `refreshedBy`).
- `getName()` / `setName(name)` reads or sets the session display name.
- `compact(instructions?)` awaits manual compaction and returns bounded cut-point and token metadata.
- `outline(options?)` pages model-visible active-branch entries with roles, tools, token and `reprefillTokens` estimates, edit states, `cacheMode`, and `cache` state. Options: `roles`, `tool`, `after`, `limit` (1–200, default 50), and `previewChars` (0–2,000, default 200).
- `inspectEntry(id, options?)` pages an active-branch entry's original text by `offset` and `limit` (default 20,000, max 40,000), including elided, summarized, or compacted entries. Thinking blocks and images are omitted.
- `elide(ids, options?)` stages replacing up to 200 tool results or tool-calling assistant turns (with their paired results) by compact stubs pointing to `inspectEntry`. Options: `reason` (one line, max 200 chars) and `when` (`"end"` default, or `"now"`).
- `summarize({ from, to, summary, when? })` stages replacing a closed range of completed agent turns with a shorter summary (capped at `0.8 ×` compaction `reserveTokens` and the model's output limit).
- `setNote(key, content | null)` stages appending, updating, or removing (`null`) a keyed working note (`<model-note key="…">`). Keys are 1–64 `[A-Za-z0-9._-]`; max 32 live notes per branch, sharing a budget of `max(4,096, 10% of context window)`.
- `notes()` lists live notes on the active branch, pending changes staged in this turn, and the note budget.

Context edits and notes apply only when the call succeeds; `elide` and `summarize` default to `run_end` (`when: "end"`), while notes and `when: "now"` edits apply at `turn_end`. See [Context management](context-management.md) for prompt-cache modes, deferral rules, note garbage collection, pressure notices, and protected entries.

### `commands`

- `list()` returns bounded extension, prompt-template, and skill commands with canonical source information. Built-in interactive commands are not included.

### `models`

- `current()` returns bounded metadata for the active model.
- `list(options?)` returns bounded model metadata and bounded provider refresh diagnostics in `refreshErrors`; available models are the default.
- `set(provider, id)` selects an explicit configured model and fails when credentials are unavailable.
- `listOfType(type, options?)` lists `"classifier"` or `"image"` models, by default those whose provider has working credentials. `options.provider`, `query`, and `limit` narrow the list; `availableOnly: false` includes the rest.
- `classify(model, request)` answers typed questions about JSON `request.state` with a classifier model: `choice`, `score`, and `bool` questions, as in the `models` global of Pi's codemode. `request.images` lists up to 8 image files, read like `workspace.viewImage`, for models whose `input` includes `"image"`.
- `generateImages(model, request)` runs an image model on `request.prompt` and optional reference `images`, then writes each generated image to a new file in `request.outputDir`, or a fresh temporary directory. It returns the files and any text blocks; pass a file to `workspace.viewImage` to show it to the model. Generation can take minutes, so give the call a long enough `timeoutMs`.

Both model requests use the session's credentials and run at most four at once per call. They do not throw for provider failures: check `stopReason` and `errorMessage`. When the service reports them, `usage` holds token counts and the cost in USD; `costBilled` is true when that cost is what the provider billed and false when Pi estimated it from catalog prices.

### `runtime`

- `status()` reports mode, idle state, and whether messages are queued.
- `completedCalls(toolCallId, { sequence? })` returns the results of host calls that a failed program completed, so a later program can use them without repeating calls that consumed input, such as a feed, a queue, or a request with side effects. A failed result names its tool call ID and how many calls it can recover. Pit keeps, in memory only, the newest 128 calls and 4,000,000 bytes per program for the 8 most recent failed programs in the Pi session; `omitted` counts completed calls it did not keep. Values are JSON snapshots taken when each call completed. Successful programs keep nothing, and a new Pi session starts empty.

### `functions`

- `list()` lists documented project functions.
- `get(name)` returns project function metadata and source.
- `remove(name)` removes a project function when no function depends on it.
- `listUser()` lists user functions.
- `getUser(name)` returns user function metadata and source.
- `removeUser(name)` removes a user function after interactive confirmation when no function depends on it.
- `listAll({ scope?, allDefinitions?, offset?, limit? }?)` returns `{ functions, total, offset, nextOffset? }`. The default is 50 entries; limit is 1–200. Scope filters include shadowed definitions; `allDefinitions` lists complete chains.
- `getSaved(name, scope?)` inspects an effective or scoped definition, including native globals, provenance, signatures, dependencies, override chains, `$next`, and effects. Check `kind`: only `source` definitions include authored `source`; invalid definitions include diagnostics.
- `planRemoval(name, scope?)` returns the exact removal closure and blockers without mutation.
- `promote(name, summary, options?)` saves a session function to the trusted project by default or to user scope with `{ to: "user" }` after confirmation.
- `removeSession(name, options?)` removes a branch-local function; dependent cascades require `{ cascade: true }`.

### `tools` and `toolIndex`

- `tools.NAME(args?)` calls another Pi tool through Pi's `executeTool()`, with Pi's argument preparation, validation, hooks, and permission checks. Its argument and result types come from the tool's schemas. It returns the tool's structured value when the tool declares an output schema, or its text otherwise; MCP tools return the server's untruncated result. A failed call throws.
- `toolIndex.search(query, limit?)` returns up to `limit` `{ name, summary }` matches ranked by name and description. The default is 8, the maximum 20.
- `toolIndex.describe(name)` returns a tool's description, prompt guidelines, and TypeScript declaration, or `null`.

The usage guide covers [results and omissions](usage.md#call-other-pi-tools).

### Common behavior

Paths are relative to the Pi working directory. Absolute paths are also valid. Workspace mutation results use slash-normalized paths relative to the working directory. A path outside the working directory contains `../` segments in the result.

Output is bounded. Read metadata uses sparse defaults:

- If `offset` is absent, its value is 1.
- If `totalLines` is absent, its value is equal to `lines`.
- If `hasMore` or `truncated` is absent, its value is `false`. Raw reads never return `truncated: true`.

## Limitations

- TypeScript runs only with Pit's npm dependencies installed, which Pi does when it installs the package. See [runtime installation](configuration.md#runtime-installation) and the [current requirements](../README.md#install-and-update).
- Session functions belong to one session branch.
- User functions are user-local to one Pi agent directory; Pit does not synchronize them across machines.
- Workspace paths are not restricted to the current project.
- Shell commands are not restricted by an allowlist.
- The `git` namespace allows specific subcommands, but it does not restrict their arguments, hooks, remotes, or network destinations.
- HTTP requests are not restricted by a host allowlist.
- Multi-file edit rollback is best effort and is not atomic.
- Returned content, shell output, HTTP bodies, glob results, and search results have limits.
- Workspace search skips binary files and files larger than 1 MB. It searches at most 2,000 files per call.
- The sandbox is an application boundary, not a container or virtual machine. See the [security model](security.md) for trust boundaries and [architecture](architecture.md#sandbox-and-rpc-boundary) for internal resource budgets.
- Saved-function source quotas, nesting, and scope rules are described in [saved functions](saved-functions.md).
- `tools` omits Pit's own `typescript` tool, Pi's `codemode` and `tool_search` tools, Pi's file and shell built-ins, and tools whose identifiers collide. It doesn't return a non-MCP tool's `details`, or MCP content other than text and images.
- MCP servers without `direct` tools connect in the background. A call waits for the servers whose tools it, or a saved function it injects, names from `tools`, and for every server when one of them injects `toolIndex` ([#207](https://github.com/cv/pit/issues/207)).
