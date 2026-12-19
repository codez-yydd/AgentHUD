/**
 * 17 家上游厂商 + 别名解析（纯函数，可在 Node 里直接单测）。
 *
 * - 上游 Agent Speed 的 17 个角色包 id 与 manifest.vendors 对应关系来自
 *   角色包清单。
 *   `jev` 在上游 manifest 里 vendors 为空数组，这里按包 id `jev` 归为 jev 家。
 * - 解析顺序：先用 provider 字段（去掉 account: 前缀）匹配，匹配不到再用 modelId；
 *   网关类 provider（opencode-go / openrouter / vercel / ollama / bedrock 等）故意
 *   不设别名，让模型名决定厂商。
 */

export type VendorId =
  | "anthropic"
  | "deepseek"
  | "google"
  | "zhipu"
  | "openai"
  | "xai"
  | "tencent"
  | "jev"
  | "moonshot"
  | "meta"
  | "minimax"
  | "mistral"
  | "perplexity"
  | "alibaba"
  | "rwkv"
  | "bytedance"
  | "baidu"
  | "agent";

export interface VendorDef {
  id: string;
  /** 上游发布目录中的角色包 ID。 */
  packId: string;
  zh: string;
  en: string;
  /** 角色包 vendor 键（manifest.vendors）。 */
  manifestVendors: string[];
  accent: string;
  accent2: string;
  /** model id / provider 别名（小写；按词边界/连字符前缀匹配）。 */
  aliases: string[];
}

export const VENDORS: VendorDef[] = [
  {
    id: "anthropic", packId: "claude", zh: "Claude", en: "Claude", manifestVendors: ["anthropic"],
    accent: "#D97757", accent2: "#F3B29A",
    aliases: ["anthropic", "claude", "claude-code", "claude-desktop", "claude-ai"],
  },
  {
    id: "deepseek", packId: "deepseek", zh: "DeepSeek", en: "DeepSeek", manifestVendors: ["deepseek"],
    accent: "#4D6BFE", accent2: "#8CA4FF",
    aliases: ["deepseek", "deep-seek", "deepseek-ai"],
  },
  {
    id: "google", packId: "gemini", zh: "Gemini", en: "Gemini", manifestVendors: ["google"],
    accent: "#7B8CFF", accent2: "#B9A6FF",
    aliases: ["google", "gemini", "gemma", "vertex", "vertexai", "google-ai", "palm", "bard"],
  },
  {
    id: "zhipu", packId: "glm", zh: "GLM", en: "GLM", manifestVendors: ["zhipu"],
    accent: "#3E6BFF", accent2: "#7FA6FF",
    aliases: ["zhipu", "zhipuai", "glm", "z-ai", "zai", "bigmodel", "chatglm", "codegeex", "cogview"],
  },
  {
    id: "openai", packId: "gpt", zh: "GPT", en: "GPT", manifestVendors: ["openai"],
    accent: "#10A37F", accent2: "#5EE2BC",
    aliases: ["openai", "gpt", "chatgpt", "codex", "gpt-oss", "o1", "o3", "o4"],
  },
  {
    id: "xai", packId: "grok", zh: "Grok", en: "Grok", manifestVendors: ["xai"],
    accent: "#E8C25A", accent2: "#FFE6A6",
    aliases: ["xai", "x-ai", "grok", "grok-build"],
  },
  {
    id: "tencent", packId: "hunyuan", zh: "混元", en: "Hunyuan", manifestVendors: ["tencent"],
    accent: "#0052D9", accent2: "#5FB2FF",
    aliases: ["tencent", "hunyuan", "hunyuan-ai"],
  },
  {
    id: "jev", packId: "jev", zh: "JEV", en: "JEV", manifestVendors: [],
    accent: "#E0408A", accent2: "#FF8FC4",
    aliases: ["jev", "jev-ai"],
  },
  {
    id: "moonshot", packId: "kimi", zh: "Kimi", en: "Kimi", manifestVendors: ["moonshot"],
    accent: "#8E8CFF", accent2: "#C2C0FF",
    aliases: ["moonshot", "moonshotai", "kimi", "kimi-code"],
  },
  {
    id: "meta", packId: "llama", zh: "Llama", en: "Llama", manifestVendors: ["meta"],
    accent: "#0668E1", accent2: "#73B7FF",
    aliases: ["meta", "meta-llama", "llama", "llama-ai"],
  },
  {
    id: "minimax", packId: "minimax", zh: "MiniMax", en: "MiniMax", manifestVendors: ["minimax"],
    accent: "#FF5F7E", accent2: "#FFA3B8",
    aliases: ["minimax", "minimax-ai", "abab", "hailuo"],
  },
  {
    id: "mistral", packId: "mistral", zh: "Mistral", en: "Mistral", manifestVendors: ["mistral"],
    accent: "#FA520F", accent2: "#FFB07A",
    aliases: ["mistral", "mistralai", "mixtral", "codestral", "devstral", "magistral"],
  },
  {
    id: "perplexity", packId: "perplexity", zh: "Perplexity", en: "Perplexity", manifestVendors: ["perplexity"],
    accent: "#20B8CD", accent2: "#8CE5F2",
    aliases: ["perplexity", "pplx", "sonar"],
  },
  {
    id: "alibaba", packId: "qwen", zh: "通义千问", en: "Qwen", manifestVendors: ["alibaba"],
    accent: "#615CED", accent2: "#A9A5FF",
    aliases: ["alibaba", "aliyun", "dashscope", "qwen", "qwenlm", "tongyi", "qwq", "qvq", "wanx"],
  },
  {
    id: "rwkv", packId: "rwkv", zh: "RWKV", en: "RWKV", manifestVendors: ["rwkv"],
    accent: "#7B4DFF", accent2: "#B89BFF",
    aliases: ["rwkv", "rwkv-ai"],
  },
  {
    id: "bytedance", packId: "seed", zh: "豆包 Seed", en: "Seed", manifestVendors: ["bytedance"],
    accent: "#4E8DF5", accent2: "#9EC7FF",
    aliases: ["bytedance", "doubao", "seed", "volcengine", "volces", "ark"],
  },
  {
    id: "baidu", packId: "wenxin", zh: "文心", en: "Wenxin", manifestVendors: ["baidu"],
    accent: "#2932E1", accent2: "#7C86FF",
    aliases: ["baidu", "wenxin", "ernie", "qianfan"],
  },
];

export const AGENT_VENDOR: VendorDef = {
  id: "agent", packId: "agent", zh: "自定义", en: "Custom", manifestVendors: [],
  accent: "#38BDF8", accent2: "#A5F3FC",
  aliases: [],
};

const BY_ID = new Map<string, VendorDef>(VENDORS.map((v) => [v.id, v]));

export function getVendor(id: string | null | undefined): VendorDef | null {
  if (!id) return null;
  return BY_ID.get(id) ?? null;
}

export function normVendorToken(raw: string | null | undefined): string {
  if (!raw) return "";
  let s = raw.trim().toLowerCase();
  if (s.startsWith("account:")) s = s.slice("account:".length);
  return s;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function aliasHit(token: string, alias: string): boolean {
  if (!token || !alias) return false;
  if (token === alias) return true;
  // 按非字母数字边界或 - _ / . : 空格分隔的词首命中：gpt-6、claude-sonnet、qwen3 等
  const re = new RegExp(`(^|[^a-z0-9])${escapeRegExp(alias)}($|[^a-z0-9]|[-_.:/@])`, "i");
  if (re.test(token)) return true;
  // 连续写在一起的型号（如 qwen3、glm5、o3mini）：alias 长度 >= 3 且后跟数字
  if (alias.length >= 3 && token.startsWith(alias) && /^[0-9]/.test(token.slice(alias.length))) return true;
  // 带路径/渠道前缀（openrouter/anthropic/claude-...）
  return token.includes("/" + alias) || token.includes(":" + alias);
}

function matchText(text: string, vendors: VendorDef[]): VendorDef | null {
  const token = normVendorToken(text);
  if (!token) return null;
  let best: { v: VendorDef; score: number } | null = null;
  for (const v of vendors) {
    for (const alias of v.aliases) {
      if (!aliasHit(token, alias)) continue;
      // 越靠前的别名越精确（id 本身 > 其它别名），同分取先出现厂商
      const score = token === alias ? 0 : v.aliases.indexOf(alias) + 1;
      if (!best || score < best.score) best = { v, score };
    }
  }
  return best?.v ?? null;
}

/** 从 modelId / provider 解析厂商。provider 优先（网关类不设别名则回退模型名）。 */
export function resolveVendor(
  modelId: string | null | undefined,
  provider?: string | null, vendors = VENDORS
): VendorDef | null {
  return matchText(provider ?? "", vendors) ?? matchText(modelId ?? "", vendors);
}

/** 由上游角色包（id + vendors）反推厂商；`jev` 空 vendors 用包 id 兜底。 */
export function vendorForPack(pack: { id: string; vendors: string[] }, vendors = VENDORS): VendorDef | null {
  const exact = vendors.find(v => v.packId === pack.id);
  if (exact) return exact;
  for (const v of vendors) {
    if (pack.vendors.some((pv) => v.manifestVendors.includes(pv.toLowerCase()))) return v;
  }
  return null;
}

/** 某个厂商在本地包里应优先选用的包 id（可能与上游包 id 不同则按 vendors 查）。 */
export function packMatchesVendor(pack: { id: string; vendors: string[] }, vendor: VendorDef): boolean {
  if (vendor.id === "agent") return false;
  if (pack.id === vendor.packId) return true;
  return pack.vendors.some((pv) => vendor.manifestVendors.includes(pv.toLowerCase()));
}

export function vendorLabel(v: VendorDef, locale: "zh" | "en"): string {
  return locale === "en" ? v.en : v.zh;
}
