# ADR 0034：远端会话域四刀（store / BackendState / pi-dirs / 归属收口）

Status: **accepted**（2026-12-06）。2026-12-05 架构评审四卡（候选 1 = Top recommendation + 2/3/4 强组合），经 grilling 四问定案后落地。

## 动机

`src/main/index.ts` 在 2026-11-28 评审（候选 A/B′/C/E/F）后仍有 ~5000 行，其中最大的一块无归属代码是「远端会话缓存 + 水合」编排：常量、缓存五函数、水合管线、七个传输 helper、`refreshActiveRemoteTabTitles` 全部平铺在主进程入口文件里，靠注释里的 **IMPORTANT 顺序陷阱**（`previous` 必须在 `getCachedRemoteSessions` 之前捕获——过期即删）维持正确性。同一轮评审还发现三处相邻漂移：双后端 `get_state` wire 形状无 owner（SDK 手写 13 字段 / RPC 只发 4 字段，消费端 ChatPane 行内断言）、`sessions` 目录拼接 9 处手写（WSL/远程/本地三世界各一套）、渲染层「事件 → 项目归属」推导知识复制三处（SidebarPane / App / RemoteDialog）。

## 决策（四刀）

1. **远端会话 store（候选 1）**：新模块 `src/main/remote-session-store.ts`，class `RemoteSessionStore` —— 缓存（TTL 12s）、水合调度（并发 2、needsHead/priority/lastRequestedAt 排序、attempted 防热循环）、按 path 合并、软列表、20s 失败退避、标签盘缓存壳（300ms 节流）全部内化。**顺序陷阱变机械保证**：`snapshot(key)` 在过期删除之前捕获 `previous`，调用方不再可能拿错顺序。deps 注入四个原语：`withSftp`（租约纪律留 index）、`emit`（推送 + 标题同步留 index）、`resolveRemote`（profile-first 查找）、`syncTitles`；labelCachePath 注入。公开面按 `(remote, cwd)` 语义方法（`listRemoteWithCache` / `listForEmployee` / `refreshTitlesFor` / `prioritize` / `dropSession` / `patchName` / `setHydrationPaused`），**cacheKey 不出模块**；`stableRemoteKey` 从 store 导出（index 的租约/身份五处继续 import，唯一实现）。传输 helper（`listRemoteSessionDir` / `remoteSessionDiagnosticsSoft` / `lookupSessionNamesOnServer` / `hydrateRemoteSessionRows` / `scanSessionRows` / `fallbackRemoteSessionEntry` / `mergeRemoteSessionEntries`）随迁进 store。index.ts 5027 → 4428 行。**刻意没用** `setRemoteHomeResolver` 注入——每个调用方已持有 lease 的 `homeDir`，纯函数 `remoteSessionDir(agentDir, homeDir, cwd)` 足够，多一层注入是假灵活。
2. **双后端状态形状一处解码（候选 3，ADR 0028 的下半场）**：新模块 `src/shared/backend-state.ts` —— `BackendState` 接口 + `decodeBackendState(raw)` 宽容解码（record 永不产出 null，判空由调用方守卫；`model` 显式 null 保留；未知字段丢弃）。SDK worker 的 13 字段回执被类型钉住，RPC `probeState` 与 ChatPane 的 `get_state` 分支同走一个 decoder；`sessionFile: string | null`（SDK 会话建立前报 null，是真实 wire 值）。wire 一字未动。ADR 0028 有意留下的出站命令构造器仍不在本刀范围。
3. **pi 目录规则一处 owner（候选 2）**：新模块 `src/main/pi-dirs.ts`（纯路径运算、无 I/O、无状态、不知道传输）：`encodeCwd`（pi 契约：strip 前导 `/\` → 替换 `/\:` 为 `-` → 包 `--…--`；**冒号+斜杠各折一个 → 盘符后是双横线**）、`sessionsRoot` / `localSessionDir`（Windows join）/ `remoteAgentDir` / `remoteSessionDir`（posix join，cwd 必须已 ~ 展开）/ WSL 三原语（`resolveWslLinuxPath` / `wslToWinPathCompat` / `wslSessionDir`，可注入 mapper）。接线九处：session-list / session-index（`dirFor` 两分支）/ pty（`remoteAgentDir` re-export；`sessionWatchPlan` 顺带修掉对 remote 传 `sessionDirFor` 死参数）/ index（WSL 手拼、remote 两处、水合管线三处）/ sdk-worker（删本地 encodeCwd 复制品）。历史包袱顺手修：旧注释里「单横线」的例子是错的，GLOSSARY 的双横线例子才对（17 例新测试里 2 例先红后正就是这个）。
4. **渲染层归属收口（候选 4）**：sessionsStore 新增四个语义 action —— `applyRemoteSessionsUpdate`（cacheId 派生、agentDir 反查、WSL distro 特判、同步中判定全进 store）、`applyLocalSessionsUpdate`（norm 归一）、`applyActiveTabSessions`、`applyProjectScanResult`；删除 6 个归属推导 setter（`setSessions` / `setProjectSessions` / `setRemoteSessions` / `setRemoteHydration` / `setProjectErrors` / `setProjectDiagnostics`），UI 披露类 setter（loading/status/trees/selection/expanded）保留。SidebarPane 两个 effect 缩成一行转交（deps 清空），App `onActiveTab` 与 RemoteDialog 改调 action。「事件 → 项目归属」从此只有 store 一个读者实现，三个视图只剩调用。

## 后果

- 全量 vitest **2348 passed**（新增 backend-state 6 / pi-dirs 17 / remote-session-store 14 / sessionsStore-apply 10 = 47 例），typecheck 双 project 绿，build 干净。
- 测试模式先例：**假传输注入**测调度（FakeTransport 造 `{list, get(readStreamOptions), client.exec}` 形状，`slowStore` 按 per-remote 调用计数区分列表与水合、暴露 maxInFlight）；debug-log 直接 import 不 mock（6 个被测模块先例）。
- 顺序陷阱（`previous` 先捕）从注释纪律变成 store 内部不变量；此后任何人改 `session:list-remote` 都不可能再把过期读写成删后读。
- 词条见 GLOSSARY「远端会话 store」「后端状态解码」「pi 目录规则」「会话归属收口」。
