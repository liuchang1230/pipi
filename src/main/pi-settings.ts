/**
 * The keys the APP manages inside pi's OWN settings.json
 * (`<agentHome>/settings.json`) — and nothing else in that file.
 *
 * Two keys today, each covering one thing the app promises the user:
 *
 *   - `packages`: the curated packages the app needs present (Nico Bailon's
 *     community packages — NOT pi-official; pi upstream ships no installable
 *     extension packages). ADR 0013 retired
 *     the hand-written delegation extension and made `npm:pi-subagents` the
 *     runner for the shipped sub-agent briefs; ADR 0018 added `npm:pi-web-access`
 *     so web search/fetch exists on every install. pi's package manager installs
 *     a configured-but-missing package while it resolves settings at startup,
 *     so one entry here IS the mechanism — no installer spawn.
 *   - `subagents.agentOverrides.<role>.model`: the user's 「子代理模型」 pin.
 *     `pi-subagents` resolves a child's model as: per-run override →
 *     `agentOverrides.<name>.model` → the agent brief's frontmatter `model` →
 *     `subagents.defaultModel` → the parent session model — and it never looks
 *     at `PI_MODEL`/`PI_PROVIDER`. Those env vars were the RETIRED hand-written
 *     engine's contract; injecting them (and shipping an extension that kept
 *     them in sync) is what this module replaced.
 *
 * Why one module for both: they are the same operation on the same file, and
 * that file is mostly the user's. Every writer goes through {@link updatePiSettings}
 * — read recoverably → mutate exactly one key → atomic write — so no key of
 * theirs is ever dropped, an unparseable file is left alone (json-store moves the
 * bytes aside and blocks the write), and a repeat call is a no-op.
 *
 * Scope: the LOCAL agent home. WSL/remote homes have their own settings.json,
 * which the app does not ferry (ADR 0009) — `buildCuratedPackagesClause` covers
 * the package half on those machines via `pi install`; the sub-agent model pin
 * has no remote path yet (see ADR 0013).
 *
 * That remote half has two transports of its own (ADR 0018 补记): the key-auth
 * install trailer (extension-sync.ts) and, since a password/SFTP server has no
 * trailer at all, `installCuratedPackagesViaExec` over whatever exec channel
 * the target has (index.ts: the one-shot ssh2 exec for SFTP remotes, wsl.exe for
 * distros). `buildPiResolutionLine` is the other half of the fix: every remote
 * `pi` invocation here goes through an INTERACTIVE shell, because that is where
 * nvm/asdf put pi and where the app's own session spawn already looks.
 */
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isWriteBlocked, readJsonRecoverable, writeJsonAtomic } from "./json-store";
import type { CommandRunner } from "./runner";
import type { SubagentModelSettings } from "./settings";

/**
 * `npm:` sources pi install accepts verbatim. Kept as data so the local merge
 * and the remote install trailer cannot drift apart. The order is load order,
 * not priority — pi resolves settings before any tab spawns pi.
 *
 *   - `npm:pi-subagents` (ADR 0013): runs the shipped sub-agent briefs.
 *   - `npm:pi-web-access` (ADR 0018): web search/fetch for every session. Key
 *     tool of the "开箱即用" collaboration layer — web tools need no per-user
 *     authorization, so presence IS the feature (fetch works keyless; search
 *     gets the keyless default or the user's BYOK preset, search-config.ts).
 *
 * "Curated", not "official": both packages are by Nico Bailon (maintainer
 * `nicopreme`), distributed via npm and discoverable in pi's package index —
 * the app's own picks, not pi upstream's. pi officially ships only its four
 * built-in extensions (codemode/tool-search/mcp/llama.cpp) and no packages.
 */
export const CURATED_AGENT_PACKAGES = ["npm:pi-subagents", "npm:pi-web-access"] as const;

/** The sub-agent roles the 「子代理模型」 pin applies to. */
export const SUBAGENT_ROLES = ["analyst", "reviewer", "scout"] as const;

/** pi's own agent home. Mirrors theme-sync.agentDir(); kept local so this module
 *  does not pull in the pty/electron graph for its pure parts. `PI_CODING_AGENT_DIR`
 *  is pi's override for it. */
function agentHomeDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read pi's settings.json, let `mutate` change a copy, write it back atomically
 * when it reports a change. Returns whether the file was written.
 *
 * The one place that touches this file, so the invariants hold for every key:
 * the user's other keys survive, a file we cannot parse is never overwritten
 * (json-store blocks the write and keeps the bytes), and a mutation that changes
 * nothing does not rewrite the file (no mtime churn, no `.bak` per startup).
 * Never throws: callers run on the startup path.
 */
function updatePiSettings(
  agentHome: string,
  mutate: (settings: Record<string, unknown>) => { settings: Record<string, unknown>; changed: boolean },
): boolean {
  const file = join(agentHome, "settings.json");
  try {
    const { value } = readJsonRecoverable<Record<string, unknown>>(file, {});
    const { settings, changed } = mutate(value);
    if (!changed) return false;
    if (isWriteBlocked(file)) return false;
    writeJsonAtomic(file, settings);
    return true;
  } catch (error) {
    console.error(
      `[pi-settings] could not update ${file}:`,
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}

export interface PackageMerge {
  settings: Record<string, unknown>;
  /** Sources appended, in the order they were appended. Empty = no change. */
  added: string[];
}

/**
 * Pure: append `sources` to `settings.packages`, preserving every other key and
 * every entry already there (order included, duplicates included — the file is
 * the user's, and pi's loader tolerates a list it did not write).
 *
 * A `packages` value that exists but is not an array is left alone: we cannot
 * tell what the user meant by it, and clobbering it would lose their edit. The
 * caller then simply reports nothing added.
 */
export function mergePackageSources(
  settings: Record<string, unknown>,
  sources: readonly string[],
): PackageMerge {
  const packages = settings.packages;
  if (packages !== undefined && !Array.isArray(packages)) return { settings, added: [] };
  const current: unknown[] = packages ?? [];
  const added = sources.filter((source) => !current.includes(source));
  if (added.length === 0) return { settings, added: [] };
  return { settings: { ...settings, packages: [...current, ...added] }, added };
}

/**
 * Best-effort: make sure pi's settings.json lists every curated package.
 * Returns the sources actually added (empty when the file already had them, when
 * it could not be parsed, or when `packages` holds something we do not own).
 * A missing settings.json is CREATED with just this key — the same posture
 * theme-sync takes for `theme`, and pi merges a partial file over its defaults.
 */
export function ensureCuratedPackages(agentHome = agentHomeDir()): string[] {
  let added: string[] = [];
  // Report `added` only when the file was really written: a blocked write (an
  // unparseable settings.json — json-store refuses and keeps the bytes) must not
  // claim the package is now configured.
  const written = updatePiSettings(agentHome, (settings) => {
    const merged = mergePackageSources(settings, CURATED_AGENT_PACKAGES);
    added = merged.added;
    return { settings: merged.settings, changed: merged.added.length > 0 };
  });
  return written ? added : [];
}

/**
 * Pure: project the pin onto `subagents.agentOverrides.<role>.model`.
 *
 * Fully qualified `provider/model` wins exactly in the package's precedence, so
 * that is what is written when a provider is known; a bare id still resolves via
 * the registry. Everything else under `subagents` is preserved — `defaultModel`,
 * `agentOverrides.<other role>` (e.g. `oracle`), and other fields of the roles we
 * own (`thinking`, `defaultProvider`) — because the user may have written them.
 *
 * Clearing the pin removes exactly the three `model` fields we own and prunes the
 * containers that become empty, so an unpinned install looks untouched.
 */
export function mergeSubagentOverrides(
  settings: Record<string, unknown>,
  model: SubagentModelSettings | null,
): { settings: Record<string, unknown>; changed: boolean } {
  if (!isPlainObject(settings.subagents) && settings.subagents !== undefined) return { settings, changed: false };
  const subagents: Record<string, unknown> = { ...(settings.subagents as Record<string, unknown> | undefined) };
  if (!isPlainObject(subagents.agentOverrides) && subagents.agentOverrides !== undefined) return { settings, changed: false };
  const overrides: Record<string, unknown> = { ...(subagents.agentOverrides as Record<string, unknown> | undefined) };

  const wanted = model ? (model.provider ? `${model.provider}/${model.model}` : model.model) : null;
  let changed = false;
  for (const role of SUBAGENT_ROLES) {
    const existing = overrides[role];
    if (existing !== undefined && !isPlainObject(existing)) continue; // not ours to rewrite
    const roleSettings: Record<string, unknown> = { ...(existing as Record<string, unknown> | undefined) };
    if (wanted === null) {
      if (!("model" in roleSettings)) continue;
      delete roleSettings.model;
    } else {
      if (roleSettings.model === wanted) continue;
      roleSettings.model = wanted;
    }
    changed = true;
    if (Object.keys(roleSettings).length === 0) delete overrides[role];
    else overrides[role] = roleSettings;
  }
  if (!changed) return { settings, changed: false };

  if (Object.keys(overrides).length === 0) delete subagents.agentOverrides;
  else subagents.agentOverrides = overrides;
  const next: Record<string, unknown> = { ...settings };
  if (Object.keys(subagents).length === 0) delete next.subagents;
  else next.subagents = subagents;
  return { settings: next, changed: true };
}

/** Best-effort: write (or clear) the sub-agent model pin. Returns whether the
 *  file changed. The caller passes the app setting (`getSubagentModelSetting()`)
 *  so this module never imports electron for its pure parts. */
export function ensureSubagentModel(model: SubagentModelSettings | null, agentHome = agentHomeDir()): boolean {
  return updatePiSettings(agentHome, (settings) => mergeSubagentOverrides(settings, model));
}

/**
 * Run a command the way the SESSION runs pi: through an INTERACTIVE shell.
 *
 * Why this is the whole trick (ADR 0018 补记, measured on `crscu@192.168.10.49`):
 * an nvm / asdf / bun install puts BOTH `pi` and the `node` behind it on a PATH
 * that only a shell sourcing .bashrc has. A non-interactive ssh shell therefore
 * fails twice over — first it cannot even find `pi` (`command -v pi` empty; the
 * old clause silently skipped the install), and even after resolving pi's
 * absolute path, invoking it dies with `/usr/bin/env: 'node': No such file or
 * directory` (exit 127; the nvm shim starts with `#!/usr/bin/env node`). The app's
 * own session spawn uses `bash -ic` for exactly this reason, so the guarantee
 * below does the same instead of inventing a second way to find pi.
 *
 * The command is single-quoted; callers must keep it free of `'`.
 */
export function interactiveShellCommand(command: string): string {
  return `bash -ic '${command}'`;
}

/** pi-subagents 真正读取配置的路径（包里的 `getConfigPath()`）：
 *  `<agentHome>/extensions/subagent/config.json`。
 *
 *  为什么不能写 settings.json：`pi-subagents` 的 `subagents.*` 设置只解析
 *  `defaultModel` / `agentOverrides` / `modelScope` 等，**不解析** `disabledFeatures`
 *  与 `scheduledRuns`（0.78.0 与 0.84.0 的 `src/extension/config.js` 都只读这个
 *  config.json）。旧版本写错文件的后果不是报错，而是「开关看着打开了、实际零效果」。 */
function subagentConfigPath(agentHome: string): string {
  return join(agentHome, "extensions", "subagent", "config.json");
}

/**
 * 用户显式打开「精简子代理工具面」时我们写进 `disabledFeatures` 的功能族
 * （ADR 0019 决策 3）。
 *
 * 为什么是这两个：`panes`（pi 的 TUI 分屏，app 不是 TUI）与 `lane-metadata`
 * （workflow lane 的元数据显示）在 app 里都没有消费者，而 `watchdog` / `gates` /
 * `preflight` 是审查与安全检查——省 schema 不能拿它们换；`missions` 留着，因为它
 * 承载 run 的可恢复状态（用户终端里可能在用）。
 *
 * 为什么 `schedules` 不在这个数组里：pi-subagents 明确拒绝它
 * （`config.disabledFeatures does not accept "schedules"; set
 * config.scheduledRuns.enabled to false instead`），照写会让**整个扩展加载失败**。
 * 定时 run 由 `scheduledRuns.enabled: false` 关掉（见 mergeSubagentToolSurface）。
 *
 * 诚实边界：0.84.0 起模型面 schema 已是「13 个顶层参数 + 开放 `options`」（~2k 字符），
 * 这两个族不再能省出老版本那种量级；开关保留的语义是「运行时拒绝 + 描述/guide 文本」。
 * 这条清单只承诺「不碰语义」，不承诺某个数字。
 */
export const OWN_SUBAGENT_DISABLED_FEATURES = ["panes", "lane-metadata"] as const;

/** 旧版本曾把 `schedules` 写进清单；清理时必须仍认得它，否则迁移会把它当用户值。 */
const OWN_SUBAGENT_FEATURE_NAMES = ["panes", "schedules", "lane-metadata"] as const;

/** 只有「缺席」或「完全落在我们写过的集合里」才认为那个键是我们的。
 *  用户手写过别的组合（哪怕只是加了 `watchdog`）→ 一律不动。 */
function isOwnDisabledFeatures(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((v) => typeof v === "string" && (OWN_SUBAGENT_FEATURE_NAMES as readonly string[]).includes(v));
}

function sameFeatureList(value: unknown, expected: readonly string[]): boolean {
  return Array.isArray(value) && value.length === expected.length && value.every((v, i) => v === expected[i]);
}

/**
 * Pure: project the app's 「精简子代理工具面」 switch onto pi-subagents'
 * **config.json**, preserving every key we do not own (`toolDescriptionMode`, the
 * user's `disabledFeatures`, `scheduledRuns.maxPending`, …).
 *
 * Owned values (anything else backs off untouched):
 *   - `disabledFeatures`: absent, or a subset of the three names we ever wrote;
 *   - `scheduledRuns.enabled`: absent or `false`. An explicit `true` is the user
 *     asking for scheduled runs — we keep panes/lane-metadata trimmed but leave
 *     schedules alone rather than overrule them.
 */
export function mergeSubagentToolSurface(
  config: Record<string, unknown>,
  enabled: boolean,
): { config: Record<string, unknown>; changed: boolean } {
  if (!isPlainObject(config)) return { config, changed: false };
  const current = config.disabledFeatures;
  if (current !== undefined && !isOwnDisabledFeatures(current)) return { config, changed: false };

  const next: Record<string, unknown> = { ...config };
  let changed = false;
  const scheduled = config.scheduledRuns;
  const scheduledIsOurs =
    scheduled === undefined ||
    (isPlainObject(scheduled) && (scheduled.enabled === undefined || scheduled.enabled === false));

  if (enabled) {
    if (!sameFeatureList(current, OWN_SUBAGENT_DISABLED_FEATURES)) {
      next.disabledFeatures = [...OWN_SUBAGENT_DISABLED_FEATURES];
      changed = true;
    }
    if (scheduledIsOurs && !(isPlainObject(scheduled) && scheduled.enabled === false)) {
      next.scheduledRuns = { ...(isPlainObject(scheduled) ? scheduled : {}), enabled: false };
      changed = true;
    }
  } else {
    if (current !== undefined) {
      delete next.disabledFeatures;
      changed = true;
    }
    if (isPlainObject(scheduled) && scheduled.enabled === false) {
      const pruned: Record<string, unknown> = { ...scheduled };
      delete pruned.enabled;
      if (Object.keys(pruned).length === 0) delete next.scheduledRuns;
      else next.scheduledRuns = pruned;
      changed = true;
    }
  }
  return { config: next, changed };
}

/**
 * 旧版本把 `disabledFeatures` 写在 pi 的 settings.json（pi-subagents 从不读那里）。
 * 只删我们自己写过的那个键，其他 `subagents.*`（含模型 pin）原样保留；迁移是一次性的。
 */
function stripLegacySubagentDisabledFeatures(
  settings: Record<string, unknown>,
): { settings: Record<string, unknown>; changed: boolean } {
  if (!isPlainObject(settings.subagents)) return { settings, changed: false };
  const subagents: Record<string, unknown> = { ...settings.subagents };
  if (subagents.disabledFeatures === undefined || !isOwnDisabledFeatures(subagents.disabledFeatures)) {
    return { settings, changed: false };
  }
  delete subagents.disabledFeatures;
  const next: Record<string, unknown> = { ...settings };
  if (Object.keys(subagents).length === 0) delete next.subagents;
  else next.subagents = subagents;
  return { settings: next, changed: true };
}

/** Read pi-subagents' config.json, mutate a copy, write it back atomically when
 *  it changed. An unparseable file is never overwritten (json-store blocks the
 *  write). An empty result deletes the file: absent config = the extension's
 *  defaults, and it is a file we created only when the switch was on. */
function updateSubagentConfig(
  agentHome: string,
  mutate: (config: Record<string, unknown>) => { config: Record<string, unknown>; changed: boolean },
): boolean {
  const file = subagentConfigPath(agentHome);
  try {
    const { value } = readJsonRecoverable<Record<string, unknown>>(file, {});
    if (!isPlainObject(value)) return false; // 不是对象：用户/扩展的文件，不碰
    const { config, changed } = mutate(value);
    if (!changed) return false;
    if (isWriteBlocked(file)) return false;
    if (Object.keys(config).length === 0) {
      if (existsSync(file)) rmSync(file);
      return true;
    }
    writeJsonAtomic(file, config);
    return true;
  } catch (error) {
    console.error(
      `[pi-settings] could not update ${file}:`,
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}

/** Best-effort: apply the 「精简子代理工具面」 switch to pi-subagents' own
 *  config.json, and migrate the old (inert) settings.json key away.
 *  Returns whether any file changed. */
export function ensureSubagentToolSurface(enabled: boolean, agentHome = agentHomeDir()): boolean {
  const migrated = updatePiSettings(agentHome, stripLegacySubagentDisabledFeatures);
  const updated = updateSubagentConfig(agentHome, (config) => mergeSubagentToolSurface(config, enabled));
  return migrated || updated;
}

/**
 * The remote/WSL half of the package guarantee: a shell clause that installs
 * every curated package a machine is missing. Two callers, both over stdin
 * scripts (see installCuratedPackagesViaExec and extension-sync's trailer):
 *   - the key-auth install trailer (rides the content apply — same trip, zero
 *     extra round trips);
 *   - the SFTP/password and WSL paths (their own one-shot exec — ADR 0018 补记,
 *     because a password server has no install trailer at all).
 *
 * Properties, all three load-bearing:
 *   - `test -d` first: an already-installed package is left exactly as it is (no
 *     network call on every reconnect, no version chasing — the posture the
 *     user-package mirror takes);
 *   - the install runs in an interactive shell (see interactiveShellCommand),
 *     and the retry uses npmmirror, the same fallback the user-package mirror
 *     uses (China networks time out on the npmjs registry for hours);
 *   - `|| true` on every clause: a machine without pi/node, a registry timeout,
 *     or a failed install is a normal state that must not fail the script
 *     carrying it.
 *
 * On WSL the outer shell is ALREADY `bash -ic` with ADR 0010's PATH cleaning
 * (`wslArgv`), so the inner shell inherits the cleaned PATH and can only ADD to
 * it — the distro's pi stays the one that gets used.
 */
export function buildCuratedPackagesClause(agentHome = "$HOME/.pi/agent"): string {
  const installs = CURATED_AGENT_PACKAGES.map((source) => {
    const name = source.replace(/^npm:/, "").split("@")[0]!;
    const attempt = (extra = "") =>
      `${interactiveShellCommand(`PI_CODING_AGENT_DIR=${agentHome} pi install ${source}${extra}`)} >/dev/null 2>&1`;
    return `( test -d ${agentHome}/npm/node_modules/${name} || ${attempt()} || ${attempt(
      " --registry=https://registry.npmmirror.com",
    )} || true )`;
  });
  return `${installs.join("\n")}\n`;
}

/**
 * Run the package guarantee over any exec-capable channel — the SFTP/password
 * one-shot ssh2 exec, wsl.exe, or a test double. The clause rides stdin as a
 * `sh -s` script (this repo's transport contract: argv stays short and
 * content-free), which is also why the clause may quote.
 *
 * Never throws: a failed install comes back as `{ ok: false, error }` so a
 * connect flow can log it and move on. The timeout covers a cold `npm install`
 * of every curated package (minutes, not seconds).
 */
export async function installCuratedPackagesViaExec(
  run: CommandRunner,
  opts: { agentHome?: string; timeoutMs?: number } = {},
): Promise<{ ok: boolean; error?: string }> {
  const result = await run({
    command: "sh -s",
    stdin: buildCuratedPackagesClause(opts.agentHome),
    timeoutMs: opts.timeoutMs ?? 300_000,
  });
  return result.ok ? { ok: true } : { ok: false, error: result.error ?? "install clause failed" };
}
