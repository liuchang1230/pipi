// TabSpawnOpts 的类型边界（2026-11-28 架构决策「开页参数两份形状」）：
// wire 形状（shared/tab-spawn.ts）与 main 内部形状（pty.ts 的 CreateTabOptions）
// 必须保持「Omit + 内部字段」的派生关系。回归锁的是「有人把手抄的内联形状写回来」
// ——四份手抄各有缺角、编译器不拦漂移的旧病（AppApi / preload / handler /
// createTabInternal，title 靠引用传递碰巧能跑）。这些断言是编译期的：真正的
// 判官是 typecheck（tsconfig.node 编译 main/__tests__），vitest 运行时只是走过场。
import { describe, expectTypeOf, it } from "vitest";
import type { CreateTabOptions } from "../pty";
import type { EmployeeSpawnOpts } from "../employee-scheduler";
import type { TabSpawnOpts } from "../../shared/tab-spawn";

describe("TabSpawnOpts 类型边界", () => {
  it("wire 形状去掉 employeeId 后就是 CreateTabOptions（可赋给）", () => {
    expectTypeOf<Omit<TabSpawnOpts, "employeeId">>().toExtend<CreateTabOptions>();
  });

  it("main 内部字段不出现在 wire 形状上", () => {
    expectTypeOf<TabSpawnOpts>().not.toHaveProperty("employeeAgentDirOverride");
    expectTypeOf<TabSpawnOpts>().not.toHaveProperty("themeMode");
    expectTypeOf<TabSpawnOpts>().not.toHaveProperty("id");
    expectTypeOf<TabSpawnOpts>().not.toHaveProperty("cols");
    expectTypeOf<TabSpawnOpts>().not.toHaveProperty("rows");
  });

  it("调度器子集可流向 tab:create（remote/wsl 的 path 必填更严，仍兼容 wire）", () => {
    expectTypeOf<EmployeeSpawnOpts>().toExtend<TabSpawnOpts>();
  });
});
