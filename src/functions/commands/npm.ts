import {
  recordValue as object,
  stringValue as string,
  stringArrayValue as stringArray,
} from "../../shared/argument-values.js";

type NpmMethod = keyof PitNpmFunctions;

interface PreparedNpmCommand {
  args: string[];
  options: Record<string, unknown>;
}

function boolean(value: unknown, label: string, defaultValue = false): boolean {
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== "boolean") {
    throw new TypeError(`${label} must be a boolean`);
  }
  return value;
}

function processOptions(value: unknown, specialKeys: string[] = []): Record<string, unknown> {
  if (value === undefined) {
    return {};
  }
  const options = { ...object(value, "options") };
  for (const key of specialKeys) {
    delete options[key];
  }
  return options;
}

function extraArgs(value: unknown): string[] {
  return value === undefined ? [] : stringArray(value, "options.args");
}

function rawOptions(value: unknown): Record<string, unknown> {
  return value === undefined ? {} : object(value, "options");
}

function prepareRun(args: unknown[]): PreparedNpmCommand {
  const script = string(args[0], "script");
  // A script without args may take its options second: npm.run(script, options).
  const optionsSecond = args[1] !== null && typeof args[1] === "object" && !Array.isArray(args[1]);
  if (optionsSecond && args[2] !== undefined) {
    throw new TypeError(
      "npm.run(script, options) takes no third argument; pass script args as an array: npm.run(script, args, options)",
    );
  }
  const scriptArgs = args[1] === undefined || optionsSecond ? [] : stringArray(args[1], "args");
  return {
    args: ["run", script, ...(scriptArgs.length > 0 ? ["--", ...scriptArgs] : [])],
    options: processOptions(optionsSecond ? args[1] : args[2]),
  };
}

function prepareTest(args: unknown[]): PreparedNpmCommand {
  const raw = rawOptions(args[0]);
  const coverage = boolean(raw.coverage, "options.coverage");
  const testArgs = extraArgs(raw.args);
  return {
    args: [
      "run",
      coverage ? "coverage" : "test",
      ...(testArgs.length > 0 ? ["--", ...testArgs] : []),
    ],
    options: processOptions(raw, ["coverage", "args"]),
  };
}

function prepareInstall(args: unknown[]): PreparedNpmCommand {
  const packages = args[0] === undefined ? [] : stringArray(args[0], "packages");
  const raw = rawOptions(args[1]);
  const flags = [
    boolean(raw.dev, "options.dev") ? "--save-dev" : "",
    boolean(raw.exact, "options.exact") ? "--save-exact" : "",
    boolean(raw.packageLockOnly, "options.packageLockOnly") ? "--package-lock-only" : "",
    boolean(raw.ignoreScripts, "options.ignoreScripts") ? "--ignore-scripts" : "",
  ].filter(Boolean);
  return {
    args: ["install", ...flags, ...packages],
    options: processOptions(raw, ["dev", "exact", "packageLockOnly", "ignoreScripts"]),
  };
}

function prepareCi(args: unknown[]): PreparedNpmCommand {
  const raw = rawOptions(args[0]);
  const includeDev =
    raw.includeDev === undefined
      ? []
      : boolean(raw.includeDev, "options.includeDev")
        ? ["--include=dev"]
        : ["--omit=dev"];
  return {
    args: [
      "ci",
      ...includeDev,
      ...(boolean(raw.ignoreScripts, "options.ignoreScripts") ? ["--ignore-scripts"] : []),
    ],
    options: processOptions(raw, ["includeDev", "ignoreScripts"]),
  };
}

function prepareAudit(args: unknown[]): PreparedNpmCommand {
  const raw = rawOptions(args[0]);
  return {
    args: ["audit", "--json", ...(boolean(raw.omitDev, "options.omitDev") ? ["--omit=dev"] : [])],
    options: processOptions(raw, ["omitDev"]),
  };
}

function prepareOutdated(args: unknown[]): PreparedNpmCommand {
  return { args: ["outdated", "--json"], options: processOptions(args[0]) };
}

function preparePack(args: unknown[]): PreparedNpmCommand {
  const raw = rawOptions(args[0]);
  const dryRun = boolean(raw.dryRun, "options.dryRun", true);
  return {
    args: ["pack", "--json", ...(dryRun ? ["--dry-run"] : [])],
    options: processOptions(raw, ["dryRun"]),
  };
}

const NPM_COMMAND_PREPARERS: Record<NpmMethod, (args: unknown[]) => PreparedNpmCommand> = {
  run: prepareRun,
  test: prepareTest,
  install: prepareInstall,
  ci: prepareCi,
  audit: prepareAudit,
  outdated: prepareOutdated,
  pack: preparePack,
};

export function prepareNpmCommand(method: NpmMethod, args: unknown[]): PreparedNpmCommand {
  const prepare = Object.hasOwn(NPM_COMMAND_PREPARERS, method)
    ? NPM_COMMAND_PREPARERS[method]
    : undefined;
  if (!prepare) {
    throw new Error(`Unknown npm method: ${method}`);
  }
  return prepare(args);
}
