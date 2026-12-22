# ADR 0035：WSL 发行版节点点击 = 纯披露（侧栏点击永不建标签）

Status: **accepted**（2026-12-08）。用户报告「点击 Ubuntu-22.04 这个 WSL，右侧却打开了一个聊天窗口，这不合理」，选择「全面对齐 SSH」。

## 动机

侧栏 WSL 发行版节点（如 `Ubuntu-22.04`）的点击此前 = `connectWslDistro`：无标签就 `tab.create({wsl:{distro}})`，在 `~` 开一个 `pi --mode rpc` 聊天标签；WSL 项目行展开还会**自动连接**（同样开标签，ADR 0020 当时明确保留：「点它就是想打开」）。而 SSH 侧自 2026-09-11「连接不再是标签页」起，节点点击只探测、项目行走 profile、**侧栏点击永不建标签**——同一个侧栏，两种规则，WSL 的那份还是用户没要求过的：点击发行版名字，得到的是一张别人目录里的聊天标签。

结构上这更没有存在理由：WSL 的会话/文件读取走 `\\wsl$` UNC（SessionIndex seam + TargetFs 的 `wsl` 通道），**完全不需要标签**——`resolveTarget` 对 `{wsl:{distro,path}}` profile 物化虚拟 TabInfo，与 SSH 的 profile 寻址同一条缝。`wsl.exe` 是「跑 pi」的传输本体，不是「浏览」的传输本体。

## 决策

1. **发行版节点点击 = 纯披露 toggle**（展开/收起项目列表），不建也不激活标签。与 SSH 服务器节点同构；「连接」提示与 `.wsl-connect-hint` 样式一并退役。
2. **WSL 项目行展开 = profile 寻址**（`{wsl:{distro,path}}`），不再自动连接：加载会话列表与文件树、记 `treeOrigin`，中间页保持读者正在看的东西。SSH 的展开探测分支保留（WSL 无凭据，跳过）。
3. **顺带退役「有标签的远程项目展开也激活标签」**：`toggleProject` 的 `tabId ?? projectTarget` 分支删除，一律 profile。ADR 0020 的「展开 = 进入项目」里的「激活」半句从此不成立——展开是「把这条项目的内容装进侧栏与文件树」，不是「切换中间页」。`connectingRemotes` 双击守卫、`wslStore.connecting/setConnecting`（无写入者）、`App.connectWslDistro` 全部退役。
4. **标签只在显式意图处出现**：点会话行（`openSession`）、项目「+」新建会话（`newProjectSession`）、远程对话框连接、「打开服务器终端」。发行版节点「+」改传 `{wsl:{distro}}` profile 给目录选择器，同样不建标签。

## Considered Options

- **只改发行版节点、保留项目行自动连接**：被用户否掉（选了全面对齐）。保留的一半会让「点项目行冒出聊天标签」成为下一个同款报告。
- **WSL 连接标签化**（像 SSH 一样给 startPi:false 的连接 shell）：没有任何收益——WSL 无密码要输，`wsl.exe` 冷启动由 main 的 home 预热兜底，纯增加标签噪声。

## 后果

- 侧栏 WSL 与 SSH 行为一致：**点击披露、profile 寻址、显式才建标签**。点发行版/项目行时中间页不再被抢走——这正是用户报告的不合理之处的反面。
- 有标签的 WSL 会话照旧工作：`emitActive` 的 4s 轮询、标题同步、`session:remote-updated` 的 tabId 归属（`pickWslEventTab`）都只服务**已存在的**标签，与展开路径无关。
- `newProjectSession`（WSL 分支）仍用 `project.tabId || 新建标签` 后再列会话——那是显式的新会话动作，标签语义正确；仅当 distro 已有标签时复用第一个标签来刷新列表，无标签时新建（该标签本身就是用户要的会话）。
- ADR 0020 的「展开 = 进入项目（…激活…）」表述由本 ADR 收窄：**披露与进入都归侧栏，激活只归显式打开**。
- 守住：`sessionsStore.test.ts` 改写 4 例 + 新增 1 例（WSL 展开 profile 寻址、tab.create/activate/setBrowsePath 零调用、remoteLabel 正确；缓存快路径不再激活标签；SSH 探测回归保留）；`wslStore.test.ts` 10 例（connecting 态删除）；全量 2345 passed、typecheck 双绿、build 干净。
