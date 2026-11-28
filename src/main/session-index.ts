/**
 * SessionIndex — the single module that owns "list the sessions of a cwd",
 * across every target that stores sessions on a plain filesystem the app can
 * read directly (local disk, WSL distro via \\wsl$ UNC).
 *
 * Previously session listing logic was split across five implementations:
 *   - `listSessions` (sync, uncached, unbounded) behind `session:list`
 *   - `pollLocalSessionsOnce` (snapshot incremental) in index.ts
 *   - `wslScanSessionDir` (its own snapshot cache) in index.ts
 *   - the remote cache + hydration pipeline in index.ts
 *   - the auto-follow / title watchers (their own stat scans)
 *
 * Every caller (the click path: `session:list` + `session:list-remote` WSL
 * branch + the 4s poll + the active-tab session cache) now crosses the same
 * seam:
 *
 *   cached(target, cwd)  — sync peek (TTL-guarded), used by the activation
 *                          payload so the renderer can skip a round-trip
 *   refresh(target, cwd) — async incremental parse (only files whose
 *                          mtime/size changed), cooperative line-by-line so a
 *                          multi-MB jsonl never blocks the event loop
 *   startPolling/stop    — the 4s poll, owned here instead of in index.ts
 *   onChange(cb)         — change subscription (emitted only on real changes)
 *
 * The target is a discriminated union: `{kind:"local"}` or
 * `{kind:"wsl", distro}`. The local adapter reads under `agentDir`; the WSL
 * adapter resolves the distro's home directory (async, injectable — tests
 * never spawn wsl.exe) and maps the cwd through `wslToWinPath`. Both adapters
 * sit on `node:fs/promises`, so snapshot incrementality, cooperative parsing
 * and change emission are one shared implementation.
 * (SSH/SFTP sessions keep their own remote cache + hydration pipeline — a
 * different transport, not this seam.)
 */
import { existsSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  createSessionParse,
  encodeCwd,
  feedSessionBytes,
  sessionParseEntry,
  type SessionEntry,
  type SessionParse,
} from "./session-list";

const POLL_INTERVAL_MS = 4000;
/** 增量读的切片：一次 `await` 覆盖 1MB（与 `parseSessionTextAsync` 的协作粒度同量级）。 */
const INCREMENTAL_CHUNK_BYTES = 1 << 20;
/** session:list / activation payload serve from cache when fresher than this. */
const CACHE_TTL_MS = 8000;

/** Which session "world" a cwd belongs to. WSL sessions are plain files under
 *  \\wsl$\<distro>\…, readable with the same fs calls as the local disk. */
export type SessionTarget = { kind: "local"; agentDir?: string } | { kind: "wsl"; distro: string; agentDir?: string };

/** 一个隔离 agentDir 的本地会话世界（员工，ADR 0033）；agentDir 必须是绝对路径。 */
export function localAgentDirTarget(agentDir: string): SessionTarget {
  return { kind: "local", agentDir };
}

export function localTarget(): SessionTarget {
  return { kind: "local" };
}

export function wslTarget(distro: string): SessionTarget {
  return { kind: "wsl", distro };
}

/** 一个隔离 agentDir 的 WSL 会话世界（员工）：发行版内的绝对/~/ 路径。 */
export function wslAgentDirTarget(distro: string, agentDir: string): SessionTarget {
  return { kind: "wsl", distro, agentDir };
}

/** Stable cache key component for a target (root-aware, mirrors the lazy
 *  tree's `${root}\u0000${relDir}` key so two distros never collide). */
export function targetKey(target: SessionTarget): string {
  if (target.kind === "wsl") {
    return target.agentDir
      ? `wsl\u0000${target.distro}\u0000${target.agentDir}`
      : `wsl\u0000${target.distro}`;
  }
  // 员工 agentDir 的世界用独立前缀：不受宿主 agentDir 迁移（setAgentDir）影响，
  // 也永不与宿主的 "local\u0000" 键相撞。
  return target.agentDir ? `agentdir\u0000${target.agentDir}` : "local";
}

const LOCAL_KEY_PREFIX = "local\u0000";

/** Injectable WSL home resolver (tests substitute; production resolves via
 *  wsl.exe — async, never blocking the main-process event loop). */
export type WslHomeResolver = (distro: string) => Promise<string>;

/** Injectable WSL path mapper: (distro, home) → the distro-world root that
 *  `dirFor` appends ".pi/agent/sessions/<enc>" to. Production builds the
 *  \\wsl$ UNC path of the home dir; tests substitute a temp dir (no wsl.exe,
 *  no UNC). */
export type WslPathMapper = (distro: string, home: string) => string;

const defaultWslPathMapper: WslPathMapper = (distro, home) => wslToWinPathCompat(distro, home);

interface DirSnapshotEntry {
  path: string;
  mtime: number;
  size: number;
}

type SessionListener = (sessions: SessionEntry[]) => void;
type AnyChangeListener = (target: SessionTarget, cwd: string, sessions: SessionEntry[]) => void;

export class SessionIndex {
  private snapshots = new Map<string, DirSnapshotEntry[]>();
  private lists = new Map<string, SessionEntry[]>();
  private refreshedAt = new Map<string, number>();
  private listeners = new Map<string, Set<SessionListener>>();
  private anyListeners = new Set<AnyChangeListener>();
  private inflight = new Map<string, Promise<SessionEntry[]>>();
  /** 每个会话文件的追加解析状态（键＝文件路径）。见 `parseIncrementally`。 */
  private parses = new Map<string, SessionParse>();
  private pollTimer: NodeJS.Timeout | null = null;
  private polledCwd: string | null = null;
  private polledTarget: SessionTarget = { kind: "local" };
  private agentDir = join(homedir(), ".pi", "agent");
  private resolveWslHome: WslHomeResolver = async () => {
    throw new Error("SessionIndex WSL resolver not configured — call setWslHomeResolver()");
  };
  private mapWslPaths: WslPathMapper = defaultWslPathMapper;

  setAgentDir(agentDir: string): void {
    if (this.agentDir === agentDir) return;
    this.agentDir = agentDir;
    // Parse states are keyed by FILE path, so every one of them is suspect when the
    // agent dir moves (the old files are no longer the ones we list). Startup-only call.
    this.parses.clear();
    // Only local snapshots depend on agentDir; WSL caches are per-distro.
    for (const key of [...this.snapshots.keys()]) {
      if (!key.startsWith(LOCAL_KEY_PREFIX)) continue;
      this.snapshots.delete(key);
      this.lists.delete(key);
      this.refreshedAt.delete(key);
      this.inflight.delete(key);
    }
  }

  /** Wire the WSL home resolver (production: index.ts's getWslHomeAsync;
   *  tests: a canned map). */
  setWslHomeResolver(resolver: WslHomeResolver): void {
    this.resolveWslHome = resolver;
  }

  /** Override the WSL path mapping (tests only: join a temp dir instead of
   *  building a \\wsl$ UNC path). */
  setWslPathMapperForTests(mapper: WslPathMapper): void {
    this.mapWslPaths = mapper;
  }

  /** Sync peek. Returns undefined when the cache is stale or absent. */
  cached(target: SessionTarget, cwd: string): SessionEntry[] | undefined {
    const key = this.keyFor(target, cwd);
    const refreshedAt = this.refreshedAt.get(key);
    if (refreshedAt === undefined || Date.now() - refreshedAt > CACHE_TTL_MS) {
      return undefined;
    }
    return this.lists.get(key);
  }

  /** Async refresh of one cwd. Re-reads only changed files; emits on change.
   *  Concurrent calls for the same (target, cwd) share one in-flight parse so
   *  an older snapshot can never overwrite a newer one. */
  async refresh(target: SessionTarget, cwd: string): Promise<SessionEntry[]> {
    const key = this.keyFor(target, cwd);
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = this.doRefresh(target, cwd);
    this.inflight.set(key, p);
    try {
      return await p;
    } finally {
      if (this.inflight.get(key) === p) this.inflight.delete(key);
    }
  }

  private async doRefresh(target: SessionTarget, cwd: string): Promise<SessionEntry[]> {
    const key = this.keyFor(target, cwd);
    let dir: string;
    try {
      dir = await this.dirFor(target, cwd);
    } catch {
      // Target unresolvable (e.g. distro home lookup failed): keep the
      // previous list, don't clear it.
      return this.lists.get(key) ?? [];
    }
    let snap: DirSnapshotEntry[];
    try {
      if (!existsSync(dir)) {
        const oldList = this.lists.get(key);
        this.snapshots.set(key, []);
        this.lists.set(key, []);
        this.refreshedAt.set(key, Date.now());
        this.emitIfChanged(target, cwd, oldList, []);
        return [];
      }
      const names = await readdir(dir);
      const entries: DirSnapshotEntry[] = [];
      for (const f of names) {
        if (!f.endsWith(".jsonl")) continue;
        const full = join(dir, f);
        try {
          const s = await stat(full);
          entries.push({ path: full, mtime: s.mtimeMs, size: s.size });
        } catch {
          // File vanished between readdir and stat — skip it this scan.
        }
      }
      snap = entries;
    } catch {
      // Dir vanished or locked — keep the previous list, don't clear it.
      return this.lists.get(key) ?? [];
    }
    // Capture the PREVIOUS snapshot before overwriting it below.
    const prevSnap = this.snapshots.get(key);
    this.snapshots.set(key, snap);

    // Reuse cached entries for unchanged files; re-parse only the rest.
    const prevEntries = new Map((this.lists.get(key) ?? []).map((e) => [e.path, e]));
    const changedPaths = new Set<string>();
    for (const f of snap) {
      const old = prevSnap?.find((x) => x.path === f.path);
      if (!old || old.mtime !== f.mtime || old.size !== f.size) {
        changedPaths.add(f.path);
      }
    }

    const next: SessionEntry[] = [];
    for (const f of snap) {
      const cachedEntry = prevEntries.get(f.path);
      if (cachedEntry && !changedPaths.has(f.path)) {
        next.push(cachedEntry);
        continue;
      }
      const parsed = await this.parseIncrementally(f);
      // Parse failure (file transiently locked mid-write): keep the previous
      // entry instead of dropping the session from the sidebar for one poll.
      next.push(parsed ?? cachedEntry ?? {
        path: f.path,
        sessionId: "",
        mtime: f.mtime,
        size: f.size,
        messageCount: 0,
        firstMessage: "",
        name: null,
      });
    }
    // 这份目录里已经不在的快照不复存在：它们的解析状态一并丢掉（否则换项目/删会话时
    // 这条 Map 会随浏览过的目录数量一直长下去）。只清本目录下的，别的 cwd 的状态留着——
    // 交替刷新两个项目时不该各自付一次整份读。
    const alive = new Set(snap.map((x) => x.path));
    for (const path of [...this.parses.keys()]) {
      if (path.startsWith(dir) && !alive.has(path)) this.parses.delete(path);
    }
    next.sort((a, b) => b.mtime - a.mtime);
    const oldList = this.lists.get(key);
    this.lists.set(key, next);
    this.refreshedAt.set(key, Date.now());
    this.emitIfChanged(target, cwd, oldList, next);
    return next;
  }

  /** Drop a cwd from the index (project removed / renamed). */
  remove(target: SessionTarget, cwd: string): void {
    const key = this.keyFor(target, cwd);
    this.snapshots.delete(key);
    this.lists.delete(key);
    this.refreshedAt.delete(key);
    this.listeners.delete(key);
  }

  /** Remove ONE deleted file from the caches; every other session in that
   *  directory stays warm.
   *
   *  铁律是「已删的会话不得从缓存里复活」，而旧实现用整目录丢弃来实现它 —— 删一行
   *  的代价是让该 cwd 的整份列表与解析状态作废（远程更贵：会话集合一变，main 把
   *  `hydratedCount` 归零，于是所有行重新水合）。
   *
   *  归属靠**目录**判断，不靠解析缓存键：缓存里那一行自己的路径说明了它属于哪个目录
   *  （本地 `D:/…/sessions/<enc>/`、WSL `\wsl$\<distro>\…`、测试里的假根），
   *  所以 `dirname(entry) === dirname(file)` 是唯一需要的比较。这也顺手避开了
   *  「从 enc 反推 cwd 有损」那个坑（前实现在这里绕了一大圈）。
   */
  dropFile(filePath: string): void {
    /** 三种写法都出现过（反斜杠 / 正斜杠 / UNC），比较前统一。 */
    const norm = (p: string) => p.replace(/\\/g, "/");
    const target = norm(filePath);
    const cut = target.lastIndexOf("/");
    if (cut <= 0) return;
    const dir = target.slice(0, cut);
    for (const key of [...this.lists.keys()]) {
      const list = this.lists.get(key) ?? [];
      const snap = this.snapshots.get(key) ?? [];
      // 目录归属以**缓存里那份快照**为准：列表可能在别处已经被清空过。
      const owns = [...list, ...snap].some((e) => norm(e.path).startsWith(`${dir}/`));
      if (!owns) continue;
      this.lists.set(key, list.filter((e) => norm(e.path) !== target));
      this.snapshots.set(key, snap.filter((e) => norm(e.path) !== target));
    }
    this.parses.delete(filePath);
  }

  /** Split a cache key back into its target + cwd (the inverse of keyFor;
   *  \u0000 never occurs in distro names or cwds). */
  private parseKey(key: string): { target: SessionTarget; cwd: string } | null {
    if (key.startsWith("local\u0000")) return { target: localTarget(), cwd: key.slice(6) };
    if (key.startsWith("agentdir\u0000")) {
      const rest = key.slice("agentdir\u0000".length);
      const i = rest.indexOf("\u0000");
      if (i < 0) return null;
      return { target: localAgentDirTarget(rest.slice(0, i)), cwd: rest.slice(i + 1) };
    }
    if (key.startsWith("wsl\u0000")) {
      const parts = key.slice(4).split("\u0000");
      if (parts.length < 2) return null;
      const [distro, second, ...restParts] = parts;
      // 无 agentDir 的键是 (distro, cwd)；带 agentDir 的键是 (distro, agentDir, cwd)。
      if (restParts.length === 0) return { target: wslTarget(distro!), cwd: second! };
      return { target: wslAgentDirTarget(distro!, second!), cwd: restParts.join("\u0000") };
    }
    return null;
  }

  onChange(target: SessionTarget, cwd: string, listener: SessionListener): () => void {
    const key = this.keyFor(target, cwd);
    const set = this.listeners.get(key) ?? new Set<SessionListener>();
    this.listeners.set(key, set);
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  /** Subscribe to changes for ANY (target, cwd) — index.ts forwards to the
   *  renderer, routing WSL lists to the remote-updated channel. */
  onAnyChange(listener: AnyChangeListener): () => void {
    this.anyListeners.add(listener);
    return () => {
      this.anyListeners.delete(listener);
    };
  }

  /** The 4s poll for one active (target, cwd). */
  startPolling(target: SessionTarget, cwd: string): void {
    this.stopPolling();
    this.polledTarget = target;
    this.polledCwd = cwd;
    void this.refresh(target, cwd);
    this.pollTimer = setInterval(() => {
      void this.refresh(target, cwd);
    }, POLL_INTERVAL_MS);
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.polledTarget = { kind: "local" };
    this.polledCwd = null;
  }

  /** The polling scope: index.ts's change forwarder routes WSL lists to the
   *  right IPC channel by checking which (target, cwd) is being polled. */
  getPolledScope(): { target: SessionTarget; cwd: string } | null {
    if (this.polledCwd === null) return null;
    return { target: this.polledTarget, cwd: this.polledCwd };
  }

  /**
   * 一个「变了」的文件：只读上次停下之后新追加的字节。
   *
   * 改前这里每 4s 做一次 `readFile(整份)` + `parseSessionTextAsync(整份)`：实测 8.2ms/MB
   * （13.8MB 会话 112.8ms/次，63MB 约 500ms/次），而正在跑的会话文件**每 4s 变一次** ——
   * 这是一条常开的、随会话长度线性增长的账，落在同时服务终端流与全部 IPC 的主进程上。
   * 会话 JSONL 是 append-only，所以新事实只在那几行里。
   *
   * **权威性不变**：状态读过这个文件的每一个字节、按顺序读过一次（见 `SessionParse`），
   * 它不是窗口读者。三条兜底都不隐悔：
   *  - 没有状态（第一次看到这个文件 / 状态被 prune）→ 从头读（与改前等价）；
   *  - `size < consumedBytes`（文件变短：截断或被替换）→ 从头读；
   *  - `broken`（一行超过 `MAX_PENDING_LINE_BYTES`）→ 从头读。
   *
   * 短读（读到一半文件没了/被替换）时：entry 照旧返回（它是已读前缀的诚实结论），
   * 但状态丢掉 —— 否则下一次会从「我们其实没读过」的偏移继续。
   */
  private async parseIncrementally(f: DirSnapshotEntry): Promise<SessionEntry | null> {
    let state = this.parses.get(f.path);
    if (!state || state.broken || f.size < state.consumedBytes) {
      state = createSessionParse();
    }
    try {
      if (state.consumedBytes < f.size) {
        const fh = await open(f.path, "r");
        try {
          let pos = state.consumedBytes;
          while (pos < f.size) {
            const want = Math.min(INCREMENTAL_CHUNK_BYTES, f.size - pos);
            const buf = Buffer.allocUnsafe(want);
            const { bytesRead } = await fh.read(buf, 0, want, pos);
            if (bytesRead <= 0) break;
            feedSessionBytes(state, buf.subarray(0, bytesRead));
            pos += bytesRead;
            // 协作式让出，只在**还有下一块**时让：一次读完之后再等一个
            // `setImmediate` 是纯延迟（而且 fake-timer 的测试会因此挂住 —— 改前的
            // `parseSessionTextAsync` 也是「小于 400 行不 yield」，同一性质）。
            if (pos < f.size) await new Promise<void>((resolve) => setImmediate(resolve));
          }
        } finally {
          await fh.close();
        }
      }
      const entry = sessionParseEntry(state, f.path, { mtime: f.mtime, size: f.size });
      if (state.consumedBytes === f.size) this.parses.set(f.path, state);
      else this.parses.delete(f.path);
      return entry;
    } catch {
      // 读失败（文件名瞬时锁住 / 被删）：丢掉状态，返回 null 让调用方保留上一条目。
      this.parses.delete(f.path);
      return null;
    }
  }

  private keyFor(target: SessionTarget, cwd: string): string {
    return `${targetKey(target)}\u0000${cwd}`;
  }

  /** Map (target, cwd) → session directory. Local: <agentDir>/sessions/<enc>.
   *  WSL: <mapper(distro, resolvedCwd)>\.pi\agent\sessions\<enc(resolved cwd)>
   *  (UNC in production; a plain dir in tests via the injected mapper). */
  private async dirFor(target: SessionTarget, cwd: string): Promise<string> {
    if (target.kind === "local") {
      // 员工变体用 target 自带的 agentDir（与宿主的 this.agentDir 无关）。
      return join(target.agentDir ?? this.agentDir, "sessions", encodeCwd(cwd));
    }
    const home = await this.resolveWslHome(target.distro);
    const resolvedCwd = resolveWslPathCompat(home, cwd);
    // 会话根的 Linux 基座：员工变体 = target 自带 agentDir（发行版内的 ~ 或
    // 绝对路径）；宿主变体 = <home>/.pi/agent。mapper 只负责 Linux → Windows
    // 的世界映射（UNC / 测试假根），`.pi/agent/sessions` 的层次关系由这里表达。
    const baseLinux = target.agentDir
      ? resolveWslPathCompat(home, target.agentDir.replace(/\/+$/, ""))
      : `${home.replace(/\/+$/, "")}/.pi/agent`;
    const root = this.mapWslPaths(target.distro, baseLinux);
    return join(root, "sessions", encodeCwd(resolvedCwd));
  }

  private emitIfChanged(target: SessionTarget, cwd: string, prev: SessionEntry[] | undefined, next: SessionEntry[]): void {
    const changed =
      !prev ||
      prev.length !== next.length ||
      prev.some((e, i) => {
        const n = next[i];
        return !n || e.path !== n.path || e.mtime !== n.mtime || e.size !== n.size || e.messageCount !== n.messageCount;
      });
    if (!changed) return;
    const set = this.listeners.get(this.keyFor(target, cwd));
    if (set) {
      for (const cb of set) {
        try {
          cb(next);
        } catch {
          /* listener must not break the poll */
        }
      }
    }
    for (const cb of this.anyListeners) {
      try {
        cb(target, cwd, next);
      } catch {
        /* listener must not break the poll */
      }
    }
  }
}

function resolveWslPathCompat(home: string, linuxPath: string): string {
  const p = linuxPath.trim();
  if (p === "~" || p === "") return home;
  if (p.startsWith("~/")) return home + "/" + p.slice(2);
  return p;
}

function wslToWinPathCompat(distro: string, linuxPath: string): string {
  const parts = linuxPath.trim().replace(/\//g, "\\").replace(/^\\/, "");
  return `\\\\wsl$\\${distro}\\${parts}`.replace(/\\+$/, "");
}
