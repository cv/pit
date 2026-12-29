import {
  type BindingElement,
  type Expression,
  type FunctionLikeDeclaration,
  type ObjectBindingPattern,
  ScriptKind,
} from "typescript/ast";
import {
  isArrowFunction,
  isFunctionDeclaration,
  isFunctionExpression,
  isIdentifier,
  isObjectBindingPattern,
  isParenthesizedExpression,
  isVariableStatement,
} from "typescript/ast/is";

import { withSourceFile } from "../shared/typescript-compiler.js";

export interface FunctionDependency {
  id: string;
  localName: string;
}

export interface FunctionDependencies {
  dependencies: FunctionDependency[];
  usesNext: boolean;
}

function unwrapParentheses(expression: Expression): Expression {
  let current = expression;
  while (isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function withFunctionLike<T>(
  source: string,
  visit: (declaration: FunctionLikeDeclaration) => T,
): T {
  const directResult = withSourceFile(
    "/pit/function.ts",
    source,
    (direct) => {
      const directStatement = direct.statements[0];
      if (
        direct.statements.length === 1 &&
        directStatement &&
        isFunctionDeclaration(directStatement)
      ) {
        return { matched: true as const, value: visit(directStatement) };
      }
      return { matched: false as const };
    },
    ScriptKind.TS,
  );
  if (directResult.matched) return directResult.value;

  return withSourceFile(
    "/pit/function-expression.ts",
    `const __pit_function = (${source});`,
    (wrapped) => {
      const statement = wrapped.statements[0];
      /* v8 ignore next -- the fixed wrapper always produces one variable statement. */
      if (!statement || !isVariableStatement(statement)) {
        throw new Error("expected a function declaration or expression");
      }
      const initializer = statement.declarationList.declarations[0]?.initializer;
      /* v8 ignore next -- the fixed wrapper always gives its declaration an initializer. */
      if (!initializer) {
        throw new Error("expected a function declaration or expression");
      }
      const expression = unwrapParentheses(initializer);
      if (!(isArrowFunction(expression) || isFunctionExpression(expression))) {
        throw new Error("expected a function declaration or expression");
      }
      return visit(expression);
    },
    ScriptKind.TS,
  );
}

function propertySegment(element: BindingElement): string {
  if (element.propertyName) {
    if (!isIdentifier(element.propertyName)) {
      throw new Error("function dependency names must be TypeScript identifiers");
    }
    return element.propertyName.text;
  }
  /* v8 ignore next -- malformed shorthand object bindings are rejected by the parser. */
  if (!element.name || !isIdentifier(element.name)) {
    throw new Error("nested function dependency bindings require an explicit property name");
  }
  return element.name.text;
}

function collectDependencies(
  pattern: ObjectBindingPattern,
  prefix: readonly string[],
  output: FunctionDependency[],
): void {
  for (const element of pattern.elements) {
    if (element.dotDotDotToken) {
      throw new Error("function dependencies do not support rest bindings");
    }
    if (element.initializer) {
      throw new Error("function dependencies do not support default values");
    }
    const segment = propertySegment(element);
    const path = [...prefix, segment];
    if (element.name && isObjectBindingPattern(element.name)) {
      collectDependencies(element.name, path, output);
      continue;
    }
    if (!element.name || !isIdentifier(element.name)) {
      throw new Error("function dependencies must use object binding patterns");
    }
    output.push({ id: path.join("."), localName: element.name.text });
  }
}

export function getFunctionDependencies(source: string): FunctionDependencies {
  return withFunctionLike(source, (declaration) => {
    const dependencyParameter = declaration.parameters[0];
    // A function without parameters receives the same empty dependency object as ({}).
    if (!dependencyParameter) return { dependencies: [], usesNext: false };
    if (dependencyParameter.dotDotDotToken || dependencyParameter.initializer) {
      throw new Error("the function dependency parameter cannot be optional, rest, or defaulted");
    }
    if (!isObjectBindingPattern(dependencyParameter.name)) {
      const found = isIdentifier(dependencyParameter.name)
        ? `"${dependencyParameter.name.text}"`
        : "an array pattern";
      throw new Error(
        "functions must declare dependencies with an object first parameter, such as " +
          `({ workspace: { read } }), or ({}) when none are needed; found ${found}`,
      );
    }

    const dependencies: FunctionDependency[] = [];
    collectDependencies(dependencyParameter.name, [], dependencies);
    const duplicate = dependencies.find(
      (candidate, index) => dependencies.findIndex(({ id }) => id === candidate.id) !== index,
    );
    if (duplicate) {
      throw new Error(`function dependency "${duplicate.id}" is declared more than once`);
    }
    const usesNext = dependencies.some(({ id }) => id === "$next");
    if (dependencies.some(({ id }) => id !== "$next" && id.startsWith("$next."))) {
      throw new Error("$next cannot be used as a dependency namespace");
    }
    return {
      dependencies: dependencies.filter(({ id }) => id !== "$next"),
      usesNext,
    };
  });
}
