// WSL connection status: the sidebar's WSL connection dot mirrors the remote
// servers' server-state-dot, but the truth differs. A remote's state comes
// from probes/breaker events; a WSL distro's "is it up" comes from the main
// process polling `wsl.exe -l -v` (a distro can run entirely outside the
// app), layered with the renderer's own knowledge (an open tab, a failure
// surfaced by a tab.create from an explicit session/new-session click).
// Pure status derivation lives in wslConnectionStatus so tests can pin the
// mapping without Electron.
import { create } from "zustand";

type WslStatus = "running" | "stopped" | "connected" | "failed";

interface WslStoreState {
  /** Per-distro running flag as last reported by main's wsl:status poll. */
  distroRunning: Record<string, boolean>;
  /** Per-distro failure message from a failed tab.create — sticky until the
   *  next connect attempt or the next main poll reports the distro running. */
  lastError: Record<string, string>;
  applyStatusEvent: (ev: { distro: string; running: boolean }) => void;
  recordFailure: (distro: string, message: string) => void;
}

export const useWslStore = create<WslStoreState>((set) => ({
  distroRunning: {},
  lastError: {},
  applyStatusEvent: (ev) =>
    set((s) => ({
      distroRunning: { ...s.distroRunning, [ev.distro]: ev.running },
      // A distro the user just failed to reach is now confirmed RUNNING by
      // the poll → the failure is stale (it predates the distro being up).
      lastError: ev.running ? withoutKey(s.lastError, ev.distro) : s.lastError,
    })),
  recordFailure: (distro, message) =>
    set((s) => ({ lastError: { ...s.lastError, [distro]: message } })),
}));

/** Shallow-copy `obj` without `key` (no-op when absent) — zustand updates
 *  must return new objects to trigger subscribers. */
function withoutKey<T extends Record<string, unknown>>(obj: T, key: string | null): T {
  if (!key || !(key in obj)) return obj;
  const next = { ...obj };
  delete next[key];
  return next;
}

/** Inputs to the dot's state, kept as a plain object so callers can assemble
 *  them from whatever sources they hold (tabs list, store slices). */
export interface WslStatusInput {
  /** An open WSL tab for this distro — the shell is alive, show green. */
  hasTab: boolean;
  /** Main's poll says the distro is running (may be true with no tab). */
  distroRunning?: boolean;
}

/** The dot's state for one distro row. Priority: an open tab beats everything
 *  (the user is IN it); a running distro shows green even with no tab (its
 *  projects are browsable); unknown/stopped is the hollow idle dot; a sticky
 *  failure is red until something contradicts it. */
export function wslConnectionStatus(input: WslStatusInput): "connected" | "running" | "disconnected" | "failed" {
  if (input.hasTab) return "connected";
  if (input.distroRunning) return "running";
  return "disconnected";
}

/** Row-level verdict combining the store slices + tab presence: the dot class
 *  and its tooltip, shared by the sidebar row. Failed overrides idle (the
 *  user's last attempt failed and nothing has contradicted it yet). */
export function wslDotFor(
  input: WslStatusInput & { distro: string; lastError?: string },
): { cls: string; label: string } {
  const status = wslConnectionStatus(input);
  if (status !== "disconnected" || !input.lastError) {
    return {
      cls: status === "connected" ? "connected" : status === "running" ? "connected" : "disconnected",
      label:
        status === "connected" ? `${input.distro} 已连接` :
        status === "running" ? `${input.distro} 正在运行` :
        `${input.distro} 未运行`,
    };
  }
  return { cls: "failed", label: `${input.distro} 连接失败：${input.lastError}` };
}
