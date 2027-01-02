import { describe, expect, it } from "bun:test";
import { RoleResolutionError } from "../src/types.js";
import { resolveWorkerTools, type WorkerRule, workerRules } from "../src/workerTools.js";
import { effectOf, GENERAL_RULES, offersTool } from "./_fixtures/permissions.js";

describe("resolveWorkerTools [Unit]", () => {
  describe("Scenario: no workerTools option", () => {
    it("Given options is empty When resolveWorkerTools is called Then returns the default read-only allowlist with explicit denies", () => {
      const result = resolveWorkerTools({});
      expect(result).toEqual({
        "*": false,
        read: true,
        glob: true,
        grep: true,
        bash: false,
        write: false,
        edit: false,
        webfetch: false,
        patch: false,
        todowrite: false,
        moa_fusion: false,
      });
    });

    it("Given options.workerTools is undefined When resolveWorkerTools is called Then returns the defaults", () => {
      const result = resolveWorkerTools({ workerTools: undefined });
      expect(result.read).toBe(true);
      expect(result.glob).toBe(true);
      expect(result.grep).toBe(true);
      expect(result.bash).toBe(false);
      expect(result.moa_fusion).toBe(false);
    });
  });

  describe("Scenario: empty allowlist", () => {
    it("Given options.workerTools=[] When resolveWorkerTools is called Then every tool is off (pure LLM-only mode)", () => {
      const result = resolveWorkerTools({ workerTools: [] });
      expect(result["*"]).toBe(false);
      expect(Object.values(result)).not.toContain(true);
    });
  });

  describe("Scenario: explicit allowlist", () => {
    it("Given options.workerTools=['read','glob','grep'] When resolveWorkerTools is called Then returns those tools true and dangerous tools false", () => {
      const result = resolveWorkerTools({ workerTools: ["read", "glob", "grep"] });
      expect(result).toEqual({
        "*": false,
        read: true,
        glob: true,
        grep: true,
        bash: false,
        write: false,
        edit: false,
        webfetch: false,
        patch: false,
        todowrite: false,
        moa_fusion: false,
      });
    });

    it("Given options.workerTools adds a non-default tool (knot) When resolveWorkerTools is called Then that tool is true and the dangerous default denies still apply", () => {
      const result = resolveWorkerTools({
        workerTools: ["read", "glob", "grep", "knot-mcp_search_hybrid_context"],
      });
      expect(result["knot-mcp_search_hybrid_context"]).toBe(true);
      expect(result.read).toBe(true);
      expect(result.bash).toBe(false);
      expect(result.moa_fusion).toBe(false);
    });

    it("Given options.workerTools includes bash When resolveWorkerTools is called Then bash is allowed (user opted in) but other dangerous tools stay false", () => {
      const result = resolveWorkerTools({ workerTools: ["read", "bash"] });
      expect(result.read).toBe(true);
      expect(result.bash).toBe(true);
      expect(result.write).toBe(false);
      expect(result.edit).toBe(false);
      expect(result.moa_fusion).toBe(false);
    });

    it("Given any allowlist When resolveWorkerTools is called Then the deny of everything else is the first key, so the listed tools win over it", () => {
      for (const workerTools of [undefined, [], ["read"], ["knot-mcp_*"]]) {
        expect(Object.keys(resolveWorkerTools({ workerTools }))[0]).toBe("*");
      }
    });

    it("Given options.workerTools=['*'] When resolveWorkerTools is called Then the side-effect tools stay false because they are not listed by name", () => {
      const result = resolveWorkerTools({ workerTools: ["*"] });
      expect(result["*"]).toBe(true);
      expect(result.bash).toBe(false);
      expect(result.edit).toBe(false);
      expect(result.moa_fusion).toBe(false);
    });
  });

  describe("Scenario: recursion guard", () => {
    it("Given options.workerTools includes moa_fusion When resolveWorkerTools is called Then moa_fusion is forced false", () => {
      const result = resolveWorkerTools({ workerTools: ["read", "moa_fusion"] });
      expect(result.moa_fusion).toBe(false);
    });
  });

  describe("Scenario: invalid input", () => {
    it("Given options.workerTools is a string When resolveWorkerTools is called Then throws INVALID_WORKER_TOOLS", () => {
      let err: unknown;
      try {
        resolveWorkerTools({ workerTools: "read,glob" });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(RoleResolutionError);
      expect((err as RoleResolutionError).code).toBe("INVALID_WORKER_TOOLS");
    });

    it("Given options.workerTools contains non-strings When resolveWorkerTools is called Then throws INVALID_WORKER_TOOLS", () => {
      let err: unknown;
      try {
        resolveWorkerTools({ workerTools: ["read", 42, true] });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(RoleResolutionError);
      expect((err as RoleResolutionError).code).toBe("INVALID_WORKER_TOOLS");
    });

    it("Given options.workerTools contains empty strings When resolveWorkerTools is called Then throws INVALID_WORKER_TOOLS", () => {
      let err: unknown;
      try {
        resolveWorkerTools({ workerTools: ["read", "   "] });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(RoleResolutionError);
      expect((err as RoleResolutionError).code).toBe("INVALID_WORKER_TOOLS");
    });
  });
});

describe("workerRules [Unit]", () => {
  const rule = (tool: string, resource: string, effect: WorkerRule["effect"]): WorkerRule => ({
    tool,
    resource,
    effect,
  });
  const rulesFor = (workerTools: string[], ...agentRules: WorkerRule[]) =>
    workerRules(resolveWorkerTools({ workerTools }), [...GENERAL_RULES, ...agentRules], {
      aliases: new Map([["write", "edit"]]),
      explicit: new Set(["publish"]),
    });

  it("Given a tool whose permission is that of another When called Then allows that permission", () => {
    expect(offersTool(rulesFor(["write"]), "edit")).toBe(true);
  });

  it("Given moa_fusion in the list, by name or wildcard When called Then it is still denied", () => {
    expect(offersTool(rulesFor(["moa_fusion", "moa_*"]), "moa_fusion")).toBe(false);
  });

  it("Given ['*'] When called Then the tools with side effects stay denied because they are not listed by name", () => {
    const rules = rulesFor(["*"]);
    expect(offersTool(rules, "knot_search")).toBe(true);
    expect(effectOf(rules, "read", ".env")).toBe("ask");
    for (const tool of ["bash", "edit", "webfetch", "question"])
      expect(offersTool(rules, tool)).toBe(false);
  });

  it("Given a listed wildcard When called Then the agent's rules for one of its tools still apply", () => {
    const rules = rulesFor(
      ["knot_*"],
      rule("knot_delete", "*", "deny"),
      rule("knot_update", "*", "ask"),
    );
    expect(effectOf(rules, "knot_search")).toBe("allow");
    expect(effectOf(rules, "knot_update")).toBe("ask");
    expect(offersTool(rules, "knot_delete")).toBe(false);
    expect(offersTool(rules, "read")).toBe(false);
  });

  it("Given a rule for every tool on some resources When called Then it does not make opencode offer the tools that are not listed", () => {
    const rules = rulesFor(["read"], rule("*", "secrets/*", "deny"));
    expect(effectOf(rules, "read", "secrets/key")).toBe("deny");
    expect(offersTool(rules, "bash")).toBe(false);
  });

  it("Given no rule for a listed tool When called Then it asks, like opencode", () => {
    const rules = workerRules(resolveWorkerTools({}), [], { aliases: new Map() });
    expect(effectOf(rules, "read")).toBe("ask");
    expect(effectOf(rules, "external_directory")).toBe("ask");
    expect(offersTool(rules, "bash")).toBe(false);
  });

  it("Given a listed tool that only a rule with its name grants When called Then an allow for every tool does not grant it", () => {
    expect(effectOf(rulesFor(["publish"]), "publish")).toBe("ask");
    expect(effectOf(rulesFor(["publish"], rule("publish", "*", "allow")), "publish")).toBe("allow");
    const denied = [rule("publish", "*", "deny"), rule("*", "*", "allow")];
    expect(effectOf(rulesFor(["publish", "read"], ...denied), "publish")).toBe("deny");
  });

  describe("Scenario: a wildcard of the agent and one of the list that only share some tools", () => {
    it("Given the agent restricts its own When called Then the shared tools are denied, unless they are listed by name", () => {
      for (const effect of ["deny", "ask"] as const) {
        const restricted = rule("*_delete", "*", effect);
        const rules = rulesFor(["knot_*"], restricted);
        expect(effectOf(rules, "knot_search")).toBe("allow");
        expect(offersTool(rules, "knot_delete")).toBe(false);
        expect(offersTool(rules, "github_delete")).toBe(false);
        expect(effectOf(rulesFor(["knot_*", "knot_delete"], restricted), "knot_delete")).toBe(
          effect,
        );
      }
    });

    it("Given the agent only allows its own When called Then nothing else is allowed", () => {
      for (const allowed of ["*_search", "knot_?"]) {
        const rules = rulesFor(["knot_*"], rule("*", "*", "deny"), rule(allowed, "*", "allow"));
        expect(offersTool(rules, "knot_delete")).toBe(false);
        expect(offersTool(rules, "github_search")).toBe(false);
      }
    });

    it("Given the agent restricts some resources When called Then the tools listed by name keep the others", () => {
      const rules = rulesFor(["read", "knot_*"], rule("re*", "secrets/*", "ask"));
      expect(effectOf(rules, "read", "src/a.ts")).toBe("allow");
      expect(effectOf(rules, "read", "secrets/key")).toBe("ask");
    });

    it("Given two listed wildcards and a rule for one of them When called Then the other does not affect it", () => {
      const rules = rulesFor(["knot_*", "github_*"], rule("github_*", "*", "ask"));
      expect(effectOf(rules, "github_search")).toBe("ask");
      expect(effectOf(rules, "knot_search")).toBe("allow");
    });
  });
});
