import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  initTheme,
  type ToolLoadout,
  type ToolLoadoutChanges,
} from "@earendil-works/pi-coding-agent";
import { type Mock, vi } from "vitest";

import pit from "../../src/index.js";

interface RenderedComponent {
  render(width: number): readonly string[];
  invalidate(): void;
}

interface RegisteredTool {
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: {
    properties: {
      label: { description?: string };
      code: { description?: string };
      functionId: { description?: string };
      params: { description?: string };
      saveOnly: { description?: string };
      timeoutMs: { description?: string };
    };
  };
  prepareArguments?: (args: unknown) => any;
  exposure?: string;
  prepareLoadout?: (loadout: ToolLoadout) => ToolLoadoutChanges | undefined;
  directCallError?: (toolName: string, loadout: ToolLoadout) => string | undefined;
  reachesTools?: (input: Record<string, unknown>) => "all" | readonly string[];
  renderCall?: (args: any, theme: any, context: any) => RenderedComponent;
  renderResult?: (result: any, options: any, theme: any, context: any) => RenderedComponent;
  execute: (...args: any[]) => Promise<any>;
}

export let cwd: string;
export let tool: RegisteredTool;
/** Runs every session_start handler Pit registered, in order, as Pi does. */
export let sessionStart: (...args: any[]) => Promise<void>;
export let sessionTree: (...args: any[]) => void;
export let beforeAgentStart: (event: PromptEvent, ctx?: unknown) => PromptContribution;
export let toolResult: (...args: any[]) => any;
/** Message and entry renderers Pit registered, keyed `message:<type>` or `entry:<type>`. */
export const renderers = new Map<string, any>();
const eventHandlers = new Map<string, Array<(...args: any[]) => any>>();

/** Runs Pit's handlers for a Pi event in registration order and returns their results. */
export async function emit(event: string, payload: unknown, ctx: unknown): Promise<unknown[]> {
  const results: unknown[] = [];
  for (const handler of eventHandlers.get(event) ?? []) results.push(await handler(payload, ctx));
  return results;
}
export let branchEntries: any[];
/** `pi.exec`; results give only the fields a test needs. */
export let execMock: Mock<
  (...args: any[]) => Promise<{ stdout: string; stderr: string; code: number }>
>;
export let setActiveTools: ReturnType<typeof vi.fn>;
export let getAllTools: ReturnType<typeof vi.fn>;
export let getActiveTools: ReturnType<typeof vi.fn>;
export let getPendingNamespaces: ReturnType<typeof vi.fn>;
export let appendUsage: ReturnType<typeof vi.fn>;
export let functionsCommand: { handler: (args: string, ctx: any) => Promise<void> };
let sessionName: string | undefined;
let slashCommands: any[] = [];
let configuredModels: any[] = [];
let piSettings: Record<string, unknown> = {};
const registeredCommands = new Map<string, any>();
let sentUserMessages: Array<{ content: string; options: unknown }> = [];
export let sentMessages: Array<{ message: any; options: unknown }> = [];

interface PromptEvent {
  systemPrompt: string;
  systemPromptOptions?: Record<string, unknown>;
}

/** What a before_agent_start handler contributes, observed the way Pi applies it. */
interface PromptContribution {
  /** The handler's return value. A `systemPrompt` in it forces an opaque replacement prompt. */
  returned: unknown;
  /** Prompt sections the handler added or changed in `systemPromptOptions`. */
  sections: Record<string, string>;
  /** The forced prompt, or the base prompt followed by each changed section in its tag. */
  systemPrompt: string;
}

function runBeforeAgentStart(
  callback: (...args: any[]) => unknown,
  event: PromptEvent,
  ctx: unknown,
): PromptContribution {
  // Pi hands handlers normalized, mutable options.
  const options: Record<string, unknown> = {
    selectedTools: [],
    skills: [],
    sections: {},
    ...event.systemPromptOptions,
  };
  const initial = { ...(options["sections"] as Record<string, string>) };
  const returned = callback(
    { type: "before_agent_start", prompt: "", ...event, systemPromptOptions: options },
    ctx,
  );
  const current = options["sections"] as Record<string, string>;
  const sections = Object.fromEntries(
    Object.entries(current).filter(([name, content]) => initial[name] !== content),
  );
  const forced = (returned as { systemPrompt?: string } | undefined)?.systemPrompt;
  const systemPrompt =
    forced ??
    [
      event.systemPrompt,
      ...Object.entries(sections).map(([name, content]) => `<${name}>\n${content}\n</${name}>`),
    ].join("\n\n");
  return { returned, sections, systemPrompt };
}

export function context(overrides: Record<string, unknown> = {}) {
  return {
    cwd,
    mode: "interactive",
    model: { provider: "test", id: "model", input: ["text", "image"] },
    thinkingLevel: "medium",
    hasUI: true,
    isProjectTrusted: () => true,
    isIdle: () => true,
    hasPendingMessages: () => false,
    getContextUsage: () => ({ tokens: 1234, contextWindow: 200000, percent: 0.617 }),
    modelRegistry: {
      refresh: vi.fn(async () => ({ aborted: false, errors: new Map() })),
      getAll: () => configuredModels,
      getAvailable: () => configuredModels.filter((model) => model.available !== false),
      find: (provider: string, id: string) =>
        configuredModels.find((model) => model.provider === provider && model.id === id),
      hasConfiguredAuth: (model: any) => model.available !== false,
    },
    scopedModels: [],
    ui: {
      confirm: vi.fn(async () => true),
      input: vi.fn(
        async (_title: string, _placeholder?: string): Promise<string | undefined> => "typed",
      ),
      select: vi.fn(async (_title: string, _options: string[]): Promise<string | undefined> => "b"),
      notify: vi.fn(),
      custom: vi.fn(async () => undefined),
    },
    sessionManager: {
      getSessionId: () => "test-session-id",
      getSessionFile: () => "/tmp/session.jsonl",
      getLeafId: () => branchEntries.at(-1)?.id ?? null,
      getEntries: () => branchEntries,
      getBranch: () => branchEntries,
    },
    ...overrides,
  };
}

export async function run(code: string, ctx = context(), signal?: AbortSignal) {
  return tool.execute("call-id", { code }, signal, undefined, ctx);
}

export async function runWithParams(code: string, params: unknown, ctx = context()) {
  return tool.execute("call-id", { code, params }, undefined, undefined, ctx);
}

export async function value(code: string, ctx = context()) {
  return (await run(code, ctx)).details.value;
}

const testTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => `\u001b[1m${text}\u001b[22m`,
};

type RenderContext = Record<string, unknown>;
type RenderResultOptions = { expanded: boolean; isPartial: boolean };

export function renderToolCall(args: unknown, context: RenderContext): string {
  return tool.renderCall?.(args, testTheme, context).render(200).join("\n") ?? "";
}

export function renderToolResult(
  result: unknown,
  options: RenderResultOptions,
  context: RenderContext = { isError: false },
): string {
  return (
    tool
      .renderResult?.(result, options, testTheme, { args: {}, ...context })
      .render(200)
      .join("\n") ?? ""
  );
}

export function setBranchEntries(entries: any[]): void {
  branchEntries = entries;
}

export function setSlashCommands(commands: any[]): void {
  slashCommands = commands;
}

export function setPiSettings(settings: Record<string, unknown>): void {
  piSettings = settings;
}

export function setConfiguredModels(models: any[]): void {
  configuredModels = models;
}

export function getRegisteredCommand(name: string): any {
  return registeredCommands.get(name);
}

export async function setupHarness(): Promise<void> {
  initTheme("dark");
  cwd = await mkdtemp(join(tmpdir(), "pit-test-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", join(cwd, "agent"));
  branchEntries = [];
  sessionName = undefined;
  slashCommands = [];
  configuredModels = [];
  piSettings = {};
  registeredCommands.clear();
  eventHandlers.clear();
  renderers.clear();
  sentUserMessages = [];
  sentMessages = [];
  execMock = vi.fn(async (..._args: any[]) => ({ stdout: "shell out\n", stderr: "", code: 0 }));
  setActiveTools = vi.fn();
  getAllTools = vi.fn(() => []);
  getActiveTools = vi.fn((): string[] => []);
  getPendingNamespaces = vi.fn(() => []);
  appendUsage = vi.fn();
  const pi = {
    registerTool: vi.fn((registered: RegisteredTool) => {
      tool = registered;
    }),
    registerCommand: vi.fn((name: string, command: typeof functionsCommand) => {
      registeredCommands.set(name, command);
      if (name === "functions") {
        functionsCommand = command;
      }
    }),
    on: vi.fn((event: string, callback: (...args: any[]) => void) => {
      eventHandlers.set(event, [...(eventHandlers.get(event) ?? []), callback]);
      if (event === "session_start") {
        sessionStart = async (...args: any[]) => {
          for (const handler of eventHandlers.get("session_start") ?? []) await handler(...args);
        };
      }
      if (event === "session_tree") {
        sessionTree = callback;
      }
      if (event === "before_agent_start") {
        // Pi always passes a context; tests that need none get the default fake.
        beforeAgentStart = (promptEvent, ctx) =>
          runBeforeAgentStart(callback, promptEvent, ctx ?? context());
      }
      if (event === "tool_result") {
        toolResult = callback;
      }
    }),
    appendEntry: vi.fn((customType: string, data: unknown) => {
      branchEntries.push({ type: "custom", customType, data });
    }),
    setSessionName: vi.fn((name: string) => {
      sessionName = name;
    }),
    getSessionName: vi.fn(() => sessionName),
    getCommands: vi.fn(() => slashCommands),
    getSettings: vi.fn(() => piSettings),
    registerMessageRenderer: vi.fn((customType: string, renderer: unknown) => {
      renderers.set(`message:${customType}`, renderer);
    }),
    registerEntryRenderer: vi.fn((customType: string, renderer: unknown) => {
      renderers.set(`entry:${customType}`, renderer);
    }),
    setModel: vi.fn(async (model: any) => model.available !== false),
    sendMessage: vi.fn((message: unknown, options: unknown) => {
      sentMessages.push({ message, options });
    }),
    sendUserMessage: vi.fn((content: string, options: unknown) => {
      sentUserMessages.push({ content, options });
    }),
    setActiveTools,
    getAllTools,
    getActiveTools,
    getPendingNamespaces,
    appendUsage,
    // Mocks give only the fields a test needs; Pi's result always says whether it stopped the command.
    exec: async (...args: any[]) => ({
      killed: false,
      truncated: false,
      ...(await execMock(...args)),
    }),
  };
  pit(pi as any);
}

export async function cleanupHarness(): Promise<void> {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
}
