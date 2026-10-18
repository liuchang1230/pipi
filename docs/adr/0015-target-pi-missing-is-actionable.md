# ADR 0015：目标机 pi 缺失/跑不起来 = 可修复状态（横幅 + 一键安装）

Status: **accepted**（2026-10-13）

## 动机

用户报：连上一台没装 pi 的服务器（`root@223.111.149.165`），得到的是

```
root@223.111.149.165：远程未检测到 pi（未安装或不在 PATH）
远程未检测到 pi（未安装或不在 PATH）
这是客户端内部错误，可复制诊断信息并反馈。
```

——**一条死路**：说清了「没装」，却没有任何东西能把 pi 装上。三个原因叠在一起：

1. **入口判据用错了字段**。渲染层只在 `info.hasUpdate` 为真时显示横幅，而
   `hasUpdate = current && bundled && current !== bundled`（`update-check.ts`）。
   pi 不存在时 `current` 是 `null`，于是 `hasUpdate` 为 **false** —— 最该修的那两
   种状态（`absent` / `unrunnable`）反而没有入口。`hasUpdate` 回答的是「版本要不
   要对齐」，不是「能不能修」。
2. **`absent` 被说成客户端 bug**。探测失败的文案经 `showToast(..., {failure:true})`
   进 `failureStore`，再经 `classifyError` 分类：中文文案里没有英文关键词，兜底成
   `internal`，于是 hint 是「这是客户端内部错误，可复制诊断信息并反馈」——一句假话，
   也正是用户唯一能用来排查的那句话。
3. **动词对不上**。「对齐」这个动作名（ADR 0009）说的是「把已有的 pi 换成契约版
   本」。对着一个**根本不存在**的 pi 说「对齐」，用户不知道按下去会发生什么。

能力其实早就有：`runRemotePiUpdate` → `pi-version.ts` 的 `align` →
`buildRemoteAlignCommand` 会跑 `npm install -g @earendil-works/pi-coding-agent@<pin>`
（默认源失败再退 npmmirror），对 SSH / ssh2 / WSL 三条通道都成立。ADR 0010 也已经
写过「distro 里没装 pi 就是没装（提示对齐，一键装进 distro）」——**实现没兑现那个
意图**。`docs/remote-onboarding-plan.md` §5 里那句「banner 那个按钮今天已经是可见
的」同样是读代码得出的、与运行不符的结论。

## 决策

1. **「要不要给修复动作」是一个具名谓词**，住在 `src/shared/pi-drift.ts`：
   `isPiDriftActionable(drift)` = `state !== "pinned" && state !== "unknown"`。
   `hasUpdate` 不再参与这个判断（它继续回答版本是否一致）。`unknown`（传输失败 /
   超时 / 在场但读不出版本）**不给**按钮：那时我们连目标机上有什么都还没学到，摆
   一个按钮就是让用户按下去改一件我们没看清的事（ADR 0008 第 3 条）。
2. **动词由状态决定**：`piDriftAction(drift)` → `absent` 是 `install`、`unrunnable`
   是 `reinstall`、版本不对才是 `align`。三者的按钮 / 进行中 / 结果文案（
   `renderer/src/pi-drift-text.ts` 的 `updateActionLabel` / `updateProgressText` /
   `updateResultText` / `actionVerb`）**共用同一份动词表**，所以不会出现「按了
   『安装 pi』却被告知『已对齐』」。
3. **`unrunnable` 也给按钮（重装），但文案诚实**：原因在服务器运行时时重装解决不
   了（新版 pi 的 undici 需要 Node ≥20.10），这句话住在按钮的 tooltip 里 —— 诚实
   边界要留，但不该占横幅那一行。
4. **一个事实只给一个面**：可修的状态走横幅（或聊天页通知条）——一句话 + 一个
   按钮，按下去会发生什么放在按钮的 tooltip（`updateActionTitle`），不占那一行。
   `absent` / `unrunnable` **不进 FailureCenter、不发 toast**：同一件事在上面一条、
   下面又一条，用户看到的是两个各自都说不清的提示（实测反馈「上面有，下面也有，
   很乱」）。FailureCenter / toast 留给「没探明」那种**没有动作**的失败（传输失败 /
   超时 / 输出里没有版本）——那是真的失败，而不是一个可以按一下就好的状态。
   （这修改了 ADR 0008 §8「`absent` / `unrunnable` 也进 FailureCenter」那一句；
   六态与「`unknown` 不猜」的语义不变。）
5. **同一个 tab 内不重复说同一件事**：聊天页的退出条（「Pi 进程异常退出 · bash:
   pi: command not found」）在目标机 pi 明确 `absent` / `unrunnable` 时不再渲染 ——
   上方通知条已经把这件事说了，而且只有它带修复动作（`piUnusable` 那个判据）。
   `drifted-*` 不在此列：那种目标上的 pi 是能跑的，会话真的崩了就是另一件事。
6. **安装失败的下一步也说出来**：`friendlyRemoteInstallError` 新增「服务器上没有
   npm / Node」一支（此前只有 ETARGET 与网络不通两支），否则那类失败只有一行
   `npm: command not found`。

## Considered Options

- **探测到 `absent` 就自动装（用户最初的要求）** —— 拒绝。安装是 `npm install -g`
  落在**别人的服务器**上（可能数分钟、可能没有 npm、可能装进用户不想要的位置），
  未经同意就动它属于「系统动作伪装成用户动作」（硬规则 5）。本机 `absent` 之所以
  自动装，是因为装的是 app 自带的副本、不碰网络、不碰用户的全局 pi。**用户拍板选
  了「横幅 + 一键安装」**：把死路变成一步，把动作留在用户手里。
- **沿用 `hasUpdate`，只在它旁边加 `|| state === "absent"`** —— 拒绝。判据会在三个
  调用点各拼一遍，而这次的 bug 恰恰是判据散落（`hasUpdate` 在 `update-check` 里
  算、在渲染层用）。一个具名纯函数 + 单测是真值表的唯一出口。
- **`absent` 只进 FailureCenter，不做横幅** —— 拒绝。FailureCenter 是「记录 + 建议」，
  横幅是「动作」；用户要的是把 pi 装上，不是再读一条失败。而两者同时给就是这次的
  实测反馈：上面一条、下面一条，很乱。只留横幅。
- **给 `unrunnable` 只提示、不给按钮** —— 拒绝（ADR 0008 第 5 条当初把这条留给了
  一次单独决策）。`npm install -g` 是唯一能自动化的修复动作，跑一次的成本远低于让
  用户先去读「服务器运行时过旧」再自己想办法；失败时的文案会说清原因。
- **为「目标机缺运行环境」新增一个 `ErrCode`，或给 `FailureCenter` 加 `code`/`hint`
  覆盖** —— 拒绝（本次）。两者原本都是为了让那条重复记录不说假话；既然那个面已经
  去掉（决策 4），就不需要新分类，也不需要为它扩 API。

## Consequences

- **用户可见行为变化（有意）**：SSH / WSL 目标上没装 pi（或装了跑不起来）时，界面
  从「一条说不清原因的 toast」变成**一行常驻公告 + 一个按钮**：「没有找到 root@host
  的 pi（未安装或不在 PATH）」+「安装 pi」（tooltip 里说装的是哪个版本）。聊天页
  只有顶部那一条：退出条不再重复同一件事。安装完仍按既有语义验证版本（`align` 的
  第二步），验证失败会明确说「已安装，但远程 pi 无法启动」。
- **失败面板不再被这件事填满**：`absent` / `unrunnable` 不再进 FailureCenter、也不
  发 toast —— 它们不是失败，是「按一下就好的状态」。FailureCenter 只留给没探明的
  真实失败（hint 仍然是 `outcome.ts` 里按 code 算的那一份，没有为它新增 API）。
- **动作中/结果文案跟按钮一致**：`PiUpdateResult` 带上 `action`，两个面板都调
  `updateResultText`；没有 `action` 的老调用点退回「对齐」，逐字保持 ADR 0009 的
  文案。
- **未变**：`hasUpdate` 的语义（版本一致性与它的方向）、ADR 0009 的「不追最新」、
  官方包 / 扩展同步那几条 provisioning 路径。**SFTP-only（无 exec）通道仍然装不了**
  ——那是 `GLOSSARY.md`「官方包」条记着的已知缺口，本条不涉及（横幅会出现，按下去
  会失败并把原因说出来，不再静默）。
- **诚实边界**：`absent` 那条路**没有在真机上端到端验证过**（本仓库对远端/WSL 路径
  的既有约束，`docs/invariants.md`）。可验证的部分是纯逻辑：`pi-drift.test.ts` 的
  `isPiDriftActionable`/`piDriftAction` 真值表 + `pi-drift-text.test.ts` 的状态文案 /
  动词 / tooltip 一致性。真机验证属 `docs/remote-onboarding-plan.md` 的 Step 1/2。
- 测试：`src/shared/__tests__/pi-drift.test.ts`、`src/renderer/src/__tests__/pi-drift-text.test.ts`。

## 补记（2026-10-13）：服务器上连 npm / Node 都没有时

真机第一次点「安装 pi」的结果：

```
安装失败：远程安装失败：bash: npm: command not found bash: npm: command not found
```

两个问题叠在一起：

1. **这台机器上没有可以执行安装的东西**。pi 是 npm 包，而官方安装器（`install.sh`）
   自己带一个独立 Node，却**在无终端时拒绝自动装**（实测印 "No terminal detected;
   install Node.js 22.19.0 or newer and npm, then run this installer again"），而我们
   是 `bash -ic` 非交互跑的。所以「app 代跑官方安装器」这条路**走不通**；也不能
   自己 `apt-get install nodejs`——发行版仓库大多是 18/20，而 pi 需要 ≥22.19
   （装得上、跑不起来，比不装更坏）。**用户拍板**：横幅给出
   可复制的一行命令，由用户在他的终端里执行：

   ```
   curl -fsSL https://pi.dev/install.sh | sh
   ```

   装完重新打开标签页。这与「不把系统动作伪装成用户动作」（硬规则 5）一致。
   ——「重新打开标签页」能真的生效，是因为下面第三条（探针缓存）。那段可复制的命令
   出现在**横幅的那一行**（安装失败的结果文案）里，不另开一个失败面板。
2. **失败文案本身不可读**：`npm … || npm … --registry=…` 在 npm 不存在时把同一
   句 `bash: npm: command not found` 印两遍；渲染层的换行被 HTML 折叠，附在
   后面的建议根本看不见。修：`stripShellNoise` 去相邻重复行；`.update-banner-row > span`
   / `.failure-cause` / `.failure-hint` 加 `white-space: pre-line`；
   `runRemotePiUpdate` 不再自带「远程安装失败：」前缀（渲染层已经按动作说
   「安装失败：」，两层叠起来就是「安装失败：远程安装失败：…」）。

**另修一个会造成死循环的后果**：用户按官方安装器装完 pi 后，那棵树是 `pi-node`
托管安装，`buildRemoteAlignCommand` 的事故守卫（2026-10-07）会拒绝 npm 覆盖它
（`pipi-align-blocked`）——横幅上的「对齐版本」按钮于是永远失败。现在该文案多一条
建议：用 pi 自己的升级通道 `pi update`。

**第三个坑：探针把失败也缓存 6 小时**（`PROBE_CACHE_TTL_MS`，当初是为了不在每次切
标签时都摸一次 ssh）。用户手动装好 pi 回到 app，看到的仍是 6 小时前的 `absent`。
修：`align()` 在**发安装命令之前**就 `invalidate(port.key)` —— 失败的安装也算动了
手，那条陈旧事实从按下按钮那一刻起就不该再算数（测试：`pi-version.test.ts` 的
「drops the probe cache even when the install failed」）。

**第四个（用户反馈的「很乱」）**：这些状态原本同时占两三个面 —— 聊天页顶部通知条 +
聊天页底部退出条 + 右下角失败面板。现在只留一个（决策 4/5）：可修的状态只有横幅 /
通知条，且那个 tab 的退出条不再重复。

**仍未解决（已知缺口）**：一个没有 Node 的服务器上，app 到此为止——不会替用户
装 Node。真正的「一键」需要 app 自己下载独立 Node（`npmmirror` 镜像 + 架构探测）
再用它的 npm 装捆绑 pin，那是 `docs/remote-onboarding-plan.md` 里的一整步，需要
真机验证。
