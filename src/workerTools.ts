import { RoleResolutionError } from "./types.js";

export type OptionsLike = { workerTools?: unknown };

const DANGEROUS_TOOLS = ["bash", "write", "edit", "webfetch", "patch", "todowrite"] as const;

export const DEFAULT_WORKER_TOOLS: ReadonlyArray<string> = ["read", "glob", "grep"];

/**
 * Resolve the worker tool allowlist into a map of tool names, where the last
 * key that matches a tool decides:
 *
 * - `"*": false` comes first, so a tool that is not listed is off. opencode
 *   offers a worker everything its agent has, including the tools of MCP
 *   servers, whose names cannot be known here.
 * - Every listed tool is `true`: the default read-only set (`read`, `glob`,
 *   `grep`) when `options.workerTools` is absent, and none when it is `[]`
 *   (pure LLM-only mode).
 * - Every well-known side-effect tool that is not listed is `false`, even if
 *   the list has a wildcard.
 * - `moa_fusion: false` (recursion guard).
 *
 * Throws `RoleResolutionError` with code `INVALID_WORKER_TOOLS` if the option
 * is present but is not an array of non-empty strings.
 */
export function resolveWorkerTools(options: OptionsLike): Record<string, boolean> {
  const raw = options.workerTools === undefined ? DEFAULT_WORKER_TOOLS : options.workerTools;

  if (!Array.isArray(raw)) {
    throw new RoleResolutionError(
      "INVALID_WORKER_TOOLS",
      'moa_fusion: `workerTools` must be an array of tool name strings (e.g. ["read", "glob", "grep"]).',
    );
  }

  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new RoleResolutionError(
        "INVALID_WORKER_TOOLS",
        "moa_fusion: every entry in `workerTools` must be a non-empty string (tool name).",
      );
    }
  }

  const result: Record<string, boolean> = { "*": false };
  for (const name of raw) {
    result[name] = true;
  }
  for (const dangerous of DANGEROUS_TOOLS) {
    if (!(dangerous in result)) {
      result[dangerous] = false;
    }
  }
  result.moa_fusion = false;
  return result;
}
