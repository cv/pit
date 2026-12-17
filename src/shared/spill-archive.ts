import { constants, existsSync } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const CREATE_SAFE_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

function sanitizeSegment(segment: string): string {
  return segment.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "session";
}

/**
 * Resolves a session-scoped archive path for truncated results, next to the active session file
 * when available, or under the temporary directory for in-memory / `--no-session` runs.
 */
export function spillArchivePath(input: {
  readonly sessionFile?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly fileName: string;
  /** When true, only uses the session directory if `sessionFile` actually exists on disk. */
  readonly requireExistingSessionFile?: boolean;
}): string {
  const safeName = sanitizeSegment(input.fileName);
  const useSessionDir =
    Boolean(input.sessionFile && input.sessionId) &&
    (!input.requireExistingSessionFile || existsSync(input.sessionFile as string));
  if (useSessionDir && input.sessionFile && input.sessionId) {
    return join(
      dirname(input.sessionFile),
      "pit-spills",
      sanitizeSegment(input.sessionId),
      safeName,
    );
  }
  return join(tmpdir(), safeName);
}

/**
 * Writes a spill archive safely: verifies the target directory is not a symlink and uses
 * `O_EXCL | O_NOFOLLOW` `0o600` file creation so an attacker cannot pre-link a symlink target.
 */
export async function writeSpillArchive(
  filePath: string,
  value: unknown,
  options: { readonly createDir?: boolean } = {},
): Promise<string | undefined> {
  try {
    const dir = dirname(filePath);
    if (options.createDir !== false) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    const stats = await lstat(dir);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return undefined;
    const handle = await open(filePath, CREATE_SAFE_FLAGS, 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    } finally {
      await handle.close();
    }
    return filePath;
  } catch {
    return undefined;
  }
}
