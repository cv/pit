import { ScriptTarget } from "typescript/ast";
import { createFileSystemWithLib } from "typescript/fs";
import {
  type CompilerOptions,
  flattenDiagnosticMessage,
  ModuleKind,
  ModuleResolutionKind,
} from "typescript/sync";

import { getTypeScriptApi } from "../../src/shared/typescript-compiler.js";

const COMPILER_OPTIONS: CompilerOptions = {
  target: ScriptTarget.ES2022,
  module: ModuleKind.ESNext,
  moduleResolution: ModuleResolutionKind.Bundler,
  lib: ["lib.es2022.d.ts"],
  types: [],
  strict: true,
  noEmit: true,
  skipLibCheck: true,
};

/** Type-check a consumer of generated declarations, without comparing their spelling. */
export function typeDiagnostics(source: string): string[] {
  const file = "/pit-type-contract-test.ts";
  const api = getTypeScriptApi();
  const snapshot = api.createSnapshot({
    fileSystem: createFileSystemWithLib([[file, source]]),
    createPrograms: [{ rootFiles: [file], compilerOptions: COMPILER_OPTIONS }],
  });
  try {
    const program = snapshot.getProjects()[0]?.program;
    if (!program) return ["TypeScript 7 failed to create type-contract program"];
    const [syntactic, programDiags, globalDiags, semantic] = api.batch(
      program.getSyntacticDiagnostics.gen(),
      program.getProgramDiagnostics.gen(),
      program.getGlobalDiagnostics.gen(),
      program.getSemanticDiagnostics.gen(),
    );
    return [...syntactic, ...programDiags, ...globalDiags, ...semantic].map((diagnostic) =>
      flattenDiagnosticMessage(diagnostic, "\n"),
    );
  } finally {
    snapshot.dispose();
  }
}
