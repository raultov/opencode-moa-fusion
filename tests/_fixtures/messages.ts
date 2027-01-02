/** Messages of a request to the model, as opencode V2 gives them to the `context` hook. */
import type { RequestMessage } from "../../src/workerReports.js";

export const user = (text: string): RequestMessage => ({
  role: "user",
  content: [{ type: "text", text }],
});

export const assistant = (text: string): RequestMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
});

/** The ID of every call: some providers repeat them in other messages and sessions. */
const CALL_ID = "functions.moa_fusion:0";

export const toolCall = (messageID: string, name = "moa_fusion"): RequestMessage => {
  const part = { type: "tool-call", id: CALL_ID, name, input: {} };
  return { id: messageID, role: "assistant", content: [part] };
};

export const toolResult = (value: unknown, name = "moa_fusion"): RequestMessage => {
  const part = { type: "tool-result", id: CALL_ID, name, result: { type: "text", value } };
  return { role: "tool", content: [part] };
};

/** What opencode adds to a session when one of its child sessions ends. */
export const report = (
  childID: string,
  body: string,
  { state = "completed", tag = "background-result" } = {},
): RequestMessage => ({
  role: "user",
  content: [
    {
      type: "text",
      text: `<${tag} sessionID="${childID}" state="${state}" description="moa:m">\n${body}\n</${tag}>`,
    },
  ],
  metadata: { source: "subagent", childID, agent: "general", state },
});
