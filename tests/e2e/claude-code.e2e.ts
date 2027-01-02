/**
 * The agent is a model of Claude Code, which keeps its own copy of the conversation. This runs the
 * real `claude`, if it is installed, with its own home and a key that is not valid, against an API
 * of Anthropic that this file simulates. It does not use any account.
 */
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  type Lab,
  REPORTS_SINCE,
  removeLabs,
  type Script,
  until,
  versionsToTest,
  withLab,
} from "./lab.js";

setDefaultTimeout(180_000);
afterAll(removeLabs);

const ONE = "ANSWER-ONE: the cache is keyed by path.";
const TWO = "ANSWER-TWO: the cache is keyed by hash.";
const TOOL = "mcp__opencode__moa_fusion";

type Block = { type: string; text?: string };
type ClaudeRequest = {
  model: string;
  messages: Array<{ role: string; content: string | Block[] }>;
  tools?: Array<{ name: string }>;
};

const times = (request: ClaudeRequest | undefined, text: string) =>
  JSON.stringify(request?.messages ?? []).split(text).length - 1;

/** An API like the one of Anthropic. Claude calls moa_fusion once, and after that it only answers. */
function serveClaude(requests: ClaudeRequest[]) {
  const reply = (model: string, block: object, delta: object, stop_reason: string) => {
    const usage = { input_tokens: 10, output_tokens: 1 };
    const message = { id: `msg_${crypto.randomUUID()}`, type: "message", role: "assistant", model };
    const events = [
      { type: "message_start", message: { ...message, content: [], stop_reason: null, usage } },
      { type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_delta", index: 0, delta },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason }, usage },
      { type: "message_stop" },
    ];
    const lines = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    return new Response(lines.join(""), { headers: { "content-type": "text/event-stream" } });
  };

  return Bun.serve({
    port: 0,
    idleTimeout: 120,
    fetch: async (httpRequest) => {
      const { pathname } = new URL(httpRequest.url);
      if (pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 100 });
      if (!pathname.endsWith("/messages")) return Response.json({}, { status: 404 });
      const request = (await httpRequest.json()) as ClaudeRequest;
      const isAgent = request.tools?.some(({ name }) => name === TOOL) ?? false;
      if (isAgent) requests.push(request);
      if (isAgent && times(request, '"tool_use"') === 0) {
        const block = { type: "tool_use", id: `toolu_${requests.length}`, name: TOOL, input: {} };
        const delta = { type: "input_json_delta", partial_json: '{"prompt":"analyze"}' };
        return reply(request.model, block, delta, "tool_use");
      }
      const delta = { type: "text_delta", text: isAgent ? "DONE" : "title" };
      return reply(request.model, { type: "text", text: "" }, delta, "end_turn");
    },
  });
}

/** Connect opencode to Claude Code, and return one of its models. */
async function connect(lab: Lab): Promise<string> {
  type Models = { data: Array<{ id: string; providerID: string }> };
  const models = async () =>
    (await lab.api<Models>("GET", "/api/model")).data
      .filter(({ providerID }) => providerID === "claude-agent")
      .map(({ id }) => id);

  await models();
  const route = "/api/integration/claude-agent/connect/external";
  const tryToConnect = () =>
    lab.api("POST", route, { methodID: "claude-login" }).then(
      () => true,
      () => false,
    );
  await until(tryToConnect, "opencode connects to Claude Code");
  await until(async () => (await models()).length > 0, "Claude Code lists its models", 60_000);
  return (await models()).find((id) => id.includes("sonnet")) ?? (await models())[0];
}

const versions = Bun.which("claude") ? await versionsToTest(2, ["latest"], REPORTS_SINCE) : [];

describe.each(versions)("moa_fusion with Claude Code in opencode %s [E2E]", (version) => {
  const withClaude = async (
    workerDelay: number,
    test: (lab: Lab, session: string, requests: ClaudeRequest[]) => Promise<void>,
  ) => {
    const requests: ClaudeRequest[] = [];
    const api = serveClaude(requests);
    const script: Script = ({ model }) =>
      model.startsWith("w")
        ? { text: model === "w1" ? ONE : TWO, delay: workerDelay }
        : { text: "title" };
    const env = {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.port}`,
      ANTHROPIC_API_KEY: "not-valid",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
    };
    try {
      await withLab({ version, script, env }, async (lab) =>
        test(lab, await lab.session(await connect(lab), "claude-agent"), requests),
      );
    } finally {
      api.stop(true);
    }
  };

  it("Given two workers When they answer Then Claude has each answer once, also later and in a summary", () =>
    withClaude(0, async (lab, session, requests) => {
      const answersRead = () => [times(requests.at(-1), ONE), times(requests.at(-1), TWO)];
      await lab.ask("go", session);
      expect(answersRead()).toEqual([1, 1]);

      await lab.ask("and now?", session);
      expect(answersRead()).toEqual([1, 1]);
      // opencode sends the conversation again, as this, if it is not the one that Claude Code has
      expect(times(requests.at(-1), "<conversation-checkpoint>")).toBe(0);

      const before = requests.length;
      await lab.api("POST", `/api/session/${session}/compact`, {});
      await lab.wait(session);
      const summary = requests[before];
      expect([times(summary, ONE), times(summary, TWO)]).toEqual([1, 1]);
    }));

  it("Given workers that run When the user presses Esc Then Claude does not go on until the next prompt", () =>
    withClaude(5000, async (lab, session, requests) => {
      await lab.prompt(session, "go");
      await lab.workersRun();
      await lab.interrupt(session);
      await Bun.sleep(6000);
      expect(requests).toHaveLength(1);

      await lab.ask("and now?", session);
      expect(requests).toHaveLength(2);
      expect(times(requests.at(-1), "and now?")).toBe(1);
    }));
});
