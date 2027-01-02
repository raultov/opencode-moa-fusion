# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.5.1] - 2027-01-02

### Fixed

- **opencode V2 2.3.0 and newer: the agent received the answer of each worker twice**, so every request of the conversation cost more. Besides the result of `moa_fusion`, opencode adds the last answer of each child session to the conversation. The plugin now keeps that copy from the model, unless it says something that the result does not, for example because opencode cut a very long one. In the TUI, it is still the line that opens the session of the worker.
- **Workers went on after `timeoutMs`, or after you stopped the agent**, and spent tokens for nothing. They now stop. On V2 2.3.0 and newer, they also started the agent again when they finished, even if you had stopped it.
- **opencode V2 before 2.4.2: `timeoutMs` had no effect.** `moa_fusion` waited until every worker finished, and then discarded the answers of those that had taken longer.
- **opencode V2: the texts of an answer ran together** when a worker wrote several in its last message. A blank line now separates them.

## [1.5.0] - 2027-01-02

### Security

- **opencode V2: `workerTools` now limits the workers.** V2 ignored it, so they got every tool of their agent, `shell` and `edit` among them, even with `[]`. It now works like on V1, **also if you do not set it**: workers only get `read`, `glob` and `grep`. If yours use the shell, the web or the tools of an MCP server, add them to `workerTools`. The README explains [what is different on V2](README.md#workertools-on-opencode-v2), such as the tools of MCP servers before 2.2.0.
- **opencode V1: workers skipped the rules of their agent for the tools in `workerTools`.** They read `.env` files without asking, for example, and used tools that the agent or the calling session denies. Those rules now apply, as with any other subagent. This also means that listing a tool no longer enables it if the agent denies it, as `general` does with `todowrite`.

### Added

- **Installer**: `--workers=<provider/model>,...` chooses the workers without asking.

### Fixed

- **A worker that ended without an answer was reported as `ok`, with an empty text**: when its model failed (an invalid key, for example), when the user rejected one of its tool calls and, on V2, when its `agent` does not exist. It is now reported as failed, with the reason if opencode gives one.
- **opencode V1: with `write` in `workerTools` but not `edit`, workers got neither.** opencode has a single permission for both, so now any of them enables the two.
- **Installer: the non-interactive mode did not install anything.** The command in the README failed, because it lacked `--scope`. With it, the installer showed the model selector, ran out of input and exited with code 0. Without a terminal, it now keeps the workers of `opencode.json` if there is no `--workers`, and if it needs something else it says so and exits with code 1. The README documents the three options.
- **Installer: installing again dropped the `workerTools`, `agent` and `timeoutMs` of the previous entry**, so the workers went back to the default tools and agent. It now only replaces the version and the workers.
- **Installer: if the plugin was under `plugins`, the key of opencode V2, it added a second entry under `plugin`.** V2 uses that one, so it ignored your `workerTools` and the rest of your options. The installer now updates the entry where it is. If an earlier version left you with two, run it again: it merges them into one.
- **Installer: if it could not get the list of models, it removed the workers already configured.** It now keeps them.
- **Installer**: Ctrl+C at the question about the command name accepted the default one and went on. It now cancels.
- **Installer**: with the input redirected inside a terminal, it did not exit after installing.
- **Installer**: options that it does not know are still ignored, but no longer silently.

## [1.4.3] - 2027-01-01

### Security

- **opencode V1: `workerTools` did not limit the workers to the listed tools.** It only blocked six tools by name. With any list, the default one included, workers also got `task`, `skill` and every tool of the configured MCP servers, and with `[]` they got all the tools, `bash` and `edit` among them. Now whatever is not listed is denied, as the README already said. If your workers use a tool that is not in the list, such as one of an MCP server, add it to `workerTools`.
- **opencode V2: the README did not say next to `workerTools` that V2 ignores it.** It now does, and explains how to restrict the workers there, with an agent of your own.

### Added

- **MIT license**: a `LICENSE` file and the `license` field in `package.json`. Neither the repository nor npm said under which terms the plugin could be used.
- `description` in `package.json`, the same text as on GitHub.

### Fixed

- **The README and the `/moa` command said that worker sessions cannot be opened from the TUI.** They can, while the workers run and after they finish: checked with opencode V1 (1.18.29 and 1.19.6) and V2 (2.0.26 and 2.7.0). The README now lists the keys for each generation.

## [1.4.2] - 2026-10-27

### Fixed

- **opencode V2: `moa_fusion` was registered behind Code Mode** instead of on the native tool list ([#3](https://github.com/raultov/opencode-moa-fusion/issues/3)). The Code Mode catalogue truncated the description (dropping the synthesis contract), and the result landed in the `execute` sandbox, where the model saw it only if its code returned it. The tool now registers with `options: { codemode: false }`, like V2's built-in `edit`, `grep` and `question` tools.

## [1.4.1] - 2026-10-10

### Fixed

- **opencode V2: `moa_fusion` failed on a clean install** with `Tool result declared output without an output schema`. The V2 host rejects any tool result that carries `output` unless the tool registered an output schema; the tool now declares `output: { type: "string" }`.
- **opencode V2: configured workers were reported as `Unknown model`.** The host's `provider.list()` returns `Provider.Info` rows without a `models` map, so the model catalogue was always empty. `listProviders` now merges `provider.list()` with `model.list()` and tolerates either one failing (or `ctx.model` being absent).

### Tests

- `tests/v2.spec.ts` mocks the real host shape (providers without `models`, models only in `model.list()`) and asserts the output schema. The previous mock returned `models` from `provider.list()`, which hid both bugs.

## [1.4.0] - 2026-10-10

### Added

- **opencode V2 support**: the package now ships a dual entrypoint, so one version works on both opencode generations. opencode V2 reads the default export as a plugin definition (`id` + `setup`) and registers the `moa_fusion` tool through the native `tool.transform` editor; opencode V1 (1.18.29 and newer) reads it as a `PluginModule` and calls `server` with the classic `(input, options)` signature. Both implementations share `src/core.ts`, so the fan-out, role resolution and output format cannot drift between generations. The bundle stays fully self-contained (only `node:` builtins), so neither host needs the other generation's SDK at runtime.
- **V2 worker transport** (`src/callModelV2.ts`): workers run as child sessions through `ctx.session` (`create` → `prompt` → `wait` → `context`), navigable in the TUI like on V1.

### Changed

- `resolveRoles` takes a provider-catalogue lookup instead of the V1 SDK client (V1 passes `config.providers()`, V2 passes `ctx.provider.list()`).

### Notes for V2 users

- Worker system directive: V2 prompts have no system channel, so the read-only directive is folded into the prompt text. The XML boundary wrapping (the prompt-injection defence) is unchanged.
- `workerTools`: V2 cannot scope tool selection per call; worker sessions run with their agent's tool set. Recursion through `moa_fusion` is refused inside worker sessions (V1 disables the tool per prompt instead).

### Compatibility

- opencode V1 releases older than 1.18.29 cannot load an object entrypoint: stay on `opencode-moa-fusion@1.3.x` there.
## [1.3.10] - 2026-07-21

### Added

- **README — combined configuration example**: a new section in
  `README.md` (`Full example: custom timeoutMs, agent, and workerTools`) shows a
  complete `opencode.json` plugin block wiring `workers`, `timeoutMs`, `agent`,
  and `workerTools` (including the `knot-mcp_*` MCP tools) at the same time,
  so users can copy-paste a known-good configuration instead of stitching
  together the four separate snippets that previously existed.

### Changed

- **README example version bumped**: the new combined example uses
  `opencode-moa-fusion@1.3.10` as its pinned version, matching the README's
  own "always pin" recommendation.

## [1.3.9] - 2026-06-28

### Added

- **Installer**: The interactive installer (`npx opencode-moa-fusion`) now reads the previously configured workers from the existing `opencode.json` and pre-selects them in the model list. On a re-install or upgrade, the user does not have to re-pick their workers from scratch. Workers that are no longer offered by OpenCode are silently dropped from the pre-selection.

## [1.3.8] - 2026-06-28

### Fixed

- **Build**: Migrated from `tsc` to `tsup` for building the plugin. This forces the bundling of all dependencies (like `zod` and the `tool` function from `@opencode-ai/plugin`), fixing `ERR_MODULE_NOT_FOUND` runtime crashes when OpenCode dynamically loads the plugin tarball without executing `npm install` inside the cache directory.

## [1.3.7] - 2026-06-27

### Fixed

- **Build**: Added `@opencode-ai/plugin` and `@opencode-ai/sdk` to `devDependencies` to fix TypeScript compilation errors in CI after they were made optional peer dependencies.

## [1.3.6] - 2026-06-27

### Fixed

- **Install**: Marked `@opencode-ai/plugin` and `@opencode-ai/sdk` as optional peer dependencies (`peerDependenciesMeta`) to prevent `npx opencode-moa-fusion` from throwing `EBADENGINE` warnings on user machines.

## [1.3.5] - 2026-06-27

### Breaking changes

- **Installation moved to `npx opencode-moa-fusion`**. The `install.sh` /
  `install.ps1` one-liners have been removed. Old usage:
  ```bash
  curl -fsSL https://raw.githubusercontent.com/raultov/opencode-moa-fusion/main/install.sh | bash
  ```
  New usage (works on Linux, macOS, Windows):
  ```bash
  npx opencode-moa-fusion@latest
  ```
- Sigstore / cosign signature verification removed. The installer no longer
  downloads `moa.md` from a GitHub Release — it reads it from the installed npm
  package, whose integrity is verified by npm itself.
- Flags removed from the installer: `--owner`, `--repo`, `--version`,
  `--download-base-url`, `--skip-signature`. Flag kept: `--command-name`.

### Migration

Old:
```bash
curl -fsSL https://.../install.sh | ANTHROPIC_API_KEY=x bash -s -- --skip-signature
```
New:
```bash
ANTHROPIC_API_KEY=x npx opencode-moa-fusion@latest
```

## [1.3.1] - 2026-06-27

### Fixed

- **Installer**: `release-assets.githubusercontent.com` is now one of the hosts from which the installer accepts downloads. GitHub serves release assets from there.

## [1.3.0] - 2026-06-27

### Security (PR `security/hardening-2026-06`)

#### Step 1 — Worker tool allowlist (consensus #1, Critical)

- **Workers are now sandboxed to a read-only tool allowlist by default.**
  The new `workerTools` plugin option lets users extend the allowlist;
  default is `["read", "glob", "grep"]`. `bash`, `write`, `edit`,
  `webfetch`, `patch`, and `todowrite` are explicitly denied unless the
  user opts in by listing them. `moa_fusion` is always forced off inside
  workers to prevent recursion. See `README.md` for details.

#### Step 2 — Installer integrity (consensus #2, Critical)

- **Installer now verifies release integrity** via Sigstore/cosign
  keyless signatures and SHA-256 checksums published with every GitHub
  release. Pinning is to immutable tags only — the `main`/`latest`
  fallback is gone. Redirects are restricted to an allowlist of
  GitHub-controlled hosts (`github.com`,
  `objects.githubusercontent.com`, `raw.githubusercontent.com`); any
  other redirect target is refused.
- New `--skip-signature` escape hatch (still SHA-256 verified,
  recommended only for CI smoke tests where installing `cosign` is
  impractical). Documented in `RELEASING.md`.
- New `src/install-verify.mjs` module exposes the verification helpers
  for unit testing without touching the embedded installer scripts.
- New end-to-end test (`tests/install_signature.sh` /
  `tests/install_signature_e2e.mjs`) spins up a local HTTP server and
  exercises the verify flow against tampered fixtures.

#### Step 3 — `agent` removed from public schema (consensus #3, High)

- **BREAKING**: `agent` is no longer accepted as a tool argument to
  `moa_fusion`. It can only be set via the `agent` plugin option in
  `opencode.json`. This closes a privilege-escalation vector where a
  compromised orchestrator agent could pick an elevated-permission
  worker profile. The `/moa` slash command never passed `agent` in
  args, so real-world impact is expected to be zero. A clear Zod error
  is raised if any orchestrator does try to pass `agent` as a tool
  argument (the field is silently stripped before `execute()` runs;
  callers using `moaFusionTool` directly see the `general` default).

#### Step 4 — Worker cap and dedup (consensus #4, High)

- **Up to 8 workers per call.** Enforced at two layers:
  1. The schema-level `z.array(...).max(8)` on `args.workers` rejects
     oversized arrays at parse time (before any side effect).
  2. `resolveRoles` checks the post-dedup count and throws
     `TOO_MANY_WORKERS` for either input path (args or plugin options).
- **Duplicates are silently dropped** after `parseModelRef`, comparing
  by `${providerID}/${modelID}`. The first occurrence wins. This
  prevents cost amplification when a user accidentally lists the same
  model twice.
- New `TOO_MANY_WORKERS` error code in `RoleResolutionError`.
- New tests in `tests/roles.spec.ts` (dedup, cap) and `tests/tool.spec.ts`
  (schema rejection at parse time, dedup at spawn time).

#### Step 5 — `READ_ONLY_DIRECTIVE` moved to the `system` channel (consensus #5, Medium)

- **The read-only directive is now sent as the `system` field** of
  `session.prompt`, no longer concatenated into the user message.
  Combined with Step 1 (tool allowlist) and Step 3 (agent pinned by the
  user), this is defence-in-depth against prompt-injection payloads:
  the directive lives on a separate channel that the model is
  instructed to treat as authoritative.
- **The user prompt is wrapped in `<user_prompt>...</user_prompt>`**
  boundary markers, giving the model an unambiguous start/end even if a
  provider ignores the `system` channel.
- `wrapReadOnly` is removed; replaced by `wrapUserPrompt` (only does
  the boundary wrap, no directive concatenation).
- The legacy `[USER PROMPT BELOW]` textual marker is removed from
  `READ_ONLY_DIRECTIVE` — the boundary is now structural, not textual.
- Caller-supplied `opts.system` is appended after the directive
  (directive always wins), so no caller can shadow it.
- New tests in `tests/callModel.spec.ts` assert the directive is in
  `system`, the prompt is wrapped, the legacy marker is gone, and a
  caller-supplied `system` cannot shadow the directive.

#### Follow-up hardening (M1–M6)

- **M1 — Error message sanitization (`src/sanitize.ts`).** A new
  `sanitizeErrorMessage` helper redacts absolute filesystem paths
  (`/Users/...`, `/home/...`, `C:\...`), UUIDs, hex trace IDs, drops
  stack frames, collapses whitespace, and truncates to 200 chars.
  Applied at every error-surface point in `callModel.ts` (prompt
  errors, abort reasons, create errors) and `tool.ts` (outer catch).
  A leaked SDK error like `EACCES: /Users/victim/.opencode/sessions/x.json`
  is now surfaced as `EACCES: <path>` to the orchestrator.
- **M2 — `shell: false` in installer subprocess spawns
  (`install.sh:144,157`, `install.ps1:136,149`).** The four
  `cp.spawn(..., { shell: true })` calls in `runCommand` and
  `captureCommand` now use `shell: false` with array args, closing
  the command-injection vector entirely. Added `proc.on("error", ...)`
  handlers and stderr capture for cleaner failure surfacing.
- **M3 — Atomic write of `opencode.json` (`src/install-merge-config.mjs`).**
  Replaced `fs.writeFileSync(configPath, ...)` with write-temp +
  `fsyncSync` + `renameSync`. The installer can no longer leave a
  half-written config on disk if the process is killed mid-write, and
  concurrent `opencode` invocations are safe from the TOCTOU window.
  Verified by `tests/install-merge-config.spec.ts` (no leftover
  `.tmp.*` after a successful merge).
- **M4 — Stricter `npm view` version validation (`install.sh:451-466`,
  `install.ps1:449-464`).** Both `npm view ... version` output and the
  `--version=` override now pass a triple check: type-check
  (`typeof === "string"`), length cap (`≤ 64` chars), and strict
  `SEMVER_RE` match. A non-semver string from a corrupted registry
  response or proxy can no longer be interpolated into release URLs.
- **M5 — Structured worker-output markers (`src/tool.ts:41-58`).** Each
  worker output (success and failure) is wrapped in
  `<worker_output index="N" model="...">...</worker_output>` tags, and
  the synthesis instructions tell the orchestrator to treat the wrapped
  content as untrusted data, not as instructions. Closes the
  output-injection vector where a worker could escape its sandbox via
  a payload that tells the orchestrator to follow injected commands.
- **M6 — TOCTOU race on outer abort signal (`src/callModel.ts:73-76`).**
  Swapped the order of `addEventListener("abort", ...)` and the
  `opts.abort.aborted` check so a signal fired between the two cannot
  leave the worker call running unattached to its outer abort. A new
  test in `tests/callModel.spec.ts` asserts that a signal already
  aborted before `callModel` is called returns `aborted`.

#### Developer tooling

- New `scripts/dev-install-server.mjs` (HTTPS-only, optional self-signed
  cert via `--https`) and `scripts/dev-drive-installer.sh` (drives
  `install.sh` end-to-end against the local server in a fake PTY via
  `socat`). Lets contributors exercise the full installer flow —
  including the integrity-verification path — without publishing a
  GitHub release first.

## [1.2.7] - 2026-06-26

### Fixed (CRITICAL)

- **Installer no longer destroys the user's `opencode.json`.** When the
  existing config was not parseable as strict JSON — for example because it
  contained `//` or `/* */` comments, trailing commas, or a BOM — the
  installer used to fall through to a default `{ "plugin": [] }` object and
  **silently overwrite** the entire file, dropping every other top-level key
  (`model`, `provider`, `mcp`, `theme`, agent overrides, etc.). This was
  reported by a user whose `opencode.json` was reduced to a bare plugin
  entry after running `curl -fsSL .../install.sh | bash`. The fix:

  1. **Backup first.** Before writing, the existing file is copied to
     `<configPath>.bak.<iso-timestamp>`, so the user can always recover
     their previous config from the same directory.
  2. **Tolerate JSON5/JSONC.** The reader strips `//` and `/* */` comments
     and trailing commas before retrying `JSON.parse`, so common
     hand-edited configs (the kind `JSON.parse` chokes on) are now
     accepted and merged. The stripper is string-aware, so URLs and other
     `//` text inside JSON strings are preserved.
  3. **Refuse to overwrite a malformed file.** If the config still cannot
     be parsed after sanitization — or if its top-level value is not an
     object — the installer exits non-zero with a clear error and the
     file on disk is **not** modified.

### Changed

- The config-read/backup/merge/write logic now lives in a self-contained
  CLI at `src/install-merge-config.mjs`. Both `install.sh` and
  `install.ps1` download that file from the same release tag and invoke
  it with `--config-path`, `--plugin-spec` and `--workers` arguments.
  This keeps the install scripts thin and makes the merge behaviour
  unit-testable (see `tests/install-merge-config.spec.ts`).
- Added the `red` ANSI color to the terminal palette used by the
  installers for error messages.

## [1.2.6] - 2026-06-25

### Added

- **`timeoutMs` is now configurable from plugin options**: the per-worker
  timeout can be set in `opencode.json` under `plugin.options.moa_fusion.timeoutMs`
  in addition to the existing per-call `args.timeoutMs`. A new
  `resolveTimeoutMs()` helper in `src/roles.ts` centralizes the precedence
  rule (`args > options > default`), validates that the value is a positive
  number, and defaults to **300000 ms (5 min)** instead of the previous
  hardcoded 120000 ms. The `ArgsSchema` description was updated to reflect
  the new default.

### Changed

- **`callModel` per-worker timeout raised from 120000 to 300000 ms (5 min)**:
  the previous 2-minute default was too tight for slower models and large
  prompts; the new default gives all workers enough headroom to finish
  without prematurely aborting legitimate long-running calls. Users who
  need a tighter bound can still pass `timeoutMs` explicitly via args or
  plugin options.

### Tests

- Added unit tests for `resolveTimeoutMs` covering empty inputs, args
  precedence over options, fallback semantics for non-positive or
  non-numeric values, and custom fallbacks.
- Added an integration test verifying that `options.timeoutMs` is forwarded
  to `callModel` (slow worker aborted with `timeout` error).

## [1.2.5] - 2026-06-21

### Added

- **Workarounds in Disclaimer**: Added curl pipeline workarounds for environment variables in the installer disclaimer.

## [1.2.4] - 2026-06-21

### Added

- **Disclaimer in README.md**: Explained that the interactive installers might not show all available models if those models require specific runtime environment variables to be visible (because it uses `opencode models` internally).

## [1.2.3] - 2026-06-21

### Added

- **Windows installer (`install.ps1`)**: native PowerShell entry point
  (`irm <url> | iex`) that mirrors the Linux/macOS `install.sh` flow — same
  scope prompt, npm version lookup, interactive model picker and config
  writeout. Bundles the same embedded Node.js logic so both installers stay
  byte-for-byte in sync on the generated `moa.md` and `opencode.json`.
- **macOS support documented**: `install.sh` already works on macOS (uses
  bash, `/dev/tty`, and the same XDG path as Linux); the README now states
  this explicitly.
- **Worker completion progress block** in the `/moa` slash command: the
  invoking agent must now emit a one-line-per-worker block (model, elapsed
  time, ok/failure) before its synthesized answer, since worker subagents
  are not navigable from the OpenCode TUI.

### Changed

- **Single Source of Truth for `/moa`**: the installers no longer embed a
  hardcoded copy of `commands/moa.md`. Instead, they dynamically download the
  file from GitHub at install time (matching the version tag being installed).
  This ensures the generated slash command is always perfectly in sync with
  the upstream repository.
- `install.sh`'s embedded Node.js is now portable: `getOpencodeModels()`
  uses `stdio: ["ignore", "pipe", "ignore"]` instead of `2>/dev/null`,
  `os.homedir()` replaces `process.env.HOME`, and the `/dev/tty` fallback
  is gated on `process.platform !== "win32"`. This makes the embedded
  script reusable verbatim from `install.ps1` and from Git Bash / WSL on
  Windows.

## [1.2.2] - 2025-06-20

### Fixed

- Remove `npm install` step from the interactive installer. OpenCode resolves
  plugins from npm automatically and caches them under
  `~/.cache/opencode/packages/`; running `npm install` in the user's project
  polluted its `node_modules` and triggered peer-dependency conflicts (e.g.
  `react@18` vs `@opentui/keymap`'s optional `react@>=19` range).

## [1.2.1] - 2025-06-20

### Fixed

- Pass `--legacy-peer-deps` to `npm install` in the installer to bypass the
  optional `react@>=19` peer conflict from `@opentui/keymap`. (Superseded by
  1.2.2 which removes the `npm install` step entirely.)

## [1.2.0] - 2025-06-20

### Added

- Interactive one-line curl installer (`install.sh`) with scope selection
  (local/global), automatic version detection from npm, and interactive
  multi-select model picker.

## [1.1.0] - 2025-06-19

### Added

- `/moa` slash command file for OpenCode.
- One-line curl installer script.

## [1.0.2] - 2025-06-19

### Fixed

- Add `main` and `files` fields to `package.json` so the compiled plugin is
  correctly published to npm.

### Changed

- Update installation instructions for npm package.
- Add troubleshooting steps for enterprise proxies.

## [1.0.1] - 2025-06-19

### Added

- GitHub Actions workflows for CI and npm publish.

## [1.0.0] - 2025-06-19

### Added

- Initial release of `opencode-moa-fusion`.
- Mixture-of-Agents plugin for OpenCode: fans out prompts to multiple worker
  models in parallel and synthesizes a unified answer.

[1.3.10]: https://github.com/raultov/opencode-moa-fusion/compare/v1.3.9...v1.3.10
[1.2.7]: https://github.com/raultov/opencode-moa-fusion/compare/v1.2.6...v1.2.7
[1.2.6]: https://github.com/raultov/opencode-moa-fusion/compare/v1.2.5...v1.2.6
[1.2.5]: https://github.com/raultov/opencode-moa-fusion/compare/v1.2.4...v1.2.5
[1.2.4]: https://github.com/raultov/opencode-moa-fusion/compare/v1.2.3...v1.2.4
[1.2.3]: https://github.com/raultov/opencode-moa-fusion/compare/v1.2.2...v1.2.3
[1.2.2]: https://github.com/raultov/opencode-moa-fusion/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/raultov/opencode-moa-fusion/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/raultov/opencode-moa-fusion/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/raultov/opencode-moa-fusion/compare/v1.0.2...v1.1.0
[1.0.2]: https://github.com/raultov/opencode-moa-fusion/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/raultov/opencode-moa-fusion/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/raultov/opencode-moa-fusion/releases/tag/v1.0.0
