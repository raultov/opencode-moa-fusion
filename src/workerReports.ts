/**
 * Since V2 2.3.0, opencode reports the end of every child session to its parent: it adds the last
 * answer of the child as a message, and starts the agent if it is idle. The answer of a worker is
 * already in the result of `moa_fusion`, so the agent would read each one twice, in every request.
 *
 * opencode has no option against it, so these functions work on the messages of a request to the
 * model. The transcript keeps the reports: the TUI shows each one as a line that opens the worker.
 */
import type { V2Workers } from "./callModelV2.js";

/** A message of a request to the model. The types of V2 2.0.26 do not have `metadata`. */
export type RequestMessage = {
  id?: string;
  role: string;
  content: ReadonlyArray<{ type: string; text?: string; result?: { value?: unknown } }>;
  metadata?: Record<string, unknown>;
};

/** The child session that a message reports on, if it is a report. */
function reportedSession({ metadata }: RequestMessage): string | undefined {
  return metadata?.source === "subagent" ? String(metadata.childID) : undefined;
}

/** What came after the last message of the agent. */
function sinceLastAnswer<M extends RequestMessage>(messages: readonly M[]): M[] {
  return messages.slice(messages.map(({ role }) => role).lastIndexOf("assistant") + 1);
}

/**
 * Whether a result of `moa_fusion` already says what the report does. It may not: opencode cuts long
 * results, and a worker can answer again if the user writes in its session.
 */
function isRepeated(message: RequestMessage, results: readonly string[]): boolean {
  const sessionID = reportedSession(message);
  if (!sessionID) return false;
  const text = message.content.map((part) => part.text ?? "").join("");
  // Without its first and last lines, a tag whose name depends on the version
  const answer = text.slice(text.indexOf("\n") + 1, text.lastIndexOf("\n"));

  return results.some((result) => {
    const worker = result.split(`, session: ${sessionID}, `)[1];
    if (worker === undefined) return false;
    if (message.metadata?.state !== "completed") return worker.startsWith("failed: ");
    const output = worker.slice(worker.indexOf("\n", worker.indexOf("<worker_output ")) + 1);
    return output.startsWith(`${answer}\n</worker_output>`);
  });
}

/** The messages without the reports that repeat a result of `moa_fusion`. */
export function withoutRepeatedReports<M extends RequestMessage>(messages: M[]): M[] {
  if (!messages.some(reportedSession)) return messages;
  const results = messages
    .filter((message) => message.role === "tool")
    .flatMap((message) => message.content.map((part) => part.result?.value))
    .filter((value) => typeof value === "string");
  const kept = messages.filter((message) => !isRepeated(message, results));
  // If only reports started this request, without them it would end in the last answer of the agent,
  // and models reject that
  return kept.at(-1)?.role === "assistant" ? [...kept, ...sinceLastAnswer(messages)] : kept;
}

/**
 * Whether the agent only runs because workers have stopped, after the user stopped the agent while
 * it waited for them. Anything else that has happened since then is a reason to go on.
 */
export function isWokenByStoppedWorkers(
  messages: readonly RequestMessage[],
  { sessions, stopped }: Pick<V2Workers, "sessions" | "stopped">,
): boolean {
  const recent = sinceLastAnswer(messages);
  const lastAnswer = messages.at(-recent.length - 1);
  if (!stopped.has(lastAnswer?.id ?? "")) return false;

  const inputs = recent.filter(({ role }) => role === "user");
  return (
    inputs.length > 0 &&
    inputs.every((input) => {
      const sessionID = reportedSession(input) ?? "";
      const firstReport = messages.find((message) => reportedSession(message) === sessionID);
      // After its first report, a worker only runs if the user writes in its session
      return sessions.has(sessionID) && input === firstReport;
    })
  );
}
