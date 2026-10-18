/**
 * The app's half of pi-web-access's own config file (`web-search.json`).
 *
 * What lives here:
 *   - the LOCAL path resolution (mirrors the extension's getWebSearchConfigDir,
 *     see resolveLocalWebSearchConfigPath — the extension resolves at ITS load
 *     time and caches, so a stale cached dir is impossible as long as we pick
 *     from the same order);
 *   - the keyless default a fresh install gets (create-if-empty only — a file
 *     the user touched is theirs, see ensureDefaultSearchConfig);
 *   - preset application (BYOK: the key arrives from a paste, we never hold
 *     one);
 *   - the PURE merge the remote/WSL sync uses (search-config-sync.ts): the
 *     app-managed keys (MANAGED_SEARCH_CONFIG_KEYS) travel local→remote when
 *     present locally, everything else stays exactly where it is.
 *
 * Every write goes through json-store (read-recoverable → mutate → atomic
 * write), the same posture as pi's own settings.json in pi-settings.ts: an
 * unparseable file blocks the write (bytes preserved), other keys survive.
 *
 * NOT remotely mirrored here: XDG_CONFIG_HOME remotes are a documented
 * residual (ADR 0018) — those pi processes resolve to $XDG_CONFIG_HOME/pi
 * while this module's remote chain targets the ~/.pi layout.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isWriteBlocked, readJsonRecoverable, writeJsonAtomic } from "./json-store";
import {
  DEFAULT_KEYLESS_PRESET_KEY,
  MANAGED_SEARCH_CONFIG_KEYS,
  findSearchPreset,
  type SearchPreset,
  type WebSearchStatus,
} from "../shared/search-presets";

export type { WebSearchStatus };

/** pi-web-access's config file name, inside whichever dir wins the chain. */
export const WEB_SEARCH_CONFIG_FILE = "web-search.json";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The candidate dirs, in pi-web-access's own order minus PI_CODING_AGENT_DIR
 * (which the remote spawn sets only for agentDir overrides — see
 * resolveRemoteWebSearchTarget) and minus the XDG branch (local only):
 *   1. <agentDir>/web-search.json if it exists
 *   2. ~/.pi/web-search.json if it exists     (the pre-agentDir legacy dotfile)
 *   3. <agentDir>                              (the fresh-install default)
 */
export function pickWebSearchConfigDir(
  agentDir: string,
  legacyDir: string,
  exists: (file: string) => boolean,
): string {
  const agentFile = join(agentDir, WEB_SEARCH_CONFIG_FILE);
  if (exists(agentFile)) return agentDir;
  const legacyFile = join(legacyDir, WEB_SEARCH_CONFIG_FILE);
  if (exists(legacyFile)) return legacyDir;
  return agentDir;
}

/**
 * The LOCAL path, mirroring the extension exactly: PI_CODING_AGENT_DIR beats
 * everything (we do not set it for local tabs, but a user launching pipi from
 * a shell that does must still be honored); then the XDG branch (only when the
 * env var is set — where an existing XDG file wins, else legacy, else XDG);
 * then agent-dir-if-exists → legacy-if-exists → agent dir.
 */
export function resolveLocalWebSearchConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const explicitDir = env.PI_CODING_AGENT_DIR;
  if (explicitDir) return join(explicitDir, WEB_SEARCH_CONFIG_FILE);

  const xdgConfigHome = env.XDG_CONFIG_HOME;
  if (xdgConfigHome) {
    const xdgDir = join(xdgConfigHome, "pi");
    if (existsSync(join(xdgDir, WEB_SEARCH_CONFIG_FILE))) return join(xdgDir, WEB_SEARCH_CONFIG_FILE);
    const legacyDir = join(home, ".pi");
    if (existsSync(join(legacyDir, WEB_SEARCH_CONFIG_FILE))) return join(legacyDir, WEB_SEARCH_CONFIG_FILE);
    return join(xdgDir, WEB_SEARCH_CONFIG_FILE);
  }
  const agentDir = join(home, ".pi", "agent");
  const legacyDir = join(home, ".pi");
  return join(pickWebSearchConfigDir(agentDir, legacyDir, existsSync), WEB_SEARCH_CONFIG_FILE);
}

/** Remote candidates in probe order (no XDG — ADR 0018 residual). */
export interface RemoteWebSearchTarget {
  /** First existing candidate, or this default when neither exists. */
  file: string;
  agentFile: string;
  legacyFile: string;
  /** `$XDG_CONFIG_HOME/pi/web-search.json` when the machine has the env var. */
  xdgFile?: string;
}

/** A remote agentDir override pins the env (PTY sets PI_CODING_AGENT_DIR), so
 *  the config file is exactly &lt;agentDir&gt;/web-search.json — no chain needed.
 *
 *  Otherwise the candidates mirror the extension's own chain for a machine
 *  that exported XDG_CONFIG_HOME (ADR 0018 补记二): XDG wins when set, and the
 *  agent-dir copy is NOT consulted in that branch — the extension's code path
 *  for `xdgConfigHome` only looks at the XDG dir, then the legacy dotfile, then
 *  falls back to the XDG dir. Passing `xdg` here removes exactly the silent
 *  mismatch where we wrote one file and pi read another. */
export function remoteWebSearchTarget(
  homeDir: string,
  agentDirOverride?: string,
  xdg?: string,
): RemoteWebSearchTarget {
  if (agentDirOverride) {
    const file = `${agentDirOverride}/${WEB_SEARCH_CONFIG_FILE}`;
    return { file, agentFile: file, legacyFile: file };
  }
  const agentFile = `${homeDir}/.pi/agent/${WEB_SEARCH_CONFIG_FILE}`;
  const legacyFile = `${homeDir}/.pi/${WEB_SEARCH_CONFIG_FILE}`;
  const xdgFile = xdg ? `${xdg}/pi/${WEB_SEARCH_CONFIG_FILE}` : undefined;
  return { file: xdgFile ?? agentFile, agentFile, legacyFile, ...(xdgFile ? { xdgFile } : {}) };
}

/** Pure: the candidate the extension will actually read. Mirrors
 *  `getWebSearchConfigDir` branch for branch (see the extension source quoted in
 *  ADR 0018), with `exists` injected so the same rule serves SFTP, ssh and the
 *  \\wsl$ filesystem. */
export function resolveRemoteSearchConfigFile(
  target: RemoteWebSearchTarget,
  xdg: string | undefined,
  exists: (file: string) => boolean,
): string {
  if (xdg && target.xdgFile) {
    if (exists(target.xdgFile)) return target.xdgFile;
    if (exists(target.legacyFile)) return target.legacyFile;
    return target.xdgFile;
  }
  if (exists(target.agentFile)) return target.agentFile;
  if (exists(target.legacyFile)) return target.legacyFile;
  return target.agentFile;
}

/**
 * Write the default provider field the way the extension resolves it
 * (`searchProvider ?? provider`): an existing `searchProvider` key keeps its
 * seniority and gets the value, otherwise `provider` carries it. Mutates none
 * of the user's other keys.
 */
export function writeProviderField(config: Record<string, unknown>, provider: string): Record<string, unknown> {
  const next = { ...config };
  if ("searchProvider" in next) next.searchProvider = provider;
  else next.provider = provider;
  return next;
}

/**
 * Pure: merge the local app-managed keys into a remote config. Only
 * MANAGED_SEARCH_CONFIG_KEYS travel; a managed key present locally OVERWRITES
 * the remote one, a managed key absent locally LEAVES the remote one alone
 * (no deletion — removing a preset locally is not a destructive act on a
 * server). Everything else — policy, workflow, fetch, tool toggles, keys of
 * channels the presets do not cover — stays exactly as the remote has it.
 */
export function mergeWebSearchConfig(
  local: Record<string, unknown>,
  remote: Record<string, unknown>,
): { merged: Record<string, unknown>; changed: boolean } {
  const merged: Record<string, unknown> = { ...remote };
  let changed = false;
  for (const key of MANAGED_SEARCH_CONFIG_KEYS) {
    if (!(key in local)) continue;
    if (merged[key] === local[key]) continue;
    merged[key] = local[key];
    changed = true;
  }
  return { merged, changed };
}

/** Read the local config as an object; null when absent or unparseable (the
 *  unparseable case is write-blocked in json-store, so no caller may write it). */
export function readLocalWebSearchConfig(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null;
  if (isWriteBlocked(file)) return null;
  const { value } = readJsonRecoverable<Record<string, unknown>>(
    file,
    {},
    (raw) => (isPlainObject(raw) ? raw : null),
  );
  return value;
}

/** Status for the renderer: what the local pi-web-access will actually use. */
export function getWebSearchStatus(): WebSearchStatus {
  const path = resolveLocalWebSearchConfigPath();
  const config = readLocalWebSearchConfig(path);
  const status: WebSearchStatus = { path, setKeys: [] };
  if (!config) return status;
  const provider = config.searchProvider ?? config.provider;
  if (typeof provider === "string" && provider.trim()) status.provider = provider.trim();
  const entries = Object.entries(config);
  status.setKeys = MANAGED_SEARCH_CONFIG_KEYS.filter(
    (key) => key !== "provider" && key !== "searchProvider" && entries.some(([k, v]) => k === key && typeof v === "string" && v.trim().length > 0),
  );
  return status;
}

/**
 * Apply a preset: set the provider (+ key) on the resolved local file.
 * Throws for an unknown preset, an empty key on a keyed preset, or a blocked
 * (unparseable) target file — the caller shows the message.
 */
export function applySearchPreset(presetKey: string, apiKey?: string): WebSearchStatus {
  const preset = findSearchPreset(presetKey);
  if (!preset) throw new Error(`未知搜索模板：${presetKey}`);
  if (preset.apiKeyField) {
    const key = (apiKey ?? "").trim();
    if (!key) throw new Error(`${preset.label}需要 API Key`);
  }
  const file = resolveLocalWebSearchConfigPath();
  const existing = readLocalWebSearchConfig(file);
  if (existsSync(file) && existing === null) {
    throw new Error(`web-search.json 无法解析，未改动（备份见同目录 .corrupt-*）`);
  }
  let config: Record<string, unknown> = existing ?? {};
  config = writeProviderField(config, preset.provider);
  if (preset.apiKeyField) config = { ...config, [preset.apiKeyField]: (apiKey ?? "").trim() };
  writeJsonAtomic(file, config);
  return getWebSearchStatus();
}

/**
 * Startup provisioning: give a BRAND-NEW installation the keyless default so
 * web search works before the user configures anything. Create-only — a file
 * that exists AND holds any key of its own is the user's (or a previous
 * pi-web-access install's) and stays untouched; a blocked write keeps its
 * bytes. Returns true when the default was written.
 */
export function ensureDefaultSearchConfig(env: NodeJS.ProcessEnv = process.env, home?: string): boolean {
  const file = resolveLocalWebSearchConfigPath(env, home);
  if (existsSync(file) || isWriteBlocked(file)) return false;
  const keyless = findSearchPreset(DEFAULT_KEYLESS_PRESET_KEY);
  const config = writeProviderField({}, keyless?.provider ?? "anysearch");
  writeJsonAtomic(file, config);
  return true;
}
