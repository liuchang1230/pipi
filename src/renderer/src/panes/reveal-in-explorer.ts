/**
 * 「打开文件所在位置」能不能用 —— 一个纯判定。
 *
 * 这条规则原来写在一个 `if` 里，判据是 `tab.wsl`，而那个字段从来没有被任何 IPC
 * 载荷发出来过（TabSummary 只有 `isWsl` / `wslDistro`），所以守卫恒假：
 * WSL 的「打开文件所在位置」是**死代码**（2026-10-20 架构评审挖出来的）。
 *
 * 现在判据是**树列表自己的来源**：`treeOrigin`。
 *  - 本地：可以（本地磁盘就有那个文件）；
 *  - WSL：可以（主进程把 linux 路径映射成 `\wsl$\<distro>\...`）；
 *  - SSH 远程：不可以（文件在远端磁盘上，Windows 资源管理器没有它的位置）。
 *  - 没有来源：不可以（不知道该按哪台机器解释这个相对路径）。
 */
import type { TreeOrigin } from "../stores/treeStore";

export function canRevealInExplorer(origin: Pick<TreeOrigin, "isRemote" | "wsl"> | null | undefined): boolean {
  if (!origin) return false;
  return !origin.isRemote || Boolean(origin.wsl);
}
