# 2026-11-13 远程反复弹登录框（员工会话在 49 上）

## 症状

员工 tab（远程辖区 `crscu@192.168.10.49`，路径含空格）打开后：登录框输入密码显示「登录成功」，但文件面板反复报
`file:list: 认证失败：需要密码或密钥未授权`，登录框反复弹。同一时刻 RPC 聊天通道正常（能对话）。

## 取证时间线（pipi-debug.log）

- 04:38–06:26：普通远程 tab 正常（`channel=sftp:crscu@…`，SFTP lease 工作）。
- 07:32:14 关窗进托盘 → 07:32:31 重启（员工功能首跑）。
- 07:52:30 `rpc-1 SPAWNED … (password=false)` + `provision ssh-key` + `read-budget channel=ssh:` → **get_state 成功**。
- 07:52:34 `from-file FAILED key-auth remote read failed`（此时 tab 尚无 sessionPath——新会话无文件的正常回退信号，**不是**认证错误，文案误导）。
- 真正弹登录框的来源：`getSftpLease` 的熔断器（`emitRemoteStatus(needPassword)`）与 `file:list` 的 IPC reject。

## 探针实锤（一次性脚本，已删；正式工具 `scripts/diagnose-remote-auth.mjs`）

| 探针 | 结果 |
|---|---|
| [1] ssh2 exec + 密码 | PASS |
| [2] ssh.exe BatchMode exec | PASS（读 `~/.ssh/config` 的 49 条目 + IdentityFile） |
| [3] ssh2-sftp-client + 密码 | PASS |
| [4a] agent `\pipe\openssh-ssh-agent` + keys | **FAIL "Invalid cygwin unix socket path"**（ssh-agent 服务 Stopped/Disabled） |
| [4b] keys only（无 agent） | FAIL "All configured authentication methods failed" |
| [4c] 单把 ed25519 | **PASS** |
| [4d] 数组 [ed25519, rsa] | **FAIL 同 [4b]** —— ssh2 的 `privateKey` 只认单值 |

## 根因（三个叠加）

1. **员工 remote profile 不带密码**（员工接线时埋的）：`createTabInternal` 组装员工 profile 没查连接历史 → `tab.remote.password` 空 → `targetFromTab` 选 key-auth 通道。RPC 巧合成功（ssh.exe 读 `~/.ssh/config`），文件通道必败。
2. **`remoteAuthOptions` 的无密码形状本身是坏的**：默认挂 `\pipe\openssh-ssh-agent`（服务停用 → ssh2 直接抛连接错误，连密钥尝试都到不了）；`privateKey` 传 Buffer 数组被 ssh2 静默拒绝。即「没配密码的机器 + 有默认密钥」这个本来能通的场景一直不通。
3. **熔断器按服务器记账、不认凭据形状**：无密码轮询的认证失败把整个服务器冷却 60s，**带密码的合法调用也被短路** → 用户输完密码 probe 成功（probe 路径清熔断器），但下一次 `file:list` 在输密码前已被熔断器挡住 → 弹框 → 循环。

## 修复（三处）

1. `remote-history.ts` 增加 `findSavedPassword`（host+user+port+agentDir 精确匹配，绝不猜）；员工 profile 组装时注入。
2. `src/main/sftp-auth.ts`（新，纯函数）：`keyAuthAttempts`（agent 仅在 `SSH_AUTH_SOCK` 显式设置时挂；密钥**逐把**候选）；`shouldShortCircuit`（按凭据形状冷却——形状变了立即放行，同形状才冷却）。`getSftpLease` 与 `probeRemote` 都改为逐把尝试。测试 `sftp-auth.test.ts` 10 例。
3. 顺手修了 `shouldShortCircuit` 首版「收 `now` 参数却用 `Date.now()`」的脏函数（测试抓的）。

## 验证

- 全量 vitest **2222 passed**；typecheck 双绿；build 干净。
- `node scripts/diagnose-remote-auth.mjs 192.168.10.49 crscu 22`：password PASS / key#1(ed25519) PASS / key#2(rsa) FAIL（无害——逐把尝试下正确密钥先成功）。
- 真机人工验收：重启 app 后开员工 tab，文件树/预览应正常，不再反复弹登录框。

## 教训

- 「探针的失败输出被截断」会把 PASS 误读成 ERROR（第一版 [2]）——诊断脚本的 stderr 也要完整。
- 「登录成功但反复要登录」这种死循环，优先怀疑**凭据没有流到所有需要它的通道**，而不是怀疑密码本身。
- ssh2 的数组 privateKey 静默失败、Windows 默认 agent pipe 抛异常——这两个「看起来无害的默认值」都能把整个认证候选集报废。
