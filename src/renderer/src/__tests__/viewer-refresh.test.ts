// Refresh = re-read the shown file from its OWN origin (tab / profile /
// preview root recorded on the file), never from the current tree origin or
// the active tab — the user may have switched either since opening.
// Also: refresh must not clobber the preview with a placeholder task, must
// keep the auto-follow pin, must clear a previous read's error, and the wait
// is registry-managed (bounded, no eternal spinner).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stopTaskTimerForTests, useTasksStore } from "../stores/tasksStore";
import { useTabsStore } from "../stores/tabsStore";
import { useTreeStore } from "../stores/treeStore";
import { useViewerStore, VIEWER_REFRESH_TASK } from "../stores/viewerStore";

function makeApi(overrides: Record<string, unknown> = {}) {
  const api = {
    file: { read: vi.fn(async () => ({ content: "", bytes: 0, isBinary: false })) },
    ...overrides,
  };
  (globalThis as { window?: unknown }).window = { api };
  return api;
}

const READ_OK = { content: "hello", bytes: 5, isBinary: false };

beforeEach(() => {
  useTasksStore.setState({ tasks: {} });
  useTreeStore.setState({ tree: [], expanded: new Set(), fileTreeStatus: "idle", fileTreeError: null, remoteTreeCache: {}, treeOrigin: null });
  useTabsStore.setState({ activeTab: "t2", isRemote: false, cwd: "/other" });
});

afterEach(() => {
  stopTaskTimerForTests();
  vi.useRealTimers();
});

describe("viewerStore.refreshFile", () => {
  it("re-reads from the file's own origin, not the active tab or tree origin", async () => {
    const api = makeApi({ file: { read: vi.fn(async () => ({ ...READ_OK })) } });
    useViewerStore.setState({
      currentFile: {
        path: "src/a.ts", content: "old", bytes: 3, isBinary: false, followed: false,
        tabId: "t1", rootPath: "/preview-root", source: "local", sourceLabel: "/preview-root",
      },
    });

    await useViewerStore.getState().refreshFile();

    expect(api.file.read).toHaveBeenCalledExactlyOnceWith("t1", "src/a.ts", "/preview-root");
    const cur = useViewerStore.getState().currentFile!;
    expect(cur.content).toBe("hello");
    expect(cur.tabId).toBe("t1");
    expect(cur.rootPath).toBe("/preview-root");
    expect(cur.error).toBeUndefined();
  });

  it("resolves remote and WSL files through their recorded profiles", async () => {
    const api = makeApi({ file: { read: vi.fn(async () => ({ ...READ_OK })) } });
    useViewerStore.setState({
      currentFile: {
        path: "/srv/x.log", content: "old", bytes: 3, isBinary: false, followed: true,
        remote: { host: "h", user: "u", port: 22 }, source: "remote", sourceLabel: "h",
      },
    });

    await useViewerStore.getState().refreshFile();

    expect(api.file.read).toHaveBeenCalledWith({ remote: { host: "h", user: "u", port: 22 } }, "/srv/x.log", undefined);
    expect(useViewerStore.getState().currentFile!.followed).toBe(true); // pin kept
  });

  it("a read error keeps the shown content and reports a toast instead of clobbering the preview", async () => {
    makeApi({ file: { read: vi.fn(async () => ({ content: "", bytes: 0, isBinary: false, error: "ENOENT" })) } });
    useViewerStore.setState({
      currentFile: {
        path: "a.ts", content: "old", bytes: 3, isBinary: false, followed: false,
        tabId: "t1", source: "local", sourceLabel: "",
      },
    });

    await useViewerStore.getState().refreshFile();

    const cur = useViewerStore.getState().currentFile!;
    expect(cur.content).toBe("old");
    expect(cur.error).toBeUndefined();
    // A read failure is a UI-level error (toast), not a task failure — same
    // convention as openFile's ENOENT pane.
    expect(useTasksStore.getState().tasks[VIEWER_REFRESH_TASK]?.phase).toBe("done");
  });

  it("a successful refresh clears a previous open's error (retry path)", async () => {
    makeApi({ file: { read: vi.fn(async () => ({ ...READ_OK })) } });
    useViewerStore.setState({
      currentFile: {
        path: "a.ts", content: "", bytes: 0, isBinary: false, followed: false,
        error: "ENOENT: no such file", tabId: "t1", source: "local", sourceLabel: "",
      },
    });

    await useViewerStore.getState().refreshFile();

    const cur = useViewerStore.getState().currentFile!;
    expect(cur.error).toBeUndefined();
    expect(cur.content).toBe("hello");
  });

  it("refreshing with no open file is a no-op", async () => {
    const api = makeApi();
    useViewerStore.setState({ currentFile: null });
    await useViewerStore.getState().refreshFile();
    expect(api.file.read).not.toHaveBeenCalled();
  });

  it("a hung refresh lands in a terminal task error (no eternal spinner)", async () => {
    vi.useFakeTimers();
    makeApi({ file: { read: vi.fn(() => new Promise(() => {})) } });
    useViewerStore.setState({
      currentFile: { path: "a.ts", content: "old", bytes: 3, isBinary: false, followed: false, tabId: "t1", source: "local", sourceLabel: "" },
    });

    void useViewerStore.getState().refreshFile();
    await vi.advanceTimersByTimeAsync(500);
    expect(useTasksStore.getState().tasks[VIEWER_REFRESH_TASK]?.phase).toBe("running");

    await vi.advanceTimersByTimeAsync(31_000);
    const task = useTasksStore.getState().tasks[VIEWER_REFRESH_TASK]!;
    expect(task.phase).toBe("error");
    expect(task.error?.code).toBe("timeout");
    expect(task.retry).toBeTypeOf("function");
    // The stale preview content is still shown.
    expect(useViewerStore.getState().currentFile!.content).toBe("old");
  });
});
