# ADR 0027：IPC 面只有一个主人（`src/shared/api.ts`）

Status: **accepted**（2026-10-20）。架构评审候选 #1（报告 8 张卡里的 Top recommendation）。

## 动机

`window.api` 这个面被写了三遍：

| 位置 | 是什么 | 谁来检查 |
|---|---|---|
| `src/preload/index.ts` | 实现 + `export type AppApi = typeof api` | 无人 import |
| `src/renderer/src/global.d.ts` | 手抄的 205 行类型树 | 渲染层唯一真正用的类型 |
| `src/main/index.ts` | 87 个 `ipcMain.handle/on` | 靠字符串 |

`tsconfig.web.json` 只包含 `src/renderer/**` + `src/shared/**`，`preload` 在 `tsconfig.node.json` 下 —— 两个 project **从构造上就不相见**，所以「实现是不是和声明一致」没有任何东西在检查。

漂移已经不是理论问题（这次搬完当场被编译器抓出来）：

1. `preload` 里 `checkTarget` 的返回类型缺 `kind: "local"` 与 `packages?: PackageDrift`，而 `global.d.ts` 那份是新的 —— 实现侧的注解是旧的那一份。
2. `preload` 的 `file.list` / `listDirChildren` 返回 `Promise<unknown>`，渲染层按 `FileNode[]` 在用。
3. `rpcUiSnapshot` / `onRpcUiState` 把 `ExtensionUiSurface` 写成 `Record<string, unknown>`。
4. 渲染层 `TabSummary` 上有一个**从来没有生产者**的 `wsl` 字段（payload 只有 `isWsl` / `wslDistro`），唯一读它的守卫恒假 —— WSL 的「打开文件所在位置」是死代码（见下）。

## 决策

1. **类型住 `src/shared/api.ts`**：`AppApi` 接口 + 它用到的 wire 类型（`TabSummary` / `TargetRef` / `TargetPayload` / `FileReadResult` …）。这个文件被两个 tsconfig 同时编译。
2. **preload 实现它**：`const api: AppApi = {…}`。少一个成员、参数形状不对、返回类型漂了，都是编译错。`AppApi` 不再在 preload 里重复定义（只 re-export）。
3. **`global.d.ts` 退化成一句桥**：`interface Window { api: AppApi }`。205 行手抄消失。
4. **`TabSummary.wsl` 删除**（没有生产者），改为：
   - 树节点的「打开文件所在位置」用纯判定 `canRevealInExplorer(treeOrigin)`（`panes/reveal-in-explorer.ts`）：本地 → 可以；WSL → 可以（`\\wsl$` 映射）；SSH → 不可以。
   - 判据是**树列表自己的来源**，不是某个 tab 字段。

## 后果

- 加/改一个 IPC 成员：先改 `shared/api.ts`，preload 立刻红，渲染层跟着拿到新类型。**漂移变成编译错**，不再是运行期才发现。
- 真 bug 修好：WSL 的「打开文件所在位置」从死代码变成可达；`TabSummary` 上那个假字段不再诱导下一个人写守卫。
- 顺手：`ChatPane.tsx` 与 `stores/treeStore.ts` 里各有一个**裸 NUL 字节**（`${tabId}\x00…` 与 `join("\x00")` 写成了真字节），使文件被 grep/编辑器当二进制。改成 `\u0000` 转义，运行期等价。
- 守护：
  - `panes/__tests__/reveal-in-explorer.test.ts`（4 例：本地 / WSL / SSH / 无来源）。
  - 类型层面：`npm run typecheck` 同时编译两个 project，本身就是验收。
- 全量：`typecheck` ✅ ｜ `vitest --maxWorkers=50%` **1927 passed** ✅ ｜ `build` ✅。（并行满核跑时 `tree-perf` 与 pi 主题校验这两个「计时预算」用例会因机器饱和而红，单独跑与半核跑均通过——是负载抖动，不是回归。）
- 剩余三张卡（③ pi 事件协议 decode、⑤ 接入供给矩阵、⑥ 回合 diff 芯片）现在都站在这个 shared 面上：③ 需要它传判别联合，⑤ 需要它传 `Port`/`Content` 类型，⑥ 需要它传回合统计。
