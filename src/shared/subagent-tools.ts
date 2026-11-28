/**
 * 子代理工具面（ADR 0019 决策 3）。
 *
 * 背景：pi-subagents 的 `subagent` 工具声明曾经默认约 **18,239 字符**，而它在弱模型
 * （app 的 BYOK 国产端点全部如此）上只能每次请求常驻，`disabledFeatures` 全关能压到
 * **10,263 字符**。0.84.0 起模型面 schema 改成 **13 个顶层参数 + 开放的 `options` 袋**
 * （实测 ~2k 字符），大头已经被上游收掉了；开关仍然关掉 app 没有消费者的
 * `panes` / `lane-metadata` 与定时 run，但**不要再承诺 8k 级的收益**。
 *
 * 为什么默认关、且必须由用户显式打开：那个键写在**用户自己的**
 * `<agentDir>/extensions/subagent/config.json`（pi-subagents 唯一读取的位置；写
 * `<agentDir>/settings.json` 不会生效），而 app 与用户终端里的 pi **共用**同一个
 * agent 目录。悄悄关掉 `panes` / `lane-metadata` / 定时 run 会连用户在终端直接跑的
 * pi 一起改——这与「子代理模型」pin（一个用户本来就会设的值）不是一回事，属于
 * **移除能力**。
 */
export interface SubagentToolsSettings {
  /** 裁掉这一组功能族，省每请求的 schema 开销。默认 false。 */
  trimToolSurface: boolean;
}

export const DEFAULT_SUBAGENT_TOOLS_SETTINGS: SubagentToolsSettings = { trimToolSurface: false };

/** 只接受显式 true；其余（缺省、旧设置、损坏值）一律 false —— 与
 *  `normalizePackageMirror` 同一条规矩：动用户 pi 的能力必须是显式选择。 */
export function normalizeSubagentTools(value: unknown): SubagentToolsSettings {
  const v = (value ?? {}) as { trimToolSurface?: unknown };
  return { trimToolSurface: v.trimToolSurface === true };
}
