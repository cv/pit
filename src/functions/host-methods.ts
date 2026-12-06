import type { PitHostApi, PitHostContext } from "../host/context.js";
import { recordValue as record, stringValue as string } from "../shared/argument-values.js";
import { terminationError } from "../shared/termination-errors.js";
import type { FunctionActivity, FunctionScope } from "./core.js";
import type { NativeMethod } from "./globals.js";
import { validateFunctionId as validateSavedFunctionName } from "./identifier.js";
import { FunctionInspector, type FunctionListOptions } from "./inspection.js";
import { removeProjectFunctionFromState, SavedFunctionService } from "./service.js";
import type { FunctionState, FunctionStateCommit } from "./state.js";
import { userFunctionDirectory, userFunctionPath } from "./storage/user.js";

type FunctionMethod = NativeMethod<"functions">;
type FunctionMethodHandler = (args: unknown[], signal: AbortSignal) => unknown | Promise<unknown>;

interface FunctionHostServices {
  pi: Pick<PitHostApi, "appendEntry">;
  ctx: PitHostContext;
  functionState: FunctionState;
  commitFunctionState: FunctionStateCommit;
  activity: FunctionActivity[];
  /** Asks the host's UI before writing or removing project function files; Pi does not. */
  confirmProjectWrites?: boolean;
  /** Added to a project promotion's result, such as where the host keeps the new file. */
  projectPromotionNote?: string;
}

/** Asks before a project function file changes, when the host wants that; refuses without a UI. */
type ProjectWriteConfirmation = (
  operation: string,
  question: { title: string; message: string },
  signal: AbortSignal,
) => Promise<void>;

function requiredName(args: unknown[]): string {
  const name = string(args[0], "function name");
  validateSavedFunctionName(name);
  return name;
}

function functionScope(value: unknown): FunctionScope | undefined {
  const scope = value === undefined ? undefined : string(value, "function scope");
  if (
    scope !== undefined &&
    scope !== "global" &&
    scope !== "user" &&
    scope !== "project" &&
    scope !== "session"
  ) {
    throw new Error('function scope must be "global", "user", "project", or "session"');
  }
  return scope;
}

function removalCascade(value: unknown): boolean {
  if (value === undefined) {
    return false;
  }
  const options = record(value, "removeSession options");
  const unknown = Object.keys(options).filter((key) => key !== "cascade");
  if (unknown.length > 0) {
    throw new Error(`removeSession options contain unknown fields: ${unknown.join(", ")}`);
  }
  if (options.cascade !== undefined && typeof options.cascade !== "boolean") {
    throw new TypeError("removeSession options.cascade must be a boolean");
  }
  return options.cascade === true;
}

function promotionTarget(value: unknown): "user" | "project" {
  if (value === undefined) {
    return "project";
  }
  const options = record(value, "promotion options");
  const unknown = Object.keys(options).filter((key) => key !== "to");
  if (unknown.length > 0) {
    throw new Error(`promotion options contain unknown fields: ${unknown.join(", ")}`);
  }
  const target = options.to === undefined ? "project" : string(options.to, "promotion options.to");
  if (target !== "user" && target !== "project") {
    throw new Error('promotion options.to must be "user" or "project"');
  }
  return target;
}

function listOptions(value: unknown): FunctionListOptions {
  if (value === undefined) return {};
  const options = record(value, "function list options");
  const unknown = Object.keys(options).filter(
    (key) => !["scope", "allDefinitions", "offset", "limit"].includes(key),
  );
  if (unknown.length)
    throw new Error(`function list options contain unknown fields: ${unknown.join(", ")}`);
  const scope = functionScope(options.scope);
  if (options.allDefinitions !== undefined && typeof options.allDefinitions !== "boolean")
    throw new Error("allDefinitions must be a boolean");
  for (const key of ["offset", "limit"] as const) {
    if (options[key] !== undefined && typeof options[key] !== "number")
      throw new Error(`function list ${key} must be a number`);
  }
  return {
    ...(scope ? { scope } : {}),
    ...(options.allDefinitions === undefined ? {} : { allDefinitions: options.allDefinitions }),
    ...(options.offset === undefined ? {} : { offset: options.offset as number }),
    ...(options.limit === undefined ? {} : { limit: options.limit as number }),
  };
}

type PersistentFunctionMethod = "list" | "get" | "remove" | "listUser" | "getUser" | "removeUser";

interface PersistentFunctionHandlerServices {
  ctx: PitHostContext;
  functionState: FunctionState;
  commitFunctionState: FunctionStateCommit;
  activity: FunctionActivity[];
  service: SavedFunctionService;
  requireProjectAccess(): void;
  confirmProjectWrite: ProjectWriteConfirmation;
}

function createPersistentFunctionHandlers({
  ctx,
  functionState,
  commitFunctionState,
  activity,
  service,
  requireProjectAccess,
  confirmProjectWrite,
}: PersistentFunctionHandlerServices): Pick<
  Record<FunctionMethod, FunctionMethodHandler>,
  PersistentFunctionMethod
> {
  return {
    list: () => {
      requireProjectAccess();
      return [...functionState.metadata.values()].sort((a, b) => a.name.localeCompare(b.name));
    },
    get: (args) => {
      requireProjectAccess();
      const name = requiredName(args);
      const source = functionState.project.get(name);
      if (!source) {
        throw new Error(`Project function "${name}" is unavailable`);
      }
      return { ...functionState.metadata.get(name), source };
    },
    remove: async (args, signal) => {
      requireProjectAccess();
      const name = requiredName(args);
      // Nothing to delete needs no answer; the removal reports it.
      const exists = functionState.project.has(name) || functionState.invalidProject.has(name);
      if (exists)
        await confirmProjectWrite(
          "Project function removal",
          {
            title: `Remove project function ${name}?`,
            message: `Delete ${name} from this project's functions for everyone who trusts it?`,
          },
          signal,
        );
      return removeProjectFunctionFromState({
        cwd: ctx.cwd,
        name,
        state: functionState,
        commit: commitFunctionState,
      }).then((removed) => {
        if (removed) {
          activity.push({ action: "remove", name, scope: "project" });
        }
        return { name, removed };
      });
    },
    listUser: () => {
      return [...functionState.userMetadata.values()].sort((a, b) => a.name.localeCompare(b.name));
    },
    getUser: (args) => {
      const name = requiredName(args);
      const source = functionState.user.get(name);
      if (!source) {
        const detail = functionState.invalidUser.get(name);
        throw new Error(`User function "${name}" is unavailable${detail ? `: ${detail}` : ""}`);
      }
      return { ...functionState.userMetadata.get(name), source };
    },
    removeUser: async (args, signal) => {
      const name = requiredName(args);
      if (!ctx.hasUI) {
        throw new Error("User function removal requires interactive confirmation");
      }
      const confirmed = await ctx.ui.confirm(
        `Remove user function ${name}?`,
        `Delete ${userFunctionPath(name, functionState.userDirectory)} for every project that uses it?`,
        { signal },
      );
      // An answer that arrives after the call ended must not change anything.
      if (!confirmed || signal.aborted) {
        throw terminationError("cancelled", "User function removal was cancelled");
      }
      const removed = await service.removeFromUser(name);
      if (removed) {
        activity.push({ action: "remove", name, scope: "user" });
      }
      return { name, removed };
    },
  };
}

async function promoteFunction(
  services: {
    ctx: PitHostContext;
    functionState: FunctionState;
    activity: FunctionActivity[];
    service: SavedFunctionService;
    requireProjectAccess: () => void;
    confirmProjectWrites: boolean;
    confirmProjectWrite: ProjectWriteConfirmation;
    projectPromotionNote: string | undefined;
  },
  args: unknown[],
  signal: AbortSignal,
) {
  const {
    ctx,
    functionState,
    activity,
    service,
    requireProjectAccess,
    confirmProjectWrites,
    confirmProjectWrite,
    projectPromotionNote,
  } = services;
  const name = requiredName(args);
  const summary = string(args[1], "summary");
  const target = promotionTarget(args[2]);
  if (target === "project") {
    requireProjectAccess();
    // Ask only about a promotion that can happen.
    if (confirmProjectWrites && !functionState.session.has(name)) {
      throw new Error(`Saved function "${name}" was not found`);
    }
    await confirmProjectWrite(
      "Project function promotion",
      {
        title: `Save ${name} to the project?`,
        message: `Make ${name} a project function that loads for everyone who trusts this project?`,
      },
      signal,
    );
    await service.promoteToProject({ name, summary, context: ctx, activity });
  } else {
    if (!ctx.hasUI) {
      throw new Error("User function promotion requires interactive confirmation");
    }
    const confirmed = await ctx.ui.confirm(
      `Save ${name} to user scope?`,
      `Make ${name} available in every Pit project that uses ${userFunctionDirectory(functionState.userDirectory)}?`,
      { signal },
    );
    // An answer that arrives after the call ended must not change anything.
    if (!confirmed || signal.aborted) {
      throw terminationError("cancelled", "User function promotion was cancelled");
    }
    await service.promoteToUser({ name, summary, context: ctx, activity });
  }
  return {
    name,
    promoted: true as const,
    scope: target,
    ...(target === "project" && projectPromotionNote ? { note: projectPromotionNote } : {}),
  };
}

export function createFunctionHostMethods({
  pi,
  ctx,
  functionState,
  commitFunctionState,
  activity,
  confirmProjectWrites = false,
  projectPromotionNote,
}: FunctionHostServices): Record<FunctionMethod, FunctionMethodHandler> {
  const service = new SavedFunctionService({
    state: functionState,
    commit: commitFunctionState,
    appendEntry: (type, entry) => pi.appendEntry(type, entry),
  });
  const requireProjectAccess = (): void => {
    if (!ctx.isProjectTrusted()) {
      throw new Error("Project functions require a trusted project");
    }
  };
  const confirmProjectWrite: ProjectWriteConfirmation = async (operation, question, signal) => {
    if (!confirmProjectWrites) return;
    if (!ctx.hasUI) throw new Error(`${operation} requires interactive confirmation`);
    const confirmed = await ctx.ui.confirm(question.title, question.message, { signal });
    // An answer that arrives after the call ended must not change anything.
    if (!confirmed || signal.aborted) {
      throw terminationError("cancelled", `${operation} was cancelled`);
    }
  };

  return {
    ...createPersistentFunctionHandlers({
      ctx,
      functionState,
      commitFunctionState,
      activity,
      service,
      requireProjectAccess,
      confirmProjectWrite,
    }),
    listAll: (args) => new FunctionInspector(functionState, ctx.cwd).list(listOptions(args[0])),
    getSaved: (args) =>
      new FunctionInspector(functionState, ctx.cwd).inspect(
        string(args[0], "function name"),
        functionScope(args[1]),
      ),
    planRemoval: (args) => {
      const name = requiredName(args);
      const scope =
        functionScope(args[1]) ?? new FunctionInspector(functionState, ctx.cwd).inspect(name).scope;
      return service.planRemoval(name, scope);
    },
    promote: (args, signal) =>
      promoteFunction(
        {
          ctx,
          functionState,
          activity,
          service,
          requireProjectAccess,
          confirmProjectWrites,
          confirmProjectWrite,
          projectPromotionNote,
        },
        args,
        signal,
      ),
    removeSession: (args) => {
      const name = requiredName(args);
      const cascade = removalCascade(args[1]);
      return service.removeSession(name, { cascade }).then((removed) => {
        for (const removedName of removed) {
          activity.push({ action: "remove", name: removedName, scope: "session" });
        }
        return { name, removed };
      });
    },
  };
}
