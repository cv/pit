# Architecture

This document describes the runtime at this source revision. It is a maintainer's map, not a promise that every internal interface is stable. User-facing behavior belongs in the [usage guide](usage.md), [saved-functions guide](saved-functions.md), and [reference](reference.md). Start with [contributing](../CONTRIBUTING.md) for local development; release procedure belongs in [releasing.md](releasing.md).

Pit presents one `typescript` tool to the model. Submitted TypeScript is formatted and type-checked in the trusted extension host, compiled into a self-contained program, and evaluated by a fresh QuickJS VM in Pi's codemode sandbox: QuickJS compiled to WebAssembly, running in its own Node worker thread. The VM has no ambient authority. It requests effects from the host through explicitly injected functions such as `workspace.read`, `git.status`, and `http.request`.

## System model

```text
Pi extension host
│
├─ src/index.ts                         composition root
│  ├─ FunctionState                    persistent/session source state
│  ├─ SavedFunctionService             preparation, promotion, persistence, removal
│  ├─ saved-function lifecycle         Pi events, prompt catalogs, /functions
│  ├─ codemode FunctionExecutor        QuickJS in a worker; no fallback runtime
│  └─ TypeScript tool adapter          request orchestration and rendering
│
├─ trusted preparation path
│  ├─ Oxfmt source canonicalization
│  ├─ TypeScript semantic validation
│  ├─ layered function graph and grant resolution
│  └─ TypeScript transpilation
│
├─ worker-thread boundary
│  ├─ fresh worker + QuickJS Wasm VM (pi-codemode)
│  └─ queued JSON requests through one pitCall() global
│          │
│          └─ bounded concurrent host callbacks
│
└─ trusted host-call dispatcher
   ├─ exact resolved effect grant
   ├─ workspace and process adapters
   ├─ Pi session, command, model, runtime, and UI adapters
   ├─ function management and attribution
   └─ bounded HTTP requests
```

There are three distinct authority layers:

1. **Pi and the Pit extension host are trusted.** They hold the extension context, function state, filesystem access, process execution, network access, and UI handles.
2. **Each submitted program runs in an untrusted Wasm guest.** The QuickJS VM has no filesystem, environment, network, modules, timers, or stdio of its own. A memory limit, a wall-clock deadline that terminates its worker, and protocol limits bound each invocation.
3. **Injected functions deliberately reintroduce selected host authority.** The sandbox is a boundary around direct access, not around effects explicitly exposed by a function. The host enforces the exact resolved transitive effect grant.

Pit has no long-lived code worker or daemon. Each TypeScript invocation starts a new worker thread and QuickJS VM; only extension-host state, the compiled QuickJS Wasm module, and persisted function definitions survive between calls.

## Extension composition and Pi lifecycle

`src/index.ts` is the composition root. Loading the extension:

1. creates one mutable `FunctionState` for the loaded extension instance;
2. creates a promise-tail commit queue that serializes saved-function mutations, including failed mutations;
3. creates `SavedFunctionService`, which owns coordinated state and persistence changes;
4. registers saved-function lifecycle handlers and the `/functions` manager; and
5. registers the `typescript` tool and its renderers.

The function state is intentionally explicit rather than hidden in module globals. The commit queue protects multi-step operations such as validate-write-reconcile from racing when tool calls or UI actions overlap.

### `session_start`

On session start, `src/functions/lifecycle.ts`:

1. clears in-memory usage counts and promotion suggestions;
2. loads user functions automatically from the active Pi agent directory;
3. makes package-owned global definitions available independently of persistent configuration;
4. loads project definitions only for a project Pi trusts, from `paths.project` in `.pi/pit.json` (default `.pi/functions`);
5. loads and validates persistent candidates;
6. reconstructs session definitions from the active Pi branch's custom entries;
7. reconciles scope precedence and dependency closure;
8. reports a bounded set of loading errors through the UI; and
9. activates `typescript` and any configured `allowedTools` exceptions, keeping tools other extensions activated. `typescript` is registered with `model-only` exposure, so other tools cannot call it, and its `prepareLoadout()` hook hides the declarations of other active tools except `allowedTools` matches, MCP tools with `direct` exposure, and tools loaded by `tool_search`.

### `session_tree`

When branch navigation changes the active session tree, Pit reconstructs session functions from that branch's entries, resets usage suggestions, and reconciles the effective registry again. Session functions therefore follow Pi's branch history instead of behaving as process-global mutable state. Pi restores the destination branch's recorded tool set before this event, so Pit then adds `typescript` and its `allowedTools` exceptions back; a branch recorded before Pit or before an `allowedTools` change could lack them. Tools restored with the branch, such as those `tool_search` loaded, stay active.

### `before_agent_start`

Before an agent turn starts, Pit adds named sections to Pi's structured system prompt:

- `pit_skills`: discovered skills, when the incoming Pi prompt does not already contain them;
- `pit_user_functions`: user function signatures and summaries; and
- `pit_project_functions`: project function signatures and summaries.

Pi records each section in the transcript's system messages, and a changed section as a patch. Only providers that keep mid-conversation system messages send that patch in place. Every API Pi ships folds patches into the leading system prompt by default, so a catalog patch would rewrite the whole cached conversation. Pit therefore keeps the recorded catalogs byte for byte during a session. It announces changes once, in a `pit.catalog-update` message that lists added and changed functions in full and removed ones by name. It sends the current catalogs only when the request rewrites the prompt anyway: the first prompt after a session start, `/reload`, or branch change, and a prompt whose cache has expired (including after a compaction or model change). A proxy that keeps mid-conversation system messages can set `compat.supportsMidConvoSystemMessages: true` on its model in `models.json`; Pit then sends each catalog change as it happens. An empty section is left unset, which Pi records as its removal. Pit does not return a replacement `systemPrompt`, which would make the whole prompt opaque and ignore section changes from later extensions. Pi sends only the replacement text once any handler forces one, so when an earlier extension has already done so, Pit extends that replacement instead.

Persistent function source is not copied into the prompt. Session overrides are identified as overrides, and the full source closure is injected only during compilation when submitted code references a saved function.

## TypeScript invocation lifecycle

`src/tool/typescript.ts` is the application adapter between Pi's tool API and Pit's internal services. A normal invocation follows this order:

1. **Canonicalize source.** Pit asks Oxfmt to format the completed submission with a fixed configuration. Formatting is best-effort: formatter failure does not replace the more useful validation path.
2. **Prepare candidate state.** `SavedFunctionService.prepare()` classifies the source as anonymous or as a named top-level function. A named direct submission is always prepared as a session definition. Project or user persistence requires an explicit promotion path.
3. **Validate the candidate registry.** The new definition is evaluated against the registry that would exist after a successful commit. This makes the definition available to its own first execution without mutating live state prematurely.
4. **Compile and execute.** Pit resolves reachable saved functions, generates scope-aware wrappers, compiles the program, starts a fresh sandbox VM, and dispatches host calls.
5. **Commit only after success.** A named direct submission is appended to Pi's session history and installed in memory only after execution succeeds. Failed definitions do not become active. With `saveOnly`, execution is skipped but the same validated commit path is used.
6. **Build a bounded result.** The model receives the result fitted to Pi's output budget as valid JSON with counted omission markers, followed by saved-function guidance, promotion suggestions, and a compact session catalog. Structured details retain traces, progress, and the same fitted value.

Anonymous expressions do not mutate function state. Top-level `params` are accepted only for function expressions and are supplied as the second argument to the submitted function. The public tool timeout defaults to 30 seconds and is bounded to 1–300,000 milliseconds.

The execution pipeline deliberately separates **prepare**, **run**, and **commit**. This is the main transactional invariant for session definitions: runtime failure cannot leave a partially installed function.

## Validation, dependency discovery, and compilation

### Semantic validation

`src/sandbox/validation.ts` creates an in-memory TypeScript program with four virtual files (with diagnostic formatting and hints in `src/sandbox/validation-diagnostics.ts`):

- the generated global function contract and allowed sandbox globals;
- declarations for effective models, tools, and saved functions;
- saved-function source signatures for reachable definitions; and
- the submitted program wrapper.

Validation uses strict ES2022 compiler settings without emitting JavaScript. Diagnostics are deduplicated, bounded, and rewritten to locations in the submitted source. The actual serialized `params` value is included in validation so obvious input-shape mismatches fail before guest execution starts.

The authoring contract exposes portable language globals, bounded `setTimeout`, and `console.log/warn/error`, but not Node's `process`, `require`, or `Buffer`. The guest wrapper gives the program no-op console methods, and `setTimeout` is a host-timed request bounded by the execution deadline. Visible diagnostics must be returned as data.

Validation results use a bounded 128-entry cache keyed by source, effective function sources, available names, execution form, and input. Both successful and failed validations are cached.

### Dependency discovery

Saved-function references are not found with text matching. `src/functions/graph.ts` constructs a small TypeScript program, binds candidate names to compiler symbols, and records runtime identifier references. This avoids treating shadowed names and type-only references as dependencies.

The graph supports:

- direct and transitive dependency resolution;
- reverse dependent lookup for safe removal;
- strongly connected component detection for cycles; and
- bounded fingerprinted caches for registries and source references.

Only definitions reachable from the submitted source are compiled into a guest program. The complete transitive closure is resolved with cycle-safe traversal; generated declarations and deferred wrappers allow mutually referential definitions to be assembled without depending on assignment order.

### Layered runtime generation

`src/functions/unified-runtime.ts` generates wrappers for concrete resolved definitions. Explicit dependencies resolve virtually against session, project, user, and package-owned global definitions. This replaces the former scope-pinned lexical runtime; multi-function dependency cycles are rejected.

Only direct declared dependencies are injected. The trusted host grants the resolved transitive private-effect closure. Generated wrappers attach function identity and scope to host calls; trace scope uses `user` directly without translation to the old `global` name.

### Compilation

After validation and scope resolution, TypeScript's `transpileModule` erases types from the generated expression and emits ES2022 JavaScript with an inline source map. It treats the expression as a module with preserved syntax, so the output gains no `"use strict"` prologue or `export {}` marker. Compilation has a separate bounded 128-entry cache. Validation, compilation, and dependency caches can be cleared together for tests and diagnostics.

## Sandbox and RPC boundary

`src/sandbox/codemode-executor.ts` runs each program in `CodemodeSandbox` from `@earendil-works/pi-codemode`, the sandbox behind Pi's own codemode tool. Each execution gets its own worker thread and QuickJS VM; the compiled `quickjs-wasi` module is loaded once per process. The runtime is a regular npm dependency, so nothing is downloaded or built per platform.

`src/sandbox/guest-source.ts` wraps the compiled program in a script that reaches the host through one `pitCall()` global: host calls, timers, the result, and the program's failure are JSON requests that the host answers. The program is evaluated inside a function whose parameters shadow `pitCall` and the sandbox's own helpers (`text`, `image`, `exit`, `store`, `load`, `tools`, and `ALL_TOOLS`) and replace its console. Shadowing keeps the authoring contract clean; it is not the security boundary, since `globalThis.pitCall` stays reachable and the host checks every request.

Requests and responses are JSON strings bounded on both sides. A malformed or oversized request ends the execution, even if the program catches the rejection. The host dispatcher validates every call against the resolved grant before invoking a host handler. At most 32 host calls run at once; further calls queue in the dispatcher, and a queued call never starts once its execution has stopped. Calls the program started but did not await still finish before a successful result is reported. When the deadline passes or the call is cancelled, the executor answers every pending guest call and aborts the sandbox, which terminates the worker, so a host handler that ignores its abort signal cannot extend the execution. The error names the calls that were still running, whose effects may have started. Their signal dismisses dialogs the program opened, and user function promotion and removal ignore a confirmation answered after the call ended.

Saved-function attribution is passed explicitly: every generated function receives its caller's invocation context, and host calls carry the context of the function that made them. QuickJS has no async context tracking, so no invocation state is shared between concurrent calls.

Current defensive bounds are:

| Resource                     | Effective host limit |
| ---------------------------- | -------------------: |
| Protocol frame               |      8,000,000 bytes |
| Host calls per invocation    |                1,024 |
| Concurrent host calls        |                   32 |
| Saved-function nesting depth |                   32 |
| Default TypeScript wall time |           30 seconds |
| Default memory limit         |               128 MB |

Timeouts and explicit cancellation abort one signal, which terminates the sandbox worker and reaches cooperative host handlers. A program that awaits a promise with no host call or timer pending can never resume, so it fails at once instead of waiting for the deadline. The worker and its VM are discarded when the call settles.

The guest cannot directly read files, access environment credentials, open network connections, or launch processes. Its worker shares Pi's process: a VM trap or an out-of-memory error ends the worker and fails the call, but a defect in Node or V8 still shares the trusted host's crash boundary.

## Global functions and native primitives

Package-owned functions use the `global` resolution layer, independently of their implementation kind. There are 35 native primitives and 28 source-backed command functions. Native functions cross the sandbox/host boundary; source functions execute inside the same sandbox as user-authored functions. There is no separate capability-definition catalog.

### Definition layer

Files such as `src/functions/globals/workspace.ts` and `src/functions/globals/git.ts` define global functions with:

- a public identifier and namespace/method identity;
- the TypeScript method declaration and reflection signature;
- documentation and call summaries;
- minimum and maximum argument counts;
- optional result-renderer keys; and
- global-layer, implementation-kind, and sealing metadata; native functions declare a primitive effect, while source functions expose their implementation and derive effects from dependencies.

`src/functions/globals.ts` assembles those definitions. The layered function registry consumes them directly, and native lookup, namespace groupings, and the public `GLOBAL_METHODS` namespace view derive from the same catalog. `src/functions/global-contract.ts` generates `src/generated/global-contract.d.ts`; `src/functions/global-documentation.ts` derives prompt documentation with optional per-namespace summaries. Add or change a built-in in the definition layer rather than editing generated declarations.

Native host validation uses the fixed native definition being invoked, never an effective source override. A wider compatible override cannot relax the argument limits on a `$next` call into the host. Function resolution and `$next` continue to use `session > project > user > global`.

### Source-backed command globals

`git.*`, `npm.*`, and `gh.*` are read-only source definitions injecting `shell.execFile`. `src/functions/command-source.ts` assembles self-contained TypeScript from package-owned pure argument-preparation modules and shared validators. The host reads these files during package loading but does not execute the command-preparation code. Reflection returns the actual assembled source, not a native placeholder. Public declarations remain unchanged.

Command source enforces public arity and domain input validation before invoking the primitive; `shell.execFile` still owns process execution, option validation, output limits, cancellation, and deadlines. Its dependency resolves virtually: a session/project/user override of `shell.execFile` affects every command global. A command override's `$next` can reach the source global, whose process dependency can itself use `$next` to reach the native primitive. Cycles and invalid overrides retain normal rejection semantics.

Effect grants describe the resolved primitive (normally `shell.execFile`), not a fictitious `git.status` host operation. Traces retain the real primitive call and its global source caller. Global source calls do not create saved-function journal entries or promotion suggestions. Result routing can use the package caller's declared renderer while keeping primitive effects visible; it does not borrow that metadata for same-named non-global overrides. Reachable package sources are type-checked with each program; unrelated immutable package sources need not be rechecked.

### Host layer

`src/host/native-dispatcher.ts` creates a dispatcher for one invocation from a narrow host boundary: `PitHostApi` and `PitHostContext` in `src/host/context.ts` pick the few `ExtensionAPI` and `ExtensionContext` members Pit's shared host functions use, so Pi's objects pass unchanged and another host can supply its own. It validates namespace and method names plus argument counts, then delegates to domain handlers that validate concrete argument shapes. The host's own namespaces (session, commands, models, runtime, and `tools.*`) arrive as handlers: `src/host/dispatcher.ts` builds Pi's from the current `ExtensionContext`, and `src/durable/` builds pi-durable's.

Native host functions fall into three implementation groups:

- **Host effects:** workspace, process, and HTTP operations. Git/npm/GitHub command construction is source composition over process execution.
- **Pi adapters:** UI, session, slash-command, model, runtime, and context operations.
- **Function control:** listing, inspection, promotion, removal, and internal saved-function run attribution.

Typed Git, npm, and GitHub methods construct argument arrays and run without a shell. `shell.execFile` is the general argument-safe escape hatch; `shell.exec` explicitly invokes `/bin/sh -lc` when shell syntax is required. The distinction is behavioral, not cosmetic.

The internal `__pit.savedFunctionRun` method is generated into wrappers but is not part of the model-facing contract. It records activity and drives bounded promotion suggestions after repeated session-function use.

### Generated contract

Run:

```sh
npm run globals:generate
```

This writes `src/generated/global-contract.d.ts`. `npm run globals:check` regenerates in memory and fails when the checked-in artifact is stale. Never edit the generated file manually.

### Naming

Internal names distinguish injected **dependencies**, public **function calls**, and native **host calls**. `src/host/dispatcher.ts` composes native handlers; `HostCallDispatcher` guards the guest protocol. `HostCallTrace` records `namespace` and method identity, and presentation uses `FunctionCall` for both native and source functions.

The earlier `capability` vocabulary has no aliases: no deprecated export, type, npm script, guest-protocol field, or trace spelling is accepted. Replayed tool results whose traces lack a string `namespace` use the lossless diagnostic fallback rather than a guessed call identity.

## Saved-function state and persistence

### Registries and precedence

`FunctionState` holds user source, trusted project candidates, active project source, branch-local session source, and the effective source view. Pit's native and source globals come from `globalFunctionDefinitions()` and are not user-owned storage. Compilation resolves `session > project > user > global`.

Invalid user and project definitions are retained separately by identifier. Preparation checks reachable explicit dependencies against these diagnostics, preventing silent fallback through an invalid persisted override. Unrelated functions remain usable. Source quotas apply to user-authored functions, not package-owned globals.

### Storage and enablement

| Scope   | Source of truth                                           | Enablement      |
| ------- | --------------------------------------------------------- | --------------- |
| Global  | Package-owned definitions                                 | Always          |
| User    | `paths.user`, default `${PI_CODING_AGENT_DIR}/functions/` | Automatic       |
| Project | `paths.project`, default `.pi/functions/`                 | Trusted project |
| Session | Pi `pit-function-definitions` branch entries              | Active branch   |

The default user directory is `~/.pi/agent/functions/`; Pi's `getAgentDir()` determines it. Session start resolves both directories from the trusted project's `.pi/pit.json` and stores them in function state, which loading, persistence, inspection, and confirmation prompts read.

Persistent identifiers come from canonical relative file paths: `company/check.ts` declares `check` and defines `company.check`. Each file contains one documented top-level function declaration. Dotted filenames, case-only collisions, reserved filesystem names, namespace collisions, and declaration mismatches are rejected. Discovery visits at most 2,048 entries and reads at most 100,000 bytes per file, with a 4 MB aggregate source budget. Symlinked directories are not traversed; symlinked definition files are invalid. An absent directory is empty and is not created by loading.

Writes use a per-path mutation queue, a sibling temporary file, and rename. User/project mutation paths reject symlinks. External edits are picked up at session start or reload; there is no watcher. Other Pi processes reload independently—there is no cross-process registry transaction.

### Promotion and removal

New definitions begin in the session layer. Promotion targets only `project` or `user`; `global` is not a writable alias. User promotion requires confirmation and rejects project/session-only dependencies. Dependencies resolve virtually during invocation, including compatible higher-layer replacements of a portable dependency.

Persistence succeeds before session tombstones and live registry changes are committed. Atomic file replacement is not a transaction across filesystem storage and Pi's session journal. Removal is dependency-aware and targets only canonical files. Removing an invalid user definition also clears its unavailable-identifier diagnostic. Project access retains its trust and enablement checks.

The management API names user operations `listUser`, `getUser`, and `removeUser`. `/functions` labels user-owned source as user scope. The `typescript` tool accepts `functionId` for named definitions; the leaf must match the declaration name. Session records, removal tombstones, catalogs, traces, and promotion use that full identifier. Preparation, replay, and commit reject namespace conflicts and overrides of sealed global functions. The type checker retains every concrete layer needed for the selected signatures, checks adjacent overrides after removing the implementation-only dependency parameter, and contextually types `$next` against the next lower definition. It checks argument assignability, required arity, and resolved return compatibility; generic signatures retain their declared type parameters. Named root execution receives the same next binding and attribution context as saved invocations. Promotion validates both the destination stack and the resulting active stack before writing. Removal checks affected definitions against the proposed fallback chain. Invalid persisted overrides stay unavailable, never silently exposing a lower implementation. `FunctionInspector` provides one snapshot for the API and manager: native primitives, source globals, and authored definitions share provenance, signatures, resolved dependencies, override chains, next targets, and effects. Listing is paginated and scope-filterable; invalid persisted entries remain inspectable as diagnostics. Native implementation handles are never exposed, and no source is fabricated for native definitions. Globals are read-only in both API mutation planning and UI actions. All `functions.*` global definitions are sealed; rejected override attempts remain visible without disabling those management functions.

## Workspace consistency model

Workspace effects execute in the trusted host. Paths are resolved against Pi's current working directory; an absolute path remains absolute. The workspace API is therefore not a repository-containment sandbox. Its safety model is the restricted Wasm guest plus the explicit host function surface, optimistic edit checks, bounded output, and the agent's operating policy.

Hashed reads return:

- a whole-file revision derived from the contents; and
- `line:hash` anchors derived from each line's content.

An edit must present the current revision. Anchored changes must also match their target lines. This catches both whole-file races and stale line locations while allowing multiple non-overlapping changes from one snapshot. A successful mutation produces a new revision, invalidating old edit coordinates.

Per-file mutations use Pi's file mutation queue. A multi-file edit batch:

1. rejects duplicate targets and mixed read/edit operations;
2. acquires target queues in sorted order to avoid queue-order deadlocks;
3. snapshots and prepares every edit before writing;
4. commits files sequentially; and
5. attempts rollback of already-written files if a later write fails.

Rollback is best-effort because filesystem failures can also affect recovery. Batch reads run concurrently and may use fail-fast or settled result semantics.

## Process execution

`src/process/runner.ts` normalizes process options, resolves the working directory, applies output bounds, and chooses the host execution path.

- Calls without progress use Pi's `pi.exec`.
- Calls with live progress use Pit's streaming child-process host.
- Typed command functions construct argument arrays and spawn without a shell.
- `shell.exec` is the only general path that intentionally asks a shell to parse a command string.

Process calls default to a 120-second timeout and bounded head or tail output, captured within that window while streaming. `raise: true` converts nonzero exits into bounded exceptions; otherwise exit status is data. On POSIX each command leads its own process group and session, without Pi's controlling terminal, so a program that prompts on `/dev/tty` fails instead of drawing into Pi's screen. Streaming cancellation sends `SIGTERM` to the whole group, so a shell's pipeline and forked workers stop with it, escalates to `SIGKILL` after five seconds for anything left in the group, maps timeout to code 124, and maps abort to code 130. Windows ends the process tree with `taskkill /T /F`. A short post-exit grace handles descendants that inherited output pipes without allowing the tool to hang indefinitely.

## Progress, traces, results, and rendering

Execution observability is structured before it is rendered.

- `HostCallDispatcher` emits start and finish traces with namespace, method, timing, status, argument types and sizes, and optional saved-function context. It does not retain argument values.
- `HostCallTraceCollector` keeps at most 128 traces and marks truncation.
- `ExecutionProgressController` tracks shell output tails and completed status, sanitizes terminal control text, keeps at most 32 completed shell calls, and throttles Pi partial updates to at most one burst update every 200 ms.
- Host-call trace reporting is observational: dispatcher-side listener failures are caught and cannot change host-call execution.
- `details.timings` records `totalMs` and a sparse `phases` record (formatting, preparation, validation, compilation, execution, commit, result) from a monotonic clock. A missing phase did not run; an interrupted phase is included on failure. Host-call durations overlap execution and are not added to the total. Replayed results keep their recorded totals, and results without timings are never given invented durations.
- `ShellProgress.traceSequence` links a process to the host dispatch that started it, not to the guest RPC ID or the process counter. An async-local host scope carries it across concurrent work, so one call can own several processes. Links are never reconstructed from coincidentally equal IDs or source text; unlinked progress stays separately inspectable.

The TypeScript tool returns two views:

1. bounded text content for the model; and
2. structured details for Pit's renderers and Pi's expanded result view.

Text budgets and bounding primitives live in `src/shared/bounds.ts`. Data returned to guest code (process streams, HTTP bodies, and file reads) is a verbatim slice with a `truncated` flag and no in-band marker, because guest code may parse it. Text shown to the model or user (the tool result, failure diagnostics, and raised process errors) carries a counted `… N lines omitted …` or `… N bytes omitted …` marker within the same budget. `src/shared/json-budget.ts` fits the final result structurally: oversized strings, then oversized arrays and objects, keep both ends around markers while small fields survive, and an enclosing `truncated` flag is set when its contents were shortened.

`src/renderers/` turns those details into partial and final TUI components. Renderers do not own execution state or perform effects. Failure enrichment similarly consumes captured execution context after failure rather than changing the underlying error path.

## Source layout

Pit is organized around feature boundaries:

- `src/host/` owns native-function dispatch and Pi control handlers.
- `src/context/` owns active-context inspection, elision, summarization, keyed notes, prompt-cache estimation, and context-pressure notices on Pi.
- `src/functions/` owns the global catalog and contracts, source command composition, and session/project/user functions, including state, persistence, dependency analysis, promotion, removal, and scoped runtime generation.
- `src/sandbox/` owns validation, compilation, wire protocol, process lifecycle, dispatch, and restricted execution.
- `src/tool/` is the application adapter for TypeScript tool orchestration, rendering, source formatting, timing, metadata, and failure context.
- `src/process/` owns host-process execution, bounded process results, and process-runner behavior.
- `src/workspace/` owns workspace paths, hashed reads and edits, search, and regex worker behavior.
- `src/execution/` owns progress snapshots, host-call traces, and dashboard models.
- `src/durable/` adapts the TypeScript tool to pi-durable hosts: the extension, tool registration (`tool.ts`) and execution (`tool-execution.ts`), conversation-entry session functions, durable context editing/collapse (`src/durable/context/`), and prompt sections. It must not value-import Pi's coding agent, Pi's TUI, TypeBox, or anything that does; `test/durable/isolation.test.ts` loads it with those packages blocked.
- `src/renderers/` contains TUI and result presentation. Only renderer modules, the tool adapter, and root composition may depend on them.
- `src/shared/` contains neutral helpers safe for lower-level domains. `host-platform.ts` holds the helpers shared modules take from their host (size formatting, the file mutation queue, the agent and configuration directories): the Pi extension installs Pi's, and other hosts keep Node implementations that follow Pi's defaults.
- `src/generated/` contains generated artifacts and must not be edited manually.

Files directly under `src/` are composition entry points or true cross-domain adapters. Do not add a general-purpose `utils.ts`; place helpers in the domain that owns their semantics or in `src/shared/` when they are intentionally neutral.

## Dependency rules

- Internal modules import concrete leaf modules rather than broad barrel or compatibility-facade files.
- Saved-function primitives may use `src/sandbox/validation.ts`, but must not import sandbox execution or compilation entry points.
- Sandbox validation may parse saved-function source, but must not depend on saved-function state or persistence.
- Only `src/tool/`, root composition, and renderer modules may import TUI renderer modules.
- Global catalog and host modules are expected composition roots with high fan-out.
- Internal source imports must remain acyclic.

`npm run structure:check` enforces an acyclic source graph, limits authored files directly under `src/`, rejects saved-function imports through sandbox execution facades, validates renderer dependency direction, and verifies generated-contract placement. It is part of `npm run check`.

## Where to make a change

| Change                              | Start here                                        | Usually also inspect                                                            |
| ----------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------- |
| Add or change a global function     | `src/functions/globals/<name>.ts`                 | global catalog, source or host implementation, generated contract, renderer     |
| Change TypeScript request semantics | `src/tool/typescript.ts`                          | preparation, sandbox run, result renderers                                      |
| Change validation or compilation    | `src/sandbox/validation.ts` or `program.ts`       | `validation-diagnostics.ts`, generated contract, function graph, scoped runtime |
| Change guest isolation or protocol  | `src/sandbox/codemode-executor.ts`                | guest source, dispatcher, security tests                                        |
| Change saved-function scope         | `src/functions/state.ts` and `unified-runtime.ts` | preparation, reconciliation, graph, removal                                     |
| Change persistent storage           | `src/functions/storage/`                          | lifecycle, service, project integration tests                                   |
| Change workspace edits              | `src/workspace/hashline.ts` and `host-handler.ts` | read/search, concurrency tests                                                  |
| Change process behavior             | `src/process/`                                    | host dispatcher, progress, process renderer                                     |
| Change partial/final presentation   | `src/execution/` and `src/renderers/`             | tool adapter and extension smoke tests                                          |
| Change pi-durable hosting           | `src/durable/`                                    | native dispatcher, host context, durable tests                                  |
| Change context editing or notes     | `src/context/` or `src/durable/context/`          | `session` handlers, context renderers, context tests                            |

## Tests and architecture gates

Tests are grouped by behavior under `test/`, mirroring source domains where useful:

- `test/durable/`
- `test/globals/`
- `test/execution/`
- `test/extension/`
- `test/functions/`
- `test/process/`
- `test/renderers/`
- `test/sandbox/`
- `test/shared/`
- `test/tool/`
- `test/workspace/`

Shared harnesses live in `test/support/` and `test/helpers/`. Split suites by behavior rather than requiring one test file per source file.

The standard static gate runs generated-contract drift detection, architecture checks, TypeScript, Oxlint, and Oxfmt. The test and coverage gates exercise host-guest boundaries and the package verification gate checks the files distributed by the GitHub tag. Changes to TUI, extension lifecycle, saved-function loading, sandbox behavior, partial updates, or renderers also require a `/reload` smoke test because those boundaries depend on live Pi integration.
