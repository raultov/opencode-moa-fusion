/**
 * A real opencode for the end-to-end tests. Each lab has the version under test with its own home
 * and project, and models that answer what the test says. It keeps every request that those models
 * receive, because they show what the agent reads and when it runs.
 *
 * Variables:
 * - OPENCODE_VERSIONS: the versions to test, such as `2.7.0,1.19.6`.
 * - E2E_PLUGIN: a package of npm to test instead of `dist/`, such as `opencode-moa-fusion@1.5.1`.
 * - E2E_KEEP: if it is set, the files of each lab stay in the cache, with the log of opencode.
 */
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The versions of opencode stay here for the next time. Each one takes about 200 MB. */
const CACHE = path.join(
  process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"),
  "opencode-moa-fusion-e2e",
);
const PLUGIN = process.env.E2E_PLUGIN ?? path.resolve(import.meta.dir, "../../dist");
const PACKAGES = { 1: "opencode-ai", 2: "@opencode/cli" };

export type Message = { role: string; content: unknown };
export type ModelRequest = { model: string; messages: Message[]; tools: string[]; at: number };
export type Reply = {
  text?: string;
  calls?: Array<{ name: string; args: unknown; id?: string }>;
  /** Milliseconds before it answers. */
  delay?: number;
  /** The HTTP status, if the request fails. */
  error?: number;
};
/** What the models answer. `previous` is the number of requests that this model had before. */
export type Script = (request: ModelRequest, previous: number) => Reply;

export type Session = { id: string; title: string; outcome?: string };
export type TranscriptMessage = { type: string; description?: string };

async function npm(...args: string[]): Promise<string> {
  const child = Bun.spawn(["npm", ...args], { stdout: "pipe", stderr: "pipe" });
  const [output, errors] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if ((await child.exited) !== 0) throw new Error(`npm ${args.join(" ")}: ${errors}`);
  return output.trim();
}

export const isAtLeast = (version: string, minimum: string) =>
  Bun.semver.order(version, minimum) >= 0;

/**
 * Since this version, opencode reports the end of each child session to its parent, and starts the
 * agent if it is idle.
 */
export const REPORTS_SINCE = "2.3.0";

const executableOf = (version: string) => path.join(CACHE, `opencode-${version}`);

async function install(version: string): Promise<void> {
  const executable = executableOf(version);
  if (fs.existsSync(executable)) return;
  fs.mkdirSync(CACHE, { recursive: true });
  const temporary = fs.mkdtempSync(`${executable}-`);
  const options = ["--prefix", temporary, "--cache", path.join(temporary, "cache")];
  const name = version.startsWith("1.") ? PACKAGES[1] : PACKAGES[2];
  try {
    await npm("install", ...options, "--no-audit", "--no-fund", `${name}@${version}`);
    // npm also downloads the executables for similar systems, which take three times as much
    fs.renameSync(fs.realpathSync(path.join(temporary, "node_modules/.bin/opencode")), executable);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

/**
 * The versions to test of one generation of opencode: those that the user chose, or `defaults`. It
 * also installs them, because that can take longer than the time that a test has.
 */
export async function versionsToTest(
  generation: 1 | 2,
  defaults: string[],
  minimum = "1.0.0",
): Promise<string[]> {
  const chosen = process.env.OPENCODE_VERSIONS?.split(",").filter((version) =>
    version.startsWith(`${generation}.`),
  );
  const names = (chosen ?? defaults).map((version) =>
    version === "latest" ? npm("view", PACKAGES[generation], "version") : version,
  );
  const versions = (await Promise.all(names)).filter((version) => isAtLeast(version, minimum));
  await Promise.all(versions.map(install));
  return versions;
}

/** Wait until something happens. */
export async function until(
  condition: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 30_000,
): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error(`It did not happen in ${timeoutMs} ms: ${what}`);
    await Bun.sleep(20);
  }
}

const textOfMessage = ({ content }: Message): string =>
  Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : String(content ?? "");

/** All the text that a model received in a request. */
export const textOf = (request: ModelRequest | undefined): string =>
  (request?.messages ?? []).map(textOfMessage).join("\n");

export const times = (request: ModelRequest | undefined, text: string): number =>
  textOf(request).split(text).length - 1;

/** The reports of child sessions in a request. The name of their tag depends on the version. */
export const reportsIn = (request: ModelRequest | undefined): string[] =>
  (request?.messages ?? [])
    .map(textOfMessage)
    .filter((text) => /^<(background-result|subagent) /.test(text));

/** An API like the one of OpenAI, with the models of the script. */
function serveModels(script: Script, requests: ModelRequest[]) {
  const chunk = (delta: unknown, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const stream = (delta: object, finish: string) =>
    new Response(`${chunk({ role: "assistant", ...delta })}${chunk({}, finish)}data: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });

  return Bun.serve({
    port: 0,
    idleTimeout: 120,
    fetch: async (httpRequest) => {
      const body = (await httpRequest.json()) as {
        model: string;
        messages: Message[];
        tools?: Array<{ function: { name: string } }>;
      };
      const request: ModelRequest = {
        model: body.model,
        messages: body.messages,
        tools: (body.tools ?? []).map((tool) => tool.function.name),
        at: Date.now(),
      };
      const previous = requests.filter(({ model }) => model === request.model).length;
      requests.push(request);
      const { text = "", calls, delay, error } = script(request, previous);
      if (delay) await Bun.sleep(delay);
      if (error) {
        return Response.json({ error: { message: "MODEL-FAILED" } }, { status: error });
      }
      if (!calls) return stream({ content: text }, "stop");
      const tool_calls = calls.map(({ name, args, id = `call_${crypto.randomUUID()}` }, index) => ({
        index,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      }));
      return stream({ tool_calls }, "tool_calls");
    },
  });
}

export type LabOptions = {
  version: string;
  script: Script;
  /** The options of the plugin. */
  options?: Record<string, unknown>;
  /** More variables for opencode. */
  env?: Record<string, string>;
};

export class Lab {
  readonly requests: ModelRequest[] = [];
  readonly directory: string;
  readonly project: string;
  readonly executable: string;
  /** opencode only gets these variables, so it cannot use the settings or accounts of the user. */
  readonly env: Record<string, string>;
  /** Stop what the test started on its own. */
  onClose?: () => void;
  private readonly configFile: string;
  /** opencode V1 installs packages with its configuration, which takes more than a minute. */
  private readonly savedConfig: string;
  private readonly isV1: boolean;
  private readonly models: ReturnType<typeof serveModels>;
  private server?: ChildProcess;
  private url = "";
  private authorization = "";

  constructor({ version, script, options = {}, env = {} }: LabOptions) {
    fs.mkdirSync(path.join(CACHE, "labs"), { recursive: true });
    this.directory = fs.mkdtempSync(path.join(CACHE, "labs", `${version}-`));
    this.isV1 = version.startsWith("1.");
    this.executable = executableOf(version);
    this.project = path.join(this.directory, "project");
    this.configFile = path.join(this.directory, "config/opencode/opencode.json");
    this.savedConfig = path.join(CACHE, `config-${version}`);
    this.models = serveModels(script, this.requests);
    this.env = {
      PATH: process.env.PATH ?? "",
      HOME: path.join(this.directory, "home"),
      XDG_CONFIG_HOME: path.join(this.directory, "config"),
      XDG_DATA_HOME: path.join(this.directory, "data"),
      XDG_STATE_HOME: path.join(this.directory, "state"),
      XDG_CACHE_HOME: path.join(this.directory, "cache"),
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
      ...env,
    };

    for (const directory of [this.project, this.env.HOME, path.dirname(this.configFile)]) {
      fs.mkdirSync(directory, { recursive: true });
    }
    if (fs.existsSync(this.savedConfig)) {
      fs.cpSync(this.savedConfig, path.dirname(this.configFile), { recursive: true });
    }
    fs.writeFileSync(path.join(this.project, "notes.txt"), "Some notes\n");
    // opencode asks before it reads this one
    fs.writeFileSync(path.join(this.project, ".env"), "SECRET=1\n");
    Bun.spawnSync(["git", "init", "-q", this.project]);

    const models = ["main", "w1", "w2", "sub"].map((id) => [id, { name: id, tool_call: true }]);
    const pluginOptions = { workers: ["fake/w1", "fake/w2"], ...options };
    const isLocal = path.isAbsolute(PLUGIN);
    this.writeConfig({
      model: "fake/main",
      provider: {
        fake: {
          npm: "@ai-sdk/openai-compatible",
          name: "Fake",
          options: { baseURL: `http://127.0.0.1:${this.models.port}/v1`, apiKey: "x" },
          models: Object.fromEntries(models),
        },
      },
      ...(this.isV1
        ? { plugin: [[isLocal ? `file://${PLUGIN}/index.js` : PLUGIN, pluginOptions]] }
        : { plugins: [{ package: PLUGIN, options: pluginOptions }] }),
    });
  }

  private writeConfig(config: unknown): void {
    fs.writeFileSync(this.configFile, JSON.stringify(config, null, 2));
  }

  log(): string {
    return fs.readFileSync(path.join(this.directory, "opencode.log"), "utf8");
  }

  /**
   * Start opencode. As the managed `service`, it goes on with what the previous one was doing when
   * it stopped.
   */
  async start({ service = false } = {}): Promise<void> {
    const log = fs.openSync(path.join(this.directory, "opencode.log"), "w");
    const args = service
      ? ["--service", "--hostname", "127.0.0.1", "--port", String(freePort())]
      : ["--port", "0"];
    this.server = spawn(this.executable, ["serve", ...args, "--print-logs"], {
      cwd: this.project,
      env: this.env,
      stdio: ["ignore", log, log],
    });
    fs.closeSync(log);

    if (service) {
      const file = path.join(this.env.XDG_STATE_HOME, "opencode/service.json");
      await until(async () => {
        if (!fs.existsSync(file)) return false;
        const { url, password } = JSON.parse(fs.readFileSync(file, "utf8"));
        this.connect(url, password);
        return this.api("GET", "/api/session").then(
          () => true,
          () => false,
        );
      }, "the service starts");
      return;
    }

    const ready = this.isV1 ? /listening on http/ : /server password \S+/;
    await until(() => ready.test(this.log()), "opencode starts");
    const [url] = this.log().match(/http:\/\/127\.0\.0\.1:\d+/) ?? [""];
    this.connect(url, this.log().match(/server password (\S+)/)?.[1]);
    if (this.isV1 && !fs.existsSync(this.savedConfig)) {
      // It answers when it has installed them
      await this.api("GET", "/config");
      fs.cpSync(path.dirname(this.configFile), this.savedConfig, { recursive: true });
    }
  }

  private connect(url: string, password?: string): void {
    this.url = url;
    this.authorization = password ? `Basic ${btoa(`opencode:${password}`)}` : "";
  }

  async shutDown(): Promise<void> {
    if (!this.server) return;
    const closed = new Promise((resolve) => this.server?.once("close", resolve));
    this.server.kill();
    await closed;
    this.server = undefined;
  }

  async close(): Promise<void> {
    await this.shutDown();
    this.kill();
  }

  /** Remove the lab at once, whatever it is doing. */
  kill(): void {
    this.server?.kill("SIGKILL");
    this.onClose?.();
    this.models.stop(true);
    openLabs.delete(this);
    if (!process.env.E2E_KEEP) fs.rmSync(this.directory, { recursive: true, force: true });
  }

  async api<T = unknown>(method: string, route: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.authorization) headers.authorization = this.authorization;
    const response = await fetch(this.url + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** The requests of an agent with this model, without the ones for titles. */
  of(model: string): ModelRequest[] {
    return this.requests.filter((request) => request.model === model && request.tools.length > 0);
  }

  /** Wait until this number of workers have received their prompt. */
  async workersRun(count = 2): Promise<void> {
    const isWorker = ({ model }: ModelRequest) => model === "w1" || model === "w2";
    await until(() => this.requests.filter(isWorker).length >= count, "the workers run");
    await Bun.sleep(300);
  }

  // ---------------------------------------------------------------- opencode V2

  async session(model = "main", providerID = "fake"): Promise<string> {
    const input = { title: "test", model: { id: model, providerID } };
    return (await this.api<{ data: Session }>("POST", "/api/session", input)).data.id;
  }

  prompt(id: string, text: string): Promise<unknown> {
    return this.api("POST", `/api/session/${id}/prompt`, { text });
  }

  wait(id: string): Promise<unknown> {
    return this.api("POST", `/api/experimental/session/${id}/wait`);
  }

  /** Send a prompt and wait for the agent. Without a session, start one. */
  async ask(text: string, id?: string): Promise<string> {
    const session = id ?? (await this.session());
    await this.prompt(session, text);
    await this.wait(session);
    return session;
  }

  /** What the TUI does when the user presses Esc, or with `resume`, sends a queued prompt now. */
  interrupt(id: string, { resume = false } = {}): Promise<unknown> {
    return this.api("POST", `/api/session/${id}/interrupt${resume ? "?resume=true" : ""}`, {});
  }

  async transcript(id: string): Promise<TranscriptMessage[]> {
    const route = `/api/session/${id}/context`;
    return (await this.api<{ data: TranscriptMessage[] }>("GET", route)).data;
  }

  /** The child sessions, by title: `moa:w1` and `moa:w2` are the workers. */
  async children(id: string): Promise<Record<string, Session>> {
    const { data } = await this.api<{ data: Session[] }>("GET", `/api/session?parentID=${id}`);
    return Object.fromEntries(data.map((session) => [session.title, session]));
  }

  async outcomes(id: string): Promise<Array<string | undefined>> {
    const children = await this.children(id);
    return [children["moa:w1"]?.outcome, children["moa:w2"]?.outcome];
  }

  /** Change an option of the plugin, so that opencode reloads it. */
  async reloadPlugin(): Promise<void> {
    const loads = () => this.log().split("loading plugin").length;
    const before = loads();
    const config = JSON.parse(fs.readFileSync(this.configFile, "utf8"));
    config.plugins[0].options.agent = "general";
    this.writeConfig(config);
    await until(() => loads() > before, "opencode reloads the plugin");
    await Bun.sleep(500);
  }
}

function freePort(): number {
  const server = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = server;
  server.stop(true);
  return port ?? 0;
}

const openLabs = new Set<Lab>();

/**
 * Remove the labs that are still open. Each file calls it at the end, because a test that runs out
 * of time does not close its own.
 */
export function removeLabs(): void {
  for (const lab of openLabs) lab.kill();
}

// With Ctrl+C or `timeout`, bun ends without calling it. Nothing can wait here, because bun would
// start more tests meanwhile. And it is not `once`, because `bun run` repeats the signal, which
// would end bun before this finishes.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    removeLabs();
    process.exit(1);
  });
}

/** A lab, with opencode running unless `start` is false. */
export async function openLab(
  options: LabOptions,
  start: { service?: boolean } | false = {},
): Promise<Lab> {
  const lab = new Lab(options);
  openLabs.add(lab);
  try {
    if (start) await lab.start(start);
    return lab;
  } catch (error) {
    await lab.close();
    throw error;
  }
}

/** Run a test with a lab, and remove the lab afterwards. */
export async function withLab(
  options: LabOptions,
  test: (lab: Lab) => Promise<void>,
  start?: { service?: boolean } | false,
): Promise<void> {
  const lab = await openLab(options, start);
  try {
    await test(lab);
  } finally {
    await lab.close();
  }
}
