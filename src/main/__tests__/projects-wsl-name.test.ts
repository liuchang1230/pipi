// WSL 项目名不带发行版前缀（2026-12-08，用户「WSL 下的会话没必要带
// Ubuntu-22.04 这个前缀」）：新条目名 = 路径末段（与本地/远程项目同一规则，
// 发行版上下文由侧栏 WSL 连接节点与标签企鹅图标承担）；旧条目里已存的
// `Ubuntu-22.04:agent` 在读入口剥一次。名字从不被反解析（去重键是
// distro+path），剥的是纯显示层——用户手改过的名字里不带前缀的原样保留。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetJsonStoreForTests } from "../json-store";

let userData = "";
vi.mock("electron", () => ({
  app: {
    getPath: () => userData,
    getAppPath: () => "C:\\fake\\app",
  },
}));

const { addWslProject, listProjects } = await import("../projects");

const projectsFile = () => join(userData, "projects.json");

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), "pipi-wsl-name-"));
  resetJsonStoreForTests();
});
afterEach(() => {
  resetJsonStoreForTests();
  rmSync(userData, { recursive: true, force: true });
});

describe("WSL 项目名", () => {
  it("新条目 = 路径末段，不带发行版前缀", () => {
    const entry = addWslProject("Ubuntu-22.04", "~/projects/agent");
    expect(entry.name).toBe("agent");
  });

  it("`~` 没有末段，退回发行版名", () => {
    const entry = addWslProject("Ubuntu-22.04", "~");
    expect(entry.name).toBe("Ubuntu-22.04");
  });

  it("旧条目里已存的前缀在读入口剥掉", () => {
    writeFileSync(
      projectsFile(),
      JSON.stringify([
        { id: "w1", type: "wsl", name: "Ubuntu-22.04:agent", distro: "Ubuntu-22.04", path: "~/projects/agent", createdAt: 1, updatedAt: 1 },
        { id: "l1", type: "local", name: "P1", cwd: "C:\\work\\p1", createdAt: 2, updatedAt: 2 },
      ]),
    );
    expect(listProjects().map((p) => p.name)).toEqual(["agent", "P1"]);
  });

  it("剥前缀后随下一次写盘落成新形状", () => {
    writeFileSync(
      projectsFile(),
      JSON.stringify([
        { id: "w1", type: "wsl", name: "Ubuntu-22.04:agent", distro: "Ubuntu-22.04", path: "~/projects/agent", createdAt: 1, updatedAt: 1 },
      ]),
    );
    listProjects();
    addWslProject("Ubuntu-22.04", "~/projects/app");
    const onDisk = JSON.parse(readFileSync(projectsFile(), "utf8")) as Array<{ id: string; name: string }>;
    expect(onDisk.map((p) => p.name)).toEqual(["agent", "app"]);
  });

  it("用户手改过的名字（不带前缀）原样保留", () => {
    writeFileSync(
      projectsFile(),
      JSON.stringify([
        { id: "w1", type: "wsl", name: "我的工作区", distro: "Ubuntu-22.04", path: "~/projects/agent", createdAt: 1, updatedAt: 1 },
      ]),
    );
    expect(listProjects()[0]?.name).toBe("我的工作区");
  });
});
