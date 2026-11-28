// 员工实体的存储纪律：与 projects.json 同一套（json-store：原子写、损坏封锁、
// 损坏上报）。「 amplifier」教训在这里同样适用——坏文件读出空列表后，下一次
// add 绝不能把空列表写回去。见 src/main/json-store.ts 头注、ADR 0033 决策 2。
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetJsonStoreForTests } from "../json-store";
import type { EmployeeTerritory } from "../../shared/employees";

let userData = "";
vi.mock("electron", () => ({
  app: {
    getPath: (name: string) => (name === "home" ? userData : userData),
    getAppPath: () => "C:\\fake\\app",
  },
}));

const { addEmployee, listEmployees, getEmployee, updateEmployee, deleteEmployee, markEmployeeRunOutcome, employeeAgentDir, onEmployeesCorrupt } = await import("../employees");

const employeesFile = () => join(userData, "employees.json");
const localTerritory: EmployeeTerritory = { kind: "local", cwd: "D:\\work\\repo" };
const remoteTerritory: EmployeeTerritory = { kind: "remote", host: "192.168.10.49", user: "crscu", port: 22, path: "/home/crscu/repo" };

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), "pipi-employees-"));
  resetJsonStoreForTests();
});
afterEach(() => {
  resetJsonStoreForTests();
  rmSync(userData, { recursive: true, force: true });
});

describe("employee store", () => {
  it("adds, lists and gets an employee with a local agentDir", () => {
    const created = addEmployee({ name: "巡检员", role: "定时巡检磁盘与服务", territory: localTerritory });
    expect(created.id).toMatch(/^employee-/);
    expect(created.name).toBe("巡检员");
    expect(created.agentDir).toBe(employeeAgentDir(created.id));
    expect(existsSync(employeeAgentDir(created.id))).toBe(true);

    const list = listEmployees();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(created.id);
    expect(getEmployee(created.id)?.role).toBe("定时巡检磁盘与服务");
  });

  it("remote employees get no local agentDir and no local directory", () => {
    const created = addEmployee({ name: "49 巡检", role: "巡检 49", territory: remoteTerritory });
    expect(created.agentDir).toBeUndefined();
    expect(existsSync(employeeAgentDir(created.id))).toBe(false);
  });

  it("rejects empty names, broken territories and broken schedules", () => {
    expect(() => addEmployee({ name: "  ", role: "r", territory: localTerritory })).toThrow(/名字/);
    expect(() => addEmployee({ name: "x", role: "r", territory: { kind: "local", cwd: "" } })).toThrow(/辖区/);
    expect(() => addEmployee({ name: "x", role: "r", territory: { kind: "remote", host: "h", user: "u", port: 22, path: "" } })).toThrow(/辖区/);
    expect(() => addEmployee({ name: "x", role: "r", territory: localTerritory, schedule: { kind: "daily", at: "25:00" } })).toThrow(/定时/);
    expect(() => addEmployee({ name: "x", role: "r", territory: localTerritory, schedule: { kind: "interval", everyHours: 0 } })).toThrow(/定时/);
    expect(listEmployees()).toHaveLength(0);
  });

  it("updates persona fields and clears the schedule with null", () => {
    const created = addEmployee({ name: "A", role: "旧岗位", territory: localTerritory, schedule: { kind: "daily", at: "09:00" } });
    const updated = updateEmployee(created.id, { role: "新岗位", schedule: null, taskPrompt: "巡检磁盘" });
    expect(updated?.role).toBe("新岗位");
    expect(updated?.schedule).toBeUndefined();
    expect(updated?.taskPrompt).toBe("巡检磁盘");
    expect(getEmployee(created.id)?.updatedAt).toBeGreaterThanOrEqual(created.updatedAt);
  });

  it("markEmployeeRunOutcome: ok clears the failure streak; failures advance lastRunAt and count up", () => {
    const created = addEmployee({ name: "A", role: "r", territory: localTerritory });
    expect(markEmployeeRunOutcome(created.id, 1000, { ok: false, error: "boom" })).toBe(true);
    expect(getEmployee(created.id)?.lastRunStatus).toBe("failed");
    expect(getEmployee(created.id)?.consecutiveFailures).toBe(1);
    expect(markEmployeeRunOutcome(created.id, 2000, { ok: false })).toBe(true);
    expect(getEmployee(created.id)?.consecutiveFailures).toBe(2);
    expect(markEmployeeRunOutcome(created.id, 3000, { ok: true })).toBe(true);
    expect(getEmployee(created.id)?.lastRunStatus).toBe("ok");
    expect(getEmployee(created.id)?.lastRunError).toBeUndefined();
    expect(getEmployee(created.id)?.consecutiveFailures).toBe(0);
    expect(markEmployeeRunOutcome("nope", 1234, { ok: true })).toBe(false);
  });

  it("delete removes only the record, leaving the agentDir for the user", () => {
    const created = addEmployee({ name: "A", role: "r", territory: localTerritory });
    expect(deleteEmployee(created.id)).toBe(true);
    expect(deleteEmployee(created.id)).toBe(false);
    expect(listEmployees()).toHaveLength(0);
    expect(existsSync(employeeAgentDir(created.id))).toBe(true);
  });

  it("a corrupt file is read as empty, reported, moved aside, and blocks writes", () => {
    const created = addEmployee({ name: "A", role: "r", territory: localTerritory });
    writeFileSync(employeesFile(), "[{broken");

    // json-store reports on the FIRST read that discovers the corruption and
    // moves the bytes aside (.corrupt-<ts>) — attach before reading.
    let reported: { file: string; reason: string } | undefined;
    const off = onEmployeesCorrupt((r) => (reported = r));
    expect(listEmployees()).toEqual([]);
    off();

    expect(reported?.file).toBe(employeesFile());
    expect(reported?.reason).toBeTruthy();
    // bytes preserved for recovery, target gone (so no silent overwrite later)
    expect(existsSync(employeesFile())).toBe(false);
    const corruptCopy = readdirSync(userData).find((f) => f.startsWith("employees.json.corrupt-"));
    expect(corruptCopy).toBeTruthy();
    expect(readFileSync(join(userData, corruptCopy!), "utf8")).toBe("[{broken");

    // The amplifier: adding after a corrupt read must be refused, not write
    // [] + new (the old record in .corrupt-* would be orphaned).
    expect(() => addEmployee({ name: "B", role: "r", territory: localTerritory })).toThrow(/损坏/);
    expect(updateEmployee(created.id, { role: "x" })).toBeUndefined();
  });
});
