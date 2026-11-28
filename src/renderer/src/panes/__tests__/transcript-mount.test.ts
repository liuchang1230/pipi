import { describe, expect, it } from "vitest";
import {
  AUTO_CEILING,
  GROWTH_CHUNK,
  INITIAL_MOUNT,
  REVEAL_STEP,
  clampMount,
  initialMount,
  nextMount,
  windowStart,
  type MountInput,
  type MountState,
} from "../transcript-mount";
import { TRANSCRIPT_READ_FLOOR_MESSAGES } from "../../../../shared/transcript";

const step = (total: number, over: Partial<MountInput> = {}): MountInput => ({
  total,
  atBottom: true,
  requested: false,
  sameTranscript: true,
  ...over,
});

/** Walk the idle slices the way ChatTimeline's effect does, and report the path. */
function grow(state: MountState, total: number, over: Partial<MountInput> = {}, maxSteps = 200) {
  const path: number[] = [state.mounted];
  let cur = state;
  for (let i = 0; i < maxSteps && cur.growing; i++) {
    cur = nextMount(cur, step(total, over));
    path.push(cur.mounted);
  }
  return { state: cur, path };
}

describe("opening a session pays for one screenful, not for the whole window", () => {
  it("mounts the first screenful of a long transcript", () => {
    expect(initialMount(684)).toEqual({ mounted: INITIAL_MOUNT, growing: true });
  });

  it("walks to the ceiling in one-frame slices, never overshooting it", () => {
    const { state, path } = grow(initialMount(684), 684);
    expect(state).toEqual({ mounted: AUTO_CEILING, growing: false });
    expect(path[1] - path[0]).toBe(GROWTH_CHUNK);
    // Every slice except the last is a full chunk: the ceiling is reached by
    // adding, not by clamping a big jump.
    expect(path.every((m, i) => i === 0 || i === path.length - 1 || m - path[i - 1] === GROWTH_CHUNK)).toBe(true);
  });

  it("always reaches the ceiling exactly, whatever the chunk remainder is", () => {
    for (const total of [11, 13, 59, 60, 61, 120, 2736]) {
      expect(grow(initialMount(total), total).state.mounted).toBe(Math.min(total, AUTO_CEILING));
    }
  });

  it("mounts everything and stops when the transcript is shorter than a screenful", () => {
    expect(initialMount(4)).toEqual({ mounted: 4, growing: false });
    expect(grow(initialMount(4), 4).path).toEqual([4]);
  });

  it("treats an empty or malformed count as nothing to mount", () => {
    expect(initialMount(0)).toEqual({ mounted: 0, growing: false });
    expect(initialMount(Number.NaN)).toEqual({ mounted: 0, growing: false });
    expect(nextMount({ mounted: 3, growing: true }, step(Number.NaN)).mounted).toBe(0);
  });
});

describe("zero mounted means zero, not everything", () => {
  it("windows nothing when the budget is zero", () => {
    // `slice(-mounted)` made this `slice(-0)` === `slice(0)` === the whole array:
    // a 355-message session committed every row in one frame (1773ms measured).
    expect(windowStart(355, 0)).toBe(355);
  });

  it("counts back from the end for a normal window", () => {
    expect(windowStart(355, 10)).toBe(345);
    expect(windowStart(355, AUTO_CEILING)).toBe(295);
  });

  it("clamps a window wider than the transcript, and a malformed one", () => {
    expect(windowStart(10, 60)).toBe(0);
    expect(windowStart(0, 0)).toBe(0);
    expect(windowStart(5, Number.NaN)).toBe(5);
    expect(windowStart(5, -3)).toBe(5);
  });
});

describe("growth never inserts rows above a reader who scrolled away", () => {
  it("stops for good as soon as the reader is not at the bottom", () => {
    const { state, path } = grow(initialMount(684), 684, { atBottom: false });
    expect(state).toEqual({ mounted: INITIAL_MOUNT, growing: false });
    // The first slice runs, mounts nothing, and turns growth off — that is what
    // re-enables the 「更早的消息已折叠」 bar for a reader who scrolled away.
    expect(path).toEqual([INITIAL_MOUNT, INITIAL_MOUNT]);
  });

  it("stops mid-way and keeps what was already mounted", () => {
    const half = grow(initialMount(684), 684, { atBottom: true }, 3).state;
    expect(half.mounted).toBeGreaterThan(INITIAL_MOUNT);
    expect(nextMount(half, step(684, { atBottom: false }))).toEqual({ mounted: half.mounted, growing: false });
  });
});

describe("an explicit request is not the automatic path", () => {
  it("jumps a full step for a reader who is scrolled up", () => {
    const from = { mounted: AUTO_CEILING, growing: false };
    expect(nextMount(from, step(300, { atBottom: false, requested: true }))).toEqual({
      mounted: AUTO_CEILING + REVEAL_STEP,
      growing: false,
    });
  });

  it("goes past the ceiling rather than being clamped by it", () => {
    const wide = { mounted: AUTO_CEILING + REVEAL_STEP, growing: false };
    // Nothing left to grow automatically: the reader is browsing older history,
    // so the rest is his explicit call (the collapsed bar shows the remainder).
    expect(nextMount(wide, step(684))).toEqual({ mounted: wide.mounted, growing: false });
  });

  it("still stops at the total when the tail is short", () => {
    expect(nextMount({ mounted: 10, growing: true }, step(25, { requested: true }))).toEqual({ mounted: 25, growing: false });
  });
});

describe("which snapshot this budget belongs to", () => {
  it("starts over for another transcript, even a wide one", () => {
    const wide = { mounted: 120, growing: false };
    expect(nextMount(wide, step(684, { sameTranscript: false }))).toEqual({ mounted: INITIAL_MOUNT, growing: true });
  });

  it("keeps a tail refresh of the same transcript where the reader left it", () => {
    const wide = { mounted: 120, growing: false };
    expect(nextMount(wide, step(700, { sameTranscript: true }))).toEqual({ mounted: 120, growing: false });
  });

  it("never shrinks a window that was expanded by hand", () => {
    for (const mounted of [120, 300, 684]) {
      expect(nextMount({ mounted, growing: false }, step(684)).mounted).toBe(mounted);
    }
  });

  it("clamps when the store shrank (fork / navigation dropped the tail)", () => {
    expect(nextMount({ mounted: 300, growing: false }, step(12))).toEqual({ mounted: 12, growing: false });
    expect(nextMount({ mounted: 300, growing: false }, step(0))).toEqual({ mounted: 0, growing: false });
  });
});

describe("clampMount only clamps — growth happens on explicit slices", () => {
  it("clamps back to the real count when the store shrank", () => {
    expect(clampMount({ mounted: 300, growing: false }, 12)).toEqual({ mounted: 12, growing: false });
    expect(clampMount({ mounted: 300, growing: true }, 12)).toEqual({ mounted: 12, growing: false });
    expect(clampMount({ mounted: 10, growing: true }, 10)).toEqual({ mounted: 10, growing: false });
  });

  it("keeps the same object when nothing changed (stable identity for React)", () => {
    const growing = { mounted: 10, growing: true };
    expect(clampMount(growing, 355)).toBe(growing);
    const done = { mounted: AUTO_CEILING, growing: false };
    expect(clampMount(done, 355)).toBe(done);
    const empty = { mounted: 0, growing: false };
    expect(clampMount(empty, 0)).toBe(empty);
  });

  it("never grows past one screenful: a content change must not mount more rows", () => {
    expect(clampMount({ mounted: 10, growing: true }, 355).mounted).toBe(10);
  });

  it("keeps at least one screenful, so new rows cannot evict the ones already mounted", () => {
    // 真机回归：流式期间 mount=1、total=2 时，窗口 = total - mounted = 1 → 只剩最新的
    // 助手那条，用户刚发的那句话当场消失（roles 从 ["user"] 变 ["assistant"]）。
    // 旧实现（slice(-60)）不会这样，因为切片比总条数长时它从头取。
    expect(clampMount({ mounted: 1, growing: false }, 2)).toEqual({ mounted: 2, growing: false });
    expect(clampMount({ mounted: 1, growing: false }, 3)).toEqual({ mounted: 3, growing: false });
    // 一屏以上就回到「预算滑动」的行为：窗口不再跟着总条数涨。
    expect(clampMount({ mounted: 10, growing: true }, 400)).toEqual({ mounted: 10, growing: true });
    // 且不许超过真实条数。
    expect(clampMount({ mounted: 300, growing: false }, 2)).toEqual({ mounted: 2, growing: false });
  });

  it("the window start keeps the whole short transcript visible", () => {
    const mounted = clampMount({ mounted: 1, growing: false }, 2).mounted;
    expect(windowStart(2, mounted)).toBe(0); // slice(0) → both rows
  });
});

describe("挂载预算与读取预算共用一个数（跨进程契约）", () => {
  it("读取下限必须等于 AUTO_CEILING", () => {
    // 主进程的 read-budget 用这个数决定「一次打开至少读多少条」。两者一旦不等，
    // 读者贴底时就铺不满（少读），或者白读（多读）——这正是
    // TRANSCRIPT_WINDOW_MESSAGES 那条注释记下的教训（两个进程各写一份同值常量）。
    expect(TRANSCRIPT_READ_FLOOR_MESSAGES).toBe(AUTO_CEILING);
  });
});
