import { describe, expect, it } from "bun:test";
import { buildOutputText } from "../src/core.js";
import type { WorkerResult } from "../src/types.js";
import { isWokenByStoppedWorkers, withoutRepeatedReports } from "../src/workerReports.js";
import { assistant, report, toolCall, toolResult, user } from "./_fixtures/messages.js";

const answered = (sessionID: string, output: string): WorkerResult => ({
  ok: true,
  model: "p/m",
  sessionID,
  output,
  elapsedMs: 1,
});
const failed = (sessionID: string, error: string): WorkerResult => ({
  ok: false,
  model: "p/m",
  sessionID,
  error,
  elapsedMs: 1,
});

/** The start of a conversation: the agent calls moa_fusion, with these results. */
const conversation = (...workers: WorkerResult[]) => [
  user("go"),
  toolCall("msg_1"),
  toolResult(buildOutputText("analyze", workers)),
];

describe("withoutRepeatedReports [Unit]", () => {
  const before = conversation(answered("ses_1", "It is\n\na cache."), answered("ses_2", "Yes"));

  it("Given the reports of workers whose answer is in the result When called Then removes them", () => {
    const reports = [report("ses_1", "It is\n\na cache."), report("ses_2", "Yes")];
    expect(withoutRepeatedReports([...before, ...reports])).toEqual(before);
  });

  it("Given a report with the tag of V2 2.3 When called Then removes it", () => {
    expect(
      withoutRepeatedReports([...before, report("ses_2", "Yes", { tag: "subagent" })]),
    ).toEqual(before);
  });

  it("Given an answer with blank lines and spaces around it When called Then removes its report", () => {
    const answer = "\n\n  First part.\r\n\n\n\tSecond part.  \n";
    const messages = conversation(answered("ses_1", answer));
    expect(withoutRepeatedReports([...messages, report("ses_1", answer)])).toEqual(messages);
  });

  it("Given workers that failed or that were stopped When called Then removes their reports", () => {
    const messages = conversation(failed("ses_1", "invalid key"), failed("ses_2", "timeout"));
    const reports = [
      report("ses_1", "invalid key", { state: "error" }),
      report("ses_2", "Subagent cancelled", { state: "cancelled" }),
    ];
    expect(withoutRepeatedReports([...messages, ...reports])).toEqual(messages);
  });

  it("Given that the conversation goes on When called Then removes the reports and nothing else", () => {
    const after = [assistant("It is a cache."), user("Sure?"), assistant("Yes")];
    const messages = [...before, report("ses_1", "It is\n\na cache."), ...after];
    expect(withoutRepeatedReports(messages)).toEqual([...before, ...after]);
  });

  describe("Scenario: a report that says something new", () => {
    const isKept = (messages: ReturnType<typeof conversation>, last: ReturnType<typeof report>) =>
      withoutRepeatedReports([...messages, last]).at(-1) === last;

    it("Given opencode cut the result in the middle of the answer When called Then keeps the report", () => {
      const answer = "a line\n".repeat(50);
      const whole = buildOutputText("analyze", [
        answered("ses_1", answer),
        answered("ses_2", "Yes"),
      ]);
      const middle = whole.indexOf("a line") + 60;
      const messages = [
        user("go"),
        toolCall("msg_1"),
        toolResult(`${whole.slice(0, middle)}\n[lines cut]\n${whole.slice(-90)}`),
      ];
      expect(isKept(messages, report("ses_1", answer))).toBe(true);
    });

    it("Given the worker answered again in its session When called Then keeps the report", () => {
      expect(isKept(before, report("ses_1", "On second thought, no."))).toBe(true);
      expect(isKept(before, report("ses_1", "It is"))).toBe(true);
      expect(isKept(before, report("ses_2", "Yes, but"))).toBe(true);
      expect(isKept(before, report("ses_1", "invalid key", { state: "error" }))).toBe(true);
    });

    it("Given the worker only changed the spaces of its answer When called Then keeps the report", () => {
      const messages = conversation(answered("ses_1", "if x:\nreturn"));
      expect(isKept(messages, report("ses_1", "if x:\n    return"))).toBe(true);
    });

    it("Given the worker answered when its time had run out When called Then keeps the report", () => {
      expect(
        isKept(conversation(failed("ses_1", "timeout")), report("ses_1", "It is a cache.")),
      ).toBe(true);
    });

    it("Given another subagent with the same answer as a worker When called Then keeps its report", () => {
      expect(isKept(before, report("ses_other", "Yes"))).toBe(true);
    });
  });

  it("Given a repeated report that started the agent When called Then keeps it until there is something else to answer", () => {
    const messages = [...before, assistant("It is a cache."), report("ses_2", "Yes")];
    expect(withoutRepeatedReports(messages)).toEqual(messages);

    const next = user("Sure?");
    expect(withoutRepeatedReports([...messages, next])).toEqual([...messages.slice(0, -1), next]);
  });

  it("Given a conversation without reports When called Then returns it as it is", () => {
    expect(withoutRepeatedReports(before)).toBe(before);
  });

  it("Given results that are not text When called Then keeps the messages", () => {
    const messages = [
      user("go"),
      toolCall("msg_1"),
      toolResult({ error: "x" }),
      report("ses_1", "Yes"),
    ];
    expect(withoutRepeatedReports(messages)).toEqual(messages);
  });
});

describe("isWokenByStoppedWorkers [Unit]", () => {
  const workers = {
    sessions: new Set(["ses_1", "ses_2"]),
    stopped: new Set(["msg_1"]),
  };
  const cancelled = (id: string) => report(id, "Subagent cancelled", { state: "cancelled" });
  /** The user stopped the agent when one of its two workers had answered. */
  const stopped = conversation(answered("ses_1", "Yes"), failed("ses_2", "aborted"));
  const isWoken = (...messages: ReturnType<typeof conversation>) =>
    isWokenByStoppedWorkers(messages, workers);

  it("Given only the reports of the workers When called Then returns true", () => {
    expect(isWoken(...stopped, cancelled("ses_2"))).toBe(true);
    expect(isWoken(...stopped, report("ses_1", "Yes"), cancelled("ses_2"))).toBe(true);
  });

  it("Given a worker that answered at the moment when the user stopped the agent When called Then returns true", () => {
    expect(isWoken(...stopped, report("ses_2", "It is a cache."))).toBe(true);
  });

  it("Given opencode discarded the result of the call When called Then returns true", () => {
    const discarded = toolResult("Tool execution interrupted");
    expect(isWoken(user("go"), toolCall("msg_1"), discarded, cancelled("ses_2"))).toBe(true);
  });

  it("Given a system message among the reports When called Then returns true", () => {
    expect(isWoken(...stopped, { role: "system", content: [] }, cancelled("ses_2"))).toBe(true);
  });

  it("Given the user has written something, before or after the reports When called Then returns false", () => {
    expect(isWoken(...stopped, user("Do this instead"), cancelled("ses_2"))).toBe(false);
    expect(isWoken(...stopped, cancelled("ses_2"), user("Do this instead"))).toBe(false);
  });

  it("Given a stopped worker that answers to the user in its session When called Then returns false", () => {
    expect(isWoken(...stopped, cancelled("ses_2"), report("ses_2", "It is a cache."))).toBe(false);
  });

  it("Given a report of another subagent When called Then returns false", () => {
    expect(isWoken(...stopped, cancelled("ses_2"), report("ses_other", "Done"))).toBe(false);
  });

  it("Given a late report while the agent does something else When called Then returns false", () => {
    const next = [...stopped, user("Do this instead")];
    for (const late of [cancelled("ses_2"), report("ses_2", "It is a cache.")]) {
      const read = [toolCall("msg_2", "read"), toolResult("text", "read")];
      expect(isWoken(...next, ...read, late)).toBe(false);

      const again = buildOutputText("analyze", [answered("ses_3", "Yes")]);
      expect(isWoken(...next, toolCall("msg_2"), toolResult(again), late)).toBe(false);

      expect(isWoken(...next, assistant("Done"), late)).toBe(false);
    }
  });

  it("Given a call that nobody stopped When called Then returns false", () => {
    const result = toolResult(buildOutputText("analyze", [answered("ses_1", "Yes")]));
    expect(isWoken(user("go"), toolCall("msg_2"), result, report("ses_1", "Yes"))).toBe(false);
  });

  it("Given no reports that the agent has not read When called Then returns false", () => {
    expect(isWoken(...stopped)).toBe(false);
    expect(isWoken(user("go"))).toBe(false);
    expect(isWoken()).toBe(false);
  });
});
