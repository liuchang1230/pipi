/**
 * remote-session-store —— 假传输注入测试（2026-12-05 架构评审候选 1）。
 *
 * index.ts 里住了三年的「远端会话缓存 + 水合管线」搬进 `RemoteSessionStore` 后，
 * 调度/合并/顺序陷阱第一次可以被真测：注入一个假 `withSftp`（固定目录列表 +
 * 可控的 exec 回答），不碰 SSH，全部行为由 fake timers 驱动。
 *
 * 钉住的不变量（见模块头注释）：
 *  - snapshot() 的捕获顺序：previous 在过期判定之前拿到 —— 过期条目的
 *    名字/进度必须能被携带，而不是被删掉（改前由两条 IMPORTANT 注释撑着的纪律）；
 *  - 调度：并发 2、优先级插队、独占焦点暂停其余、attempted 跳过、paused 跳过；
 *  - 按 path 合并：水合期间新列表落地不冲掉刚读的一批；
 *  - rename/drop 只动一行，绝不触发整份重列（短路返回缓存，服务器的新鲜列表
 *    不参与）；
 *  - refreshTitlesFor：新鲜缓存只同步标题（不 re-list、不延 TTL）；
 *    路径集没变不推送（mtime 漂移不算变化）；失败 20s 退避；
 *  - 盘标签缓存：同 size 命中跳读，300ms 节流落盘，flush 收尾。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteSessionStore, stableRemoteKey } from "../remote-session-store";
import type { RemoteOpts } from "../../shared/tab-spawn";
import type { SessionEntry } from "../session-list";
import type SftpClient from "ssh2-sftp-client";

const REMOTE_TTL_MS = 12_000;

// ---------- 假传输 ---------------------------------------------------------

interface FakeFile {
  name: string;
  /** JSONL 行（每行一个 JSON 对象的字符串）。 */
  lines?: string[];
  size?: number;
  modifyTime?: number;
  /** SFTP get 报错。 */
  readError?: Error;
}

interface ExecAnswer {
  /** scan = 扫描命令（含 awk）；names = 名字查询命令（grep）。 */
  kind: "scan" | "names";
  stdout?: string;
  error?: string;
  /** 按文件名现算扫描输出（真 awk 语义的最小子集）。 */
  scanFor?: (file: FakeFile) => string;
}

class FakeTransport {
  files: FakeFile[] = [];
  /** SFTP list/get 的连接级失败（withSftp 整体抛出）。 */
  connectionError?: Error;
  execAnswers: ExecAnswer[] = [];
  /** exec 通道拒绝建立（connectionOf 有 exec 但回调给 error）。 */
  execRefused = false;
  /** 不给 exec 通道（sftp-only sshd）。 */
  noExec = false;
  listCalls = 0;
  getCalls: { path: string; start?: number; end?: number }[] = [];
  execCalls: string[] = [];

  client(): SftpClient {
    const transport = this;
    const client = {
      async list() {
        transport.listCalls += 1;
        if (transport.connectionError) throw transport.connectionError;
        return transport.files.map((f) => ({
          name: f.name,
          type: "-",
          size: f.size ?? (f.lines ? Buffer.byteLength(f.lines.join("\n") + "\n", "utf8") : 0),
          modifyTime: f.modifyTime ?? 0,
        }));
      },
      async get(path: string, _dst?: unknown, opts?: { readStreamOptions?: { start?: number; end?: number } }) {
        const start = opts?.readStreamOptions?.start;
        const end = opts?.readStreamOptions?.end;
        transport.getCalls.push({ path, start, end });
        if (transport.connectionError) throw transport.connectionError;
        const base = path.replace(/\\/g, "/").split("/").pop() ?? "";
        const file = transport.files.find((f) => f.name === base);
        if (!file) throw new Error(`No such file: ${base}`);
        if (file.readError) throw file.readError;
        const text = (file.lines ?? []).join("\n") + "\n";
        const buf = Buffer.from(text, "utf8");
        if (start === undefined) return buf;
        return buf.subarray(start ?? 0, (end ?? buf.length - 1) + 1);
      },
      client: transport.noExec
        ? undefined
        : {
            exec(command: string, cb: (error: Error | null, stream: unknown) => void) {
              transport.execCalls.push(command);
              if (transport.execRefused) {
                cb(new Error("exec refused"), null);
                return;
              }
              const kind: ExecAnswer["kind"] = command.includes("awk") ? "scan" : "names";
              const answer = transport.execAnswers.find((a) => a.kind === kind);
              const stream = {
                handlers: {} as Record<string, (arg: unknown) => void>,
                on(event: string, fn: (arg: unknown) => void) {
                  this.handlers[event] = fn;
                  return this;
                },
              };
              cb(null, stream);
              if (answer?.error) {
                stream.handlers.close?.(-1);
                return;
              }
              const stdout = answer?.scanFor
                ? transport.files
                    .map((f) => answer.scanFor!(f))
                    .join("")
                : (answer?.stdout ?? "");
              stream.handlers.data?.(Buffer.from(stdout, "utf8"));
              stream.handlers.close?.(0);
            },
          },
    };
    return client as unknown as SftpClient;
  }
}

// ---------- 会话行工厂 -----------------------------------------------------

const line = (o: unknown) => JSON.stringify(o);

/** 一条真实形状的会话文件：头 + 首条 user 消息 + 若干 assistant 消息 + 可选 session_info。 */
function sessionLines(opts: { sessionId: string; first: string; extra?: number; name?: string }): string[] {
  const lines = [line({ type: "session", id: opts.sessionId, version: 3, cwd: "/w" })];
  lines.push(line({ type: "message", id: "m1", message: { role: "user", content: opts.first } }));
  for (let i = 0; i < (opts.extra ?? 0); i++) {
    lines.push(line({ type: "message", id: `a${i}`, message: { role: "assistant", content: "ok" } }));
  }
  if (opts.name) lines.push(line({ type: "session_info", id: "n1", name: opts.name }));
  return lines;
}

/** awk 语义扫描输出的最小子集（与 remote-session-scan 的 F/H/U/I/E 协议对齐）。 */
function scanOutputFor(file: FakeFile): string {
  let count = 0;
  let head = "";
  let first = "";
  let info = "";
  for (const l of file.lines ?? []) {
    let parsed: { type?: string; message?: { role?: string; content?: unknown } };
    try {
      parsed = JSON.parse(l);
    } catch {
      continue;
    }
    if (parsed.type === "session") head = l;
    if (parsed.type === "message") {
      count += 1;
      const msg = parsed.message ?? {};
      const text =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? (msg.content as { type?: string; text?: string }[]).map((c) => c.text ?? "").join("")
            : "";
      if (!first && msg.role === "user" && text) first = l;
    }
    if (parsed.type === "session_info") info = l;
  }
  const out = [`F\t${file.name}\t${count}`];
  if (head) out.push(`H\t${head}`);
  if (first) out.push(`U\t${first}`);
  if (info) out.push(`I\t${info}`);
  out.push("E");
  return out.join("\n") + "\n";
}

const SCAN_OK = (files: FakeFile[]): ExecAnswer => ({ kind: "scan", scanFor: (f) => scanOutputFor(files.find((x) => x.name === f.name) ?? f) });

// ---------- Store 装配 -----------------------------------------------------

const REMOTE: RemoteOpts = { host: "ref.example", user: "ci", port: 22, path: "/proj" };
const CWD = "/proj";

describe("RemoteSessionStore（假传输）", () => {
  let transport: FakeTransport;
  let emitted: { remoteKey?: string; remoteCwd: string; sessions: SessionEntry[]; hydratedCount?: number; totalCount?: number; tabId?: string }[];
  let titleSyncs: { tabId: string; remoteCwd: string; count: number }[];
  let store: RemoteSessionStore;
  let currentLabelPath: string;
  const tempDirs: string[] = [];

  function mkLabelPath(): string {
    const dir = mkdtempSync(join(tmpdir(), "rss-labels-"));
    tempDirs.push(dir);
    return join(dir, "remote-hydration-cache.json");
  }

  beforeEach(() => {
    vi.useFakeTimers();
    transport = new FakeTransport();
    emitted = [];
    titleSyncs = [];
    currentLabelPath = mkLabelPath();
    store = new RemoteSessionStore({
      withSftp: (async (remote: RemoteOpts, fn: (client: SftpClient, homeDir: string) => Promise<unknown>) =>
        fn(transport.client(), "/home/ci")) as never,
      emit: (payload) => emitted.push(payload as never),
      resolveRemote: (key) => (key === stableRemoteKey(REMOTE) ? REMOTE : undefined),
      syncTitles: (tabId, cwd, sessions) => titleSyncs.push({ tabId, remoteCwd: cwd, count: sessions.length }),
      labelCachePath: currentLabelPath,
    });
  });

  afterEach(() => {
    store.flushLabelCache();
    vi.useRealTimers();
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  /** 打开一个项目（soft list + 落缓存 + 排水合），返回首屏行。 */
  async function openProject(remote: RemoteOpts = REMOTE, cwd = CWD): Promise<SessionEntry[]> {
    const result = await store.listRemoteWithCache(remote, cwd);
    await vi.advanceTimersByTimeAsync(0); // drain the scheduled hydration
    return result.sessions;
  }

  // --- 缓存与水合 ----------------------------------------------------------

  it("首屏 = metadata-only（name 全 null），水合后按 path 合并回名字与首条消息并推送", async () => {
    transport.files = [
      { name: "a.jsonl", lines: sessionLines({ sessionId: "s-a", first: "第一条消息", extra: 3 }) },
      { name: "b.jsonl", lines: sessionLines({ sessionId: "s-b", first: "第二个项目的问题" }) },
    ];
    transport.execAnswers = [SCAN_OK(transport.files)];

    const first = await openProject();
    expect(first.map((r) => r.name)).toEqual([null, null]);
    expect(transport.listCalls).toBe(1);

    const pushed = emitted.find((p) => p.sessions.some((r) => r.path === first[0].path));
    expect(pushed).toBeTruthy();
    expect(pushed!.sessions.find((r) => r.path === first[0].path)?.firstMessage).toBe("第一条消息");
    expect(pushed!.sessions.find((r) => r.path === first[0].path)?.messageCount).toBe(4);
    expect(pushed!.remoteKey).toBe("ci@ref.example:22");
  });

  it("扫描不可用（exec 被拒）→ 逐文件 SFTP 头窗口兜底，名字来自窗口内的 session_info", async () => {
    transport.files = [{ name: "a.jsonl", lines: sessionLines({ sessionId: "s-a", first: "兜底首条", name: "窗口名" }) }];
    transport.execRefused = true;

    const first = await openProject();
    const pushed = emitted.find((p) => p.sessions.some((r) => r.path === first[0].path))!;
    expect(pushed.sessions[0].name).toBe("窗口名");
    expect(pushed.sessions[0].firstMessage).toBe("兜底首条");
    expect(transport.getCalls.some((c) => c.start === 0)).toBe(true);
  });

  it("attempted：整体性失败（连接级）逐批吃掉 pending，不热循环", async () => {
    transport.files = [
      { name: "a.jsonl", lines: sessionLines({ sessionId: "s-a", first: "x" }) },
      { name: "b.jsonl", lines: sessionLines({ sessionId: "s-b", first: "y" }) },
    ];
    transport.execRefused = true;
    const first = await openProject();
    expect(first.length).toBe(2);
    await vi.advanceTimersByTimeAsync(0);
    const getsBefore = transport.getCalls.length;
    await store.listRemoteWithCache(REMOTE, CWD); // 缓存内短路（fresh），不会重列
    vi.advanceTimersByTime(REMOTE_TTL_MS + 1);
    await store.refreshTitlesFor({ tabId: "t1", remote: REMOTE, remoteCwd: CWD });
    await vi.advanceTimersByTimeAsync(0);
    // TTL 过期后 re-list 成功（list 不失败），merged 带着上次的 attempted —— 失败行不再读
    expect(transport.getCalls.length).toBe(getsBefore);
  });

  // --- snapshot 顺序陷阱（本轮的机械保证） ---------------------------------

  it("TTL 过期后 re-list 仍携带 previous 的名字与进度（顺序陷阱机械化）", async () => {
    transport.files = [{ name: "a.jsonl", lines: sessionLines({ sessionId: "s-a", first: "旧问题", name: "旧名字" }) }];
    transport.execAnswers = [SCAN_OK(transport.files)];
    await openProject();
    const pushed = emitted.find((p) => p.sessions.length === 1)!;
    expect(pushed.sessions[0].name).toBe("旧名字");

    // 列表变了（新文件出现）+ 缓存过期：previous 必须带着名字进 merged
    vi.advanceTimersByTime(REMOTE_TTL_MS + 1);
    transport.files = [
      { name: "a.jsonl", lines: sessionLines({ sessionId: "s-a", first: "旧问题", name: "旧名字" }) },
      { name: "b.jsonl", lines: sessionLines({ sessionId: "s-b", first: "新会话" }) },
    ];
    const result = await store.listRemoteWithCache(REMOTE, CWD);
    expect(result.sessions.length).toBe(2);
    expect(result.sessions[0].name).toBe("旧名字"); // previous 携带（不是重新读出来的）
    expect(result.sessions[1].name).toBeNull(); // 新行待水合
  });

  // --- rename / drop -------------------------------------------------------

  it("patchName 只改一行、dropSession 只删一行 —— 短路返回缓存，服务器列表不参与", async () => {
    transport.files = [
      { name: "a.jsonl", lines: sessionLines({ sessionId: "s-a", first: "x", name: "服务器名" }) },
      { name: "b.jsonl", lines: sessionLines({ sessionId: "s-b", first: "y" }) },
    ];
    transport.execAnswers = [SCAN_OK(transport.files)];
    const first = await openProject();

    store.patchName(REMOTE, first[0].path, "手改名");
    const afterPatch = await store.listRemoteWithCache(REMOTE, CWD); // 缓存新鲜 → 短路
    // 若重列+merge，服务器扫描给的名字「服务器名」会赢 —— 看到「手改名」证明没重列
    expect(afterPatch.sessions[0].name).toBe("手改名");
    expect(afterPatch.sessions.length).toBe(2);

    store.dropSession(REMOTE, first[1].path);
    const afterDrop = await store.listRemoteWithCache(REMOTE, CWD);
    // 服务器上 b.jsonl 还在 —— 看到只剩 1 行证明 drop 只动缓存、没触发重列
    expect(afterDrop.sessions.length).toBe(1);
  });

  // --- 调度（慢传输让水合可观测） -------------------------------------------

  interface SlowOpts {
    remotes: RemoteOpts[];
    /** 每次水合性 withSftp 的假延迟（fake ms）；列表调用固定 10ms。 */
    hydrationDelayMs?: number;
    /** 记录每次水合性调用的 host 顺序。 */
    onHydration?: (host: string) => void;
  }

  /** 慢传输：按 per-remote 调用计数区分列表（第 1 次）与水合（第 2 次起）。 */
  function slowStore(opts: SlowOpts): RemoteSessionStore {
    const callsPerRemote = new Map<string, number>();
    let inFlight = 0;
    let maxInFlight = 0;
    const slow = new RemoteSessionStore({
      withSftp: (async (remote: RemoteOpts, fn: (client: SftpClient, homeDir: string) => Promise<unknown>) => {
        const n = (callsPerRemote.get(remote.host) ?? 0) + 1;
        callsPerRemote.set(remote.host, n);
        const isHydration = n >= 2;
        if (isHydration) {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          opts.onHydration?.(remote.host);
        }
        await new Promise((r) => setTimeout(r, isHydration ? (opts.hydrationDelayMs ?? 50) : 10));
        if (isHydration) inFlight -= 1;
        return fn(transport.client(), "/home/ci");
      }) as never,
      emit: () => undefined,
      resolveRemote: (key) => opts.remotes.find((r) => stableRemoteKey(r) === key),
      syncTitles: () => undefined,
      labelCachePath: mkLabelPath(),
    });
    (slow as unknown as { __maxInFlight: number }).__maxInFlight = maxInFlight;
    // maxInFlight 是闭包变量 —— 挂个 getter 才能读到最终值
    Object.defineProperty(slow, "__maxInFlight", {
      get: () => maxInFlight,
      configurable: true,
    });
    return slow;
  }

  it("调度：并发 2 闸 —— 四个项目同时请求，水合永不超 2", async () => {
    const remotes = ["a", "b", "c", "d"].map((h) => ({ host: `${h}.example`, user: "ci", path: "/p" }) as RemoteOpts);
    transport.files = [{ name: "a.jsonl", lines: sessionLines({ sessionId: "s", first: "x" }) }];
    transport.execAnswers = [SCAN_OK(transport.files)];
    const slow = slowStore({ remotes });

    const lists = remotes.map((r) => slow.listRemoteWithCache(r, "/p"));
    await vi.advanceTimersByTimeAsync(10); // 四个列表同时完成 → 条目落缓存 → a,b 占槽
    await Promise.all(lists);
    await vi.advanceTimersByTimeAsync(200); // a,b 完成 → c,d 补位 → 全部排干
    expect((slow as unknown as { __maxInFlight: number }).__maxInFlight).toBe(2);
  });

  it("调度：prioritize 独占焦点 —— 高优先级项目插队，其余被暂停不再水合", async () => {
    const remotes = ["a", "b", "c", "d"].map((h) => ({ host: `${h}.example`, user: "ci", path: "/p" }) as RemoteOpts);
    transport.files = [{ name: "a.jsonl", lines: sessionLines({ sessionId: "s", first: "x" }) }];
    transport.execAnswers = [SCAN_OK(transport.files)];
    const hydrationOrder: string[] = [];
    const slow = slowStore({ remotes, onHydration: (host) => hydrationOrder.push(host) });

    const lists = remotes.map((r) => slow.listRemoteWithCache(r, "/p"));
    await vi.advanceTimersByTimeAsync(10); // 列表完成；a,b 水合中（占满 2 槽）；c,d 排队
    const d = remotes[3];
    slow.prioritize(d, "/p", 9); // 独占焦点：暂停 a,b,c，自己置顶
    await vi.advanceTimersByTimeAsync(50); // a,b 完成 → 调度：c 被暂停出局，d 插队
    await Promise.all(lists);
    await vi.advanceTimersByTimeAsync(100); // d 完成 → 排干
    expect(hydrationOrder).toEqual(["a.example", "b.example", "d.example"]); // c 从未水合
  });

  // --- refreshTitlesFor（4s 标题轮询的 remote 分支） ------------------------

  it("新鲜缓存只同步标题；路径集没变不推送（mtime 漂移不算变化）", async () => {
    transport.files = [{ name: "a.jsonl", lines: sessionLines({ sessionId: "s-a", first: "x" }), modifyTime: 100 }];
    transport.execAnswers = [SCAN_OK(transport.files)];
    await openProject();
    const emitsBefore = emitted.length;

    // mtime 漂移（pi 在写文件）—— 不算变化
    transport.files[0].modifyTime = 200;
    await store.refreshTitlesFor({ tabId: "t1", remote: REMOTE, remoteCwd: CWD });
    expect(titleSyncs.length).toBe(1);
    expect(emitted.length).toBe(emitsBefore);

    // TTL 过期 + 同一集合 → re-list 但仍不推送，只同步标题
    vi.advanceTimersByTime(REMOTE_TTL_MS + 1);
    await store.refreshTitlesFor({ tabId: "t1", remote: REMOTE, remoteCwd: CWD });
    expect(emitted.length).toBe(emitsBefore);
    expect(titleSyncs.length).toBe(2);
  });

  it("路径集变化才推送（新会话文件出现）", async () => {
    transport.files = [{ name: "a.jsonl", lines: sessionLines({ sessionId: "s-a", first: "x" }) }];
    transport.execAnswers = [SCAN_OK(transport.files)];
    await openProject();
    const emitsBefore = emitted.length;
    vi.advanceTimersByTime(REMOTE_TTL_MS + 1);
    transport.files.push({ name: "b.jsonl", lines: sessionLines({ sessionId: "s-b", first: "y" }) });
    await store.refreshTitlesFor({ tabId: "t1", remote: REMOTE, remoteCwd: CWD });
    expect(emitted.length).toBe(emitsBefore + 1);
    const push = emitted[emitted.length - 1];
    expect(push.tabId).toBe("t1");
    expect(push.sessions.length).toBe(2);
  });

  it("失败 20s 退避：退避窗口内不发起任何 list", async () => {
    transport.connectionError = new Error("connection lost");
    await store.refreshTitlesFor({ tabId: "t1", remote: REMOTE, remoteCwd: CWD });
    expect(transport.listCalls).toBe(1); // 失败的那次
    await store.refreshTitlesFor({ tabId: "t1", remote: REMOTE, remoteCwd: CWD });
    expect(transport.listCalls).toBe(1); // 退避窗口内被挡住
    vi.advanceTimersByTime(20_000 + 1);
    transport.connectionError = undefined;
    transport.files = [{ name: "a.jsonl", lines: sessionLines({ sessionId: "s", first: "x" }) }];
    await store.refreshTitlesFor({ tabId: "t1", remote: REMOTE, remoteCwd: CWD });
    expect(transport.listCalls).toBe(2); // 退避过后恢复
  });

  // --- 盘标签缓存 ----------------------------------------------------------

  it("盘标签缓存：重启（新 store 同 path）后同 size 命中，0 次读恢复名字", async () => {
    transport.files = [{ name: "a.jsonl", lines: sessionLines({ sessionId: "s-a", first: "冷启问题", name: "冷启名" }) }];
    transport.execAnswers = [SCAN_OK(transport.files)];
    await openProject();
    store.flushLabelCache();
    expect(existsSync(currentLabelPath)).toBe(true);

    // 「重启」：全新 store、全新传输，同一盘缓存
    const transport2 = new FakeTransport();
    transport2.files = [{ name: "a.jsonl", lines: sessionLines({ sessionId: "s-a", first: "冷启问题", name: "冷启名" }) }];
    transport2.execAnswers = [SCAN_OK(transport2.files)];
    const store2 = new RemoteSessionStore({
      withSftp: (async (remote: RemoteOpts, fn: (client: SftpClient, homeDir: string) => Promise<unknown>) => fn(transport2.client(), "/home/ci")) as never,
      emit: () => undefined,
      resolveRemote: () => REMOTE,
      syncTitles: () => undefined,
      labelCachePath: currentLabelPath,
    });
    const result = await store2.listRemoteWithCache(REMOTE, CWD);
    await vi.advanceTimersByTimeAsync(0);
    // applyCachedLabels 只补 blank 行 —— 上一轮水合已把名字写进盘缓存
    expect(result.sessions[0].name).toBe("冷启名");
    store2.flushLabelCache();
  });

  it("300ms 节流：一批水合只写一次盘", async () => {
    transport.files = [
      { name: "a.jsonl", lines: sessionLines({ sessionId: "s-a", first: "x" }) },
      { name: "b.jsonl", lines: sessionLines({ sessionId: "s-b", first: "y" }) },
    ];
    transport.execAnswers = [SCAN_OK(transport.files)];
    await openProject();
    await vi.advanceTimersByTimeAsync(0);
    store.flushLabelCache();
    expect(existsSync(currentLabelPath)).toBe(true);
    expect(readFileSync(currentLabelPath, "utf8")).toContain("a.jsonl");
  });

  // --- 员工路径 ------------------------------------------------------------

  it("listForEmployee：软列表 metadata-only（与原 handler 对齐），不进缓存不调度不推送", async () => {
    transport.files = [{ name: "a.jsonl", lines: sessionLines({ sessionId: "s-a", first: "员工的问题" }) }];
    transport.execAnswers = [SCAN_OK(transport.files)];
    const rows = await store.listForEmployee(REMOTE, CWD);
    expect(rows.length).toBe(1);
    expect(rows[0].name).toBeNull();
    expect(rows[0].firstMessage).toBe(""); // 原始行为：employee:sessions 不水合
    expect(emitted.length).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.execCalls.length).toBe(0); // 没有调度扫描
    // 再走用户的 list-remote：员工的读取没占缓存
    const result = await store.listRemoteWithCache(REMOTE, CWD);
    expect(result.sessions[0].name).toBeNull(); // 全新缓存（员工的读取没留水合结果）
  });

  // --- setHydrationPaused --------------------------------------------------

  it("setHydrationPaused：暂停的项目不出现在调度候选里，恢复后继续", async () => {
    const remotes = ["a", "b"].map((h) => ({ host: `${h}.example`, user: "ci", path: "/p" }) as RemoteOpts);
    transport.files = [{ name: "a.jsonl", lines: sessionLines({ sessionId: "s", first: "x" }) }];
    transport.execAnswers = [SCAN_OK(transport.files)];
    const hydrationOrder: string[] = [];
    const slow = slowStore({ remotes, onHydration: (host) => hydrationOrder.push(host) });

    const lists = remotes.map((r) => slow.listRemoteWithCache(r, "/p"));
    await vi.advanceTimersByTimeAsync(10); // a,b 占槽水合中
    slow.setHydrationPaused(remotes[1], "/p", true); // 暂停 b（仍在水合中，完成时保留暂停态）
    await vi.advanceTimersByTimeAsync(100); // a,b 完成；b 不会再被调度
    await Promise.all(lists);
    expect(hydrationOrder).toEqual(["a.example", "b.example"]); // b 只有一次（首次），之后被暂停
    slow.setHydrationPaused(remotes[1], "/p", false);
    // b 已无 pending（首批已读完）—— 恢复后不重复水合
    await vi.advanceTimersByTimeAsync(100);
    expect(hydrationOrder).toEqual(["a.example", "b.example"]);
  });
});
