/**
 * 「连上之后要给目标机铺什么」—— 六种内容 × 三条通道，**一张表**。
 *
 * 为什么（2026-10-20，架构评审候选 #5）：这三条通道的铺装代码分别写在
 * `index.ts` 的三段里（密码 SFTP :1485、免密 ssh :864、WSL :1617），各自带自己的
 * 门（主题 TTL、扩展 digest、搜索配置 digest、官方包「本会话已 ensure」、用户包镜像
 * 开关），于是**哪条通道铺什么**只存在于读过那三段的人的脑子里。历史上已经因此
 * 漏过两次：官方包在密码服务器上「静默缺席」（注释记在 :1579-1586），用户包镜像
 * 在 WSL 上从来没有接过（这次补上，见 ADR 0030）。
 *
 * 这里只做**决策**，不做传输：`provisionPlan(ctx)` 回答「对这台机器、这条通道，
 * 哪些内容该铺、哪些明确不铺、为什么」。传输体仍然住在原处（它们各自的 seam 是
 * `TargetFs` / `CommandRunner`，那两条已经够深了），但新增一种内容时**必须**在
 * 这张表里给三条通道各写一格 —— 否则矩阵测试就红。
 */

/** 一次接入要铺的内容。顺序 = 执行顺序（后面的依赖前面的落点）。 */
export const PROVISION_CONTENTS = [
  "themes",
  "extensions",
  "skills",
  "webSearch",
  "officialPackages",
  "userPackages",
] as const;

export type ProvisionContent = (typeof PROVISION_CONTENTS)[number];

/** 三条通道。名字说的是**凭据形态**，不是产品概念。 */
export const PROVISION_TRANSPORTS = ["sftp-password", "ssh-key", "wsl"] as const;

export type ProvisionTransport = (typeof PROVISION_TRANSPORTS)[number];

export interface ProvisionContext {
  transport: ProvisionTransport;
  /**
   * 目标连接带了 `agentDir` 覆盖。免密通道的铺装脚本写死 `$HOME/.pi/agent`
   * （见 extension-sync 的 trailer），覆盖时落点不成立 —— 历史上整条 stand down，
   * 并打印「manual install required」。密码通道能把覆盖目录写进 SFTP 路径，所以它
   * 不受影响。
   */
  agentDirOverride: boolean;
  /** 用户自己开的「把本机扩展包镜像到目标机」（`settings.packageMirror.enabled`）。 */
  packageMirror: boolean;
}

export type ProvisionStep =
  | { content: ProvisionContent; action: "run" }
  /** `reason` 是给日志与测试看的**人话**：为什么不铺，不是「没实现」。 */
  | { content: ProvisionContent; action: "skip"; reason: string };

const SKIP_THEMES_SSH = "免密通道只有 ssh 脚本，主题要写多份文件且只影响观感，没有为它开一条通道";
const SKIP_THEMES_WSL = "WSL 刻意不同步主题：发行版保留自己的 pi settings/主题（2026-08 的决定）";
const SKIP_AGENT_DIR = "agentDir 覆盖：免密铺装脚本的落点是 $HOME/.pi/agent，覆盖后不成立（按设计不代劳）";
const SKIP_MIRROR_OFF = "用户没有开启扩展包镜像（settings.packageMirror.enabled）";

/**
 * 计划表。纯函数：给同样的上下文永远给同样的答案，不读时钟、不读全局状态
 * （具体的 TTL / digest 门仍在各传输体里，那是「这一次要不要真的传」的判断）。
 */
export function provisionPlan(ctx: ProvisionContext): ProvisionStep[] {
  const { transport, agentDirOverride, packageMirror } = ctx;
  const standDownFiles = transport !== "sftp-password" && agentDirOverride;
  const skip = (content: ProvisionContent, reason: string): ProvisionStep => ({ content, action: "skip", reason });
  const run = (content: ProvisionContent): ProvisionStep => ({ content, action: "run" });

  return PROVISION_CONTENTS.map((content) => {
    switch (content) {
      case "themes":
        if (transport === "ssh-key") return skip(content, SKIP_THEMES_SSH);
        if (transport === "wsl") return skip(content, SKIP_THEMES_WSL);
        return run(content);
      case "extensions":
      case "skills":
      case "webSearch":
        return standDownFiles ? skip(content, SKIP_AGENT_DIR) : run(content);
      case "officialPackages":
        // 三条通道都铺，但**机制不同**：密码/WSL 走一次 exec（`installOfficialPackagesViaExec`），
        // 免密走铺装脚本里的 trailer（`buildOfficialPackagesClause`）。这是传输细节，
        // 不属于这张表 —— 表只回答「铺不铺」。
        return run(content);
      case "userPackages":
        if (!packageMirror) return skip(content, SKIP_MIRROR_OFF);
        return run(content);
    }
  });
}

/** 调试用的一行摘要：`wsl: themes=skip extensions=run …`。 */
export function describePlan(plan: readonly ProvisionStep[]): string {
  const part = (step: ProvisionStep) =>
    step.action === "run" ? `${step.content}=run` : `${step.content}=skip(${step.reason})`;
  return plan.map(part).join(" ").replace(/\s+/g, " ");
}
