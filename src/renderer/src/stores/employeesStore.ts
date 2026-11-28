/**
 * employeesStore.ts — 员工列表与 CRUD 的渲染层状态（ADR 0033）。
 *
 * 纪律：store action 收动作（跨面板数据不进 App useState——invariants 硬规则）；
 * `set` 一律函数式更新；失败显式可见（对话框内联错误文案 + 失败中心）。
 * 会话的打开动作（newEmployeeSession）走 tabsStore/sessionsStore 的同一模式：
 * tab.create(employeeId) 由 main 解析辖区与 agentDir，渲染层只传 id。
 */
import { create } from "zustand";
import type { EmployeeListItem, NewEmployee, EmployeeTerritory } from "../../../shared/employees";
import type { SessionListItem } from "../../../shared/api";
import type { EmployeeReportEntry, EmployeeFeedbackVerdict } from "../../../shared/employees";
import { useTabsStore } from "./tabsStore";
import { useFailureStore } from "./failureStore";
import { askConfirm } from "./confirmStore";

export type SessionItemLite = SessionListItem;

export interface EmployeeDialogState {
  open: boolean;
  name: string;
  role: string;
  territory: EmployeeTerritory | null;
  schedule: { kind: "daily"; at: string } | { kind: "interval"; everyHours: number } | null;
  taskPrompt: string;
  error: string | null;
  busy: boolean;
}

const emptyDialog: EmployeeDialogState = {
  open: false,
  name: "",
  role: "",
  territory: null,
  schedule: null,
  taskPrompt: "",
  error: null,
  busy: false,
};

export const useEmployeesStore = create<
  {
    employees: EmployeeListItem[];
    loading: boolean;
    loadedOnce: false | true;
    dialog: EmployeeDialogState;
    /** 展开的员工行（每员工一条会话列表 + 拉取状态；列表在员工 agentDir 作用域）。 */
    expanded: Set<string>;
    sessionsByEmployee: Record<string, SessionItemLite[]>;
    sessionsLoading: Record<string, boolean>;
    /** 报告时间线（展开的员工行的第二段；含回执）。 */
    reportsByEmployee: Record<string, EmployeeReportEntry[]>;
    reportsLoading: Record<string, boolean>;
    loadReports: (id: string) => Promise<void>;
    sendReportFeedback: (id: string, reportName: string, verdict: EmployeeFeedbackVerdict) => Promise<void>;
    refresh: () => Promise<void>;
    toggleExpanded: (id: string) => Promise<void>;
    openDialog: (init?: Partial<EmployeeDialogState>) => void;
    closeDialog: () => void;
    patchDialog: (patch: Partial<EmployeeDialogState>) => void;
    submitDialog: () => Promise<void>;
    remove: (employee: EmployeeListItem) => Promise<void>;
    newEmployeeSession: (employee: EmployeeListItem) => Promise<void>;
    openEmployeeSession: (employee: EmployeeListItem, session: SessionItemLite) => Promise<void>;
  }
>((set, get) => ({
  employees: [],
  loading: false,
  loadedOnce: false,
  dialog: { ...emptyDialog },
  expanded: new Set<string>(),
  sessionsByEmployee: {},
  sessionsLoading: {},
  reportsByEmployee: {},
  reportsLoading: {},

  loadReports: async (id) => {
    set((s) => ({ reportsLoading: { ...s.reportsLoading, [id]: true } }));
    try {
      const reports = await window.api.employee.reports(id);
      set((s) => ({ reportsByEmployee: { ...s.reportsByEmployee, [id]: reports }, reportsLoading: { ...s.reportsLoading, [id]: false } }));
    } catch (e) {
      set((s) => ({ reportsLoading: { ...s.reportsLoading, [id]: false } }));
      useFailureStore.getState().report({ error: e, title: "员工报告读取失败", cause: "报告目录在员工的 agentDir 里；本机员工可点数据目录直接查看。" });
    }
  },

  sendReportFeedback: async (id, reportName, verdict) => {
    try {
      const result = await window.api.employee.sendReportFeedback(id, reportName, verdict);
      if (!result.ok) {
        useFailureStore.getState().report({ error: new Error(result.error ?? "回执写入失败"), title: "报告回执写入失败", cause: "回执会追加进员工 agentDir 的 feedback.md。" });
        return;
      }
      await get().loadReports(id);
    } catch (e) {
      useFailureStore.getState().report({ error: e, title: "报告回执写入失败", cause: "重试一次；远程员工需要目标机可达。" });
    }
  },

  toggleExpanded: async (id) => {
    const isOpen = get().expanded.has(id);
    const next = new Set(get().expanded);
    if (isOpen) {
      next.delete(id);
      set(() => ({ expanded: next }));
      return;
    }
    next.add(id);
    set((s) => ({ expanded: next, sessionsLoading: { ...s.sessionsLoading, [id]: true } }));
    void get().loadReports(id);
    try {
      const sessions = await window.api.employee.sessions(id);
      set((s) => ({ sessionsByEmployee: { ...s.sessionsByEmployee, [id]: sessions }, sessionsLoading: { ...s.sessionsLoading, [id]: false } }));
    } catch (e) {
      set((s) => ({ sessionsLoading: { ...s.sessionsLoading, [id]: false } }));
      useFailureStore.getState().report({ error: e, title: "员工会话历史读取失败", cause: "员工数据目录可能不可达。" });
    }
  },

  refresh: async () => {
    set(() => ({ loading: true }));
    try {
      const employees = await window.api.employee.list();
      set(() => ({ employees, loading: false, loadedOnce: true }));
    } catch (e) {
      set(() => ({ loading: false, loadedOnce: true }));
      useFailureStore.getState().report({
        error: e,
        title: "员工列表读取失败",
        cause: "员工配置文件可能损坏；查看日志定位。",
      });
    }
  },

  openDialog: (init) => set((s) => ({ dialog: { ...emptyDialog, ...s.dialog, ...init, open: true, error: null } })),
  closeDialog: () => set(() => ({ dialog: { ...emptyDialog } })),
  patchDialog: (patch) => set((s) => ({ dialog: { ...s.dialog, ...patch } })),

  submitDialog: async () => {
    const d = get().dialog;
    if (d.busy) return;
    set((s) => ({ dialog: { ...s.dialog, busy: true, error: null } }));
    try {
      const input: NewEmployee = {
        name: d.name,
        role: d.role,
        territory: d.territory as NewEmployee["territory"],
        schedule: d.schedule ?? undefined,
        taskPrompt: d.taskPrompt || undefined,
      };
      await window.api.employee.add(input);
      await get().refresh();
      get().closeDialog();
    } catch (e) {
      set((s) => ({ dialog: { ...s.dialog, busy: false, error: e instanceof Error ? e.message : String(e) } }));
    }
  },

  remove: async (employee) => {
    const ok = await askConfirm({
      title: `删除员工「${employee.name}」？`,
      detail: "只删除实体记录。员工自己的记忆与报告（agentDir）会留在磁盘上，你可以手动处理。",
      confirmLabel: "删除",
      danger: true,
    });
    if (!ok) return;
    try {
      await window.api.employee.delete(employee.id);
      await get().refresh();
    } catch (e) {
      useFailureStore.getState().report({
        error: e,
        title: "删除员工失败",
        cause: "重试一次；若反复失败，查看日志。",
      });
    }
  },

  newEmployeeSession: async (employee) => {
    // 员工会话：main 侧按实体解析辖区与 agentDir（渲染层只传 id——同一事实源）。
    const label = `员工 · ${employee.name}`;
    const displayCwd = employee.territory.kind === "remote" ? employee.territory.path : employee.territory.cwd;
    try {
      const id = await window.api.tab.create({ cwd: ".", employeeId: employee.id, title: label });
      showEmployeeTab(employee, id, label, displayCwd);
    } catch (e) {
      useFailureStore.getState().report({
        error: e,
        title: `员工会话打开失败（${employee.name}）`,
        cause: "目标机可能不可达；稍后重试。",
      });
    }
  },

  openEmployeeSession: async (employee, session) => {
    // 已开过的会话直接激活（与 sessionsStore.openSession 同规则）。
    const existing = useTabsStore.getState().tabs.find((t) => t.sessionPath === session.path);
    if (existing) {
      const ok = await window.api.tab.activate(existing.id);
      if (ok) useTabsStore.getState().setActiveTab(existing.id);
      return;
    }
    const label = session.name || `员工 · ${employee.name}`;
    const displayCwd = employee.territory.kind === "remote" ? employee.territory.path : employee.territory.cwd;
    try {
      const id = await window.api.tab.create({
        cwd: ".",
        employeeId: employee.id,
        sessionPath: session.path,
        title: label,
      });
      showEmployeeTab(employee, id, label, displayCwd);
    } catch (e) {
      useFailureStore.getState().report({ error: e, title: "员工会话打开失败", cause: "会话文件可能已被移动或删除。" });
    }
  },
}));

/** 员工 tab 的乐观上屏（与 newProjectSession 的 showTabImmediately 同模式）。 */
function showEmployeeTab(employee: EmployeeListItem, id: string, label: string, displayCwd: string): void {
  if (employee.territory.kind === "wsl") {
    useTabsStore.getState().showTabImmediately(
      { id, cwd: displayCwd, title: label, isRemote: true, isWsl: true, wslDistro: employee.territory.distro, pi: true },
      { cwd: displayCwd, isRemote: true, remoteDir: displayCwd, remoteLabel: `WSL ${employee.territory.distro}` },
    );
  } else if (employee.territory.kind === "remote") {
    useTabsStore.getState().showTabImmediately(
      { id, cwd: displayCwd, title: label, isRemote: true, remoteHost: employee.territory.host, remoteUser: employee.territory.user, remotePort: employee.territory.port, pi: true },
      { cwd: displayCwd, isRemote: true, remoteDir: displayCwd, remoteLabel: `${employee.territory.user}@${employee.territory.host}` },
    );
  } else {
    useTabsStore.getState().showTabImmediately(
      { id, cwd: displayCwd, title: label, pi: true },
      { cwd: displayCwd, isRemote: false, remoteDir: null, remoteLabel: "" },
    );
  }
}
