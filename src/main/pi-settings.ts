/**
 * The keys the APP manages inside pi's OWN settings.json
 * (`<agentHome>/settings.json`) — and nothing else in that file.
 *
 * Two keys today, each covering one thing the app promises the user:
 *
 *   - `packages`: the official packages the app needs present. ADR 0013 retired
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
 * which the app does not ferry (ADR 0009) — `buildOfficialPackagesClause` covers
 * the package half on those machines via `pi install`; the sub-agent model pin
 * has no remote path yet (see ADR 0013).
 *
 * That remote half has two transports of its own (ADR 0018 补记): the key-auth
 * install trailer (extension-sync.ts) and, since a password/SFTP server has no
 * trailer at all, `installOfficialPackagesViaExec` over whatever exec channel
 * the target has (index.ts: the one-shot ssh2 exec for SFTP remotes, wsl.exe for
 * distros). `buildPiResolutionLine` is the other half of the fix: every remote
 * `pi` invocation here goes through an INTERACTIVE shell, because that is where
 * nvm/asdf put pi and where the app's own session spawn already looks.
 */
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
 */
export const OFFICIAL_AGENT_PACKAGES = ["npm:pi-subagents", "npm:pi-web-access"] as const;

/** The sub-agent roles the 「子代理模型」 pin applies to. */
export const SUBAGENT_ROLES = ["analyst", "reviewer", "scout"] as const;

/** pi's own agent home. Mirrors theme-sync.agentDir(); kept local so this module
 *  does not pull in the pty/electron graph for its pure parts. `PI_CODING_AGENT_DIR`
 *  is pi's override for it. */
export function agentHomeDir(): string {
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
export function updatePiSettings(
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
 * Best-effort: make sure pi's settings.json lists every official package.
 * Returns the sources actually added (empty when the file already had them, when
 * it could not be parsed, or when `packages` holds something we do not own).
 * A missing settings.json is CREATED with just this key — the same posture
 * theme-sync takes for `theme`, and pi merges a partial file over its defaults.
 */
export function ensureOfficialPackages(agentHome = agentHomeDir()): string[] {
  let added: string[] = [];
  // Report `added` only when the file was really written: a blocked write (an
  // unparseable settings.json — json-store refuses and keeps the bytes) must not
  // claim the package is now configured.
  const written = updatePiSettings(agentHome, (settings) => {
    const merged = mergePackageSources(settings, OFFICIAL_AGENT_PACKAGES);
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

/**
 * 用户显式打开「精简子代理工具面」时我们写进 `subagents.disabledFeatures` 的功能族
 * （ADR 0019 决策 3）。
 *
 * 为什么是这三个：`panes`（pi 的 TUI 分屏，app 不是 TUI）、`schedules`
 * （定时启动的 run）、`lane-metadata`（workflow lane 的元数据显示）在 app 里都没有
 * 消费者，而 `watchdog` / `gates` / `preflight` 是审查与安全检查——省 schema 不能拿
 * 它们换；`missions` 留着，因为它承载 run 的可恢复状态（用户终端里可能在用）。
 *
 * 诚实边界：**没有实测这三个族具体省多少字符**（全关的上限是 18,239 → 10,263）。
 * 这条清单只承诺「不碰语义」，不承诺某个数字。
 */
export const OWN_SUBAGENT_DISABLED_FEATURES = ["panes", "schedules", "lane-metadata"] as const;

/** 只有「缺席」或「完全落在我们自己写过的集合里」才认为那个键是我们的。
 *  用户手写过别的组合（哪怕只是加了 `watchdog`）→ 一律不动。 */
export function isOwnDisabledFeatures(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((v) => typeof v === "string" && (OWN_SUBAGENT_DISABLED_FEATURES as readonly string[]).includes(v));
}

/**
 * Pure: project the app's 「精简子代理工具面」 switch onto
 * `subagents.disabledFeatures`, preserving every other key under `subagents`
 * (the model pin, the user's `defaultModel`, other overrides) exactly as
 * mergeSubagentOverrides does. Only our own value is ever rewritten or removed.
 */
export function mergeSubagentDisabledFeatures(
  settings: Record<string, unknown>,
  enabled: boolean,
): { settings: Record<string, unknown>; changed: boolean } {
  if (!isPlainObject(settings.subagents) && settings.subagents !== undefined) return { settings, changed: false };
  const subagents: Record<string, unknown> = { ...(settings.subagents as Record<string, unknown> | undefined) };
  const current = subagents.disabledFeatures;
  if (current !== undefined && !isOwnDisabledFeatures(current)) return { settings, changed: false };

  if (enabled) {
    if (isOwnDisabledFeatures(current)) return { settings, changed: false };
    subagents.disabledFeatures = [...OWN_SUBAGENT_DISABLED_FEATURES];
  } else {
    if (current === undefined) return { settings, changed: false };
    delete subagents.disabledFeatures;
  }
  const next: Record<string, unknown> = { ...settings };
  if (Object.keys(subagents).length === 0) delete next.subagents;
  else next.subagents = subagents;
  return { settings: next, changed: true };
}

/** Best-effort: write (or clear) the disabledFeatures key. Returns whether the
 *  file changed. */
export function ensureSubagentToolSurface(enabled: boolean, agentHome = agentHomeDir()): boolean {
  return updatePiSettings(agentHome, (settings) => mergeSubagentDisabledFeatures(settings, enabled));
}

/**
 * The remote/WSL half of the package guarantee: a shell clause that installs
 * every official package a machine is missing. Two callers, both over stdin
 * scripts (see installOfficialPackagesViaExec and extension-sync's trailer):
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
 *     uses (China networks time out on the official registry for hours);
 *   - `|| true` on every clause: a machine without pi/node, a registry timeout,
 *     or a failed install is a normal state that must not fail the script
 *     carrying it.
 *
 * On WSL the outer shell is ALREADY `bash -ic` with ADR 0010's PATH cleaning
 * (`wslArgv`), so the inner shell inherits the cleaned PATH and can only ADD to
 * it — the distro's pi stays the one that gets used.
 */
export function buildOfficialPackagesClause(agentHome = "$HOME/.pi/agent"): string {
  const installs = OFFICIAL_AGENT_PACKAGES.map((source) => {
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
 * of every official package (minutes, not seconds).
 */
export async function installOfficialPackagesViaExec(
  run: CommandRunner,
  opts: { agentHome?: string; timeoutMs?: number } = {},
): Promise<{ ok: boolean; error?: string }> {
  const result = await run({
    command: "sh -s",
    stdin: buildOfficialPackagesClause(opts.agentHome),
    timeoutMs: opts.timeoutMs ?? 300_000,
  });
  return result.ok ? { ok: true } : { ok: false, error: result.error ?? "install clause failed" };
}
