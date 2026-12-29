import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";

import { SyntaxKind } from "typescript/ast";
import {
  isCallExpression,
  isExportDeclaration,
  isImportDeclaration,
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
} from "typescript/ast/is";
import { API } from "typescript/sync";

const ROOT = resolve("src");
const MAX_ROOT_SOURCE_FILES = 5;
const SOURCE_EXTENSIONS = new Set([".ts", ".mjs"]);

function sourceFiles() {
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (SOURCE_EXTENSIONS.has(extname(file)) && !file.endsWith(".d.ts")) files.push(file);
    }
  };
  visit(ROOT);
  return files.sort();
}

function importedTarget(file, specifier, files) {
  if (!specifier.startsWith(".")) return undefined;
  const target = resolve(dirname(file), specifier);
  const candidates = [target, target.replace(/\.js$/, ".ts")];
  return candidates.find((candidate) => files.has(candidate));
}

function moduleSpecifiers(api, file) {
  const specifiers = [];
  const retained = api.createSourceFile(file, readFileSync(file, "utf8"));
  try {
    const visit = (node) => {
      if ((isImportDeclaration(node) || isExportDeclaration(node)) && node.moduleSpecifier) {
        if (
          isStringLiteral(node.moduleSpecifier) ||
          isNoSubstitutionTemplateLiteral(node.moduleSpecifier)
        )
          specifiers.push(node.moduleSpecifier.text);
      } else if (
        isCallExpression(node) &&
        node.expression.kind === SyntaxKind.ImportKeyword &&
        node.arguments[0] &&
        (isStringLiteral(node.arguments[0]) || isNoSubstitutionTemplateLiteral(node.arguments[0]))
      ) {
        specifiers.push(node.arguments[0].text);
      }
      node.forEachChild(visit);
    };
    visit(retained.sourceFile);
  } finally {
    retained.dispose();
  }
  return specifiers;
}

function importGraph(files) {
  const available = new Set(files);
  const api = new API();
  try {
    return new Map(
      files.map((file) => {
        const targets = moduleSpecifiers(api, file)
          .map((specifier) => importedTarget(file, specifier, available))
          .filter((target) => target !== undefined);
        return [file, [...new Set(targets)]];
      }),
    );
  } finally {
    api.close();
  }
}

function cyclicComponents(graph) {
  let index = 0;
  const indexes = new Map();
  const lowLinks = new Map();
  const stack = [];
  const active = new Set();
  const components = [];
  const visit = (file) => {
    indexes.set(file, index);
    lowLinks.set(file, index);
    index++;
    stack.push(file);
    active.add(file);
    for (const target of graph.get(file) ?? []) {
      if (!indexes.has(target)) {
        visit(target);
        lowLinks.set(file, Math.min(lowLinks.get(file), lowLinks.get(target)));
      } else if (active.has(target)) {
        lowLinks.set(file, Math.min(lowLinks.get(file), indexes.get(target)));
      }
    }
    if (lowLinks.get(file) !== indexes.get(file)) return;
    const component = [];
    let current;
    do {
      current = stack.pop();
      active.delete(current);
      component.push(current);
    } while (current !== file);
    if (component.length > 1 || graph.get(file)?.includes(file)) components.push(component.sort());
  };
  for (const file of graph.keys()) if (!indexes.has(file)) visit(file);
  return components.sort((left, right) => right.length - left.length);
}

function sourcePath(file) {
  return relative(ROOT, file).replaceAll("\\", "/");
}

const files = sourceFiles();
const graph = importGraph(files);
const rootFiles = files.filter((file) => dirname(file) === ROOT);
const cycles = cyclicComponents(graph);
const failures = [];
if (rootFiles.length > MAX_ROOT_SOURCE_FILES) {
  failures.push(
    `src/ contains ${rootFiles.length} source files; maximum is ${MAX_ROOT_SOURCE_FILES}`,
  );
}
for (const cycle of cycles) {
  failures.push(`import cycle: ${cycle.map((file) => relative(process.cwd(), file)).join(" -> ")}`);
}
for (const [file, targets] of graph) {
  const from = sourcePath(file);
  for (const target of targets) {
    const to = sourcePath(target);
    if (from.startsWith("functions/") && (to === "sandbox/run.ts" || to === "sandbox/program.ts")) {
      failures.push(`saved-function domain must import sandbox leaves directly: ${from} -> ${to}`);
    }
    if (
      to.startsWith("renderers/") &&
      !(from.startsWith("renderers/") || from.startsWith("tool/") || !from.includes("/"))
    ) {
      failures.push(`renderer dependency points inward: ${from} -> ${to}`);
    }
  }
}
const generatedContract = resolve(ROOT, "generated/global-contract.d.ts");
if (!existsSync(generatedContract)) {
  failures.push(
    "generated global function contract must live at src/generated/global-contract.d.ts",
  );
} else if (!readFileSync(generatedContract, "utf8").startsWith("// Generated by ")) {
  failures.push("generated global function contract is missing its generated-file header");
}
if (failures.length > 0) {
  process.stderr.write(`Pit structure check failed:\n- ${failures.join("\n- ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(
    `Pit structure check passed (${rootFiles.length}/${MAX_ROOT_SOURCE_FILES} root source files, 0 import cycles, domain boundaries valid).\n`,
  );
}
