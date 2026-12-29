import type { SourceFile } from "typescript/ast";
import type { Diagnostic } from "typescript/proto";
import { type API, flattenDiagnosticMessage, type Program } from "typescript/sync";

import { injectionHint, MAX_INJECTION_HINTS, unresolvedInjections } from "./injection-hints.js";

export const PROGRAM_FILE = "/pit/program.ts";
export const SIGNATURES_FILE = "/pit/saved-signatures.ts";

const IGNORED_DIAGNOSTIC_CODES = new Set([7005, 7006, 7019, 7022, 7023, 7031, 7034, 7044]);
const MAX_DIAGNOSTICS = 8;
const SAVED_FUNCTION_HINT =
  'There is no "saved" namespace. Use async ({ functions: { listAll } }) => listAll() to inspect functions; inject a callable by name in the first parameter.';
// A non-JSON result fails as a long PitResult or PitProgram assignability chain that never says
// how to fix it.
const JSON_RESULT_HINT =
  "A program's result must be JSON: give the returned value concrete types instead of `unknown` or `Record<string, unknown>`, or assert a value you know is JSON with `as PitJsonValue`.";
const SETTLED_RESULT_HINT =
  "Promise.allSettled() results are not JSON; map each item to { ok: true, value: item.value } or { ok: false, error: String(item.reason) } before returning.";
const GH_FIELDS_HINT =
  'GitHub JSON field selection uses "json", not "fields" (for example, { json: ["number", "title"] }).';
const LIST_ENTRIES_HINT =
  "workspace.list() returns PitWorkspaceEntry[] directly (not { entries }).";
// A program that takes no input fails the params check with an arity error on a call the
// submission never wrote, which does not say that params is the cause.
const PARAMS_WITHOUT_INPUT =
  "params was provided, but the program declares no input parameter. Declare one after the dependencies, as in async ({ shell: { exec } }, input: { path: string }) => …, or omit params.";

export function formatDiagnostic(
  diagnostic: Diagnostic,
  sources: ReadonlyMap<string, string> = new Map(),
): string {
  const message = flattenDiagnosticMessage(diagnostic, "\n");
  if (!(diagnostic.fileName && diagnostic.startPosition)) {
    return message;
  }
  const sourceText = sources.get(diagnostic.fileName);
  const position = diagnostic.startPosition;
  const location =
    diagnostic.fileName === PROGRAM_FILE
      ? `${Math.max(1, position.line)}:${position.character + 1}`
      : // Submitted source starts on line two of the wrapper, so its one-based
        // line number is equal to the wrapper's zero-based line number.
        `${diagnostic.fileName}:${position.line + 1}:${position.character + 1}`;
  const sourceLine = sourceText?.split("\n")[position.line];
  if (sourceLine === undefined) {
    return `${location} ${message}`;
  }
  const caret = `${" ".repeat(position.character)}^`;
  return `${location} ${message}\n  ${sourceLine}\n  ${caret}`;
}

/** Fetches syntactic, program, global, and semantic diagnostics in a single batched IPC round trip. */
export function programDiagnostics(api: API, program: Program): readonly Diagnostic[] {
  const [syntactic, programDiags, globalDiags, semantic] = api.batch(
    program.getSyntacticDiagnostics.gen(),
    program.getProgramDiagnostics.gen(),
    program.getGlobalDiagnostics.gen(),
    program.getSemanticDiagnostics.gen(),
  );
  const diagnostics =
    syntactic.length > 0 ? syntactic : [...programDiags, ...globalDiags, ...semantic];
  return diagnostics.filter((diagnostic) => !IGNORED_DIAGNOSTIC_CODES.has(diagnostic.code));
}

/**
 * Identifies one error in a saved definition's source, which is checked both as the program and
 * as its signature copy: the code, message, and source text from the error to the end of its line.
 * The copy's first line carries a prefix, so columns differ; the remaining text does not.
 */
function sourceErrorKey(diagnostic: Diagnostic, sourceText: string): string {
  // TypeScript 7 supplies startPosition on every file diagnostic.
  const position = diagnostic.startPosition as { line: number; character: number };
  const rest = (sourceText.split("\n")[position.line] as string).slice(position.character);
  return `${diagnostic.code}\0${flattenDiagnosticMessage(diagnostic, "\n")}\0${rest.trimEnd()}`;
}

/** Signature diagnostics that repeat a program diagnostic add nothing and name an internal file. */
function withoutSignatureRepeats(
  diagnostics: readonly Diagnostic[],
  sources: ReadonlyMap<string, string>,
): Diagnostic[] {
  const programText = sources.get(PROGRAM_FILE) as string;
  const signaturesText = sources.get(SIGNATURES_FILE) as string;
  const programErrors = new Set(
    diagnostics.flatMap((diagnostic) =>
      diagnostic.fileName === PROGRAM_FILE ? [sourceErrorKey(diagnostic, programText)] : [],
    ),
  );
  return diagnostics.filter(
    (diagnostic) =>
      diagnostic.fileName !== SIGNATURES_FILE ||
      !programErrors.has(sourceErrorKey(diagnostic, signaturesText)),
  );
}

/** The params check's arity error for a program that declares no input parameter. */
export function isMissingInput(diagnostic: Diagnostic): boolean {
  return (
    diagnostic.code === 2554 &&
    /^Expected [01] arguments?, but got 2\.$/.test(flattenDiagnosticMessage(diagnostic, "\n"))
  );
}

/**
 * Describes an error on the generated `program(dependencies, params)` call in terms of params:
 * its source line is the wrapper's, not the submission's, so it gets no location or excerpt.
 */
function paramsDiagnostic(diagnostic: Diagnostic): string {
  if (isMissingInput(diagnostic)) return PARAMS_WITHOUT_INPUT;
  const message = flattenDiagnosticMessage(diagnostic, "\n");
  return `params could not be passed as the program's input, its second parameter:\n  ${message.replaceAll("\n", "\n  ")}`;
}

export function validationError(
  diagnostics: readonly Diagnostic[],
  names: readonly string[],
  context: {
    sources: ReadonlyMap<string, string>;
    programSourceFile?: SourceFile | undefined;
    onParams: (diagnostic: Diagnostic) => boolean;
  },
): string {
  const { sources, programSourceFile, onParams } = context;
  const unique = [
    ...new Map(
      withoutSignatureRepeats(diagnostics, sources).map((diagnostic) => [
        `${diagnostic.code}:${diagnostic.fileName}:${diagnostic.pos}:${flattenDiagnosticMessage(diagnostic, "\n")}`,
        diagnostic,
      ]),
    ).values(),
  ];
  const displayed = unique.slice(0, MAX_DIAGNOSTICS);
  const messages = displayed.map((diagnostic) =>
    onParams(diagnostic) ? paramsDiagnostic(diagnostic) : formatDiagnostic(diagnostic, sources),
  );
  const omitted = unique.length - displayed.length;
  const flattened = diagnostics.map((diagnostic) => ({
    diagnostic,
    message: flattenDiagnosticMessage(diagnostic, "\n"),
  }));
  const savedFunctionHint = flattened.some(
    ({ diagnostic, message }) =>
      (diagnostic.code === 2304 && message === "Cannot find name 'saved'.") ||
      (diagnostic.code === 2339 && message.startsWith("Property 'saved' does not exist on type ")),
  )
    ? `\n${SAVED_FUNCTION_HINT}`
    : "";
  const hasJsonResultError = flattened.some(
    ({ message }) =>
      /\bPit(?:Result|Program|SourceProgram)\b/.test(message) &&
      (message.includes("PitJsonValue") ||
        /is not assignable to type '(?:void \| )?PitResult'/.test(message)),
  );
  const hasSettledResultError =
    hasJsonResultError &&
    flattened.some(({ message }) =>
      /\bPromise(?:Settled|Fulfilled|Rejected)Result\b/.test(message),
    );
  const jsonResultHint = hasJsonResultError
    ? `\n${hasSettledResultError ? SETTLED_RESULT_HINT : JSON_RESULT_HINT}`
    : "";
  const ghFieldsHint = flattened.some(({ message }) =>
    /'fields' does not exist in type 'PitGh/.test(message),
  )
    ? `\n${GH_FIELDS_HINT}`
    : "";
  const listEntriesHint = flattened.some(
    ({ message }) => message.includes("ArrayIterator") && message.includes("PitWorkspaceEntry"),
  )
    ? `\n${LIST_ENTRIES_HINT}`
    : "";
  const injectionHints = [
    ...new Set(
      diagnostics.flatMap((diagnostic) =>
        unresolvedInjections(diagnostic, names, PROGRAM_FILE, programSourceFile),
      ),
    ),
  ]
    .slice(0, MAX_INJECTION_HINTS)
    .map((name) => `\n${injectionHint(name, names)}`)
    .join("");
  return (
    `TypeScript validation failed:\n- ${messages.join("\n- ")}` +
    (omitted > 0 ? `\n… ${omitted} more diagnostic${omitted === 1 ? "" : "s"} omitted` : "") +
    savedFunctionHint +
    jsonResultHint +
    ghFieldsHint +
    listEntriesHint +
    injectionHints
  );
}
