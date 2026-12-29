import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { ScriptTarget } from "typescript/ast";
import { createFileSystemLayer, createFileSystemWithLib } from "typescript/fs";
import type { Diagnostic, ProjectId } from "typescript/proto";
import {
  type CompilerOptions,
  ModuleKind,
  ModuleResolutionKind,
  type Snapshot,
} from "typescript/sync";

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
import { getTypeScriptApi, onTypeScriptApiClose } from "../shared/typescript-compiler.js";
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

// The global contract and sandbox globals are fixed, so one TypeScript 7 base Snapshot holds
// lib.es2022.d.ts and CONTRACT_SOURCE once. Each uncached validation applies a thin filesystem
// layer over that snapshot (`ensurePrograms: true`) so lib + global-contract are never reparsed.
const CONTRACT_SOURCE =
  GLOBAL_CONTRACT.replace("interface PitDependencies {", "interface PitGlobalFunctions {") +
  SANDBOX_GLOBALS;

interface BaseValidationSnapshot {
  snapshot: Snapshot;
  projectId: ProjectId;
}

let baseValidationSnapshot: BaseValidationSnapshot | undefined;

onTypeScriptApiClose(() => {
  const current = baseValidationSnapshot;
  baseValidationSnapshot = undefined;
  if (current && !current.snapshot.isDisposed()) {
    current.snapshot.dispose();
  }
});

const COMPILER_OPTIONS: CompilerOptions = {
  target: ScriptTarget.ES2022,
  module: ModuleKind.ESNext,
  moduleResolution: ModuleResolutionKind.Bundler,
  lib: ["lib.es2022.d.ts"],
  types: [],
  strict: true,
  noImplicitAny: true,
  useUnknownInCatchVariables: false,
  noEmit: true,
  skipLibCheck: true,
};

function getBaseSnapshot(): BaseValidationSnapshot {
  if (baseValidationSnapshot && !baseValidationSnapshot.snapshot.isDisposed()) {
    return baseValidationSnapshot;
  }
  const api = getTypeScriptApi();
  const snapshot = api.createSnapshot({
    fileSystem: createFileSystemWithLib([
      [CONTRACT_FILE, CONTRACT_SOURCE],
      [DECLARATIONS_FILE, ""],
      [SIGNATURES_FILE, ""],
      [PROGRAM_FILE, ""],
    ]),
    createPrograms: [
      {
        rootFiles: [CONTRACT_FILE, DECLARATIONS_FILE, SIGNATURES_FILE, PROGRAM_FILE],
        compilerOptions: COMPILER_OPTIONS,
      },
    ],
  });
  const project = snapshot.getProjects()[0];
  /* v8 ignore next -- createPrograms always initializes the synthetic project. */
  if (!project) {
    snapshot.dispose();
    throw new Error("TypeScript 7 failed to initialize validation snapshot");
  }
  baseValidationSnapshot = { snapshot, projectId: project.id };
  return baseValidationSnapshot;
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
  const onParams = (diagnostic: Diagnostic) =>
    inputSource !== undefined &&
    diagnostic.fileName === PROGRAM_FILE &&
    diagnostic.pos >= paramsStart;
  const api = getTypeScriptApi();
  const base = getBaseSnapshot();
  const snapshot = base.snapshot.update({
    fileSystem: createFileSystemLayer([
      [DECLARATIONS_FILE, declarations],
      [SIGNATURES_FILE, signatures],
      [PROGRAM_FILE, programText],
    ]),
    ensurePrograms: true,
  });
  try {
    const program = snapshot.getProgram(base.projectId);
    /* v8 ignore next -- update with ensurePrograms preserves the base synthetic project. */
    if (!program) {
      throw new Error("TypeScript 7 validation snapshot lost its synthetic project");
    }
    const diagnostics = programDiagnostics(api, program).filter(
      (diagnostic) =>
        !(
          EMPTY_INPUTS.has(inputSource ?? "") &&
          onParams(diagnostic) &&
          isMissingInput(diagnostic)
        ),
    );
    if (diagnostics.length === 0) return undefined;
    const sources = new Map([
      [CONTRACT_FILE, CONTRACT_SOURCE],
      [DECLARATIONS_FILE, declarations],
      [SIGNATURES_FILE, signatures],
      [PROGRAM_FILE, programText],
    ]);
    const needsProgramAst = diagnostics.some(
      (diagnostic) =>
        diagnostic.fileName === PROGRAM_FILE &&
        (diagnostic.code === 2339 || diagnostic.code === 2551),
    );
    const programSourceFile = needsProgramAst ? program.getSourceFile(PROGRAM_FILE) : undefined;
    return validationError(diagnostics, names, { sources, programSourceFile, onParams });
  } finally {
    snapshot.dispose();
  }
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
