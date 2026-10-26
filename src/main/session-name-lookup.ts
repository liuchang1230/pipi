/**
 * session-name-lookup.ts — where a session's CURRENT name lives when a bounded
 * read of the file cannot see it.
 *
 * A rename is an APPENDED `session_info` entry (see `session-rename.ts`), and
 * pi keeps appending messages after it. So "the name" is the LAST
 * `session_info` line of the file, which can be megabytes away from both ends:
 * the measured case was a 25.2 MB session whose rename entry ended at byte
 * 21.5 M — 3.7 MB before EOF. Every bounded reader (remote sidebar hydration:
 * head 128 KiB + tail 64 KiB; local tab title in `pty.ts`: head + tail 64 KiB)
 * therefore reported "no name" for it, and the row/title fell back to the first
 * user message. In-session that was hidden by caches (`patchRemoteSessionName`,
 * `mergeRemoteSessionEntries` carry the name forward); after a restart the name
 * was gone, and opening the session showed pi's own `get_state` name for ~3 s
 * before the metadata list overwrote it (evidence: `docs/diagnosis/2026-10-20.md`).
 *
 * The fix is NOT a bigger window (the gap is unbounded) and NOT a full-file
 * download (the whole point of the windows is to keep multi-MB session files
 * off the wire — measured ~1.1 MB/s on the reference link). It is to ask the
 * machine that holds the file: one `exec` channel on the SFTP connection we
 * already have, one command for a whole batch of files. The server's own grep
 * reads its local disk (whole directory of 45 sessions / 357 MB ≈ 0.8 s warm)
 * and only a few hundred bytes travel back — the name is then authoritative,
 * wherever in the file it sits, and renames made by pi itself (TUI `/name`,
 * another machine) become visible too.
 *
 * Everything here is transport-agnostic and pure except `execOnConnection`, so
 * the command shape and the parsing are pinned by tests without a server.
 *
 * Fallback contract: `connectionOf`/`execOnConnection` FAIL rather than throw
 * (an sshd that allows sftp but refuses exec is a real configuration, and it
 * must not take the session list down). A failed lookup means "unknown" — the
 * caller keeps its bounded-window behaviour, never "no name".
 */

/** Only the shape we use, so tests can hand in a fake connection. */
export interface ExecChannel {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
  stderr?: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  destroy?(): void;
}

export interface ExecCapableConnection {
  exec(command: string, callback: (error: Error | null, stream: ExecChannel) => void): void;
}

export interface ExecOutcome {
  ok: boolean;
  stdout: string;
  /** Present only when `ok === false`. */
  error?: string;
}

/** Background work with a wide budget: the command greps every listed file on
 *  the server's disk. Cold page cache on the reference server (45 sessions /
 *  357 MB) measured 1.7 s; 20 s only exists so a wedged channel cannot hang
 *  hydration forever. */
export const DEFAULT_EXEC_TIMEOUT_MS = 20_000;

/** Nothing legitimate here is large (one JSON line per renamed session), so a
 *  runaway command is a bug/failure, not data. */
export const MAX_EXEC_OUTPUT_BYTES = 4 * 1024 * 1024;

/** One file's answer.
 *  - `{ name }`: the file HAS a `session_info`; `name: null` = pi's explicit
 *    "clear the title" (`entry.name?.trim() || undefined` in
 *    `SessionManager.getSessionName`).
 *  - `{ unreadable: true }`: the file exists but the server could not read it.
 *    It must NOT be confused with "no session_info" — the big rule in
 *    `docs/invariants.md`: 读不到 ≠ 不存在. The caller then falls back to its own
 *    window instead of claiming the session has no name. */
export type SessionNameInfo = { name: string | null } | { unreadable: true };

/** Payload the command prints for a file it could not read. */
export const UNREADABLE_SENTINEL = "#unreadable";

/** POSIX single-quote a value for `sh`: the only character that matters is `'`. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command that prints `<file>\t<last session_info line>` for every listed
 * file that has one, nothing for the files without a rename, and
 * `<file>\t#unreadable` when grep itself could not read the file.
 *
 * - `grep -a 'type":"session_info"' | tail -n 1` — the last entry is the
 *   current name, and the compact key match (`"type":"session_info"`, no space)
 *   is what pi writes. `-a` keeps a group-separator byte from making grep call
 *   the file binary and skip it.
 * - The JSON line travels back whole and is parsed by `JSON.parse` here: names
 *   carry quotes/newlines/unicode, and shell-side unescaping would be a second,
 *   weaker parser.
 * - grep's exit status is checked (`out=$(…); st=$?`): 1 = no match (a real
 *   "no session_info"), >1 = read error. Reporting the two as one answer would
 *   turn an unreadable file into "this session has no name" — the exact
 *   "读不到 ≠ 不存在" mistake `docs/invariants.md` forbids.
 * - `cd -- … || exit 3` makes an unreadable directory a HARD failure (the
 *   caller then keeps its bounded-window behaviour) instead of an empty answer
 *   that would read as "no session has a name".
 * - `exit 0` is explicit: the loop's last test is false for a file with no
 *   rename, and the command's own success must not depend on it.
 */
export function sessionNameLookupCommand(dir: string, fileNames: readonly string[]): string {
  if (fileNames.length === 0) return "exit 0";
  const files = fileNames.map(shellQuote).join(" ");
  return [
    `cd -- ${shellQuote(dir)} || exit 3`,
    `for f in ${files}; do`,
    `  out=$(grep -a '"type":"session_info"' -- "$f" 2>/dev/null); st=$?`,
    `  if [ "$st" -eq 0 ]; then`,
    `    l=$(printf '%s\\n' "$out" | tail -n 1)`,
    `    printf '%s\\t%s\\n' "$f" "$l"`,
    `  elif [ "$st" -gt 1 ]; then`,
    `    printf '%s\\t%s\\n' "$f" '${UNREADABLE_SENTINEL}'`,
    `  fi`,
    `done`,
    `exit 0`,
  ].join("\n");
}

/**
 * Parse the command's stdout into `basename → {name}`.
 *
 * An unparseable line is skipped (that file reads as "no answer", which the
 * caller treats as "no session_info" only when the lookup itself succeeded —
 * a torn line cannot invent a name). Later lines win, so a command that
 * accidentally prints several entries still ends on the latest one.
 */
export function parseSessionNameLookup(stdout: string): Map<string, SessionNameInfo> {
  const names = new Map<string, SessionNameInfo>();
  for (const raw of stdout.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const file = line.slice(0, tab);
    const payload = line.slice(tab + 1);
    if (payload === UNREADABLE_SENTINEL) {
      names.set(file, { unreadable: true });
      continue;
    }
    let entry: unknown;
    try {
      entry = JSON.parse(payload);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const typed = entry as { type?: unknown; name?: unknown };
    if (typed.type !== "session_info") continue;
    const rawName = typeof typed.name === "string" ? typed.name.replace(/[\r\n]+/g, " ").trim() : "";
    names.set(file, { name: rawName || null });
  }
  return names;
}

/**
 * The underlying ssh2 connection of an `ssh2-sftp-client` instance.
 *
 * `exec` is not part of the SFTP client's API, but the transport under it IS an
 * ssh2 `Client`, and an exec channel on that already-authenticated connection
 * costs one round trip instead of a fresh TCP + auth + `bash -ic` (which is what
 * `runSsh2Command` pays, and it cannot use a key-only server's SFTP session).
 */
export function connectionOf(sftpClient: unknown): ExecCapableConnection | null {
  const conn = (sftpClient as { client?: Partial<ExecCapableConnection> } | null)?.client;
  return conn && typeof conn.exec === "function" ? (conn as ExecCapableConnection) : null;
}

/**
 * Run one command on an existing connection. Never rejects: every failure mode
 * (channel refused, non-zero exit, timeout, output flood) comes back as
 * `ok: false` with a reason, because the only caller is a background hydration
 * step that must degrade to its bounded-window read, not fail the listing.
 */
export function execOnConnection(
  connection: ExecCapableConnection,
  command: string,
  timeoutMs: number = DEFAULT_EXEC_TIMEOUT_MS,
): Promise<ExecOutcome> {
  return new Promise<ExecOutcome>((resolve) => {
    let settled = false;
    let stream: ExecChannel | null = null;
    let timer: NodeJS.Timeout | null = null;
    let stdout = "";
    let stderr = "";
    const finish = (outcome: ExecOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(outcome);
    };
    timer = setTimeout(() => {
      try {
        stream?.destroy?.();
      } catch {
        /* the channel is being abandoned either way */
      }
      finish({ ok: false, stdout, error: `命令超时（${timeoutMs}ms）` });
    }, timeoutMs);
    try {
      connection.exec(command, (error, channel) => {
        if (error || !channel) {
          finish({ ok: false, stdout: "", error: error?.message ?? "exec 通道未建立" });
          return;
        }
        stream = channel;
        channel.on("data", (chunk) => {
          stdout += chunk.toString();
          if (stdout.length > MAX_EXEC_OUTPUT_BYTES) {
            try {
              channel.destroy?.();
            } catch {
              /* ignore */
            }
            finish({ ok: false, stdout: "", error: "输出超过上限" });
          }
        });
        channel.stderr?.on("data", (chunk) => {
          stderr += chunk.toString();
        });
        channel.on("close", (code) => {
          if (code === 0) {
            finish({ ok: true, stdout });
            return;
          }
          const detail = stderr.trim().slice(0, 200);
          finish({ ok: false, stdout, error: `退出码 ${code}${detail ? `：${detail}` : ""}` });
        });
      });
    } catch (err) {
      // A synchronous throw here means the transport is already gone.
      finish({ ok: false, stdout: "", error: err instanceof Error ? err.message : String(err) });
    }
  });
}
