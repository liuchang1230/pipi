// When a tab may publish a label read from the session-file index, and when it
// must ask for a re-read instead.
//
// Regression pinned (docs/diagnosis/2026-10-20.md): a tab title read from a
// bounded window reported "no name" for a session whose rename entry sat 3.7 MB
// before EOF, and a stale cache row then overwrote the name pi itself reported.
// The decision must therefore never publish a row older than the file, and must
// not turn a live session's appends into a full re-parse per fs.watch event.
import { describe, it, expect } from "vitest";
import { decideSessionLabel, NO_LABEL_REFRESH_MS, STALE_LABEL_REFRESH_MS } from "../session-label-source";

describe("decideSessionLabel", () => {
  const row = { name: "大型机械检测", firstMessage: "第一句", mtime: 1_000 };

  it("publishes a fresh row", () => {
    expect(decideSessionLabel({ row, fileMtime: 1_000, lastRefreshAt: 0, now: 2_000 })).toEqual({
      publish: "大型机械检测",
      refresh: false,
    });
  });

  it("refuses to publish a row older than the file (the flip that started this)", () => {
    // File grew (a rename landed) while the cached row still says the old name.
    expect(decideSessionLabel({ row, fileMtime: 1_500, lastRefreshAt: 0, now: 2_000 })).toEqual({
      publish: null,
      refresh: true,
    });
  });

  it("keeps the current title when the file cannot be stat'ed", () => {
    expect(decideSessionLabel({ row, fileMtime: null, lastRefreshAt: 0, now: 2_000 }).publish).toBe("大型机械检测");
  });

  it("paces re-reads of a labelled session (no parse per append)", () => {
    const early = { row, fileMtime: 1_500, lastRefreshAt: 1_000, now: 1_000 + STALE_LABEL_REFRESH_MS - 1 };
    expect(decideSessionLabel(early).refresh).toBe(false);
    const due = { row, fileMtime: 1_500, lastRefreshAt: 1_000, now: 1_000 + STALE_LABEL_REFRESH_MS };
    expect(decideSessionLabel(due).refresh).toBe(true);
  });

  it("asks quickly for a session with no label yet (new session's first title)", () => {
    const due = { row: undefined, fileMtime: 5_000, lastRefreshAt: 1_000, now: 1_000 + NO_LABEL_REFRESH_MS };
    expect(decideSessionLabel(due)).toEqual({ publish: null, refresh: true });
    const early = { row: undefined, fileMtime: 5_000, lastRefreshAt: 1_000, now: 1_000 + NO_LABEL_REFRESH_MS - 1 };
    expect(decideSessionLabel(early).refresh).toBe(false);
  });

  it("does nothing for an up-to-date row that has no label", () => {
    const result = decideSessionLabel({
      row: { name: null, firstMessage: "", mtime: 1_000 },
      fileMtime: 1_000,
      lastRefreshAt: 0,
      now: 9_000,
    });
    expect(result).toEqual({ publish: null, refresh: false });
  });
});
