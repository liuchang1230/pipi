/**
 * 目标机扩展包 vs 本机已装版本的对账结果（ADR 0019）。
 *
 * 放 `shared` 而不是 `main`，理由与 `pi-drift.ts` 逐字相同：横幅要在渲染层读
 * 这些字段，而 web 侧的 tsconfig 只包含 shared 与 renderer。这里只有形状，没有
 * 判定（判定是 `package-mirror.ts` 的 `describePackageDrift`，因为它需要本机清单
 * 与 `stripRange`）。
 *
 * 参照物是**本机已装版本**（决策 1）：不查 registry、不追新（ADR 0009 的边界），
 * 与用户包镜像同源。
 */
export interface PackageDriftEntry {
  name: string;
  /** 远端已装版本（缺 = 远端没有这个包）。 */
  remote?: string;
  /** 本机已装版本（参照物）。 */
  local: string;
  /** 落后（远端更旧或未装）/ 超前（远端更新）/ 未装。 */
  direction: "behind" | "ahead" | "missing";
}

export interface PackageDrift {
  /** 与本机 pin 不同的包（含远端未装的）。 */
  entries: PackageDriftEntry[];
  /** 远端有、本机清单里没有的包（镜像语义会移除它们）。 */
  extra: string[];
}
