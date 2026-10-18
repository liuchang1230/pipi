/**
 * SEARCH_PRESETS — 联网搜索的一键配置模板（BYOK，app 不代持 Key）。
 *
 * 值落到 pi-web-access 自己的配置文件 `web-search.json`（位置解析见
 * src/main/search-config.ts，它镜像扩展的 getWebSearchConfigDir）。
 * 每个模板只决定两件事：
 *   - `provider`：顶层默认 provider（扩展按 `searchProvider ?? provider`
 *     解析，写入时同样尊重这个优先级，见 writeProviderField）；
 *   - `apiKeyField`：web-search.json 里携带 Key 的字段名。
 * Key 一律用户粘贴（例外：AnySearch 免 Key、Kimi 复用已配置的模型凭据）。
 * provider id 与 Key 字段名均对照本机 pi-web-access 源码核对
 * （gemini-search.ts RESOLVED_SEARCH_PROVIDERS / 各 provider 的
 * resolveCredential configKey，2026-10-15，包版本 0.40.0）。
 */

export interface SearchPreset {
  /** 稳定唯一键（测试/未来持久化用）。 */
  key: string;
  /** 芯片显示名。 */
  label: string;
  /** pi-web-access 的 provider id（RESOLVED_SEARCH_PROVIDERS 之一）。 */
  provider: string;
  /** web-search.json 里携带 Key 的字段名；缺省 = 该渠道不需要单独 Key。 */
  apiKeyField?: string;
  /** 免 Key 渠道（零配置可用）。与 apiKeyField 互斥。 */
  keyless?: boolean;
  /** 芯片 title 提示。 */
  hint?: string;
}

export const SEARCH_PRESETS: SearchPreset[] = [
  {
    key: "anysearch",
    label: "AnySearch（免 Key）",
    provider: "anysearch",
    keyless: true,
    hint: "匿名聚合搜索，零配置可用，也是新装机的默认兜底；质量与额度随上游波动",
  },
  {
    key: "bocha",
    label: "博查",
    provider: "bocha",
    apiKeyField: "bochaApiKey",
    hint: "国内搜索 API（api.bochaai.com），按量计费",
  },
  {
    key: "zai",
    label: "智谱 Coding",
    provider: "zai",
    apiKeyField: "zaiApiKey",
    hint: "GLM 编码套餐 Key（与 ZAI_API_KEY 环境变量同义）",
  },
  {
    key: "kimi",
    label: "Kimi",
    provider: "kimi",
    hint: "复用 pi 里已配置的 Kimi 模型凭据，无需单独搜索 Key",
  },
  {
    key: "brave",
    label: "Brave",
    provider: "brave",
    apiKeyField: "braveApiKey",
    hint: "Brave Search API，免费档有每月限额",
  },
  {
    key: "tavily",
    label: "Tavily",
    provider: "tavily",
    apiKeyField: "tavilyApiKey",
    hint: "面向 agent 的搜索 API，注册送额度",
  },
  {
    key: "exa",
    label: "Exa",
    provider: "exa",
    apiKeyField: "exaApiKey",
    hint: "语义/神经搜索，对研究类查询更强",
  },
];

/** The keyless preset a fresh install falls back to (must exist above). */
export const DEFAULT_KEYLESS_PRESET_KEY = "anysearch";

export function findSearchPreset(key: string): SearchPreset | undefined {
  return SEARCH_PRESETS.find((p) => p.key === key);
}

/** What the renderer may know about the local web-search.json: the resolved
 *  path, the default provider, and WHICH key fields hold a value (names only —
 *  key values never cross to the renderer). Shared so preload types it without
 *  importing main-process modules. */
export interface WebSearchStatus {
  /** The resolved local config file the next pi will read. */
  path: string;
  /** Current default provider id, when one is set. */
  provider?: string;
  /** Key fields with a value (names only — values never reach the renderer). */
  setKeys: string[];
}

/**
 * Every web-search.json key the app knows how to manage — the union of the
 * presets' key fields plus the two provider keys. Exactly these cross to
 * remote/WSL during the search-config sync (local wins when present,
 * remote-only keys of ours are preserved); anything else stays put (ADR 0018).
 */
export const MANAGED_SEARCH_CONFIG_KEYS: readonly string[] = [
  "provider",
  "searchProvider",
  ...SEARCH_PRESETS.flatMap((p) => (p.apiKeyField ? [p.apiKeyField] : [])),
];
