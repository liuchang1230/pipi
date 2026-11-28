/**
 * session-parse-incremental — 会话文件的解析状态机（`SessionParse`）。
 *
 * 这里是 SessionIndex 4s 轮询变便宜的根据：**整份读与「只读新追加的那一段」必须给出同一个
 * 结论**。所以这些用例的主轴是「差分」：同一个文件内容，按任意字节切片喂进去，结果必须
 * 与整份解析逐字段相等。
 *
 * 三处容易错的地方，各自有余量：
 *   1. **块边界切在多字节字符中间**（UTF-8）：逐块 `toString()` 会把它变成乱码，而
 *      `name` / `firstMessage` 正是会出现在侧栏上的字段 —— 所以逐字节喂的用例最狠。
 *   2. **块边界切在一行的中间**：半行必须留在 `pending`，绝不能当成一行解析（半行
 *      `JSON.parse` 一定失败，丢的那条消息就再也不会被计入）。
 *   3. **名字是「最后一条赢」**（2026-10-20 那条硬规则：改名 = 追加 `session_info`）：
 *      增量读者必须读到追加的那条，而不是只认开头那段。
 */
import { describe, expect, it } from "vitest";
import {
  MAX_PENDING_LINE_BYTES,
  createSessionParse,
  feedSessionBytes,
  feedSessionText,
  parseSessionText,
  sessionParseEntry,
  type SessionEntry,
} from "../session-list";

const line = (o: unknown) => JSON.stringify(o);
const sessionLine = (id: string) => line({ type: "session", id });
const userLine = (i: number, body = `消息 ${i} — 中文正文与 emoji 🙂`) =>
  line({ type: "message", message: { role: "user", content: body } });
const assistantLine = (i: number) =>
  line({ type: "message", message: { role: "assistant", content: `回复 ${i}` } });
const infoLine = (name: string) => line({ type: "session_info", name });

function asFile(lines: string[]): string {
  return lines.join("\n") + "\n";
}

const META = { mtime: 1_700_000_000_000, size: 0 };

/** 按给定的块大小序列把字节喂完（大小会循环使用）。 */
function parseInChunks(content: string, sizes: number[]): SessionEntry {
  const buf = Buffer.from(content, "utf8");
  const state = createSessionParse();
  let at = 0;
  let k = 0;
  while (at < buf.length) {
    const want = sizes[k++ % sizes.length]!;
    const end = Math.min(buf.length, at + want);
    feedSessionBytes(state, buf.subarray(at, end));
    at = end;
  }
  return sessionParseEntry(state, "s.jsonl", { ...META, size: buf.length });
}

const whole = (content: string): SessionEntry =>
  parseSessionText(content, "s.jsonl", { ...META, size: Buffer.byteLength(content, "utf8") })!;

describe("差分：增量与整份解析必须逐字段相等", () => {
  const content = asFile([
    sessionLine("sess-1"),
    userLine(0),
    assistantLine(0),
    userLine(1, "第二问：把一个多字节字符切在两块之间会怎样？"),
    assistantLine(1),
    infoLine("被改过的名字"),
    userLine(2),
  ]);

  it("逐字节喂（每个多字节字符都被切开）", () => {
    expect(parseInChunks(content, [1])).toEqual(whole(content));
  });

  it("质数块大小（每块都落在一行的中间）", () => {
    expect(parseInChunks(content, [7])).toEqual(whole(content));
  });

  it("大小不一的块（3 / 11 / 1 / 4096）", () => {
    expect(parseInChunks(content, [3, 11, 1, 4096])).toEqual(whole(content));
  });

  it("整块一次喂 = 整份解析", () => {
    expect(parseInChunks(content, [content.length])).toEqual(whole(content));
  });

  it("空文件与只有空白行的文件", () => {
    for (const c of ["", "\n\n  \n"]) {
      expect(parseInChunks(c, [1])).toEqual(whole(c));
    }
  });

  it("坏行（半条 JSON）被跳过，与整份解析一致", () => {
    const broken = asFile([sessionLine("s"), userLine(0), '{"type":"message","message":', userLine(1)]);
    expect(parseInChunks(broken, [5])).toEqual(whole(broken));
    expect(parseInChunks(broken, [5]).messageCount).toBe(2);
  });
});

describe("追加：只读新的一段，结论仍是「整份读到的那个」", () => {
  it("追加两条消息后，计数、首条、名字都与整份解析一致", () => {
    const head = asFile([sessionLine("sess-1"), userLine(0), assistantLine(0)]);
    const tail = asFile([userLine(1), infoLine("改名之后"), assistantLine(1)]);
    const buf = Buffer.from(head, "utf8");

    const state = createSessionParse();
    feedSessionBytes(state, buf);
    const before = sessionParseEntry(state, "s.jsonl", { ...META, size: buf.length });
    expect(before.messageCount).toBe(2);
    expect(before.name).toBeNull();
    expect(before.firstMessage).toContain("消息 0");

    const more = Buffer.from(tail, "utf8");
    feedSessionBytes(state, more);
    const after = sessionParseEntry(state, "s.jsonl", { ...META, size: buf.length + more.length });

    expect(after.messageCount).toBe(4);
    expect(after.name).toBe("改名之后");
    // 首条用户消息永远是文件里第一条 —— 追加不能把它换掉。
    expect(after.firstMessage).toBe(before.firstMessage);
    expect(after).toEqual(whole(head + tail));
  });

  it("名字是「最后一条赢」：追加的第二条 session_info 覆盖第一条", () => {
    const state = createSessionParse();
    feedSessionBytes(state, Buffer.from(asFile([sessionLine("s"), infoLine("第一次"), userLine(0)])));
    expect(sessionParseEntry(state, "s.jsonl").name).toBe("第一次");
    feedSessionBytes(state, Buffer.from(asFile([infoLine("第二次")])));
    expect(sessionParseEntry(state, "s.jsonl").name).toBe("第二次");
  });

  it("名字条目离 EOF 很远也必须读到（它不是窗口读者）", () => {
    // 2026-10-20 的现场：改名条目后面又写了 3.7MB 对话，首尾窗口读者永远看不到它。
    const head = [sessionLine("s"), infoLine("真名"), userLine(0)];
    for (let i = 0; i < 4000; i++) head.push(assistantLine(i));
    const content = asFile(head);
    const state = createSessionParse();
    feedSessionBytes(state, Buffer.from(content, "utf8"));
    const entry = sessionParseEntry(state, "s.jsonl");
    expect(entry.name).toBe("真名");
    expect(entry.messageCount).toBe(4001);
  });
});

describe("半个行：不完整的最后一行留在 pending，绝不当成一行解析", () => {
  it("没有结尾换行的文件：那条消息先不计，补上换行才计", () => {
    const complete = asFile([sessionLine("s"), userLine(0)]);
    const withoutNewline = complete.slice(0, -1); // 截掉最后那个换行

    const state = createSessionParse();
    const bytes = Buffer.from(withoutNewline, "utf8");
    feedSessionBytes(state, bytes);
    // 半个行没被吃掉：字节算 consumedBytes，文本留在 pending。
    expect(state.consumedBytes).toBe(bytes.length);
    expect(state.pending.length).toBeGreaterThan(0);
    expect(sessionParseEntry(state, "s.jsonl").messageCount).toBe(0);

    // 下一次轮询把「换行 + 下一条」读回来：两条都进去。
    feedSessionBytes(state, Buffer.from("\n" + userLine(1) + "\n", "utf8"));
    expect(sessionParseEntry(state, "s.jsonl").messageCount).toBe(2);
    expect(state.pending).toBe("");
  });

  it("粘在行中间的分号（`final` 才收尾）：整份解析用 final，增量不用", () => {
    const state = createSessionParse();
    feedSessionText(state, '{"type":"session","id":"x"}\n{"type":"sess', { final: false });
    expect(sessionParseEntry(state, "s.jsonl").sessionId).toBe("x");
    feedSessionText(state, 'ion","id":"y"}\n', { final: false });
    expect(sessionParseEntry(state, "s.jsonl").sessionId).toBe("y");
  });
});

describe("不可信的输入：broken 而不是无限等换行", () => {
  it("一行超过上限时把状态标记为不可信（调用方据此整份重来）", () => {
    const state = createSessionParse();
    feedSessionText(state, "x".repeat(MAX_PENDING_LINE_BYTES + 1));
    expect(state.broken).toBe(true);
    // 之后喂什么都不要：caller 会 new 一个。
    feedSessionText(state, '{"type":"message","message":{"role":"user","content":"x"}}\n');
    expect(sessionParseEntry(state, "s.jsonl").messageCount).toBe(0);
  });
});
