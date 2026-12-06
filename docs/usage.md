# Using Pit

[Documentation index](README.md) · [Global function reference](reference.md)

Talk to the agent normally; it writes the TypeScript. This guide explains that call-authoring model and how to inspect what happened.

## Build a call

Submitted code must be a TypeScript expression. It cannot contain imports.

Use an anonymous function for one-time work:

```ts
async ({ context: { get } }) => {
  return { cwd: (await get()).cwd };
}
```

Pit contextually types destructured dependencies. Dependency annotations are not necessary. Validation detects unknown functions, unknown methods, invalid arguments, missing awaits, and incompatible result values. Diagnostics include source locations.

Destructure every function the code uses in the first parameter. A function that uses none can omit its parameters, as in `async () => 42`, or write `({})` when it also takes `params` input.

### Pass large data in `params`

Use top-level `params` for large patches, generated file contents, commit messages, and other quote-heavy data. The second function parameter must have a type annotation:

```json
{
  "code": "async ({ workspace: { edit } }, input: { file: string; contents: string }) => edit(input.file, { revision: null, changes: [{ kind: 'replaceFile', content: input.contents }] })",
  "params": {
    "file": "src/generated.ts",
    "contents": "export const generated = true;\n"
  }
}
```

Top-level `params` work with a one-time function and with the first execution of a named function.

See [tool parameters](reference.md#tool-parameters) for JSON input normalization and optional-argument behavior.

### Control concurrency

Host calls are asynchronous. A host call starts when the program invokes the injected function. Pit waits for outstanding calls before it accepts a successful result.

Use `Promise.all` when all independent operations must succeed. Use `Promise.allSettled` or a local `catch` when an operation is optional. Sequence dependent operations. Do not run conflicting mutations in parallel.

This call preserves the successful Git result when an optional file does not exist:

```ts
async ({ workspace: { read }, git: { status: gitStatus } }) => {
  const results = await Promise.allSettled([
    read("optional.config.json", { format: "raw" }),
    gitStatus(["--short"]),
  ]);
  return results.map(result => result.status === "fulfilled"
    ? { ok: true, value: result.value }
    : { ok: false, error: String(result.reason) });
}
```

Unknown functions and methods fail closed at run time.

## Call other Pi tools

Tools that other extensions and Pi's MCP support provide stay callable as typed functions under `tools`, even though Pit hides their declarations from the model. While any are callable, `typescript`'s description lists their identifiers, up to a length budget; it counts the rest and names any tools whose identifiers collide. Identifiers follow Pi's codemode conversion: an MCP tool reads like `mcp__github__list_issues`.

Find a tool and read its declaration with `toolIndex`:

```ts
async ({ toolIndex: { search, describe } }) => {
  const [match] = await search("list repository issues", 3);
  return match ? describe(match.name) : null;
}
```

`search(query, limit?)` ranks tools by name and description and returns `{ name, summary }` entries: 8 by default, at most 20. `describe(name)` returns the tool's description, its prompt guidelines if it has any, and its TypeScript declaration, or `null` for an unknown name. Pi leaves the guidelines of tools Pit hides out of the system prompt, so `describe` is where the model sees them.

Then inject the tool like any other function:

```ts
async ({ tools: { mcp__github__list_issues } }) => {
  const issues: Array<{ number: number; title: string }> = JSON.parse(
    await mcp__github__list_issues({ owner: "acme", repo: "widgets" }),
  );
  return issues.map((issue) => `#${issue.number} ${issue.title}`);
}
```

Calls run through Pi like the model's own tool calls: argument preparation, validation, extension hooks, and permission checks all apply. Cancelling the `typescript` call, or reaching its timeout, aborts every tool call it is running.

### Results

- **Text:** a tool without an output schema returns its text. MCP servers often send JSON as text; parse it with `JSON.parse`. For MCP tools, Pit returns the server's untruncated result, not the preview Pi shows the model.
- **Structured values:** a tool with an output schema returns its structured value, typed by that schema. Pit removes properties the schema doesn't declare, then validates the rest; a missing or mismatched value throws.
- **Failures:** a failed call throws an error that starts with the tool's name and includes its text.
- **Images:** images a tool returns attach to the `typescript` result, within the [image limits](#image-limits) shared with `workspace.viewImage`.
- **Ending the turn:** a tool that ends the agent's turn, such as a goal tool marking a goal complete, ends it when the program succeeds.

What you don't get back:

- A non-MCP tool's `details`, which Pi keeps for its own renderers.
- MCP content other than text and images, such as audio and resource blocks.
- Calls to `typescript`, `codemode`, `tool_search`, and Pi's file and shell built-ins (`read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, and `ls`). `workspace` and `shell` replace the built-ins.

When one of these tools covers a service, use it instead of Pit's `workspace`, `gh`, `http`, or `shell` functions. Those act on this machine and your own accounts, not on the servers a tool is configured for.

See [`tools` and `toolIndex`](reference.md#tools-and-toolindex) in the reference, and [functions that inject tools](saved-functions.md#functions-that-inject-tools) to keep a workflow that uses them.

## Edit files safely

Hashed reads are the default. Each selected line contains a line number, a short hash, and its content. The result also contains a revision for the complete UTF-8 file:

```text
41:k3F9q|function example() {
42:7Qa2m|  return true;
43:p91Xs|}
```

To read only the parts of a file an edit needs, pass `ranges: [[start, end], ...]` to `workspace.read`: one call returns each range hashed, with one revision.

An edit must use the current revision and current line anchors from `workspace.read` or `workspace.search`:

```ts
async ({ workspace: { edit } }) => edit("src/example.ts", {
  revision: "J8xM2pQa7vL4",
  changes: [
    { kind: "replace", start: "42:7Qa2m", content: "  return false;" },
    { kind: "insertAfter", anchor: "43:p91Xs", content: "export { example };" },
  ],
});
```

`replace` and `delete` apply to anchored line ranges. If the end anchor is absent, the change selects one line. `insertBefore` and `insertAfter` add content at an anchor. `replaceFile` rewrites a file. `deleteFile` deletes a file.

File creation requires `revision: null` and one `replaceFile` change. A rewrite or deletion of an existing file requires its current revision.

Pit validates all anchors against the supplied revision. It rejects overlapping changes. It applies compatible changes from the bottom of the file to the top. It converts inserted `\n` characters to the dominant line ending and preserves untouched bytes.

A successful edit invalidates all earlier revisions and anchors for that file. Read or search the file again before the next edit, or ask the edit for fresh anchors: with `context: n` (0–20), its result carries `ranges`, the hashed lines around each change with `n` lines either side, merged where they meet. They match what a read of those lines returns, so a follow-up edit there can use them with the result's `revision`. Edit elsewhere only after a new read. Ranges are capped at 200 lines per edit and 400 per batch; `rangesTruncated: true` marks a cut.

A read batch supports `fail-fast` and `settled` failure handling. An edit batch must target unique files. Pit validates every edit before the first write. If a later write fails, Pit makes a best-effort attempt to restore files that it already changed. A multi-file edit batch is not an atomic filesystem transaction.

## View workspace images

Use `workspace.viewImage(file)` to let the agent inspect local screenshots, charts, or other image files alongside its code and command results. Relative paths resolve from Pi's working directory; absolute paths are supported, but URLs are not.

```ts
async ({ workspace: { viewImage } }) => {
  const [before, after] = await Promise.all([
    viewImage("artifacts/before.png"),
    viewImage("artifacts/after.png"),
  ]);
  return { before: before.file, after: after.file };
}
```

Images attach separately to the final TypeScript result only after execution and function-state commit succeed. Discarding the returned metadata does not discard the images. Attachments preserve call order, including concurrent calls.

### Image limits

- Each local source file is limited to 10 MiB, and its path label to 1,024 UTF-8 bytes.
- After Pi's model-aware processing, each encoded image is limited to 5 MiB.
- One invocation can attach up to 8 images and 16 MiB of encoded image data, shared with images returned by other Pi tools.
- Failed calls do not count toward either per-invocation limit.

## Manage long-session context

Long tasks accumulate old file reads, build output, and applied edits. The `session.*` globals let the agent inspect active context (`session.outline`), drop or summarize finished turns (`session.elide`, `session.summarize`), and keep keyed working notes (`session.setNote`) that survive compaction:

```ts
async ({ session: { setNote, elide } }) => {
  await setNote("plan", "Keep API changes in src/http/; tests run via npm.test().");
  return elide(["entry-id-1", "entry-id-2"], { reason: "absorbed read output" });
}
```

By default, `elide` and `summarize` defer until the run finishes so they do not bust a warm prompt cache mid-run. See [Context management](context-management.md) for timing, prompt-cache modes, budgets, and pressure notices.

## Read results in the TUI

The Pi TUI shows a compact call description during generation and execution. A spinner identifies active work, and the row shows live durations.

Press `Ctrl+O` to expand a tool row. The expanded row shows submitted source and the retained result. Pit does not show injected saved-function source in tool output.

Pit uses compact structured renderers for common function results. Compound objects can show recognized values as named sections. Unknown values use syntax-highlighted JSON. Git results use Git-aware summaries and styling while they preserve the serialized result.

Expanded running rows show a live host-call dashboard in source order. Each entry shows the namespace, method, state, and duration. Saved functions include their scope. While running, the dashboard keeps running, failed, and rejected calls plus the 12 most recent call groups, and a counted notice replaces older completed calls; the finished expanded view lists every retained call. Long-running shell calls show a sanitized, bounded tail of standard output and standard error. Partial updates do not enter the final model context.

Each invocation retains at most 128 runtime host-call traces for TUI attribution. A trace records names, source order, timing, duration, and outcome. Argument metadata contains bounded type-and-size summaries, not argument values. Additional calls set a truncation flag. Traces let saved-function results use the same renderers as direct calls. Ambiguous multi-call results use generic rendering.

Display formatting changes only the TUI. It does not change the serialized tool result.

## Execution and failures

Pit type-checks and compiles each call, resolves its injected dependencies, and runs it in a fresh QuickJS sandbox. Return a JSON-compatible value to send a result back to the model. Intermediate values stay inside the call. See the [security model](security.md) for the host authority those dependencies expose.

Process methods return nonzero exit status as data by default; use `raise: true` when it should stop the workflow. Use a local `catch` or `Promise.allSettled` for failures the workflow can handle. See [common process options](reference.md#shell).

Failed TypeScript calls remain errors to Pi. The final result includes a bounded root error, saved-function path, function activity, and redacted host-call traces where available. Expanded failures show the function path and execution dashboard. Non-function failures keep an empty path and concise error text.

For recovery steps, see [troubleshooting](troubleshooting.md). To retain a useful call, continue to [saved functions](saved-functions.md).
