#!/usr/bin/env node

// src/cli/install.ts
//
// Installer for opencode-moa-fusion. Shipped as the `bin` of this npm package.
// Invoked via:
//
//   npx opencode-moa-fusion@<version> [--scope=local|global] [--command-name=<name>]
//     [--workers=<provider/model>,...]
//
// It asks for whatever is missing. Without a terminal, as in CI, it cannot ask:
// it fails, except for the workers if opencode.json already has them.
//
// All env vars set on the npx invocation are inherited by `opencode models`
// transparently, so providers requiring API keys / custom base URLs work
// without special wiring.

import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { DEFAULT_COMMAND_NAME, normalizeCommandName } from "../commandName.js";

const require_ = createRequire(import.meta.url);
const pkg = require_("../../package.json") as { version: string };
const VERSION = pkg.version;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..", "..");
const MERGE_SCRIPT = path.join(PKG_ROOT, "src", "install-merge-config.mjs");
const MOA_MD_SOURCE = path.join(PKG_ROOT, "commands", "moa.md");

export const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
  red: "\x1b[31m",
} as const;

function die(msg: string, code = 1): never {
  console.error(`${C.red}${msg}${C.reset}`);
  process.exit(code);
}

export interface InstallArgs {
  commandName: string | null;
  scope: "local" | "global" | null;
  workers: string[] | null;
  unknown: string[];
}

export function parseArgs(argv: string[]): InstallArgs {
  const opts: InstallArgs = { commandName: null, scope: null, workers: null, unknown: [] };
  for (const arg of argv) {
    if (arg.startsWith("--command-name=")) {
      opts.commandName = arg.slice("--command-name=".length);
    } else if (arg === "--scope=local") {
      opts.scope = "local";
    } else if (arg === "--scope=global") {
      opts.scope = "global";
    } else if (arg.startsWith("--workers=")) {
      opts.workers = arg
        .slice("--workers=".length)
        .split(",")
        .map((w) => w.trim())
        .filter(Boolean);
    } else {
      // not an error, for forward-compatibility
      opts.unknown.push(arg);
    }
  }
  return opts;
}

const USAGE =
  "npx opencode-moa-fusion@latest --scope=<local|global> --command-name=<name> --workers=<provider/model>,<provider/model>";

/**
 * Connects the prompts to the terminal, also when stdin or stdout are
 * redirected. Returns false if there is none.
 */
function attachTerminal(): boolean {
  if (process.stdout.isTTY && process.stdin.isTTY) return true;
  if (process.platform === "win32") return false;
  try {
    // node:tty is CJS; use createRequire to keep ESM happy
    const tty = require_("tty") as typeof import("tty");
    const ttyFd = fs.openSync("/dev/tty", "r+");
    const ttyRead = new tty.ReadStream(ttyFd);
    const ttyWrite = new tty.WriteStream(ttyFd);
    Object.defineProperty(process, "stdin", {
      value: ttyRead,
      configurable: true,
    });
    Object.defineProperty(process, "stdout", {
      value: ttyWrite,
      configurable: true,
    });
    return true;
  } catch {
    return false;
  }
}

export function getOpencodeModels(env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const out = execSync("opencode models", {
      stdio: ["ignore", "pipe", "ignore"],
      env,
    }).toString();
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && l.includes("/"));
  } catch {
    return [];
  }
}

// Strip // and /* */ comments and trailing commas to tolerate JSON5/JSONC.
// Mirrors the same logic used by src/install-merge-config.mjs so the installer
// can read configs that the user has hand-edited with comments. It is also
// string-aware so it does not eat a // that lives inside a JSON string.
function stripJsonc(input: string): string {
  let out = "";
  let i = 0;
  const n = input.length;
  let inString = false;
  let stringQuote = "";
  while (i < n) {
    const c = input[i];
    const c2 = i + 1 < n ? input[i + 1] : "";
    if (inString) {
      out += c;
      if (c === "\\" && i + 1 < n) {
        out += input[i + 1];
        i += 2;
        continue;
      }
      if (c === stringQuote) inString = false;
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      inString = true;
      stringQuote = c;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && c2 === "/") {
      while (i < n && input[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && c2 === "*") {
      i += 2;
      while (i < n - 1 && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

// Read the previously configured workers for opencode-moa-fusion from an
// existing opencode.json so the multi-select prompt can pre-select them, or
// keep them when there is nothing to select from.
// Returns an empty array when the file does not exist, cannot be parsed,
// or does not yet contain an opencode-moa-fusion plugin entry. Any error
// is swallowed: pre-selection is a best-effort UX feature and must never
// block installation.
export function getExistingWorkers(configPath: string): string[] {
  if (!fs.existsSync(configPath)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf-8");
  } catch {
    return [];
  }
  if (raw.trim() === "") return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      parsed = JSON.parse(stripJsonc(raw));
    } catch {
      return [];
    }
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];

  // opencode V2 reads both keys. If the plugin is in the two, it uses the entry of `plugin`.
  const { plugin, plugins } = parsed as Record<string, unknown>;
  for (const entry of [plugin, plugins].flatMap((list) => (Array.isArray(list) ? list : []))) {
    const [spec, config] = Array.isArray(entry) ? entry : [entry?.package, entry?.options];
    if (typeof spec !== "string" || !spec.startsWith("opencode-moa-fusion")) continue;

    const workers: unknown = config?.workers;
    if (!Array.isArray(workers)) continue;
    return workers.filter((w): w is string => typeof w === "string");
  }

  return [];
}

async function scopePrompt(): Promise<"local" | "global"> {
  return new Promise((resolve) => {
    process.stdout.write(
      `\n${C.bold}${C.blue}opencode-moa-fusion — Interactive Installer${C.reset}\n\n`,
    );
    process.stdout.write(`Where should the plugin and the slash command be installed?\n`);
    process.stdout.write(`  ${C.green}1)${C.reset} Local  — current project  (./.opencode/)\n`);
    process.stdout.write(
      `  ${C.green}2)${C.reset} Global — current user     (~/.config/opencode/)\n`,
    );
    process.stdout.write(`  ${C.yellow}q${C.reset}) Cancel\n\n`);

    const ask = () => {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: true,
      });
      rl.question(`${C.bold}Choice (1 or 2): ${C.reset}`, (answer) => {
        rl.close();
        const v = (answer || "").trim().toLowerCase();
        if (v === "1" || v === "local") resolve("local");
        else if (v === "2" || v === "global") resolve("global");
        else if (v === "q" || v === "quit" || v === "cancel") process.exit(0);
        else {
          process.stdout.write(
            `${C.red}Invalid choice "${answer}". Expected 1 or 2, or q to cancel.${C.reset}\n`,
          );
          ask();
        }
      });
    };
    ask();
  });
}

async function commandNamePrompt(defaultName: string): Promise<string> {
  const fallback = normalizeCommandName(defaultName) ?? DEFAULT_COMMAND_NAME;
  return new Promise((resolve) => {
    const ask = () => {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: true,
      });
      rl.question(
        `${C.bold}Slash command name${C.reset} ${C.gray}(Enter for /${fallback}): ${C.reset}`,
        (answer) => {
          rl.close();
          const trimmed = answer.trim();
          const name = trimmed === "" ? fallback : normalizeCommandName(trimmed);
          if (name) {
            resolve(name);
            return;
          }
          process.stdout.write(`${C.red}Invalid command name "${trimmed}".${C.reset}\n`);
          process.stdout.write(
            `${C.gray}  Must start with a letter, then lowercase letters / digits / hyphens / underscores (1-32 chars, no slashes).${C.reset}\n`,
          );
          ask();
        },
      );
    };
    ask();
  });
}

async function multiSelectPrompt(models: string[], preSelected: string[] = []): Promise<string[]> {
  if (models.length === 0) return [];

  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });

    // Only seed selection with workers that are still offered by opencode;
    // anything no longer in `models` is silently dropped (matches the
    // installer's "tolerate stale config" contract).
    const modelSet = new Set(models);
    const selected = new Set<string>(
      preSelected.filter((m) => typeof m === "string" && modelSet.has(m)),
    );
    let cursorY = 0;
    let filter = "";

    const render = () => {
      const filtered = models.filter((m) => m.toLowerCase().includes(filter.toLowerCase()));
      if (cursorY >= filtered.length && filtered.length > 0) cursorY = filtered.length - 1;
      if (filtered.length === 0) cursorY = 0;

      let out = `\n${C.bold}Select worker models (arrows=move, SPACE=select, Enter=confirm, type=filter)${C.reset}\n`;
      out += `Filter: ${C.cyan}${filter}${C.reset}\n\n`;

      const maxVisible = 15;
      let startIdx = Math.max(0, cursorY - Math.floor(maxVisible / 2));
      const endIdx = Math.min(filtered.length, startIdx + maxVisible);
      if (endIdx - startIdx < maxVisible) {
        startIdx = Math.max(0, endIdx - maxVisible);
      }

      for (let i = startIdx; i < endIdx; i++) {
        const m = filtered[i];
        const isSel = selected.has(m);
        const isHov = i === cursorY;
        const prefix = isHov ? `${C.cyan}>` : " ";
        const box = isSel ? `${C.green}[x]${C.reset}` : "[ ]";
        out += `${prefix} ${box} ${m}${isHov ? C.reset : ""}\n`;
      }
      if (filtered.length === 0) {
        out += `${C.gray}No models match filter.${C.reset}\n`;
      }
      out += `\n${C.gray}(Showing ${filtered.length} of ${models.length} models)${C.reset}\n`;

      process.stdout.write("\x1B[2J\x1B[0;0H");
      process.stdout.write(out);
    };

    const onKeypress = (str: string, key: readline.Key) => {
      const filtered = models.filter((m) => m.toLowerCase().includes(filter.toLowerCase()));

      if (key.name === "return") {
        process.stdin.removeListener("keypress", onKeypress);
        rl.close();
        process.stdout.write("\n");
        resolve(Array.from(selected));
        return;
      }
      if (key.name === "up") {
        if (cursorY > 0) cursorY--;
      } else if (key.name === "down") {
        if (cursorY < filtered.length - 1) cursorY++;
      } else if (key.name === "space") {
        if (filtered.length > 0) {
          const m = filtered[cursorY];
          if (selected.has(m)) selected.delete(m);
          else selected.add(m);
        }
      } else if (key.name === "backspace") {
        filter = filter.slice(0, -1);
      } else if (str && !key.ctrl && !key.meta && str.length === 1) {
        filter += str;
      } else if (key.ctrl && key.name === "c") {
        process.exit(1);
      }
      render();
    };

    readline.emitKeypressEvents(process.stdin);
    type RawStream = NodeJS.ReadStream & { setRawMode?: (mode: boolean) => void };
    if (typeof (process.stdin as RawStream).setRawMode === "function") {
      (process.stdin as RawStream & { setRawMode: (mode: boolean) => void }).setRawMode(true);
    }
    process.stdin.on("keypress", onKeypress);
    render();
  });
}

export function atomicWriteSync(finalPath: string, bytes: Buffer): void {
  const dir = path.dirname(finalPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${finalPath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeSync(fd, bytes);
    try {
      fs.fsyncSync(fd);
    } catch {
      // fsync may not be supported on all platforms
    }
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, finalPath);
}

export async function runMergeConfig(
  configPath: string,
  pluginSpec: string,
  workers: string[],
): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      [
        MERGE_SCRIPT,
        `--config-path=${configPath}`,
        `--plugin-spec=${pluginSpec}`,
        `--workers=${workers.join(",")}`,
      ],
      { stdio: "inherit" },
    );
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`merge-config exited with code ${code}`));
    });
  });
}

export { MOA_MD_SOURCE, VERSION };

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  for (const arg of args.unknown) {
    console.error(`${C.yellow}Ignoring unknown option: ${arg}${C.reset}`);
  }
  if (args.workers !== null) {
    const invalid = args.workers.filter((w) => !/^[^/\s]+\/\S+$/.test(w));
    if (args.workers.length === 0 || invalid.length > 0) {
      die(
        `Invalid --workers: "${invalid.join(", ")}". Expected models as <provider/model>, separated by commas.`,
      );
    }
  }

  const missing = [
    args.scope === null && "--scope",
    args.commandName === null && "--command-name",
  ].filter(Boolean);
  // Only look for a terminal when something has to be asked
  const hasTerminal = (missing.length > 0 || args.workers === null) && attachTerminal();
  // Not on Windows: Git Bash may not report a TTY, and these two prompts just read lines
  if (missing.length > 0 && !hasTerminal && process.platform !== "win32") {
    die(`No terminal available to ask for ${missing.join(" and ")}.\nUsage: ${USAGE}`);
  }

  const scope: "local" | "global" = args.scope ?? (await scopePrompt());

  let commandName: string;
  if (args.commandName !== null) {
    const normalized = normalizeCommandName(args.commandName);
    if (!normalized) {
      die(
        `Invalid --command-name: "${args.commandName}". Must start with a letter, then lowercase letters / digits / hyphens / underscores (1-32 chars, no slashes).`,
      );
    }
    commandName = normalized;
    if (args.scope !== null) {
      // fully non-interactive: skip the header that scopePrompt would print
      console.log(`${C.blue}Scope: ${scope} | Slash command: /${commandName}${C.reset}`);
    } else {
      console.log(`${C.blue}Slash command: /${commandName}${C.reset}`);
    }
  } else {
    commandName = await commandNamePrompt(DEFAULT_COMMAND_NAME);
  }

  const xdgConfig = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  const configPath =
    scope === "global"
      ? path.join(xdgConfig, "opencode", "opencode.json")
      : path.join(process.cwd(), "opencode.json");
  const cmdDir =
    scope === "global"
      ? path.join(xdgConfig, "opencode", "command")
      : path.join(process.cwd(), ".opencode", "command");

  let workers: string[];
  if (args.workers !== null) {
    workers = args.workers;
  } else if (!hasTerminal) {
    workers = getExistingWorkers(configPath);
    if (workers.length === 0) {
      die(
        `No terminal available to choose the workers, and ${configPath} has none.\nUsage: ${USAGE}`,
      );
    }
    console.log(`\n${C.blue}Keeping the configured workers: ${workers.join(", ")}${C.reset}`);
  } else {
    console.log(`\n${C.blue}Fetching available models...${C.reset}`);
    const models = getOpencodeModels();
    workers = getExistingWorkers(configPath);
    if (models.length > 0) {
      workers = await multiSelectPrompt(models, workers);
    } else {
      const next =
        workers.length > 0
          ? `Keeping the configured workers: ${workers.join(", ")}`
          : "You can add them to opencode.json manually later.";
      console.log(`${C.yellow}Could not fetch models. ${next}${C.reset}`);
    }
  }

  console.log(`\n${C.blue}Merging plugin entry...${C.reset}`);
  try {
    await runMergeConfig(configPath, `opencode-moa-fusion@${VERSION}`, workers);
    console.log(`\n${C.green}✓ Updated ${configPath}${C.reset}`);
  } catch (e) {
    die(
      `Failed to merge plugin entry into opencode.json: ${(e as Error).message}\nYour existing opencode.json was NOT modified.`,
    );
  }

  console.log(`\n${C.blue}Installing /${commandName} command...${C.reset}`);
  try {
    const cmdPath = path.join(cmdDir, `${commandName}.md`);
    atomicWriteSync(cmdPath, fs.readFileSync(MOA_MD_SOURCE));
    console.log(`${C.green}✓ Installed /${commandName} command at ${cmdPath}${C.reset}\n`);
  } catch (e) {
    die(`Failed to install /${commandName} command: ${(e as Error).message}`);
  }

  console.log(
    `${C.bold}All done! Please restart OpenCode to use the /${commandName} command.${C.reset}\n`,
  );
  // A stdin attached to /dev/tty would keep the process alive
  if (hasTerminal) process.stdin.destroy();
}

// Only run when executed directly, not when imported by tests
// Resolve symlinks to handle npm bin/npx wrappers correctly
const isMain =
  process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  // Node would exit with code 0 if the input ends, or Ctrl+C closes it, while a prompt waits for
  // its answer
  const unanswered = () =>
    die(`The input ended before every answer was given. Nothing installed.\nUsage: ${USAGE}`);
  process.once("beforeExit", unanswered);
  main()
    .then(() => process.off("beforeExit", unanswered))
    .catch((err) => {
      console.error(`${C.red}${(err as Error).message ?? err}${C.reset}`);
      process.exit(1);
    });
}
