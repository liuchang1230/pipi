import { describe, expect, it } from "vitest";
import { parseSessionText } from "../session-list";
import { entryFromScan } from "../remote-session-scan";
import { applyCachedLabels, rememberLabels } from "../remote-hydration-cache";

/** fork / clone 出来的会话要能被侧栏认出来（「分支」角标）：头里的 parentSession 必须走到条目上。 */
const header = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "session", version: 3, id: "s-new", timestamp: "2026-11-11T09:00:00.000Z", cwd: "/p", ...extra });
const user = JSON.stringify({ type: "message", id: "u1", parentId: null, message: { role: "user", content: "hello" } });

describe("parentSession", () => {
  it("whole-file parse carries header.parentSession", () => {
    const e = parseSessionText(`${header({ parentSession: "/s/old.jsonl" })}\n${user}\n`, "/s/new.jsonl");
    expect(e?.parentSession).toBe("/s/old.jsonl");
    expect(e?.firstMessage).toBe("hello");
  });

  it("an ordinary session has no parentSession field at all", () => {
    const e = parseSessionText(`${header()}\n${user}\n`, "/s/a.jsonl");
    expect(e && "parentSession" in e).toBe(false);
  });

  it("the remote single-pass scan (header line) carries it too", () => {
    const e = entryFromScan("/s/new.jsonl", { count: 1, header: header({ parentSession: "/s/old.jsonl" }), user }, { mtime: 1, size: 10 });
    expect(e?.parentSession).toBe("/s/old.jsonl");
  });

  it("survives the on-disk hydration cache round trip", () => {
    const row = { path: "/s/new.jsonl", size: 10, name: null, firstMessage: "hello", messageCount: 1, parentSession: "/s/old.jsonl" };
    const labels = rememberLabels(undefined, [row]);
    const blank = { path: "/s/new.jsonl", size: 10, name: null, firstMessage: "", messageCount: 0 };
    expect(applyCachedLabels([blank], labels)[0]).toMatchObject({ parentSession: "/s/old.jsonl", firstMessage: "hello" });
  });
});
