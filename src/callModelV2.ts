/**
 * V2 worker transport: drive one worker as a child session through the
 * `ctx.session` domain (`create` → `prompt` → `wait` → `context`), mirroring
 * the V1 `callModel.ts` semantics.
 *
 * The V2 prompt contract (`SessionPromptInput`) has no `system`, `model`,
 * `parts` or `tools` fields, so the model and the worker's tools (as
 * `permissions`) go in `session.create`, and the read-only system directive
 * folds into the prompt text. The XML boundary wrapping (the actual prompt-
 * injection defence) is unchanged.
 */
import type { AgentApi, SessionApi } from "@opencode/client/promise/api";
import { READ_ONLY_DIRECTIVE, type WorkerCall, type WorkerRunner, wrapUserPrompt } from "./core.js";
import { sanitizeErrorMessage } from "./sanitize.js";
import type { WorkerResult } from "./types.js";
import { type PermissionNames, workerRules } from "./workerTools.js";

type CreateInput = NonNullable<Parameters<SessionApi["create"]>[0]>;
type PromptInput = Parameters<SessionApi["prompt"]>[0];
type InterruptInput = Parameters<SessionApi["interrupt"]>[0];
type RequestOptions = Parameters<SessionApi["create"]>[1];

export type V2SessionClient = Pick<
  SessionApi,
  "get" | "create" | "prompt" | "wait" | "context" | "interrupt"
>;
export type V2AgentClient = Pick<AgentApi, "get">;

/** What the plugin knows about all its calls in a directory. */
export type V2Workers = {
  /** The sessions of the workers. */
  sessions: Set<string>;
  /** The messages of the agent with a call that was stopped. Providers can repeat the ID of a call. */
  stopped: Set<string>;
  /** opencode has unloaded the plugin and has not loaded it again: it is shutting down. */
  unloading: boolean;
};

export const createV2Workers = (): V2Workers => ({
  sessions: new Set(),
  stopped: new Set(),
  unloading: false,
});

/** A permission rule of opencode V2. The last rule that matches wins. */
export type PermissionRuleV2 = NonNullable<CreateInput["permissions"]>[number];

const V2_NAMES: PermissionNames = {
  // The first two are V1 tools that V2 knows by another name
  aliases: new Map([
    ["bash", "shell"],
    ["task", "subagent"],
    ["write", "edit"],
    ["patch", "edit"],
  ]),
  explicit: new Set(["artifact_publish", "handoff"]),
};

/** Session rules of a worker. See `workerRules`. */
export function workerPermissionsV2(
  tools: Record<string, boolean>,
  inherited: readonly PermissionRuleV2[],
): PermissionRuleV2[] {
  return workerRules(
    // A wildcard in the list does not enable `execute`: before V2 2.2.3, its programs can make any
    // HTTP request.
    { execute: false, ...tools },
    inherited.map(({ action, resource, effect }) => ({ tool: action, resource, effect })),
    V2_NAMES,
  ).map(({ tool, resource, effect }) => ({ action: tool, resource, effect }));
}

type ErrorLike = { type: string; message: string };
type MessageLike = {
  type: string;
  content?: ReadonlyArray<{ type: string; text?: string; state?: { error?: ErrorLike } }>;
  error?: ErrorLike;
};

/** Last assistant message text, or empty. Its parts are joined as in the reports of opencode. */
export function assistantText(messages: ReadonlyArray<MessageLike>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.type !== "assistant") continue;
    return (message.content ?? [])
      .map((part) => (part.type === "text" && part.text) || "")
      .filter((text) => text !== "")
      .join("\n\n");
  }
  return "";
}

/** Why the worker ended without an answer, if it did: its last assistant message has an error. */
export function assistantError(messages: ReadonlyArray<MessageLike>): string | undefined {
  const last = messages.filter((message) => message.type === "assistant").at(-1);
  // When the user declines a tool call, only the error of the call says so
  const declined = (last?.content ?? [])
    .flatMap((part) => (last?.error?.type === "aborted" && part.state?.error) || [])
    .at(-1);
  return (declined ?? last?.error)?.message;
}

/** Wait for a session to end, or reject if the signal aborts first. */
async function waitFor(session: V2SessionClient, sessionID: string, signal: AbortSignal) {
  // Before V2 2.4.2, opencode ignores the signal of its calls
  const aborted = new Promise<never>((_, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
  });
  await Promise.race([session.wait({ sessionID }, { signal }), aborted]);
}

/** When the user stops the agent, opencode waits 5 seconds for its tools. */
const STOP_TIMEOUT_MS = 3000;

/**
 * Stop a worker that nobody waits for any more: it would go on spending tokens. Wait until it stops,
 * so that its report (see `workerReports.ts`) arrives before the result of `moa_fusion`.
 */
async function stopWorker(session: V2SessionClient, sessionID: string): Promise<void> {
  try {
    await session.interrupt({ sessionID } as InterruptInput);
    await waitFor(session, sessionID, AbortSignal.timeout(STOP_TIMEOUT_MS));
  } catch {
    // The worker has failed anyway, and its result says why
  }
}

export function createV2WorkerRunner(
  session: V2SessionClient,
  agents: V2AgentClient,
  workers: V2Workers = createV2Workers(),
): WorkerRunner {
  return async (call: WorkerCall): Promise<WorkerResult> => {
    const start = Date.now();
    const modelStr = `${call.model.providerID}/${call.model.modelID}`;
    const agentID = call.agent || "general";
    let childSessionID: string | undefined;

    try {
      const [agent, parent] = await Promise.all([
        agents.get({ agentID }),
        session.get({ sessionID: call.parentID }),
      ]);
      const created = await session.create({
        parentID: call.parentID,
        title: `moa:${call.model.modelID}`,
        agent: agentID,
        model: { id: call.model.modelID, providerID: call.model.providerID },
        permissions: workerPermissionsV2(call.tools ?? {}, [
          ...agent.data.permissions,
          ...(parent.permissions ?? []),
        ]),
      } as CreateInput);

      childSessionID = created?.id;
      if (!childSessionID) {
        return {
          ok: false,
          model: modelStr,
          error: "Failed to create child session, no ID returned",
          elapsedMs: Date.now() - start,
        };
      }
      workers.sessions.add(childSessionID);

      const ac = new AbortController();
      const onOuterAbort = () => ac.abort(new Error("aborted"));
      call.abort.addEventListener("abort", onOuterAbort);
      if (call.abort.aborted) onOuterAbort();

      const timeoutId = setTimeout(() => ac.abort(new Error("timeout")), call.timeoutMs);

      const system = call.system ? `${READ_ONLY_DIRECTIVE}\n\n${call.system}` : READ_ONLY_DIRECTIVE;
      const text = `${system}\n\n${wrapUserPrompt(call.text)}`;

      let promptError: unknown;
      try {
        await session.prompt(
          { sessionID: childSessionID, text } as PromptInput,
          { signal: ac.signal } as RequestOptions,
        );
        await waitFor(session, childSessionID, ac.signal);
      } catch (e) {
        promptError = e;
      } finally {
        clearTimeout(timeoutId);
        call.abort.removeEventListener("abort", onOuterAbort);
      }

      let errStr: string | undefined;
      if (ac.signal.aborted) {
        errStr = sanitizeErrorMessage(ac.signal.reason || "aborted");
        // If opencode shuts down, it resumes the worker when it starts again
        if (!workers.unloading) await stopWorker(session, childSessionID);
      } else if (promptError) {
        errStr = sanitizeErrorMessage(promptError);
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

      const messages = (await session.context({
        sessionID: childSessionID,
      })) as ReadonlyArray<MessageLike>;
      const failure = assistantError(messages);
      if (failure) {
        return {
          ok: false,
          model: modelStr,
          sessionID: childSessionID,
          error: sanitizeErrorMessage(failure),
          elapsedMs: Date.now() - start,
        };
      }
      const output = assistantText(messages);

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
        sessionID: childSessionID,
        error: sanitizeErrorMessage(e),
        elapsedMs: Date.now() - start,
      };
    }
  };
}
