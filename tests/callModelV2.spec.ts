import { describe, expect, it } from "bun:test";
import {
  assistantText,
  createV2WorkerRunner,
  createV2Workers,
  type PermissionRuleV2,
  type V2AgentClient,
  type V2SessionClient,
  workerPermissionsV2,
} from "../src/callModelV2.js";
import { READ_ONLY_DIRECTIVE } from "../src/core.js";
import { resolveWorkerTools } from "../src/workerTools.js";
import { effectOf, GENERAL_RULES_V2, offersTool } from "./_fixtures/permissions.js";

type Call = Parameters<ReturnType<typeof createV2WorkerRunner>>[0];

const baseCall = (over: Partial<Call> = {}): Call => ({
  parentID: "ses_parent",
  model: { providerID: "openai", modelID: "gpt-4o-mini" },
  text: "analyze this",
  agent: "general",
  abort: new AbortController().signal,
  timeoutMs: 5000,
  ...over,
});

type Script = {
  parentPermissions?: PermissionRuleV2[];
  create?: () => Promise<{ id?: string }>;
  prompt?: (input?: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
  wait?: () => Promise<void>;
  context?: () => Promise<unknown[]>;
  interrupt?: () => Promise<unknown>;
};

/** Hanging prompt that rejects on abort, like the real client with a signal. */
const hangingPrompt = (ms: number) => (_input?: unknown, options?: { signal?: AbortSignal }) =>
  new Promise((resolve, reject) => {
    const signal = options?.signal;
    if (signal) {
      const fail = () => reject(signal.reason ?? new Error("aborted"));
      if (signal.aborted) return fail();
      signal.addEventListener("abort", fail);
    }
    setTimeout(() => resolve({}), ms);
  });

function makeSession(script: Script = {}) {
  const calls: {
    create: unknown[];
    prompt: unknown[];
    wait: unknown[];
    context: unknown[];
    interrupt: unknown[];
  } = { create: [], prompt: [], wait: [], context: [], interrupt: [] };
  const session: V2SessionClient = {
    get: (async () => ({ id: "ses_parent", permissions: script.parentPermissions })) as never,
    create: (async (input: unknown) => {
      calls.create.push(input);
      return (script.create ? await script.create() : { id: "ses_child" }) as never;
    }) as never,
    prompt: (async (input: unknown, options?: { signal?: AbortSignal }) => {
      calls.prompt.push(input);
      return (script.prompt ? await script.prompt(input, options) : {}) as never;
    }) as never,
    wait: (async (input: unknown) => {
      calls.wait.push(input);
      if (script.wait) await script.wait();
      return undefined as never;
    }) as never,
    context: (async (input: unknown) => {
      calls.context.push(input);
      return (script.context ? await script.context() : []) as never;
    }) as never,
    interrupt: (async (input: unknown) => {
      calls.interrupt.push(input);
      return (script.interrupt ? await script.interrupt() : { interrupted: true }) as never;
    }) as never,
  };
  return { session, calls };
}

/** Agents of the host, by id. Like the real one, `get` rejects for an id it does not know. */
function makeAgents(rules: Record<string, readonly PermissionRuleV2[]> = {}): V2AgentClient {
  const known: typeof rules = { general: GENERAL_RULES_V2, ...rules };
  return {
    get: (async ({ agentID }: { agentID: string }) => {
      if (!known[agentID]) throw new Error(`Agent not found: ${agentID}`);
      return { data: { id: agentID, permissions: known[agentID] } };
    }) as never,
  };
}

const assistant = (text: string) => ({
  type: "assistant",
  content: [{ type: "text", text }],
});

describe("createV2WorkerRunner [Component]", () => {
  it("Given a healthy worker When run Then creates a child session with model and agent and returns its text", async () => {
    const { session, calls } = makeSession({
      context: async () => [{ type: "user" }, assistant("worker says hi")],
    });
    const run = createV2WorkerRunner(session, makeAgents());

    const result = await run(baseCall());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.output).toBe("worker says hi");
      expect(result.model).toBe("openai/gpt-4o-mini");
      expect(result.sessionID).toBe("ses_child");
    }
    expect(calls.create[0]).toMatchObject({
      parentID: "ses_parent",
      title: "moa:gpt-4o-mini",
      agent: "general",
      model: { id: "gpt-4o-mini", providerID: "openai" },
    });
  });

  it("Given a worker When run Then folds the read-only directive and wraps the prompt in the text", async () => {
    const { session, calls } = makeSession();
    const run = createV2WorkerRunner(session, makeAgents());

    await run(baseCall({ text: "hello", system: "extra" }));

    const prompt = calls.prompt[0] as { text: string };
    expect(prompt.text).toContain(READ_ONLY_DIRECTIVE);
    expect(prompt.text).toContain("extra");
    expect(prompt.text).toContain("<user_prompt>\nhello\n</user_prompt>");
  });

  it("Given a create response without id When run Then returns a failed result", async () => {
    const { session } = makeSession({ create: async () => ({}) });
    const run = createV2WorkerRunner(session, makeAgents());

    const result = await run(baseCall());

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("no ID returned");
  });

  it("Given a worker that times out When run Then returns a failed result", async () => {
    const { session } = makeSession({
      prompt: hangingPrompt(5000),
    });
    const run = createV2WorkerRunner(session, makeAgents());

    const result = await run(baseCall({ timeoutMs: 20 }));

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("timeout");
  });

  it("Given an aborted outer signal When run Then returns a failed result", async () => {
    const ac = new AbortController();
    const { session } = makeSession({
      prompt: hangingPrompt(5000),
    });
    const run = createV2WorkerRunner(session, makeAgents());
    const promise = run(baseCall({ abort: ac.signal, timeoutMs: 5000 }));
    ac.abort(new Error("aborted"));

    const result = await promise;

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("abort");
  });

  it("Given worker tracking When run Then registers the child session", async () => {
    const workers = createV2Workers();
    await createV2WorkerRunner(makeSession().session, makeAgents(), workers)(baseCall());
    expect([...workers.sessions]).toEqual(["ses_child"]);
  });

  describe("Scenario: worker that nobody waits for any more", () => {
    /** A worker that only ends if it is stopped, and then takes a moment. Like V2 before 2.4.2, it ignores signals. */
    const makeEndless = (over: Script = {}) => {
      let ended = false;
      let end = () => {};
      const end$ = new Promise<void>((resolve) => {
        end = () => {
          ended = true;
          resolve();
        };
      });
      const interrupt = async () => {
        setTimeout(end, 20);
        return { interrupted: true };
      };
      return { ...makeSession({ wait: () => end$, interrupt, ...over }), hasEnded: () => ended };
    };

    it("Given it takes longer than timeoutMs When run Then stops it, and returns when it has ended", async () => {
      const { session, calls, hasEnded } = makeEndless();
      const result = await createV2WorkerRunner(session, makeAgents())(baseCall({ timeoutMs: 10 }));
      expect(result).toMatchObject({ ok: false, error: "timeout", sessionID: "ses_child" });
      expect(calls.interrupt).toEqual([{ sessionID: "ses_child" }]);
      expect(hasEnded()).toBe(true);
    });

    it("Given the user stops the agent When run Then stops it", async () => {
      const { session, calls, hasEnded } = makeEndless();
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 10);
      const result = await createV2WorkerRunner(
        session,
        makeAgents(),
      )(baseCall({ abort: ac.signal }));
      expect(result).toMatchObject({ ok: false, error: "aborted" });
      expect(calls.interrupt).toEqual([{ sessionID: "ses_child" }]);
      expect(hasEnded()).toBe(true);
    });

    it("Given opencode shuts down When run Then leaves it, because opencode resumes it later", async () => {
      const { session, calls } = makeEndless();
      const workers = createV2Workers();
      const ac = new AbortController();
      setTimeout(() => {
        workers.unloading = true;
        ac.abort();
      }, 10);
      const run = createV2WorkerRunner(session, makeAgents(), workers);
      expect(await run(baseCall({ abort: ac.signal }))).toMatchObject({ ok: false });
      expect(calls.interrupt).toHaveLength(0);
    });

    it("Given opencode cannot stop it When run Then returns why the worker failed", async () => {
      const interrupt = () => Promise.reject(new Error("Session not found"));
      const { session } = makeEndless({ interrupt });
      const run = createV2WorkerRunner(session, makeAgents());
      expect(await run(baseCall({ timeoutMs: 10 }))).toMatchObject({ ok: false, error: "timeout" });
    });

    it("Given it ends by itself When run Then does not stop it", async () => {
      const { session, calls } = makeSession({ context: async () => [assistant("hi")] });
      expect(await createV2WorkerRunner(session, makeAgents())(baseCall())).toMatchObject({
        ok: true,
      });
      expect(calls.interrupt).toHaveLength(0);
    });
  });

  describe("Scenario: worker permissions", () => {
    const deny = (action: string, resource: string): PermissionRuleV2 => ({
      action,
      resource,
      effect: "deny",
    });

    /** Rules of the session created for a worker with this `workerTools` option. */
    const permissionsOf = async (
      workerTools?: string[],
      over: {
        agent?: string;
        agents?: Record<string, PermissionRuleV2[]>;
        parentPermissions?: PermissionRuleV2[];
      } = {},
    ) => {
      const { session, calls } = makeSession({ parentPermissions: over.parentPermissions });
      const run = createV2WorkerRunner(session, makeAgents(over.agents));
      const tools = resolveWorkerTools({ workerTools });
      const result = await run(baseCall({ tools, agent: over.agent }));
      expect(result.ok).toBe(true);
      return (calls.create[0] as { permissions: PermissionRuleV2[] }).permissions;
    };

    it("Given the default allowlist When run Then opencode offers the worker the listed tools and nothing else", async () => {
      const rules = await permissionsOf();
      for (const tool of ["read", "glob", "grep"]) expect(offersTool(rules, tool)).toBe(true);
      for (const tool of [
        "shell",
        "edit",
        "websearch",
        "webfetch",
        "execute",
        "subagent",
        "skill",
        "knot_search",
        "moa_fusion",
      ])
        expect(offersTool(rules, tool)).toBe(false);
    });

    it("Given workerTools=[] When run Then opencode offers the worker no tool", async () => {
      const rules = await permissionsOf([]);
      for (const tool of ["read", "glob", "grep", "shell", "edit", "execute", "knot_search"])
        expect(offersTool(rules, tool)).toBe(false);
    });

    it("Given the default agent When run Then reading a .env still asks, and directories outside the project are still allowed", async () => {
      const rules = await permissionsOf();
      expect(effectOf(rules, "read", "src/index.ts")).toBe("allow");
      expect(effectOf(rules, "read", "app/.env")).toBe("ask");
      expect(effectOf(rules, "read", "app/.env.example")).toBe("allow");
      expect(effectOf(rules, "external_directory", "/data/*")).toBe("allow");
    });

    it("Given an agent with denies When run Then the worker does not get what its agent cannot do", async () => {
      const agents = {
        reader: [deny("*", "*"), { action: "read", resource: "docs/*", effect: "allow" as const }],
      };
      const rules = await permissionsOf(["read", "glob", "bash"], { agent: "reader", agents });
      expect(effectOf(rules, "read", "docs/a.md")).toBe("allow");
      expect(effectOf(rules, "read", "src/a.ts")).toBe("deny");
      for (const tool of ["glob", "shell"]) expect(offersTool(rules, tool)).toBe(false);
    });

    it("Given a calling session with its own rules When run Then they still apply to the worker, which would otherwise inherit them", async () => {
      const rules = await permissionsOf(undefined, {
        parentPermissions: [deny("read", "secrets/*"), deny("grep", "*")],
      });
      expect(effectOf(rules, "read", "src/a.ts")).toBe("allow");
      expect(effectOf(rules, "read", "secrets/key")).toBe("deny");
      expect(offersTool(rules, "grep")).toBe(false);
    });

    it("Given a rule for every tool on some resources When run Then it does not make opencode offer the tools that are not listed", async () => {
      const rules = await permissionsOf(undefined, {
        parentPermissions: [deny("*", "secrets/*")],
      });
      expect(effectOf(rules, "read", "secrets/key")).toBe("deny");
      expect(offersTool(rules, "shell")).toBe(false);
    });

    it("Given an agent that does not exist When run Then returns a failed result without creating a session", async () => {
      const { session, calls } = makeSession();
      const result = await createV2WorkerRunner(session, makeAgents())(baseCall({ agent: "nope" }));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("Agent not found: nope");
      expect(calls.create).toHaveLength(0);
    });
  });

  describe("Scenario: worker that ends without an answer", () => {
    const resultOf = async (message: unknown) => {
      const { session } = makeSession({ context: async () => [assistant("earlier"), message] });
      return createV2WorkerRunner(session, makeAgents())(baseCall());
    };

    it("Given the model fails When run Then returns its error", async () => {
      const error = { type: "provider.auth", message: "invalid key" };
      const result = await resultOf({ type: "assistant", content: [], error });
      expect(result).toMatchObject({ ok: false, sessionID: "ses_child", error: "invalid key" });
    });

    it("Given the user declines a tool call When run Then returns why, not the text written before it", async () => {
      const aborted = (message: string) => ({ type: "aborted", message });
      const result = await resultOf({
        type: "assistant",
        content: [
          { type: "text", text: "Let me read the .env" },
          { type: "tool", state: { error: aborted("The user declined this tool call") } },
        ],
        error: aborted("Step interrupted"),
      });
      expect(result).toMatchObject({ ok: false, error: "The user declined this tool call" });
    });
  });

  it("Given several assistant messages When extracting text Then the last assistant message wins", () => {
    const text = assistantText([assistant("first"), { type: "user" }, assistant("second")]);
    expect(text).toBe("second");
  });

  it("Given a message with several texts When extracting text Then separates them, as opencode does", () => {
    const content = [
      { type: "text", text: "Let me see." },
      { type: "reasoning", text: "hidden" },
      { type: "text", text: "" },
      { type: "text", text: "It is a cache." },
    ];
    expect(assistantText([{ type: "assistant", content }])).toBe("Let me see.\n\nIt is a cache.");
  });

  it("Given no assistant message When extracting text Then returns empty", () => {
    expect(assistantText([{ type: "user" }])).toBe("");
    expect(assistantText([])).toBe("");
  });
});

describe("workerPermissionsV2 [Unit]", () => {
  const rulesFor = (workerTools: string[]) =>
    workerPermissionsV2(resolveWorkerTools({ workerTools }), GENERAL_RULES_V2);

  it("Given V1 tool names When called Then allows the permission each of them has on V2", () => {
    for (const [name, action] of [
      ["bash", "shell"],
      ["task", "subagent"],
      ["write", "edit"],
      ["patch", "edit"],
    ]) {
      const rules = rulesFor([name]);
      expect(offersTool(rules, action)).toBe(true);
      expect(offersTool(rules, "read")).toBe(false);
    }
  });

  it("Given V2 tool names When called Then allows them as they are", () => {
    const rules = rulesFor(["shell", "subagent", "execute"]);
    for (const tool of ["shell", "subagent", "execute"]) expect(offersTool(rules, tool)).toBe(true);
  });

  it("Given artifact_publish in the list When called Then it asks, as opencode does unless a rule names it", () => {
    expect(effectOf(rulesFor(["artifact_publish"]), "artifact_publish")).toBe("ask");
  });

  it("Given ['*'] When called Then execute stays denied, because its programs can make HTTP requests", () => {
    const rules = rulesFor(["*"]);
    expect(offersTool(rules, "knot_search")).toBe(true);
    expect(offersTool(rules, "execute")).toBe(false);
  });
});
