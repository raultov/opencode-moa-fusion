import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  atomicWriteSync,
  getExistingWorkers,
  getOpencodeModels,
  MOA_MD_SOURCE,
  parseArgs,
  runMergeConfig,
  VERSION,
} from "../src/cli/install.js";
import { normalizeCommandName } from "../src/commandName.js";

// ── parseArgs ─────────────────────────────────────────────────────────────────

describe("parseArgs [Unit]", () => {
  const none = { commandName: null, scope: null, workers: null, unknown: [] };

  it("Given no args Then returns null for every option", () => {
    expect(parseArgs([])).toEqual(none);
  });

  it("Given --command-name=team Then returns commandName 'team'", () => {
    expect(parseArgs(["--command-name=team"])).toEqual({ ...none, commandName: "team" });
  });

  it("Given --scope=local Then returns scope 'local'", () => {
    expect(parseArgs(["--scope=local"])).toEqual({ ...none, scope: "local" });
  });

  it("Given --scope=global Then returns scope 'global'", () => {
    expect(parseArgs(["--scope=global"])).toEqual({ ...none, scope: "global" });
  });

  it("Given --workers Then returns the list without blanks", () => {
    expect(parseArgs(["--workers=a/b, c/d,"]).workers).toEqual(["a/b", "c/d"]);
  });

  it("Given --workers without models Then returns an empty list, not null", () => {
    expect(parseArgs(["--workers="]).workers).toEqual([]);
  });

  it("Given both flags Then returns both values", () => {
    expect(parseArgs(["--command-name=council", "--scope=global"])).toEqual({
      ...none,
      commandName: "council",
      scope: "global",
    });
  });

  it("Given unknown flags Then returns them apart from the known ones", () => {
    expect(parseArgs(["--unknown=foo", "--command-name=moa", "--scope=globl"])).toEqual({
      ...none,
      commandName: "moa",
      unknown: ["--unknown=foo", "--scope=globl"],
    });
  });

  it("Given --command-name with uppercase Then stores raw value (validation happens later)", () => {
    // parseArgs stores raw; normalizeCommandName is called in main()
    expect(parseArgs(["--command-name=Council"])).toEqual({ ...none, commandName: "Council" });
  });
});

// ── normalizeCommandName (via commandName.ts, used by install.ts) ─────────────

describe("normalizeCommandName [Unit] (used by installer)", () => {
  it("Given '/team' Then strips slash and returns 'team'", () => {
    expect(normalizeCommandName("/team")).toBe("team");
  });

  it("Given 'MOA' Then lowercases and returns 'moa'", () => {
    expect(normalizeCommandName("MOA")).toBe("moa");
  });

  it("Given a 33-char string Then returns null (too long)", () => {
    expect(normalizeCommandName("a".repeat(33))).toBeNull();
  });

  it("Given 'Council' (uppercase) Then returns null after normalization", () => {
    // 'Council' → trim → lowercase → 'council' → valid
    expect(normalizeCommandName("Council")).toBe("council");
  });

  it("Given '3invalid' (starts with digit) Then returns null", () => {
    expect(normalizeCommandName("3invalid")).toBeNull();
  });
});

// ── getOpencodeModels env propagation ─────────────────────────────────────────

describe("getOpencodeModels [Unit] (env propagation)", () => {
  let tmpDir: string;
  let origPath: string | undefined;
  let origToken: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "moa-test-models-"));
    origPath = process.env.PATH;
    origToken = process.env.MOA_TEST_TOKEN;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (origPath !== undefined) process.env.PATH = origPath;
    if (origToken === undefined) delete process.env.MOA_TEST_TOKEN;
    else process.env.MOA_TEST_TOKEN = origToken;
  });

  it("Given a fake opencode binary that echoes an env var When getOpencodeModels is called Then the env var is inherited", () => {
    // fake opencode outputs a line with "/" so it passes the model filter
    const fakeScript = path.join(tmpDir, "opencode");
    fs.writeFileSync(fakeScript, `#!/bin/sh\necho "provider/$MOA_TEST_TOKEN"\n`, { mode: 0o755 });
    const testEnv = {
      ...process.env,
      PATH: `${tmpDir}:${origPath ?? ""}`,
      MOA_TEST_TOKEN: "hello123",
    };
    const models = getOpencodeModels(testEnv);
    expect(models).toContain("provider/hello123");
  });

  it("Given opencode not in PATH or failing Then returns empty array", () => {
    // Point PATH to empty dir so opencode is not found
    const models = getOpencodeModels({ PATH: tmpDir });
    expect(models).toEqual([]);
  });

  it("Given opencode outputs lines without '/' Then filters them out", () => {
    const fakeScript = path.join(tmpDir, "opencode");
    fs.writeFileSync(fakeScript, `#!/bin/sh\necho "no-slash-here"\necho "a/b"\n`, {
      mode: 0o755,
    });
    const testEnv = { ...process.env, PATH: `${tmpDir}:${origPath ?? ""}` };
    const models = getOpencodeModels(testEnv);
    expect(models).not.toContain("no-slash-here");
    expect(models).toContain("a/b");
  });
});

// ── atomicWriteSync ───────────────────────────────────────────────────────────

describe("atomicWriteSync [Unit]", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "moa-test-write-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("Given a path with non-existent parent dirs Then creates dirs and writes file", () => {
    const target = path.join(tmpDir, "nested", "dir", "file.md");
    const data = Buffer.from("hello world");
    atomicWriteSync(target, data);
    expect(fs.readFileSync(target)).toEqual(data);
  });

  it("Given an existing file Then overwrites atomically", () => {
    const target = path.join(tmpDir, "file.md");
    fs.writeFileSync(target, "old content");
    atomicWriteSync(target, Buffer.from("new content"));
    expect(fs.readFileSync(target, "utf-8")).toBe("new content");
  });

  it("Given a write Then leaves no .tmp files behind", () => {
    const target = path.join(tmpDir, "file.md");
    atomicWriteSync(target, Buffer.from("data"));
    const entries = fs.readdirSync(tmpDir);
    expect(entries.filter((e) => e.includes(".tmp"))).toHaveLength(0);
  });
});

// ── getExistingWorkers ────────────────────────────────────────────────────────

describe("getExistingWorkers [Unit]", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "moa-test-existing-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("Given a non-existent config path Then returns an empty array", () => {
    const result = getExistingWorkers(path.join(tmpDir, "missing.json"));
    expect(result).toEqual([]);
  });

  it("Given an empty file Then returns an empty array", () => {
    const configPath = path.join(tmpDir, "opencode.json");
    fs.writeFileSync(configPath, "");
    expect(getExistingWorkers(configPath)).toEqual([]);
  });

  it("Given a config with a moa-fusion [spec, config] entry Then returns its workers", () => {
    const configPath = path.join(tmpDir, "opencode.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        plugin: [["opencode-moa-fusion@1.0.0", { workers: ["a/b", "c/d"] }]],
      }),
    );
    expect(getExistingWorkers(configPath)).toEqual(["a/b", "c/d"]);
  });

  it("Given the entry of opencode V2, under plugins Then returns its workers", () => {
    const configPath = path.join(tmpDir, "opencode.json");
    const entry = { package: "opencode-moa-fusion@1.0.0", options: { workers: ["a/b", "c/d"] } };
    fs.writeFileSync(configPath, JSON.stringify({ plugins: ["other-plugin", entry] }));
    expect(getExistingWorkers(configPath)).toEqual(["a/b", "c/d"]);
  });

  it("Given an entry under plugin and another under plugins Then returns the workers of plugin, or the others if it has none", () => {
    const configPath = path.join(tmpDir, "opencode.json");
    const plugins = [{ package: "opencode-moa-fusion@1.0.0", options: { workers: ["v2/model"] } }];
    for (const [plugin, expected] of [
      [[["opencode-moa-fusion@1.0.0", { workers: ["a/b"] }]], ["a/b"]],
      [["opencode-moa-fusion@1.0.0"], ["v2/model"]],
    ]) {
      fs.writeFileSync(configPath, JSON.stringify({ plugin, plugins }));
      expect(getExistingWorkers(configPath)).toEqual(expected as string[]);
    }
  });

  it("Given a bare moa-fusion plugin string (no config) Then returns an empty array", () => {
    const configPath = path.join(tmpDir, "opencode.json");
    fs.writeFileSync(configPath, JSON.stringify({ plugin: ["opencode-moa-fusion@1.0.0"] }));
    expect(getExistingWorkers(configPath)).toEqual([]);
  });

  it("Given a moa-fusion entry with a config object but no workers key Then returns an empty array", () => {
    const configPath = path.join(tmpDir, "opencode.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        plugin: [["opencode-moa-fusion@1.0.0", { other: true }]],
      }),
    );
    expect(getExistingWorkers(configPath)).toEqual([]);
  });

  it("Given a config without any moa-fusion entry Then returns an empty array", () => {
    const configPath = path.join(tmpDir, "opencode.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({ plugin: [["some-other-plugin@1.0.0", { workers: ["x/y"] }]] }),
    );
    expect(getExistingWorkers(configPath)).toEqual([]);
  });

  it("Given a JSONC config with comments and trailing commas Then parses and returns workers", () => {
    const configPath = path.join(tmpDir, "opencode.json");
    fs.writeFileSync(
      configPath,
      `{
        // a comment
        "plugin": [
          ["opencode-moa-fusion@1.0.0", { "workers": ["a/b", "c/d"], }],
        ],
      }`,
    );
    expect(getExistingWorkers(configPath)).toEqual(["a/b", "c/d"]);
  });

  it("Given an unparseable config Then returns an empty array (does not throw)", () => {
    const configPath = path.join(tmpDir, "opencode.json");
    fs.writeFileSync(configPath, "{ this is not json");
    expect(getExistingWorkers(configPath)).toEqual([]);
  });

  it("Given a top-level array (not an object) Then returns an empty array", () => {
    const configPath = path.join(tmpDir, "opencode.json");
    fs.writeFileSync(configPath, JSON.stringify(["not", "an", "object"]));
    expect(getExistingWorkers(configPath)).toEqual([]);
  });

  it("Given a workers array with non-string entries Then filters them out", () => {
    const configPath = path.join(tmpDir, "opencode.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        plugin: [["opencode-moa-fusion@1.0.0", { workers: ["a/b", 42, null, "c/d"] }]],
      }),
    );
    expect(getExistingWorkers(configPath)).toEqual(["a/b", "c/d"]);
  });
});

// ── runMergeConfig + atomicWriteSync E2E (no TTY) ────────────────────────────

describe("E2E install flow [Integration] (no TTY, no internet)", () => {
  let tmpDir: string;
  let origCwd: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "moa-test-e2e-"));
    origCwd = process.cwd();
  });

  afterEach(() => {
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("Given existing opencode.json with plugins When runMergeConfig is called Then merges correctly and creates backup", async () => {
    const configPath = path.join(tmpDir, "opencode.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        plugin: [["other-plugin@1.0.0", { workers: ["x/y"] }]],
      }),
    );

    await runMergeConfig(configPath, `opencode-moa-fusion@${VERSION}`, [
      "anthropic/claude-3-5-haiku-latest",
    ]);

    const result = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    // moa-fusion entry is appended
    const moaEntry = result.plugin.find(
      (p: unknown) => Array.isArray(p) && (p as string[])[0]?.startsWith("opencode-moa-fusion"),
    );
    expect(moaEntry).toBeDefined();
    expect((moaEntry as string[])[0]).toBe(`opencode-moa-fusion@${VERSION}`);
    expect((moaEntry as [string, { workers: string[] }])[1].workers).toEqual([
      "anthropic/claude-3-5-haiku-latest",
    ]);
    // other-plugin is preserved
    expect(result.plugin).toHaveLength(2);
    // backup created
    const backups = fs.readdirSync(tmpDir).filter((f) => f.includes(".bak."));
    expect(backups).toHaveLength(1);
  });

  it("Given no existing opencode.json When runMergeConfig is called Then creates it with plugin entry", async () => {
    const configPath = path.join(tmpDir, "opencode.json");
    await runMergeConfig(configPath, `opencode-moa-fusion@${VERSION}`, []);

    const result = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(result.plugin).toHaveLength(1);
    // no workers → bare string entry
    expect(result.plugin[0]).toBe(`opencode-moa-fusion@${VERSION}`);
    // no backup when file didn't exist before
    const backups = fs.readdirSync(tmpDir).filter((f) => f.includes(".bak."));
    expect(backups).toHaveLength(0);
  });

  it("Given a merge and command install When atomicWriteSync copies moa.md Then file contents match source", () => {
    const cmdDir = path.join(tmpDir, ".opencode", "command");
    const cmdPath = path.join(cmdDir, "testcmd.md");
    atomicWriteSync(cmdPath, fs.readFileSync(MOA_MD_SOURCE));

    expect(fs.existsSync(cmdPath)).toBe(true);
    expect(fs.readFileSync(cmdPath)).toEqual(fs.readFileSync(MOA_MD_SOURCE));
  });
});

// ── Full subprocess smoke test (uses dist/cli/install.js) ────────────────────

describe("CLI subprocess smoke test [E2E]", () => {
  let tmpDir: string;
  const distCli = path.resolve(import.meta.dir, "..", "dist", "cli", "install.js");

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "moa-test-smoke-"));
    fs.writeFileSync(path.join(tmpDir, "opencode.json"), JSON.stringify({ plugin: [] }));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("Given every option with --scope=local When run in tmpdir Then creates expected files", () => {
    // Runs fully non-interactive: no TTY prompts, and no need for opencode in PATH
    execSync(
      `"${process.execPath}" "${distCli}" --scope=local --command-name=smoketest --workers=a/b`,
      {
        cwd: tmpDir,
        env: { ...process.env, PATH: "" },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15000,
      },
    );

    // opencode.json updated
    const cfg = JSON.parse(fs.readFileSync(path.join(tmpDir, "opencode.json"), "utf-8"));
    expect(cfg.plugin).toEqual([[`opencode-moa-fusion@${VERSION}`, { workers: ["a/b"] }]]);

    // slash command installed
    const cmdPath = path.join(tmpDir, ".opencode", "command", "smoketest.md");
    expect(fs.existsSync(cmdPath)).toBe(true);
    expect(fs.readFileSync(cmdPath)).toEqual(fs.readFileSync(MOA_MD_SOURCE));
  });
});

describe("CLI [E2E] (without a terminal, as in CI, unless a test gives it one)", () => {
  let tmpDir: string;
  let configPath: string;
  const root = path.resolve(import.meta.dir, "..");
  const distCli = path.join(root, "dist", "cli", "install.js");

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "moa-test-no-tty-"));
    configPath = path.join(tmpDir, "opencode", "opencode.json");
    fs.mkdirSync(path.join(tmpDir, "bin"));
    // With models to choose from, the installer used to show the selector and exit with code 0
    fs.writeFileSync(path.join(tmpDir, "bin", "opencode"), "#!/bin/sh\necho openai/gpt-4o-mini\n", {
      mode: 0o755,
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const command = [Bun.which("node") ?? process.execPath, distCli];
  const spawnOptions = () => ({
    cwd: tmpDir,
    env: { PATH: path.join(tmpDir, "bin"), XDG_CONFIG_HOME: tmpDir },
    timeout: 15000,
  });
  const install = (args: string[]) => {
    const { exitCode, stderr } = Bun.spawnSync([...command, ...args], {
      ...spawnOptions(),
      detached: true, // otherwise it finds the terminal that runs the tests, through /dev/tty
      stdin: "ignore",
      stderr: "pipe",
    });
    return { exitCode, stderr: stderr.toString() };
  };

  const writeConfig = (config: unknown) => {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(config));
  };
  const readPlugins = () => JSON.parse(fs.readFileSync(configPath, "utf-8")).plugin;
  const installedCommand = (name: string) =>
    fs.existsSync(path.join(tmpDir, "opencode", "command", `${name}.md`));

  it("Given each non-interactive command of the README When run Then installs the plugin with its workers and the slash command", () => {
    const readme = fs.readFileSync(path.join(root, "README.md"), "utf-8").replace(/\\\n\s*/g, "");
    const commands = [...readme.matchAll(/^npx opencode-moa-fusion@latest (--.+)$/gm)].map((m) =>
      m[1].split(" "),
    );
    expect(commands.length).toBeGreaterThan(0);

    for (const args of commands) {
      fs.rmSync(path.dirname(configPath), { recursive: true, force: true });
      expect(install(args)).toEqual({ exitCode: 0, stderr: "" });
      const { workers, commandName } = parseArgs(args);
      expect(readPlugins()).toEqual([[`opencode-moa-fusion@${VERSION}`, { workers }]]);
      expect(installedCommand(commandName as string)).toBe(true);
    }
  });

  it("Given no --workers and some in opencode.json When run Then only changes the version of the entry", () => {
    const options = { workers: ["a/b", "c/d"], workerTools: [], agent: "careful" };
    writeConfig({ plugin: [["opencode-moa-fusion@1.0.0", options]] });
    expect(install(["--scope=global", "--command-name=moa"]).exitCode).toBe(0);
    expect(readPlugins()).toEqual([[`opencode-moa-fusion@${VERSION}`, options]]);
  });

  it("Given a config of opencode V2 When run Then updates the entry under plugins and adds no other", () => {
    const options = { workers: ["a/b"], workerTools: ["read"] };
    writeConfig({ plugins: [{ package: "opencode-moa-fusion@1.0.0", options }] });
    expect(install(["--scope=global", "--command-name=moa"]).exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({
      plugins: [{ package: `opencode-moa-fusion@${VERSION}`, options }],
    });
  });

  it("Given a terminal and no list of models When run Then keeps the configured workers", async () => {
    const options = { workers: ["a/b", "c/d"], workerTools: [] };
    writeConfig({ plugin: [["opencode-moa-fusion@1.0.0", options]] });
    fs.writeFileSync(path.join(tmpDir, "bin", "opencode"), "#!/bin/sh\nexit 1\n");
    let output = "";
    const proc = Bun.spawn([...command, "--scope=global", "--command-name=moa"], {
      ...spawnOptions(),
      terminal: {
        data: (_terminal, data) => {
          output += data.toString();
        },
      },
    });
    const exitCode = await proc.exited;
    proc.terminal?.close();
    expect(exitCode).toBe(0);
    expect(output).toContain("Keeping the configured workers: a/b, c/d");
    expect(readPlugins()).toEqual([[`opencode-moa-fusion@${VERSION}`, options]]);
  });

  it("Given a terminal and Ctrl+C or Ctrl+D at the name of the command When run Then installs nothing", async () => {
    for (const key of ["\x03", "\x04"]) {
      let output = "";
      const proc = Bun.spawn([...command, "--scope=global", "--workers=a/b"], {
        ...spawnOptions(),
        terminal: {
          data: (terminal, data) => {
            const asked = output.includes("Slash command name");
            output += data.toString();
            if (!asked && output.includes("Slash command name")) terminal.write(key);
          },
        },
      });
      const exitCode = await proc.exited;
      proc.terminal?.close();
      expect(exitCode).toBe(1);
      expect(output).toContain("Nothing installed");
      expect(fs.existsSync(path.dirname(configPath))).toBe(false);
    }
  });

  it("Given no --workers and none in opencode.json When run Then fails, asks for the option and installs nothing", () => {
    const { exitCode, stderr } = install(["--scope=global", "--command-name=moa"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("--workers=");
    expect(fs.existsSync(path.dirname(configPath))).toBe(false);
  });

  it("Given a missing or misspelled option When run Then fails and names it", () => {
    const { exitCode, stderr } = install(["--scope=globl", "--workers=a/b"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Ignoring unknown option: --scope=globl");
    expect(stderr).toContain("to ask for --scope and --command-name");
  });

  it("Given a --workers that is empty or has a model without provider When run Then fails and installs nothing", () => {
    for (const workers of ["", "openai/gpt-4o-mini,gpt-4o"]) {
      const args = ["--scope=global", "--command-name=moa", `--workers=${workers}`];
      const { exitCode, stderr } = install(args);
      expect(exitCode).toBe(1);
      expect(stderr).toContain("Invalid --workers");
      expect(fs.existsSync(path.dirname(configPath))).toBe(false);
    }
  });
});
