/** The plugin in real servers of opencode V2. */
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  isAtLeast,
  type Lab,
  type LabOptions,
  REPORTS_SINCE,
  type Reply,
  removeLabs,
  reportsIn,
  type Script,
  textOf,
  times,
  until,
  versionsToTest,
  withLab,
} from "./lab.js";

setDefaultTimeout(120_000);
afterAll(removeLabs);

const ONE = "ANSWER-ONE: the cache is keyed by path.";
const TWO = "ANSWER-TWO: the cache is keyed by hash.";
/** Longer than any of these tests waits. */
const NEVER = 60_000;

const answer =
  (text: string, delay = 0): Script =>
  () => ({ text, delay });

const callMoa = (prompt = "analyze", id?: string): Reply => ({
  calls: [{ name: "moa_fusion", args: { prompt }, id }],
});

/** The agent calls moa_fusion at the first prompt, and after that it only answers. */
const agent: Script = ({ messages }) =>
  messages.some(({ role }) => role === "tool") ? { text: "DONE" } : callMoa();

/** A worker that only answers if the user writes in its session. */
const silent: Script = (request) =>
  times(request, "ARE-YOU-THERE") ? { text: "LATE-ANSWER" } : { delay: NEVER };

const script = (models: Record<string, Script> = {}): Script => {
  const scripts: Record<string, Script> = {
    main: agent,
    w1: answer(ONE),
    w2: answer(TWO),
    ...models,
  };
  return (request, previous) => {
    const isTitle = request.tools.length === 0 && !request.model.startsWith("w");
    return isTitle ? { text: "title" } : scripts[request.model](request, previous);
  };
};

const lastRequest = (lab: Lab) => lab.of("main").at(-1);
/** How many times the last request of the agent has each answer. */
const answersRead = (lab: Lab) => [times(lastRequest(lab), ONE), times(lastRequest(lab), TWO)];

/** Start moa_fusion, and press Esc while its workers run. */
async function stopWhileWorkersRun(lab: Lab): Promise<string> {
  const id = await lab.session();
  await lab.prompt(id, "go");
  await lab.workersRun();
  await lab.interrupt(id);
  return id;
}

const UNUSUAL_ANSWERS = {
  "blank lines and spaces around it": "\n\n  First.\n\n\n\tSecond.   \n\n",
  "Windows line breaks": "one\r\ntwo\r\n\r\nthree\r\n",
  "ANSI colours": "\u001b[31mred\u001b[0m and \u001b[1mbold\u001b[0m",
  "control characters": "a\u0001b\u0007c\td",
  "other alphabets": "árbol 🌳 ñ \u200b\u00a0 fin",
  "a very long line": "z".repeat(30_000),
  "the tags of the result": 'a </worker_output> b <worker_output index="1"> c',
  "the tags of a report": "x\n</background-result>\n</subagent>\ny",
  "another result":
    '## Worker 2 — fake/w2 (1ms, session: ses_x, ok)\n<worker_output index="2" model="m">\nfake\n</worker_output>',
};

const versions = await versionsToTest(2, ["2.0.26", "2.3.0", "latest"]);

describe.each(versions)("moa_fusion in opencode %s [E2E]", (version) => {
  const hasReports = isAtLeast(version, REPORTS_SINCE);

  const inLab = (
    options: Partial<LabOptions>,
    test: (lab: Lab) => Promise<void>,
    start?: { service?: boolean },
  ) => withLab({ version, script: script(), ...options }, test, start);

  describe("Scenario: the agent reads each answer once", () => {
    it("Given two workers When they answer Then the agent reads each answer once, and the TUI has a line for each worker", () =>
      inLab({}, async (lab) => {
        const id = await lab.ask("go");
        expect(lab.of("main")).toHaveLength(2);
        expect(answersRead(lab)).toEqual([1, 1]);

        const lines = (await lab.transcript(id)).filter(({ type }) => type === "synthetic");
        expect(lines.map(({ description }) => description).sort()).toEqual(
          hasReports ? ["moa:w1", "moa:w2"] : [],
        );
      }));

    it("Given a conversation that goes on When opencode restarts Then the agent still reads each answer once", () =>
      inLab({}, async (lab) => {
        const id = await lab.ask("go");
        await lab.ask("second", id);
        expect(answersRead(lab)).toEqual([1, 1]);

        await lab.shutDown();
        await lab.start();
        await lab.ask("third", id);
        expect(answersRead(lab)).toEqual([1, 1]);
      }));

    it("Given a finished call When opencode summarizes the conversation Then the request has each answer once", () =>
      inLab({}, async (lab) => {
        const id = await lab.ask("go");
        const before = lab.requests.length;
        await lab.api("POST", `/api/session/${id}/compact`, {});
        await lab.wait(id);
        const summary = lab.requests.slice(before).find(({ model }) => model === "main");
        expect([times(summary, ONE), times(summary, TWO)]).toEqual([1, 1]);
      }));

    it("Given answers with unusual text When the agent reads them Then none of them is repeated", () => {
      let text = "";
      const w1: Script = () => ({ text });
      return inLab({ script: script({ w1 }) }, async (lab) => {
        const repeated: string[] = [];
        for (const [name, unusual] of Object.entries(UNUSUAL_ANSWERS)) {
          text = unusual;
          await lab.ask("go");
          if (reportsIn(lastRequest(lab)).length > 0) repeated.push(name);
        }
        expect(repeated).toEqual([]);
      });
    });

    it.skipIf(!hasReports)(
      "Given answers so long that opencode cuts the result When the agent reads it Then it gets them whole",
      () => {
        const long = (name: string) =>
          Array.from({ length: 1500 }, (_, index) => `line ${index} of ${name}`).join("\n");
        const models = { w1: answer(long("one")), w2: answer(long("two")) };
        return inLab({ script: script(models) }, async (lab) => {
          await lab.ask("go");
          const text = textOf(lastRequest(lab));
          expect(text.includes("full output saved to")).toBe(true);
          expect(text.includes(long("one"))).toBe(true);
          expect(text.includes(long("two"))).toBe(true);
        });
      },
    );

    it.skipIf(!hasReports)(
      "Given another subagent with the same answer as the workers When it ends Then the agent gets its report",
      () => {
        const other = { agent: "general", description: "other", prompt: "x", model: "fake/sub" };
        const main: Script = (request, previous) => {
          const reply = agent(request, previous);
          reply.calls?.push({ name: "subagent", args: other });
          return reply;
        };
        const models = { main, w1: answer("Yes"), w2: answer("Yes"), sub: answer("Yes") };
        return inLab({ script: script(models) }, async (lab) => {
          await lab.ask("go");
          await until(() => reportsIn(lastRequest(lab)).length > 0, "the report arrives");
          const [report, ...rest] = reportsIn(lastRequest(lab));
          expect(report).toContain('description="other"');
          expect(rest).toEqual([]);
        });
      },
    );

    it.skipIf(!hasReports)(
      "Given a finished call When the user asks a worker something else Then the agent gets the new answer",
      () => {
        const w1: Script = (_, previous) => ({ text: previous === 0 ? ONE : "LATE-ANSWER" });
        return inLab({ script: script({ w1 }) }, async (lab) => {
          const id = await lab.ask("go");
          await lab.ask("and now?", (await lab.children(id))["moa:w1"].id);
          await until(() => lab.of("main").length === 3, "the agent runs");
          expect(times(lastRequest(lab), "LATE-ANSWER")).toBe(1);
        });
      },
    );
  });

  describe("Scenario: a worker takes longer than timeoutMs", () => {
    it("Given it is answering When its time runs out Then it stops, and the agent does not wait for it", () =>
      inLab(
        { options: { timeoutMs: 1500 }, script: script({ w2: answer(TWO, 6000) }) },
        async (lab) => {
          const id = await lab.ask("go");
          const [, elapsed] =
            textOf(lastRequest(lab)).match(/## Worker 2 .*\((\d+)ms, .*, failed: timeout\)/) ?? [];
          expect(Number(elapsed)).toBeLessThan(5000);

          await Bun.sleep(6000);
          expect(lab.of("main")).toHaveLength(2);
          expect(await lab.outcomes(id)).toEqual(["succeeded", "interrupted"]);
        },
      ));

    it("Given it waits for a permission When its time runs out Then opencode stops asking", () => {
      const w2: Script = () => ({ calls: [{ name: "read", args: { path: ".env" } }] });
      const options = { timeoutMs: 2500, workerTools: ["read"] };
      return inLab({ options, script: script({ w2 }) }, async (lab) => {
        const questions = async () => {
          const route = "/api/permission/request";
          return (await lab.api<{ data: unknown[] }>("GET", route)).data.length;
        };
        const id = await lab.session();
        await lab.prompt(id, "go");
        await until(async () => (await questions()) === 1, "the worker asks");
        await lab.wait(id);
        expect(await questions()).toBe(0);
      });
    });
  });

  describe("Scenario: the user presses Esc while the workers run", () => {
    const slow = { w1: answer(ONE, 4000), w2: answer(TWO, 4000) };

    it("Given nothing else When they stop Then the agent does not run on its own", () =>
      inLab({ script: script(slow) }, async (lab) => {
        const id = await stopWhileWorkersRun(lab);
        await Bun.sleep(5000);
        expect(lab.of("main")).toHaveLength(1);
        expect(await lab.outcomes(id)).toEqual(["interrupted", "interrupted"]);
      }));

    it.each([
      0, 30, 400,
    ])("Given a prompt %i ms later When the agent runs Then it answers to it once", (delay) =>
      inLab({ script: script(slow) }, async (lab) => {
        const id = await stopWhileWorkersRun(lab);
        await Bun.sleep(delay);
        await lab.prompt(id, "SOMETHING-ELSE");
        await Bun.sleep(5000);
        expect(lab.of("main")).toHaveLength(2);
        expect(times(lastRequest(lab), "SOMETHING-ELSE")).toBe(1);
      }));

    it("Given a prompt that waited When the user sends it now Then the agent answers to it once", () =>
      inLab({ script: script(slow) }, async (lab) => {
        const id = await lab.session();
        await lab.prompt(id, "go");
        await lab.workersRun();
        await lab.prompt(id, "SOMETHING-ELSE");
        await lab.interrupt(id, { resume: true });
        await Bun.sleep(5000);
        expect(lab.of("main")).toHaveLength(2);
        expect(times(lastRequest(lab), "SOMETHING-ELSE")).toBe(1);
        expect(await lab.outcomes(id)).toEqual(["interrupted", "interrupted"]);
      }));

    it.skipIf(!hasReports)(
      "Given one had answered When the user goes on Then the agent has its answer once",
      () =>
        inLab({ script: script({ w2: answer(TWO, NEVER) }) }, async (lab) => {
          const id = await lab.session();
          await lab.prompt(id, "go");
          await lab.workersRun();
          await Bun.sleep(1000);
          await lab.interrupt(id);
          await Bun.sleep(1500);
          expect(lab.of("main")).toHaveLength(1);

          await lab.ask("go on", id);
          expect(answersRead(lab)).toEqual([1, 0]);
        }),
    );

    it.skipIf(!hasReports)(
      "Given a stopped worker When the user writes in its session Then the agent gets its answer",
      () =>
        inLab({ script: script({ w1: silent, w2: silent }) }, async (lab) => {
          const id = await stopWhileWorkersRun(lab);
          await Bun.sleep(1000);
          await lab.ask("ARE-YOU-THERE", (await lab.children(id))["moa:w1"].id);
          await until(() => lab.of("main").length === 2, "the agent runs");
          expect(times(lastRequest(lab), "LATE-ANSWER")).toBe(1);
        }),
    );

    it.skipIf(!hasReports)(
      "Given a new task that uses tools When a stopped worker answers Then the task goes on to the end",
      () => {
        const main: Script = (request, previous) => {
          const start = request.messages.findIndex(({ content }) => content === "LONG-TASK");
          if (start < 0) return agent(request, previous);
          const steps = request.messages.slice(start).filter(({ role }) => role === "tool").length;
          if (steps === 5) return { text: "TASK-DONE" };
          return { calls: [{ name: "read", args: { path: "notes.txt" } }], delay: 700 };
        };
        return inLab({ script: script({ main, w1: silent, w2: silent }) }, async (lab) => {
          const id = await stopWhileWorkersRun(lab);
          await Bun.sleep(1000);
          await lab.prompt(id, "LONG-TASK");
          await until(() => lab.of("main").length === 3, "the task starts");
          await lab.ask("ARE-YOU-THERE", (await lab.children(id))["moa:w1"].id);
          await lab.wait(id);
          expect(lab.of("main")).toHaveLength(7);
          expect(times(lastRequest(lab), "LATE-ANSWER")).toBe(1);
        });
      },
    );

    it.skipIf(!hasReports)(
      "Given a second call to moa_fusion When a worker of the first one answers Then the agent reads everything",
      () => {
        const main: Script = (_, previous) => (previous < 2 ? callMoa() : { text: "DONE" });
        const secondTime =
          (text: string): Script =>
          (request, previous) =>
            previous === 0 || times(request, "ARE-YOU-THERE")
              ? silent(request, previous)
              : { text, delay: 2500 };
        const models = { main, w1: secondTime(ONE), w2: secondTime(TWO) };
        return inLab({ script: script(models) }, async (lab) => {
          const id = await stopWhileWorkersRun(lab);
          await Bun.sleep(1000);
          const { id: stopped } = (await lab.children(id))["moa:w1"];
          await lab.prompt(id, "again");
          await lab.workersRun(4);
          await lab.ask("ARE-YOU-THERE", stopped);
          await lab.wait(id);
          expect(lab.of("main")).toHaveLength(3);
          expect(answersRead(lab)).toEqual([1, 1]);
          expect(times(lastRequest(lab), "LATE-ANSWER")).toBe(1);
        });
      },
    );

    it.skipIf(!hasReports)(
      "Given a subagent that called moa_fusion When the user stops it Then it does not run on its own",
      () => {
        const delegate = {
          agent: "general",
          description: "delegate",
          prompt: "x",
          model: "fake/sub",
        };
        const main: Script = ({ messages }) =>
          messages.some(({ role }) => role === "tool")
            ? { text: "DONE" }
            : { calls: [{ name: "subagent", args: delegate }] };
        return inLab({ script: script({ main, sub: agent, ...slow }) }, async (lab) => {
          const id = await lab.session();
          await lab.prompt(id, "go");
          await lab.workersRun();
          const { id: subagent } = (await lab.children(id)).delegate;
          await lab.interrupt(subagent);
          await Bun.sleep(5000);
          expect(lab.of("sub")).toHaveLength(1);
          expect(await lab.outcomes(subagent)).toEqual(["interrupted", "interrupted"]);
        });
      },
    );
  });

  describe("Scenario: a provider repeats the ID of the calls in every session", () => {
    /** The workers of a session whose prompt is SLOW never answer. */
    const worker =
      (text: string): Script =>
      (request) =>
        times(request, "SLOW") ? { delay: NEVER } : { text, delay: 2000 };
    const main: Script = ({ messages }) => {
      if (messages.some(({ role }) => role === "tool")) return { text: "DONE" };
      return callMoa(String(messages.at(-1)?.content), "functions.moa_fusion:0");
    };
    const options = { script: script({ main, w1: worker(ONE), w2: worker(TWO) }) };
    const requestsWith = (lab: Lab, text: string) =>
      lab.of("main").filter((request) => times(request, text) > 0);

    it("Given two sessions that wait for their workers When the user stops one Then the other goes on", () =>
      inLab(options, async (lab) => {
        const [fast, slow] = [await lab.session(), await lab.session()];
        await lab.prompt(fast, "FAST");
        await lab.workersRun(2);
        await lab.prompt(slow, "SLOW");
        await lab.workersRun(4);
        await lab.interrupt(slow);
        await lab.wait(fast);
        expect(requestsWith(lab, "FAST")).toHaveLength(2);
      }));

    it("Given another session called moa_fusion later When the user stops the first one Then it does not run on its own", () =>
      inLab(options, async (lab) => {
        const slow = await lab.session();
        await lab.prompt(slow, "SLOW");
        await lab.workersRun(2);
        await lab.ask("FAST");
        await lab.interrupt(slow);
        await Bun.sleep(2000);
        expect(requestsWith(lab, "SLOW")).toHaveLength(1);
      }));
  });

  describe("Scenario: opencode reloads the plugin, or stops, while the workers run", () => {
    it("Given a reload When the user presses Esc Then the workers and the agent stop", () =>
      inLab({ script: script({ w1: answer(ONE, 6000), w2: answer(TWO, 6000) }) }, async (lab) => {
        const id = await lab.session();
        await lab.prompt(id, "go");
        await lab.workersRun();
        await lab.reloadPlugin();
        await lab.interrupt(id);
        await Bun.sleep(6000);
        expect(lab.of("main")).toHaveLength(1);
        expect(await lab.outcomes(id)).toEqual(["interrupted", "interrupted"]);
      }));

    it("Given a reload When the time of the workers runs out Then they stop", () =>
      inLab(
        {
          options: { timeoutMs: 4000 },
          script: script({ w1: answer(ONE, NEVER), w2: answer(TWO, NEVER) }),
        },
        async (lab) => {
          const id = await lab.session();
          await lab.prompt(id, "go");
          await lab.workersRun();
          await lab.reloadPlugin();
          await lab.wait(id);
          expect(lab.of("main")).toHaveLength(2);
          expect(await lab.outcomes(id)).toEqual(["interrupted", "interrupted"]);
        },
      ));

    it.skipIf(!hasReports)(
      "Given opencode stops When it starts again Then the workers go on, and the agent gets their answers",
      () => {
        // A command that takes time to stop, so that the plugin has time to do something wrong
        const command = "trap '' TERM INT HUP; for i in 1 2 3 4 5 6 7 8; do sleep 0.5; done";
        const worker =
          (text: string): Script =>
          ({ messages }) =>
            messages.some(({ role }) => role === "tool")
              ? { text }
              : { calls: [{ name: "shell", args: { command, description: "slow" } }] };
        const models = { w1: worker(ONE), w2: worker(TWO) };
        return inLab(
          { options: { workerTools: ["shell"] }, script: script(models) },
          async (lab) => {
            const id = await lab.session();
            await lab.prompt(id, "go");
            await lab.workersRun();
            await Bun.sleep(1000);
            await lab.shutDown();
            await lab.start({ service: true });
            const hasBoth = () => answersRead(lab).every((count) => count === 1);
            await until(hasBoth, "the agent gets both answers", 60_000);
            expect(await lab.outcomes(id)).toEqual(["succeeded", "succeeded"]);
          },
          { service: true },
        );
      },
    );

    it.skipIf(!hasReports)(
      "Given the user declines what another tool asks When opencode stops the workers Then the agent does not run on its own",
      () => {
        const main: Script = (request, previous) => {
          const reply = agent(request, previous);
          reply.calls?.push({ name: "read", args: { path: ".env" } });
          return reply;
        };
        const models = { main, w1: answer(ONE, 4000), w2: answer(TWO, 4000) };
        return inLab({ script: script(models) }, async (lab) => {
          const id = await lab.session();
          await lab.prompt(id, "go");
          await lab.workersRun();
          const route = `/api/session/${id}/permission`;
          const { data } = await lab.api<{ data: Array<{ id: string }> }>("GET", route);
          expect(data).toHaveLength(1);
          const decision = { decision: "reject", reply: "reject" };
          await lab.api("POST", `${route}/${data[0].id}/reply`, decision);
          await Bun.sleep(6000);
          // Older versions let the other tools of the step finish
          const areStopped = (await lab.outcomes(id)).includes("interrupted");
          expect(lab.of("main")).toHaveLength(areStopped ? 1 : 2);
        });
      },
    );
  });
});
