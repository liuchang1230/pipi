import { describe, expect, it } from "vitest";
import { LAG_POLICY, fold, formatReport, openWindow, severity, type InteractionSample } from "../interaction-lag";

const sample = (over: Partial<InteractionSample> = {}): InteractionSample => ({
  target: "div.session-row",
  feedbackMs: 40,
  blockingMs: 0,
  worstBlockingMs: 0,
  longTasks: 0,
  ...over,
});

/** Walk a sequence of (elapsed-ms, sample) the way the attach loop does. */
function run(steps: Array<[number, InteractionSample | null]>, policy = LAG_POLICY) {
  let window = openWindow(0);
  const reports: InteractionSample[] = [];
  for (const [now, s] of steps) {
    const next = fold(window, s, now, policy);
    window = next.window;
    if (next.report) reports.push(next.report);
  }
  return { window, reports };
}

describe("a window reports its worst interaction once", () => {
  it("stays silent for a normal-speed click", () => {
    // The measured normal range is 8–23ms; none of it may reach the log.
    const { reports } = run([
      [100, sample({ feedbackMs: 12, blockingMs: 0 })],
      [500, sample({ feedbackMs: 23 })],
      [LAG_POLICY.windowMs + 1, null],
    ]);
    expect(reports).toEqual([]);
  });

  it("reports the worst of the window, once, when the window closes", () => {
    const slow = sample({ target: "div.session-row", feedbackMs: 60, blockingMs: 349, worstBlockingMs: 349, longTasks: 1 });
    const { reports } = run([
      [100, sample({ feedbackMs: 12 })],
      [1000, slow],
      [2000, sample({ feedbackMs: 30, blockingMs: 60 })],
      [LAG_POLICY.windowMs + 1, null],
      [LAG_POLICY.windowMs + 2, null],
    ]);
    expect(reports).toEqual([slow]);
  });

  it("ranks by the slower of blocking and to-screen, not by blocking alone", () => {
    expect(severity(sample({ blockingMs: 10, feedbackMs: 400 }))).toBe(400);
    const slowToPaint = sample({ target: "div.tab", feedbackMs: 300 });
    const { reports } = run([
      [10, sample({ blockingMs: 150 })],
      [20, slowToPaint],
      [LAG_POLICY.windowMs + 1, null],
    ]);
    expect(reports).toEqual([slowToPaint]);
  });

  it("an idle app still closes its window (no click needed to flush)", () => {
    const slow = sample({ blockingMs: 1200 });
    const { window, reports } = run([
      [50, slow],
      [LAG_POLICY.windowMs + 1, null], // the timer-driven flush
    ]);
    expect(reports).toEqual([slow]);
    expect(window.worst).toBeNull();
  });

  it("a sample that arrives after the window elapsed belongs to the NEXT window", () => {
    const late = sample({ target: "div.other", blockingMs: 500 });
    const { window, reports } = run([
      [10, sample({ blockingMs: 200 })],
      [LAG_POLICY.windowMs + 5_000, late],
      [LAG_POLICY.windowMs * 2 + 5_001, null],
    ]);
    // The first window reported its own worst; the late sample is reported by
    // the window it actually landed in.
    expect(reports.map((r) => r.target)).toEqual(["div.session-row", "div.other"]);
    expect(window.worst).toBeNull();
  });
});

describe("the log line", () => {
  it("carries the numbers and the target", () => {
    const line = formatReport(sample({ target: "div.session-row", feedbackMs: 39, blockingMs: 349, worstBlockingMs: 349, longTasks: 1 }));
    expect(line).toBe("interaction 阻塞=349ms 上屏=39ms 最长=349ms 长任务=1 目标=div.session-row");
  });

  it("says so when nothing reached the screen", () => {
    expect(formatReport(sample({ feedbackMs: -1 }))).toContain("上屏=未上屏");
  });
});
