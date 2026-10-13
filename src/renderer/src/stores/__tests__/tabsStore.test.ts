// Tab store: applyActive atomicity + tab lifecycle actions.
// window.api is stubbed per test so no Electron runtime is needed.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTabsStore } from "../tabsStore";
import type { TabInfo } from "../types";

function makeApi() {
  const api = {
    tab: {
      create: vi.fn(async () => "tab-1"),
      close: vi.fn(async (_id: string) => true),
      activate: vi.fn(async (_id: string) => true),
    },
    remote: {
      getInfo: vi.fn(async () => null as { host: string; user: string; port?: number; path?: string; password?: string; isWsl?: boolean } | null),
    },
  };
  (globalThis as any).window = { api };
  return api;
}

const EMPTY = {
  tabs: [] as TabInfo[],
  activeTab: null as string | null,
  isRemote: false,
  cwd: "",
  remoteDir: null as string | null,
  remoteLabel: "",
};

beforeEach(() => {
  makeApi();
  useTabsStore.setState({ ...EMPTY, setTabs: useTabsStore.getState().setTabs });
});

describe("applyActive", () => {
  it("applies an activation payload in ONE subscriber notification", () => {
    let notifications = 0;
    const unsub = useTabsStore.subscribe(() => notifications++);
    useTabsStore.getState().applyActive({ id: "t1", cwd: "/proj", isRemote: true, remoteDir: "/proj", remoteLabel: "u@h" });
    unsub();
    expect(notifications).toBe(1);
    const s = useTabsStore.getState();
    expect(s.activeTab).toBe("t1");
    expect(s.cwd).toBe("/proj");
    expect(s.isRemote).toBe(true);
    expect(s.remoteDir).toBe("/proj");
    expect(s.remoteLabel).toBe("u@h");
  });

  it("keeps unspecified fields when clearing (isRemote/remoteDir fall back to prior)", () => {
    useTabsStore.setState({ isRemote: true, remoteDir: "/keep" });
    useTabsStore.getState().applyActive({ id: null, cwd: "", isRemote: false });
    const s = useTabsStore.getState();
    expect(s.activeTab).toBeNull();
    expect(s.isRemote).toBe(false);
    // remoteDir was NOT in the payload → keeps previous value (old behavior).
    expect(s.remoteDir).toBe("/keep");
  });
});

describe("createTab", () => {
  it("creates a local tab when no remote context is active", async () => {
    useTabsStore.setState({ cwd: "/local" });
    await useTabsStore.getState().createTab();
    const api = (globalThis as any).window.api;
    expect(api.tab.create).toHaveBeenCalledWith({ cwd: "/local" });
    expect(api.remote.getInfo).not.toHaveBeenCalled();
  });

  it("inherits the active tab's SSH context", async () => {
    const api = makeApi();
    api.remote.getInfo.mockResolvedValue({ host: "h", user: "u", port: 22, password: "p", path: "/remote" });
    useTabsStore.setState({ isRemote: true, activeTab: "t1", cwd: "/c", remoteDir: "/remote" });
    await useTabsStore.getState().createTab();
    expect(api.tab.create).toHaveBeenCalledWith({
      cwd: "/c",
      remote: { host: "h", user: "u", port: 22, path: "/remote", password: "p" },
    });
  });

  it("inherits the active tab's WSL context", async () => {
    const api = makeApi();
    api.remote.getInfo.mockResolvedValue({ host: "Ubuntu", user: "", isWsl: true, path: "~" });
    useTabsStore.setState({ isRemote: true, activeTab: "t2", cwd: "/c", remoteDir: null });
    await useTabsStore.getState().createTab();
    expect(api.tab.create).toHaveBeenCalledWith({ cwd: "/c", wsl: { distro: "Ubuntu", path: "~" } });
  });
});

describe("selectTab is optimistic (the click's own feedback)", () => {
  const TAB = (id: string): TabInfo => ({ id, kind: "agent", cwd: "/c", title: id, pi: true });

  it("moves the active tab in the same tick, before main answers", async () => {
    const api = makeApi();
    let answer: (v: boolean) => void = () => {};
    api.tab.activate.mockImplementation(() => new Promise<boolean>((r) => (answer = r)));
    useTabsStore.setState({ tabs: [TAB("a"), TAB("b")], activeTab: "a" });

    const pending = useTabsStore.getState().selectTab("b");
    // No await, no microtask: the state is already what the user clicked.
    expect(useTabsStore.getState().activeTab).toBe("b");
    answer(true);
    await pending;
    expect(useTabsStore.getState().activeTab).toBe("b");
  });

  it("reverts when main says the tab is gone", async () => {
    const api = makeApi();
    api.tab.activate.mockResolvedValue(false);
    useTabsStore.setState({ tabs: [TAB("a"), TAB("b")], activeTab: "a" });
    await useTabsStore.getState().selectTab("b");
    expect(useTabsStore.getState().activeTab).toBe("a");
  });

  it("does not clobber a newer choice with a late failure", async () => {
    const api = makeApi();
    const answers = new Map<string, (v: boolean) => void>();
    api.tab.activate.mockImplementation((id: string) => new Promise<boolean>((r) => answers.set(id, r)));
    useTabsStore.setState({ tabs: [TAB("a"), TAB("b"), TAB("c")], activeTab: "a" });

    const first = useTabsStore.getState().selectTab("b");
    const second = useTabsStore.getState().selectTab("c");
    answers.get("b")?.(false); // the tab the user already left behind fails
    await first;
    expect(useTabsStore.getState().activeTab).toBe("c");
    answers.get("c")?.(true);
    await second;
    expect(useTabsStore.getState().activeTab).toBe("c");
  });

  it("reverts when main never answers (2s deadline, not an eternal claim)", async () => {
    const api = makeApi();
    api.tab.activate.mockImplementation(() => new Promise<boolean>(() => {}));
    useTabsStore.setState({ tabs: [TAB("a"), TAB("b")], activeTab: "a" });

    vi.useFakeTimers();
    try {
      const pending = useTabsStore.getState().selectTab("b");
      expect(useTabsStore.getState().activeTab).toBe("b");
      await vi.advanceTimersByTimeAsync(2100);
      await pending;
      expect(useTabsStore.getState().activeTab).toBe("a");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("closeTab is optimistic", () => {
  const TAB = (id: string): TabInfo => ({ id, kind: "agent", cwd: "/c", title: id, pi: true });

  it("drops the row and picks the neighbour before main answers", async () => {
    const api = makeApi();
    let answer: (v: boolean) => void = () => {};
    api.tab.close.mockImplementation(() => new Promise<boolean>((r) => (answer = r)));
    useTabsStore.setState({ tabs: [TAB("a"), TAB("b"), TAB("c")], activeTab: "b" });

    const pending = useTabsStore.getState().closeTab("b");
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(["a", "c"]);
    expect(useTabsStore.getState().activeTab).toBe("c");
    answer(true);
    await pending;
  });

  it("leaves the active tab alone when a background tab is closed", () => {
    const api = makeApi();
    api.tab.close.mockImplementation(() => new Promise<boolean>(() => {}));
    useTabsStore.setState({ tabs: [TAB("a"), TAB("b")], activeTab: "a" });
    void useTabsStore.getState().closeTab("b");
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(["a"]);
    expect(useTabsStore.getState().activeTab).toBe("a");
  });

  it("ignores a close for a tab that is not open", async () => {
    const api = makeApi();
    useTabsStore.setState({ tabs: [TAB("a")], activeTab: "a" });
    await useTabsStore.getState().closeTab("gone");
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(["a"]);
    expect(api.tab.close).toHaveBeenCalledWith("gone");
  });
});
