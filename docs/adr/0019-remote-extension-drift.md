# ADR 0019：把目标机的扩展包落差搬到页面上（参照物 = 本机已装版本，动作 = 显式按钮）

Status: **accepted**（2026-10-15）。与 `docs/adr/0009-no-chase-latest.md` 的边界相容（本机永不提示、不查 registry、不追新）；复用 `docs/adr/0008-pi-drift-as-state.md` 的「漂移是具名状态」与 `docs/adr/0015-target-pi-missing-is-actionable.md` 的「可修的状态只给一个面」；承接 `docs/adr/0018-bundle-collaboration-layer.md` 的协作层。

## 动机

用户 2026-10-15 的要求：**下载了新版软件、连上远程服务器时，如果那台机器上的 pi 或那几个扩展落后，页面要显示出来。**

核对下来三层现状**不一样**（这件事本身就是本 ADR 的一半）：

| 对象 | 落后时页面有提示吗 | 现状 |
|---|---|---|
| 目标机 **pi 自身** | ✅ 已有 | 漂移六态 + 横幅一行 + 「对齐/安装/重装」按钮（ADR 0007/0008/0015） |
| **ask_user_question** | — 不可能落后 | 它不是 npm 包，是随 app 分发的内容，每次连接按内容摘要同步（ADR 0004/0018）；写入已经通过 `extNotice` 报出来 |
| **pi-subagents / pi-web-access**（+ 用户自装包） | ❌ **缺口** | 检测装置**早就存在**——`readLocalPackages()`（本机 pin）× 远端 `npm/package.json` 的 `planMirror` 比对，已有单测——但它挂在**默认关闭**的「扩展包镜像」后面，而且**只写日志**，页面完全看不见 |

还有两件在动手前必须钉住的事：

1. **参照物不能是 npm latest。** ADR 0009 明确砍掉了「追最新」的通路（用户原话：「它老是催我升级 pi 和插件」）。所以唯一的诚实参照物是**本机已装的版本**——这正是用户包镜像的语义（范围 = 本机清单、版本 = 本机 pin），不需要网络、不引入新的升级通路。
2. **本机永不出现这类提示。** 这条提示只服务「目标机有没有跟上你这台机器」，与本机该不该升级无关（ADR 0009 决策 1）。

## 决策

1. **参照物 = 本机已装版本**：`readLocalPackages()`（pi 的 settings.json `packages` 名字 × 本机 `npm/package.json` 里的实际版本）。远端落后 / 超前 / 未装都算「不一致」，各自标方向。本机清单为空 = 没有可比的东西，探测直接跳过。
2. **提示面 = 现有远端横幅里独立的一行**（`App.tsx` 的 `UpdateBanner` 与 `ChatPane` 的 `ChatNotices`，两者读同一个 store）：`crscu@192.168.10.49 的扩展包与本机不一致：pi-web-access 0.35.0 → 0.40.0`。与 pi 漂移**并列但不合并**——它们是两个事实、两个动作（pi 可以已对齐而包落后，反之亦然），合并会让「哪个按钮管哪件事」变得不可说。超过两项时收尾成「等 N 项」，细节留给 tooltip 与日志。
3. **动作 = 一个显式按钮「同步扩展包」**，复用现有的 `reconcilePackages`（升 / 降 / 装 / 删都由它决定，所以**横幅列出来的与点下去做的永远同一批**）。**不自动同步、也不受「扩展包镜像」开关约束**：信息不该被一个开关挡住，而动作只作用在用户当下看的这台服务器上（镜像开关管的是「每次连接都自动收敛」，两件事）。按下去之后**重新探测**再报结果，不替 npm 宣称版本。
4. **探测搭在既有检查上**：`update:check-target` 里同一次往返多问一句远端包清单（`probeRemotePackages`）。探测失败就**缺席**——「没探明」不假装成「已同步」。远端包清单路径沿用镜像的 `npmManifestPath()`，带 agentDir 覆盖的目标用那个目录。
5. **顺带补掉两条 ADR 0018 的残留**（同一片区域，分开做会改两次同一段代码）：
   - **远端 `XDG_CONFIG_HOME`**：pi-web-access 的解析链把 XDG 放在**第一优先**，而我们的同步只按 `~/.pi` 布局。现在探针会**问交互式 shell** 的 XDG 值（远端 pi 就是从那个 shell 继承环境的），再按扩展的原始分支选路径（XDG 分支**不看** agent 目录那一份）。三种传输共用 `resolveRemoteSearchConfigFile` 这一条规则。
   - **`subagents.disabledFeatures` 开关**：app 设置 `subagentTools.trimToolSurface`（**默认关**）。打开时写 `["panes","schedules","lane-metadata"]`（三个在 app 里都没有消费者的功能族；`watchdog`/`gates`/`preflight` 是审查与安全检查，省 schema 不能拿它们换；`missions` 留着因为它承载 run 的可恢复状态）。**只碰我们自己写过的值**：键缺席或完全落在我们这份集合里才动手，用户手写过别的组合（哪怕只多一个 `watchdog`）一律不碰。关闭时只删那个键并剪掉空容器。

## 后果

- **目标机标签页激活时多一次探测往返**（与 pi 检查同一个 `checkTarget`）：真机实测 49 上 625ms，含两个包的比对。
- **同步要真的跑 npm**：真机实测 7.9s（一个包冷装 6–8s，冷缓存可能几分钟）；clause 的 300s 超时覆盖它。同步失败只记一行日志 + 横幅一条失败行，不动标签页。
- **用户自装的包也会被列进来**（镜像语义的必然：本机清单就是参照物）。真机 49 上恰好就出现了这个案例：`@juicesharp/rpiv-ask-user-question 2.12.0 → 2.13.8` 与 `pi-web-access 0.35.0 → 0.40.0` 一起被列出。
- **「超前」也会被列出来，而按钮会把它降级**——这是镜像语义的代价。横幅写的是「与本机不一致」而不是「落后」，tooltip 明确说会降级几个；用户若不接受降级就不要按那个按钮（ADR 0009 允许目标机比我们新，只是不一致本身要可见）。
- **本机永不出现这类提示**：本机标签走的是「清空」分支（ADR 0009 决策 1）。本机 pi 坏掉仍由 `PiPresence` 那条路说。
- **诚实的边界**：
  1. `disabledFeatures` 只承诺「不碰语义」，**没有实测这三个族省多少字符**（全关的上限是 18,239 → 10,263）。**2026-11-03 补记**：0.84.0 起模型面 schema 已改为 13 个顶层参数 + 开放 `options`，开关不再有这种量级的收益，见文末补记。
  2. XDG 只在探针拿得到值时生效；远端若把 XDG 指向一个还不存在的目录，配置写在那里而 pi 也去那里找（行为一致，只是多一层目录）。
  3. 探测不到远端包清单（`cat` 失败 / 包目录不存在）时横幅不说话——这是「没探明」，不是「已同步」。

## 真机验证（`crscu@192.168.10.49`，2026-10-15）

- **漂移探测**（生产密码绑定 `runSsh2Command` → `probeRemotePackages` → `describePackageDrift`）实际输出：
  ```
  [e2e] drift on 192.168.10.49: @juicesharp/rpiv-ask-user-question 2.12.0 -> 2.13.8, pi-web-access 0.35.0 -> 0.40.0
  ```
  在广告 11 passed；测试同时断言「列出来的 = `planMirror` 会改的」（不然会出现「横幅说落后、按钮什么都不做」）。
- **XDG 分支**：WSL 真机新增用例——造一个**只在 `.bashrc` 里导出 `XDG_CONFIG_HOME`** 的 scratch HOME，并在 XDG 目录放一份已有配置；断言同步写的是 **XDG 那份**（合并后仍保留它原有的 `summaryModel`）且 **`~/.pi/agent/web-search.json` 没有生成**。7 passed。
- **官方包安装**（ADR 0018 补记的通路复用）：`pi-subagents` 从 absent 装上 0.78.0。
- **同步按钮真的按下去了**（同一台机器，同一天）：在 49 上跑生产链路（`readLocalPackages` × `planMirror` × `reconcilePackages`，经生产密码绑定 `runSsh2Command`）——
  ```
  [e2e] sync on 192.168.10.49: installed npm:@juicesharp/rpiv-ask-user-question@2.13.8, npm:pi-web-access@0.40.0; removed (none)
  ```
  11.1s 墙钟（两个包）。**验证不看计划、看探测**：同步后重新 probe，`describePackageDrift` 必须为空；再跑一次 `reconcilePackages` 必须零变更（真机幂等）。最终状态独立复核：`pi-subagents 0.78.0`、`pi-web-access 0.40.0`、`pi-rewind 0.5.0`、`@juicesharp/rpiv-ask-user-question 2.13.8`，远端 `settings.json packages` 记下 `npm:pi-web-access@0.40.0` / `…rpiv-ask-user-question@2.13.8`，无临时文件、无 scratch 目录残留。这一轮 12 passed。
- 副作用（可见且**是本意**）：那台机器的远端 web 搜索从此跑在 0.40.0 上，与本机参考版一致——ADR 0018 里针对 0.35.0 做的兼容性核对因此也变成同版本核对。

完整的环境、命令与残留清单见 `docs/diagnosis/2026-10-15.md`（本轮真机证据的落点）。

## 补记（2026-11-03）：`disabledFeatures` 写错了文件

上面决策 3 说「写 `subagents.disabledFeatures`」，这条**从实现那天起就没有生效**：pi-subagents 的
`getConfigPath()` 只读 `<agentDir>/extensions/subagent/config.json`，而 `settings.json` 的
`subagents.*` 只解析 `defaultModel` / `agentOverrides` / `modelScope` 等，**不解析**
`disabledFeatures` 与 `scheduledRuns`（0.78.0 与 0.84.0 的 `src/extension/config.js` 同款）。
更糟的是 `settings:set` 从未调用 `ensureSubagentToolSurface`，所以开关连那个无效键都没写出去。
两个版本都用真实 loader 实测：只在 settings.json 写该键 → 扩展 0 错误、schema 与空配置完全一样；
写进 config.json 才生效。

同一轮还确认了 `schedules` 是**地雷**：0.78.0 起 pi-subagents 明确拒绝它
（`config.disabledFeatures does not accept "schedules"; set config.scheduledRuns.enabled to false instead`），
照原清单搬进 config.json 会让**整个扩展加载失败**（不只是少一项裁剪）。

修法（2026-11-03）：

- `ensureSubagentToolSurface` 改写 `subagentConfigPath(agentHome)`（`extensions/subagent/config.json`），
  合并而不是覆盖：只碰 `disabledFeatures`（缺席或全在我们的 `panes`/`lane-metadata` 集合里）与
  `scheduledRuns.enabled`（缺席或 `false`）；用户显式写 `scheduledRuns.enabled: true` 时保留定时 run，
  只裁 panes/lane-metadata。
- 关闭时只删这两个键（`scheduledRuns` 的其他键保留；空对象/空文件才删除）。
- 旧版本写进 settings.json 的那个键由 `stripLegacySubagentDisabledFeatures` 迁移掉（只删我们自己的
  组合，`subagents.agentOverrides` 等原样保留）。
- 启动时与 `settings:set` 都调用它；新增 config.json 解析失败不覆盖的测试。
- UI 文案从「panes / schedules / lane-metadata」改成「panes / lane-metadata + 关掉定时 run」，
  并写明「你手动打开过 scheduledRuns.enabled 时我们不会覆盖它」。

同一轮实测（0.84.0 的真实 loader，临时 agentDir）：`subagent` 的模型面声明已经是
**13 个顶层参数 + 开放 `options`**（~2k 字符），开/关 `disabledFeatures` 的顶层 schema
**完全相同**——`focus`/`lane`/`every` 等都不在顶层了。所以开关现在的作用是
「运行时拒绝 + 描述/guide 文本」，**不再有 18,239 → 10,263 那种量级的收益**；
`src/shared/subagent-tools.ts` 与 UI 文案都按这个事实改写，不再承诺「省 8k」。
