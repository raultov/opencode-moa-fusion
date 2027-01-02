/**
 * Esc at many different moments in opencode V2, because a race only shows sometimes.
 *
 * Variables: those of `lab.ts`, and E2E_ROUNDS, the number of times that each test presses Esc.
 */
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  type Lab,
  removeLabs,
  type Script,
  textOf,
  until,
  versionsToTest,
  withLab,
} from "./lab.js";

const ROUNDS = Number(process.env.E2E_ROUNDS ?? 40);

setDefaultTimeout(60_000 + ROUNDS * 3000);
afterAll(removeLabs);

/** The agent sends its prompt to the workers, and after that it only answers. */
const script =
  (workerDelay: () => number): Script =>
  ({ model, messages, tools }) => {
    if (model.startsWith("w")) return { text: "ANSWER", delay: workerDelay() };
    if (tools.length === 0) return { text: "title" };
    if (messages.some(({ role }) => role === "tool")) return { text: "DONE" };
    const prompt = String(messages.at(-1)?.content);
    return { calls: [{ name: "moa_fusion", args: { prompt } }] };
  };

/** Start moa_fusion with a prompt that no other session has, and wait until its workers run. */
async function startRound(lab: Lab, round: number) {
  const prompt = `ROUND-${round}-`;
  const requests = () => lab.requests.filter((request) => textOf(request).includes(prompt));
  const ofAgent = () =>
    requests().filter(({ model, tools }) => model === "main" && tools.length > 0);
  const id = await lab.session();
  await lab.prompt(id, prompt);
  const workers = () => requests().filter(({ model }) => model.startsWith("w")).length;
  await until(() => workers() === 2, "the workers run");
  return { id, ofAgent };
}

const versions = await versionsToTest(2, ["2.3.0", "latest"]);

describe.each(versions)("Esc at any moment in opencode %s [E2E]", (version) => {
  it(`Given a prompt right after Esc When the agent runs Then it answers to it once (${ROUNDS} times)`, () =>
    withLab({ version, script: script(() => 60_000) }, async (lab) => {
      const wrong: string[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const { id, ofAgent } = await startRound(lab, round);
        await Bun.sleep(Math.random() * 60);
        await lab.interrupt(id);
        await Bun.sleep(Math.random() * 45);
        await lab.prompt(id, "NEXT");
        await Bun.sleep(300);
        await lab.wait(id);
        const answered = ofAgent().filter((request) => textOf(request).includes("NEXT")).length;
        if (answered !== 1 || ofAgent().length !== 2) {
          wrong.push(`round ${round}: ${ofAgent().length} requests, ${answered} with the prompt`);
        }
      }
      expect(wrong).toEqual([]);
    }));

  it(`Given workers that are finishing When the user presses Esc Then the agent does not run on its own (${ROUNDS} times)`, () =>
    withLab({ version, script: script(() => 150 + Math.random() * 60) }, async (lab) => {
      const wrong: string[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const { id, ofAgent } = await startRound(lab, round);
        await Bun.sleep(130 + Math.random() * 90);
        await lab.interrupt(id);
        const stoppedAt = Date.now();
        await Bun.sleep(500);
        // The agent can have sent a request just before Esc
        const later = ofAgent().filter(({ at }) => at > stoppedAt + 20).length;
        if (later > 0) wrong.push(`round ${round}: ${later} requests after Esc`);
      }
      expect(wrong).toEqual([]);
    }));
});
