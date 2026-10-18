/**
 * Carry the local web-search.json's app-managed keys to a remote/WSL target,
 * on connect — ADR 0018's "key 按连接同步" decision.
 *
 * What travels: exactly MANAGED_SEARCH_CONFIG_KEYS (the provider field plus
 * the presets' key fields), and only when present locally. Merge semantics in
 * search-config.ts (mergeWebSearchConfig). The local file ABSENT locally means
 * nothing to carry: no remote write at all.
 *
 * Transports (the seams the rest of the app already uses):
 *   - SFTP (password remotes): file IO over the existing lease; the target
 *     resolves with client.exists in the same order pi-web-access would.
 *   - ssh.exe (key-auth remotes): one probe trip (`sh -s` + script on stdin)
 *     that resolves the target and dumps the file, then one apply trip that
 *     writes through tmp + `mv -f` (the same atomicity posture content-sync
 *     takes everywhere). Content rides stdin — see ssh-exec.ts's argv limit.
 *   - WSL: the \\wsl$ UNC filesystem, same chain with node's fs.
 *
 * Gate: per-target digest of the local file's bytes, so an unchanged config
 * costs zero round trips on reconnect; the digest map is module state, same
 * pattern as remoteKeyExtSyncHash.
 *
 * Known residual (ADR 0018): a remote that exports XDG_CONFIG_HOME in its
 * interactive shell resolves its config to $XDG_CONFIG_HOME/pi instead; this
 * sync always targets the ~/.pi layout. Failure mode is visible (search
 * reports the old config), never corrupting.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type SftpClient from "ssh2-sftp-client";
import { replaceViaRename, TMP_SUFFIX } from "./content-sync";
import type { CommandRunner } from "./runner";
import {
  mergeWebSearchConfig,
  readLocalWebSearchConfig,
  remoteWebSearchTarget,
  resolveLocalWebSearchConfigPath,
  type RemoteWebSearchTarget,
} from "./search-config";

export interface SearchConfigSyncResult {
  ok: boolean;
  error?: string;
  /** The remote file written (after merge), when any. */
  file?: string;
  /** false = 目标机已与本地一致，没有写盘（手动推送时用来分「已推送」与「已是最新」）。 */
  changed?: boolean;
}

/** Per-target digest of the local bytes we last carried (module state). */
const carriedDigests = new Map<string, string>();

/** Local bytes to carry, or null when there is nothing (absent/unparseable). */
export function localSearchConfigBytes(): string | null {
  const file = resolveLocalWebSearchConfigPath();
  if (!existsSync(file)) return null;
  const config = readLocalWebSearchConfig(file);
  if (!config) return null; // unparseable: never propagate garbage
  return `${JSON.stringify(config, null, 2)}\n`;
}

function localDigest(bytes: string | null): string {
  return createHash("sha256").update(bytes ?? "absent", "utf8").digest("hex");
}

/** Skip the round trips when this target already carries these bytes. */
export function searchConfigDue(targetKey: string, localBytes: string | null): boolean {
  return carriedDigests.get(targetKey) !== localDigest(localBytes);
}

export function markSearchConfigCarried(targetKey: string, localBytes: string | null): void {
  carriedDigests.set(targetKey, localDigest(localBytes));
}

/** Pure: parse a probe's stdout into the resolved target path + remote JSON
 *  payload (empty text = no file yet). Empty `file` = marker missing — the
 *  caller must refuse to apply rather than guess a target. */
export function parseSshProbe(stdout: string): { file: string; text: string } {
  const marker = "__PIPI_WS__";
  const idx = stdout.indexOf(marker);
  if (idx < 0) return { file: "", text: "" };
  const after = stdout.slice(idx + marker.length);
  const file = after.slice(0, after.indexOf("\n")).trim();
  return { file, text: after.slice(after.indexOf("\n") + 1) };
}

/** The probe script: resolve the live target and dump it. Paths are built
 *  INSIDE the script so the remote shell expands `$HOME` at assignment — a
 *  base64-then-decode path would land as a literal "$HOME/…" string, which
 *  POSIX does not expand a second time. base64 keeps the JSON payload off the
 *  shell's quoting path; the marker line carries the RESOLVED absolute path
 *  for the apply. */
export function buildSshSearchConfigProbe(): string {
  return [
    // XDG decides the branch, and the extension checks it FIRST (ADR 0018
    // 补记二). Ask the INTERACTIVE shell: a non-interactive ssh shell does not
    // have the var, while the remote pi inherits it from `bash -ic`.
    `X=$(${xdgResolveCommand()})`,
    `A="$HOME/.pi/agent/web-search.json"`,
    `Q="$HOME/.pi/web-search.json"`,
    `if [ -n "$X" ]; then`,
    `  P="$X/pi/web-search.json"`,
    `  if [ ! -f "$P" ] && [ -f "$Q" ]; then P="$Q"; fi`,
    `elif [ -f "$A" ]; then P="$A"`,
    `elif [ -f "$Q" ]; then P="$Q"`,
    `else P="$A"`,
    `fi`,
    `echo __PIPI_WS__"$P"`,
    `{ [ -f "$P" ] && base64 < "$P"; } || true`,
  ].join("\n");
}

/** The shell expression that prints the machine's XDG_CONFIG_HOME (empty when
 *  unset), as the INTERACTIVE shell sees it — that is the env the remote pi
 *  inherits. Used by the ssh probe above and by the SFTP/WSL callers, which
 *  need the value before they can pick a path. */
export function xdgResolveCommand(): string {
  return `bash -ic 'printf %s "\${XDG_CONFIG_HOME:-}"' 2>/dev/null | grep '^/' | tail -1`;
}

/** Pure: the probe's stdout → the XDG dir, or undefined when unset. */
export function parseXdg(stdout: string): string | undefined {
  const line = stdout.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/"))[0];
  return line && line !== "/" ? line.replace(/\/+$/, "") : undefined;
}

/** The apply script: write the merged bytes to the resolved path via tmp+mv,
 *  payload base64-EMBEDDED in the script (the script itself rides `sh -s`
 *  stdin — content-sync's buildApplyScript pattern, small payload so argv/
 *  stdin size is a non-issue). `set -e` first: a failed decode must not mv. */
export function buildSshSearchConfigApply(targetFile: string, mergedJson: string): string {
  const b64 = Buffer.from(mergedJson, "utf8").toString("base64");
  const pathB64 = Buffer.from(targetFile, "utf8").toString("base64");
  return [
    "set -e",
    `P="$(printf %s '${pathB64}' | base64 -d 2>/dev/null || printf %s '${pathB64}' | base64 -D 2>/dev/null)"`,
    `echo ${b64} | base64 -d > "$P${TMP_SUFFIX}"`,
    `mv -f "$P${TMP_SUFFIX}" "$P"`,
  ].join("\n");
}

/** Decode the probe's base64 body into a config object ({} when absent). */
function decodeProbeConfig(text: string): Record<string, unknown> {
  const trimmed = text.replace(/\s+/g, "");
  if (!trimmed) return {};
  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    const parsed: unknown = JSON.parse(decoded);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* fall through: a remote file we cannot parse is preserved, not carried */
  }
  throw new Error("远程 web-search.json 无法解析，保留原文件未改动");
}

/** ssh (key-auth) transport: probe → merge → apply. Never throws. The key-auth
 *  flow stands down for agentDir-override remotes (same as the extension sync),
 *  so `$HOME` is always the remote's real home here — no override to resolve.
 *  The probe carries the XDG resolution itself, so this transport costs no
 *  extra round trip for it. */
export async function syncSearchConfigViaSsh(
  run: CommandRunner,
  localBytes: string | null,
  timeoutMs = 20000,
): Promise<SearchConfigSyncResult> {
  if (localBytes === null) return { ok: true, changed: false };
  try {
    const probe = await run({ command: "sh -s", stdin: buildSshSearchConfigProbe(), timeoutMs });
    if (!probe.ok) return { ok: false, error: probe.error ?? `probe failed${probe.stderr.trim() ? `: ${probe.stderr.trim()}` : ""}` };
    const { file, text } = parseSshProbe(probe.stdout);
    if (!file) return { ok: false, error: "probe returned no target path — refusing to guess" };
    const localConfig = JSON.parse(localBytes) as Record<string, unknown>;
    const { merged, changed } = mergeWebSearchConfig(localConfig, decodeProbeConfig(text));
    if (!changed) return { ok: true, file, changed: false };
    const apply = await run({
      command: "sh -s",
      stdin: buildSshSearchConfigApply(file, `${JSON.stringify(merged, null, 2)}\n`),
      timeoutMs,
    });
    if (!apply.ok) return { ok: false, error: apply.error ?? `apply failed${apply.stderr.trim() ? `: ${apply.stderr.trim()}` : ""}`, file };
    return { ok: true, file, changed: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** SFTP (password remote) transport over the existing lease. Never throws. */
export async function syncSearchConfigViaSftp(
  client: SftpClient,
  homeDir: string,
  agentDirOverride: string | undefined,
  localBytes: string | null,
  xdg?: string,
): Promise<SearchConfigSyncResult> {
  if (localBytes === null) return { ok: true, changed: false };
  const target = remoteWebSearchTarget(homeDir, agentDirOverride, xdg);
  try {
    const existsRemote = async (path: string): Promise<boolean> => {
      try {
        return Boolean(await client.exists(path));
      } catch {
        return false;
      }
    };
    // One candidate rule for every transport (search-config.ts): with XDG set
    // the extension reads the XDG dir, NOT the agent-dir copy.
    let file = target.file;
    let text = "";
    if (xdg && target.xdgFile) {
      file = (await existsRemote(target.xdgFile))
        ? target.xdgFile
        : (await existsRemote(target.legacyFile))
          ? target.legacyFile
          : target.xdgFile;
    } else if (await existsRemote(target.agentFile)) {
      file = target.agentFile;
    } else if (await existsRemote(target.legacyFile)) {
      file = target.legacyFile;
    }
    if (await existsRemote(file)) {
      const data = (await client.get(file)) as string | Buffer | undefined;
      text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data ?? "");
    }
    let remoteConfig: Record<string, unknown> = {};
    if (text.trim().length > 0) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) remoteConfig = parsed as Record<string, unknown>;
        else throw new Error("not an object");
      } catch {
        return { ok: false, error: "远程 web-search.json 无法解析，保留原文件未改动", file };
      }
    }
    const localConfig = JSON.parse(localBytes) as Record<string, unknown>;
    const { merged, changed } = mergeWebSearchConfig(localConfig, remoteConfig);
    if (!changed) return { ok: true, file, changed: false };
    // put() treats a string as a LOCAL path → always hand it a Buffer. The
    // tmp+rename keeps a torn write from replacing a config pi can parse.
    const tmp = `${file}${TMP_SUFFIX}`;
    await client.put(Buffer.from(`${JSON.stringify(merged, null, 2)}\n`, "utf8"), tmp);
    await replaceViaRename(client, tmp, file);
    return { ok: true, file, changed: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** WSL transport: the \\wsl$ UNC filesystem is a filesystem — same chain with
 *  node's fs. `winHome` is the distro home as a Windows path (wslToWinPath). */
export function syncSearchConfigWsl(winHome: string, localBytes: string | null, xdg?: string): SearchConfigSyncResult {
  if (localBytes === null) return { ok: true, changed: false };
  const agentDir = join(winHome, ".pi", "agent");
  const legacyDir = join(winHome, ".pi");
  try {
    const agentFile = join(agentDir, "web-search.json");
    const legacyFile = join(legacyDir, "web-search.json");
    let file = agentFile;
    // Same one rule as the SFTP/ssh transports (ADR 0018 补记二).
    let text: string | null = null;
    if (xdg) {
      const xdgFile = `${xdg}/pi/web-search.json`;
      file = existsSync(xdgFile) ? xdgFile : existsSync(legacyFile) ? legacyFile : xdgFile;
    } else if (existsSync(agentFile)) {
      file = agentFile;
    } else if (existsSync(legacyFile)) {
      file = legacyFile;
    }
    if (existsSync(file)) text = readFileSync(file, "utf8");
    let remoteConfig: Record<string, unknown> = {};
    if (text !== null && text.trim().length > 0) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) remoteConfig = parsed as Record<string, unknown>;
        else throw new Error("not an object");
      } catch {
        return { ok: false, error: "WSL web-search.json 无法解析，保留原文件未改动", file };
      }
    }
    const localConfig = JSON.parse(localBytes) as Record<string, unknown>;
    const { merged, changed } = mergeWebSearchConfig(localConfig, remoteConfig);
    if (!changed) return { ok: true, file, changed: false };
    const tmp = `${file}${TMP_SUFFIX}`;
    // A fresh distro has no ~/.pi/agent yet — create it, exactly as the sftp and
    // ssh transports do (their put/mkdir do it implicitly).
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
    renameSync(tmp, file);
    return { ok: true, file, changed: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
