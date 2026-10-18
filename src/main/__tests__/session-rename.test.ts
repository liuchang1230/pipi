// Session rename (file side) — the module's interface is the test surface.
//
// The last case is an ORACLE test against pi itself (SessionManager.open): the
// rename must leave both the name AND the conversation intact. It is the test
// that pins the reason `parentId` matters — a dangling parent (the header's id
// looks tempting) makes a resumed session read as empty.
import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RENAME_TAIL_STEPS,
  appendSessionNameOnDisk,
  buildSessionNameEntry,
  lastEntryIdFromTail,
  renameAppendPayload,
  resolveRenameAnchor,
  sanitizeSessionName,
} from "../session-rename";

const now = new Date("2026-01-02T03:04:05.000Z");

const header = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: now.toISOString(), cwd: "/tmp/proj", ...over });
const message = (id: string, parentId: string | null, role: string, content: unknown) =>
  JSON.stringify({ type: "message", id, parentId, timestamp: now.toISOString(), message: { role, content } });

/** A whole-file tail read (the injected transport for these tests). */
const whole = (text: string) => async () => ({ text, whole: true });

describe("sanitizeSessionName", () => {
  it("keeps a name on one line, like pi's own setSessionName", () => {
    expect(sanitizeSessionName("  两个\r\n行\t ")).toBe("两个 行");
  });
});

describe("lastEntryIdFromTail", () => {
  it("returns the last tree entry id", () => {
    const tail = [header(), message("aaaa1111", null, "user", "hi"), message("bbbb2222", "aaaa1111", "assistant", "yo"), ""].join("\n");
    expect(lastEntryIdFromTail(tail)).toBe("bbbb2222");
  });

  it("skips session_info entries without an id and a torn first line", () => {
    const tail = `{"type":"message","id":"aaaa1111","parentId":null}\n{"type":"session_info","name":"旧名"}\n{"type":"message","id":"cccc3333","pare`;
    expect(lastEntryIdFromTail(tail)).toBe("aaaa1111");
  });

  it("never returns the header id — it is not a tree position", () => {
    // Using it as parentId is exactly how a resumed session ends up empty.
    expect(lastEntryIdFromTail(`${header()}\n`)).toBeNull();
    expect(lastEntryIdFromTail("")).toBeNull();
  });
});

describe("buildSessionNameEntry", () => {
  it("writes the entry pi's appendSessionInfo would write", () => {
    const line = buildSessionNameEntry("我的会话", "bbbb2222", now);
    const entry = JSON.parse(line);
    expect(entry).toMatchObject({ type: "session_info", parentId: "bbbb2222", timestamp: now.toISOString(), name: "我的会话" });
    expect(entry.id).toMatch(/^[0-9a-f]{8}$/);
  });

  it("adds a leading newline when the last line was torn", () => {
    const torn = `${header()}\n${message("aaaa1111", null, "user", "hi")}`; // no trailing \n
    const payload = renameAppendPayload(torn, "改名", "aaaa1111", now);
    expect(payload.startsWith("\n{" )).toBe(true);
    expect(payload.endsWith("\n")).toBe(true);
    // The torn line survives: our entry is glued to its own line, not to it.
    expect(renameAppendPayload(`${header()}\n`, "改名", null, now).startsWith('{"type"')).toBe(true);
  });
});

describe("resolveRenameAnchor", () => {
  it("hangs the rename off the last entry", async () => {
    const text = `${header()}\n${message("aaaa1111", null, "user", "hi")}\n${message("bbbb2222", "aaaa1111", "assistant", "yo")}\n`;
    const resolved = await resolveRenameAnchor({ name: "新名字", readTail: whole(text), now });
    expect("payload" in resolved && JSON.parse(resolved.payload).parentId).toBe("bbbb2222");
  });

  it("uses a null parent for a session with no entries yet", async () => {
    const resolved = await resolveRenameAnchor({ name: "新名字", readTail: whole(`${header()}\n`), now });
    expect("payload" in resolved && JSON.parse(resolved.payload).parentId).toBeNull();
  });

  it("widens the read window until the last entry is visible", async () => {
    // The LAST entry is the big one: its id sits outside the 64 KiB window.
    const big = `${header()}\n${message("aaaa1111", null, "user", "hi")}\n${message("bbbb2222", "aaaa1111", "assistant", "y".repeat(200_000))}\n`;
    const asked: number[] = [];
    const resolved = await resolveRenameAnchor({
      name: "新名字",
      now,
      readTail: async (maxBytes) => {
        asked.push(maxBytes);
        const start = Math.max(0, big.length - maxBytes);
        return { text: big.slice(start), whole: start === 0 };
      },
    });
    expect("payload" in resolved && JSON.parse(resolved.payload).parentId).toBe("bbbb2222");
    // The first (64 KiB) window could not see past the huge entry.
    expect(asked[0]).toBe(RENAME_TAIL_STEPS[0]);
    expect(asked.length).toBeGreaterThan(1);
  });

  it("refuses rather than guessing a parent", async () => {
    const huge = `{"type":"message","id":"aaaa1111","parentId":null,"x":"${"y".repeat(10)}`;
    const resolved = await resolveRenameAnchor({ name: "新名字", readTail: whole(huge), now });
    expect(resolved).toHaveProperty("error");
  });

  it("refuses an empty file and an empty name", async () => {
    expect(await resolveRenameAnchor({ name: "新名字", readTail: whole(""), now })).toHaveProperty("error");
    expect(await resolveRenameAnchor({ name: "   ", readTail: whole(`${header()}\n`), now })).toHaveProperty("error");
  });
});

describe("appendSessionNameOnDisk (real file)", () => {
  it("appends after a torn last line and leaves the earlier bytes alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "session-rename-disk-"));
    try {
      const file = join(dir, "s.jsonl");
      const original = `${header()}\n${message("aaaa1111", null, "user", "hi")}`; // no trailing newline
      writeFileSync(file, original, "utf8");

      await appendSessionNameOnDisk(file, "落盘的名字", now);

      const text = readFileSync(file, "utf8");
      expect(text.startsWith(original + "\n")).toBe(true); // nothing rewritten
      expect(text.endsWith("\n")).toBe(true);
      const lines = text.trim().split("\n");
      expect(JSON.parse(lines[lines.length - 1])).toMatchObject({ type: "session_info", parentId: "aaaa1111", name: "落盘的名字" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds the last id past a multi-hundred-KB final entry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "session-rename-disk-"));
    try {
      const file = join(dir, "big.jsonl");
      writeFileSync(
        file,
        `${header()}\n${message("aaaa1111", null, "user", "hi")}\n${message("bbbb2222", "aaaa1111", "assistant", "y".repeat(300_000))}\n`,
        "utf8",
      );
      await appendSessionNameOnDisk(file, "大文件", now);
      const lines = readFileSync(file, "utf8").trim().split("\n");
      expect(JSON.parse(lines[lines.length - 1]).parentId).toBe("bbbb2222");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws (rather than writing) when the anchor cannot be found", async () => {
    const dir = mkdtempSync(join(tmpdir(), "session-rename-disk-"));
    try {
      const file = join(dir, "weird.jsonl");
      const broken = '{"type":"message" broken\n';
      writeFileSync(file, broken, "utf8");
      await expect(appendSessionNameOnDisk(file, "名字", now)).rejects.toThrow(/无法识别/);
      expect(readFileSync(file, "utf8")).toBe(broken); // untouched
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("oracle: pi reads the appended rename", () => {
  it("keeps the name AND the whole conversation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "session-rename-"));
    try {
      const file = join(dir, "2026-01-02_sess-1.jsonl");
      writeFileSync(
        file,
        [
          header({ cwd: dir }),
          message("aaaa1111", null, "user", "第一句"),
          message("bbbb2222", "aaaa1111", "assistant", [{ type: "text", text: "回答" }]),
          "",
        ].join("\n"),
        "utf8",
      );
      const { SessionManager } = await import("@earendil-works/pi-coding-agent");
      // The ambient stub (chat-backend/pi-agent-sdk.d.ts) narrows the package's
      // types, so spell out the three members the oracle uses.
      type Oracle = {
        getSessionName(): string | undefined;
        buildSessionContext(): { messages: unknown[] };
        getLeafId(): string | null;
      };
      const open = (p: string) => SessionManager.open(p, dir) as unknown as Oracle;
      const before = open(file);
      expect(before.getSessionName()).toBeUndefined();
      expect(before.buildSessionContext().messages.length).toBe(2);

      const text = readFileSync(file, "utf8");
      const resolved = await resolveRenameAnchor({ name: "改过的名字", readTail: whole(text), now });
      if (!("payload" in resolved)) throw new Error(resolved.error);
      appendFileSync(file, resolved.payload, "utf8");

      const after = open(file);
      expect(after.getSessionName()).toBe("改过的名字");
      // The branch is intact: appending through the real last id, not a fake one.
      expect(after.buildSessionContext().messages.length).toBe(2);
      expect(after.getLeafId()).not.toBe("bbbb2222");

      // Control: a rename hung off the HEADER id (the tempting mistake) empties
      // the session on resume — this is what the module protects against.
      appendFileSync(file, JSON.stringify({ type: "session_info", id: "deadbeef", parentId: "sess-1", timestamp: now.toISOString(), name: "坏" }) + "\n");
      expect(open(file).buildSessionContext().messages.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
