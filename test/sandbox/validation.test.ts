import type { RootedFilePath } from "typescript/ast";
import { describe, expect, it } from "vitest";

import { formatDiagnostic, validateTypeScript } from "../../src/sandbox/validation.js";
import { clearValidationCache } from "../../src/sandbox/validation.js";
import { closeTypeScriptApi } from "../../src/shared/typescript-compiler.js";

describe("validateTypeScript", () => {
  it("reports a saved definition's type errors once, at the program location", () => {
    const source = `async function bad({ missing }) {\n  return Math.max("one");\n}`;
    let message = "";
    try {
      validateTypeScript(source, new Map(), undefined, {
        environment: { sessionFunctions: new Map([["bad", source]]) },
        definition: { id: "bad", layer: "session" },
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("TypeScript validation failed");
    expect(message).not.toContain("saved-signatures");
    expect(message.match(/Property 'missing' does not exist/g)).toHaveLength(1);
    expect(message.match(/not assignable to parameter of type 'number'/g)).toHaveLength(1);
  });

  it.each<{ name: string; source: string; params: unknown; includes: string[] }>([
    {
      name: "a dependencies-only program",
      source: "async ({}) => 1",
      params: { path: "books" },
      includes: ["params was provided, but the program declares no input parameter"],
    },
    {
      name: "a program without parameters",
      source: "async () => 1",
      params: { value: 1 },
      includes: ["params was provided, but the program declares no input parameter"],
    },
    {
      name: "a void input",
      source: "async ({}, input: void) => input",
      params: {},
      includes: ["params could not be passed as the program's input", "'void'"],
    },
    {
      name: "a differently typed input",
      source: "async ({}, input: { path: string }) => input.path",
      params: { path: 42 },
      includes: ["params could not be passed as the program's input", "'number'", "'string'"],
    },
  ])("explains params that $name cannot accept", ({ source, params, includes }) => {
    let message = "";
    try {
      validateTypeScript(source, new Map(), params);
    } catch (error) {
      message = (error as Error).message;
    }
    for (const text of includes) expect(message).toContain(text);
    // The generated params call is not code the submission wrote.
    expect(message).not.toContain("program({} as");
  });

  it.each<{ name: string; source: string; params: unknown }>([
    { name: "an empty object for dependencies only", source: "async ({}) => 1", params: {} },
    { name: "an empty array for no parameters", source: "async () => 1", params: [] },
  ])("accepts $name, as nothing is lost", ({ source, params }) => {
    expect(() => validateTypeScript(source, new Map(), params)).not.toThrow();
  });

  it("still checks empty params against a declared input", () => {
    expect(() =>
      validateTypeScript("async ({}, input: { path: string }) => input.path", new Map(), {}),
    ).toThrow(/params could not be passed[\s\S]*'path'/);
  });

  it("keeps the submission's own errors at their location when params are passed", () => {
    let message = "";
    try {
      validateTypeScript('async ({}, input: { n: number }) => input.n.toFixed("two")', new Map(), {
        n: 1,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('input.n.toFixed("two")');
    expect(message).toContain("^");
    expect(message).not.toContain("params");
  });

  it("retains virtual saved-function typing for annotated dependencies", () => {
    const saved = new Map([["answer", "async function answer({}) { return 42; }"]]);
    expect(() =>
      validateTypeScript("async ({ answer }: PitDependencies) => answer()", saved),
    ).not.toThrow();
    expect(() =>
      validateTypeScript(
        "async ({ answer }: PitDependencies) => { const result: string = await answer(); return result; }",
        saved,
      ),
    ).toThrow(/number.*string/);
  });

  it("formats global and non-program diagnostics", () => {
    expect(
      formatDiagnostic({
        category: 1,
        code: 1,
        text: "global error",
        pos: 0,
        end: 0,
      }),
    ).toBe("global error");

    expect(
      formatDiagnostic(
        {
          category: 1,
          code: 2,
          text: "file error",
          fileName: "/other.ts" as RootedFilePath,
          pos: 0,
          end: 3,
          startPosition: { line: 0, character: 0 },
        },
        new Map([["/other.ts", "bad"]]),
      ),
    ).toBe("/other.ts:1:1 file error\n  bad\n  ^");

    expect(
      formatDiagnostic(
        {
          category: 1,
          code: 3,
          text: "missing line",
          fileName: "/missing.ts" as RootedFilePath,
          pos: 0,
          end: 1,
          startPosition: { line: 4, character: 2 },
        },
        new Map([["/missing.ts", "bad"]]),
      ),
    ).toBe("/missing.ts:5:3 missing line");
  });

  it("reports concise syntax-first diagnostics with source excerpts", () => {
    let message = "";
    try {
      validateTypeScript(`async ({ missing }) => {
        const broken = ;
        return missing.call();
      }`);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("TypeScript validation failed");
    expect(message).toContain("const broken = ;");
    expect(message).toContain("^");
    expect(message).not.toContain("Property 'missing'");
    expect(message.split("\n- ").length - 1).toBeLessThanOrEqual(8);

    const manyErrors = Array.from({ length: 10 }, (_, index) => `const broken${index} = ;`).join(
      "\n",
    );
    expect(() => validateTypeScript(`async () => {\n${manyErrors}\n}`)).toThrow(
      /more diagnostics? omitted/,
    );
    const nineErrors = Array.from({ length: 9 }, (_, index) => `const single${index} = ;`).join(
      "\n",
    );
    expect(() => validateTypeScript(`async () => {\n${nineErrors}\n}`)).toThrow(
      "1 more diagnostic omitted",
    );
  });

  it("allows evolving empty arrays, implicit helper parameters, and void results", () => {
    expect(() =>
      validateTypeScript(`async ({ workspace }) => {
      const files = [];
      const capture = async (fn) => fn();
      files.push(await capture(() => workspace.read("package.json", { format: "raw" })));
    }`),
    ).not.toThrow();
  });

  it("contextually types dependencies without source annotations", () => {
    expect(() =>
      validateTypeScript(`async ({ workspace }) => {
      const file = await workspace.read("package.json", { format: "raw" });
      return file.content;
    }`),
    ).not.toThrow();
  });

  it("reports namespace, await, argument, and result errors with source locations", () => {
    expect(() => validateTypeScript(`async ({ workpace }) => workpace.read("x")`)).toThrow(
      /1:.*Property 'workpace' does not exist/,
    );
    expect(() =>
      validateTypeScript(`async ({ workspace }) => {
      const file = workspace.read("x");
      return file.content;
    }`),
    ).toThrow(/3:.*Property 'content' does not exist on type 'Promise/);
    expect(() => validateTypeScript("async ({ workspace }) => workspace.read(42)")).toThrow(
      /number.*string/,
    );
    expect(() => validateTypeScript("() => ({ pending: Promise.resolve(1) })")).toThrow(
      /Promise<number>/,
    );
  });

  it("contextually types explicitly injected custom functions", () => {
    const functions = new Map([
      [
        "runTests",
        "async function runTests({}, input: { coverage?: boolean } = {}) { return { code: input.coverage ? 1 : 0 }; }",
      ],
    ]);
    expect(() =>
      validateTypeScript(
        "async ({ runTests }) => (await runTests({ coverage: true })).code",
        functions,
      ),
    ).not.toThrow();
    expect(() =>
      validateTypeScript("async ({ runTests }) => runTests({ coverage: 'yes' })", functions),
    ).toThrow(/string.*boolean/);
  });

  it.each<{ name: string; source: string; includes: string[]; excludes?: string[] }>([
    {
      name: "Promise.allSettled returned directly",
      source: `async ({ workspace: { stat } }) => Promise.allSettled([stat("a.ts")])`,
      includes: ["Promise.allSettled() results are not JSON"],
      excludes: ["give the returned value concrete types"],
    },
    {
      name: "generic non-JSON unknown return",
      source: `async () => JSON.parse("{}") as unknown`,
      includes: ["A program's result must be JSON"],
      excludes: ["Promise.allSettled() results are not JSON"],
    },
    {
      name: "gh options using fields instead of json",
      source: `async ({ gh: { prList } }) => prList({ fields: ["number"] })`,
      includes: ['GitHub JSON field selection uses "json", not "fields"'],
    },
    {
      name: "workspace.list() treated as { entries }",
      source: `async ({ workspace: { list } }) => (await list()).entries.map((entry) => entry.name)`,
      includes: ["workspace.list() returns PitWorkspaceEntry[] directly (not { entries })"],
    },
  ])("appends an actionable hint for $name", ({ source, includes, excludes = [] }) => {
    let message = "";
    try {
      validateTypeScript(source);
    } catch (error) {
      message = (error as Error).message;
    }
    for (const expected of includes) expect(message).toContain(expected);
    for (const unexpected of excludes) expect(message).not.toContain(unexpected);
  });

  it("lazily restarts the TypeScript 7 compiler after closeTypeScriptApi()", () => {
    validateTypeScript("async ({ workspace: { stat } }) => stat('package.json')");
    closeTypeScriptApi();
    clearValidationCache();
    expect(() =>
      validateTypeScript("async ({ workspace: { stat } }) => stat('package.json')"),
    ).not.toThrow();
    expect(() => validateTypeScript("async ({ workspace: { bogus } }) => bogus()")).toThrow(
      /Property 'bogus' does not exist/,
    );
  });
});
