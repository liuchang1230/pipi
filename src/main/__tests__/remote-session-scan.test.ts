/**
 * remote-session-scan —— 服务器端单遍扫描，替代「grep 名字 + SFTP 下载头 128 KiB」。
 *
 * 主轴是**差分**：同一批文件，扫描得出的条目必须与本机整份解析（`parseSessionText`）
 * 在名字 / 首条消息 / sessionId 上逐字相等，条数等于整文件真实条数。最后一组在真实
 * `bash + awk` 上跑命令（本机有 bash 才跑），并拿本机 `~/.pi/agent/sessions` 里的真会话
 * 做同一个差分 —— 那是「pi 实际写出来的形状」，不是我们以为的形状。
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSessionText } from "../session-list";
import { entryFromScan, parseSessionScan, sessionScanCommand, SCAN_MAX_LINE_BYTES } from "../remote-session-scan";

const bashOk = spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8" }).stdout?.trim() === "ok";
const NL = String.fromCharCode(10);
const line = (o: unknown) => JSON.stringify(o);

function runScan(dir: string, files: string[]): string {
  const res = spawnSync("bash", ["-c", sessionScanCommand(dir.replace(/\\/g, "/"), files)], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  expect(res.status).toBe(0);
  return res.stdout;
}

/** 扫描结果与整份解析逐字段比较（条数按「整文件真实条数」比）。 */
function expectEquivalent(dir: string, file: string, rec: ReturnType<typeof parseSessionScan> extends Map<string, infer R> ? R : never) {
  const full = join(dir, file);
  const st = statSync(full);
  const whole = parseSessionText(readFileSync(full, "utf8"), full, { mtime: st.mtimeMs, size: st.size })!;
  const scanned = entryFromScan(full, rec, { mtime: st.mtimeMs, size: st.size })!;
  expect(scanned).not.toBeNull();
  expect({ name: scanned.name, firstMessage: scanned.firstMessage, sessionId: scanned.sessionId, messageCount: scanned.messageCount }).toEqual({
    name: whole.name,
    firstMessage: whole.firstMessage,
    sessionId: whole.sessionId,
    messageCount: whole.messageCount,
  });
}

describe("parseSessionScan", () => {
  it("只接受以 E 收尾的完整记录（半截记录丢弃）", () => {
    const out = ["F\ta.jsonl\t3", 'H\t{"type":"session","id":"s"}', "E", "F\tb.jsonl\t9", 'U\t{"x":1}'].join(NL);
    const map = parseSessionScan(out);
    expect([...map.keys()]).toEqual(["a.jsonl"]);
    expect(map.get("a.jsonl")).toEqual({ count: 3, header: '{"type":"session","id":"s"}' });
  });

  it("B 标记的记录 → entryFromScan 返回 null（交给 SFTP 兜底，不当空会话）", () => {
    const map = parseSessionScan(["F\tbig.jsonl\t5", "B", "E"].join(NL));
    expect(map.get("big.jsonl")?.big).toBe(true);
    expect(entryFromScan("/x/big.jsonl", map.get("big.jsonl")!, { mtime: 0, size: 1 })).toBeNull();
  });
});

describe.skipIf(!bashOk)("sessionScanCommand 在真实 bash + awk 上", () => {
  it("合成会话：名字（最后一条赢）/ 首条（跳过纯图片）/ 条数 / sessionId 与整份解析一致", () => {
    const dir = mkdtempSync(join(tmpdir(), "scan-"));
    try {
      const a = [
        line({ type: "session", id: "sess-a", version: 3, cwd: "/w" }),
        line({ type: "message", id: "1", message: { role: "user", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] } }),
        line({ type: "message", id: "2", message: { role: "user", content: [{ type: "text", text: "真正的第一句：带 \"引号\" 和 \\ 反斜杠" }] } }),
        line({ type: "message", id: "3", message: { role: "assistant", content: "ok" } }),
        line({ type: "session_info", id: "4", name: "第一次改名" }),
        line({ type: "message", id: "5", message: { role: "user", content: "后面的问题" } }),
        line({ type: "session_info", id: "6", name: "最后的名字" }),
      ].join(NL) + NL;
      const b = [line({ type: "session", id: "sess-b" }), line({ type: "message", id: "1", message: { role: "user", content: "直接字符串" } })].join(NL) + NL;
      const empty = line({ type: "session", id: "sess-e" }) + NL;
      writeFileSync(join(dir, "a.jsonl"), a);
      writeFileSync(join(dir, "b.jsonl"), b);
      writeFileSync(join(dir, "e.jsonl"), empty);
      const map = parseSessionScan(runScan(dir, ["a.jsonl", "b.jsonl", "e.jsonl"]));
      expect(map.size).toBe(3);
      for (const f of ["a.jsonl", "b.jsonl", "e.jsonl"]) expectEquivalent(dir, f, map.get(f)!);
      expect(entryFromScan(join(dir, "a.jsonl"), map.get("a.jsonl")!, { mtime: 0, size: 1 })!.name).toBe("最后的名字");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("首条消息行超过上限 → 标 B（不回传巨型行）", () => {
    const dir = mkdtempSync(join(tmpdir(), "scan-"));
    try {
      const huge = "x".repeat(SCAN_MAX_LINE_BYTES + 10);
      writeFileSync(join(dir, "h.jsonl"), [line({ type: "session", id: "h" }), line({ type: "message", message: { role: "user", content: huge } })].join(NL) + NL);
      const out = runScan(dir, ["h.jsonl"]);
      expect(out.length).toBeLessThan(2000);
      expect(parseSessionScan(out).get("h.jsonl")?.big).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("读不了的目录 → 非零退出（调用方整体退回 SFTP，不当成「全是空会话」）", () => {
    const res = spawnSync("bash", ["-c", sessionScanCommand("/definitely/not/here", ["a.jsonl"])], { encoding: "utf8" });
    expect(res.status).toBe(3);
  });

  it("缺席的文件不产生记录（不会被当成空会话）", () => {
    const dir = mkdtempSync(join(tmpdir(), "scan-"));
    try {
      writeFileSync(join(dir, "ok.jsonl"), line({ type: "session", id: "s" }) + NL);
      const map = parseSessionScan(runScan(dir, ["ok.jsonl", "missing.jsonl"]));
      expect([...map.keys()]).toEqual(["ok.jsonl"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 真会话差分：pi 实际写出来的形状（取本机最多 12 个、每个 ≤ 20MB，避免测试太慢）。
  const root = join(homedir(), ".pi", "agent", "sessions");
  let realDir: string | null = null;
  let realFiles: string[] = [];
  try {
    for (const d of readdirSync(root)) {
      const files = readdirSync(join(root, d)).filter((f) => f.endsWith(".jsonl") && statSync(join(root, d, f)).size < 20_000_000);
      if (files.length >= 3) {
        realDir = join(root, d);
        realFiles = files.slice(0, 12);
        break;
      }
    }
  } catch {
    realDir = null;
  }
  it.skipIf(!realDir)("真会话：扫描与整份解析逐字段一致", () => {
    const map = parseSessionScan(runScan(realDir!, realFiles));
    let compared = 0;
    for (const f of realFiles) {
      const rec = map.get(f);
      expect(rec, `scan missing ${f}`).toBeDefined();
      if (rec!.big) continue; // 巨型首条行走 SFTP 兜底，不在此比
      expectEquivalent(realDir!, f, rec!);
      compared += 1;
    }
    expect(compared).toBeGreaterThan(0);
  }, 60_000);
});
