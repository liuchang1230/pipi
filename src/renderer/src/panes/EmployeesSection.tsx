/**
 * EmployeesSection.tsx — 侧栏「员工」区（ADR 0033；会话挂员工轴，2026-11-07 定案）。
 *
 * 员工行是一个**完整的容器**：展开 = 该员工的会话历史（员工 agentDir 作用域的
 * 权威读，经 `employee:sessions`）+ 定时状态。与项目行不再是复制品关系——项目行
 * 展开的是宿主 agentDir 里「你的」会话，员工行展开的是员工自己 agentDir 里的。
 * 新对话（+）与删除保留；数据目录按钮仅本机员工（远程的记忆/报告在目标机上，
 * 不画假按钮——invariants「控件不得假装有选择」）。
 */
import { useEffect, useState } from "react";
import { Icon } from "../components/Icon";
import { useEmployeesStore } from "../stores/employeesStore";
import { employeeTerritoryLabel } from "../../../shared/employees";
import type { EmployeeListItem } from "../../../shared/employees";
import type { SessionItemLite } from "../stores/employeesStore";
import { EMPLOYEE_FEEDBACK_LABELS } from "../../../shared/employees";
import type { EmployeeFeedbackVerdict } from "../../../shared/employees";

function scheduleLabel(employee: EmployeeListItem): string {
  if (!employee.schedule) return "不定时";
  return employee.schedule.kind === "daily" ? `每天 ${employee.schedule.at}` : `每 ${employee.schedule.everyHours} 小时`;
}

function relativeTime(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

function sessionTitle(s: SessionItemLite): string {
  if (s.name) return s.name;
  if (s.firstMessage) return s.firstMessage;
  return s.path.replace(/\\/g, "/").split("/").pop()?.replace(/\.jsonl$/i, "") || "会话";
}

export function EmployeesSection() {
  const employees = useEmployeesStore((s) => s.employees);
  const loading = useEmployeesStore((s) => s.loading);
  const loadedOnce = useEmployeesStore((s) => s.loadedOnce);
  const expanded = useEmployeesStore((s) => s.expanded);
  const sessionsByEmployee = useEmployeesStore((s) => s.sessionsByEmployee);
  const sessionsLoading = useEmployeesStore((s) => s.sessionsLoading);
  const refresh = useEmployeesStore((s) => s.refresh);
  const toggleExpanded = useEmployeesStore((s) => s.toggleExpanded);
  const openDialog = useEmployeesStore((s) => s.openDialog);
  const newEmployeeSession = useEmployeesStore((s) => s.newEmployeeSession);
  const openEmployeeSession = useEmployeesStore((s) => s.openEmployeeSession);
  const remove = useEmployeesStore((s) => s.remove);
  const reportsByEmployee = useEmployeesStore((s) => s.reportsByEmployee);
  const reportsLoading = useEmployeesStore((s) => s.reportsLoading);
  const sendReportFeedback = useEmployeesStore((s) => s.sendReportFeedback);
  // 展开状态变化时重渲染（Set 是引用相等的）
  const [, bump] = useState(0);
  useEffect(() => {
    if (!loadedOnce) void refresh();
  }, [loadedOnce, refresh]);
  useEffect(() => useEmployeesStore.subscribe(() => bump((n) => n + 1)), []);

  const openDataDir = (employee: EmployeeListItem) => {
    if (!employee.agentDir) return;
    void window.api.file.reveal({ rootPath: employee.agentDir, relPath: "." });
  };

  return (
    <div className="group-block">
      <div className="group-title group-title-row">
        <span className="group-title-label">
          <Icon name="robot" />
          员工
        </span>
        <button className="group-add" onClick={() => openDialog()} title="新建员工">
          +
        </button>
      </div>
      {employees.length === 0 ? (
        <div className="placeholder">{loading && !loadedOnce ? "（读取中…）" : "（暂无员工，点 + 新建）"}</div>
      ) : (
        employees.map((employee) => {
          const isOpen = expanded.has(employee.id);
          const sessions = sessionsByEmployee[employee.id] ?? [];
          const loadingSessions = !!sessionsLoading[employee.id];
          return (
            <div key={employee.id} className="project-group">
              <div
                className="project-row"
                onClick={() => void toggleExpanded(employee.id)}
                title={`${employee.role || "（无岗位描述）"}\n辖区：${employeeTerritoryLabel(employee.territory)}\n定时：${scheduleLabel(employee)}${employee.lastRunStatus === "failed" ? `\n上次定时轮次：失败${employee.consecutiveFailures && employee.consecutiveFailures > 1 ? `（连续 ${employee.consecutiveFailures} 次）` : ""}` : employee.lastRunStatus === "unverified" ? "\n上次定时轮次：未验收（整轮未执行任何检查命令）" : employee.lastRunStatus === "ok" ? "\n上次定时轮次：完成" : ""}`}
              >
                <span className="tree-chevron">{isOpen ? "▾" : "▸"}</span>
                <span className="project-icon">
                  <Icon name="robot" />
                </span>
                <span className="project-name">{employee.name}</span>
                {employee.lastRunStatus === "failed" && (
                  <span className="session-fork-badge" style={{ color: "var(--danger, #e5534b)" }} title={employee.lastRunError || "上次定时轮次失败"}>
                    失败{employee.consecutiveFailures && employee.consecutiveFailures > 1 ? ` ×${employee.consecutiveFailures}` : ""}
                  </span>
                )}
                {employee.lastRunStatus === "unverified" && (
                  <span className="session-fork-badge" style={{ color: "var(--warning, #d29922)" }} title={employee.lastRunError || "上次定时轮次未验收：整轮未执行任何检查命令"}>
                    未验收
                  </span>
                )}
                <button
                  className="row-action"
                  onClick={(e) => {
                    e.stopPropagation();
                    void newEmployeeSession(employee);
                  }}
                  title="新对话"
                >
                  +
                </button>
                {employee.agentDir && (
                  <button
                    className="row-action"
                    onClick={(e) => {
                      e.stopPropagation();
                      openDataDir(employee);
                    }}
                    title="打开数据目录（人设 / 记忆 / 报告）"
                  >
                    <Icon name="folder" />
                  </button>
                )}
                <button
                  className="row-delete"
                  onClick={(e) => {
                    e.stopPropagation();
                    void remove(employee);
                  }}
                  title="删除员工"
                >
                  ×
                </button>
              </div>
              {isOpen && (
                <div className="project-sessions">
                  <div className="remote-project-path">
                    {employeeTerritoryLabel(employee.territory)} · {scheduleLabel(employee)}
                  </div>
                  {loadingSessions ? (
                    <div className="placeholder">（读取会话…）</div>
                  ) : sessions.length === 0 ? (
                    <div className="placeholder">（还没有会话，点 + 开始）</div>
                  ) : (
                    sessions.slice(0, 30).map((session) => (
                      <div
                        key={session.path}
                        className="session-row"
                        data-session-path={session.path}
                        onClick={() => void openEmployeeSession(employee, session)}
                        title={session.firstMessage || sessionTitle(session)}
                      >
                        <div className="session-body">
                          <div className="session-preview">{sessionTitle(session)}</div>
                          <div className="session-meta">
                            <span>{session.messageCount > 0 ? `${session.messageCount} 条` : "…"}</span>
                            <span>{relativeTime(session.mtime)}</span>
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                  <div className="remote-project-path">报告（无人值守轮次的产出）</div>
                  {reportsLoading[employee.id] ? (
                    <div className="placeholder">（读取报告…）</div>
                  ) : (reportsByEmployee[employee.id] ?? []).length === 0 ? (
                    <div className="placeholder">（还没有报告；定时轮次跑完会出现在这里）</div>
                  ) : (
                    (reportsByEmployee[employee.id] ?? []).slice(0, 15).map((report) => (
                      <div key={report.name} className="session-row" title={report.name}>
                        <div className="session-body">
                          <div className="session-preview">{report.name.replace(/\.md$/i, "")}</div>
                          <div className="session-meta">
                            {report.verdict ? <span>{EMPLOYEE_FEEDBACK_LABELS[report.verdict]}</span> : <span>待回执</span>}
                            <span>{relativeTime(report.mtime)}</span>
                          </div>
                        </div>
                        {!report.verdict && (
                          <span className="report-feedback" onClick={(e) => e.stopPropagation()}>
                            {(Object.keys(EMPLOYEE_FEEDBACK_LABELS) as EmployeeFeedbackVerdict[]).map((v) => (
                              <button key={v} className="row-action" style={{ fontSize: 10 }} onClick={() => void sendReportFeedback(employee.id, report.name, v)} title={EMPLOYEE_FEEDBACK_LABELS[v]}>
                                {EMPLOYEE_FEEDBACK_LABELS[v]}
                              </button>
                            ))}
                          </span>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
