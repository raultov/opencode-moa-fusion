import { describe, expect, it } from "bun:test";
import type { PermissionRuleV2 } from "../src/callModelV2.js";
import { SYNTHESIS_INSTRUCTIONS } from "../src/core.js";
import { createMoaFusionV2 } from "../src/v2.js";
import type { RequestMessage } from "../src/workerReports.js";
import { report, toolCall, toolResult, user } from "./_fixtures/messages.js";
import { GENERAL_RULES_V2, offersTool } from "./_fixtures/permissions.js";

type ToolInfo = {
  name: string;
  description: string;
  input: unknown;
  output?: unknown;
  options?: { codemode?: boolean };
  execute: (
    args: unknown,
    ctx: {
      messageID: string;
      sessionID: string;
      signal: AbortSignal;
      progress: (update: unknown) => Promise<void>;
    },
  ) => Promise<{ output: string; metadata: { partial: boolean } }>;
};

type CreateInput = {
  parentID?: string;
  title?: string;
  agent?: string;
  model?: { id: string; providerID: string };
  permissions?: PermissionRuleV2[];
};

type RequestEvent = { sessionID: string; messages: RequestMessage[] };

function makeHarness(options: Record<string, unknown>) {
  const state = {
    tool: undefined as ToolInfo | undefined,
    createCalls: [] as CreateInput[],
    promptCalls: [] as Array<{ sessionID: string; text: string }>,
    interruptCalls: [] as unknown[],
    hooks: {} as Record<string, (event: RequestEvent) => Promise<void> | void>,
  };
  let child = 0;

  const agent = {
    get: async ({ agentID }: { agentID: string }) => ({
      location: { directory: "/mock" },
      data: { id: agentID, permissions: GENERAL_RULES_V2 },
    }),
  };

  const session = {
    get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID }),
    create: async (input: CreateInput) => {
      state.createCalls.push(input);
      child += 1;
      return { id: `ses_child_${child}` };
    },
    prompt: async (input: { sessionID: string; text: string }) => {
      state.promptCalls.push(input);
      return {};
    },
    wait: async () => undefined,
    context: async ({ sessionID }: { sessionID: string }) => [
      {
        type: "assistant",
        content: [{ type: "text", text: `answer from ${sessionID}` }],
      },
    ],
    interrupt: async (input: unknown) => {
      state.interruptCalls.push(input);
      return { interrupted: true };
    },
    hook: async (name: string, callback: (event: RequestEvent) => Promise<void> | void) => {
      state.hooks[name] = callback;
      return { dispose: async () => undefined };
    },
  };

  // Mirrors the real V2 host (2.0.26): `Provider.Info` carries no `models`, so
  // the model catalogue only comes from `model.list()` (`Model.Info` rows).
  const provider = {
    list: async () => ({
      location: { directory: "/mock" },
      data: [{ id: "openai", name: "OpenAI", activation: "auto", package: "" }],
    }),
  };

  const model = {
    list: async () => ({
      location: { directory: "/mock" },
      data: [
        { id: "gpt-4o-mini", providerID: "openai" },
        { id: "gpt-4o", providerID: "openai" },
      ],
    }),
  };

  const ctx = {
    options,
    location: { directory: "/mock" },
    tool: {
      transform: (fn: (editor: { add: (tool: ToolInfo) => void }) => void) => {
        fn({
          add: (tool: ToolInfo) => {
            state.tool = tool;
          },
        });
      },
    },
    agent,
    session,
    provider,
    model,
  };

  const toolCtx = (sessionID: string, signal = new AbortController().signal) => ({
    messageID: "msg_1",
    sessionID,
    signal,
    progress: async () => undefined,
  });

  return { ctx, state, toolCtx };
}

const setupTool = async (options: Record<string, unknown>) => {
  const harness = makeHarness(options);
  const plugin = createMoaFusionV2();
  let unload = await plugin.setup(harness.ctx as never);
  const tool = harness.state.tool;
  if (!tool) throw new Error("tool was not registered");
  const reload = async () => {
    await unload?.();
    unload = await plugin.setup(harness.ctx as never);
  };
  return { ...harness, tool, unload, reload };
};

describe("MoaFusionPluginV2 [Component]", () => {
  it("Given setup When transformed Then registers the moa_fusion tool", async () => {
    const { tool } = await setupTool({ workers: ["openai/gpt-4o-mini"] });
    expect(tool.name).toBe("moa_fusion");
    expect(tool.description).toContain("Mixture-of-Agents");
    expect(tool.input).toBeTruthy();
  });

  it("Given setup When transformed Then declares a string output schema (the V2 host rejects results with `output` otherwise)", async () => {
    const { tool } = await setupTool({ workers: ["openai/gpt-4o-mini"] });
    expect(tool.output).toEqual({ type: "string" });
  });

  it("Given setup When transformed Then opts out of Code Mode so the tool stays on the native tool list", async () => {
    const { tool } = await setupTool({ workers: ["openai/gpt-4o-mini"] });
    expect(tool.options?.codemode).toBe(false);
  });

  it("Given two workers When executed Then fans out and returns labelled outputs with synthesis instructions", async () => {
    const { tool, state, toolCtx } = await setupTool({
      workers: ["openai/gpt-4o-mini", "openai/gpt-4o"],
    });

    const result = await tool.execute({ prompt: "do it" }, toolCtx("ses_main"));

    expect(result.metadata.partial).toBe(false);
    expect(result.output).toContain(SYNTHESIS_INSTRUCTIONS.slice(0, 40));
    expect(result.output).toContain("openai/gpt-4o-mini");
    expect(result.output).toContain("openai/gpt-4o");
    expect(result.output).toContain("answer from ses_child_1");
    expect(result.output).toContain("answer from ses_child_2");
    expect(state.createCalls).toHaveLength(2);
    expect(state.createCalls[0].parentID).toBe("ses_main");
  });

  it("Given the workerTools option When executed Then every worker session is limited to those tools", async () => {
    const { tool, state, toolCtx } = await setupTool({
      workers: ["openai/gpt-4o-mini", "openai/gpt-4o"],
      workerTools: ["read", "knot_search"],
    });

    await tool.execute({ prompt: "do it" }, toolCtx("ses_main"));

    expect(state.createCalls).toHaveLength(2);
    for (const { permissions = [] } of state.createCalls) {
      for (const name of ["read", "knot_search"]) expect(offersTool(permissions, name)).toBe(true);
      for (const name of ["glob", "shell", "edit", "execute", "moa_fusion"])
        expect(offersTool(permissions, name)).toBe(false);
    }
  });

  it("Given an invocation from inside a worker session When executed Then refuses to fan out again", async () => {
    const { tool, toolCtx } = await setupTool({ workers: ["openai/gpt-4o-mini"] });

    await tool.execute({ prompt: "first" }, toolCtx("ses_main"));
    const result = await tool.execute({ prompt: "nested" }, toolCtx("ses_child_1"));

    expect(result.output).toContain("disabled inside MoA worker sessions");
    expect(result.metadata.partial).toBe(true);
  });

  describe("Scenario: opencode also reports each worker to the agent, since V2 2.3.0", () => {
    /** The messages that the model receives from a request with these ones. */
    const received = async (
      { state }: Awaited<ReturnType<typeof setupTool>>,
      messages: RequestMessage[],
      hook = "context",
    ) => {
      const event = { sessionID: "ses_main", messages };
      await state.hooks[hook](event);
      return event.messages;
    };

    /** A call that the user stops while its worker runs. */
    const stoppedCall = async (
      beforeStopping?: (h: Awaited<ReturnType<typeof setupTool>>) => void | Promise<void>,
    ) => {
      const harness = await setupTool({ workers: ["openai/gpt-4o-mini"] });
      const ac = new AbortController();
      let waits = 0;
      (harness.ctx.session as { wait: unknown }).wait = () =>
        ++waits === 1 ? new Promise(() => {}) : Promise.resolve();
      setTimeout(async () => {
        await beforeStopping?.(harness);
        ac.abort();
      }, 10);
      const { output } = await harness.tool.execute(
        { prompt: "do it" },
        harness.toolCtx("ses_main", ac.signal),
      );
      const messages = [
        user("go"),
        toolCall("msg_1"),
        toolResult(output),
        report("ses_child_1", "Subagent cancelled", { state: "cancelled" }),
      ];
      return { harness, messages };
    };

    it("Given a finished call When the agent, a summary or a side request use the conversation Then each answer is there once", async () => {
      const harness = await setupTool({ workers: ["openai/gpt-4o-mini", "openai/gpt-4o"] });
      const { output } = await harness.tool.execute(
        { prompt: "do it" },
        harness.toolCtx("ses_main"),
      );
      const messages = [user("go"), toolCall("msg_1"), toolResult(output)];
      const reports = ["ses_child_1", "ses_child_2"].map((id) => report(id, `answer from ${id}`));
      for (const hook of ["context", "compaction", "generate"])
        expect(await received(harness, [...messages, ...reports], hook)).toEqual(messages);
      expect(harness.state.interruptCalls).toHaveLength(0);
    });

    it("Given the user stops the agent When the report of the worker starts it Then the plugin stops both", async () => {
      const { harness, messages } = await stoppedCall();
      expect(harness.state.interruptCalls).toEqual([{ sessionID: "ses_child_1" }]);

      await received(harness, messages);
      expect(harness.state.interruptCalls.slice(1)).toEqual([
        { sessionID: "ses_main", resume: true },
      ]);
    });

    it("Given the user stops the agent and writes something else When the agent starts Then it goes on", async () => {
      const { harness, messages } = await stoppedCall();
      const next = user("Do this instead");
      expect(await received(harness, [...messages, next])).toEqual([
        ...messages.slice(0, -1),
        next,
      ]);
      expect(harness.state.interruptCalls).toHaveLength(1);
    });

    it("Given opencode cannot stop the agent When the report starts it Then the agent goes on without errors", async () => {
      const { harness, messages } = await stoppedCall();
      harness.ctx.session.interrupt = () => Promise.reject(new Error("fetch failed"));
      expect(await received(harness, messages)).toEqual(messages.slice(0, -1));
    });

    it("Given opencode reloads the plugin during the call When the user stops the agent Then the plugin stops both", async () => {
      const { harness, messages } = await stoppedCall(({ reload }) => reload());
      expect(harness.state.interruptCalls).toEqual([{ sessionID: "ses_child_1" }]);

      await received(harness, messages);
      expect(harness.state.interruptCalls).toHaveLength(2);
    });

    it("Given opencode unloads the plugin before it aborts the call When executed Then leaves the worker to opencode", async () => {
      const { harness } = await stoppedCall(({ unload }) => unload?.());
      expect(harness.state.interruptCalls).toHaveLength(0);
    });
  });

  it("Given no workers anywhere When executed Then reports MISSING_ROLES as partial output", async () => {
    const { tool, toolCtx } = await setupTool({});

    const result = await tool.execute({ prompt: "do it" }, toolCtx("ses_main"));

    expect(result.metadata.partial).toBe(true);
    expect(result.output).toContain("no models configured");
  });

  it("Given an unknown model When executed Then reports Unknown model as partial output", async () => {
    const { tool, toolCtx } = await setupTool({ workers: ["openai/gpt-999"] });

    const result = await tool.execute({ prompt: "do it" }, toolCtx("ses_main"));

    expect(result.metadata.partial).toBe(true);
    expect(result.output).toContain("Unknown model: openai/gpt-999");
  });

  it("Given a failing worker When executed Then marks partial and includes the error", async () => {
    const { tool, state, toolCtx, ctx } = await setupTool({
      workers: ["openai/gpt-4o-mini", "openai/gpt-4o"],
    });
    (ctx.session as { prompt: unknown }).prompt = async (input: { sessionID: string }) => {
      if (input.sessionID === "ses_child_2") throw new Error("boom");
      return {};
    };

    const result = await tool.execute({ prompt: "do it" }, toolCtx("ses_main"));

    expect(state.createCalls).toHaveLength(2);
    expect(result.output).toContain("## Worker 1 — openai/gpt-4o-mini");
    expect(result.output).toContain("## Worker 2 — openai/gpt-4o");
    expect(result.output).toContain("[error]");
    expect(result.metadata.partial).toBe(true);
  });

  it("Given a model only present in model.list When executed Then it resolves as a known worker", async () => {
    const { tool, toolCtx, ctx, state } = await setupTool({ workers: ["google/antigravity-x"] });
    (ctx.model as { list: unknown }).list = async () => ({
      data: [{ id: "antigravity-x", providerID: "google" }],
    });

    const result = await tool.execute({ prompt: "do it" }, toolCtx("ses_main"));

    expect(result.metadata.partial).toBe(false);
    expect(result.output).toContain("google/antigravity-x");
    expect(state.createCalls).toHaveLength(1);
  });

  it("Given model.list fails When executed Then it falls back to the provider catalogue", async () => {
    const { tool, toolCtx, ctx } = await setupTool({ workers: ["openai/gpt-4o"] });
    (ctx.model as { list: unknown }).list = async () => {
      throw new Error("model.list unavailable");
    };
    (ctx.provider as { list: unknown }).list = async () => ({
      data: [{ id: "openai", models: { "gpt-4o": {} } }],
    });

    const result = await tool.execute({ prompt: "do it" }, toolCtx("ses_main"));

    expect(result.metadata.partial).toBe(false);
    expect(result.output).toContain("openai/gpt-4o");
  });

  it("Given provider.list fails When executed Then models from model.list still resolve", async () => {
    const { tool, toolCtx, ctx } = await setupTool({ workers: ["openai/gpt-4o"] });
    (ctx.provider as { list: unknown }).list = async () => {
      throw new Error("provider.list unavailable");
    };

    const result = await tool.execute({ prompt: "do it" }, toolCtx("ses_main"));

    expect(result.metadata.partial).toBe(false);
    expect(result.output).toContain("openai/gpt-4o");
  });

  it("Given the host exposes no ctx.model When executed Then it keeps working from provider.list", async () => {
    const { tool, toolCtx, ctx } = await setupTool({ workers: ["openai/gpt-4o"] });
    delete (ctx as { model?: unknown }).model;
    (ctx.provider as { list: unknown }).list = async () => ({
      data: [{ id: "openai", models: { "gpt-4o": {} } }],
    });

    const result = await tool.execute({ prompt: "do it" }, toolCtx("ses_main"));

    expect(result.metadata.partial).toBe(false);
    expect(result.output).toContain("openai/gpt-4o");
  });

  it("Given a model absent from both catalogues When executed Then it is reported as unknown", async () => {
    const { tool, toolCtx, ctx } = await setupTool({ workers: ["google/ghost"] });
    (ctx.model as { list: unknown }).list = async () => ({ data: [] });

    const result = await tool.execute({ prompt: "do it" }, toolCtx("ses_main"));

    expect(result.metadata.partial).toBe(true);
    expect(result.output).toContain("Unknown model: google/ghost");
  });
});
