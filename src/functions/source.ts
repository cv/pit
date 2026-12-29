import {
  type Expression,
  type FunctionDeclaration,
  type FunctionLikeDeclaration,
  getJSDocTags,
  type JSDoc,
  type JSDocComment,
  type NodeArray,
  ScriptKind,
  type SourceFile,
  SyntaxKind,
  type TypeNode,
  type VariableStatement,
} from "typescript/ast";
import {
  isArrowFunction,
  isFunctionDeclaration,
  isFunctionExpression,
  isJSDocParameterTag,
  isLiteralTypeNode,
  isNoSubstitutionTemplateLiteral,
  isParenthesizedExpression,
  isParenthesizedTypeNode,
  isStringLiteral,
  isTemplateLiteralTypeNode,
  isTypeReferenceNode,
  isUnionTypeNode,
} from "typescript/ast/is";

import { withSourceFile } from "../shared/typescript-compiler.js";

const SIGNATURE_WHITESPACE = /\s+/g;
const JSDOC_PARAGRAPH_SEPARATOR = /\r?\n\s*\r?\n/;
const JSDOC_PARAMETER_PREFIX = /^-\s*/;

function withSubmissionExpression<T>(
  source: string,
  visit: (expression: Expression | undefined, file: SourceFile) => T,
): T {
  return withSourceFile(
    "/pit/submission.ts",
    `const __pit_submission = (${source});`,
    (file) => {
      const statement = file.statements[0] as VariableStatement;
      let expression = statement.declarationList.declarations[0]?.initializer;
      while (expression && isParenthesizedExpression(expression)) {
        expression = expression.expression;
      }
      return visit(expression, file);
    },
    ScriptKind.TS,
  );
}

function admitsString(type: TypeNode, file: SourceFile): boolean {
  if (isParenthesizedTypeNode(type)) return admitsString(type.type, file);
  if (isUnionTypeNode(type)) return type.types.some((member) => admitsString(member, file));
  if (isLiteralTypeNode(type)) {
    return isStringLiteral(type.literal) || isNoSubstitutionTemplateLiteral(type.literal);
  }
  if (isTypeReferenceNode(type)) return type.typeName.getText(file) === "String";
  return (
    isTemplateLiteralTypeNode(type) ||
    type.kind === SyntaxKind.StringKeyword ||
    type.kind === SyntaxKind.AnyKeyword ||
    type.kind === SyntaxKind.UnknownKeyword
  );
}

/**
 * Reports whether a program's annotated input parameter admits a string, or `undefined` when
 * the program has no annotated second parameter.
 */
export function programInputAdmitsString(source: string): boolean | undefined {
  return withSubmissionExpression(source, (expression, file) => {
    if (!(expression && (isArrowFunction(expression) || isFunctionExpression(expression)))) {
      return;
    }
    const type = expression.parameters[1]?.type;
    return type ? admitsString(type, file) : undefined;
  });
}

export function isProgramExpression(source: string): boolean {
  return withSubmissionExpression(source, (expression) =>
    Boolean(expression && (isArrowFunction(expression) || isFunctionExpression(expression))),
  );
}

export function getNamedFunctionName(source: string): string | undefined {
  return withSubmissionExpression(source, (expression) =>
    expression && isFunctionExpression(expression) && expression.name
      ? expression.name.text
      : undefined,
  );
}

export interface PersistentFunctionParameter {
  name: string;
  description?: string;
}

export interface PersistentFunctionMetadata {
  name: string;
  signature: string;
  summary: string;
  parameters: PersistentFunctionParameter[];
}

export type PersistentFunctionMetadataRegistry = Map<string, PersistentFunctionMetadata>;

function jsDocText(value: string | NodeArray<JSDocComment> | undefined, file: SourceFile): string {
  if (typeof value === "string") {
    return value;
  }
  if (!value) {
    return "";
  }
  return value
    .map((part) => (part.kind === SyntaxKind.JSDocText ? part.text : part.getText(file)))
    .join("");
}

function functionCallSignature(
  name: string,
  declaration: FunctionLikeDeclaration,
  file: SourceFile,
): string {
  const parameters = declaration.parameters.slice(1).map((parameter) => {
    const optional = parameter.questionToken || parameter.initializer ? "?" : "";
    const rest = parameter.dotDotDotToken ? "..." : "";
    const type = (parameter.type?.getText(file) ?? "unknown").replace(SIGNATURE_WHITESPACE, " ");
    return `${rest}${parameter.name.getText(file)}${optional}: ${type}`;
  });
  const generics = declaration.typeParameters?.length
    ? `<${declaration.typeParameters.map((parameter) => parameter.getText(file)).join(", ")}>`
    : "";
  const result = declaration.type ? `: ${declaration.type.getText(file)}` : "";
  return `${name}${generics}(${parameters.join(", ")})${result}`.replace(SIGNATURE_WHITESPACE, " ");
}

const JSDOC_LINE_PREFIX = /^\s*\*?\s?/;

function replaceJsDocSummary(block: string, summary: string): string {
  const inner = block.slice(3, -2);
  if (!inner.includes("\n")) {
    const content = inner.trim();
    const tagStart = content.search(/(^|\s)@/);
    const description = (tagStart < 0 ? content : content.slice(0, tagStart)).trim();
    const tags = tagStart < 0 ? "" : content.slice(tagStart).trim();
    return description === summary ? block : `/** ${[summary, tags].filter(Boolean).join(" ")} */`;
  }

  const lines = inner.split("\n");
  // Each line's content without its JSDoc prefix; the opening line has none.
  const texts = lines.map((line, index) =>
    (index === 0 ? line : line.replace(JSDOC_LINE_PREFIX, "")).trim(),
  );
  const text = (index: number) => String(texts[index]);
  const continuation = lines.slice(1).find((line) => /^\s*\*/.test(line));
  const prefix = `${continuation?.match(/^\s*\*/)?.[0] ?? " *"} `;
  const first = lines.findIndex((_, index) => text(index).length > 0);

  if (first < 0 || text(first).startsWith("@")) {
    const insertAt = first < 0 ? 1 : first;
    const moved = first === 0 ? [`${prefix}${text(0)}`] : [];
    const separator = first < 0 ? [] : [prefix.trimEnd()];
    return `/**${[
      ...lines.slice(0, insertAt === 0 ? 0 : insertAt),
      ...(insertAt === 0 ? [""] : []),
      `${prefix}${summary}`,
      ...separator,
      ...moved,
      ...lines.slice(first === 0 ? 1 : insertAt),
    ].join("\n")}*/`;
  }

  let end = first;
  while (end < lines.length && text(end) !== "" && !text(end).startsWith("@")) end++;
  const current = lines
    .slice(first, end)
    .map((_, offset) => text(first + offset))
    .join(" ")
    .replace(SIGNATURE_WHITESPACE, " ");
  if (current === summary) return block;
  const replacement = first === 0 ? ` ${summary}` : `${prefix}${summary}`;
  return `/**${[...lines.slice(0, first), replacement, ...lines.slice(end)].join("\n")}*/`;
}

/**
 * Makes `summary` the summary paragraph of a definition's leading JSDoc block. An
 * undocumented definition gains a one-line block; a documented one keeps its other
 * paragraphs and tags, and is returned unchanged when its summary already matches.
 */
export function withPersistentSummary(source: string, summary: string): string {
  return withSourceFile(
    "/pit/promotion.ts",
    source,
    (file) => {
      const declaration = file.statements[0];
      const doc =
        declaration && isFunctionDeclaration(declaration)
          ? (declaration as FunctionDeclaration & { jsDoc?: JSDoc[] }).jsDoc?.at(-1)
          : undefined;
      if (!doc) return `/** ${summary} */\n${source}`;
      const start = doc.getStart(file);
      return (
        source.slice(0, start) +
        replaceJsDocSummary(source.slice(start, doc.end), summary) +
        source.slice(doc.end)
      );
    },
    ScriptKind.TS,
  );
}

export function getPersistentFunctionMetadata(
  source: string,
  id?: string,
): PersistentFunctionMetadata | undefined {
  return withSourceFile(
    "/pit/persistent-function.ts",
    source,
    (file) => {
      if (file.statements.length !== 1) {
        return;
      }
      const declaration = file.statements[0];
      if (!(declaration && isFunctionDeclaration(declaration) && declaration.name)) {
        return;
      }

      const docs = (declaration as FunctionDeclaration & { jsDoc?: JSDoc[] }).jsDoc ?? [];
      const summary =
        docs
          .map(
            (doc) =>
              jsDocText(doc.comment, file).trim().split(JSDOC_PARAGRAPH_SEPARATOR, 1)[0] as string,
          )
          .find(Boolean) ?? "";
      if (!summary) {
        throw new Error("persistent functions require a JSDoc summary");
      }

      const parameters = getJSDocTags(declaration)
        .filter(isJSDocParameterTag)
        .map((tag) => {
          const description = jsDocText(tag.comment, file)
            .trim()
            .replace(JSDOC_PARAMETER_PREFIX, "");
          const parameter: PersistentFunctionParameter = { name: tag.name.getText(file) };
          if (description) {
            parameter.description = description;
          }
          return parameter;
        });
      return {
        name: id ?? declaration.name.text,
        signature: functionCallSignature(id ?? declaration.name.text, declaration, file),
        summary,
        parameters,
      };
    },
    ScriptKind.TS,
  );
}

export function getSavedFunctionCallSignature(source: string, id?: string): string | undefined {
  return withSubmissionExpression(source, (expression, file) => {
    if (!(expression && isFunctionExpression(expression) && expression.name)) {
      return;
    }
    return functionCallSignature(id ?? expression.name.text, expression, file);
  });
}

export function getFunctionTypeParameters(source: string): {
  declaration: string;
  arguments: string;
} {
  return withSubmissionExpression(source, (expression, file) => {
    if (
      !expression ||
      !(isFunctionExpression(expression) || isArrowFunction(expression)) ||
      !expression.typeParameters?.length
    ) {
      return { declaration: "", arguments: "" };
    }
    return {
      declaration: `<${expression.typeParameters.map((parameter) => parameter.getText(file)).join(", ")}>`,
      arguments: `<${expression.typeParameters.map((parameter) => parameter.name.text).join(", ")}>`,
    };
  });
}
