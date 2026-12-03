// WSL sidebar dot: pure derivation tests. The store itself is trivial state
// plumbing; what must hold is the priority mapping (tab > connecting >
// distro-running > failure > idle) and the failure lifecycle (sticky until a
// poll contradicts it, cleared by a successful connect path).
import { describe, expect, it, beforeEach } from "vitest";
import { useWslStore, wslConnectionStatus, wslDotFor } from "../wslStore";

describe("wslConnectionStatus", () => {
  it("an open tab beats everything — even a failed poll", () => {
    expect(wslConnectionStatus({ hasTab: true, distroRunning: false, connecting: false })).toBe("connected");
  });

  it("connecting pulses while the tab.create is in flight", () => {
    expect(wslConnectionStatus({ hasTab: false, connecting: true })).toBe("connecting");
    // Connecting beats "not running" — the poll may lag behind the spawn.
    expect(wslConnectionStatus({ hasTab: false, connecting: true, distroRunning: false })).toBe("connecting");
  });

  it("a running distro with no tab reads running (green, enterable)", () => {
    expect(wslConnectionStatus({ hasTab: false, distroRunning: true })).toBe("running");
  });

  it("unknown or stopped distro reads disconnected", () => {
    expect(wslConnectionStatus({ hasTab: false })).toBe("disconnected");
    expect(wslConnectionStatus({ hasTab: false, distroRunning: false })).toBe("disconnected");
  });
});

describe("wslDotFor", () => {
  it("running and connected share the green dot (remote parity: up = green)", () => {
    expect(wslDotFor({ distro: "Ubuntu", hasTab: true }).cls).toBe("connected");
    expect(wslDotFor({ distro: "Ubuntu", hasTab: false, distroRunning: true }).cls).toBe("connected");
    expect(wslDotFor({ distro: "Ubuntu", hasTab: false, distroRunning: true }).label).toBe("Ubuntu 正在运行");
  });

  it("failed is sticky: last error wins over idle while nothing contradicts it", () => {
    const dot = wslDotFor({ distro: "Debian", hasTab: false, lastError: "spawn failed" });
    expect(dot.cls).toBe("failed");
    expect(dot.label).toBe("Debian 连接失败：spawn failed");
  });

  it("a sticky failure does not mask a live tab or an active connect", () => {
    expect(wslDotFor({ distro: "Debian", hasTab: true, lastError: "x" }).cls).toBe("connected");
    expect(wslDotFor({ distro: "Debian", hasTab: false, connecting: true, lastError: "x" }).cls).toBe("connecting");
  });

  it("idle distro shows the hollow dot with 未运行", () => {
    const dot = wslDotFor({ distro: "Alpine", hasTab: false });
    expect(dot.cls).toBe("disconnected");
    expect(dot.label).toBe("Alpine 未运行");
  });
});

describe("useWslStore", () => {
  beforeEach(() => {
    useWslStore.setState({ distroRunning: {}, lastError: {}, connecting: {} });
  });

  it("applyStatusEvent records running state per distro", () => {
    useWslStore.getState().applyStatusEvent({ distro: "Ubuntu", running: true });
    useWslStore.getState().applyStatusEvent({ distro: "Debian", running: false });
    expect(useWslStore.getState().distroRunning).toEqual({ Ubuntu: true, Debian: false });
  });

  it("a poll reporting running clears the sticky failure (it predates the distro being up)", () => {
    useWslStore.getState().recordFailure("Ubuntu", "exit 1");
    expect(useWslStore.getState().lastError.Ubuntu).toBe("exit 1");
    useWslStore.getState().applyStatusEvent({ distro: "Ubuntu", running: true });
    expect(useWslStore.getState().lastError.Ubuntu).toBeUndefined();
  });

  it("a poll reporting stopped keeps the failure (still contradicts nothing)", () => {
    useWslStore.getState().recordFailure("Ubuntu", "exit 1");
    useWslStore.getState().applyStatusEvent({ distro: "Ubuntu", running: false });
    expect(useWslStore.getState().lastError.Ubuntu).toBe("exit 1");
  });

  it("setConnecting toggles the in-flight marker on and off", () => {
    useWslStore.getState().setConnecting("Ubuntu", true);
    expect(useWslStore.getState().connecting.Ubuntu).toBe(true);
    useWslStore.getState().setConnecting("Ubuntu", false);
    expect(useWslStore.getState().connecting.Ubuntu).toBeUndefined();
  });
});
