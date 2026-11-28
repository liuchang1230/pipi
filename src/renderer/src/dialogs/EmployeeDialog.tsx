/**
 * EmployeeDialog.tsx — 新建员工的对话框（ADR 0033）。
 *
 * 辖区三选一（本机目录 / WSL 发行版 / 远程目标），定时两档（每日 HH:MM /
 * 间隔小时），任务提示词是无人值守轮次的任务（可空）。自含模块：状态不回流
 * App（invariants 硬规则），提交走 employeesStore.submitDialog。
 */
import { useEffect, useState } from "react";
import { useOverlayDismiss } from "../components/overlay-dismiss";
import { useEmployeesStore } from "../stores/employeesStore";
import type { EmployeeTerritory } from "../../../shared/employees";

type TerritoryTab = "local" | "wsl" | "remote";

export function EmployeeDialog() {
  const dialog = useEmployeesStore((s) => s.dialog);
  const patchDialog = useEmployeesStore((s) => s.patchDialog);
  const closeDialog = useEmployeesStore((s) => s.closeDialog);
  const submitDialog = useEmployeesStore((s) => s.submitDialog);
  const [territoryTab, setTerritoryTab] = useState<TerritoryTab>("local");
  const [localCwd, setLocalCwd] = useState("");
  const [wslDistro, setWslDistro] = useState("");
  const [wslPath, setWslPath] = useState("");
  const [remoteHost, setRemoteHost] = useState("");
  const [remoteUser, setRemoteUser] = useState("");
  const [remotePort, setRemotePort] = useState("22");
  const [remotePath, setRemotePath] = useState("");
  const [scheduleTab, setScheduleTab] = useState<"none" | "daily" | "interval">("none");
  const [dailyAt, setDailyAt] = useState("09:00");
  const [everyHours, setEveryHours] = useState("24");
  const [wslDistros, setWslDistros] = useState<Array<{ name: string; default: boolean; running: boolean; version: number }>>([]);
  const overlayDismiss = useOverlayDismiss(() => closeDialog());

  useEffect(() => {
    window.api.wsl.listDistros().then(setWslDistros).catch(() => setWslDistros([]));
  }, []);

  const pickLocalDir = async () => {
    const dir = await window.api.selectDir();
    if (dir) setLocalCwd(dir);
  };

  const buildTerritory = (): EmployeeTerritory | null => {
    if (territoryTab === "local") return localCwd ? { kind: "local", cwd: localCwd } : null;
    if (territoryTab === "wsl") return wslDistro ? { kind: "wsl", distro: wslDistro, cwd: wslPath || "~" } : null;
    if (!remoteHost || !remoteUser || !remotePath) return null;
    const port = Number(remotePort);
    return { kind: "remote", host: remoteHost, user: remoteUser, port: Number.isFinite(port) && port > 0 ? port : 22, path: remotePath };
  };

  const buildSchedule = () => {
    if (scheduleTab === "daily") return { kind: "daily" as const, at: dailyAt };
    if (scheduleTab === "interval") {
      const hours = Number(everyHours);
      return Number.isFinite(hours) ? { kind: "interval" as const, everyHours: hours } : null;
    }
    return null;
  };

  const submit = () => {
    const territory = buildTerritory();
    if (!territory) {
      patchDialog({ error: territoryTab === "local" ? "选一个本机工作目录" : territoryTab === "wsl" ? "选一个 WSL 发行版" : "远程目标需要主机、用户与路径" });
      return;
    }
    const schedule = buildSchedule();
    if (scheduleTab !== "none" && !schedule) {
      patchDialog({ error: scheduleTab === "daily" ? "时间格式 HH:MM" : "间隔小时数无效（1–168）" });
      return;
    }
    patchDialog({ territory, schedule });
    void submitDialog();
  };

  // submitDialog 异步读取 store 里的 territory/schedule（上面的 patch 先落盘再提交）。
  if (!dialog.open) return null;
  return (
    <div className="dialog-overlay" {...overlayDismiss}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-title">新建员工</div>
        <div className="dialog-body">
          <label>
            名字
            <input className="dialog-input" value={dialog.name} onChange={(e) => patchDialog({ name: e.target.value })} placeholder="如：巡检员" autoFocus />
          </label>
          <label>
            岗位描述
            <input className="dialog-input" value={dialog.role} onChange={(e) => patchDialog({ role: e.target.value })} placeholder="如：定时巡检磁盘、服务与日志错误，只报告不修改" />
          </label>
          <label>
            辖区（工作目标）
            <div className="settings-tabs" role="tablist" aria-label="辖区类型">
              {([
                ["local", "本机目录"],
                ["wsl", "WSL"],
                ["remote", "远程"],
              ] as const).map(([id, label]) => (
                <button key={id} role="tab" aria-selected={territoryTab === id} className={`settings-tab${territoryTab === id ? " active" : ""}`} onClick={() => setTerritoryTab(id)}>
                  {label}
                </button>
              ))}
            </div>
            {territoryTab === "local" && (
              <div className="dialog-target-row">
                <input className="dialog-input" value={localCwd} onChange={(e) => setLocalCwd(e.target.value)} placeholder="选择或输入本机目录" />
                <button className="btn btn-small" onClick={() => void pickLocalDir()}>
                  选择…
                </button>
              </div>
            )}
            {territoryTab === "wsl" && (
              <>
                <select className="dialog-input" value={wslDistro} onChange={(e) => setWslDistro(e.target.value)}>
                  <option value="">选择发行版</option>
                  {wslDistros.map((d) => (
                    <option key={d.name} value={d.name}>
                      {d.default ? "★ " : ""}
                      {d.name}
                      {d.running ? " (运行中)" : ""} — WSL{d.version}
                    </option>
                  ))}
                </select>
                <input className="dialog-input" value={wslPath} onChange={(e) => setWslPath(e.target.value)} placeholder="发行版内工作路径（可选，默认 ~）" />
              </>
            )}
            {territoryTab === "remote" && (
              <>
                <input className="dialog-input" value={remoteHost} onChange={(e) => setRemoteHost(e.target.value)} placeholder="192.168.1.100 或 myserver.com" />
                <input className="dialog-input" value={remoteUser} onChange={(e) => setRemoteUser(e.target.value)} placeholder="用户名" />
                <input className="dialog-input" value={remotePort} onChange={(e) => setRemotePort(e.target.value)} placeholder="22" type="number" />
                <input className="dialog-input" value={remotePath} onChange={(e) => setRemotePath(e.target.value)} placeholder="/home/user/project" />
              </>
            )}
          </label>
          <label>
            定时任务
            <div className="settings-tabs" role="tablist" aria-label="定时类型">
              {([
                ["none", "不定时"],
                ["daily", "每天"],
                ["interval", "间隔"],
              ] as const).map(([id, label]) => (
                <button key={id} role="tab" aria-selected={scheduleTab === id} className={`settings-tab${scheduleTab === id ? " active" : ""}`} onClick={() => setScheduleTab(id)}>
                  {label}
                </button>
              ))}
            </div>
            {scheduleTab === "daily" && (
              <input className="dialog-input" value={dailyAt} onChange={(e) => setDailyAt(e.target.value)} placeholder="09:00" />
            )}
            {scheduleTab === "interval" && (
              <input className="dialog-input" value={everyHours} onChange={(e) => setEveryHours(e.target.value)} placeholder="24" type="number" min={1} max={168} />
            )}
            <span className="dialog-hint">定时轮次无人值守：员工只读辖区、把报告写进自己的数据目录。app 开着才会触发；错过的任务在下次启动时补跑一次。</span>
          </label>
          <label>
            任务提示词 <span className="dialog-hint">（可选，无人值守轮次要员工做的事）</span>
            <input className="dialog-input" value={dialog.taskPrompt} onChange={(e) => patchDialog({ taskPrompt: e.target.value })} placeholder="如：巡检磁盘占用、失败服务与今天的错误日志" />
          </label>
          {dialog.error && <p className="dialog-note dialog-error">{dialog.error}</p>}
          <p className="dialog-note">
            员工有自己的数据目录（人设、记忆、报告都住在里面），会话是任务级的：连续性靠记忆，不靠会话历史。模型跟随全局模型配置。
          </p>
        </div>
        <div className="dialog-actions">
          <button className="btn" onClick={() => closeDialog()}>
            取消
          </button>
          <button className="btn btn-primary" disabled={dialog.busy || !dialog.name.trim()} onClick={submit}>
            {dialog.busy ? "创建中…" : "创建员工"}
          </button>
        </div>
      </div>
    </div>
  );
}
