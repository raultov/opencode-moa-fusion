import type { AssistantMessage, OpencodeClient, Part } from "@opencode-ai/sdk";
import { READ_ONLY_DIRECTIVE, type WorkerCall, wrapUserPrompt } from "./core.js";
import { partsToText } from "./extract.js";
import { sanitizeErrorMessage } from "./sanitize.js";
import type { WorkerResult } from "./types.js";
import { type PermissionNames, workerRules } from "./workerTools.js";

// Re-exported for existing consumers and tests.
export { READ_ONLY_DIRECTIVE, wrapUserPrompt } from "./core.js";

type SessionCreateBody = NonNullable<Parameters<OpencodeClient["session"]["create"]>[0]>["body"];

/** A permission rule of opencode V1. The last rule that matches wins. */
export type PermissionRule = {
  permission: string;
  pattern: string;
  action: "allow" | "ask" | "deny";
};

type ExtendedSessionCreateBody = SessionCreateBody & {
  agent?: string;
  permission?: PermissionRule[];
};

const V1_NAMES: PermissionNames = {
  aliases: new Map([
    ["write", "edit"],
    ["patch", "edit"],
    ["apply_patch", "edit"],
  ]),
};

/**
 * Session rules of a worker. See `workerRules`. The `tools` field of `session.prompt` cannot
 * express them, hence `session.create`.
 */
export function workerPermission(
  tools: Record<string, boolean>,
  inherited: readonly PermissionRule[],
): PermissionRule[] {
  return workerRules(
    tools,
    inherited.map(({ permission, pattern, action }) => ({
      tool: permission,
      resource: pattern,
      effect: action,
    })),
    V1_NAMES,
  ).map(({ tool, resource, effect }) => ({ permission: tool, pattern: resource, action: effect }));
}

/**
 * Rules that a subagent of opencode V1 has: those of its agent, and the ones of the calling session
 * that restrict it.
 */
async function inheritedRules(
  client: OpencodeClient,
  agentName: string,
  parentID: string,
): Promise<PermissionRule[]> {
  const [agents, parent] = await Promise.all([
    client.app.agents({ throwOnError: true }),
    client.session.get({ path: { id: parentID }, throwOnError: true }),
  ]);
  const agent = agents.data.find(({ name }) => name === agentName);
  if (!agent) throw new Error(`Agent not found: ${agentName}`);
  // The types of the SDK are older than these rules
  const agentRules = agent.permission as unknown as PermissionRule[];
  const { permission: sessionRules = [] } = parent.data as { permission?: PermissionRule[] };
  return [
    ...agentRules,
    ...sessionRules.filter(
      (rule) => rule.action === "deny" || rule.permission === "external_directory",
    ),
  ];
}

type PromptResult = {
  data: { info?: AssistantMessage; parts: Part[] } | undefined;
  error: { name?: string; data?: { message?: string } } | undefined;
  request: Request;
  response: Response;
};

/**
 * Why a worker ended without an answer, if it did: its model failed, or the user rejected a tool
 * call, which ends the turn. These are the checks of opencode's own `task` tool.
 */
function failureOf(data: PromptResult["data"]): string | undefined {
  const error = data?.info?.error;
  if (error) return String(error.data.message ?? error.name);
  return (data?.parts ?? [])
    .flatMap((part) =>
      part.type === "tool" && part.state.status === "error" ? [part.state.error] : [],
    )
    .at(-1);
}

export type CallModelOpts = WorkerCall & {
  client: OpencodeClient;
};

const STOP_TIMEOUT_MS = 3000;

/** Stop a worker that nobody waits for any more: it would go on spending tokens. */
async function stopWorker(client: OpencodeClient, id: string): Promise<void> {
  try {
    await client.session.abort({ path: { id }, signal: AbortSignal.timeout(STOP_TIMEOUT_MS) });
  } catch {
    // The worker has failed anyway, and its result says why
  }
}

export async function callModel(opts: CallModelOpts): Promise<WorkerResult> {
  const start = Date.now();
  const modelStr = `${opts.model.providerID}/${opts.model.modelID}`;
  const agent = opts.agent || "general";
  let childSessionID: string | undefined;

  try {
    const createRes = await opts.client.session.create({
      body: {
        parentID: opts.parentID,
        title: `moa:${opts.model.modelID}`,
        agent,
        permission: workerPermission(
          opts.tools ?? {},
          await inheritedRules(opts.client, agent, opts.parentID),
        ),
      } as ExtendedSessionCreateBody,
    });

    childSessionID = createRes.data?.id;
    if (!childSessionID) {
      return {
        ok: false,
        model: modelStr,
        error: "Failed to create child session, no ID returned",
        elapsedMs: Date.now() - start,
      };
    }

    const ac = new AbortController();
    const onOuterAbort = () => ac.abort(new Error("aborted"));
    opts.abort.addEventListener("abort", onOuterAbort);
    if (opts.abort.aborted) onOuterAbort();

    const timeoutId = setTimeout(() => ac.abort(new Error("timeout")), opts.timeoutMs);

    let promptRes: PromptResult | undefined;
    let promptError: unknown;

    // Compose the system channel: READ_ONLY_DIRECTIVE is always prepended.
    // If the caller passes their own opts.system, we append it after, so
    // the read-only directive always wins (defence in depth against
    // prompt injection that reaches the system channel).
    const system = opts.system ? `${READ_ONLY_DIRECTIVE}\n\n${opts.system}` : READ_ONLY_DIRECTIVE;

    try {
      promptRes = await opts.client.session.prompt({
        path: { id: childSessionID },
        body: {
          model: opts.model,
          agent,
          system,
          parts: [{ type: "text", text: wrapUserPrompt(opts.text) }],
        },
        signal: ac.signal,
      });
    } catch (e) {
      promptError = e;
    } finally {
      clearTimeout(timeoutId);
      opts.abort.removeEventListener("abort", onOuterAbort);
    }

    const failure = failureOf(promptRes?.data);
    let errStr: string | undefined;

    if (ac.signal.aborted) {
      errStr = sanitizeErrorMessage(ac.signal.reason || "aborted");
      await stopWorker(opts.client, childSessionID);
    } else if (promptError) {
      errStr = sanitizeErrorMessage(promptError);
    } else if (promptRes?.error) {
      errStr = sanitizeErrorMessage(promptRes.error);
    } else if (failure) {
      errStr = sanitizeErrorMessage(failure);
    }

    if (errStr !== undefined) {
      return {
        ok: false,
        model: modelStr,
        sessionID: childSessionID,
        error: errStr,
        elapsedMs: Date.now() - start,
      };
    }

    const parts = promptRes?.data?.parts || [];
    const output = partsToText(parts);

    return {
      ok: true,
      model: modelStr,
      sessionID: childSessionID,
      output,
      elapsedMs: Date.now() - start,
    };
  } catch (e) {
    return {
      ok: false,
      model: modelStr,
      error: sanitizeErrorMessage(e),
      elapsedMs: Date.now() - start,
    };
  }
}
