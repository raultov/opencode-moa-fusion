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

/**
 * A permission rule of opencode, with the same field names for both generations. The last rule
 * that matches wins.
 */
export type WorkerRule = { tool: string; resource: string; effect: "allow" | "ask" | "deny" };

const deny = (tool: string): WorkerRule => ({ tool, resource: "*", effect: "deny" });

/** Whether `pattern` matches `tool` or, if this is another pattern, all that it matches. */
function covers(pattern: string, tool: string): boolean {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", "[^*]");
  return new RegExp(`^${source}$`, process.platform === "win32" ? "si" : "s").test(tool);
}

/** What differs between the generations of opencode when a rule is about a tool. */
export type PermissionNames = {
  /** Tools with another name, or whose permission is that of another tool. */
  aliases: ReadonlyMap<string, string>;
  /** Tools that an allow rule only grants if it names them, instead of matching them by wildcard. */
  explicit?: ReadonlySet<string>;
};

/**
 * The part of an inherited rule that applies to the listed tools.
 *
 * A wildcard of the rule and one of the list can share only some tools, as `*_delete` and `knot_*`
 * do, and no pattern says which ones. A rule that restricts its tools then denies all of them.
 */
function narrow(
  rule: WorkerRule,
  listed: readonly string[],
  explicit: ReadonlySet<string>,
): WorkerRule[] {
  const isWildcard = (tool: string) => /[*?]/.test(tool);
  const isPartial = (tool: string) =>
    isWildcard(tool) && !covers(rule.tool, tool) && !covers(tool, rule.tool);
  const grants = (tool: string) => rule.tool === tool || !explicit.has(tool);
  return [
    ...(rule.effect !== "allow" && isWildcard(rule.tool) && listed.some(isPartial)
      ? [{ ...rule, effect: "deny" as const }]
      : []),
    ...listed.flatMap((tool) => {
      if (covers(rule.tool, tool))
        return rule.effect !== "allow" || grants(tool) ? [{ ...rule, tool }] : [];
      return covers(tool, rule.tool) ? [rule] : [];
    }),
  ];
}

/**
 * Turn the map of `resolveWorkerTools` into the rules that opencode enforces in the worker's
 * session.
 *
 * `inherited` are the rules the worker would have without them: those of its agent and of the
 * calling session. They are repeated for the listed tools only, instead of allowing these
 * outright, because they can be narrower: by default, reading a `.env` asks first.
 * `external_directory` is not a tool, but decides which directories outside the project the listed
 * ones can reach.
 */
export function workerRules(
  tools: Record<string, boolean>,
  inherited: readonly WorkerRule[],
  { aliases, explicit = new Set() }: PermissionNames,
): WorkerRule[] {
  const named = (enabled: boolean) =>
    Object.keys(tools)
      .filter((name) => tools[name] === enabled)
      .map((name) => aliases.get(name) ?? name);
  const listed = new Set(named(true));
  const unlisted = new Set(named(false).filter((tool) => tool !== "*" && !listed.has(tool)));
  const inherits = [...listed, "external_directory"];

  return [
    deny("*"),
    // What opencode does if no rule decides
    ...inherits.map((tool): WorkerRule => ({ tool, resource: "*", effect: "ask" })),
    ...inherited.flatMap((rule) => narrow(rule, inherits, explicit)),
    // After the inherited ones, because a wildcard of the list can match these too
    ...[...unlisted].map(deny),
    deny("moa_fusion"),
  ];
}
