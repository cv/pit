/**
 * Shared TypeScript 7 native compiler API client. One lazy `tsc` worker serves AST parsing,
 * transpilation, and incremental snapshot validation, and closes cleanly on session shutdown.
 */
import type { ScriptKind, SourceFile } from "typescript/ast";
import { API } from "typescript/sync";

let sharedApi: API | undefined;
const closeListeners = new Set<() => void>();

/** Returns the shared TypeScript 7 sync API client, starting it on first use. */
export function getTypeScriptApi(): API {
  sharedApi ??= new API();
  return sharedApi;
}

/** Registers a cleanup hook that runs before the shared API closes (for cached snapshots). */
export function onTypeScriptApiClose(listener: () => void): void {
  closeListeners.add(listener);
}

/** Disposes cached compiler state and closes the native TypeScript 7 worker if started. */
export function closeTypeScriptApi(): void {
  for (const listener of closeListeners) {
    try {
      listener();
    } catch {
      // Best-effort disposal of derived snapshots before closing the client.
    }
  }
  const current = sharedApi;
  sharedApi = undefined;
  current?.close();
}

/**
 * Parses `sourceText` into a TypeScript 7 `SourceFile`, passes it to `visit`, and always releases
 * the remote source-file lease before returning.
 */
export function withSourceFile<T>(
  fileName: string,
  sourceText: string,
  visit: (sourceFile: SourceFile) => T,
  scriptKind?: ScriptKind,
): T {
  const retained = getTypeScriptApi().createSourceFile(
    fileName,
    sourceText,
    scriptKind === undefined ? undefined : { scriptKind },
  );
  try {
    return visit(retained.sourceFile);
  } finally {
    retained.dispose();
  }
}
