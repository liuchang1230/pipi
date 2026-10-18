# ADR 0020：点项目行 = 披露动作（收起不动中间页，展开才进入项目）

Status: **accepted**（2026-10-16）。承接 2026-09-11「连接不再是标签页／点项目行走 profile」那条决策中未走完的一半（那里只对 SSH profile 生效，WSL 与「有标签的服务器」仍在 `tab:activate`），并给 `GLOSSARY.md` 的「项目浏览 action」补上「展开 ≠ 收起」这条契约。

## 动机

用户 2026-10-16 报告：**「打开一个项目的会话，我点左侧的项目想把它收缩起来，中间页的会话就直接切到第一个会话了。」**

根因是 `sessionsStore.toggleProject` 把「展开」和「收起」当同一件事办：收起路径也照样跑完整个「进入项目」流程，其中两句是

- `useTabsStore.setState({ activeTab: tabId, ... })`
- `await window.api.tab.activate(tabId)`

而行的 `tabId` 不是「这个项目的标签」，是**这个连接上排序第一的标签**：

| 分区 | `tabId` 的来源 | 收起时会切到哪 |
|---|---|---|
| WSL | `tabs.find(t => t.isWsl && t.wslDistro === distro)` | 该发行版**第一个**标签（通常是第一条会话） |
| 远程服务器 | `connTabByKey`：连接 shell 标签优先，**没有 shell 标签就退化成该服务器第一个标签** | 服务器第一条会话 |

于是「收起」把读者从正在读的会话甩到另一个会话。附带两个同源副作用：收起还把 `cwd / remoteDir / treeOrigin` 重指到该项目，并且（远程分支）落到 `adoptRemoteRootListing({ clearHydration: true })`——**为了收起一行而重新列举远端根目录**。

## 决策

1. **收起 = 纯披露动作。** 只做两件事：从 `expandedProjects` 删掉这个 key；若该项目是远程/WSL，**暂停它的后台水合**（`session:set-remote-hydration-paused`，2026-09-11 的聚焦规则：用户刚隐藏的项目不该继续占水合槽位）。然后 `return`。不激活也不创建标签、不 `setBrowsePath`、不重指 `cwd/remoteDir/treeOrigin`、不列举会话、不列举目录。
2. **展开 = 进入该项目。** 现有全部行为原样保留：探测（每次展开都探，陈旧密码必须在登录框暴露）、切 `cwd/isRemote/remoteDir`、先写 `setBrowsePath` 再激活、记录 `treeOrigin`、缓存快路径、`prioritizeRemote`、必要时列举根目录。WSL 无标签时仍然自动连接（那是「点它就是想打开」。）
3. **代码形状**：`toggleProject` 顶部一个 `if (!willExpand) { … return; }` 早退。它之后的 `willExpand` 全是常数真，**对应的守卫分支直接删掉**（不留「收起也可能走到这里」的死代码），只留一行注释说明这里是展开路径。

## 后果

- 收起不再甩读者；正在读的会话标签保持激活，`activeTab` 不变。
- **代价：点一个已展开的项目不再重指文件树。** 这是「同一个点击目标承担两种语义」的取舍：用户要的是「我只是想收缩起来，为什么要影响中间页」。想让树跟着走＝收起再展开（那一次是展开），或直接点它的会话行。若日后要拆成「chevron 只管披露、行体只管进入」，那是另一个决策（先问用户）。
- **收起仍然暂停后台水合**，与历史决策一致；这是唯一保留的"顺带"。
- 回归测试（`stores/__tests__/sessionsStore.test.ts`，三例先在改前跑成失败）：WSL 收起不动中间页（`tab.activate/create`、`setBrowsePath`、`session.listRemote`、`file.list` 全未调用 + `activeTab` 不变 + `setRemoteHydrationPaused(tabId, cwd, true)`）；SSH 收起不激活它的标签、也不探测；本地收起重指 `cwd`/树。
