# ADR 0018：把协作层三件套装进每个安装（web 搜索开箱可用、委派授权写进全局指令、搜索 Key 随连接过境）

Status: **accepted**（2026-10-15）。修订 `docs/adr/0009-no-chase-latest.md`（凭证不过境的边线收窄：`web-search.json` 例外）与 `docs/adr/0013-retire-hand-written-delegation.md`（官方包清单不止 `pi-subagents` 一个）；与 `docs/adr/0005-capability-layer-ships-with-app.md` 同向（能力层随 app 分发）。

## 动机

用户 2026-10-15 的两条要求：

1. **三件扩展要开箱可用**：`pi-subagents`（ADR 0013 已确保）、`pi-web-access`、结构化提问（app 自带扩展）——用户装好 pipi 就该直接能用，不要自己 `pi install`。
2. **「集成」的含义包含自动调用**：不要让用户每次说「用一下子代理」「帮我搜一下」。

核对下来三件并不在同一状态（这正是本 ADR 要拉平的事）：

| 扩展 | 现状（2026-10-15 核对） | 差什么 |
|---|---|---|
| 提问 | `pipi-ask-user-question.ts` 随 app 分发（四通道），已有 1 条 guideline | 无 |
| 子代理 | ADR 0013 已 ensure 包；工具命中率靠 `promptSnippet` | **授权**：pi-subagents 明写「只在你请求或适用指令授权时调用」，不授权就不会自动用 |
| web 搜索 | `OFFICIAL_AGENT_PACKAGES` 里没有它；`packageMirror` 默认关 → 新装机**一件都没有** | 包确保 + 搜索 provider 配置（BYOK）+ 远端 Key 通路 |

同时查清三件事实，决定了实现形态：

- **web/fetch 无 Key 也能用**：`fetch_content` / `get_search_content` 走直连 HTTP（URL、GitHub、PDF、YouTube）；`web_search` 无 provider 时报可行动的错误（列出全部 Key 位置 + 无 Key 渠道）。找 Key 是唯一门槛。
- **provider 的「默认」是配置项**：pi-web-access 按 `searchProvider ?? provider` 解析默认渠道，且 AnySearch 匿名可用（`gemini-search.ts` 的 explicit-only 只限制 `all` 泛化，不限制配置默认）。
- **全局指令文件就是授权面**：pi 的 `resource-loader` 把 `<agentDir>/AGENTS.md` 读作**全局**上下文（候选顺序 `AGENTS.override.md → AGENTS.md → CLAUDE.md → …`），而 pi-subagents 的授权来源明写为「applicable user/project instructions」。所以「自动委派」不是代码缺口，是一条文本决策。

## 决策

1. **`pi-web-access` 进 `OFFICIAL_AGENT_PACKAGES`**（`pi-settings.ts`）。本机 `ensureOfficialPackages` 写一条记录、远端/WSL 的 install trailer 同一份清单派生——复用 ADR 0013 的机制，零新通路。版本姿态不变（不追新；装了就不动）。
2. **开箱即搜＝无 Key 兜底 + BYOK 预设**（`src/shared/search-presets.ts` + `src/main/search-config.ts`）。新装机首次启动写 `{ provider: "anysearch" }`（`ensureDefaultSearchConfig`，**create-only**：文件或任何自有键已存在就不碰）；模型配置对话框加「联网搜索」区段，芯片一键写 `provider` + 该渠道的 Key 字段（AnySearch 免 Key、Kimi 复用已配置模型凭据、博查/智谱/Brave/Tavily/Exa 各要一把 Key）。Key 只从用户粘贴来，app 不代持、不回传渲染层（`WebSearchStatus` 只带字段名）。
3. **搜索配置随连接过境**（`src/main/search-config-sync.ts`）。范围**只有** `MANAGED_SEARCH_CONFIG_KEYS`（provider 两个键 + 预设的 Key 字段），本地有值就覆盖目标、本地没有就保留目标原值、其余键（`workflow`、`fetch`、别的渠道的 Key）一律留在目标机。三种传输都走：SFTP（密码远端，`exists` 解析链 + tmp/rename）、ssh `sh -s` 探针+落盘（key-auth 远端，脚本内展开 `$HOME`）、`\\wsl$` UNC（WSL）。每目标一份字节摘要门，没变化零往返。**这条修订 ADR 0009**：凭据（`auth.json`）仍不过境，例外只有这一份「用户自己在 app 里配的搜索 Key」，且只在用户显式连那台机器时写下去。
4. **「自动委派」＝随 app 分发全局 `AGENTS.md`，取保守档**（`src/main/agents/global-instructions.md` → `<agentHome>/AGENTS.md`，`preserve` 策略）。内容三条：web/ask 工具按自己判断用、不必请示；**被自带文本点名的委派场景直接跑**（`code-review` 的 reviewer、`analyst`/`scout` 这类）；其余情况不因「规模大/复杂」自行开子代理，要用户请求或先提议。落地仍走 extension-sync 的四个通道（新增第三根 `<agentHome>` 根，journal 与 preserve 语义复用 content-sync）。**CLAUDE 遮蔽守卫**：根目录若已有 `CLAUDE.md`/`CLAUDE.MD`（用户的），本文件会**排在它前面**把它的效果吃掉，所以三种传输都先探测、命中即整根 stand down（`SHADOWED_CONTEXT_FILES`）。用户自己的 `AGENTS.md` 永远优先（preserve + journal，只写「没有别人的全局指令」的机器）。
5. **不做 `disabledFeatures` 裁剪**（当时列为「配套建议」的那条）。pi-subagents 的 schema 常驻（本机模型没有 `compat` 标记 → 它按 eager 暴露，`subagent` 默认声明 18,239 字符），裁到 10,263 确实省每请求开销——但 `subagents.disabledFeatures` 写在**用户自己的** `settings.json` 里，而 app 与本机 pi 共用 `~/.pi/agent`：静默关掉 `missions`/`schedules` 会连用户在终端里跑的 pi 一起改。那是比「子代理模型 pin」更硬的一刀，必须由用户显式选择。留在后续（需要时做成 app 设置项：写/删一个键）。

## 后果

- **新装机三件都开箱可用、且会自动被用**：web 与提问本来就是「装上即自动」（无授权门槛），子代理的自动面靠第 4 条。用户在远端 tab 上同样拿到（内容走既有四通道）。
- **一份用户文件被写入了 Key**：`web-search.json` 从「pi-web-access 自己的配置」变成「app 也管其中几个键」。写入口只有两个（启动期 create-only 兜底、对话框预设应用），都走 `json-store`（读不出来就**拒绝写**并保留原字节）。用户可以随时手改，app 不会覆盖非受管键；`provider` 的写入尊重 `searchProvider ?? provider` 优先级，不会写出一个被对方忽略的键。
- **诚实缺口（记录不做/做不到）**：
  1. **SFTP-only 通道装不了包**：`pi-web-access` 与 `pi-subagents` 都要 `pi install`，SFTP 只有文件 IO、没有 exec。远端 SFTP 会话的 web 工具依赖用户自己在那台机器上装（ADR 0013 已记录同款缺口）。
  2. **远端 `XDG_CONFIG_HOME` 未覆盖**：目标机若在交互 shell 里导出 XDG，pi-web-access 会去 `$XDG_CONFIG_HOME/pi/web-search.json`，而同步只按 `~/.pi` 布局解析。失败模式可见（搜索仍报未配置），不会写坏东西。
  3. **Key 过境是一次新的供应链决定**：用户显式拍板「按连接同步」（他要在远端也开箱即搜）。密钥去过 SSH 通道、存在目标机用户自己家目录，与 `auth.json` 不过境是两条不同的线——ADR 0009 的修订写明了这个例外，别把它读成普遍许可。
  4. **不做 `disabledFeatures`**（见决策 5）：弱模型上 `subagent` 声明常驻每请求的代价仍在。
- **`AGENTS.md` 是全局作用域，影响该机器上的每个 pi 会话**（包括用户在终端里直接跑的）。保守档措辞与「不因规模自行委派」是为了让这个副作用的代价可控；`AGENTS.override.md` 与直接编辑/删除都是用户的逃生门（preserve 只保证我们不再覆盖）。
- **真机验收的完整记录**（两台：`192.168.10.49` 与 WSL 真 Linux，含被打回来的两个 bug 的原始输出）：`docs/diagnosis/2026-10-15.md`。
- **验证**：全量 1712 passed | 5 skipped（`tree-perf` 的墙钟预算在并行负载下偶发；单独复跑通过）；`typecheck`（node + web）与 `electron-vite build` 干净。真机（WSL Linux，`PIPI_WSL_E2E=1`）5 passed——包含新增的两条：第三根 `AGENTS.md` 在真盘上字节相符、以及 CLAUDE 守卫在真 shell 下确实 stand down（这两条只有真机跑得出来：踩到过守卫最初写成 argv 一行命令、而不守本仓「argv 保持 content-free、真工作走 stdin」的约定——test double 只喂 stdin，于是静默不生效，是 e2e 把它挡下来的）。另：`provider: "anysearch"` 无 Key 可用已实测（一次真实搜索成功）。

## 真机验证（`crscu@192.168.10.49`，2026-10-15）

新增 opt-in 真机 e2e：`src/main/__tests__/remote-collab-e2e.test.ts`（`PIPI_REMOTE_E2E=1`；凭据从 app 自己的 `remote-history.json` 读、从不打印；测试结束把 `web-search.json` 逐字节还原）。9 passed，逐条证据：

- **第三根真的落下**：`~/.pi/agent/AGENTS.md` 1126 B、sha256 等于 shipped；根 journal `.pipi.json` 记下同一个哈希；真盘无 `*.pipi-tmp` 残留。
- **那台机器的 pi（1.0.4）确实会读它**：`resource-loader.js` 的 `loadContextFileFromDir(resolvedAgentDir)` 与候选表 `[AGENTS.override.md, AGENTS.md, AGENTS.MD, CLAUDE.md, CLAUDE.MD]` 与本机 1.2.0 逐字相同 → 保守档策略在那台机器上是活的（这是唯一一条必须看对端 pi 版本才能确认的事）。
- **活配置在 legacy 路径上，且被正确合并**：那台机器 `PI_CODING_AGENT_DIR`/`XDG_CONFIG_HOME` 都未设、`~/.pi/agent/web-search.json` 不存在、`~/.pi/web-search.json` 存在（含用户真实的 `summaryModel` + `workflow`）→ 解析链落在 legacy（`result.file` 就是它）；受管键写进去后 `summaryModel`/`workflow` 原样保留；同一份字节再同步一次**零上传**（对 `sftp.put` 计数）。
- **ssh `sh -s` 脚本在真 ssh 上跑通**（不是 wsl.exe）：探针解析出 legacy 路径、落盘脚本在真远端 shell 里完成 base64 → tmp → `mv -f`。
- **CLAUDE 守卫在 scratch HOME 上 stand down**：不写 `AGENTS.md`，同一次调用里两个子目录根照常同步。
- **免 Key 兜底在那台国内服务器上真的能用**：`api.anysearch.com` HTTP 200 / 0.89s / 有真实结果（这不是我们可控的前提，必须实测）；博查端点可达（假 Key 得 401，鉴权链路正常）；npm registry 可达。
- **预设表对旧版本兼容**：那台机器上是用户自装的 **pi-web-access 0.35.0**（本机参考版为 0.40.0），其配置目录解析链与 `bocha`/`anysearch` 支持都在 → 预设写入的键在那个版本里同样有效。

### 真机暴露的两个缺口（已修 —— 见下面的补记）

1. **密码（SFTP）通道装不了官方包**：那台机器上 `pi-subagents` **缺失**，而它是密码 profile → app 走 SFTP → 官方包子句挂在 ssh install trailer 上、SFTP 通道不会执行它（ADR 0013 记的老缺口）。实测后果：**那台机器的远端会话没有子代理**（shipped skills 自带的「没有子代理工具时怎么降级」措辞救了这个场面，不是空头承诺，但能力确实缺席）。
2. **`command -v pi` 探针看不见 nvm 式安装**：那台机器 `pi` 只在交互式 PATH 上（`~/.nvm/versions/node/v22.23.2/bin/pi`，由 `.bashrc` 提供）——`sh -s` 里的 `command -v pi` 为空，`bash -ic 'command -v pi'` 才有值。所以 `buildOfficialPackagesClause` 在 nvm/asdf 式安装的 key-auth 远端上会**静默跳过安装**。app 自己 spawn 远端 pi 用的是 `bash -ic`（pty.ts），所以会话能跑；只有「确保安装」这一句探不到。

## 补记（2026-10-15）：官方包送到 SFTP/WSL 目标，安装改走交互式 shell

上面两个缺口已修，**同一天在同一台机器上复验通过**。

### 决策

1. **密码/SFTP 通道有了自己的 ensure**：SFTP lease 只有文件 IO，但确实有 exec——`runSsh2Command`（已有的密码绑定，update-check 在用：密码 + keyboard-interactive，载荷走 channel stdin；**不是**「SFTP 无 exec 所以没办法」）。`installOfficialPackagesViaExec(run)` 把同一条 clause 跑在它上面，每台服务器每进程一次（`remotePackagesEnsured`）；clause 自己的 `test -d` 仍保证幂等，那道门只是省一次往返。与用户包镜像开关无关——这条不是用户可选的。
2. **WSL 也补上了**：UNC 文件同步装不了包，所以 ADR 0013 声称的「远端/WSL 都走 trailer」在 WSL 侧**从未有过调用点**（记录与实际不符的发现）。现在走 `runWslCommand`；`wslArgv` 已经是 `bash -ic` + ADR 0010 的 PATH 清洗，所以内层 shell 继承的是**发行版自己的** PATH（不是 Windows shim）。
3. **安装命令一律跑在交互式 shell 里**（`interactiveShellCommand`）：真机首轮实测把这条路钉死了——先把 pi 的绝对路径解析出来（`P=$HOME/.nvm/.../bin/pi`）再调 `"$P" install ...` 仍然**退出码 127**：

   ```
   /usr/bin/env: 'node': No such file or directory
   ```

   nvm 装的 `pi` 是个 `#!/usr/bin/env node` 壳，**`node` 也只在 .bashrc 的 PATH 上**。所以「解析路径」是错的修法；正解是跟 app 自己起远端 pi 一样走 `bash -ic`（解析与执行落在同一个环境里）。同一根因也修了用户包镜像 `buildMirrorScript`——它以前同样裸调 `pi`，在 nvm 机器上镜像必然静默失败。

### 真机复验（同一台 `crscu@192.168.10.49`）

- 真机 e2e 通过**生产密码绑定**（`runSsh2Command`）先卸再装：`pi-subagents` absent → **0.78.0**（`~/.pi/agent/npm/package.json` 多出 `"pi-subagents": "^0.78.0"`），第二次跑走 `test -d` 短路。10 passed。
- WSL 真机（`PIPI_WSL_E2E=1`）新增决定性用例：伪造一个**只经 `.bashrc` 可见**的 `pi`（记录自己被怎么调用），并断言非交互探针确实看不到它 → clause 仍然找到它并执行了两次 `install`。6 passed。
- 写入仍只在 `~/.pi/agent/npm/`、`AGENTS.md`、`.pipi.json`；`web-search.json` 逐字节还原，无临时文件残留。
- 副产品：**那台机器的远端会话现在真的能用子代理了**（之前没有）——这是缺口的真实修复，不只是「脚本能跑」。

### 代价与残留

- 远端安装 6s（0.78.0 实测 8.1s 墙钟）到冷缓存几分钟；clause 的 300s 超时覆盖它，失败只记一行日志、不阻断连接（`|| true`），下次重连重试。
- 若目标机 sshd **允许 sftp 但拒绝 exec**，则无 exec 可用 → 仍装不了。比之前残余窄得多（之前是「凡是密码服务器都装不了」）。
- 「不得含引号」这条旧约定曾被两个测试钉住，现按事实修正：载荷全部走 `sh -s` stdin，WSL argv 里只有 `wslInnerCommand("sh -s")`，所以脚本内部引号无害；改为钉真正承载的性质（payload 不进 argv、`|| true` 永不阻断）。
