/** The plugin in real servers of opencode V1. */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  type Lab,
  openLab,
  removeLabs,
  type Script,
  textOf,
  times,
  until,
  versionsToTest,
} from "./lab.js";

setDefaultTimeout(60_000);
afterAll(removeLabs);

const ANSWER = "ANSWER: the cache is keyed by path.";
const isWorker = ({ model }: { model: string }) => model.startsWith("w");

/** Each worker reads a file five times and then answers, which takes about 5 seconds. */
const worker: Script = ({ messages }) => {
  const steps = messages.filter(({ role }) => role === "tool").length;
  if (steps === 5) return { text: ANSWER, delay: 800 };
  return { calls: [{ name: "read", args: { filePath: "notes.txt" } }], delay: 800 };
};

/** The agent sends its prompt to the workers, and after that it only answers. */
const script: Script = (request, previous) => {
  if (isWorker(request)) return worker(request, previous);
  if (request.tools.length === 0) return { text: "title" };
  if (request.messages.some(({ role }) => role === "tool")) return { text: "DONE" };
  const prompt = textOf({ ...request, messages: request.messages.slice(-1) });
  const args = prompt === "SHORT-TIME" ? { prompt, timeoutMs: 2000 } : { prompt };
  return { calls: [{ name: "moa_fusion", args }] };
};

const versions = await versionsToTest(1, ["1.18.29", "latest"]);

describe.each(versions)("moa_fusion in opencode %s [E2E]", (version) => {
  // The tests share the lab, because opencode V1 takes a while to start
  let lab: Lab;
  beforeAll(async () => {
    lab = await openLab({ version, script });
  }, 300_000);

  const requests = (prompt: string) =>
    lab.requests.filter((request) => textOf(request).includes(prompt));
  const workerRequests = (prompt: string) => requests(prompt).filter(isWorker).length;
  const lastRequest = (prompt: string) =>
    requests(prompt)
      .filter((request) => !isWorker(request) && request.tools.length > 0)
      .at(-1);

  const start = async (prompt: string) => {
    const { id } = await lab.api<{ id: string }>("POST", "/session", { title: "test" });
    const model = { providerID: "fake", modelID: "main" };
    const parts = [{ type: "text", text: prompt }];
    return { id, finished: lab.api("POST", `/session/${id}/message`, { model, parts }) };
  };
  const expectNoMoreWork = async (prompt: string) => {
    const before = workerRequests(prompt);
    await Bun.sleep(4000);
    expect(workerRequests(prompt)).toBe(before);
  };

  it("Given two workers that use tools When they answer Then the agent reads both answers", async () => {
    await (await start("ENOUGH-TIME")).finished;
    expect(workerRequests("ENOUGH-TIME")).toBe(12);
    expect(times(lastRequest("ENOUGH-TIME"), ANSWER)).toBe(2);
  });

  it("Given workers that take longer than timeoutMs When their time runs out Then they stop", async () => {
    await (await start("SHORT-TIME")).finished;
    expect(times(lastRequest("SHORT-TIME"), "failed: timeout")).toBe(2);
    await expectNoMoreWork("SHORT-TIME");
  });

  it("Given workers that run When the user stops the agent Then they stop", async () => {
    const { id, finished } = await start("STOPPED");
    await until(() => workerRequests("STOPPED") >= 2, "the workers run");
    await Bun.sleep(1000);
    await lab.api("POST", `/session/${id}/abort`);
    await finished;
    await expectNoMoreWork("STOPPED");
  });
});
