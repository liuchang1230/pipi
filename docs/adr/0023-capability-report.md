# ADR 0023：能力体检——能力事实收进一份报表，由目标机上的扩展写清单

Status: **accepted**（2026-10-17）。实施：`src/shared/capabilities.ts`、`src/main/capability-report.ts`、`src/main/extensions/pipi-capabilities.ts`、`src/renderer/src/dialogs/CapabilitiesDialog.tsx`。

## 动机

产品定位是「远程 + AI 的整合层」，而用户问得最多的一类问题没有出口：「为什么它读不了文件 / 用不了子代理 / 搜不了网？」

原有的能力事实散在七处，各自判定、各自长成横幅或对话框：

- `local-pi.ts` 的 `PiPresence`（四态：装了没有、跑不跑得起来）
- `shared/pi-drift.ts`（目标机 pi 与契约版本的六态）
- `shared/package-drift.ts` + `package-mirror.ts`（目标机扩展包与本机已装版本）
- `extension-sync.ts`（随包扩展账本）、`skill-sync.ts`（随包技能账本）
- `search-config.ts`（联网搜索渠道）
- `model-sync.ts` / 模型配置对话框（模型）

「工具面」更是完全没有面：唯一的清点是开发脚本 `scripts/tools-inventory.mjs`，要 shell + 真 pi 才能跑。于是缺失表现为**沉默**——agent 不会用某个工具时，界面没有任何一处说「这个工具不在这台机器上」。

同时，RPC 协议（pi 1.3.0 的 `rpc-mode.js` 命令表）**没有** `get_tools`：工具清单只有扩展 API 的 `getAllTools()` 看得见，因为它要合并三层来源（pi 内置 / 随包扩展 / 用户自装 npm 包）。这是「必须由目标机上的扩展来写」的硬约束，不是设计偏好。

## 决策

1. **清单由随包扩展在目标机上写**（`pipi-capabilities.ts`，`session_start` → `<agentDir>/pipi-capabilities.json`）。三条纪律：原子写（tmp → rename，失败退回直写）、整段 `try/catch` 绝不抛、绝不写 stdout（rpc 模式用 stdout 传协议）。清单是派生数据，读不懂整份重写。
2. **主进程只经一条缝读**：`readPreview(relPath)`。本机 / WSL(UNC) / SFTP 三个 adapter 都由 target-fs 提供，所以 `capability-report.ts` 里没有传输分支；读不到按分类（not-found / denied / transport）变成报表上的人话，**不折成空值**（不变量：读不到 ≠ 不存在）。
3. **报表是六行，判定在纯函数里**（`buildCapabilityReport`）：目标 / pi 运行时 / 工具面 / 技能 / 模型 / 联网搜索。状态四态 `ok | warn | fail | unknown`；工具面按名字点名缺失的能力族（委派 / 联网）。未知画中性灰，不画红。
4. **修复动作只有两个是真的**：同步扩展包（`packages:sync-target`）与打开模型/搜索设置。其余给一句建议，不放假按钮。
5. **边界**：只说「在 / 不在 / 跑不起来」，绝不说「有新版」——ADR 0009 不被这条推翻。包漂移的「与本机不一致」提示仍归 ADR 0019，两者并列不合并（两个事实、两个动作）。

## 后果

- 取得代价：每个 target 一次 SFTP 租约（远端）或三次本地/UNC 读；清单只在会话启动时刷新，过期会在报表上写成「清单 N 小时前的快照」，而不是假装实时。
- 诚实边界：没有任何会话在该目标上跑过时，报表只能说「还没有能力清单」，不能凭空列出工具；这正是它想让人看见的状态。
- 不再有一个「能力总览」需要各自加横幅：新能力检查加在 `capabilities` module 里，横幅/面板/复制文本都读同一份 report。
- 后续：子代理调用渲染成 lane（外观评审候选 4）、失败→下一步（候选 5）都应读这份 report 的词汇，而不是再造一套状态。

**2026-11-05 补充（入口从聊天头搬进设置）**：能力体检是**诊断**（回答「缺什么」），不是每会话都会用到的动作。聊天头上每个永久按钮都该是动作，所以它从聊天头挪到 **设置 → 高级** 的一行动作（`ModelConfigDialog` 的 `.dialog-action-row`），仍按**当前活动页签**读那份清单（`activeTab`），弹层作为设置对话框的兄弟模态叠在上面。默认只列需要处理的行、全绿只有一行摘要这些契约一个字没改。

**2026-12-06 补充（清单退役，报表收窄为模型/搜索两行）**：用户裁定**能力清单三行是无人读的被动计数**——工具面/技能行只陈述事实，唯一修复按钮（同步扩展包）只在缺能力族时出现，而本地与远端都装齐精选包时永远不亮；与 2026-11-05 撤掉的「27 扩展」徽标同罪（无动作、无消费）。决策：

1. **随包扩展 `pipi-capabilities.ts` 退役**，进 `extension-sync.ts` 的 `RETIRED_FILES`（sha256 + markers 双识别）：本机 `retireShippedFiles` 升级时删除；远端走 pre-journal 一行式（`markers` 无空格，可过 `base64 -d`）。早期版本写出的 `pipi-capabilities.json` 不再有人写、也不再有人读，留在目标机上无害。
2. **报表收窄**：`buildCapabilityReport` 只折三行——会话目标 / 模型配置 / 联网搜索。models/search 本来就各有独立动作（打开模型与搜索设置），满足「每行一个动作、无动作则删」的标尺；「读不到 ≠ 不存在」与三条传输同一 `readPreview` 缝不变。
3. **独立面板删除**：`CapabilitiesDialog.tsx`、设置→高级的入口行、`.cap-*` CSS 全部移除；`capabilities:inspect` IPC 保留（两行事实仍走同一条缝），没有 UI 再调它时才彻底退役。
4. **工具面事实的权威出口回到** `scripts/tools-inventory.mjs`（开发期审计，探针扩展同一条 `getAllTools()` 路）。

验证：全量 2320 passed、typecheck 双绿；`shipped-text-capabilities.test.ts` 钉住随包清单不再分发，`extension-sync.test.ts` 钉住退役登记。 Glossary：「能力清单」转已退役词条，「能力体检」改写为收窄后的形状。
