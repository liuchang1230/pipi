// 窗口位置恢复的边界：保存的坐标可能已经不在任何屏幕上（拔掉副屏 / 改分辨率 /
// 换扩展坞）。恢复失败的成本是一个看不见的窗口，所以判据都在这里钉住。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let userData = "";

vi.mock("electron", () => ({
  app: { getPath: () => userData, getAppPath: () => "C:\\fake\\app" },
}));

const {
  fitWindowState,
  loadWindowState,
  saveWindowState,
  DEFAULT_WINDOW_SIZE,
  MIN_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
} = await import("../window-state");

const primary = { x: 0, y: 0, width: 1920, height: 1080 };
const secondary = { x: 1920, y: 0, width: 1280, height: 1024 };

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), "pipi-window-state-"));
});

afterEach(() => {
  rmSync(userData, { recursive: true, force: true });
});

describe("fitWindowState", () => {
  it("falls back to the default size when nothing was saved", () => {
    expect(fitWindowState(null, [primary])).toEqual({
      width: DEFAULT_WINDOW_SIZE.width,
      height: DEFAULT_WINDOW_SIZE.height,
      maximized: false,
    });
  });

  it("drops a position that no longer intersects any display", () => {
    const state = fitWindowState({ x: 5000, y: 3000, width: 1200, height: 800, maximized: false }, [primary]);
    expect(state.x).toBeUndefined();
    expect(state.y).toBeUndefined();
    expect(state.width).toBe(1200);
    expect(state.height).toBe(800);
  });

  it("keeps a position that is still partly visible on a secondary display", () => {
    const state = fitWindowState({ x: 2000, y: 40, width: 1200, height: 800, maximized: false }, [primary, secondary]);
    expect(state.x).toBe(2000);
    expect(state.y).toBe(40);
  });

  it("clamps an oversized window to the largest display", () => {
    const state = fitWindowState({ width: 9000, height: 9000, maximized: true }, [primary]);
    expect(state.width).toBe(primary.width);
    expect(state.height).toBe(primary.height);
    expect(state.maximized).toBe(true);
  });

  it("never goes below the usable minimum", () => {
    const state = fitWindowState({ width: 10, height: 10 }, [primary]);
    expect(state.width).toBe(MIN_WINDOW_WIDTH);
    expect(state.height).toBe(MIN_WINDOW_HEIGHT);
  });

  it("keeps the size but not the position when there are no displays to test against", () => {
    const state = fitWindowState({ x: 100, y: 100, width: 1280, height: 820 }, []);
    expect(state).toEqual({ width: 1280, height: 820, maximized: false });
  });
});

describe("persisted window state", () => {
  it("round-trips through userData", () => {
    saveWindowState({ x: 120, y: 80, width: 1360, height: 900, maximized: false });
    expect(loadWindowState()).toEqual({ x: 120, y: 80, width: 1360, height: 900, maximized: false });
  });

  it("survives a corrupt file by returning null (startup must not break)", () => {
    writeFileSync(join(userData, "window-state.json"), "{ not json", "utf8");
    expect(loadWindowState()).toBeNull();
  });
});
