import { describe, expect, it } from "bun:test";
import type { Part } from "@opencode-ai/sdk";
import {
  callModel,
  type PermissionRule,
  READ_ONLY_DIRECTIVE,
  wrapUserPrompt,
} from "../src/callModel.js";
import { resolveWorkerTools } from "../src/workerTools.js";
import { type MockPromptData, makeMockClient } from "./_fixtures/mockClient.js";
import { effectOf, GENERAL_RULES_V1, offersTool } from "./_fixtures/permissions.js";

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
      expect(client.__spy.createCalls[0].body?.permission?.[0]).toEqual({
        permission: "*",
        pattern: "*",
        action: "deny",
      });
      // opencode turns this field into rules that replace those of the session.
      expect(promptBody.tools).toBeUndefined();

      expect(client.__spy.abortCalls).toHaveLength(0);
      expect(client.__spy.deleteCalls).toHaveLength(0);
    });
  });

  describe("Scenario: worker permissions", () => {
    const rule = (
      permission: string,
      pattern: string,
      action: PermissionRule["action"],
    ): PermissionRule => ({ permission, pattern, action });

    /** Rules of the session created for a worker with this `workerTools` option. */
    const permissionOf = async (
      workerTools?: string[],
      over: { agentRules?: PermissionRule[]; sessionRules?: PermissionRule[] } = {},
    ) => {
      const { agentRules, sessionRules } = over;
      const client = makeMockClient({
        ...(agentRules && {
          agents: async () => ({
            data: [
              { name: "general", permission: [] },
              { name: "custom", permission: [...GENERAL_RULES_V1, ...agentRules] },
            ],
          }),
        }),
        parent: async () => ({ data: { permission: sessionRules } }),
        onPrompt: async () => ({ parts: [{ type: "text", text: "ok" }] }),
      });
      const result = await callModel({
        client,
        parentID: "p",
        model: { providerID: "p", modelID: "m" },
        text: "hello",
        agent: agentRules && "custom",
        abort: new AbortController().signal,
        timeoutMs: 1000,
        tools: resolveWorkerTools({ workerTools }),
      });
      expect(result.ok).toBe(true);
      return client.__spy.createCalls[0].body?.permission ?? [];
    };

    it("Given the default allowlist When callModel is called Then opencode offers the worker the listed tools and nothing else", async () => {
      const permission = await permissionOf();
      for (const tool of ["read", "glob", "grep"]) expect(offersTool(permission, tool)).toBe(true);
      for (const tool of ["bash", "edit", "task", "skill", "github_delete_repo", "moa_fusion"])
        expect(offersTool(permission, tool)).toBe(false);
    });

    it("Given the default agent When callModel is called Then reading a .env or a directory outside the project still asks", async () => {
      const permission = await permissionOf();
      expect(effectOf(permission, "read", "src/index.ts")).toBe("allow");
      expect(effectOf(permission, "read", "app/.env")).toBe("ask");
      expect(effectOf(permission, "external_directory", "/etc/*")).toBe("ask");
      expect(effectOf(permission, "external_directory", "/data/tool-output/1")).toBe("allow");
    });

    it("Given only 'write' or 'patch' in the list When callModel is called Then the worker can edit, because they have the permission of 'edit'", async () => {
      for (const name of ["write", "patch", "apply_patch"]) {
        const permission = await permissionOf([name]);
        expect(offersTool(permission, "edit")).toBe(true);
        expect(offersTool(permission, "read")).toBe(false);
      }
    });

    it("Given opts.agent with denies When callModel is called Then the worker does not get what its agent cannot do", async () => {
      const permission = await permissionOf(["read", "bash"], {
        agentRules: [rule("bash", "*", "deny"), rule("read", "secrets/*", "deny")],
      });
      expect(offersTool(permission, "bash")).toBe(false);
      expect(effectOf(permission, "read", "secrets/key")).toBe("deny");
      expect(effectOf(permission, "read", "src/index.ts")).toBe("allow");
    });

    it("Given a calling session with its own rules When callModel is called Then the worker gets the ones that restrict it, like any subagent of opencode", async () => {
      const permission = await permissionOf(undefined, {
        sessionRules: [
          rule("read", "*", "allow"),
          rule("read", "secrets/*", "deny"),
          rule("grep", "*", "deny"),
          rule("external_directory", "/shared/*", "allow"),
        ],
      });
      expect(effectOf(permission, "read", "app/.env")).toBe("ask");
      expect(effectOf(permission, "read", "secrets/key")).toBe("deny");
      expect(offersTool(permission, "grep")).toBe(false);
      expect(effectOf(permission, "external_directory", "/shared/a")).toBe("allow");
    });

    it("Given the rules of the worker cannot be read When callModel is called Then fails without creating a session", async () => {
      const unavailable = async () => {
        throw new Error("server error");
      };
      for (const [script, error] of [
        [{ agents: unavailable }, "server error"],
        [{ parent: unavailable }, "server error"],
        [{ agents: async () => ({ data: [] }) }, "Agent not found: general"],
      ] as const) {
        const client = makeMockClient(script);
        const result = await callModel({
          client,
          parentID: "p",
          model: { providerID: "p", modelID: "m" },
          text: "hello",
          abort: new AbortController().signal,
          timeoutMs: 1000,
        });
        expect(result).toMatchObject({ ok: false, error });
        expect(client.__spy.createCalls).toHaveLength(0);
      }
    });
  });

  describe("Scenario: worker that ends without an answer", () => {
    const resultOf = async (data: MockPromptData) =>
      callModel({
        client: makeMockClient({ onPrompt: async () => data }),
        parentID: "p",
        model: { providerID: "p", modelID: "m" },
        text: "hello",
        abort: new AbortController().signal,
        timeoutMs: 1000,
      });

    it("Given the model fails When callModel is called Then returns its error", async () => {
      const result = await resultOf({
        info: { error: { name: "APIError", data: { message: "invalid key", isRetryable: false } } },
        parts: [],
      });
      expect(result).toMatchObject({
        ok: false,
        sessionID: "mock_session_1",
        error: "invalid key",
      });
    });

    it("Given the user rejects a tool call When callModel is called Then returns why, not the text written before it", async () => {
      const error = "The user rejected permission to use this specific tool call.";
      const result = await resultOf({
        parts: [
          { type: "text", text: "Let me read the .env" },
          { type: "tool", tool: "read", state: { status: "error", error } } as Part,
        ],
      });
      expect(result).toMatchObject({ ok: false, error });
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
    it("Given slow prompt When callModel is called Then returns timeout error and stops the worker", async () => {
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
      expect(client.__spy.abortCalls).toEqual(["mock_session_1"]);
      expect(client.__spy.deleteCalls).toHaveLength(0);
    });

    it("Given opencode cannot stop the worker When callModel is called Then still returns timeout error", async () => {
      const client = makeMockClient({
        onPrompt: async () => new Promise((r) => setTimeout(r, 50)),
      });
      client.session.abort = (() => Promise.reject(new Error("fetch failed"))) as never;
      const result = await callModel({
        client,
        parentID: "p1",
        model: { providerID: "p", modelID: "m" },
        text: "t",
        abort: new AbortController().signal,
        timeoutMs: 10,
      });
      expect(result).toMatchObject({ ok: false, error: "timeout", sessionID: "mock_session_1" });
    });
  });

  describe("Scenario: outer ctx.abort fires", () => {
    it("Given outer abort When callModel is called Then returns aborted error and stops the worker", async () => {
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
      expect(client.__spy.abortCalls).toEqual(["mock_session_1"]);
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
