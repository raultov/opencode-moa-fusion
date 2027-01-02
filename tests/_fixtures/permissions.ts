import type { PermissionRule } from "../../src/callModel.js";
import type { PermissionRuleV2 } from "../../src/callModelV2.js";
import type { WorkerRule } from "../../src/workerTools.js";

type Rules = readonly (PermissionRule | PermissionRuleV2 | WorkerRule)[];

const normalize = (rules: Rules): WorkerRule[] =>
  rules.map((rule) => {
    if ("tool" in rule) return rule;
    if ("permission" in rule)
      return { tool: rule.permission, resource: rule.pattern, effect: rule.action };
    return { tool: rule.action, resource: rule.resource, effect: rule.effect };
  });

const matches = (pattern: string, value: string) =>
  new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replaceAll("*", ".*")
      .replaceAll("?", ".")}$`,
  ).test(value);

/** What opencode does with a call: the last rule that matches its tool and resource decides. */
export function effectOf(rules: Rules, tool: string, resource = "*") {
  const last = normalize(rules)
    .filter((rule) => matches(rule.tool, tool) && matches(rule.resource, resource))
    .at(-1);
  return last?.effect ?? "ask";
}

/**
 * Whether opencode offers a tool to a session with these rules. This is the check of V1 and of V2
 * 2.0.26, the strictest ones on the order of the rules: only the last one that matches the tool
 * counts, and it has to deny every resource.
 */
export function offersTool(rules: Rules = [], tool: string): boolean {
  const last = normalize(rules)
    .filter((rule) => matches(rule.tool, tool))
    .at(-1);
  return !(last?.resource === "*" && last.effect === "deny");
}

const rule = (tool: string, resource: string, effect: WorkerRule["effect"]): WorkerRule => ({
  tool,
  resource,
  effect,
});

/** Rules of the builtin `general` agent that both generations of opencode have in common. */
export const GENERAL_RULES: readonly WorkerRule[] = [
  rule("*", "*", "allow"),
  rule("question", "*", "deny"),
  rule("read", "*.env", "ask"),
  rule("read", "*.env.*", "ask"),
  rule("read", "*.env.example", "allow"),
];

/** Those of opencode V1 1.19.6. */
export const GENERAL_RULES_V1: readonly PermissionRule[] = [
  ...GENERAL_RULES,
  rule("external_directory", "*", "ask"),
  rule("external_directory", "/data/tool-output/*", "allow"),
  rule("todowrite", "*", "deny"),
].map(({ tool, resource, effect }) => ({ permission: tool, pattern: resource, action: effect }));

/** Those of opencode V2 2.7.0. */
export const GENERAL_RULES_V2: readonly PermissionRuleV2[] = GENERAL_RULES.map(
  ({ tool, resource, effect }) => ({ action: tool, resource, effect }),
);
