/**
 * transcript-tail — the chat's windowed reader (docs/adr/0012-transcript-tail-window.md).
 *
 * The property that matters: resolving the newest PAGE(s) of a session file must give the
 * SAME messages the whole-file reader would give for that tail — the chat shows the last
 * 120 messages, and reading 60 MB to slice them off is what made opening a long session take
 * a minute. These tests pin the two things that could silently break it:
 *   1. the window's resolve is a SUFFIX of the full resolve (no invented/reordered
 *      messages, no dropped newest ones), and
 *   2. `complete` is honest — it decides whether the caller may still check the resolved
 *      length against pi's message count, and whether the file start was actually reached.
 */
import { describe, expect, it } from "vitest";
import { ByteRangeUnsupported, createSessionPages, type ByteSource } from "../session-pages";
import { rawCodec } from "../../shared/session-page";
import {
  mergeRawEntries,
  requestedMinMessages,
  resolveTranscriptAttempt,
  transcriptFromContent,
  transcriptTailFromSource,
  TRANSCRIPT_TAIL_MIN_MESSAGES,
  type TranscriptWindow,
} from "../transcript-from-file";
import { TRANSCRIPT_WINDOW_MESSAGES } from "../../shared/transcript";
import type { TranscriptEntry } from "../../shared/transcript";

const line = (o: unknown) => JSON.stringify(o);
const userMsg = (i: number, body = `m${i}`) => ({ type: "message", id: `e${i}`, parentId: i === 0 ? null : `e${i - 1}`, timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(), message: { role: "user", content: body } });
/** A tool-heavy pair: what a real session looks like (tool results are 65-73% of the bytes). */
const toolPair = (i: number) => [
  { type: "message", id: `a${i}`, parentId: `e${i}`, message: { role: "assistant", content: [{ type: "toolCall", id: `tc${i}`, name: "bash", arguments: { command: `echo ${i}` } }] } },
  { type: "message", id: `t${i}`, parentId: `a${i}`, message: { role: "toolResult", toolCallId: `tc${i}`, toolName: "bash", content: [{ type: "text", text: `out-${i}-${"x".repeat(2_000)}` }] } },
];

function chain(count: number): string {
  const lines: string[] = [line({ type: "session", id: "s0", version: 3, cwd: "/tmp" })];
  let parent = "s0";
  for (let i = 0; i < count; i += 1) {
    const e = userMsg(i);
    e.parentId = parent;
    parent = e.id;
    lines.push(line(e));
  }
  return lines.join("\n") + "\n";
}

/** A source that records every read, so "bounded" is measurable. */
function countingSource(content: string, opts: { rangeable?: boolean } = {}): ByteSource & { reads: number; bytes: number } {
  const buf = Buffer.from(content, "utf8");
  const src = {
    reads: 0,
    bytes: 0,
    size: async () => buf.length,
    read: async (_path: string, start: number, length: number) => {
      src.reads += 1;
      src.bytes += Math.min(length, Math.max(0, buf.length - start));
      return buf.subarray(start, start + length);
    },
    readAll: async () => buf,
  };
  void opts;
  return src;
}

const reader = (source: ByteSource, uncapped = true) =>
  createSessionPages(source, { codec: rawCodec, wholeFileUncapped: uncapped });

describe("transcriptTailFromSource", () => {
  it("anchors a multi-page window on the newest read, not a later older-page stat", async () => {
    const content = Buffer.from(chain(10));
    let stats = 0;
    const pages = reader({
      size: async () => content.length + (stats++ === 0 ? 0 : 500),
      read: async (_path, start, length) => content.subarray(start, start + length),
      readAll: async () => content,
    });
    const win = await transcriptTailFromSource(pages, "s.jsonl", {
      minMessages: 4, maxPages: 2, escalateMaxBytes: 0,
      budget: { maxEntries: 2, maxBytes: content.length, maxPageBytes: content.length, hardMaxBytes: content.length },
    });
    expect(win?.entries.map((e) => e.id)).toEqual(["e6", "e7", "e8", "e9"]);
    expect(win?.fileSize).toBe(content.length);
  });
  it("resolves the same messages as the whole file, for the tail the chat shows", async () => {
    const content = chain(400);
    const all = (await transcriptFromContent(content))!;
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", { minMessages: TRANSCRIPT_TAIL_MIN_MESSAGES }))!;
    // The full file is 400 messages; the window must hold at least the last 120, and its
    // resolve must be exactly that suffix — not a reordered or invented list.
    expect(window.messages.length).toBeGreaterThanOrEqual(TRANSCRIPT_TAIL_MIN_MESSAGES);
    expect(window.messages).toEqual(all.slice(-window.messages.length));
    expect(window.lastId).toBe("e399");
  });

  it("stops as soon as enough messages are resolved, instead of reading the file", async () => {
    // 60k entries (~8 MB): the window budget is 1.5 MB per read, so "bounded" means the read
    // tracks the BUDGET, not the file.
    const content = chain(60_000);
    const source = countingSource(content);
    const window = (await transcriptTailFromSource(reader(source), "s.jsonl", { minMessages: 40 }))!;
    expect(window.messages).toEqual((await transcriptFromContent(content))!.slice(-window.messages.length));
    expect(source.reads).toBe(1);
    expect(source.bytes).toBeLessThanOrEqual(1_500_000);
    expect(source.bytes).toBeLessThan(Buffer.byteLength(content) / 4);
  });

  it("marks a window that did not reach the file start as incomplete", async () => {
    const content = chain(2000);
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", { minMessages: 40 }))!;
    expect(window.complete).toBe(false);
  });

  it("marks a session that fits one page as complete (the strict count check still applies)", async () => {
    const content = chain(20);
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", { minMessages: TRANSCRIPT_TAIL_MIN_MESSAGES }))!;
    expect(window.complete).toBe(true);
    expect(window.messages).toEqual((await transcriptFromContent(content))!);
  });

  it("treats a compaction whose kept entries are inside the window as the whole context", async () => {
    // 600 messages (~200 KB), a compaction at e300 keeping e290: the window covers the last
    // 400 entries and stops FAR from the file start, so `complete` can only come from the
    // compaction boundary — and then the window's resolve must equal the whole-file resolve
    // (everything older than e290 is not context any more).
    const lines: string[] = [line({ type: "session", id: "s0", version: 3, cwd: "/tmp" })];
    let parent = "s0";
    for (let i = 0; i < 600; i += 1) {
      const e = userMsg(i);
      e.parentId = parent;
      parent = e.id;
      if (i === 300) {
        lines.push(line({ type: "compaction", id: "c1", parentId: "e299", summary: "so far", firstKeptEntryId: "e290", tokensBefore: 1234 }));
        parent = "c1";
      }
      lines.push(line(e));
    }
    const content = lines.join("\n") + "\n";
    const all = (await transcriptFromContent(content))!;
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", {
      minMessages: TRANSCRIPT_TAIL_MIN_MESSAGES,
      budget: { maxEntries: 400, maxBytes: 64_000, maxPageBytes: 256_000, hardMaxBytes: 1_000_000 },
    }))!;
    expect(window.complete).toBe(true);
    expect(window.messages).toEqual(all);
    expect(window.entries[0]!.id).not.toBe("e0"); // the file start was NOT reached
  });

  it("stops the walk as soon as the window closes the context (pre-compaction bytes are not read)", async () => {
    // 真机归因（2026-10-13，63MB 远程会话）：`pages=6 bytes=15000000 ms=14947 firstClose=0` ——
    // 上下文只有 107 条（< min 120），于是「读到够」这个条件永远满足不了，一路翻到页上限，
    // 把解析器注定丢掉的压缩前条目全读了一遍。这里用 2000 条压缩前 + 20 条压缩后来钉住：
    // 第一页就该闭合上下文并停下。
    const lines: string[] = [line({ type: "session", id: "s0", version: 3, cwd: "/tmp" })];
    let parent = "s0";
    for (let i = 0; i < 2000; i += 1) {
      const e = userMsg(i, `old-${i}`);
      e.parentId = parent;
      parent = e.id;
      lines.push(line(e));
    }
    lines.push(line({ type: "compaction", id: "c1", parentId: parent, summary: "so far", firstKeptEntryId: parent, tokensBefore: 999 }));
    parent = "c1";
    for (let i = 2000; i < 2020; i += 1) {
      const e = userMsg(i);
      e.parentId = parent;
      parent = e.id;
      lines.push(line(e));
    }
    const content = lines.join("\n") + "\n";
    const source = countingSource(content);
    const window = (await transcriptTailFromSource(reader(source), "s.jsonl", {
      minMessages: TRANSCRIPT_TAIL_MIN_MESSAGES,
      budget: { maxEntries: 100, maxBytes: 64_000, maxPageBytes: 64_000, hardMaxBytes: 256_000 },
    }))!;
    expect(window.complete).toBe(true);
    expect(window.messages).toEqual((await transcriptFromContent(content))!); // 结果一模一样
    expect(window.pages?.length).toBe(1); // 没有再往回翻
    expect(window.pages?.[0]?.closes).toBe(true);
    expect(source.bytes).toBeLessThan(Buffer.byteLength(content) / 4); // 只读了尾部那一点
    expect(window.entries[0]!.id).not.toBe("e0"); // 而且没到文件头
  });

  it("does not call a DEGRADED window complete (a page with no cursor is not the file start)", async () => {
    // Regression: a page that degraded on an unframeable region reports `cursor: null` so the
    // UI cannot page into a loop. Reading that as "reached the file start" made the reader
    // claim completeness for a truncated window — and then the handler's count check rejected
    // the transcript (`file behind pi state`), so the fast path silently never applied.
    const smalls = Array.from({ length: 5 }, (_, i) => line(userMsg(i))).join("\n");
    const giant = "y".repeat(400_000); // far past the tiny hardMaxBytes below
    const content = `${line({ type: "session", id: "s0", version: 3 })}\n${line(userMsg(0, giant))}\n${smalls}\n`;
    // maxPages 2: the FIRST page only runs out of its own bytes (so it hands back a cursor,
    // see session-pages.test.ts); the second one, with a whole page's budget, discovers the
    // 400 KB line does not fit a page and degrades. One extra 8 KB read buys a usable cursor.
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", {
      minMessages: 100,
      maxPages: 2,
      escalateMaxBytes: 1, // no escalation: assert the honest-suffix behaviour
      budget: { maxEntries: 10, maxBytes: 4_096, maxPageBytes: 8_192, hardMaxBytes: 8_192 },
    }))!;
    expect(window.degraded).toBe("window-too-large");
    expect(window.complete).toBe(false);
    expect(window.messages.length).toBeGreaterThan(0); // what was framed is still returned
  });

  it("a compaction whose kept entry is OUTSIDE the window gives the post-compaction tail", async () => {
    // Reviewer-found shape: the window holds the compaction but not its `firstKeptEntryId`.
    // pi's `buildContextEntries` then hoists the summary and drops every pre-compaction entry
    // (kept or not), so the resolve is `[summary, post-compaction...]` — NOT a raw suffix of
    // the whole context. Pin that exactly, so the documented invariant cannot drift.
    const lines: string[] = [line({ type: "session", id: "s0", version: 3 })];
    let parent = "s0";
    for (let i = 0; i < 200; i += 1) {
      const e = userMsg(i);
      e.parentId = parent;
      parent = e.id;
      lines.push(line(e));
    }
    lines.push(line({ type: "compaction", id: "c1", parentId: "e199", summary: "so far", firstKeptEntryId: "e150", tokensBefore: 1 }));
    parent = "c1";
    for (let i = 200; i < 206; i += 1) {
      const e = userMsg(i);
      e.parentId = parent;
      parent = e.id;
      lines.push(line(e));
    }
    const content = lines.join("\n") + "\n";
    const full = (await transcriptFromContent(content))!;
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", {
      minMessages: 120, // unreachable: only 6 messages follow the compaction
      maxPages: 2,
      escalateMaxBytes: 1, // no escalation → assert the honest-window behaviour
      budget: { maxEntries: 5, maxBytes: 4_096, maxPageBytes: 32_000, hardMaxBytes: 64_000 },
    }))!;
    expect(window.complete).toBe(false); // the kept entry is outside → not the context
    const roles = (ms: unknown[]) => ms.map((m) => (m as { role?: string }).role);
    expect(roles(window.messages)[0]).toBe("compactionSummary");
    // Everything after the hoisted summary is a suffix of the whole context…
    expect(window.messages.slice(1)).toEqual(full.slice(-(window.messages.length - 1)));
    // …which is what the chat renders: a summary row, then the newest messages.
    expect((window.messages[1] as { content?: unknown }).content).toBe("m200");
  });

  it("does not let a SIDE-BRANCH compaction claim completeness", async () => {
    // The window holds a compaction whose kept id is inside it — but that compaction is not on
    // the leaf's path (it hangs off an earlier entry), so the resolver drops nothing and the
    // resolve is still a SUFFIX of the context (the file start is outside the window). An
    // id-presence check would call that "complete" and then fail the count check.
    const lines: string[] = [line({ type: "session", id: "s0", version: 3 })];
    let parent = "s0";
    for (let i = 0; i < 300; i += 1) {
      const e = userMsg(i);
      e.parentId = parent;
      parent = e.id;
      lines.push(line(e));
    }
    lines.push(line({ type: "compaction", id: "cside", parentId: "e299", summary: "side", firstKeptEntryId: "e200" }));
    parent = "e299";
    for (let i = 300; i < 500; i += 1) {
      const e = userMsg(i);
      e.parentId = parent;
      parent = e.id;
      lines.push(line(e));
    }
    const content = lines.join("\n") + "\n";
    const full = (await transcriptFromContent(content))!;
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", {
      minMessages: 1,
      escalateMaxBytes: 1,
      budget: { maxEntries: 400, maxBytes: 200_000, maxPageBytes: 200_000, hardMaxBytes: 200_000 },
    }))!;
    expect(window.entries.some((e) => e.id === "cside")).toBe(true); // the window DID see it
    expect(window.complete).toBe(false); // …but it is not on the leaf path
    expect(window.messages).toEqual(full.slice(-window.messages.length));
  });

  it("escalates to one complete read when a small session's tail cannot be framed", async () => {
    // A single enormous line can block the window entirely. For a small session, showing a
    // handful of messages would be a regression, so the reader reads it all once — the cost
    // every open used to pay — and is then complete (so the count check applies again).
    const content = chain(2000);
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", {
      minMessages: 1500, // unreachable inside the page cap
      maxPages: 2,
      budget: { maxEntries: 50, maxBytes: 8_000, maxPageBytes: 32_000, hardMaxBytes: 64_000 },
    }))!;
    expect(window.complete).toBe(true);
    expect(window.messages).toEqual((await transcriptFromContent(content))!);
  });

  it("stops with an honest suffix when the session is too big to escalate", async () => {
    const content = chain(2000);
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", {
      minMessages: 1500,
      maxPages: 2,
      escalateMaxBytes: 1_000, // "never read this one completely"
      budget: { maxEntries: 50, maxBytes: 8_000, maxPageBytes: 32_000, hardMaxBytes: 64_000 },
    }))!;
    expect(window.complete).toBe(false);
    expect(window.messages.length).toBeLessThan(1500);
    expect(window.messages).toEqual((await transcriptFromContent(content))!.slice(-window.messages.length));
  });

  it("reads the whole context in ONE call where the channel cannot range-read", async () => {
    // Key-auth ssh: the engine's whole-file fallback. The reader must not walk page by page
    // (each page would re-read the file) and must not silently cap the context.
    const content = chain(1200);
    const buf = Buffer.from(content, "utf8");
    let rangeAttempts = 0;
    let wholeReads = 0;
    const source: ByteSource = {
      size: async () => buf.length,
      read: async () => {
        rangeAttempts += 1; // how the engine learns ranges are unsupported
        throw new ByteRangeUnsupported("免密远程不支持分段读取");
      },
      readAll: async () => {
        wholeReads += 1;
        return buf;
      },
    };
    const window = (await transcriptTailFromSource(reader(source), "s.jsonl", { minMessages: TRANSCRIPT_TAIL_MIN_MESSAGES }))!;
    expect(window.complete).toBe(true);
    expect(window.messages).toEqual((await transcriptFromContent(content))!);
    expect(rangeAttempts).toBe(1);
    expect(wholeReads).toBe(1); // ONE whole-file read: no page-by-page walk of a no-range channel
  });

  it("returns null for a file with nothing usable, so the caller can fall back", async () => {
    const window = await transcriptTailFromSource(reader(countingSource("")), "s.jsonl");
    expect(window).toBeNull();
  });
});

describe("resolveTranscriptAttempt", () => {
  const entry = (id: string, parentId: string | null): TranscriptEntry & { id: string } => ({ type: "message", id, parentId, message: { role: "user", content: id } });
  /** A window over e0→e2 with all three resolved, ready for the attempt helper's inputs. */
  const windowOf = (ids: string[], opts: { complete?: boolean } = {}): TranscriptWindow => {
    const entries = ids.map((id, i) => entry(id, i === 0 ? null : ids[i - 1]!));
    return { entries, messages: entries.map((e) => e.message), complete: opts.complete ?? false, lastId: ids[ids.length - 1] ?? null, oldestCursor: null, fileSize: null };
  };

  it("keeps the historical count check when the window IS the whole context", () => {
    const window = windowOf(["e0", "e1", "e2"], { complete: true });
    const bad = resolveTranscriptAttempt({ window, tip: null, expected: 9 });
    expect(bad).toEqual({ ok: false, reason: "file behind pi state (3 != 9)" });
    const good = resolveTranscriptAttempt({ window, tip: null, expected: 3 });
    expect(good).toMatchObject({ ok: true, total: 3 });
  });

  it("accepts a suffix window and reports pi's count as the total", () => {
    const attempt = resolveTranscriptAttempt({ window: windowOf(["e0", "e1", "e2"]), tip: null, expected: 900 });
    expect(attempt).toMatchObject({ ok: true, total: 900 });
    expect((attempt as { messages: unknown[] }).messages).toHaveLength(3);
  });

  it("lets the tip probe repair and re-point the window", () => {
    // pi's leaf is e9, newer than anything the file window held, and the probe delivered it.
    const tipEntry = entry("e9", "e2");
    const attempt = resolveTranscriptAttempt({
      window: windowOf(["e0", "e1", "e2"]),
      tip: { entries: [tipEntry], leafId: "e9" },
      expected: 900,
    });
    expect(attempt).toMatchObject({ ok: true, total: 900 });
    expect((attempt as { messages: unknown[] }).messages).toHaveLength(4);
  });

  it("refuses a probe leaf it does not hold (a navigation deeper than the window)", () => {
    // `sessionContextMessages` falls back to the NEWEST entry by position when the leaf is
    // unknown — i.e. the branch the user navigated away from. Serving that as `ok:true` was
    // a regression of the old length check, so the attempt refuses it and the caller falls
    // back to `get_messages`.
    const attempt = resolveTranscriptAttempt({
      window: windowOf(["e0", "e1", "e2"]),
      tip: { entries: [], leafId: "elsewhere" },
      expected: 5,
    });
    expect(attempt).toEqual({ ok: false, reason: "leaf outside window" });
  });

  it("uses the newest merged entry when the probe answered without a leaf id", () => {
    const window = windowOf(["e0", "e1", "e2"]);
    const attempt = resolveTranscriptAttempt({ window, tip: { entries: [entry("e9", "e2")], leafId: null }, expected: 900 });
    expect(attempt).toMatchObject({ ok: true, total: 900 });
    // e9 (from the probe) is the leaf now, so all four messages resolve — resolving from
    // `win.lastId` would have dropped it.
    expect((attempt as { messages: unknown[] }).messages).toHaveLength(4);
  });

  it("serves a window that the probe could not verify (pi gone: the file is all we have)", () => {
    // Deliberate contract (docs/adr/0012): with an incomplete window and NO probe answer we
    // still serve the on-disk tail. The fallback (`get_messages`) needs the very same RPC
    // session the probe just failed on, so refusing here would leave the chat empty instead
    // of showing the file's newest messages; the live stream reconciles the tip once pi is
    // back. Observable in the log line (`tip=-`).
    const attempt = resolveTranscriptAttempt({ window: windowOf(["e0", "e1", "e2"]), tip: null, expected: 900 });
    expect(attempt).toMatchObject({ ok: true, total: 900 });
  });

  it("slices the requested tail and refuses an empty window (the caller then reads the file)", () => {
    expect(resolveTranscriptAttempt({ window: windowOf(["e0", "e1", "e2"]), tip: null, expected: 3, tail: 2 })).toMatchObject({ ok: true, messages: ["e1", "e2"].map((id) => ({ role: "user", content: id })) });
    expect(resolveTranscriptAttempt({ window: null, tip: null, expected: 0 })).toEqual({ ok: false, reason: "empty transcript" });
  });
});

describe("mergeRawEntries", () => {
  const e = (id: string): TranscriptEntry & { id: string } => ({ type: "message", id, parentId: null, message: { role: "user", content: id } });

  it("appends what the window did not have, in order", () => {
    expect(mergeRawEntries([e("a"), e("b")], [e("c"), e("d")]).map((x) => x.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("drops the boundary entry pi re-sends", () => {
    expect(mergeRawEntries([e("a"), e("b")], [e("b"), e("c")]).map((x) => x.id)).toEqual(["a", "b", "c"]);
  });

  it("copies when there is nothing to add (callers compare identities)", () => {
    const base = [e("a")];
    const merged = mergeRawEntries(base, []);
    expect(merged).toEqual(base);
    expect(merged).not.toBe(base);
  });
});

describe("窗口大小只有一个 owner：请求为准，默认值只做兜底", () => {
  it("请求是正数就用请求（不再被主进程自己的默认值压住）", () => {
    // 回归：handler 以前直接走默认 120，把渲染层请求的 tail 只用在最后那次 slice 上 ——
    // 「请求 300」会静默只给 120，而 total 仍报全量。
    expect(requestedMinMessages(300)).toBe(300);
    expect(requestedMinMessages(TRANSCRIPT_WINDOW_MESSAGES)).toBe(TRANSCRIPT_WINDOW_MESSAGES);
    expect(requestedMinMessages(12.7)).toBe(12);
  });

  it("没有请求或请求不是正数时才用默认值", () => {
    expect(requestedMinMessages(undefined)).toBeUndefined();
    expect(requestedMinMessages(0)).toBeUndefined();
    expect(requestedMinMessages(-5)).toBeUndefined();
  });

  it("读窗口确实按请求值走（请求 300 就必须至少解析出 300 条）", async () => {
    const content = chain(2_000);
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", {
      minMessages: requestedMinMessages(300)!,
    }))!;
    expect(window.messages.length).toBeGreaterThanOrEqual(300);
  });
});

/**
 * 2026-11-03 · 一次打开的窗口就是聊天的历史（渲染层不再传 `tail`）。
 *
 * 用户报告「会话太长的话，聊天视图向上滚动，就没法滚到最开始的位置」。原因不是滚动，是
 * `ChatPane` 每次只请求最后 120 条（`tail: TRANSCRIPT_WINDOW_MESSAGES`），handler 照旧
 * `slice(-tail)`：300 条的会话里最旧只能翻到第 181 条，折叠条同时归零、读者什么也看不出。
 * 现在渲染层**不传 `tail`** —— 一次打开的窗口就是这个数字。归因与实测：
 * `docs/diagnosis/2026-11-03-chat-oldest-unreachable.md`；渲染层那一半：
 * `panes/__tests__/transcript-reach.test.ts`。
 *
 * `tail` 参数本身留着（契约没删：显式请求仍然生效，整份读的兜底路径也用它），
 * 但它不再是「聊天能显示多少」的第二个真相。
 */
describe("聊天的历史长度（`tail` 缺省 = 整个窗口）", () => {
  it("300 条的会话：不传 tail 就是全部 300 条，total 也报 300", async () => {
    const content = chain(300);
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", {
      minMessages: TRANSCRIPT_WINDOW_MESSAGES,
    }))!;
    // 渲染层的请求形状：`transcriptFromFile(tabId)`，没有 tail。
    const chat = resolveTranscriptAttempt({ window, tip: null, expected: 300 });
    expect(chat.ok).toBe(true);
    if (!chat.ok) return;
    expect(chat.messages).toHaveLength(300); // 页引擎一次就够——数据在手上
    expect(chat.total).toBe(300);
    // 显式请求仍然会切（参数还在，只是今天没人传 120）。
    const cut = resolveTranscriptAttempt({ window, tip: null, expected: 300, tail: 120 });
    expect(cut.ok).toBe(true);
    if (!cut.ok) return;
    expect(cut.messages).toEqual(chat.messages.slice(-120));
  });

  it("900 条的会话：页引擎走一页（400 条）就停 —— 残余的天花板（>400 条仍看不到开头）", async () => {
    const content = chain(900);
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", {
      minMessages: TRANSCRIPT_WINDOW_MESSAGES,
    }))!;
    expect(window.complete).toBe(false);
    expect(window.oldestCursor).not.toBeNull(); // 更早的字节在一页之外，没人去读（聊天不做向后翻页）
    const chat = resolveTranscriptAttempt({ window, tip: null, expected: 900 });
    expect(chat.ok).toBe(true);
    if (!chat.ok) return;
    expect(chat.messages).toHaveLength(400); // 一页的上限，不是整份会话
    expect(chat.total).toBe(900); // 渲染层据此说「更早的在会话树里」
  });
});

describe("读取预算：这次打开只买这么多历史（ADR 0012 补记）", () => {
  // 一页很小、页数上限很大：能清楚看出「总字节」在起作用，而不是页数或条目数。
  const smallPage = { maxEntries: 50, maxBytes: 8_000, maxPageBytes: 32_000, hardMaxBytes: 64_000 };

  it("总字节封顶：翻到预算为止，窗口仍是真上下文的后缀", async () => {
    const content = chain(2000);
    const source = countingSource(content);
    const window = (await transcriptTailFromSource(reader(source), "s.jsonl", {
      minMessages: 1500, // 预算不可能满足它 —— 这正是要断言的场景
      maxPages: 6,
      totalBytes: 40_000,
      budget: smallPage,
    }))!;
    expect(source.bytes).toBeLessThanOrEqual(40_000);
    expect(window.complete).toBe(false);
    expect(window.stoppedBy).toBe("budget");
    expect(window.budgetBytes).toBe(40_000);
    // 少读 ≠ 乱读：解析结果仍是整份上下文的后缀（换序/丢新消息会让读者看到错的对话）。
    expect(window.messages).toEqual((await transcriptFromContent(content))!.slice(-window.messages.length));
  });

  it("每一页按剩余量缩，而不是各自读满一页", async () => {
    const content = chain(2000);
    // 预算 40000，一页上限 32000：首页 32000，第二页只允许剩下那 8000。
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", {
      minMessages: 1500,
      maxPages: 6,
      totalBytes: 40_000,
      budget: smallPage,
    }))!;
    expect(window.pages!.length).toBeGreaterThan(1);
    expect(window.pages![0]!.bytes).toBeLessThanOrEqual(32_000);
    expect(window.pages!.at(-1)!.bytes).toBeLessThanOrEqual(8_000);
    expect(window.pages!.reduce((sum, p) => sum + p.bytes, 0)).toBeLessThanOrEqual(40_000);
  });

  it("预算买不起整份读兜底时，不做那一次整份读", async () => {
    // 病态会话（一条大行挡住窗口）× 小预算：兜底正是这次改动要消灭的代价，
    // 预算不够就只给诚实的后缀。
    const content = chain(2000);
    const source = countingSource(content);
    const window = (await transcriptTailFromSource(reader(source), "s.jsonl", {
      minMessages: 1500,
      maxPages: 2,
      totalBytes: 40_000,
      budget: smallPage,
    }))!;
    expect(window.complete).toBe(false);
    expect(window.messages.length).toBeLessThan(1500);
    expect(source.bytes).toBeLessThanOrEqual(40_000);
    expect(source.bytes).toBeLessThan(Buffer.byteLength(content));
  });

  it("预算足够时行为与不传预算一致（不留下新的分支）", async () => {
    const content = chain(400);
    const withBudget = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", {
      minMessages: 120,
      totalBytes: 5_000_000,
    }))!;
    const without = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", { minMessages: 120 }))!;
    expect(withBudget.messages).toEqual(without.messages);
    expect(withBudget.complete).toBe(without.complete);
    expect(withBudget.lastId).toBe(without.lastId);
    expect(withBudget.stoppedBy).toBeUndefined();
  });

  it("走到文件头（或闭合上下文）时不算「预算停的」", async () => {
    const content = chain(20); // 一页就到底
    const window = (await transcriptTailFromSource(reader(countingSource(content)), "s.jsonl", {
      minMessages: 120,
      totalBytes: 5_000_000,
    }))!;
    expect(window.complete).toBe(true);
    expect(window.stoppedBy).toBeUndefined();
    expect(window.budgetBytes).toBe(5_000_000); // 封顶仍然记账，只是没用上
  });
});
