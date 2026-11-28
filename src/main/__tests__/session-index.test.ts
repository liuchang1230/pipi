// SessionIndex tests — the interface is the test surface.
//
// Both backend adapters (local fs, WSL distro) are exercised through the same
// seam: cached / refresh / startPolling / onAnyChange / dropFile. The
// WSL adapter is tested with an injected home resolver + path mapper (a temp
// dir), so no wsl.exe spawn and no \\wsl$ UNC is involved.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { appendFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionIndex, localTarget, wslTarget, targetKey } from "../session-index";
import { encodeCwd, parseSessionFile } from "../session-list";
import { sameSessionPaths } from "../../shared/session-paths";

let root: string;
let agentDir: string;
let wslRoot: string; // stands in for \\wsl$\<distro> in tests

function sessionLine(type: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, ...extra });
}

/** Create a fake session JSONL. Returns the file path. */
function seedSession(dir: string, name: string, opts: { messages?: number; first?: string; name?: string } = {}): string {
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [sessionLine("session", { id: `sess-${name}` })];
  if (opts.name) lines.push(sessionLine("session_info", { name: opts.name }));
  const msgs = opts.messages ?? 1;
  for (let i = 0; i < msgs; i++) {
    lines.push(sessionLine("message", { message: { role: i === 0 ? "user" : "assistant", content: i === 0 ? (opts.first ?? `hello ${name}`) : "hi" } }));
  }
  const p = join(dir, `${name}.jsonl`);
  writeFileSync(p, lines.join("\n") + "\n", "utf8");
  return p;
}

/** The distro's per-cwd session dir inside the fake WSL root. Mirrors the
 *  module's layout: mapper(distro, home) + .pi/agent/sessions/<enc>. */
const wslDirFor = (linuxCwd: string) => join(wslRoot, "home", "tester", ".pi", "agent", "sessions", encodeCwd(linuxCwd));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-index-"));
  agentDir = join(root, "agent");
  wslRoot = join(root, "wsl-home");
  mkdirSync(agentDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeIndex(): SessionIndex {
  const idx = new SessionIndex();
  idx.setAgentDir(agentDir);
  idx.setWslHomeResolver(async () => "/home/tester");
  // 新契约（员工 agentDir 变体）：mapper 收到的是「会话根」的 Linux 路径
  // （宿主 = <home>/.pi/agent，员工 = agentDir），做忠实的 POSIX→Windows 映射。
  idx.setWslPathMapperForTests((_distro, home) => join(wslRoot, ...home.replace(/^\//, "").split("/")));
  return idx;
}

describe("local target", () => {
  it("refresh lists sessions of the encoded cwd dir (most recent first)", async () => {
    const idx = makeIndex();
    const cwd = "D:/work/proj";
    const dir = join(agentDir, "sessions", encodeCwd(cwd));
    const old = seedSession(dir, "old", { messages: 2, first: "first msg" });
    seedSession(dir, "new", { messages: 1, first: "second msg" });
    const past = new Date(Date.now() - 100_000);
    utimesSync(old, past, past);

    const list = await idx.refresh(localTarget(), cwd);
    expect(list).toHaveLength(2);
    expect(list[0].firstMessage).toBe("second msg");
    expect(list[1].firstMessage).toBe("first msg");
    expect(list[1].messageCount).toBe(2);
    expect(list[1].sessionId).toBe("sess-old");
  });

  it("cached returns undefined when absent/stale, then the list inside the TTL", async () => {
    const idx = makeIndex();
    const cwd = "D:/work/proj";
    expect(idx.cached(localTarget(), cwd)).toBeUndefined();
    await idx.refresh(localTarget(), cwd);
    expect(idx.cached(localTarget(), cwd)).toEqual([]);
    seedSession(join(agentDir, "sessions", encodeCwd(cwd)), "a");
    // Still cached (fresh) — the seeded file is invisible until refresh.
    expect(idx.cached(localTarget(), cwd)).toEqual([]);
    await idx.refresh(localTarget(), cwd);
    expect(idx.cached(localTarget(), cwd)).toHaveLength(1);
  });

  it("cached expires after the TTL (8s) and returns undefined", async () => {
    vi.useFakeTimers();
    try {
      const idx = makeIndex();
      const cwd = "D:/work/proj";
      seedSession(join(agentDir, "sessions", encodeCwd(cwd)), "a");
      await idx.refresh(localTarget(), cwd);
      expect(idx.cached(localTarget(), cwd)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(8001);
      expect(idx.cached(localTarget(), cwd)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("concurrent refreshes of the same (target, cwd) share one in-flight parse", async () => {
    const idx = makeIndex();
    const cwd = "D:/work/proj";
    seedSession(join(agentDir, "sessions", encodeCwd(cwd)), "a");
    const spy = vi.spyOn(idx as any, "doRefresh");
    const [r1, r2] = await Promise.all([idx.refresh(localTarget(), cwd), idx.refresh(localTarget(), cwd)]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(r1).toBe(r2);
  });

  it("missing dir yields an empty list without throwing", async () => {
    const idx = makeIndex();
    const list = await idx.refresh(localTarget(), "D:/does/not/exist");
    expect(list).toEqual([]);
  });

  it("refresh reuses parsed entries for unchanged files (snapshot incremental)", async () => {
    const idx = makeIndex();
    const cwd = "D:/work/proj";
    const dir = join(agentDir, "sessions", encodeCwd(cwd));
    seedSession(dir, "a", { messages: 3, first: "aaa" });
    const first = await idx.refresh(localTarget(), cwd);
    const before = first[0];
    // Re-refresh WITHOUT modification: the entry object must be reused.
    const second = await idx.refresh(localTarget(), cwd);
    expect(second[0]).toBe(before); // same reference → reused from cache
  });

  it("一次追加只读新那段：计数与名字都跟上（不是整份重读）", async () => {
    const NL = String.fromCharCode(10);
    const idx = makeIndex();
    const cwd = "D:/work/proj";
    const dir = join(agentDir, "sessions", encodeCwd(cwd));
    const file = seedSession(dir, "a", { messages: 2, first: "第一问" });
    const before = (await idx.refresh(localTarget(), cwd))[0]!;
    expect(before.messageCount).toBe(2);
    expect(before.name).toBeNull();

    // pi 追加两条 + 一条改名（append-only，真实形状）。
    appendFileSync(
      file,
      [
        sessionLine("message", { message: { role: "assistant", content: "答" } }),
        sessionLine("session_info", { name: "改名之后" }),
        sessionLine("message", { message: { role: "user", content: "第三问" } }),
      ].join(NL) + NL,
      "utf8",
    );
    const after = (await idx.refresh(localTarget(), cwd))[0]!;
    expect(after.messageCount).toBe(4);
    expect(after.name).toBe("改名之后");
    expect(after.firstMessage).toBe(before.firstMessage);
    // 与「整份解析这份文件」的结论一致 —— 增量不得引入第二个真相。
    const whole = parseSessionFile(file)!;
    expect({ ...after, mtime: 0, size: 0 }).toEqual({ ...whole, mtime: 0, size: 0 });
  });

  it("文件被截断/替换时从头重来（不把旧计数带过来）", async () => {
    const NL = String.fromCharCode(10);
    const idx = makeIndex();
    const cwd = "D:/work/proj";
    const dir = join(agentDir, "sessions", encodeCwd(cwd));
    const file = seedSession(dir, "a", { messages: 5, first: "旧的" });
    expect((await idx.refresh(localTarget(), cwd))[0]!.messageCount).toBe(5);

    // 换成一份更短的文件（写进同一个路径）：size < 已解析字节 → 必须整份重来。
    writeFileSync(
      file,
      [
        sessionLine("session", { id: "sess-a" }),
        sessionLine("message", { message: { role: "user", content: "新的" } }),
      ].join(NL) + NL,
      "utf8",
    );
    const after = (await idx.refresh(localTarget(), cwd))[0]!;
    expect(after.messageCount).toBe(1);
    expect(after.firstMessage).toBe("新的");
    expect(parseSessionFile(file)!.messageCount).toBe(1);
  });

  it("dropFile 只剔那一行：删一个会话不该让整份列表作废", async () => {
    // 契约（2026-11-05 修）：删一行只改一行 —— 同目录其他会话的缓存与解析状态都留着。
    // 旧实现（invalidateFile）整目录丢弃，远程侧还会把 hydratedCount 归零，于是删一个
    // 会话 = 所有会话重新水合。
    const idx = makeIndex();
    const cwd = "D:/work/proj";
    const dir = join(agentDir, "sessions", encodeCwd(cwd));
    seedSession(dir, "a", { messages: 2 });
    seedSession(dir, "b", { messages: 3 });
    seedSession(dir, "c", { messages: 4 });
    const before = await idx.refresh(localTarget(), cwd);
    const keepB = before.find((e) => e.path.endsWith("b.jsonl"))!;
    const keepC = before.find((e) => e.path.endsWith("c.jsonl"))!;

    rmSync(join(dir, "a.jsonl"));
    idx.dropFile(join(dir, "a.jsonl"));

    const after = idx.cached(localTarget(), cwd);
    expect(after).toHaveLength(2);
    // 被删的那行不复活，其余行**还是同一个对象**（没有重新解析）。
    expect(after?.find((e) => e.path.endsWith("a.jsonl"))).toBeUndefined();
    expect(after?.find((e) => e.path.endsWith("b.jsonl"))).toBe(keepB);
    expect(after?.find((e) => e.path.endsWith("c.jsonl"))).toBe(keepC);
    // 下一次 refresh 也不会把它带回来（文件确实没了）。
    const again = await idx.refresh(localTarget(), cwd);
    expect(again).toHaveLength(2);
  });

  it("dropFile ignores paths without a sessions segment", () => {
    const idx = makeIndex();
    // Must not throw and must not disturb other caches.
    idx.dropFile("D:/some/random/path/file.jsonl");
  });

  it("setAgentDir clears only local caches", async () => {
    const idx = makeIndex();
    const cwd = "D:/work/proj";
    seedSession(join(agentDir, "sessions", encodeCwd(cwd)), "a");
    await idx.refresh(localTarget(), cwd);
    seedSession(wslDirFor("/home/tester/proj"), "w");
    await idx.refresh(wslTarget("u"), "/home/tester/proj");
    expect(idx.cached(localTarget(), cwd)).toHaveLength(1);
    expect(idx.cached(wslTarget("u"), "/home/tester/proj")).toHaveLength(1);

    idx.setAgentDir(join(root, "other-agent"));
    expect(idx.cached(localTarget(), cwd)).toBeUndefined();
    // WSL cache untouched (independent of agentDir).
    expect(idx.cached(wslTarget("u"), "/home/tester/proj")).toHaveLength(1);
  });
});

describe("wsl target", () => {
  it("refresh lists sessions from the distro session dir (via injected mapper)", async () => {
    const idx = makeIndex();
    const cwd = "/home/tester/proj";
    seedSession(wslDirFor(cwd), "s1", { messages: 1, first: "wsl hello", name: "My WSL session" });
    const list = await idx.refresh(wslTarget("ubuntu"), cwd);
    expect(list).toHaveLength(1);
    expect(list[0].firstMessage).toBe("wsl hello");
    expect(list[0].name).toBe("My WSL session");
    // UNC-free: paths point into the injected root.
    expect(list[0].path.startsWith(wslRoot)).toBe(true);
  });

  it("~ cwds resolve against the injected home", async () => {
    const idx = makeIndex();
    seedSession(wslDirFor("/home/tester"), "home-sess");
    const list = await idx.refresh(wslTarget("ubuntu"), "~");
    expect(list).toHaveLength(1);
    expect(list[0].sessionId).toBe("sess-home-sess");
  });

  it("two distros with the same cwd never collide (target-aware cache key)", async () => {
    const idx = makeIndex();
    const cwd = "/home/tester/proj";
    seedSession(wslDirFor(cwd), "from-u", { first: "distro u" });
    const otherRoot = join(root, "wsl-home-2");
    idx.setWslPathMapperForTests((distro, home) =>
      distro === "u"
        ? join(wslRoot, ...home.replace(/^\//, "").split("/"))
        : join(otherRoot, ...home.replace(/^\//, "").split("/")),
    );
    seedSession(join(otherRoot, "home", "tester", ".pi", "agent", "sessions", encodeCwd(cwd)), "from-deb", { first: "distro deb" });

    const u = await idx.refresh(wslTarget("u"), cwd);
    const deb = await idx.refresh(wslTarget("debian"), cwd);
    expect(u).toHaveLength(1);
    expect(deb).toHaveLength(1);
    expect(u[0].sessionId).not.toBe(deb[0].sessionId);
    expect(targetKey(wslTarget("u"))).not.toBe(targetKey(wslTarget("debian")));
  });

  it("dropFile 接受正斜杠形状的路径（缓存里是反斜杠也认）", async () => {
    const idx = makeIndex();
    const cwd = "/home/tester/proj";
    seedSession(wslDirFor(cwd), "a");
    seedSession(wslDirFor(cwd), "b");
    await idx.refresh(wslTarget("ubuntu"), cwd);
    expect(idx.cached(wslTarget("ubuntu"), cwd)).toHaveLength(2);
    // 生产里 WSL / UNC 路径的写法出现过三种（反斜杠、正斜杠、UNC）：比较前统一。
    const real = join(wslDirFor(cwd), "a.jsonl");
    idx.dropFile(real.replace(/\\/g, "/"));
    const left = idx.cached(wslTarget("ubuntu"), cwd) ?? [];
    expect(left).toHaveLength(1);
    expect(left[0]!.path.endsWith("b.jsonl")).toBe(true);
  });

  it("dropFile 不误伤另一个目标里同名编码的目录", async () => {
    // 归属靠**目录**（缓存那一行自己的路径），不靠从 enc 反推 cwd —— 于是两个目标
    // 即使编码出同一个段名，也各管各的。
    const idx = makeIndex();
    const cwd = "/home/tester/proj";
    const wslDir = wslDirFor(cwd);
    const localDir = join(agentDir, "sessions", encodeCwd(cwd));
    seedSession(wslDir, "a");
    seedSession(localDir, "a");
    await idx.refresh(wslTarget("ubuntu"), cwd);
    await idx.refresh(localTarget(), cwd);

    idx.dropFile(join(localDir, "a.jsonl"));
    expect(idx.cached(localTarget(), cwd)).toEqual([]);
    expect(idx.cached(wslTarget("ubuntu"), cwd)).toHaveLength(1);
  });

  it("unresolvable home keeps the previous list", async () => {
    const idx = makeIndex();
    const cwd = "/home/tester/proj";
    seedSession(wslDirFor(cwd), "a");
    // First refresh with a broken resolver → empty (nothing cached yet).
    idx.setWslHomeResolver(async () => {
      throw new Error("wsl.exe timeout");
    });
    expect(await idx.refresh(wslTarget("ubuntu"), cwd)).toEqual([]);
    // Now a working resolver seeds the cache…
    idx.setWslHomeResolver(async () => "/home/tester");
    await idx.refresh(wslTarget("ubuntu"), cwd);
    // …and a later failure must KEEP the previous list, not clear it.
    idx.setWslHomeResolver(async () => {
      throw new Error("down");
    });
    const kept = await idx.refresh(wslTarget("ubuntu"), cwd);
    expect(kept).toHaveLength(1);
  });
});

describe("change emission", () => {
  it("onAnyChange fires with (target, cwd, sessions) on real changes only", async () => {
    const idx = makeIndex();
    const cwd = "D:/work/proj";
    const dir = join(agentDir, "sessions", encodeCwd(cwd));
    const seen: Array<{ target: string; cwd: string; n: number }> = [];
    idx.onAnyChange((target, c, sessions) => seen.push({ target: targetKey(target), cwd: c, n: sessions.length }));

    // First refresh of a MISSING dir: lists=[] and prev=undefined → emitted
    // once (the sidebar must learn the empty list).
    await idx.refresh(localTarget(), cwd);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ target: "local", cwd, n: 0 });

    // No-op refresh: no emission.
    await idx.refresh(localTarget(), cwd);
    expect(seen).toHaveLength(1);

    // Seeded file → emission with the new list.
    seedSession(dir, "a", { first: "hi" });
    await idx.refresh(localTarget(), cwd);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual({ target: "local", cwd, n: 1 });
  });

  it("wsl changes carry the wsl target to onAnyChange", async () => {
    const idx = makeIndex();
    const seen: string[] = [];
    idx.onAnyChange((target) => seen.push(targetKey(target)));
    seedSession(wslDirFor("/home/tester/proj"), "w");
    await idx.refresh(wslTarget("ubuntu"), "/home/tester/proj");
    expect(seen).toEqual([targetKey(wslTarget("ubuntu"))]);
  });

  it("targeted onChange receives only its (target, cwd)", async () => {
    const idx = makeIndex();
    const cwd = "D:/work/proj";
    let localCalls = 0;
    idx.onChange(localTarget(), cwd, () => localCalls++);
    seedSession(join(agentDir, "sessions", encodeCwd(cwd)), "a");
    await idx.refresh(localTarget(), cwd);
    seedSession(wslDirFor("/home/tester/proj"), "w");
    await idx.refresh(wslTarget("u"), "/home/tester/proj");
    expect(localCalls).toBe(1);
  });

  it("startPolling polls the given (target, cwd); stopPolling stops", async () => {
    vi.useFakeTimers();
    try {
      const idx = makeIndex();
      const refreshSpy = vi.spyOn(idx, "refresh");
      idx.startPolling(localTarget(), "D:/work/proj");
      expect(idx.getPolledScope()).toEqual({ target: localTarget(), cwd: "D:/work/proj" });
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(8000);
      expect(refreshSpy.mock.calls.length).toBeGreaterThanOrEqual(3);

      idx.stopPolling();
      expect(idx.getPolledScope()).toBeNull();
      const callsAfterStop = refreshSpy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(8000);
      expect(refreshSpy.mock.calls.length).toBe(callsAfterStop);
    } finally {
      vi.useRealTimers();
    }
  });

  it("startPolling switches scope when called again", async () => {
    vi.useFakeTimers();
    try {
      const idx = makeIndex();
      idx.startPolling(localTarget(), "D:/a");
      idx.startPolling(wslTarget("u"), "/home/tester/b");
      expect(idx.getPolledScope()).toEqual({ target: wslTarget("u"), cwd: "/home/tester/b" });
      idx.stopPolling();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sameSessionPaths (shared consumer helper)", () => {
  const e = (path: string, mtime = 1): any => ({ path, mtime, sessionId: "", size: 0, messageCount: 0, firstMessage: "", name: null });

  it("ignores mtime drift, detects file-set changes", () => {
    const a = [e("p://a", 1), e("p://b", 2)];
    expect(sameSessionPaths(a, [e("p://a", 99), e("p://b", 98)])).toBe(true);
    expect(sameSessionPaths(a, [e("p://a", 1)])).toBe(false);
    expect(sameSessionPaths(a, [e("p://a", 1), e("p://c", 2)])).toBe(false);
    expect(sameSessionPaths([], [])).toBe(true);
  });
});
