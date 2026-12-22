/**
 * remote-session-store.ts — SSH 远程会话列表的缓存、水合与调度，一处 owner。
 *
 * 第一性原理（2026-12-05 架构评审候选 1）：侧栏要的远程会话列表是一条
 * 「metadata 一次 exec / 一条 SFTP list + 标签逐步水合」的管线，它此前
 * 散在 index.ts 里约 500 行 —— 常量、缓存五函数、水合管线、调度器、
 * 传输 helper、盘上标签壳彼此靠同一个巨型闭包互相引用，调用方纪律
 * （「previous 必须在 getCached 之前读」「改名后 patch 不重列」「删除
 * 只剔一行」）全靠注释维持。这里把**机制**收成一个类：缓存条目的过期
 * 与快照捕获、失败行集合、调度并发闸、按 path 合并全部内化成不变量，
 * index.ts 只留**接线**（handler 解析 target、tab 判定、lease 纪律）。
 *
 * 依赖边界（与 target-fs 的 deps 注入同一条纪律，见 index.ts:4388 注释）：
 *  - withSftp：共享 SFTP 租约由 index.ts 提供（连接池/熔断/失败清理是
 *    连接世界的职责）；本模块不知道 lease 怎么实现。
 *  - emit / syncTitles：推送与 tab 标题是 tab 世界；本模块只喊一嗓子。
 *  - resolveRemote：调度器按 remoteKey 找连接画像（virtual target 没有
 *    tab，画像来自 index.ts 的 remoteProfiles 记忆）。
 *
 * 顺序陷阱（原 index.ts 两处 IMPORTANT 注释）在这里变成机械保证：
 * `snapshotForList` / `refreshTitlesFor` 内部先捕快照再判新鲜，过期条目
 * 的已水合字段（名字/进度）必然被携带过桥 —— 调用方想犯这个错都犯不了。
 */
import { basename as posixBasename, join as posixJoin } from "node:path/posix";
import { createHash } from "node:crypto";
import type SftpClient from "ssh2-sftp-client";
import type { RemoteOpts } from "../shared/tab-spawn";
import { buildRemoteKey } from "../shared/remote-key";
import { sameSessionPaths } from "../shared/session-paths";
import { hydratedCountOf, nextHydrationBatch } from "../shared/session-hydration";
import { parseSessionTextAsync, type SessionEntry } from "./session-list";
import { entryFromScan, parseSessionScan, sessionScanCommand, type ScanRecord } from "./remote-session-scan";
import {
  applyCachedLabels,
  loadHydrationCache,
  pruneLabels,
  rememberLabels,
  saveHydrationCache,
  touchDir,
  type HydrationCacheFile,
} from "./remote-hydration-cache";
import { connectionOf, execOnConnection, parseSessionNameLookup, sessionNameLookupCommand } from "./session-name-lookup";
import { isSftpMissingPathError } from "./sftp-errors";
import { remoteSessionDir, resolveRemotePath } from "./pi-dirs";
import { debugLog } from "./debug-log";

const REMOTE_SESSION_CACHE_TTL_MS = 12_000;
const REMOTE_SESSION_EAGER_PARSE_LIMIT = 0;
const REMOTE_SESSION_HEAD_HYDRATE_LIMIT = 5;
// Batch of 8 (up from 4): OpenSSH sftp-server serializes requests on one
// connection, so a batch of N files ≈ N×(head+tail) RTTs either way — bigger
// batches only cut the per-batch bookkeeping (lease round-trip, IPC emit,
// renderer map churn), not the wire time. 50 sessions ≈ 6 passes instead of
// 12. The 2-global-concurrent cap still bounds total in-flight reads.
/** 一次 exec 扫描整批带走（成本与批大小无关）：真正的上限只剩 4 MB 的输出截断。 */
const REMOTE_SESSION_HYDRATE_BATCH_SIZE = 400;
const REMOTE_SESSION_MAX_CONCURRENT_HYDRATIONS = 2;
const REMOTE_SESSION_READ_BYTE_LIMIT = 128 * 1024;
/** Tail window for oversize session files: pi appends session_info (rename)
 *  entries to the END of the JSONL — mirror pty.ts's local head+tail read.
 *  FALLBACK ONLY (2026-10-20): a rename entry can be megabytes away from EOF
 *  once the conversation continues (measured: 3.7 MB past the last entry in a
 *  25 MB session), so the name is read on the server instead — see
 *  `session-name-lookup.ts`. This window only runs when that exec is refused. */
const REMOTE_SESSION_TAIL_READ_BYTES = 64 * 1024;
/** Per-server retry backoff for the title poll: an unreachable host / not-yet-
 *  created session dir must not turn the 4s poll into a connect-per-tick loop. */
const REMOTE_REFRESH_FAILURE_BACKOFF_MS = 20_000;

export type RemoteSessionCacheEntry = {
  expiresAt: number;
  sessions: SessionEntry[];
  hydrating: boolean;
  /** 派生的「已水合行数」——只给日志/进度用，**不是**调度判据（2026-11-05）。
   *  调度判据是 `needsHydration`：集合怎么增删都不会冲掉别人的进度。 */
  hydratedCount: number;
  hydrationPaused: boolean;
  priority: number;
  lastRequestedAt: number;
  /** 本次缓存生命周期里水合失败过的路径：失败行三样都空着，不排除就会变成热循环。
   *  随条目过期一起消失（瞬断自愈、坏行不烧链路）。 */
  attempted: Set<string>;
};

export type RemoteSessionListResult =
  | { ok: true; sessions: SessionEntry[]; diagnostics: { resolvedCwd: string; sessionDir: string; fileCount: number } }
  | { ok: false; error: string };

/**
 * 远程身份的**内部**哈希键（sha1，含 path）：缓存/租约的内部键。可读键
 * （shared/remote-key.ts 的 buildRemoteKey）是渲染层与推送用的另一形态，
 * 两者分工见那份文件的头注释。index.ts 的租约键与 remoteProfiles 记忆
 * 也用这一个实现 —— 唯一 owner 在这里，谁都不许手抄模板串。
 */
export function stableRemoteKey(remote: RemoteOpts): string {
  return createHash("sha1")
    .update(JSON.stringify({
      host: remote.host,
      user: remote.user,
      port: remote.port ?? 22,
      path: remote.path ?? "~",
      // Different agentDir = different data space (shared-account isolation):
      // caches, leases and title links must not cross-contaminate.
      agentDir: remote.agentDir ?? "",
    }))
    .digest("hex");
}

function remoteSessionCacheKey(remote: RemoteOpts, remoteCwd: string): string {
  return `${stableRemoteKey(remote)}::sessions::${remoteCwd}`;
}

/** Carry hydrated fields (name, firstMessage, messageCount, size) from a
 *  previous cache entry onto a fresh metadata-only listing. Without this, an
 *  expired cache re-list resets every remote session to "0 条" until
 *  re-hydration completes (a multi-second flicker on every 12s TTL expiry). */
function mergeRemoteSessionEntries(fresh: SessionEntry[], previous?: RemoteSessionCacheEntry): SessionEntry[] {
  if (!previous) return fresh;
  const oldByPath = new Map(previous.sessions.map((s) => [s.path, s]));
  return fresh.map((s) => {
    const old = oldByPath.get(s.path);
    if (!old) return s;
    return {
      ...s,
      name: s.name ?? old.name,
      firstMessage: s.firstMessage || old.firstMessage,
      messageCount: s.messageCount || old.messageCount,
      size: s.size || old.size,
      mtime: s.mtime || old.mtime,
      ...(s.parentSession || old.parentSession ? { parentSession: s.parentSession ?? old.parentSession } : {}),
    };
  });
}

function fallbackRemoteSessionEntry(
  fullPath: string,
  item: { name: string; modifyTime?: number; size?: number },
): SessionEntry {
  const base = item.name.replace(/\.jsonl$/i, "");
  const sessionId = base.match(/_([0-9a-f-]+)$/i)?.[1] ?? base;
  return {
    path: fullPath,
    sessionId,
    mtime: item.modifyTime ?? 0,
    size: item.size ?? 0,
    messageCount: 0,
    firstMessage: "",
    name: null,
  };
}

/** 注入的世界边界（见文件头「依赖边界」）。测试给 fake 传输 + spy。 */
export interface RemoteSessionStoreDeps {
  /** Shared SFTP lease discipline lives in index.ts; the store only calls it. */
  withSftp<T>(remote: RemoteOpts, fn: (client: SftpClient, homeDir: string) => Promise<T>): Promise<T>;
  /** Push a session-list update to the renderer (and sync tab titles when
   *  tab-bound — index.ts's emitRemoteSessionsUpdated). */
  emit(payload: {
    tabId?: string;
    remoteKey?: string;
    remoteCwd: string;
    sessions: SessionEntry[];
    hydratedCount?: number;
    totalCount?: number;
  }): void;
  /** Scheduler's profile lookup: "virtual target" servers have no tab. */
  resolveRemote(remoteKey: string): RemoteOpts | undefined;
  /** Title-only sync for an open tab (fresh-cache short circuit + mtime drift). */
  syncTitles(tabId: string, remoteCwd: string, sessions: SessionEntry[]): void;
  /** Where the on-disk label cache lives (userData/remote-hydration-cache.json). */
  labelCachePath: string;
}

/**
 * The one owner of the remote session cache + hydration pipeline. See the
 * module header for the invariants this class internalizes; handlers in
 * index.ts are wiring only.
 */
export class RemoteSessionStore {
  private readonly deps: RemoteSessionStoreDeps;
  private readonly cache = new Map<string, RemoteSessionCacheEntry>();
  private activeHydrations = 0;
  private readonly refreshFailures = new Map<string, number>(); // stableRemoteKey -> last failure time
  // --- On-disk label cache shell (remote-hydration-cache.ts consumer) ---
  private labelCache: HydrationCacheFile | null = null;
  private labelSaveTimer: NodeJS.Timeout | null = null;

  constructor(deps: RemoteSessionStoreDeps) {
    this.deps = deps;
  }

  // --- Cache primitives (private by design: cacheKey never leaves) ---------

  private freshEntry(key: string): RemoteSessionCacheEntry | null {
    const hit = this.cache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) {
      this.cache.delete(key);
      return null;
    }
    return hit;
  }

  private setEntry(
    key: string,
    sessions: SessionEntry[],
    opts: {
      hydrating?: boolean;
      hydrationPaused?: boolean;
      priority?: number;
      lastRequestedAt?: number;
      /** 失败行集合：写回水合结果时必须带上，否则失败行会被反复重试。 */
      attempted?: Set<string>;
    } = {},
  ): SessionEntry[] {
    this.cache.set(key, {
      expiresAt: Date.now() + REMOTE_SESSION_CACHE_TTL_MS,
      sessions,
      hydrating: opts.hydrating ?? false,
      // 派生值：不为「水合到第几行」单独记状态（那正是集合一变就归零的水位线）。
      hydratedCount: hydratedCountOf(sessions),
      hydrationPaused: opts.hydrationPaused ?? false,
      priority: opts.priority ?? 0,
      lastRequestedAt: opts.lastRequestedAt ?? Date.now(),
      attempted: opts.attempted ?? new Set<string>(),
    });
    return sessions;
  }

  /** Capture-then-check: the ONE place where the expiry-deletes ordering
   *  trap is handled. Callers get the possibly-expired previous entry (for
   *  hydrated-field carry-over) together with the fresh one. */
  private snapshot(key: string): { previous: RemoteSessionCacheEntry | null; cached: RemoteSessionCacheEntry | null } {
    const previous = this.cache.get(key) ?? null;
    return { previous, cached: this.freshEntry(key) };
  }

  // --- On-disk label cache -------------------------------------------------

  private labelsFor(dirKey: string): HydrationCacheFile["dirs"][string] | undefined {
    this.labelCache ??= loadHydrationCache(this.deps.labelCachePath);
    return this.labelCache.dirs[dirKey];
  }

  /** 记住一批刚水合的行，并（节流）落盘：一次冷启 9 批只写一两次。 */
  private rememberHydrationLabels(dirKey: string, rows: SessionEntry[]): void {
    this.labelCache ??= loadHydrationCache(this.deps.labelCachePath);
    this.labelCache = touchDir(this.labelCache, dirKey);
    this.labelCache.dirs[dirKey] = rememberLabels(this.labelCache.dirs[dirKey], rows);
    this.scheduleLabelCacheSave();
  }

  /** 节流落盘：一次冷启 9 批只写一两次（写不进去只是下次多读一遍，不影响正确性）。 */
  private scheduleLabelCacheSave(): void {
    if (this.labelSaveTimer) clearTimeout(this.labelSaveTimer);
    this.labelSaveTimer = setTimeout(() => {
      this.labelSaveTimer = null;
      if (!this.labelCache) return;
      try {
        saveHydrationCache(this.deps.labelCachePath, this.labelCache);
      } catch {
        /* see above */
      }
    }, 300);
    this.labelSaveTimer.unref?.();
  }

  /** 退出前把还没写的标签刷一次（节流窗口内关窗不该丢掉这次冷启的成果）。 */
  flushLabelCache(): void {
    if (!this.labelCache) return;
    if (this.labelSaveTimer) {
      clearTimeout(this.labelSaveTimer);
      this.labelSaveTimer = null;
    }
    try {
      saveHydrationCache(this.deps.labelCachePath, this.labelCache);
    } catch {
      /* ignore */
    }
  }

  // --- Mutation API (handlers in index.ts) ---------------------------------

  /** Remove ONE deleted session from the remote caches, keeping every other row's
   *  hydration.
   *
   *  水合进度是**按行**的（`needsHydration` 只看行自己的数据），所以这里删一行就完事：
   *  既不需要搬水位，也不需要动 `attempted`。 */
  dropSession(remote: RemoteOpts, path: string): void {
    for (const [, entry] of this.cache.entries()) {
      if (!entry.sessions.some((s) => s.path === path)) continue;
      entry.sessions = entry.sessions.filter((s) => s.path !== path);
      entry.hydratedCount = hydratedCountOf(entry.sessions);
      entry.attempted.delete(path);
    }
  }

  /** Rewrite one session's hydrated name in the remote caches after a rename.
   *
   * A re-list is metadata-only (name/firstMessage come from a later hydration),
   * and `mergeRemoteSessionEntries` carries a previous name forward — so without
   * this the sidebar would snap back to the OLD name until the file was
   * re-hydrated (or, on a big session, until the tail window happened to cover
   * the appended entry again). No connection work: this is the cache we own. */
  patchName(remote: RemoteOpts, path: string, name: string): void {
    for (const [, entry] of this.cache.entries()) {
      if (!entry.sessions.some((s) => s.path === path && s.name !== name)) continue;
      entry.sessions = entry.sessions.map((s) => (s.path === path ? { ...s, name } : s));
    }
  }

  setHydrationPaused(remote: RemoteOpts, remoteCwd: string, paused: boolean): void {
    const hit = this.cache.get(remoteSessionCacheKey(remote, remoteCwd));
    if (!hit) return;
    hit.hydrationPaused = paused;
  }

  /** Only the project the user is actually looking at should hydrate.
   *
   * Background hydration of OTHER projects starves the focused one: the scheduler
   * runs only 2 hydrations at a time and sorts entries that still need their
   * "head" pass first, so a project the user merely expanded earlier keeps taking
   * the slots — on a slow link that is most of the perceived "打开远程项目很慢".
   * Focusing pauses every other entry; focusing AGAIN self-heals, because
   * the matching key clears the pause. */
  prioritize(remote: RemoteOpts, remoteCwd: string, priority: number): void {
    const key = remoteSessionCacheKey(remote, remoteCwd);
    // Focusing is exclusive: pause every other entry first.
    for (const [cacheKey, entry] of this.cache.entries()) {
      if (cacheKey !== key) entry.hydrationPaused = true;
    }
    const now = Date.now();
    for (const [cacheKey, entry] of this.cache.entries()) {
      if (cacheKey === key) {
        entry.priority = priority;
        entry.lastRequestedAt = now;
        entry.hydrationPaused = false;
      } else if (entry.priority > priority) {
        entry.priority = priority;
      }
    }
    debugLog("remote", `hydrate focus ${remoteCwd} (${this.cache.size} cache entr${this.cache.size === 1 ? "y" : "ies"}, others paused)`);
    void this.scheduleHydrationWork();
  }

  // --- Transport helpers (migrated from index.ts verbatim) ------------------

  /** List + parse one remote session dir (metadata-only; eager limit 0). */
  private async listRemoteSessionDir(client: SftpClient, homeDir: string, remoteCwd: string, agentDirOverride?: string): Promise<{ sessions: SessionEntry[]; diagnostics: { resolvedCwd: string; sessionDir: string; fileCount: number } }> {
    const resolvedCwd = resolveRemotePath(remoteCwd, homeDir);
    const sessionDir = remoteSessionDir(agentDirOverride, homeDir, resolvedCwd);
    // A missing session dir is ROUTINE (pi creates it lazily on the first
    // session), so it must read as "no sessions yet" — the same semantics the
    // local SessionIndex gives (`if (!existsSync(dir)) return []`). Without
    // this the sidebar showed "远程会话加载失败：list: No such file" for a
    // project that simply has no sessions. Other SFTP failures (auth,
    // permission, dead channel) still throw and are reported honestly.
    let items: Awaited<ReturnType<typeof client.list>>;
    try {
      items = await client.list(sessionDir);
    } catch (error) {
      if (!isSftpMissingPathError(error)) throw error;
      debugLog("sessions", `remote session dir missing (treated as empty): ${sessionDir}`);
      return { sessions: [], diagnostics: { resolvedCwd, sessionDir, fileCount: 0 } };
    }
    const files = items
      .filter((item: { name: string; type: string }) => item.type !== "d" && item.name.endsWith(".jsonl"))
      .sort((a: { modifyTime?: number }, b: { modifyTime?: number }) => (b.modifyTime ?? 0) - (a.modifyTime ?? 0));

    const eager = files.slice(0, REMOTE_SESSION_EAGER_PARSE_LIMIT);
    const deferred = files.slice(REMOTE_SESSION_EAGER_PARSE_LIMIT);

    const eagerParsed = await Promise.all(eager.map(async (item: { name: string; modifyTime?: number; size?: number }) => {
      const full = posixJoin(sessionDir, item.name);
      try {
        // Eager limit is 0 today, so this branch is dormant; if re-enabled,
        // parse cooperatively (never block the event loop on the click path).
        const raw = await client.get(full);
        const text = (Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))).subarray(0, REMOTE_SESSION_READ_BYTE_LIMIT).toString("utf8");
        const parsed = await parseSessionTextAsync(text, full, {
          mtime: item.modifyTime ?? 0,
          size: item.size ?? Buffer.byteLength(text, "utf8"),
        });
        return parsed ?? fallbackRemoteSessionEntry(full, item);
      } catch {
        return fallbackRemoteSessionEntry(full, item);
      }
    }));

    const deferredParsed = deferred.map((item: { name: string; modifyTime?: number; size?: number }) => {
      const full = posixJoin(sessionDir, item.name);
      return fallbackRemoteSessionEntry(full, item);
    });

    return {
      sessions: [...eagerParsed, ...deferredParsed].sort((a, b) => b.mtime - a.mtime),
      diagnostics: {
        resolvedCwd,
        sessionDir,
        fileCount: files.length,
      },
    };
  }

  /**
   * Non-destructive variant for the background title poll: errors (e.g. a
   * missing session dir, which is routine) are caught INSIDE the callback so
   * withSftp never tears down the shared lease — teardown would kill any
   * in-flight file-tree/read operation on the same connection.
   */
  async listRemoteSoft(remote: RemoteOpts, remoteCwd: string): Promise<RemoteSessionListResult> {
    try {
      return await this.deps.withSftp(remote, async (client, homeDir) => {
        try {
          const result = await this.listRemoteSessionDir(client, homeDir, remoteCwd, remote.agentDir);
          return { ok: true as const, sessions: result.sessions, diagnostics: result.diagnostics };
        } catch (error) {
          return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
        }
      });
    } catch (error) {
      // Connection-level failure — withSftp already cleaned up the lease.
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async diagnosticsSoft(remote: RemoteOpts, remoteCwd: string): Promise<{ resolvedCwd: string; sessionDir: string; fileCount: number } | undefined> {
    try {
      return await this.deps.withSftp(remote, async (client, homeDir) => {
        try {
          const resolvedCwd = resolveRemotePath(remoteCwd, homeDir);
          const sessionDir = remoteSessionDir(remote.agentDir, homeDir, resolvedCwd);
          const items = await client.list(sessionDir);
          const fileCount = items.filter((item: { name: string; type: string }) => item.type !== "d" && item.name.endsWith(".jsonl")).length;
          return { resolvedCwd, sessionDir, fileCount };
        } catch {
          return undefined;
        }
      });
    } catch {
      return undefined;
    }
  }

  /**
   * The CURRENT name of every listed session, read ON THE SERVER over the SFTP
   * connection we already hold (one exec channel, one command per batch).
   *
   * Why not the file window: a rename is an appended `session_info`, and pi
   * keeps appending messages after it — in the reported case the entry sat
   * 3.7 MB before EOF, so no bounded window of the file can see it. Reading
   * backwards that far over SFTP costs megabytes per file (~1.1 MB/s on the
   * reference link), while the server's own grep reads local disk
   * (45 sessions / 357 MB ≈ 0.8 s warm) and sends back a few hundred bytes.
   *
   * `null` means the server refused exec (an sftp-only sshd is a real setup):
   * the caller then keeps its previous head+tail window. It must NEVER be read
   * as "no session has a name" — see `session-name-lookup.ts`.
   */
  private async lookupSessionNamesOnServer(
    client: SftpClient,
    sessionDir: string,
    entries: SessionEntry[],
  ): Promise<Map<string, import("./session-name-lookup").SessionNameInfo> | null> {
    const connection = connectionOf(client);
    if (!connection) return null;
    const fileNames = [...new Set(entries.map((entry) => posixBasename(entry.path)).filter(Boolean))] as string[];
    if (fileNames.length === 0) return new Map();
    const result = await execOnConnection(connection, sessionNameLookupCommand(sessionDir, fileNames));
    if (!result.ok) {
      debugLog("sessions", `remote name lookup unavailable (${sessionDir}): ${result.error}`);
      return null;
    }
    return parseSessionNameLookup(result.stdout);
  }

  /** 一次 exec 的单遍扫描；不可用（exec 被拒 / 硬失败）返回 null，调用方逐文件兜底。 */
  private async scanSessionRows(
    client: SftpClient,
    sessionDir: string,
    batch: SessionEntry[],
  ): Promise<Map<string, ScanRecord> | null> {
    const connection = connectionOf(client);
    if (!connection) return null;
    const fileNames = [...new Set(batch.map((entry) => posixBasename(entry.path) || "").filter(Boolean))];
    if (fileNames.length === 0) return new Map();
    const t0 = Date.now();
    const result = await execOnConnection(connection, sessionScanCommand(sessionDir, fileNames));
    if (!result.ok) {
      debugLog("sessions", `remote session scan unavailable (${sessionDir}): ${result.error}`);
      return null;
    }
    const parsed = parseSessionScan(result.stdout);
    debugLog("sessions", `remote session scan ${sessionDir}: files=${parsed.size} bytes=${result.stdout.length} ms=${Date.now() - t0}`);
    return parsed;
  }

  /**
   * 水合**指定的一批行**（调用方给出的是「这一行还没有内容」的那些，集合怎么增删都不影响）。
   * 返回的是这一批水合后的行，调用方按 path 合并回最新列表。
   *
   * 首选路径：**一次 exec，服务器本地单遍扫描**（`remote-session-scan.ts`）—— 侧栏要的
   * ~100 字节由持有文件的机器自己算，整批一个往返、只回 JSON 行原文（实测整个目录 46 KB），
   * 由本机同一台解析状态机（`SessionParse`）解析。改前是每批 8 个文件：1 次 grep 名字 +
   * 8 次 128 KiB 头下载（69 个会话 = 9 批 / 3.0–3.7s）。
   *
   * 兜底路径（逐文件 SFTP 头 128 KiB [+ 尾 64 KiB]）：扫描不可用（sshd 拒绝 exec / 目录
   * 硬失败）、某个文件没出现在扫描输出里（列表与扫描之间被删了）、或它标了 B（首条消息
   * 行超过回传上限）。「读不到 ≠ 不存在」：兜底失败就保留原行，绝不写成空会话。
   */
  private async hydrateRemoteSessionRows(
    remote: RemoteOpts,
    remoteCwd: string,
    batch: SessionEntry[],
  ): Promise<SessionEntry[]> {
    if (batch.length === 0) return batch;
    return this.deps.withSftp(remote, async (client, homeDir) => {
      const sessionDir = remoteSessionDir(remote.agentDir, homeDir, resolveRemotePath(remoteCwd, homeDir));
      const batchByBase = new Map(batch.map((entry) => [posixBasename(entry.path) || "", entry]));
      const scan = await this.scanSessionRows(client, sessionDir, [...batchByBase.values()]);
      const hydratedRange = await Promise.all(
        batch.map(async (entry) => {
          const base = posixBasename(entry.path) || "";
          const rec = scan?.get(base);
          // 扫描命中且能整行给出 → 直接用（name/firstMessage/sessionId 与整份解析同判据）。
          if (rec) {
            const entryOut = entryFromScan(entry.path, rec, { mtime: entry.mtime, size: entry.size || 0 });
            if (entryOut) return entryOut;
          }
          // 兜底：SFTP 头 128 KiB [+ 尾 64 KiB]。名字优先来自服务器（当它回答过）。
          try {
            const path = entry.path || `${sessionDir}/${base}`;
            const headOpts = { readStreamOptions: { start: 0, end: REMOTE_SESSION_READ_BYTE_LIMIT - 1 } } as unknown as Parameters<typeof client.get>[2];
            const headRaw = await client.get(path, undefined, headOpts);
            const head = Buffer.isBuffer(headRaw) ? headRaw : Buffer.from(String(headRaw));
            let text = head.toString("utf8");
            const names = scan ? null : await this.lookupSessionNamesOnServer(client, sessionDir, [entry]);
            const served = names?.get(base);
            const needFallback = names === null || (served !== undefined && "unreadable" in served);
            if (needFallback && (entry.size || 0) > REMOTE_SESSION_READ_BYTE_LIMIT) {
              try {
                const tailOpts = { readStreamOptions: { start: Math.max(0, entry.size - REMOTE_SESSION_TAIL_READ_BYTES), end: entry.size - 1 } } as unknown as Parameters<typeof client.get>[2];
                const tailRaw = await client.get(path, undefined, tailOpts);
                const tail = Buffer.isBuffer(tailRaw) ? tailRaw : Buffer.from(String(tailRaw));
                text = `${text}\n${tail.toString("utf8")}`;
              } catch {
                /* tail read failed — head-only parse still yields the name-less fields */
              }
            }
            const parsed = await parseSessionTextAsync(text, entry.path, {
              mtime: entry.mtime,
              size: entry.size || Buffer.byteLength(text, "utf8"),
            });
            if (!parsed) return entry;
            const named = served && !("unreadable" in served) ? served : null;
            const name = named ? named.name : parsed.name;
            return { ...parsed, name };
          } catch {
            return entry;
          }
        }),
      );
      return hydratedRange;
    });
  }

  // --- Hydration pipeline + scheduler ---------------------------------------

  private async hydrateInBackground(
    remoteKey: string,
    remote: RemoteOpts,
    remoteCwd: string,
    cacheKey: string,
    currentSessions: SessionEntry[],
  ): Promise<void> {
    const cacheEntry = this.cache.get(cacheKey);
    if (!cacheEntry || cacheEntry.hydrating || cacheEntry.hydrationPaused) return;
    // 只挑「这一行还没有内容」的行（`needsHydration`），而不是"从第 N 行往下读"：
    // 集合增删（新建/删除会话）再也不会把其余行的进度冲掉。
    // 每批大小：首选路径是**一次 exec 的单遍扫描**（成本与批大小无关，输出有 4MB 截断），
    // 所以一批把整个目录带走；批与批之间是渲染层的一次列表刷新（~150ms），不是链路等待。
    // SFTP 兜底（扫描不可用 / 个别 B 行）回到小批 —— 那才是一条链路分摊的形状。
    const batch = nextHydrationBatch(currentSessions, {
      headLimit: REMOTE_SESSION_HEAD_HYDRATE_LIMIT,
      batchSize: REMOTE_SESSION_HYDRATE_BATCH_SIZE,
      attempted: cacheEntry.attempted,
    });
    if (batch.length === 0) return;
    cacheEntry.hydrating = true;
    this.activeHydrations += 1;
    // 日志搬到这里（调度器里那行会在空跑时也打）：每一批说清是哪个项目、哪些行。
    debugLog(
      "remote",
      `hydrate batch ${remoteCwd} ${hydratedCountOf(currentSessions) + batch.length}/${currentSessions.length} prio=${cacheEntry.priority}`,
    );
    try {
      const hydrated = await this.hydrateRemoteSessionRows(remote, remoteCwd, batch);
      const latest = this.cache.get(cacheKey);
      if (!latest) return;
      // 按 path 合并回**最新**列表：读完期间可能有一条新列表落地（标题探针、
      // 渲染层 listRemote），改前那种「集合不同就整份放弃」会让刚读到的一批作废。
      const byPath = new Map(hydrated.map((row) => [row.path, row]));
      const merged = latest.sessions.map((row) => byPath.get(row.path) ?? row);
      // 这一批的结论落盘：下次冷启同一个 `size` 就命中，不再读。
      this.rememberHydrationLabels(cacheKey, hydrated);
      this.setEntry(cacheKey, merged, {
        hydrating: false,
        hydrationPaused: latest.hydrationPaused,
        priority: latest.priority,
        lastRequestedAt: latest.lastRequestedAt,
        attempted: latest.attempted,
      });
      // Emit the READABLE profile key (buildRemoteKey), not the internal
      // sha1 cache key: the renderer keys its remote session caches by the
      // same readable identity it builds from the sidebar's project rows.
      this.deps.emit({
        remoteKey: buildRemoteKey(remote),
        remoteCwd,
        sessions: merged,
        hydratedCount: hydratedCountOf(merged),
        totalCount: merged.length,
      });
    } catch (error) {
      // 失败可能只是这一批（一个坏文件不该拖住整个项目）：把它记进 `attempted`，
      // 调度就会跳过它继续别批次；集合过期后重试。认证/权限这种**整体性**失败仍然
      // 会让每一批都失败 —— 那就靠 `attempted` 把整份列表逐批吃掉，不会热循环。
      console.error(`[remote] session hydration failed (${cacheKey}):`, error instanceof Error ? error.message : String(error));
      const latest = this.cache.get(cacheKey);
      if (latest) {
        latest.hydrating = false;
        for (const row of batch) latest.attempted.add(row.path);
        latest.hydratedCount = hydratedCountOf(latest.sessions);
      }
    } finally {
      this.activeHydrations = Math.max(0, this.activeHydrations - 1);
      const latest = this.cache.get(cacheKey);
      if (latest) latest.hydrating = false;
      void this.scheduleHydrationWork();
    }
  }

  private async scheduleHydrationWork(): Promise<void> {
    if (this.activeHydrations >= REMOTE_SESSION_MAX_CONCURRENT_HYDRATIONS) return;
    const candidates = [...this.cache.entries()]
      .filter(
        ([, entry]) =>
          !entry.hydrationPaused &&
          !entry.hydrating &&
          // 判据是「还有**没有内容**的行」（排除失败过的），不是「水位还没走完」——
          // 否则一个永远读不出来的坏文件会让这一项永远排在队里，每轮空跑一次。
          nextHydrationBatch(entry.sessions, {
            headLimit: REMOTE_SESSION_HEAD_HYDRATE_LIMIT,
            batchSize: REMOTE_SESSION_HYDRATE_BATCH_SIZE,
            attempted: entry.attempted,
          }).length > 0,
      )
      .sort((a, b) => {
        const aNeedsHead = hydratedCountOf(a[1].sessions) < Math.min(REMOTE_SESSION_HEAD_HYDRATE_LIMIT, a[1].sessions.length) ? 1 : 0;
        const bNeedsHead = hydratedCountOf(b[1].sessions) < Math.min(REMOTE_SESSION_HEAD_HYDRATE_LIMIT, b[1].sessions.length) ? 1 : 0;
        if (aNeedsHead !== bNeedsHead) return bNeedsHead - aNeedsHead;
        if (a[1].priority !== b[1].priority) return b[1].priority - a[1].priority;
        return b[1].lastRequestedAt - a[1].lastRequestedAt;
      });
    for (const [cacheKey, entry] of candidates) {
      if (this.activeHydrations >= REMOTE_SESSION_MAX_CONCURRENT_HYDRATIONS) break;
      const [remoteKey, remoteCwd] = cacheKey.split("::sessions::");
      // Profile-first: a server with no open tab (virtual target) has no entry
      // in the tab registry, but hydration must still run for it.
      const remote = this.deps.resolveRemote(remoteKey);
      if (!remote || !remoteCwd) continue;
      void this.hydrateInBackground(remoteKey, remote, remoteCwd, cacheKey, entry.sessions);
    }
  }

  /** Kick the scheduler from outside (list-remote's cache-hit path doesn't
   *  mutate anything but must still drain pending hydration work). */
  ensureHydrationScheduled(): void {
    void this.scheduleHydrationWork();
  }

  // --- Public list/poll flows ------------------------------------------------

  /**
   * session:list-remote 的 remote 分支，一处编排（index.ts 的 handler 只剩
   * target 解析 + WSL 分支 + 返回包装）。缓存新鲜 → 短路；否则软列表 +
   * 与 previous 合并 + 盘标签填空/裁剪 + 落缓存 + 排水合。顺序陷阱在
   * snapshot() 里内化：previous 在过期判定**之前**捕获。
   */
  async listRemoteWithCache(remote: RemoteOpts, remoteCwd: string): Promise<
    { sessions: SessionEntry[]; diagnostics?: { resolvedCwd: string; sessionDir: string; fileCount: number }; error?: string }
  > {
    const cacheKey = remoteSessionCacheKey(remote, remoteCwd);
    const { previous, cached } = this.snapshot(cacheKey);
    if (cached) {
      this.prioritizeWithoutSchedule(cacheKey, 2);
      if (!cached.hydrating) this.ensureHydrationScheduled();
      // Soft diagnostics: a missing session dir is routine and must not tear
      // down the shared SFTP lease (that would kill in-flight file ops).
      const diagnostics = await this.diagnosticsSoft(remote, remoteCwd);
      return { sessions: cached.sessions, diagnostics };
    }
    const initial = await this.listRemoteSoft(remote, remoteCwd);
    if (!initial.ok) {
      return { sessions: [], error: initial.error };
    }
    const merged = mergeRemoteSessionEntries(initial.sessions, previous ?? undefined);
    // 盘上的标签：`size` 没变就等于「这个文件的内容不会变」（append-only），
    // 命中就跳过水合 —— 重启后第二次打开同一个项目因此是 0 次读。
    const sessions = applyCachedLabels(merged, this.labelsFor(cacheKey)) as SessionEntry[];
    // 按当前列表裁剪（删掉的会话不留假名字）。裁剪不改就返回同一个对象。
    const pruned = pruneLabels(this.labelsFor(cacheKey), sessions.map((row) => row.path));
    if (this.labelCache && pruned && pruned !== this.labelCache.dirs[cacheKey]) {
      this.labelCache.dirs[cacheKey] = pruned;
      this.scheduleLabelCacheSave();
    }
    // 水合进度**不需要**在这里搬：`needsHydration` 只看行自己的数据，
    // `mergeRemoteSessionEntries` 又已按 path 把已水合的字段搬了过来 ——
    // 所以「新建/删除一个会话」不会再把其余行的进度冲掉（改前是水位线归零）。
    this.setEntry(cacheKey, sessions, { priority: 2 });
    this.ensureHydrationScheduled();
    return { sessions, diagnostics: initial.diagnostics };
  }

  /** markRemoteSessionPriority 的无调度版本（list-remote 缓存命中路径随后
   *  自己决定何时排水合）。 */
  private prioritizeWithoutSchedule(key: string, priority: number): void {
    const now = Date.now();
    for (const [cacheKey, entry] of this.cache.entries()) {
      if (cacheKey === key) {
        entry.priority = priority;
        entry.lastRequestedAt = now;
        entry.hydrationPaused = false;
      } else if (entry.priority > priority) {
        entry.priority = priority;
      }
    }
  }

  /** employee:sessions 的远程分支：软列表 + 合并（没有 previous，首次即真）。
   *  与 listRemoteWithCache 的区别：不进缓存、不调度、不落盘标签 —— 员工
   *  会话列表是低频只读查询，不该挤占用户正在看的项目的水合槽位。 */
  async listForEmployee(remote: RemoteOpts, remoteCwd: string): Promise<SessionEntry[]> {
    const result = await this.listRemoteSoft(remote, remoteCwd);
    if (!result.ok) return [];
    return mergeRemoteSessionEntries(result.sessions, undefined);
  }

  /**
   * 4s 标题轮询的 remote 分支（index.ts 保留 tab 判定：WSL 早退、startPi
   * 早退、targetDir 计算）。新鲜缓存 → 只同步标题（绝不 re-list —— 那会把
   * 缓存降级成 metadata-only 并重启水合，每次都闪「正在加载会话信息」；
   * 也不延 TTL —— 让它过期正是下一次 re-list 发现 pi 新建会话文件的机制）。
   * 过期 → 软列表 + previous 携带（snapshot() 保证先捕获）+ 路径集变化才推送。
   */
  async refreshTitlesFor(input: { tabId: string; remote: RemoteOpts; remoteKey?: string; remoteCwd: string }): Promise<void> {
    const { tabId, remote, remoteCwd } = input;
    const cacheKey = remoteSessionCacheKey(remote, remoteCwd);
    const { previous, cached } = this.snapshot(cacheKey);
    if (cached) {
      this.deps.syncTitles(tabId, remoteCwd, cached.sessions);
      return;
    }
    const remoteKey = input.remoteKey ?? buildRemoteKey(remote);
    const lastFailure = this.refreshFailures.get(stableRemoteKey(remote)) ?? 0;
    if (Date.now() - lastFailure < REMOTE_REFRESH_FAILURE_BACKOFF_MS) return;
    // previous (captured above) may be expired but still holds hydrated
    // names + progress; carry them over so the sidebar never loses labels.
    const fresh = await this.listRemoteSoft(remote, remoteCwd);
    if (!fresh.ok) {
      this.refreshFailures.set(stableRemoteKey(remote), Date.now());
      return;
    }
    this.refreshFailures.delete(stableRemoteKey(remote));
    const merged = mergeRemoteSessionEntries(fresh.sessions, previous ?? undefined);
    // Path-set comparison: only new/deleted sessions count as a change for
    // the renderer. mtime drift on an actively-written session is routine
    // and must not re-emit the list (that was the "会话一直在刷新" loop).
    const changed = !previous || !sameSessionPaths(previous.sessions, fresh.sessions);
    // 水合进度按行（`needsHydration`）派生：mtime 漂移与集合增删都不再重置任何东西。
    this.setEntry(cacheKey, merged, { priority: 1, attempted: previous?.attempted });
    this.ensureHydrationScheduled();
    if (changed) {
      this.deps.emit({
        tabId,
        remoteKey,
        remoteCwd,
        sessions: merged,
        hydratedCount: hydratedCountOf(merged),
        totalCount: merged.length,
      });
    } else this.deps.syncTitles(tabId, remoteCwd, merged);
  }
}
