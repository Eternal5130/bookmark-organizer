// 供应商适配层：把「一次对话请求」翻译成各家的 HTTP 形状，并从各家的响应里
// 取回文本。这里不发请求——只构造对象、只解析对象，因此可以直接单测。
//
// 主流供应商就两种请求形态：
//   openai-compatible  OpenAI / DeepSeek / Kimi / 智谱 / SiliconFlow / OpenRouter
//                      以及本地的 Ollama、LM Studio（它们都提供兼容端点）
//   anthropic          Claude
// 加新的供应商，绝大多数情况下只是往 PROVIDER_PRESETS 里加一行，不用动代码。

export const PROVIDER_TYPES = {
  OPENAI: "openai-compatible",
  ANTHROPIC: "anthropic"
};

// ---------------------------------------------------------------------------
// 需要人工核对的常量都集中在这里。
// anthropic-version 是日期串，官方偶尔推新值；浏览器直连头是 Anthropic 用来
// 确认「调用方明知 key 会暴露在客户端」的开关，名字必须一字不差。
// 改这两个值之前请对照官方文档，不要凭印象。
const ANTHROPIC_VERSION = "2023-06-01";
const ANTHROPIC_BROWSER_HEADER = "anthropic-dangerous-direct-browser-access";
// Anthropic 的 max_tokens 是必填字段，省掉直接 400，所以「不限制」在这一家做不到，
// 只能给一个够大的值。各家模型的输出上限还不一样，填得比模型上限大同样会 400，
// 所以这里取的是当前绝大多数 Claude 模型都吃得下的档位。换成支持更长输出的模型
// 可以往上调——改之前请对照官方文档确认那个模型的上限，不要凭印象。
const ANTHROPIC_REQUIRED_MAX_TOKENS = 8192;
// ---------------------------------------------------------------------------

// 预设只提供 base URL，不提供模型名。各家的模型 ID 更新太频繁，内置的默认值
// 迟早过期，而过期的默认值比没有默认值更坑——用户会以为它是对的。模型名一律
// 由用户在配置里填，界面上给出「去哪儿查」的提示。
export const PROVIDER_PRESETS = [
  { id: "openai", label: "OpenAI", type: PROVIDER_TYPES.OPENAI, baseUrl: "https://api.openai.com/v1" },
  { id: "anthropic", label: "Anthropic（Claude）", type: PROVIDER_TYPES.ANTHROPIC, baseUrl: "https://api.anthropic.com/v1" },
  { id: "deepseek", label: "DeepSeek", type: PROVIDER_TYPES.OPENAI, baseUrl: "https://api.deepseek.com/v1" },
  { id: "moonshot", label: "Moonshot（Kimi）", type: PROVIDER_TYPES.OPENAI, baseUrl: "https://api.moonshot.cn/v1" },
  { id: "zhipu", label: "智谱 GLM", type: PROVIDER_TYPES.OPENAI, baseUrl: "https://open.bigmodel.cn/api/paas/v4" },
  { id: "siliconflow", label: "SiliconFlow", type: PROVIDER_TYPES.OPENAI, baseUrl: "https://api.siliconflow.cn/v1" },
  { id: "openrouter", label: "OpenRouter", type: PROVIDER_TYPES.OPENAI, baseUrl: "https://openrouter.ai/api/v1" },
  { id: "custom", label: "自定义（OpenAI 兼容）", type: PROVIDER_TYPES.OPENAI, baseUrl: "" }
];

export function findPreset(id) {
  return PROVIDER_PRESETS.find((preset) => preset.id === id) ?? null;
}

// 用户多半是从文档里整段复制 base URL 的，末尾斜杠、连着的 /chat/completions
// 都很常见。与其在界面上写一堆「请填到 /v1 为止」的说明，不如这里收拾干净。
export function normalizeBaseUrl(value) {
  let text = String(value ?? "").trim().replace(/\/+$/, "");
  text = text.replace(/\/(chat\/completions|messages|models)$/, "");
  return text;
}

// 在 normalize 的基础上再补两样用户最容易漏的东西：协议头，以及只填了域名时
// 的 /v1。已经带路径的一律不动——像智谱的 /api/paas/v4 补个 /v1 上去只会填错。
export function completeBaseUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw) {
    return "";
  }
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const text = normalizeBaseUrl(withScheme);
  try {
    const parsed = new URL(text);
    if (parsed.pathname === "/" || parsed.pathname === "") {
      return `${parsed.origin}/v1`;
    }
  } catch {
    return text;
  }
  return text;
}

// 申请主机权限用的 origin。拿不到就返回 null，让调用方给出「地址填得不对」。
export function originOf(baseUrl) {
  try {
    const parsed = new URL(normalizeBaseUrl(baseUrl));
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return `${parsed.origin}/*`;
  } catch {
    return null;
  }
}

// maxTokens 不传（或传 0/null）就是「不限制」：OpenAI 兼容那条路直接不发
// max_tokens，让服务端按模型自己的默认给满。分类一批要吐一百多条 JSON，
// 写死的上限一旦不够，整批就是被截断 + 解析失败，比多花几个 token 糟得多。
export function buildRequest({ type, baseUrl, apiKey, model, system, user, maxTokens = null }) {
  const root = normalizeBaseUrl(baseUrl);
  const limit = Number.isFinite(maxTokens) && maxTokens > 0 ? Math.floor(maxTokens) : null;

  if (type === PROVIDER_TYPES.ANTHROPIC) {
    return {
      url: `${root}/messages`,
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        [ANTHROPIC_BROWSER_HEADER]: "true"
      },
      body: {
        model,
        // 这一家省不掉，见文件顶部的常量说明。
        max_tokens: limit ?? ANTHROPIC_REQUIRED_MAX_TOKENS,
        // Anthropic 的 system 是顶层字段，不是 messages 里的一条。
        system,
        messages: [{ role: "user", content: user }]
      }
    };
  }

  return {
    url: `${root}/chat/completions`,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`
    },
    body: {
      model,
      ...(limit ? { max_tokens: limit } : {}),
      // 不发 response_format：兼容端点对它的支持参差不齐，不认识的会直接 400。
      // 提示词已经要求只输出 JSON，解析那边也容忍围栏和废话，够用了。
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ]
    }
  };
}

export function extractText(type, payload) {
  if (type === PROVIDER_TYPES.ANTHROPIC) {
    const blocks = Array.isArray(payload?.content) ? payload.content : [];
    return blocks
      .filter((block) => block?.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
  }
  return String(payload?.choices?.[0]?.message?.content ?? "").trim();
}

// 拉模型列表。它同时兼了「测试连接」的活：列表能拉回来，就说明地址、key、
// 网络和权限全都通了，不必再多发一次对话请求去验证。
export function buildModelsRequest({ type, baseUrl, apiKey }) {
  const root = normalizeBaseUrl(baseUrl);
  if (type === PROVIDER_TYPES.ANTHROPIC) {
    return {
      url: `${root}/models`,
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        [ANTHROPIC_BROWSER_HEADER]: "true"
      }
    };
  }
  return {
    url: `${root}/models`,
    headers: { authorization: `Bearer ${apiKey}` }
  };
}

// OpenAI 和 Anthropic 都回 {data:[{id}]}；Ollama 之类回 {models:[{name}]}。
// 两种都认，顺手去重排序——有的中转会把同一个模型报好几遍。
export function extractModels(payload) {
  const list = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : [];
  const ids = list
    .map((item) => (typeof item === "string" ? item : item?.id ?? item?.name))
    .filter(Boolean)
    .map(String);
  return [...new Set(ids)].sort((left, right) => left.localeCompare(right));
}

// 各家的错误结构不一样，但都爱把话放在 error.message 里。取不到就退回状态码，
// 至少让用户知道是 401 还是 429，而不是一句「请求失败」。
export function extractError(status, payload) {
  const message =
    payload?.error?.message ??
    payload?.error?.msg ??
    payload?.message ??
    (typeof payload?.error === "string" ? payload.error : "");
  const readable = String(message ?? "").trim();
  if (readable) {
    return `${status}：${readable}`;
  }
  return `请求失败（HTTP ${status}）`;
}

// 4xx 基本都是配置问题，重试多少次都一样；429 和 5xx 才值得退避重试。
export function isRetryableStatus(status) {
  return status === 429 || status >= 500;
}
