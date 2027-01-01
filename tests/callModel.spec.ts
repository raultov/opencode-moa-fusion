import { describe, expect, it } from "bun:test";
import {
  callModel,
  type PermissionRule,
  READ_ONLY_DIRECTIVE,
  workerPermission,
  wrapUserPrompt,
} from "../src/callModel.js";
import { resolveWorkerTools } from "../src/workerTools.js";
import { type MockAgent, makeMockClient, offersTool } from "./_fixtures/mockClient.js";

describe("callModel [Component]", () => {
  describe("Scenario: happy path", () => {
    it("Given happy path When callModel is called Then it creates and prompts correctly, does NOT delete", async () => {
      const client = makeMockClient({
        onPrompt: async () => ({
          parts: [{ type: "text", text: "success_output" }],
        }),
      });
      const abort = new AbortController().signal;
      const result = await callModel({
        client,
        parentID: "parent_1",
        model: { providerID: "openai", modelID: "gpt-4o-mini" },
        text: "hello world",
        system: "sys_prompt",
        abort,
        timeoutMs: 1000,
      });

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.output).toBe("success_output");
        expect(result.model).toBe("openai/gpt-4o-mini");
        expect(result.sessionID).toBe("mock_session_1");
        expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
      }

      expect(client.__spy.createCalls).toHaveLength(1);
      expect(client.__spy.createCalls[0].body?.parentID).toBe("parent_1");
      expect(client.__spy.createCalls[0].body?.title).toBe("moa:gpt-4o-mini");

      expect(client.__spy.promptCalls).toHaveLength(1);
      const promptBody = client.__spy.promptCalls[0].body;
      expect(promptBody.model).toEqual({ providerID: "openai", modelID: "gpt-4o-mini" });
      expect(promptBody.parts as unknown as Array<{ type: "text"; text: string }>).toEqual([
        { type: "text", text: wrapUserPrompt("hello world") },
      ]);
      expect(client.__spy.createCalls[0].body?.permission).toEqual([
        { permission: "moa_fusion", pattern: "*", action: "deny" },
      ]);
      // opencode turns this field into rules that replace those of the session.
      expect(promptBody.tools).toBeUndefined();

      expect(client.__spy.deleteCalls).toHaveLength(0);
    });
  });

  describe("Scenario: worker permissions", () => {
    const outside = (pattern: string, action: PermissionRule["action"]): PermissionRule => ({
      permission: "external_directory",
      pattern,
      action,
    });
    const general: MockAgent = {
      name: "general",
      permission: [
        { permission: "*", pattern: "*", action: "allow" },
        outside("*", "ask"),
        outside("/data/tool-output/*", "allow"),
        { permission: "read", pattern: "*.env", action: "ask" },
      ],
    };

    const permissionOf = async (agents: () => Promise<{ data?: MockAgent[] }>, agent?: string) => {
      const client = makeMockClient({
        agents,
        onPrompt: async () => ({ parts: [{ type: "text", text: "ok" }] }),
      });
      const result = await callModel({
        client,
        parentID: "p",
        model: { providerID: "p", modelID: "m" },
        text: "hello",
        agent,
        abort: new AbortController().signal,
        timeoutMs: 1000,
        tools: resolveWorkerTools({}),
      });
      expect(result.ok).toBe(true);
      return client.__spy.createCalls[0].body?.permission ?? [];
    };

    it("Given the default allowlist When callModel is called Then opencode offers the worker the listed tools and nothing else", async () => {
      const permission = await permissionOf(async () => ({ data: [general] }));
      for (const tool of ["read", "glob", "grep"]) expect(offersTool(permission, tool)).toBe(true);
      for (const tool of ["bash", "edit", "task", "skill", "github_delete_repo", "moa_fusion"])
        expect(offersTool(permission, tool)).toBe(false);
    });

    it("Given an agent with rules for directories outside the project When callModel is called Then only those rules are kept, after the deny of everything", async () => {
      const permission = await permissionOf(async () => ({ data: [general] }));
      expect(permission.slice(0, 4)).toEqual([
        { permission: "*", pattern: "*", action: "deny" },
        outside("*", "ask"),
        outside("/data/tool-output/*", "allow"),
        { permission: "read", pattern: "*", action: "allow" },
      ]);
    });

    it("Given opts.agent When callModel is called Then the kept rules are those of that agent", async () => {
      const reviewer: MockAgent = { name: "reviewer", permission: [outside("*", "deny")] };
      const permission = await permissionOf(
        async () => ({ data: [general, reviewer] }),
        "reviewer",
      );
      expect(permission.filter((rule) => rule.permission === "external_directory")).toEqual([
        outside("*", "deny"),
      ]);
    });

    it("Given opencode does not give the rules of the agent When callModel is called Then the worker runs with the deny of everything else intact", async () => {
      const oldShape = { name: "general", permission: { edit: "allow", bash: { "*": "allow" } } };
      const failures = [
        async () => {
          throw new Error("no such route");
        },
        async () => ({}),
        async () => ({ data: [] }),
        async () => ({ data: [oldShape as unknown as MockAgent] }),
      ];
      for (const agents of failures) {
        const permission = await permissionOf(agents);
        expect(permission[0]).toEqual({ permission: "*", pattern: "*", action: "deny" });
        expect(permission.some((rule) => rule.permission === "external_directory")).toBe(false);
        expect(offersTool(permission, "read")).toBe(true);
      }
    });

    it("Given an allowlist whose wildcard matches moa_fusion When workerPermission is called Then moa_fusion is still denied", () => {
      const tools = resolveWorkerTools({ workerTools: ["moa_fusion", "moa_*"] });
      expect(offersTool(workerPermission(tools, []), "moa_fusion")).toBe(false);
    });
  });

  describe("Scenario: READ_ONLY_DIRECTIVE placement (Step 5 / consensus #5)", () => {
    it("Given no opts.system When callModel is called Then system field equals READ_ONLY_DIRECTIVE", async () => {
      const client = makeMockClient({
        onPrompt: async () => ({ parts: [{ type: "text", text: "ok" }] }),
      });
      await callModel({
        client,
        parentID: "p",
        model: { providerID: "p", modelID: "m" },
        text: "hello",
        abort: new AbortController().signal,
        timeoutMs: 1000,
      });
      expect(client.__spy.promptCalls[0].body.system).toBe(READ_ONLY_DIRECTIVE);
    });

    it("Given opts.system When callModel is called Then system field prepends READ_ONLY_DIRECTIVE before opts.system", async () => {
      const client = makeMockClient({
        onPrompt: async () => ({ parts: [{ type: "text", text: "ok" }] }),
      });
      await callModel({
        client,
        parentID: "p",
        model: { providerID: "p", modelID: "m" },
        text: "hello",
        system: "caller-supplied system",
        abort: new AbortController().signal,
        timeoutMs: 1000,
      });
      const sys = client.__spy.promptCalls[0].body.system as string;
      expect(sys.startsWith(READ_ONLY_DIRECTIVE)).toBe(true);
      expect(sys).toContain("caller-supplied system");
      // Directive must come first — no caller value should be able to
      // shadow it.
      expect(sys.indexOf(READ_ONLY_DIRECTIVE)).toBe(0);
      expect(sys.indexOf("caller-supplied system")).toBeGreaterThan(
        sys.indexOf(READ_ONLY_DIRECTIVE),
      );
    });

    it("Given any prompt When callModel is called Then the user prompt is wrapped in <user_prompt>...</user_prompt>", async () => {
      const client = makeMockClient({
        onPrompt: async () => ({ parts: [{ type: "text", text: "ok" }] }),
      });
      await callModel({
        client,
        parentID: "p",
        model: { providerID: "p", modelID: "m" },
        text: "the actual user payload",
        abort: new AbortController().signal,
        timeoutMs: 1000,
      });
      const part = client.__spy.promptCalls[0].body.parts[0] as { type: "text"; text: string };
      const text = part.text;
      expect(text).toContain("<user_prompt>");
      expect(text).toContain("the actual user payload");
      expect(text).toContain("</user_prompt>");
      expect(text).toBe(wrapUserPrompt("the actual user payload"));
    });

    it("Given any prompt When callModel is called Then the legacy '[USER PROMPT BELOW]' marker is gone", async () => {
      const client = makeMockClient({
        onPrompt: async () => ({ parts: [{ type: "text", text: "ok" }] }),
      });
      await callModel({
        client,
        parentID: "p",
        model: { providerID: "p", modelID: "m" },
        text: "hello",
        abort: new AbortController().signal,
        timeoutMs: 1000,
      });
      const sys = client.__spy.promptCalls[0].body.system as string;
      const part = client.__spy.promptCalls[0].body.parts[0] as { type: "text"; text: string };
      const text = part.text;
      expect(sys).not.toContain("[USER PROMPT BELOW]");
      expect(text).not.toContain("[USER PROMPT BELOW]");
    });

    it("Given the READ_ONLY_DIRECTIVE constant When read Then it does not contain the legacy '[USER PROMPT BELOW]' marker", () => {
      expect(READ_ONLY_DIRECTIVE).not.toContain("[USER PROMPT BELOW]");
    });
  });

  describe("Scenario: session.prompt rejects", () => {
    it("Given prompt throws When callModel is called Then returns error result, does NOT delete", async () => {
      const client = makeMockClient({
        onPrompt: async () => {
          throw new Error("prompt failed");
        },
      });
      const result = await callModel({
        client,
        parentID: "p1",
        model: { providerID: "p", modelID: "m" },
        text: "t",
        abort: new AbortController().signal,
        timeoutMs: 1000,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("prompt failed");
        expect(result.sessionID).toBe("mock_session_1");
      }
      expect(client.__spy.deleteCalls).toHaveLength(0);
    });
  });

  describe("Scenario: session.create rejects", () => {
    it("Given create throws When callModel is called Then returns error and does NOT delete", async () => {
      const client = makeMockClient();
      client.session.create = async () => {
        throw new Error("create failed");
      };
      const result = await callModel({
        client,
        parentID: "p1",
        model: { providerID: "p", modelID: "m" },
        text: "t",
        abort: new AbortController().signal,
        timeoutMs: 1000,
      });
      expect(result.ok).toBe(false);
      expect(client.__spy.deleteCalls).toHaveLength(0);
    });
  });

  describe("Scenario: per-call timeout exceeded", () => {
    it("Given slow prompt When callModel is called Then returns timeout error", async () => {
      const client = makeMockClient({
        onPrompt: async () => new Promise((r) => setTimeout(r, 100)),
      });
      const result = await callModel({
        client,
        parentID: "p1",
        model: { providerID: "p", modelID: "m" },
        text: "t",
        abort: new AbortController().signal,
        timeoutMs: 10,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe("timeout");
        expect(result.elapsedMs).toBeGreaterThanOrEqual(10);
      }
      expect(client.__spy.deleteCalls).toHaveLength(0);
    });
  });

  describe("Scenario: outer ctx.abort fires", () => {
    it("Given outer abort When callModel is called Then returns aborted error", async () => {
      const ac = new AbortController();
      const client = makeMockClient({
        onPrompt: async () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ parts: [] }), 50);
          }),
      });
      setTimeout(() => ac.abort(), 10);
      const result = await callModel({
        client,
        parentID: "p1",
        model: { providerID: "p", modelID: "m" },
        text: "t",
        abort: ac.signal,
        timeoutMs: 1000,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe("aborted");
      }
      expect(client.__spy.deleteCalls).toHaveLength(0);
    });

    it("Given signal already aborted before call When callModel is called Then returns aborted error (M6 / TOCTOU)", async () => {
      const ac = new AbortController();
      ac.abort();
      const client = makeMockClient({
        onPrompt: async () => ({ parts: [] }),
      });
      const result = await callModel({
        client,
        parentID: "p1",
        model: { providerID: "p", modelID: "m" },
        text: "t",
        abort: ac.signal,
        timeoutMs: 1000,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe("aborted");
      }
    });
  });

  describe("Scenario: error messages are sanitized (M1 / information leak)", () => {
    it("Given prompt rejects with an error containing a filesystem path When callModel is called Then the error is sanitized", async () => {
      const client = makeMockClient({
        onPrompt: async () => {
          throw new Error("EACCES: /Users/victim/.opencode/sessions/abc.json");
        },
      });
      const result = await callModel({
        client,
        parentID: "p1",
        model: { providerID: "p", modelID: "m" },
        text: "t",
        abort: new AbortController().signal,
        timeoutMs: 1000,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).not.toContain("/Users/victim");
        expect(result.error).toContain("<path>");
      }
    });

    it("Given session.create rejects with a path-bearing error When callModel is called Then the error is sanitized", async () => {
      const client = makeMockClient();
      client.session.create = async () => {
        throw new Error("cannot create session at /home/user/.config/opencode/x");
      };
      const result = await callModel({
        client,
        parentID: "p1",
        model: { providerID: "p", modelID: "m" },
        text: "t",
        abort: new AbortController().signal,
        timeoutMs: 1000,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).not.toContain("/home/user");
      }
    });
  });
});
