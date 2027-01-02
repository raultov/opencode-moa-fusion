/** What the user sees in the TUI of opencode V2. It needs tmux. */
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import path from "node:path";
import {
  type Lab,
  REPORTS_SINCE,
  removeLabs,
  type Script,
  until,
  versionsToTest,
  withLab,
} from "./lab.js";

setDefaultTimeout(120_000);
afterAll(removeLabs);

const script =
  (workerDelay: number): Script =>
  ({ model, messages, tools }) => {
    if (model.startsWith("w")) return { text: "ANSWER", delay: workerDelay };
    if (tools.length === 0) return { text: "title" };
    if (messages.some(({ role }) => role === "tool")) return { text: "This is the synthesis." };
    return { calls: [{ name: "moa_fusion", args: { prompt: "analyze" } }] };
  };

type Terminal = { screen: () => string; press: (...keys: string[]) => void };

/** Start opencode in a terminal of its own, which the test reads and writes. */
function openTerminal(lab: Lab): Terminal {
  const socket = path.join(lab.directory, "tmux");
  const tmux = (...args: string[]) =>
    Bun.spawnSync(["tmux", "-S", socket, "-f", "/dev/null", ...args]).stdout.toString();
  const env = Object.entries({ ...lab.env, TERM: "xterm-256color" });
  const command = ["env", "-i", ...env.map(([name, value]) => `${name}=${value}`)];
  const size = ["-x", "130", "-y", "40", "-c", lab.project];
  lab.onClose = () => tmux("kill-server");
  tmux("new-session", "-d", ...size, ...command, lab.executable, "--standalone");
  return {
    screen: () => tmux("capture-pane", "-p"),
    press: (...keys) => tmux("send-keys", ...keys),
  };
}

const versions = Bun.which("tmux") ? await versionsToTest(2, ["latest"], REPORTS_SINCE) : [];

describe.each(versions)("The TUI of opencode %s [E2E]", (version) => {
  const inTerminal = (workerDelay: number, test: (lab: Lab, terminal: Terminal) => Promise<void>) =>
    withLab(
      { version, script: script(workerDelay) },
      async (lab) => {
        const terminal = openTerminal(lab);
        await until(() => /commands/.test(terminal.screen()), "the TUI starts");
        await Bun.sleep(1500);
        terminal.press("-l", "please analyze");
        await Bun.sleep(500);
        terminal.press("Enter");
        await test(lab, terminal);
      },
      false,
    );

  it("Given two workers When they answer Then there is a line for each worker", () =>
    inTerminal(500, async (_, { screen }) => {
      await until(() => screen().includes("This is the synthesis."), "the agent answers");
      expect(screen()).toContain("↳ General finished · moa:w1");
      expect(screen()).toContain("↳ General finished · moa:w2");
    }));

  it("Given workers that run When the user presses Esc Then the agent does not go on", () =>
    inTerminal(5000, async (lab, { screen, press }) => {
      await lab.workersRun();
      await Bun.sleep(1000);
      // The first one only shows a warning
      press("Escape");
      await Bun.sleep(400);
      press("Escape");
      await Bun.sleep(6000);
      expect(screen()).toContain("interrupted");
      expect(screen()).not.toContain("This is the synthesis.");
      expect(lab.of("main")).toHaveLength(1);
    }));
});
