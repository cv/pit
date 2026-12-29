# Changelog

Notable changes to Pit are documented here. GitHub release notes remain the authoritative detailed record for each tagged release.

## [Unreleased]

## [0.43.0] - 2026-12-29

### Changed

- **Breaking:** Pit supports **Pi 1.12.0** (up from 1.10.0), pinning `@earendil-works/pi-codemode`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-durable`, `@earendil-works/pi-tui`, `@earendil-works/pi-ai`, and `@earendil-works/chord` to `1.12.0`. Update Pi to 1.12.0 with this release (also clears the `semver` ReDoS advisory in `pi-coding-agent` 1.10.0 and enables Pi 1.11+ `models.json` classifier/image declarations).
- Migrated Pit's compiler, AST analysis, transpilation, and repo audit scripts from TypeScript 6's classic JS API to **TypeScript 7.1.2**'s native compiler API (`typescript/sync`, `typescript/fs`, `typescript/ast`, `typescript/ast/is`, `typescript/proto`):
  - Added a shared lazy native `API` client (`src/shared/typescript-compiler.ts`) with guaranteed `RetainedSourceFile` lease disposal (`withSourceFile`) and clean shutdown on Pi's `session_shutdown` event (`src/index.ts`).
  - Rewrote sandbox type-checking (`src/sandbox/validation.ts`, `src/sandbox/validation-diagnostics.ts`) to reuse a cached base `Snapshot` (`createFileSystemWithLib`) overlaid with thin `createFileSystemLayer` updates (`ensurePrograms: true`) and single-round-trip `api.batch(...)` diagnostic queries, bringing uncached validation down to ~2–3 ms.
  - Migrated `src/sandbox/transpile.ts`, `src/sandbox/injection-hints.ts`, `src/functions/source.ts`, `src/functions/dependencies.ts`, `src/functions/command-source.ts`, `src/tool/source-formatter.ts`, `scripts/check-structure.mjs`, and `scripts/audit-code-size.mjs`.

### Added

- Implemented Pi 1.11/1.12's `ToolDefinition.directCallError` on the `typescript` tool (`pitDirectCallError` in `src/functions/tool-loadout.ts`, wired in `src/tool/typescript.ts`): when a model directly calls a Pit-hidden built-in (`read`, `edit`, `write`, `grep`, `find`, `ls`, `bash`, `powershell`) or a wrapped Pi/MCP tool (`tools.*`), Pit returns the exact `typescript` injection hint instead of `Tool <name> not found`, while returning `undefined` for declared, allowed, direct MCP, and mid-turn `tool_search`-loaded tools.

## [0.42.1] - 2026-12-29

### Changed

- Updated `oxfmt` from `0.79.0` to `0.85.0` and `oxlint` from `1.94.0` to `1.100.0` (both released after `oxc-project/oxc#31845` restored baseline x86-64 Linux builds, resolving #420), and removed the obsolete `0.80.0`–`0.82.0` / `1.95.0`–`1.97.0` Dependabot ignore rules from `.github/dependabot.yml`.
- Updated `actions/create-github-app-token` from `3.4.0` to `3.5.0` in `.github/workflows/pi-assistant.yml`.

## [0.42.0] - 2026-12-29

### Added

- Included `file: string` on every `workspace.batch` read (`ok: true` and `ok: false`) and edit result item, and typed `ranges` read operations (`PitBatchRangeReadOperation`) in `workspace.batch` overloads so pure range batches, normal read batches, and mixed read batches all type-check without casting (`src/workspace/host-handler.ts`, `src/functions/globals/workspace.ts`, `src/functions/global-contract-preamble.d.ts`, `src/renderers/generic.ts`).
- Added targeted TypeScript validation hints in `src/sandbox/validation-diagnostics.ts` for returning `Promise.allSettled()` results directly, using `fields` instead of `json` on `gh.*` options, and treating `workspace.list()` as `{ entries }` instead of an array.

### Changed

- Clarified Pit's cold-start tool documentation and recovery hints (`src/functions/global-documentation.ts`, `src/tool/metadata.ts`, `src/tool/failure-context.ts`): documented the `workspace.batch` result item shape, contrasted `workspace.list(path?) -> Array<{ name, type }>` against `workspace.glob`, listed flat `gh.*` method names with `{ json? }` and `{ stdout, stderr, code, truncated }` return shape, noted `Promise.allSettled` JSON unwrapping in the prompt guidelines, and updated recoverable-call notices to point directly to `(await runtime.completedCalls(id)).calls`.

### Fixed

- Broadened `JSON_RESULT_HINT` matching in `src/sandbox/validation-diagnostics.ts` so programs returning `unknown` directly (failing against `PitResult` rather than nested `PitJsonValue`) also receive the JSON-result guidance.

## [0.41.3] - 2026-12-17

### Fixed

- Journaled `pit.bg-job-delivered` session entries when `BackgroundJobManager.drainCompletedNotices()` delivers a completion or recovery notice so already-delivered background job notices are not re-emitted after `/reload` or session restore (`src/process/background-jobs.ts`).
- Restricted `typescript` tool check-ledger detection (`src/context/anchors.ts`) to actual Pit check calls (`npm.test`, `npm.run`, `delivery.validate`, `tests.runTargeted`, or destructured `npm: { test | run }`) so prose strings mentioning `vitest` or `tsc` inside other programs do not pollute `openFailures`.

## [0.41.2] - 2026-12-17

### Fixed

- Stripped Gemini `__thought__...` base64 suffixes (capped at 80 chars) from `planAnchor.toolCallIds` in `session.economics()` so output stays compact (#446).
- Captured only the command token in `CHECK_COMMAND_RE` (`src/context/anchors.ts`) so piped commands normalize cleanly in `openFailures` and `recentPasses` (e.g., `typescript:vitest` instead of `typescript:|vitest`) (#446).

## [0.41.1] - 2026-12-17

### Added

- **`session.economics(options?)`**: first-class global exposing model-priced prompt-cache payback multiplier, observed cold-cache state, carry USD, session run stats, active `planAnchor`, open failure ledger, recent passing checks, and closed-form `fileKeepMaxChars` threshold.
- **`models.reduceLog(text, options?)`**: first-class global running zero-trust byte-for-byte verified diagnostic log reduction through Pi's model registry with spend tracking, secret detection, thinking-safe `maxTokens`, and deterministic fallback.
- **Background-yielding shell commands and `runtime.jobs(options?)`**: added `options.yieldAfterMs` to `shell.execFile` and `shell.exec` (returning `{ yielded: true, jobId }` when a command exceeds the threshold), session-scoped background job restoration across `session_start` / `session_tree`, automatic completion notice delivery on subsequent tool results, and `runtime.jobs({ drainNotices? })` for direct inspection.
- Added `planAnchor?: true` to `PitContextOutlineEntry` in the generated global contract (`src/generated/global-contract.d.ts`).

## [0.41.0] - 2026-12-17

### Added

- **Model-priced context economics and observed cold-cache detection (`src/context/economics.ts`)**: computes exact prompt-cache rewrite payback ratios from `model.cost` (handling unpriced zero-filled models and implicit-caching models with `cacheWrite: 0`), tracks `carryUsd` ski-rental cost and `sessionRunStats`, infers cold prompt caches from usage telemetry when `promptCache` TTL metadata is absent, and reports the active model's real payback multiplier in context-pressure notices instead of a fixed `15 ×`.
- **Plan-anchor detection, failure ledger, and priced file keeps (`src/context/anchors.ts`)**: flags the highest-thinking tool-calling turn after the latest user prompt as `planAnchor: true` in `session.outline()`, tracks unresolved failing checks vs. newest passing checks, and computes closed-form verbatim file-keep thresholds (`buildCompactionPreservation`).
- **Default-on auto-aging for large tool results (`src/context/auto-age.ts`) and session-scoped spill archives (`src/shared/spill-archive.ts`)**: automatically replaces unedited `>10 KB` tool results after 2 full sends with compact head+tail stubs pointing to `session.inspectEntry(id)` at `run_end` or cold-cache boundaries (never busting a warm prompt cache mid-run; opt out with `PIT_AUTO_AGE_RESULTS=0`), and stores truncated result spills under `<session-dir>/pit-spills/<session-id>/` with `0o700`/`0o600` permissions and `O_NOFOLLOW` symlink checks.
- **Zero-trust verified log reduction (`src/context/log-reducer.ts`)**: delegates noisy build/test logs to a model with thinking-safe `maxTokens` (`16,000`), cache-TTL-bounded transient retries, secret detection, and strict byte-for-byte quote verification (`body.includes(quote)` + `source_sha256` + exit-status checks), falling back deterministically on any mismatch.
- **Session-durable background yielding (`src/process/background-jobs.ts`)**: yields long-running commands past `yieldAfterMs` into session-journaled background jobs, delivers bounded head+tail completion notices, and flags orphaned jobs as `"result not captured"` across process restarts.

## [0.40.0] - 2026-12-13

### Changed

- **Breaking:** Pit supports Pi 1.10.0, the version `package-lock.json` now pins, including `@earendil-works/pi-codemode` 1.10.0, which Pit installs as its own copy, and pi-durable 1.10.0. Update Pi to 1.10.0 with this release. Development uses `@types/node` 26.6.12; Oxfmt stays at 0.79.0 and Oxlint at 1.94.0 while `oxc-project/oxc#30164` remains open (#420).
- `toolIndex.search` now uses `@earendil-works/pi-codemode`'s BM25 ranker (`searchCatalog`) over tool names, descriptions, parameter schemas (following local `$ref`s), and namespace descriptions/instructions; `toolIndex.describe` resolves tool names regardless of case or punctuation (`findToolNamed`) and includes namespace instructions when present.
- Added Pi 1.10.0 pending namespace support on both Pi (`pi.getPendingNamespaces()`) and pi-durable (`ToolNamespace.pending`, `Extension.namespaces`, `executeTool(..., { namespace })`, and `NestedToolExecutionResult.structured`): connecting namespaces are listed in the tool prompt, Pit waits for reached pending namespaces before type-checking on Pi (or through `executeTool({ namespace })` on pi-durable), and connection failures report their reason.
- `models.classify` and `models.generateImages` now report combined token and cost usage on `typescript`'s tool result (`usage`), and log spend through `pi.appendUsage()` when a program fails after making model requests.
- `models.current` and `models.list` now expose Pi 1.9.0's optional `label` and `rank` fields, and `models.list({ query })` matches `label`.

### Fixed

- Suppressed Pi 1.9+'s `<codemode>` system prompt section when Pit hides the `codemode` tool declaration, keeping it only when `allowedTools` permits `codemode`.
- Updated `session.info()` / `session.outline()` cache state detection so `cache_warm` usage entries recorded under a provider's served `responseModel` (such as Copilot `claude-opus-5-5` for configured `claude-opus-5.5`, fixed in Pi 1.10.0) still recognize the cache as warm.

## [0.39.6] - 2026-12-06

### Changed

- Reorganized and updated Pit's documentation (#439): added a dedicated [Context management](docs/context-management.md) guide, added a scopes overview table to [Saved functions](docs/saved-functions.md) and a Pi vs. pi-durable comparison table to [Pit on pi-durable hosts](docs/durable.md), completed the `git` and `npm` method lists in [Reference](docs/reference.md), grouped navigation and troubleshooting topics, and removed stale Wasmtime/native-addon notes.
- Simplified internal hotspots across validation, durable tool execution, command preparation, and result rendering, removed dead and test-only exports, and added boundary coverage for the 5 MiB post-processor image cap on pi-durable hosts (#438).

## [0.39.5] - 2026-12-06

### Changed

- **Breaking:** Pit supports Pi 1.8.0, the version `package-lock.json` now pins, including `@earendil-works/pi-codemode` 1.8.0, which Pit installs as its own copy, and pi-durable 1.8.0. Update Pi to 1.8.0 with this release.
- With `@earendil-works/pi-codemode` 1.8.0, programs that declare `const` or `let` named `tools` or `console` shadow the global instead of failing with `SyntaxError: invalid redefinition of parameter name`.
- Updated pi-durable image documentation to highlight Pi 1.8.0's `createNodePiImages()` from `@earendil-works/pi-durable/images/pi-images/node`, and removed the withdrawn picomatch advisory (`GHSA-fc5q-39xc-vjpf`) from the runtime dependency audit ignore list.

### Fixed

- Clarified the `typescript` tool description so models pass a call's transcript label either in the `label` argument or on the `// @pit:` header line, not both, avoiding duplicate-label errors on JSON-schema providers (#426).

## [0.39.4] - 2026-11-26

### Changed

- **Breaking:** Pit supports Pi 1.6.1, the version `package-lock.json` now pins, including `@earendil-works/pi-codemode` 1.6.1, which Pit installs as its own copy, and pi-durable 1.6.1. Update Pi to 1.6.1 with this release.
- Development dependencies: Vitest 5.1.2, `@types/node` 26.6.11, and npm 12.2.3 for contributors and CI. Oxfmt stays at 0.79.0 and Oxlint at 1.94.0 to avoid the SIGILL crash on CPUs without BMI2 (#420); TypeBox stays at 1.3.27, the version Pi pins.

## [0.39.3] - 2026-11-25

### Fixed

- Pit pins Oxfmt 0.79.0 (from 0.80.0) and Oxlint 1.94.0 (from 1.95.0). The 0.80.0 and 1.95.0 linux-x64 bindings were built with BMI2 instructions and crash with `Illegal instruction` (SIGILL) on x86-64 CPUs without BMI2/AVX2, such as Ivy Bridge and older (oxc-project/oxc#30164, #420). Pit's runtime loads Oxfmt to format `typescript` programs, so on those CPUs it could take Pi down with it; Oxlint is a development dependency and only affected contributors.

## [0.39.2] - 2026-11-24

### Changed

- **Breaking:** Pit supports Pi 1.6.0, the version `package-lock.json` now pins, including `@earendil-works/pi-codemode` 1.6.0, which Pit installs as its own copy, and pi-durable 1.6. Update Pi to 1.6.0 with this release. Oxfmt is 0.80.0, Oxlint 1.95.0, and Vitest 5.1.1.
- `workspace.viewImage` no longer stores a note saying the current model does not support images in the result the model reads, which stayed in the conversation after switching to a vision model. On Pi this follows Pi 1.6.0's `read`; the pi-durable entry now does the same. The image is still left out of requests to a text-only model, and the result row still shows `image omitted for text-only model`.
- With Pi 1.6.0, a command that `pi.exec` kills by a signal reports 128 + the signal number instead of exit code 0. Pit runs `shell` commands through `pi.exec` when Pi sends no progress updates, so there `raise: true` now throws a named timeout or cancellation when a command is stopped.

## [0.39.1] - 2026-11-19

### Fixed

- OpenAI Codex models that send a `typescript` call as a JSON function call holding the raw program, instead of a grammar call, no longer fail with an argument parse error (#415). Pit recovers the program, including any `// @pit: {...}` options line, before Pi validates and saves the call, so it runs once and replays correctly in later requests. Calls already saved this way in a session are repaired in what Pit sends the model, and the call's row shows the recovered source and label.

## [0.39.0] - 2026-11-18

### Changed

- **Breaking:** Pit supports Pi 1.5.2, the version `package-lock.json` now pins, including `@earendil-works/pi-codemode` 1.5.2, which Pit installs as its own copy. Update Pi to 1.5.2 with this release.
- The runtime dependency audit in CI and the Release workflow skips the withdrawn picomatch advisory GHSA-fc5q-39xc-vjpf (#411).

### Fixed

- A reply that ends with an elided-call record written as text, such as `[Pit: elided tool call: typescript · …]`, and makes no tool call no longer passes silently as a finished action (#409). Nothing ran, so Pit appends a notice for the model and the user, `▲ No tool ran`, and asks the model for one more response to make the call. A reply that repeats the mistake right after the notice gets the notice without another continuation. Elided-call records now end with `already ran; writing this text runs nothing`.

## [0.38.1] - 2026-11-17

### Fixed

- `typescript` calls that set their label or other options in a `// @pit: {...}` source header show that label and those inputs in the call's header and expanded view, as they do when the options are passed as tool arguments. A streaming, malformed, or conflicting header still renders the call as written.

## [0.38.0] - 2026-11-17

### Changed

- On pi-durable hosts, Pit collapses the tool calls of finished runs to one line each after every run (#396). This changes what pi-durable hosts such as pi-action send the model: once a conversation's messages pass 32,000 tokens, calls from runs before the newest are replaced by a line naming their label, injected functions, outcome, size, and `session.inspectEntry` IDs, with their results omitted. Answers, user messages, and thinking stay. Configure it with `collapse: { keepRuns, minTokens }`, or turn it off with `collapse: false`. A durable guideline asks the model for specific labels and answers that say what a later run will need.

## [0.37.1] - 2026-11-16

### Added

- `typescript` results mark skill reads the way Pi's own read tool does (#394). A returned read of a loaded skill's file is headed `[skill] <name>` instead of its path, such as `✓ [skill] pit-delivery, 1-176 of 176, raw`; a returned read of another file in a skill's folder is headed `[skill ref] <name>`. Skill reads inside a returned batch, array, or object get one row per skill, with `⚠ partial: lines …` when the reads miss lines of the skill file and `+ references/guide.md` for its other files. Only reads the program returned are marked. Saved sessions keep the skills they ran with; older sessions mark any `SKILL.md`, named after its folder.

### Changed

- A returned object with a string `outcome` field shows it in the result headline, such as `Returned 4 fields: … · outcome: pending`, so a completed call whose work is still pending or failed no longer reads as plain success (#391).
- `npm.run` results name the script they ran, such as `run check, exit 0` (#391).
- Repository maintainer functions: `ci.waitForRun` and `pr.waitForChecks` without `attempts` poll until their 285-second budget is spent (#391). `ux.manageSession` takes a `skills` option for loading skills in the isolated Pi (#394).

## [0.37.0] - 2026-11-15

### Added

- `npm.ci({ includeDev?, ignoreScripts? })` runs `npm ci`, which `npm.install` could not (#383). `includeDev: false` adds `--omit=dev`; `true` adds `--include=dev`.
- Git branch and sync globals (#383): `git.switchBranch` (`git switch`; `switch` is a reserved word), `git.fetch`, `git.pull`, `git.revParse` (`git rev-parse`), and `git.lsRemote` (`git ls-remote`). Each takes an argument array and process options like the other `git.*` functions, and its result summary names the branch switched to, `up to date`, the resolved revision, or the ref count.
- Programs can call `atob` and `btoa`, which the sandbox provided but its type definitions omitted (#383).
- Repository maintainer functions: `delivery.openPullRequest` creates a branch, commits and pushes through `delivery.commit`, and opens the pull request; `pr.merge({ sync: true })` merges, then switches to the base branch and fast-forwards it (#383).
- `gh.api` explains a misplaced options object, and `gh` suggestions put likely methods first (#382). A call such as `gh.api(endpoint, { method })` gets an error that shows `gh api` flag examples and says process options go third. `Did you mean` and the `gh has:` list put methods whose names start with the missing name first, so `gh.pr` suggests `prCreate`, `prList`, `prMerge`, and `prView`.

### Changed

- Repository maintainer functions: `ci.waitForRun`, `ci.waitForCommit`, and `pr.waitForChecks` return `outcome: "pending"` with a hint to call again when they time out, instead of throwing (#383). `ci.waitForRun` and `ci.waitForCommit` results always carry `outcome` and `conclusion`.
- `npm.run(script, options)` takes process options second when the script has no args (#383); `npm.run(script, args, options)` still works.
- `workspace.edit` and batch edits accept a mapped `PitEditChange[]` and anchors typed as plain `string` (#383). Edit already checked at runtime that changes are non-empty and anchors match the file. The tool description shows a batch edit's `changes: { revision, changes: [...] }` shape.
- Repository maintainer functions (#381): `tests.runTargeted`, `tests.probeMutation`, and `delivery.format` run `npx --no-install`. `delivery.commit({ push: true })` refuses `main`/`master` before staging anything (`allowDefaultBranch: true` overrides) and retries a `[remote rejected] … (failed)` push once. The waits cap `timeoutMs` at 285000 instead of rejecting larger values.

### Fixed

- `gh.api` uses the program-data budget by default (4 MB, 1,000,000 lines) instead of 50 KB, so large responses are no longer cut mid-JSON (#382). A caller's `maxBytes`/`maxLines` still win.

## [0.36.6] - 2026-11-14

### Changed

- The `typescript` tool's guidelines tell the model to plan each step before calling (#375): gather every read, search, and probe a step needs in one program, and make all its edits to different files in one, since each tool call is a round trip that resends the context. Sessions that read one file per call, then edit one file per call, should need fewer turns.

## [0.36.5] - 2026-11-14

### Fixed

- The `typescript` tool's `present` field handles every stored call and result a host passes it (#372). A call with no label and blank code gets a title (its `functionId`, or `typescript`) instead of an empty one, which pi-action rejected. A `saveOnly` result without a saved name shows the `functionId` or the declared function's name, or no summary, instead of `saved undefined`. Results without Pit's details, such as those pi-durable writes itself, and arguments whose `code` isn't a string, are shown by their text instead of throwing.

### Changed

- A call that asked a question is summarized as `asked: <title>` in the host's log, which says why the turn ended.

## [0.36.4] - 2026-11-14

### Added

- On pi-durable hosts, the `typescript` tool has a `present` field that tells hosts such as pi-action how to show its calls in a log (#372): the label as the title, the program without its `// @pit:` header and its `params`, the functions it injected as the result's summary, and the returned value as readable text, with strings such as file contents and command output as they are instead of escaped JSON. pi-action no longer needs to parse Pit's header itself. See [pi-durable hosts](docs/durable.md#tools-the-model-sees).

## [0.36.3] - 2026-11-14

### Fixed

- A `params` string sent as a JSON string literal, with its quotes and `\n` escapes, reaches the program decoded, also when the program declares a string input (#368). Such a program got the encoded text, so a PR body passed to `gh pr create --body` started with `"` and showed `\n` instead of line breaks. A quoted string that is not valid JSON is passed through unchanged.

## [0.36.2] - 2026-11-13

### Added

- `workspace.viewImage` works on pi-durable hosts such as pi-action, with the limits it has on Pi, and the image reaches the model (#365). The new `images` option of `createPitDurableExtension` takes an `ImageProcessor`, such as `createNodePhotonImages()` from `@earendil-works/pi-durable/images/node`, to resize and convert images to the model's limits; without one, PNG, JPEG, GIF, and WebP images within the byte limit attach as they are. See [Images](docs/durable.md#images).

### Fixed

- On pi-durable hosts, images that `tools.*` calls return are attached to the result instead of reported as omitted, also from tools that declare an output schema, whose images were dropped without notice.

## [0.36.1] - 2026-11-13

### Changed

- The `typescript` tool's description shows how to label a call: a first line such as `// @pit: {"label": "Run the test suite with coverage enabled"}`. Providers that sample the tool input with Pit's grammar have no `label` argument, so their calls showed "Run workspace task" in the transcript; they now carry the model's label.

## [0.36.0] - 2026-11-12

### Changed

- On pi-durable hosts, Pit stops offering pi-durable's coding tools (`read`, `write`, `edit`, `bash`, `powershell`) to the model by default, so the model sees `typescript` as on Pi, and `tools.*` no longer binds the file and shell tools that `workspace.*` and `shell.*` supersede. This changes what the model is offered on existing pi-action workflows. `allowedTools` in the user's and a trusted project's `pit.json` now applies there and keeps matching tools offered, and the new `hideTools` option of `createPitDurableExtension` replaces the hide list or turns hiding off with `false`. See [Tools the model sees](docs/durable.md#tools-the-model-sees).

## [0.35.1] - 2026-11-11

### Changed

- Pit formats `typescript` sources with `oxfmt` 0.77.0. Development uses `oxlint` 1.92.0 and `vitest` 5.1.0.

## [0.35.0] - 2026-11-11

### Added

- `session.*` on pi-durable hosts: `outline`, `inspectEntry`, `elide`, and `summarize` rewrite the conversation's context with pi-durable edits, and `setNote`/`notes` keep notes in a conversation document shown as the `pit_notes` section, which pi-durable re-sends after compaction and forks inherit. As on Pi, a change applies only if its call succeeds, after the current tool round with `when: "now"` and notes, and by default when the run answers, through an `afterRun` hook. See [Context editing and notes](docs/durable.md#context-editing-and-notes).
- `pit/durable` exports Pit's `typescript` tool for hosts built on `@earendil-works/pi-durable`, such as pi-action. `createPitDurableExtension({ cwd, agentDir, trustProject, ui, log })`, also exported as `createPiDurableExtension` and listed under `pi.durable` in `package.json`, returns an extension with the tool and prompt sections for its guidelines and the user and project function catalogs. Session functions are conversation entries, so a reopened Harness and forks keep them; nested `tools.*` calls go through the host's `executeTool()` and reach every other callable tool, including pi-durable's coding tools, and questions (`ui.*` and the confirmations `functions.*` asks for) work on asynchronous hosts: Pit answers them from a `ui.answer` entry in the conversation or posts them through the host's `ui.ask` and ends the turn, so nothing waits for a person. Interactive hosts can still pass blocking dialogs, during which the program deadline pauses. Project trust is off by default, project function promotion and removal ask through the host's dialogs (and fail without them), and `session.*`, `commands.*`, `models.set`, model requests, and `workspace.viewImage` report that they are unavailable. The entry loads without Pi's coding agent, Pi's TUI, or TypeBox, and `@earendil-works/pi-durable` is an optional peer dependency. See [Pit on pi-durable hosts](docs/durable.md).

## [0.34.0] - 2026-11-09

### Changed

- `/pit-reflect` reviews the work since its previous run in the session unless given a focus. It asks once before promoting tested helpers to the project or user scope instead of leaving them session-scoped, finishes its changes in the same turn, and ends with next steps you can approve: files to commit with a suggested message, pending promotions, and required reloads or smoke tests.
- Pit depends on `oxfmt` 0.75.0.

## [0.33.0] - 2026-11-02

### Added

- Pi shows Pit's changelog after an update: entries newer than the version you last ran appear under "Extension Updates" on the next fresh launch. `npm run package:check` requires a `## [X.Y.Z]` heading for the `package.json` version, the heading Pi matches.
- `models.classify` and `models.generateImages` report `usage.costBilled`: true when `usage.cost` is what the provider billed, false when Pi estimated it from catalog prices.
- Collapsed rows name the key you configured for expanding tool rows: a long model note ends with `… 4 more lines (ctrl+o to expand)`, and a result with more than three images with `… 2 more images; ctrl+o to list`. An unbound key keeps the previous text.

### Changed

- **Breaking:** Pit supports Pi 1.5.0, the version `package-lock.json` now pins: `@earendil-works/pi-codemode` 1.5.0, which Pit installs as its own copy, and, for development, tests, and the `peerDependencies` ranges, `pi-coding-agent` and `pi-tui` 1.5.0. `typebox` stays 1.3.27, the version Pi 1.5.0 loads.
- An expanded `typescript` row highlights its source once and reuses it while the source and the theme's syntax colors stay the same, instead of on every spinner tick and progress update.

### Fixed

- A command run without progress output that Pi stops because its output exceeded Pi's capture limit, new in Pi 1.5.0, is no longer reported as a timeout: its `stderr` explains the limit when the command wrote none, `truncated` is true, and with `raise: true` it throws an ordinary `Error`, not a `TimeoutError`.

## [0.32.0] - 2026-10-26

### Added

- User-wide `allowedTools` defaults in `$PI_CODING_AGENT_DIR/pit.json` (`~/.pi/agent/pit.json`), which apply in untrusted projects too. A trusted project's `allowedTools` replaces them; omit the key to inherit or use `[]` to clear. An invalid or unreadable project file grants no exceptions rather than inheriting. `paths` stays project-only and is ignored, with a warning, in the user file. Configuration warnings name the file's full path, and an unreadable `pit.json` is reported as a warning instead of failing session start.

### Changed

- `npm run package:check` requires every package Pit shares with the pinned Pi to be the exact version Pi requires in `package-lock.json`: today `@earendil-works/pi-codemode` 1.4.0, `pi-tui` 1.4.0, and `typebox` 1.3.27. Dependabot no longer proposes `typebox` updates, which move only with a Pi upgrade; [#335](https://github.com/cv/pit/pull/335) had proposed `typebox` 1.4.2 for development while Pi 1.4.0 loads 1.3.27. Development uses `oxlint` 1.89.0.

## [0.31.0] - 2026-10-23

### Changed

- **Breaking:** Pit supports Pi 1.4.0, the version `package-lock.json` now pins: `@earendil-works/pi-codemode` 1.4.0, which Pit installs as its own copy, and, for development, tests, and the `peerDependencies` ranges, `pi-coding-agent` and `pi-tui` 1.4.0. `typebox` stays 1.3.27, the version Pi 1.4.0 loads. Pi 1.4.0's limit of two concurrent codemode workers applies to Pi's own codemode tool, not to Pit's sandbox, so `typescript` calls do not queue behind it or count toward `PI_CODEMODE_MAX_WORKERS`.
- `session.summarize` keeps its summary limit, 0.8 × the compaction `reserveTokens` capped at the model's output limit, as Pit's own: Pi 1.4.0 no longer applies it to compaction summaries, because their generation budget also covers reasoning, while Pit's limit counts only the summary text. Its error now states the formula instead of calling it Pi's compaction-summary budget.

## [0.30.1] - 2026-10-20

### Fixed

- When top-level `params` can't be passed to a program, validation says so instead of reporting TypeScript's raw arity error on the generated `program({} as PitDependencies, params)` call, which the program never wrote. A program without an input parameter gets the fix (declare one after the dependencies, or omit `params`); other mismatches keep TypeScript's detail under a `params` heading. Errors in the program's own code keep their location and excerpt ([#328](https://github.com/cv/pit/pull/328)).
- Empty `params` (`{}` or `[]`), which some models send on every call, no longer fail a program that declares no input parameter; the program runs as if `params` were omitted. Non-empty `params` still fail there, and empty `params` are still checked against a declared input type ([#329](https://github.com/cv/pit/pull/329)).

### Changed

- The `sessions.analyze()` project function counts TypeScript failures caused by `params` as `paramsFailures`, in both the older raw form and the new messages, and recommends omitting or declaring the input instead of the generic TypeScript advice ([#330](https://github.com/cv/pit/pull/330)).
- Internal cleanup with no behavior change: MCP result schema recognition moved into its own module ([#326](https://github.com/cv/pit/pull/326)).

## [0.30.0] - 2026-10-17

### Added

- A `typescript` call waits for MCP servers that are still connecting before it runs, so `tools.*` includes their tools ([#207](https://github.com/cv/pit/issues/207)). Pit declares the tools a call reaches through Pi's `reachesTools`: the `tools` members the program and the saved functions it injects, directly or through other saved functions, declare, or every tool when one of them injects `toolIndex`. Pi's MCP extension waits only for the servers those names belong to.
- `toolIndex.describe(name)` includes the tool's prompt guidelines. Pi leaves the guidelines of tools whose declarations Pit hides out of the system prompt, so the model did not see them; codemode likewise shows them with its declarations. Pit records them from Pi's tool loadout, because Pi's per-call tool info omits them.

### Changed

- **Breaking:** Pit drops its remaining handling of formats that earlier versions wrote. A `typescript` call with empty arguments or an `{ elided }` placeholder, which Pit's context edits stopped writing in 0.28.0, now fails Pi's schema validation for the missing `code`. A `session.notes()` result without `supersededTokens`, written before 0.27.0, renders as raw data.
- **Breaking:** Pit supports Pi 1.3.0, the version `package-lock.json` now pins. Pit pins the packages it shares with Pi exactly to the versions Pi 1.3.0 loads: `@earendil-works/pi-codemode` 1.3.0, which Pit installs as its own copy, and, for development and tests, `pi-coding-agent` and `pi-tui` 1.3.0 and `typebox` 1.3.27, which Pi provides at runtime. Before, `typebox` tests ran on 1.3.36, and `^` ranges let a Pit install pull a newer `pi-codemode` than the Pi it runs in. The `peerDependencies` ranges for `pi-coding-agent` and `pi-tui` are `1.3.0` instead of `*`. Pi ignores peer ranges when it installs packages, so the range documents the requirement; `npm run package:check` keeps it equal to the development range.
- Development and CI use npm 12.2.0, which needs Node 22.22.2, 24.15, or 26 or newer, and CI also tests on Node 26. `allowScripts` in `package.json` denies the install scripts of `@google/genai`, a no-op, and `protobufjs`, a version-scheme warning, which Pi's development packages pull in, so npm 12 no longer warns about unreviewed scripts. Pit uses `oxfmt` 0.73.0, and development uses `oxlint` 1.88.0 and Vitest 5.0.5.
- A `typescript` result without Pit's timings, such as a thrown error, shows the execution time Pi recorded, also after the session reloads. It showed `0.0s` before.

### Fixed

- `tools.*` recognizes the result schema Pi 1.2 and newer declare for MCP tools, which has no `_meta` and declares undeclared structured content as `{}`. `@earendil-works/pi-codemode` 1.2 removed the helper Pit used to recognize it. References in an MCP tool's output schema, which Pi now nests below `structuredContent`, resolve for type-checking and result validation.

## [0.29.1] - 2026-10-11

### Fixed

- A host call that ignores its abort signal and finishes after its program timed out or was cancelled is traced as `timed out` or `cancelled`, not `failed` (#316).
- `release.verifyPublished()` runs its sandbox check without `--input-type=module`, which the sandbox's worker inherited and rejected, so a working tag no longer fails verification (#315).

### Changed

- Internal cleanup with no other behavior change (#316-#318): a typed bridge protocol, model requests split into named helpers, faster deadline tests, unit tests for the generated guest replaced by real-sandbox coverage, and the unused Docker smoke image removed.

## [0.29.0] - 2026-10-11

### Added

- The `typescript` tool declares a grammar, as Pi's codemode tool does, so providers with grammar-constrained tool input, such as OpenAI's Responses API, let the model write the program as raw text instead of a JSON-escaped string. An optional first line `// @pit: {...}` sets `label`, `functionId`, `params`, `saveOnly`, or `timeoutMs` as JSON. Other providers keep the JSON schema (#313).
- A `typescript` result cut to fit Pi's output budget writes its complete value as JSON to a new private temporary file, and the truncation notice names it: `Full result: /tmp/pit-result-….json`. A later call can read the omitted parts instead of rerunning the work. The expanded view names the file too (#312).
- `models.listOfType(type)`, `models.classify(model, request)`, and `models.generateImages(model, request)` run Pi's non-chat models with the session's credentials, like the `models` global in Pi's codemode. Classifiers answer typed questions about JSON state and image files; image models write their images to files that `workspace.viewImage` can show. At most four model requests run at once per call, and provider failures come back as `stopReason: "error"` data (#311).

### Changed

- **Breaking for local runtime overrides:** Pit runs TypeScript in Pi's codemode sandbox, `CodemodeSandbox` from `@earendil-works/pi-codemode`, instead of its own Wasmtime addon. Each call still gets a fresh QuickJS VM, now QuickJS compiled to WebAssembly in its own worker thread. The runtime is a regular npm dependency, so Pit works on any platform Node supports and needs no download at install time or restart after an update. `PIT_WASMTIME_ADDON`, `PIT_WASMTIME_COMPONENT`, and `PIT_WASMTIME_INSTALL_STRICT` are gone, and releases no longer carry assets (#310).
  - The authoring contract is unchanged: standard language globals, a bounded `setTimeout`, and a `console` whose output is discarded. The sandbox's own helpers, such as `text()` and `exit()`, are not in a program's scope, though `globalThis` still lists them.
  - Memory, deadline, cancellation, protocol, grant, and call limits are unchanged. The deadline terminates the worker; there is no separate fuel budget.
  - A trivial call takes about 30 ms longer to start, for the worker.
  - A malformed or oversized bridge request now ends the execution even if the program catches the rejection.
- Pit no longer ships the Rust addon, its QuickJS guest, the per-platform prebuild workflow, or the installer. `release.verifyPublished()` checks that a release has no assets and that a fresh clone of the tag installs and runs the sandbox.

## [0.28.1] - 2026-10-09

### Changed

- A command run without output streaming that is killed by its deadline or by cancellation, and wrote nothing to stderr, now reports `Command timed out after <n>ms` or `Command aborted` in `stderr`, as streaming commands already did (#306).
- Internal simplification with no intended behavior change (#305-#308):
  - unused exports and an unused field are removed, and a `knip.json` configures unused-code checks;
  - process execution, host dispatch, program validation, saved-function graph resolution, the completed tool-result renderer, the session lifecycle handlers, and anchored-edit preparation are split into named helpers;
  - `workspace.edit` argument parsing moves to `src/workspace/edit-spec.ts`.

## [0.28.0] - 2026-10-08

### Changed

- **Breaking:** sessions recorded by older Pit versions are no longer supported. Pit no longer interprets their old-format records: pressure notices without a recorded threshold, `restore` provenance from before #202, edit records and receipts without a `cacheMode`, and results whose applied edits were only countable from traces. Such records are ignored or render as unrecognized, and resuming an old session may misjudge its context.
- **Breaking:** Pit supports only the Pi version it pins in `package-lock.json`, currently Pi 1.1.0. CI no longer tests against Pi 0.99.2 (#282), and the README, contributing guide, and reference no longer promise older versions.
- Eliding an assistant entry folds its tool calls and their results into one text note, such as `[Pit: elided tool call: typescript · ~2.1K tokens with its result · originals: …]` (#292). No placeholder tool call is left for a model to copy as a call, and the receipt lists the folded results as targets. Copying an older elided call, or sending empty arguments, gets a specific error.
- Program validation reuses parsed TypeScript library and global-contract files across calls, so each `typescript` call type-checks faster; the full test suite went from 34.7 s to 26.9 s (#279).
- Edit `context` ranges are budgeted in bytes (32,000) instead of characters, like range reads, and both share one range builder (#284).

## [0.27.1] - 2026-10-08

### Changed

- The native runtime is built with Wasmtime 49.0.2 (from 49.0.1) and Rust 1.99.0 (from 1.98.1). It also uses `napi` 3.14.2, `napi-derive` 3.6.12, and `napi-build` 2.6.0, with updated compatible crates (#242). The smoke-test builder image is `rust:1.99-trixie`.
- Pit depends on `@earendil-works/pi-codemode` 1.1.0 and `oxfmt` 0.72.0.
- Development and CI use:
  - Pi 1.1.0 (`pi-coding-agent`, `pi-tui`);
  - `typebox` 1.3.36, `oxlint` 1.87.0, and `@types/node` 26.6.4;
  - the latest `actions/setup-node`, `actions/upload-artifact`, and `actions/download-artifact` releases (#240, #244).

### Fixed

- Hashed file results keep their syntax highlighting on every line of a multi-line token, such as a block comment, under Pi 1.x. Each highlighted line now closes the styles it leaves open, without a full reset, so the background behind tool results survives.

## [0.27.0] - 2026-10-08

### Added

- `session.info()` and `session.outline()` report the prompt-cache state (#247): `warm` or `cold` from the idle time since the last request or Pi `cache_warm` refresh against the model's `promptCache` lifetime for the retention tier Pi requests, or `unknown` without one. A compaction or a request by another model leaves the cache cold. The expanded outline states it, for example `cache: warm · idle 45s of 4m 30s`.
- `workspace.edit` and edit batches accept `context: n` (0-20) and return `ranges`. These are the edited file's hashed lines around each change, with `n` lines either side, merged where they meet. They match a hashed read of those lines, so a follow-up edit there needs no read: in a recorded session, 71 of 141 rereads came right after the agent's own edit (#251). Ranges are capped at 200 lines per edit and 400 per batch, and `rangesTruncated` marks a cut. Without `context`, results are unchanged.
- `workspace.read(file, { ranges: [[start, end], ...] })` reads up to 20 line ranges in one pass. They come back hashed, sorted, and merged where they meet, with one revision for all of them, and share a hashed read's 2,000-line and 50 KB budget (#253). Range reads and edit results use the same `PitLineRange` shape, and the transcript shows each range with a gap marker between them.
- `session.outline()` entries for assistant tool calls report `argumentTokens`. When their calls applied file edits, they also report `edits`: in a recorded session, program arguments were 1.2 MB against 1.8 MB of results (#252). A successful `typescript` result records the edits its program applied in `details.edits`: file, revision, change count, and deletion, for up to 32 edits. Eliding an edit call's arguments names those files and revisions in the stub, for example `applied: src/parse.ts @ rev1 (3 changes)`.

### Changed

- **Behavior change:** `session.elide` and `session.summarize` apply when the run ends by default, instead of after the current turn (#262). Mid-run the prompt cache is always warm, so an edit there always rewrites it. The next prompt's request often comes after the cache has expired, and rewrites the conversation anyway: about half of replies did in the audited sessions. Pass `when: "now"` to apply an edit after the current turn, for a cleanup early in a long run. Receipts report `appliesAt: "run_end"` or `"turn_end"`. Deferred edits apply at the next turn end once context reaches 50% of the window, and the context-pressure notice is skipped while they wait. A failed call, a tree change, a new session, or a reload discards them.
- `session.setNote` only appends (#248). A replacement is a new `<model-note key="…" version="n" replaces="earlier">` entry, and `null` appends a `removed` entry, so note changes no longer rewrite the cached prefix. `session.notes()` lists each key's newest version, and `session.outline()` marks older ones `superseded`. Older versions drop beside an elide or summarize, or when every visible version would exceed the note budget. In a live session, a replace and a removal appended 309 and 30 tokens, and the next request read 198,841 cached tokens and wrote 932.
- Saved-function catalog changes no longer patch the system prompt mid-session (#250). Providers that fold system updates into the leading prompt rewrote the whole cached conversation for each change. Pit now keeps the recorded catalogs, and announces the change in a short `pit.catalog-update` message, until a session start, a tree change, a compaction, or an expired cache rewrites the prompt anyway. Providers that keep mid-conversation system messages still get the update at once.
- The guideline and the context-pressure notice state what context edits cost: elide and summarize together in one call, and an immediate edit pays back after about 15 × `estimatedReprefillTokens` ÷ `estimatedTokensFreed` requests (#247). The tool description names edits with `context` and range reads as anchor sources.
- Context-edit re-prefill estimates follow how the active model's provider caches the prompt (#246). Anthropic Messages, Bedrock Converse, and OpenAI-compatible APIs with Anthropic-style `cache_control` cache only at breakpoints after the system prompt and the last user message, so changing an earlier entry is now estimated as rewriting the whole conversation, sized from Pi's reported context usage, with the freed tokens scaled to match. OpenAI Responses and other Chat Completions APIs keep the estimate from the edited entry to the leaf; other APIs get the whole-conversation estimate as an upper bound. Edit receipts, `session.outline()`, and `pit.context-edit` records report the assumption as `cacheMode`, and the transcript names it. In a recorded 1,127-request session on a breakpoint provider, requests after context edits rewrote 21.7M cached tokens against the previous estimate of 3.1M.
- Pit compiles submitted TypeScript with TypeScript's own `transpileModule` instead of esbuild, and esbuild is now only a development dependency for bundling the Wasmtime smoke adapter. Installing Pit no longer downloads esbuild's native binary or runs its postinstall script, which npm's `allow-scripts` check reports as unapproved. Compiling a typical program takes about as long as before, roughly 1 ms.
- Development scripts and the Wasmtime prebuild workflow run TypeScript with Node's built-in type stripping and a small resolve hook, `scripts/typescript-resolve.mjs`, instead of `tsx`, which is removed. `tsconfig.json` enables `erasableSyntaxOnly` so every source stays runnable this way, and constructor parameter properties became explicit fields. `npm run globals:check` takes about 0.2 s instead of 0.5 s.
- When an injected function can't be resolved, the TypeScript validation error suggests up to three close names and lists the functions in that namespace, instead of appending every available function (#254).

### Fixed

- A `typescript` call whose only argument is a copied elision stub, `{ elided: "[Pit: these arguments were elided …]" }`, gets an error that names the mistake instead of Pi's schema error for a missing `code`.

### Security

- Pit's runtime dependencies no longer include `braces`. `fast-glob` is replaced by `tinyglobby`, which matches with `picomatch`, so `npm audit --omit=dev` no longer reports [GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm), a stack-exhaustion denial of service from deeply nested brace patterns that has no patched `braces` release. `workspace.glob` and `workspace.search` return the same entries, with two exceptions: a pattern that leaves the working directory and comes back into it returns the shorter equivalent path, such as `../package.json` for `../../pit/package.json`; and a `workspace.glob` truncated at `limit` keeps the first entries in sorted order rather than discovery order.

## [0.26.0] - 2026-10-02

### Added

- `.pi/pit.json` accepts `paths.project` and `paths.user`, the directories Pit loads saved functions from and promotes them to. They default to `.pi/functions` and `$PI_CODING_AGENT_DIR/functions` (`~/.pi/agent/functions`). Relative paths resolve against the project root and `~` expands to the home directory; either may point outside the project, for example to a separate repository of functions or to one collection of user functions per language.

### Changed

- **Behavior change:** project functions load in every project Pi trusts. The `projectFunctions.enabled` opt-in in `.pi/pit.json` is removed and ignored if present, and `context.get()` no longer returns `projectFunctionsEnabled`. Saving, promoting, and removing project functions need only project trust.

## [0.25.0] - 2026-10-02

### Added

- `session.elide` also accepts assistant entries with tool calls. It replaces each call's arguments with a stub that points to `session.inspectEntry` and keeps the entry's text, thinking, and each call's ID and name. In a long coding session, tool-call arguments were 93% of the assistant side of context, and elide could not shrink them. Provider replay probes through Anthropic Messages (Bedrock) and OpenAI Responses accepted stubbed arguments, including next to signed thinking, and kept the prompt cache up to the first edited entry (#222).

### Changed

- Pit's system prompt is shorter and states each rule once:
  - seven plain guidelines replace eight, and the data guideline gives both budgets, 4 MB for what a program reads and 50 KB for what it returns;
  - the tool description drops repeated injection and anchor rules and says the 50 KB limit applies to returned values;
  - the global function list uses one summary per namespace and now names `runtime.completedCalls`;
  - project and user function catalogs list each function's signature and first sentence, with parameter documentation available from `functions.get(name)`;
  - the `[Session functions: ...]` notice appears only when the list changes, instead of on every result.

  Pit's fixed prompt text falls from about 6,580 to 5,350 characters, and this repository's project catalog from 11,650 to about 6,600. Pi still adds `<rules>` for its built-in tools, whose declarations Pit hides, and a skills hint naming the `read` tool; that needs a Pi change ([earendil-works/pi#10343](https://github.com/earendil-works/pi/issues/10343)).

## [0.24.1] - 2026-10-01

### Fixed

- A program cancelled or timed out while a host call was running no longer reports that call as recoverable. The interrupted call still settled, for example as a shell command that exited with 130, and the completed-call record kept it. A cancelled program showed `↺ Recoverable: 1 completed call`, and `runtime.completedCalls` returned the interrupted result (#211).

## [0.24.0] - 2026-10-01

### Added

- A failed program's completed host calls stay recoverable. Its result says how many calls it completed and how to read them; `runtime.completedCalls(toolCallId)` returns their values, so a later program does not need to repeat calls that consumed input. Pit keeps the newest 128 calls and 4,000,000 bytes per program, in memory, for the 8 most recent failed programs in the Pi session (#211).

### Changed

- In context windows larger than 400K tokens, Pit adds a context-pressure notice when context first reaches 200K tokens, before the 50% and 75% notices. Notices record the threshold that fired, the transcript row names a token threshold, and `sessions.analyze()` counts notices by threshold, such as `50%` or `200K` (#220).
- The context-management guideline says which entries `session.elide` and `session.summarize` accept and points to `session.inspectEntry`. A rejected elide names the IDs that can be elided, and a rejected summarize suggests a valid nearby range when there is one (#221).
- **Behavior change:** a raw `workspace.read` returns the whole file by default, up to 4,000,000 bytes, and fails when the selection is larger instead of returning a shortened copy that a parser could mistake for the file; pass `offset` and `limit` to read part of it. Process methods accept `maxBytes` up to 4,000,000 and `maxLines` up to 1,000,000, so a program can capture and parse large output; the defaults stay 50 KB and 2,000 lines. Hashed reads and the model-visible result keep Pi's 50 KB budget (#210).

## [0.23.1] - 2026-10-01

### Changed

- The usage guide documents calling other Pi tools from TypeScript: finding them with `toolIndex`, injecting them from `tools`, what results contain and leave out, and when to prefer them over `workspace`, `gh`, `http`, and `shell`. The reference covers `tools` and `toolIndex`, the custom-functions guide covers functions that inject tools and their `(unavailable)` state, and troubleshooting covers a missing tool (#193).

### Fixed

- Host calls stopped because their program was cancelled or timed out show as `⚠ cancelled` or `⚠ timed out` in the execution view, instead of `✗ failed`. They no longer count toward "N calls failed so far" or add "execution had failures" to a cancelled result. A call that fails on its own while the program runs still shows as failed.

## [0.23.0] - 2026-09-30

### Added

- Models can manage their own context with branch-local `session.*` globals (#198):
  - `session.outline()` pages the model-visible entries on the active branch with their tokens, re-prefill cost, edit state, and whether the model may edit them. `session.inspectEntry(id)` pages an entry's original content, including elided, summarized, and compacted entries.
  - `session.elide(ids)` replaces tool results with stubs that point to `session.inspectEntry`. `session.summarize({ from, to, summary })` replaces a closed range of completed turns with a summary the model writes; the range's first assistant entry keeps its tool calls, so calls stay paired and roles still alternate. Edits are one-way for the model: `session.inspectEntry` reads any original, and `/tree` to a point before an edit reverts it.
  - `session.setNote(key, content)` keeps a keyed working note at the end of context, and `session.notes()` lists live notes. Notes share the larger of 4,096 tokens and 10% of the context window, and Pit re-appends notes a compaction summarized away.
  - Edits are staged and apply at the end of the turn, only when the call that staged them succeeds. Pi records them as `context_edit` entries, so `/tree` to an earlier point shows the originals and raw history, exports, and usage are unchanged. User messages, other extensions' messages, summaries, and the running turn are protected.
  - The transcript shows notes and a row for each applied edit with its token effect. Tool results summarize staged edits, for example `Staged elide of 1 tool result · ~2K tokens freed · applies after this turn`, and list an outline one entry per row.
- When context usage first crosses 50% or 75%, Pit appends a short notice pointing the model to these functions, and the prompt gains one context-management guideline.

### Changed

- Tested with Pi 0.99.2. The Pi development packages and `@earendil-works/pi-codemode` are 0.99.2.

### Security

- `npm audit` still reports `brace-expansion` 5.0.9 (GHSA-q2hr-2g5m-vwhr, GHSA-qhr7-859c-m2p7, GHSA-6j4f-fj2g-mc7p) through Pi 0.99.2's published `npm-shrinkwrap.json`. Pit doesn't ship it: Pi is a development and peer dependency and provides its own copy.

## [0.22.1] - 2026-09-30

### Changed

- The native runtime is built with Wasmtime 49.0.1 (from 48.0.2) and Rust 1.98.1 (from 1.95.0). Updated native crates: `napi` 3.13.0, `napi-derive` 3.6.9, `napi-build` 2.5.0, `futures` 0.3.34, and the QuickJS guest's `wit-bindgen` 0.62.0. Prebuilds for all six platforms are published with this release.
- Smoke-test containers use Debian 13 (`trixie`) images: `rust:1.98-trixie` and `node:24-trixie-slim`.
- Development tooling: Pi packages 0.99.1, Vitest 5.0.3, oxlint 1.86.0, and oxfmt 0.71.0. Dependabot now also tracks Rust crates and container images.
- TypeScript stays at 6.0.3: TypeScript 7 no longer exports the compiler API Pit validates programs with (#196).

### Security

- `npm audit` reports `brace-expansion` 5.0.9 (GHSA-q2hr-2g5m-vwhr, GHSA-qhr7-859c-m2p7, GHSA-6j4f-fj2g-mc7p) through Pi 0.99.1's published `npm-shrinkwrap.json`, which npm honors over Pit's lockfile. Pit doesn't ship it: Pi is a development and peer dependency and provides its own copy. The fix needs a Pi release.

## [0.22.0] - 2026-09-30

### Added

- Programs can inject the Pi and MCP tools Pi lets a `typescript` call use, as typed `tools.*` functions, for example `async ({ tools: { mcp__github__list_issues } }) => ...`. Calls run through `ctx.executeTool()`, so Pi's argument preparation, validation, and hooks apply.
  - Arguments are typed from each tool's schema and checked before the program runs.
  - MCP results are unwrapped to the server's structured content, validated against its schema after undeclared properties are removed, or to its text. Server errors throw with the tool's name.
  - Images a tool returns attach to the result.
  - A nested `terminate` (for example, from pi-goal's `goal_complete`) ends the turn when the program succeeds.
  - `toolIndex.search` and `toolIndex.describe` find tools and show their declarations. `typescript`'s description lists the injectable tools and steers services they cover away from Pit's `workspace`, `gh`, `http`, and `shell`.
- Saved session, project, and user functions can inject `tools.*`. When a tool is missing, for example while an MCP server is disconnected or before servers connect on resume, a function that needs it is kept.
  - Running it, or anything that depends on it, fails before execution with the missing tool.
  - `functions.getSaved`, `functions.listAll`, and `/functions` report it `(unavailable)` rather than `(invalid)`, with the reason.
  - It works again when the tool returns. While the tool is callable, saved calls are checked against its real schema.
- While a call runs, its collapsed view lists the latest running host calls, how many others are running, and how many have failed so far, instead of only `Running...`.
- `workspace.viewImage(file)` attaches local images to a successful TypeScript result using Pi's image recognition and model-aware processing. Image bytes stay outside sandbox JSON; one invocation can attach up to 8 images in call order, with bounded source, per-image, and total encoded sizes, visible image identity and text-only-model warnings, and expanded processing notes.

### Changed

- **Breaking:** Pit requires Pi 0.99 or newer and is tested with Pi 0.99.1. On older Pi versions, which cannot hide tools, Pit warns at startup that other tools stay visible to the model.
- Pit hides other tools from the model instead of deactivating them. The model still sees only `typescript` and any `allowedTools` exceptions, but Pi's built-in tools, extension tools, `codemode`, and `tool_search` stay active, and Pit no longer overrides Pi's `defaultTools` setting. MCP tools configured with `"exposure": "direct"` and tools loaded by `tool_search` stay declared.
- `typescript` is registered with `model-only` exposure. Pi's `codemode` scripts and other tools can no longer call it, and codemode's `only` mode no longer hides it from the model.
- Pit depends on `@earendil-works/pi-codemode` for tool declarations, so `tools.*` identifiers and types match what codemode shows for the same tools.

### Fixed

- Report a saved function's type errors once. Each error also appeared a second time, from Pit's internal `/pit/saved-signatures.ts` copy of the same source.
- Keep tools that MCP, `codemode`, or `tool_search` activated after `/tree` navigation. Pit re-applied an exclusive tool set, which deactivated `codemode` and MCP tools with `direct` exposure.

## [0.21.1] - 2026-09-28

### Changed

- Result renderers recognize namespace results (workspace reads, searches, edits, lists, globs, stats, and batches; HTTP responses; process results) and execution metadata with compiled TypeBox schemas instead of hand-written type checks. A value that matches the same shapes renders exactly as before, and each schema is now the single description of its shape. Pit's one `isRecord` helper replaces duplicated inline object checks.

## [0.21.0] - 2026-09-27

### Changed

- Reorganize documentation around reader tasks: a shorter introduction and quickstart, dedicated usage, saved-function, configuration, reference, security, and troubleshooting guides, and a documentation index. Contributor setup and checks live in `CONTRIBUTING.md`; the case study is explicitly historical and the security policy follows the latest tagged release.
- Pit adds its skills list and its user and project function catalogs to the system prompt as named sections (`pit_skills`, `pit_user_functions`, `pit_project_functions`) instead of replacing the whole prompt. Pi records sections in the session, so a catalog change patches one section and keeps the cached prompt prefix, and prompt changes from later extensions are no longer overridden. When an earlier extension has already replaced the prompt, or on Pi before 0.86, Pit extends that replacement.
- **Breaking:** The root module no longer re-exports `effectiveRegistry`, `reconstructFunctions`, and `validateRegistryCapacity`, which only Pit's tests imported. `GLOBAL_METHODS` remains its public export.

### Fixed

- Declare the tool's `params` argument as any JSON value with an explicit type for each kind (object, array, string, number, boolean, or null) instead of an untyped schema. Some models, such as Claude through an OpenAI Responses gateway, sent every `params` value as a JSON-encoded string, escaping quote-heavy data twice; they now send objects and arrays. Pit still decodes a JSON string for inputs that cannot accept one.
- Accept a function without parameters, such as `async () => 42`, as one that uses no functions; previously Pit rejected it and required `async ({}) => 42`. A first parameter that is not destructured, such as `(_deps, input)`, is still rejected, and the error now names it and suggests `({})`.
- Re-apply Pit's active tools, `typescript` plus any `allowedTools` exceptions, after `/tree` navigation. Pi restores the tool set recorded on the destination branch, which could re-enable other tools or leave `typescript` unavailable.
- Detect an existing skills list from the rendered prompt instead of the selected tools. Pi also lists skills when only `bash` is selected, and when an earlier extension replaced the prompt while `read` was selected, Pit omitted its list and the model received none.
- Treat a `null` optional tool argument (`params`, `label`, `functionId`, `saveOnly`, or `timeoutMs`) as omitted. Clients that sample arguments against a strict JSON schema send `null` for options the model left out; a save-only call then failed with "saveOnly does not accept top-level params", and the call view listed the null options.

## [0.20.1] - 2026-09-27

### Added

- Repository maintainer functions: `pr.editBody` edits a pull request description through literal replacements, checklist ticks, and an appended section, and writes nothing when an expected text is missing or ambiguous. `release.verifyPublished` checks a published release's tag commit and exact asset set, and runs the strict installer from a fresh tag clone.

### Changed

- Repository maintainer functions: `delivery.listChangedFiles({ includeDeleted: true })` also lists tracked deletions and staged rename sources, so its result can be passed straight to `delivery.commit`.
- The release guide lands the version bump through a `release-X.Y.Z` pull request, as `main` requires, and gives the exact strict-installer and isolated tag-install commands.

## [0.20.0] - 2026-09-26

### Changed

- **Breaking:** Injected dependencies are typed as `PitDependencies` and namespace types such as `PitShellFunctions`; the `PitCapabilities` and `Pit*Capability` names are gone. The root module exports `GLOBAL_METHODS` instead of `CAPABILITY_METHODS`, and the contract scripts are `globals:check` and `globals:generate`.
- Guest host calls and retained traces name a `namespace`; the old `capability` field is not accepted. Tool results replayed from older sessions show the raw diagnostic view instead of the structured one.
- Built-in functions come from one catalog of global definitions: 35 native primitives and 28 source globals. `git.*`, `npm.*`, and `gh.*` are now inspectable TypeScript that injects `shell.execFile`, so an override of `shell.execFile` also applies to them and `$next` composes through both layers. Their signatures, argv, validation, and output bounds are unchanged.
- Reflection reports those command globals as `kind: source`, with their source, their `shell.execFile` dependency, and the primitive effects they reach, instead of Git, npm, or GitHub host effects. Errors and traces attribute calls to the global source function, and global source calls no longer create saved-function journals or promotion suggestions.
- The invocation timing summary is one muted line that ranks phases by cost, such as `23ms total: 18ms execution, 4ms validation, 1ms rest`. Malformed retained timing metadata shows the inspectable raw view.
- Test with Pi 0.87.1.

### Removed

- Historical documents from `docs/`: the 0.16 function-system spec and migration guide, and past design, review, and test-audit records. `docs/` now holds the architecture guide, release procedure, and case study. The removed records remain in Git history; the 0.16 guides are at the `v0.16.0` tag.

## [0.19.0] - 2026-09-26

### Added

- Add `gh.prCreate` and `gh.prMerge`. They never prompt: a missing body is sent empty, and `prMerge` requires `method: "merge" | "squash" | "rebase"`.
- Hint when a literal `workspace.search` query that contains regular expression syntax, such as `a|b`, finds nothing: the result's `hint` suggests `regex: true`, and the search view shows it as a warning.
- Explain how to fix a program whose result is not JSON-typed, such as `unknown[]` or `Record<string, unknown>`, after the validation diagnostics.

### Changed

- Repository maintainer functions: `delivery.commit` commits renames that `git mv` already staged, and `tests.probeMutation` can mutate `.pi/functions` sources through the workflow test loader.

### Fixed

- Say where process options go when `npm.run` receives them in place of its script arguments.

## [0.18.1] - 2026-09-26

### Changed

- Organize the repository's project functions into namespaces by operation (`delivery`, `ci`, `pr`, `tests`, `ux`, `sessions`), with names that drop what the namespace says, such as `delivery.validate` for `validatePit` and `ci.inspectFailure` for `inspectGitHubRunFailure`. `.pi/functions/README.md` maps each namespace to its operation and owning skill. New maintainer helpers list failed Vitest tests from CI logs, time runs, jobs, and steps (`ci.inspectTimings`), and keep a terminal shell alive for exit checks.

### Fixed

- Stop a cancelled or timed-out command's descendants too, such as a shell pipeline's processes, which previously kept running after Pit reported the command stopped. Commands now run in their own process group without Pi's controlling terminal, so programs that prompt on `/dev/tty` fail instead of writing into Pi's screen.
- Dismiss a program's `ui.confirm`, `ui.input`, and `ui.select` dialogs when its call ends by cancellation, deadline, or session change; previously they stayed open after the call reported its outcome.
- Ignore user function promotion and removal confirmations answered after their call ended; previously a late Yes still promoted or deleted the function while the transcript recorded only the timeout.
- Name the capability calls that were still running when a call is cancelled or times out, such as `timed out after 3000ms while 1 capability call was still running: ui.confirm`, since their effects may already have started.

## [0.18.0] - 2026-09-25

### Added

- Add project functions for agent-driven terminal acceptance: start and stop an isolated Pi on a private tmux server, run fixtures and cases, and inspect row styles. They refuse any tmux server outside their own runs.

### Changed

- Compile the QuickJS guest once per process instead of on every execution. On linux-arm64, a trivial program's steady-state execution drops from about 140 ms to 6 ms.
- Run coverage and version-independent checks once per CI run, test release runtimes without repeating coverage, and seed native build caches on `main` so pull requests and releases can reuse them.
- Share one set of text budgets and bounding primitives across results, processes, HTTP, reads, failures, progress, and labels, with consistent counted omission markers.
- Render truncated results through their domain view, reporting truncation once and retaining the fitted value in details.

### Removed

- Remove the deprecated Node executor, its fallback, and `PIT_FUNCTION_EXECUTOR`. TypeScript always runs in the Wasmtime/QuickJS runtime; without a usable prebuild, Pit still loads and each run explains how to install one.

### Fixed

- Keep oversized results valid JSON within Pi's output budget, including appended notices: a process result whose output reached its cap no longer collapses to `{`, long strings keep both ends instead of disappearing, and small fields such as exit codes and stderr survive.
- Show a character-safe prefix instead of empty text when a collapsed failure headline or raw read's first line exceeds its budget.
- Keep multi-byte characters whole across process pipe chunks and HTTP byte limits.
- Bound process output while capturing instead of buffering complete streams before truncation.
- Keep bounded tails exact suffixes, so later process output no longer merges into the last retained line.
- Preview collapsed failures with their leading context and decisive tail, such as the last stderr lines of a failed command, around one exact omission count that folds in markers from earlier bounds.
- Count output dropped by live and retained process tails and mark it in progress and execution views.
- Enforce execution deadlines even when a capability handler never settles; previously such a call could keep a tool invocation running past its timeout.
- Attribute capability calls to the correct saved function when saved functions run concurrently.
- Report guest errors by name and message instead of appending a stack frame that pointed into generated code.
- Report a guest's own failure as that failure when the deadline elapsed without interrupting it, and explain programs that await a promise that never settles.
- Refresh stale or unmarked Wasmtime prebuilds on install, and use the latest release's prebuilds for unreleased versions; linux-arm64 prebuilds are no longer committed to Git.

## [0.17.0] - 2026-09-24

### Added

- Allow selected Pi tools alongside `typescript` through a trusted project's `allowedTools` configuration, with case-sensitive names and `*` patterns that respect Pi's tool restrictions.
- Lead npm audit, outdated, and pack results with useful overviews while keeping complete retained payloads inspectable.
- Record monotonic invocation phase timings in `details.timings`, including failed and replayed calls.

### Changed

- Put completed tool output and decisive diagnostics before inputs and execution history in expanded views.
- Preserve semantic outcomes, retained fields, and explicit truncation notices across workspace, process, Git, GitHub, HTTP, and compound results.
- Bound live dashboards with counted omissions while keeping active and failed work visible and exposing all retained calls in the final expanded view.
- Compose trusted project workflows through shared helpers, with jq-backed session analysis, byte-bounded inspection, strict input ranges, and workflow-specific CI discovery.
- Reuse validated dependency graphs and share bounded source formatting between execution and display, reducing cached preparation to about 2 ms in isolated samples.
- Link process progress to its host capability call, keeping concurrent and nested process output attributed without duplicate sections.
- Show small values, stdout, and homogeneous file-read summaries in collapsed results while deferring highlighting of hidden bodies.
- Update the tested Pi integration to 0.86.0 and refresh development dependencies.

### Fixed

- Improve saved-function viewer contrast on dark themes, including scope badges, metadata, and shortcuts.
- Distinguish cancellation, timeout, and interrupted generation without misclassifying source excerpts or inventing execution timing.
- Avoid duplicate retained process output without hiding additional diagnostics or differently interleaved streams.
- Preserve wrapping, hanging indentation, and terminal sanitization through nested and streaming views.
- Explain namespace-capture errors during saved-function resolution more clearly.

## [0.16.1] - 2026-09-18

### Changed

- Reduce fixed model-facing prompt prose from 7,536 to 5,968 characters (20.8%) while documenting layered resolution, promotion, `$next`, paginated inspection, and portable guest constraints.
- Keep calling guidance engine-agnostic and remove repeated tutorials from function catalogs without dropping signatures or useful parameter documentation.
- Measure all prompt parameter descriptions and compile emitted examples in regression tests.

### Fixed

- Stop advertising Node's unavailable `process` global in the portable authoring contract, while preserving direct Node executor security tests.
- Make Wasmtime console methods explicit no-ops, avoiding the native WASI stdio runtime panic without inheriting host output streams. Return diagnostics instead of logging them.

## [0.16.0] - 2026-09-18

### Added

- Inspect native globals, shadowed definitions, provenance, signatures, `$next`, and effect closures through one paginated registry API and read-only-aware function manager.
- Enforce signature-compatible layered overrides and support typed `$next` in session, user, and project definitions, including named execution, promotion, reload, and safe fallback removal.
- Add `functionId` for namespaced session definitions, preserving full identifiers through replay, promotion, catalogs, and traces.
- Build and smoke-test Linux, macOS, and Windows ARM64/x64 Wasmtime addons in CI, attach them to tagged releases, and install only the matching checksum-verified prebuild during Git package installation.
- Propagate external cancellation into Wasmtime through race-safe execution IDs and epoch interruption.

### Breaking changes

- Require explicit method-level dependency injection for built-ins and saved functions; lexical saved-function calls and whole-namespace capture are removed.
- `functions.listAll()` now returns a paginated registry result; `getSaved()` includes native globals and may have no authored source.
- User-owned functions use `user` scope and `${PI_CODING_AGENT_DIR}/functions/`, loaded automatically without enablement configuration.
- Remove legacy user/project path readers and user-global management aliases; user APIs are `listUser`, `getUser`, and `removeUser`, with promotion `{ to: "user" }`.
- Ignore pre-upgrade `pit-functions` session entries. New definitions use branch-local `pit-function-definitions` entries.
- Discover documented functions recursively by canonical path, with bounded reads and collision/symlink checks. Invalid definitions block affected calls instead of silently falling back.
- No automatic migration: old files remain untouched. See [the migration guide](https://github.com/cv/pit/blob/v0.16.0/docs/function-system-migration.md).

### Changed

- Make Wasmtime the default TypeScript function executor.
- Retain the deprecated permission-restricted Node fallback for unavailable or unloadable implicit prebuilds; explicit Wasmtime requests remain strict.

### Security

- Run each submitted program in a fresh fuel-, time-, memory-, call-, and protocol-bounded Wasmtime store with a non-inheriting WASI Preview 2 context.

### Known limitations

- Function-viewer metadata can have low contrast on dark themes; tracked for a follow-up release in [#90](https://github.com/cv/pit/issues/90).

## [0.15.1] - 2026-09-16

### Fixed

- Raise the bounded Vitest timeout to 15 seconds so compile-heavy project integration tests remain deterministic under CI coverage instrumentation.

## [0.15.0] - 2026-09-16

### Changed

- Project functions are now written to `.pi/functions/`; legacy `.pi/pit/functions/` files remain readable, with new-path definitions taking precedence.
- Persistent function scope now comes from storage location or explicit promotion APIs instead of `@pit project` and `@pit global` JSDoc tags.
- Directly submitted named functions always begin session-scoped and require `functions.promote()` or the `/functions` TUI for persistence.
- Pit's trusted project workflow helpers moved to `.pi/functions/`.

### Compatibility

- Existing marked persistent files continue to load; scope tags are ignored.
- Updating a legacy project function writes the new path and removes the old copy. Project removal clears both locations to prevent legacy definitions from resurfacing.

## [0.14.1] - 2026-09-16

### Fixed

- Report timed-out streaming processes with exit code 124 and aborted processes with exit code 130 instead of treating signal termination as success.
- Add bounded timeout and abort diagnostics to process results.
- Escalate to SIGKILL when a child ignores SIGTERM.

## [0.14.0] - 2026-09-16

### Added

- Added an adaptive-music case study with a sanitized session transcript.
- Added bounded model-catalog refresh diagnostics and provider-scoped refresh cancellation.
- Added public project governance, security, contribution, and release documentation.
- Added Node.js 22 and 24 CI coverage, runtime dependency auditing, and automated tagged GitHub releases.

### Changed

- Upgraded the tested Pi integration to 0.85.1 and Vitest to 4.1.11.
- Simplified execution dashboard model construction and reduced maintainability-audit findings.
- Reworked public installation guidance around tagged GitHub distribution while keeping npm publication disabled.

### Fixed

- Rebuilt saved-function viewer highlighting after theme changes.
- Preserved multiline syntax colors across hashed prefixes and TUI line boundaries.
- Resolved all reported npm dependency advisories.

## [0.13.3] - 2026-08-06

- Completed the feature-oriented source reorganization and strengthened architecture boundary checks.

## [0.13.2] - 2026-08-06

- Organized source modules around feature boundaries and reduced root-level coupling.

## [0.13.1] - 2026-08-06

- Simplified saved-function internals while preserving project and session behavior.

## [0.13.0] - 2026-08-05

- Added user-global saved functions and scoped function management.

Earlier release history is available on the [GitHub Releases](https://github.com/cv/pit/releases) page.

[Unreleased]: https://github.com/cv/pit/compare/v0.38.0...HEAD
[0.38.0]: https://github.com/cv/pit/compare/v0.37.1...v0.38.0
[0.37.1]: https://github.com/cv/pit/compare/v0.37.0...v0.37.1
[0.37.0]: https://github.com/cv/pit/compare/v0.36.6...v0.37.0
[0.36.6]: https://github.com/cv/pit/compare/v0.36.5...v0.36.6
[0.36.5]: https://github.com/cv/pit/compare/v0.36.4...v0.36.5
[0.36.4]: https://github.com/cv/pit/compare/v0.36.3...v0.36.4
[0.36.3]: https://github.com/cv/pit/compare/v0.36.2...v0.36.3
[0.36.2]: https://github.com/cv/pit/compare/v0.36.1...v0.36.2
[0.36.1]: https://github.com/cv/pit/compare/v0.36.0...v0.36.1
[0.36.0]: https://github.com/cv/pit/compare/v0.35.1...v0.36.0
[0.35.1]: https://github.com/cv/pit/compare/v0.35.0...v0.35.1
[0.35.0]: https://github.com/cv/pit/compare/v0.34.0...v0.35.0
[0.34.0]: https://github.com/cv/pit/compare/v0.33.0...v0.34.0
[0.33.0]: https://github.com/cv/pit/compare/v0.32.0...v0.33.0
[0.32.0]: https://github.com/cv/pit/compare/v0.31.0...v0.32.0
[0.31.0]: https://github.com/cv/pit/compare/v0.30.1...v0.31.0
[0.30.1]: https://github.com/cv/pit/compare/v0.30.0...v0.30.1
[0.30.0]: https://github.com/cv/pit/compare/v0.29.1...v0.30.0
[0.29.1]: https://github.com/cv/pit/compare/v0.29.0...v0.29.1
[0.29.0]: https://github.com/cv/pit/compare/v0.28.1...v0.29.0
[0.28.1]: https://github.com/cv/pit/compare/v0.28.0...v0.28.1
[0.28.0]: https://github.com/cv/pit/compare/v0.27.1...v0.28.0
[0.27.1]: https://github.com/cv/pit/compare/v0.27.0...v0.27.1
[0.27.0]: https://github.com/cv/pit/compare/v0.26.0...v0.27.0
[0.26.0]: https://github.com/cv/pit/compare/v0.25.0...v0.26.0
[0.25.0]: https://github.com/cv/pit/compare/v0.24.1...v0.25.0
[0.24.1]: https://github.com/cv/pit/compare/v0.24.0...v0.24.1
[0.24.0]: https://github.com/cv/pit/compare/v0.23.1...v0.24.0
[0.23.1]: https://github.com/cv/pit/compare/v0.23.0...v0.23.1
[0.23.0]: https://github.com/cv/pit/compare/v0.22.1...v0.23.0
[0.22.1]: https://github.com/cv/pit/compare/v0.22.0...v0.22.1
[0.22.0]: https://github.com/cv/pit/compare/v0.21.1...v0.22.0
[0.21.1]: https://github.com/cv/pit/compare/v0.21.0...v0.21.1
[0.21.0]: https://github.com/cv/pit/compare/v0.20.1...v0.21.0
[0.20.1]: https://github.com/cv/pit/compare/v0.20.0...v0.20.1
[0.20.0]: https://github.com/cv/pit/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/cv/pit/compare/v0.18.1...v0.19.0
[0.18.1]: https://github.com/cv/pit/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/cv/pit/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/cv/pit/compare/v0.16.1...v0.17.0
[0.16.1]: https://github.com/cv/pit/compare/v0.16.0...v0.16.1
[0.16.0]: https://github.com/cv/pit/compare/v0.15.1...v0.16.0
[0.15.1]: https://github.com/cv/pit/compare/v0.15.0...v0.15.1
[0.15.0]: https://github.com/cv/pit/compare/v0.14.1...v0.15.0
[0.14.1]: https://github.com/cv/pit/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/cv/pit/compare/v0.13.3...v0.14.0
[0.13.3]: https://github.com/cv/pit/releases/tag/v0.13.3
[0.13.2]: https://github.com/cv/pit/releases/tag/v0.13.2
[0.13.1]: https://github.com/cv/pit/releases/tag/v0.13.1
[0.13.0]: https://github.com/cv/pit/releases/tag/v0.13.0
