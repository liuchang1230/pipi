/**
 * 主窗口位置/尺寸的持久化。关掉 app 再打开要回到原来的位置——这是「工作台」
 * 与「一次性工具」在体感上的差别之一，而 Electron 默认会把窗口放回屏幕中央。
 *
 * 两个边界，都必须可测：
 * 1. **保存的坐标可能已经不在任何屏幕上**（拔掉副屏、改分辨率、换扩展坞）。
 *    原样恢复会得到一个看不见的窗口，用户唯一的线索是托盘里还有 pipi。
 *    所以 `fitWindowState` 只在「至少有一块屏幕上有 MIN_VISIBLE 的可见部分」
 *    时才接受坐标；否则丢掉坐标交给 Electron 居中（尺寸仍然沿用）。
 * 2. **损坏的 window-state.json 不得影响启动**（`json-store` 会保留 .corrupt
 *    备份并封锁写入）；读不到就用默认尺寸，不拦启动。
 */
import { app } from "electron";
import { join } from "node:path";
import { readJsonRecoverable, writeJsonAtomic } from "./json-store";

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const DEFAULT_WINDOW_SIZE = { width: 1280, height: 820 } as const;
/** 至少要在屏幕上露出这么多，才算「用户能找到它」。 */
export const MIN_VISIBLE_X = 96;
export const MIN_VISIBLE_Y = 48;
export const MIN_WINDOW_WIDTH = 720;
export const MIN_WINDOW_HEIGHT = 480;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** 某个矩形在任一屏幕工作区里露出的最大重叠宽/高。 */
function maxOverlap(
  rect: WindowRect,
  areas: readonly WindowRect[],
): { x: number; y: number } {
  let x = 0;
  let y = 0;
  for (const area of areas) {
    const ox = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x);
    const oy = Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y);
    if (ox > x) x = ox;
    if (oy > y) y = oy;
  }
  return { x, y };
}

/**
 * 把磁盘上的（可能过时的）窗口状态折算成这一帧能用的状态。
 * 没有 workArea（headless / 测试）时只做尺寸夹取，不碰坐标。
 */
export function fitWindowState(
  saved: unknown,
  workAreas: readonly WindowRect[],
  fallback: { width: number; height: number } = DEFAULT_WINDOW_SIZE,
): WindowState {
  const raw = (saved ?? {}) as Partial<WindowState>;
  const maxAreaWidth = workAreas.length > 0 ? Math.max(...workAreas.map((a) => a.width)) : fallback.width;
  const maxAreaHeight = workAreas.length > 0 ? Math.max(...workAreas.map((a) => a.height)) : fallback.height;
  const width = isFiniteNumber(raw.width)
    ? clamp(raw.width, MIN_WINDOW_WIDTH, Math.max(MIN_WINDOW_WIDTH, maxAreaWidth))
    : fallback.width;
  const height = isFiniteNumber(raw.height)
    ? clamp(raw.height, MIN_WINDOW_HEIGHT, Math.max(MIN_WINDOW_HEIGHT, maxAreaHeight))
    : fallback.height;
  const maximized = raw.maximized === true;

  if (!isFiniteNumber(raw.x) || !isFiniteNumber(raw.y) || workAreas.length === 0) {
    return { width, height, maximized };
  }
  const rect: WindowRect = { x: Math.round(raw.x), y: Math.round(raw.y), width, height };
  const overlap = maxOverlap(rect, workAreas);
  if (overlap.x < MIN_VISIBLE_X || overlap.y < MIN_VISIBLE_Y) {
    // 坐标落在所有屏幕之外：丢掉位置，保留尺寸（Electron 会居中）。
    return { width, height, maximized };
  }
  // 露出够了，但把标题栏推到屏幕外同样够不着：夹回最近的工作区。
  let area = workAreas[0];
  for (const candidate of workAreas) {
    const ox = Math.min(rect.x + rect.width, candidate.x + candidate.width) - Math.max(rect.x, candidate.x);
    const oy = Math.min(rect.y + rect.height, candidate.y + candidate.height) - Math.max(rect.y, candidate.y);
    if (ox >= MIN_VISIBLE_X && oy >= MIN_VISIBLE_Y) { area = candidate; break; }
  }
  return {
    x: clamp(rect.x, area.x - width + MIN_VISIBLE_X, area.x + area.width - MIN_VISIBLE_X),
    y: clamp(rect.y, area.y, area.y + area.height - MIN_VISIBLE_Y),
    width,
    height,
    maximized,
  };
}

function statePath(): string {
  return join(app.getPath("userData"), "window-state.json");
}

/** 读保存的窗口状态；没有/损坏都返回 null（启动照旧）。 */
export function loadWindowState(): unknown {
  const { value } = readJsonRecoverable<unknown>(statePath(), null, (raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw;
  });
  return value;
}

export function saveWindowState(state: WindowState): void {
  try {
    writeJsonAtomic(statePath(), state);
  } catch {
    // 位置记忆失败不能影响退出/拖动；下次再存。
  }
}
