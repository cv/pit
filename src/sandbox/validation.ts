import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import * as ts from "typescript";

import {
  functionRegistry,
  resolveToolCatalog,
  type FunctionDefinitionReference,
  type FunctionEnvironment,
} from "../functions/environment.js";
import {
  assertGraphAvailable,
  resolveFunctionGraph,
  type ResolvedFunctionGraph,
} from "../functions/resolved-graph.js";
import { isProgramExpression } from "../functions/source.js";
import { SANDBOX_GLOBALS } from "./contract.js";
import { functionTypeModel } from "./function-types.js";
import {
  formatDiagnostic,
  isMissingInput,
  PROGRAM_FILE,
  programDiagnostics,
  SIGNATURES_FILE,
  validationError,
} from "./validation-diagnostics.js";

export { formatDiagnostic };

const GLOBAL_CONTRACT = readFileSync(
  fileURLToPath(new URL("../generated/global-contract.d.ts", import.meta.url)),
  "utf8",
);
const CONTRACT_FILE = "/pit/global-contract.d.ts";
const DECLARATIONS_FILE = "/pit/declarations.d.ts";
const EXPRESSION_PREFIX = "const program: PitProgram = async (__pit_hostCalls) => await (\n";
const MAX_CACHE_ENTRIES = 128;
// Empty params carry nothing that a program without an input parameter would lose, and some
// models send them on every call.
const EMPTY_INPUTS = new Set(["{}", "[]"]);

interface ValidatedSource {
  error?: string;
  graph?: ResolvedFunctionGraph;
}

const validationCache = new Map<string, ValidatedSource>();
let validationCacheHits = 0;

// TypeScript's library declarations don't change while Pit runs. Parsing them is most of a
// validation's cost, so each one is parsed once and shared by every program. Every program
// uses the same compiler options, so the file name alone identifies a parse.
const libraryFiles = new Map<string, ts.SourceFile | undefined>();

function librarySourceFile(
  host: ts.CompilerHost,
  fileName: string,
  languageVersion: ts.ScriptTarget | ts.CreateSourceFileOptions,
  onError: ((message: string) => void) | undefined,
): ts.SourceFile | undefined {
  if (!libraryFiles.has(fileName)) {
    libraryFiles.set(fileName, host.getSourceFile(fileName, languageVersion, onError));
  }
  return libraryFiles.get(fileName);
}

// The global contract and sandbox globals are fixed too, so they get one cached file; each
// program's model and tool declarations go in a second file that merges with it.
const CONTRACT_SOURCE =
  GLOBAL_CONTRACT.replace("interface PitDependencies {", "interface PitGlobalFunctions {") +
  SANDBOX_GLOBALS;
let contractFile: ts.SourceFile | undefined;

function contractSourceFile(): ts.SourceFile {
  contractFile ??= ts.createSourceFile(
    CONTRACT_FILE,
    CONTRACT_SOURCE,
    ts.ScriptTarget.ES2022,
    true,
  );
  return contractFile;
}

function cacheSet(key: string, value: ValidatedSource): void {
  validationCache.delete(key);
  validationCache.set(key, value);
  if (validationCache.size > MAX_CACHE_ENTRIES) {
    // oxlint-disable-next-line typescript/no-non-null-assertion
    validationCache.delete(validationCache.keys().next().value!);
  }
}

export function clearValidationCache(): void {
  validationCache.clear();
  validationCacheHits = 0;
}

export function getValidationCacheStats() {
  return {
    validationEntries: validationCache.size,
    validationHits: validationCacheHits,
  };
}

interface TypeScriptValidationOptions {
  environment?: FunctionEnvironment;
  definition?: FunctionDefinitionReference;
  checkAll?: boolean;
  availableNames?: Iterable<string>;
}

/** Semantically validate a submission and its concrete layered source definitions. */
export function validateTypeScript(
  source: string,
  savedFunctions: ReadonlyMap<string, string> = new Map(),
  input?: unknown,
  validation: TypeScriptValidationOptions = {},
): void {
  validateSource(source, savedFunctions, input, validation);
}

/** Execution consumes the exact graph whose layered dependencies passed validation. */
export function validateSandboxTypeScript(
  source: string,
  input: unknown,
  validation: TypeScriptValidationOptions & { environment: FunctionEnvironment },
): ResolvedFunctionGraph {
  // A supplied environment always produces a graph; callers never receive the cached graph.
  const graph = structuredClone(
    validateSource(source, new Map(), input, { ...validation, requireExpression: true })
      .graph as ResolvedFunctionGraph,
  );
  // Saved functions that inject a tool Pi does not offer now are kept, but cannot run.
  assertGraphAvailable(graph);
  return graph;
}

const COMPILER_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  lib: ["lib.es2022.d.ts"],
  types: [],
  strict: true,
  noImplicitAny: true,
  useUnknownInCatchVariables: false,
  noEmit: true,
  skipLibCheck: true,
};

/** Wraps a submission so the checker sees its value checked against the program contract. */
function wrapProgram(
  source: string,
  options: { expression: boolean; definition: boolean; rootDependencies: string; input?: string },
): string {
  if (!options.expression) return `${EXPRESSION_PREFIX}${source}\n);\nvoid program;\n`;
  const rootType = options.definition
    ? `PitSourceProgram<${options.rootDependencies}>`
    : "PitProgram";
  const invocation =
    options.input === undefined
      ? ""
      : `program({} as ${options.rootDependencies}, ${options.input});\n`;
  return `const program = (\n${source}\n ) satisfies ${rootType};\nvoid program;\n${invocation}`;
}

/** Creates a program over the in-memory contract, declarations, signatures, and submission. */
function compileProgram(files: {
  declarations: string;
  program: string;
  signatures: string;
}): ts.Program {
  const baseHost = ts.createCompilerHost(COMPILER_OPTIONS, true);
  const sources = new Map([
    [CONTRACT_FILE, CONTRACT_SOURCE],
    [DECLARATIONS_FILE, files.declarations],
    [PROGRAM_FILE, files.program],
    [SIGNATURES_FILE, files.signatures],
  ]);
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists: (fileName) => sources.has(fileName) || baseHost.fileExists(fileName),
    readFile: (fileName) => sources.get(fileName) ?? baseHost.readFile(fileName),
    getSourceFile: (fileName, languageVersion, onError) => {
      if (fileName === CONTRACT_FILE) return contractSourceFile();
      const contents = sources.get(fileName);
      return contents === undefined
        ? librarySourceFile(baseHost, fileName, languageVersion, onError)
        : ts.createSourceFile(fileName, contents, languageVersion, true);
    },
  };
  return ts.createProgram(
    [CONTRACT_FILE, DECLARATIONS_FILE, SIGNATURES_FILE, PROGRAM_FILE],
    COMPILER_OPTIONS,
    host,
  );
}

function validationCacheKey(parts: {
  source: string;
  expression: boolean;
  definitions: unknown;
  names: readonly string[];
  input: string | undefined;
  validation: TypeScriptValidationOptions;
}): string {
  const { validation } = parts;
  return JSON.stringify([
    parts.expression,
    JSON.stringify(parts.definitions),
    parts.names.join("\0"),
    parts.input ?? "",
    parts.source,
    validation.definition,
    validation.checkAll,
    Boolean(validation.environment),
    [...(validation.environment?.invalidDefinitions ?? [])],
  ]);
}

function checkCompiledProgram(input: {
  declarations: string;
  programText: string;
  signatures: string;
  names: readonly string[];
  inputSource: string | undefined;
}): string | undefined {
  const { declarations, programText, signatures, names, inputSource } = input;
  // The params check is the wrapper's last line, after the submitted source.
  const paramsStart = programText.lastIndexOf("\nprogram({} as ") + 1;
  const onParams = (diagnostic: ts.Diagnostic) =>
    inputSource !== undefined &&
    diagnostic.file?.fileName === PROGRAM_FILE &&
    (diagnostic.start ?? -1) >= paramsStart;
  const program = compileProgram({ declarations, program: programText, signatures });
  const diagnostics = programDiagnostics(program).filter(
    (diagnostic) =>
      !(EMPTY_INPUTS.has(inputSource ?? "") && onParams(diagnostic) && isMissingInput(diagnostic)),
  );
  return diagnostics.length > 0 ? validationError(diagnostics, names, onParams) : undefined;
}

function validateSource(
  source: string,
  savedFunctions: ReadonlyMap<string, string>,
  input: unknown,
  validation: TypeScriptValidationOptions & { requireExpression?: boolean },
): ValidatedSource {
  const expression = isProgramExpression(source);
  if (validation.requireExpression && !expression) {
    throw new Error("TypeScript programs must be function expressions");
  }
  if (input !== undefined && !expression) {
    throw new Error("Top-level params can only be passed to a function expression");
  }
  const environment = validation.environment ?? { sessionFunctions: savedFunctions };
  // Includes placeholders for tools saved functions inject that Pi does not offer now.
  const tools = resolveToolCatalog(environment);
  const registry = functionRegistry(environment, tools);
  const names = [
    ...(validation.availableNames ??
      (validation.environment ? registry.identifiers() : savedFunctions.keys())),
  ].sort();
  const inputSource = input === undefined ? undefined : JSON.stringify(input);
  const cacheKey = validationCacheKey({
    source,
    expression,
    definitions: registry.definitions(),
    names,
    input: inputSource,
    validation,
  });
  const cached = validationCache.get(cacheKey);
  if (cached) {
    validationCacheHits++;
    if (cached.error) throw new Error(cached.error);
    return cached;
  }

  const model = functionTypeModel(source, registry, {
    ...validation,
    checkAll: validation.checkAll ?? true,
    checkCompatibility: Boolean(validation.environment),
  });
  const programText = wrapProgram(source, {
    expression,
    definition: Boolean(validation.definition),
    rootDependencies: model.rootDependencies,
    ...(inputSource === undefined ? {} : { input: inputSource }),
  });
  const error = checkCompiledProgram({
    declarations: `${model.declarations}${tools?.declarations ?? ""}`,
    programText,
    signatures: model.signatures,
    names,
    inputSource,
  });
  if (error !== undefined) {
    cacheSet(cacheKey, { error });
    throw new Error(error);
  }
  const result: ValidatedSource = validation.environment
    ? {
        graph: resolveFunctionGraph(source, registry, { ...validation, ...validation.environment }),
      }
    : {};
  cacheSet(cacheKey, result);
  return result;
}
