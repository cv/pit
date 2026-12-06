import { visibleWidth } from "@earendil-works/pi-tui";

import { parseProcessResult } from "../process/results.js";
import { sanitizeTerminalText } from "../shared/text-sanitization.js";
import { plural } from "./shared.js";
import type { RenderedResultValue } from "./types.js";

/** Only complete, small scalar values qualify; expansion always retains the original. */
function inlineValue(value: unknown): string | undefined {
  if (!["string", "number", "boolean"].includes(typeof value)) return;
  if (typeof value === "string" && (value.length > 120 || /[\r\n\t]/.test(value))) return;
  if (typeof value === "number" && !Number.isFinite(value)) return;
  const text = sanitizeTerminalText(JSON.stringify(value));
  return visibleWidth(text) <= 60 ? text : undefined;
}

const STRUCTURED_VERBS: Readonly<Record<string, string>> = {
  read: "Read",
  reads: "Read",
  search: "Found",
  edit: "Edit",
  shell: "Command",
  git: "Git",
  npm: "npm",
  gh: "GitHub",
  list: "Listed",
  glob: "Listed",
  http: "Received",
  batch: "Batch",
  stat: "Stat",
  compound: "Returned",
  staged: "Staged",
  context: "Context:",
};

function describeStructuredResult(
  value: unknown,
  structured: RenderedResultValue,
  expanded: boolean,
): string {
  let summary = structured.summary ? ` ${structured.summary}` : "";
  const process = !expanded && structured.kind === "shell" ? parseProcessResult(value) : undefined;
  if (process && !process.truncated && !process.stderr && process.stdout) {
    const preview = inlineValue(process.stdout.replace(/\r?\n$/, ""));
    if (preview !== undefined) summary += ` · stdout: ${preview}`;
  }
  return `${STRUCTURED_VERBS[structured.kind] ?? "Returned"}${summary}`;
}

function describeObjectResult(value: object): string {
  const keys = Object.keys(value);
  const names = keys.slice(0, 3).join(", ");
  // The call completed, but its domain outcome may be pending or failed; show it (#390).
  const outcome = Object.hasOwn(value, "outcome")
    ? (value as { outcome: unknown }).outcome
    : undefined;
  const preview = typeof outcome === "string" ? inlineValue(outcome) : undefined;
  return `Returned ${plural(keys.length, "field")}${names ? `: ${names}` : ""}${preview === undefined ? "" : ` · outcome: ${preview}`}`;
}

export function describeResult(
  value: unknown,
  structured: RenderedResultValue | undefined,
  options: { unretained: boolean; fallback: string; expanded: boolean },
): string {
  const { unretained, fallback, expanded } = options;
  // Only the model-visible text survived; there is no value to describe.
  if (unretained) return "Truncated output";
  if (structured) return describeStructuredResult(value, structured, expanded);
  if (value === undefined) return fallback ? "Returned text" : "No returned value";
  if (value === null) return "Returned null";
  if (Array.isArray(value)) return `Returned ${plural(value.length, "item")}`;
  if (typeof value === "object") return describeObjectResult(value);
  const preview = expanded ? undefined : inlineValue(value);
  return `Returned ${typeof value}${preview === undefined ? "" : `: ${preview}`}`;
}
