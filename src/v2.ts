/**
 * opencode V2 plugin: registers the `moa_fusion` tool through the native
 * `tool.transform` editor. The orchestration is `core.ts`, shared verbatim
 * with the V1 entrypoint (`v1.ts`).
 *
 * V2-specific notes:
 *
 * - Tool input is a JSON Schema literal (the V1 zod shape lives in `tool.ts`;
 *   keep both in sync).
 * - Worker calls go through `ctx.session` child sessions (`callModelV2.ts`).
 * - Worker sessions are created without `moa_fusion`. An invocation made from
 *   inside one is refused here anyway, as a second barrier against recursion.
 * - opencode also sends the agent the answer of each worker on its own. The
 *   `context` hook handles those messages (`workerReports.ts`).
 */
import { define, type Plugin } from "@opencode/plugin/promise/plugin";
import { createV2WorkerRunner, createV2Workers, type V2Workers } from "./callModelV2.js";
import { type MoaArgs, runMoaFusion, TOOL_DESCRIPTION } from "./core.js";
import {
  isWokenByStoppedWorkers,
  type RequestMessage,
  withoutRepeatedReports,
} from "./workerReports.js";

/** Keep in sync with `ArgsSchema` in `tool.ts` (V1 zod shape). */
const ARGS_JSON_SCHEMA = {
  type: "object",
  properties: {
    prompt: {
      type: "string",
      minLength: 1,
      description: "The user prompt to fan out to every worker model.",
    },
    workers: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      maxItems: 8,
      description:
        'Worker model refs as "providerID/modelID". Overrides plugin options. ' +
        "Up to 8 workers per call; duplicates are rejected.",
    },
    timeoutMs: {
      type: "integer",
      minimum: 1,
      description: "Per-worker timeout in ms. Default 300000 (5 min).",
    },
  },
  required: ["prompt"],
};

const WORKER_REFUSAL =
  "moa_fusion is disabled inside MoA worker sessions: workers answer with text only (read-only directive).";

export function createMoaFusionV2(): Plugin {
  // opencode can reload the plugin while its calls are running, for example if its options change
  const workersByDirectory = new Map<string, V2Workers>();

  return define({
    id: "opencode-moa-fusion",
    setup: (ctx) => {
      const options = (ctx.options ?? {}) as Record<string, unknown>;
      const { directory } = ctx.location;
      const workers = workersByDirectory.get(directory) ?? createV2Workers();
      workersByDirectory.set(directory, workers);
      workers.unloading = false;

      const removeRepeatedReports = (event: { messages: unknown[] }) => {
        event.messages = withoutRepeatedReports(event.messages as RequestMessage[]);
      };
      ctx.session.hook("context", async (event) => {
        if (isWokenByStoppedWorkers(event.messages as RequestMessage[], workers)) {
          // opencode discards this request. With `resume`, it goes on if the user has written something
          // in the meantime. If it fails, the agent runs, which is better than an error in its session
          await ctx.session
            .interrupt({ sessionID: event.sessionID, resume: true })
            .catch(() => undefined);
        }
        removeRepeatedReports(event);
      });
      ctx.session.hook("compaction", removeRepeatedReports);
      ctx.session.hook("generate", removeRepeatedReports);

      ctx.tool.transform((editor) => {
        editor.add({
          name: "moa_fusion",
          // Stay on the native tool list: behind Code Mode the description is
          // truncated and the synthesis instructions land in the sandbox.
          options: { codemode: false },
          description: TOOL_DESCRIPTION,
          input: ARGS_JSON_SCHEMA,
          output: { type: "string" },
          execute: async (args, toolCtx) => {
            if (workers.sessions.has(String(toolCtx.sessionID))) {
              return { output: WORKER_REFUSAL, metadata: { partial: true } };
            }
            const { messageID, signal } = toolCtx;
            signal.addEventListener("abort", () => workers.stopped.add(messageID), { once: true });

            return runMoaFusion(args as MoaArgs, options, {
              runWorker: createV2WorkerRunner(ctx.session, ctx.agent, workers),
              listProviders: async () => {
                const [providersRes, modelsRes] = await Promise.all([
                  ctx.provider?.list
                    ? ctx.provider.list().catch(() => ({ data: [] }))
                    : Promise.resolve({ data: [] }),
                  ctx.model?.list
                    ? ctx.model.list().catch(() => ({ data: [] }))
                    : Promise.resolve({ data: [] }),
                ]);
                const providers =
                  (
                    providersRes as {
                      data?: Array<{ id: string; models?: Record<string, unknown> }>;
                    }
                  )?.data ?? [];
                const map = new Map<string, { id: string; models: Record<string, unknown> }>();
                for (const p of providers) {
                  map.set(p.id, { id: p.id, models: { ...(p.models || {}) } });
                }
                const models =
                  (modelsRes as { data?: Array<{ id: string; providerID: string }> })?.data ?? [];
                for (const m of models) {
                  let p = map.get(m.providerID);
                  if (!p) {
                    p = { id: m.providerID, models: {} };
                    map.set(m.providerID, p);
                  }
                  p.models[m.id] = {};
                }
                return [...map.values()];
              },
              sessionID: String(toolCtx.sessionID),
              abort: signal,
              notify: async (title) => {
                await toolCtx.progress({ title });
              },
            });
          },
        });
      });

      return () => {
        workers.unloading = true;
      };
    },
  });
}

export const MoaFusionPluginV2 = createMoaFusionV2();
