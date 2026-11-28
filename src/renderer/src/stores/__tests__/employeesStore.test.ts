// employeesStore 的纪律：列表加载、创建提交、员工会话只传 employeeId、
// 失败显式进失败中心、删除先确认（invariants：跨面板数据在 store，App 不碰）。
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = {
  employee: {
    list: vi.fn(async (): Promise<Array<Record<string, unknown>>> => []),
    add: vi.fn(async (input: Record<string, unknown>) => ({ id: "employee-1", name: input.name, role: input.role, territory: input.territory, createdAt: 1, updatedAt: 1 })),
    update: vi.fn(async () => undefined),
    delete: vi.fn(async () => true),
  },
  tab: {
    create: vi.fn(async (opts: Record<string, unknown>) => {
      lastTabCreate = opts;
      return "tab-1";
    }),
  },
};
let lastTabCreate: Record<string, unknown> = {};

const failureReports: Array<{ title: string }> = [];
vi.stubGlobal("window", {
  api,
  confirm: async () => true,
});

vi.mock("../failureStore", () => ({
  useFailureStore: {
    getState: () => ({
      report: (input: { title?: string }) => {
        failureReports.push({ title: input.title ?? "" });
      },
    }),
  },
}));

const confirmCalls: Array<string> = [];
vi.mock("../confirmStore", () => ({
  askConfirm: async (req: { title: string }) => {
    confirmCalls.push(req.title);
    return true;
  },
}));

const showTabCalls: Array<Record<string, unknown>> = [];
vi.mock("../tabsStore", () => ({
  useTabsStore: {
    getState: () => ({
      cwd: "C:\\x",
      showTabImmediately: (tab: Record<string, unknown>, ctx: Record<string, unknown>) => showTabCalls.push({ tab, ctx }),
    }),
  },
}));

const { useEmployeesStore } = await import("../employeesStore");

beforeEach(() => {
  failureReports.length = 0;
  confirmCalls.length = 0;
  showTabCalls.length = 0;
  lastTabCreate = {};
  api.employee.list.mockClear();
  api.employee.add.mockClear();
  api.employee.delete.mockClear();
  api.tab.create.mockClear();
  const s = useEmployeesStore.getState();
  s.closeDialog();
  useEmployeesStore.setState({ employees: [], loading: false, loadedOnce: false });
});

describe("employeesStore", () => {
  it("refresh loads the list", async () => {
    api.employee.list.mockResolvedValueOnce([
      { id: "e1", name: "巡检员", role: "r", territory: { kind: "local", cwd: "D:\\w" }, createdAt: 1, updatedAt: 1, agentDir: "C:\\ud\\employees\\e1" },
    ]);
    await useEmployeesStore.getState().refresh();
    expect(useEmployeesStore.getState().employees).toHaveLength(1);
    expect(useEmployeesStore.getState().loadedOnce).toBe(true);
  });

  it("refresh failure is visible in the failure center", async () => {
    api.employee.list.mockRejectedValueOnce(new Error("磁盘坏"));
    await useEmployeesStore.getState().refresh();
    expect(failureReports.some((f) => f.title.includes("员工列表"))).toBe(true);
    expect(useEmployeesStore.getState().loadedOnce).toBe(true);
  });

  it("submitDialog sends name/role/territory/schedule and refreshes", async () => {
    useEmployeesStore.setState({
      dialog: {
        open: true,
        name: "巡检员",
        role: "巡检",
        territory: { kind: "local", cwd: "D:\\w" },
        schedule: { kind: "daily", at: "09:00" },
        taskPrompt: "巡检磁盘",
        error: null,
        busy: false,
      },
    });
    await useEmployeesStore.getState().submitDialog();
    expect(api.employee.add).toHaveBeenCalledTimes(1);
    expect(api.employee.add.mock.calls[0][0]).toMatchObject({
      name: "巡检员",
      role: "巡检",
      territory: { kind: "local", cwd: "D:\\w" },
      schedule: { kind: "daily", at: "09:00" },
      taskPrompt: "巡检磁盘",
    });
    expect(useEmployeesStore.getState().dialog.open).toBe(false);
  });

  it("submitDialog keeps the dialog with the error message on failure", async () => {
    api.employee.add.mockRejectedValueOnce(new Error("名字不能为空"));
    useEmployeesStore.setState({
      dialog: { open: true, name: "X", role: "r", territory: { kind: "local", cwd: "D:\\w" }, schedule: null, taskPrompt: "", error: null, busy: false },
    });
    await useEmployeesStore.getState().submitDialog();
    const d = useEmployeesStore.getState().dialog;
    expect(d.open).toBe(true);
    expect(d.error).toContain("名字");
    expect(d.busy).toBe(false);
  });

  it("newEmployeeSession only passes employeeId (main resolves territory + agentDir)", async () => {
    await useEmployeesStore.getState().newEmployeeSession({
      id: "e1",
      name: "巡检员",
      role: "r",
      territory: { kind: "local", cwd: "D:\\work" },
      createdAt: 1,
      updatedAt: 1,
      agentDir: "C:\\ud\\employees\\e1",
    });
    expect(lastTabCreate.employeeId).toBe("e1");
    expect(lastTabCreate.cwd).toBe(".");
    expect(showTabCalls).toHaveLength(1);
  });

  it("newEmployeeSession for WSL/remote show the right display contexts", async () => {
    await useEmployeesStore.getState().newEmployeeSession({
      id: "e2",
      name: "49 巡检",
      role: "r",
      territory: { kind: "remote", host: "192.168.10.49", user: "crscu", port: 22, path: "/home/crscu/repo" },
      createdAt: 1,
      updatedAt: 1,
    });
    expect(lastTabCreate.employeeId).toBe("e2");
    expect(showTabCalls[0].tab).toMatchObject({ isRemote: true, remoteHost: "192.168.10.49" });
  });

  it("remove asks for confirmation before deleting", async () => {
    await useEmployeesStore.getState().remove({
      id: "e1",
      name: "巡检员",
      role: "r",
      territory: { kind: "local", cwd: "D:\\w" },
      createdAt: 1,
      updatedAt: 1,
    });
    expect(confirmCalls[0]).toContain("巡检员");
    expect(api.employee.delete).toHaveBeenCalledWith("e1");
  });
});
