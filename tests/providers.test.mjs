import test from "node:test";
import assert from "node:assert/strict";
import {
  PROVIDER_PRESETS,
  PROVIDER_TYPES,
  buildModelsRequest,
  buildRequest,
  completeBaseUrl,
  extractError,
  extractModels,
  extractText,
  findPreset,
  isRetryableStatus,
  normalizeBaseUrl,
  originOf
} from "../src/providers.js";

test("every preset carries a known request shape", () => {
  const shapes = new Set(Object.values(PROVIDER_TYPES));
  for (const preset of PROVIDER_PRESETS) {
    assert.ok(shapes.has(preset.type), `${preset.id} 的形态未知`);
    assert.ok(preset.label, `${preset.id} 缺少显示名`);
  }
  assert.equal(findPreset("deepseek").type, PROVIDER_TYPES.OPENAI);
  assert.equal(findPreset("anthropic").type, PROVIDER_TYPES.ANTHROPIC);
  assert.equal(findPreset("nope"), null);
});

// 预设不内置模型名是有意为之：过期的默认模型 ID 比没有默认值更坑人。
test("presets ship no model id so a stale default cannot mislead", () => {
  for (const preset of PROVIDER_PRESETS) {
    assert.equal(preset.defaultModel, undefined, `${preset.id} 不应内置模型名`);
  }
});

test("tidies up pasted base urls", () => {
  assert.equal(normalizeBaseUrl("https://api.openai.com/v1/"), "https://api.openai.com/v1");
  assert.equal(normalizeBaseUrl("https://api.openai.com/v1/chat/completions"), "https://api.openai.com/v1");
  assert.equal(normalizeBaseUrl("https://api.anthropic.com/v1/messages"), "https://api.anthropic.com/v1");
  assert.equal(normalizeBaseUrl("https://api.openai.com/v1/models"), "https://api.openai.com/v1");
  assert.equal(normalizeBaseUrl("  https://api.deepseek.com/v1  "), "https://api.deepseek.com/v1");
  assert.equal(normalizeBaseUrl(undefined), "");
});

test("completes a bare host into a usable base url", () => {
  assert.equal(completeBaseUrl("api.deepseek.com"), "https://api.deepseek.com/v1");
  assert.equal(completeBaseUrl("https://api.deepseek.com"), "https://api.deepseek.com/v1");
  assert.equal(completeBaseUrl("https://api.deepseek.com/"), "https://api.deepseek.com/v1");
  // 已经带路径的一律不动：给智谱的 /api/paas/v4 补个 /v1 只会填错。
  assert.equal(completeBaseUrl("https://open.bigmodel.cn/api/paas/v4"), "https://open.bigmodel.cn/api/paas/v4");
  assert.equal(completeBaseUrl("http://localhost:11434/v1"), "http://localhost:11434/v1");
  assert.equal(completeBaseUrl("   "), "");
});

test("derives the origin pattern used to request host permission", () => {
  assert.equal(originOf("https://api.openai.com/v1"), "https://api.openai.com/*");
  assert.equal(originOf("http://localhost:11434/v1"), "http://localhost:11434/*");
  assert.equal(originOf("not a url"), null);
  assert.equal(originOf("ftp://example.com"), null);
});

test("builds an openai-compatible chat request", () => {
  const request = buildRequest({
    type: PROVIDER_TYPES.OPENAI,
    baseUrl: "https://api.deepseek.com/v1/",
    apiKey: "sk-test",
    model: "some-model",
    system: "你是分类器",
    user: "请分类",
    maxTokens: 2048
  });
  assert.equal(request.url, "https://api.deepseek.com/v1/chat/completions");
  assert.equal(request.headers.authorization, "Bearer sk-test");
  assert.equal(request.body.model, "some-model");
  assert.equal(request.body.max_tokens, 2048);
  assert.deepEqual(request.body.messages, [
    { role: "system", content: "你是分类器" },
    { role: "user", content: "请分类" }
  ]);
  // 兼容端点对 response_format 支持不一，不认识的会直接 400。
  assert.equal("response_format" in request.body, false);
});

test("omits max_tokens on openai-compatible when no limit is asked for", () => {
  const base = {
    type: PROVIDER_TYPES.OPENAI,
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-test",
    model: "some-model",
    system: "你是分类器",
    user: "请分类"
  };
  // 不传、传 null、传 0 都算「不限制」：字段整个不出现，服务端按模型默认给满。
  for (const maxTokens of [undefined, null, 0]) {
    const request = buildRequest({ ...base, maxTokens });
    assert.equal("max_tokens" in request.body, false);
  }
});

test("always sends max_tokens on anthropic because the API requires it", () => {
  const base = {
    type: PROVIDER_TYPES.ANTHROPIC,
    baseUrl: "https://api.anthropic.com/v1",
    apiKey: "sk-ant-test",
    model: "some-model",
    system: "你是分类器",
    user: "请分类"
  };
  // 省掉这个字段 Anthropic 会直接 400，所以「不限制」在这一家退化成一个大默认值。
  const unlimited = buildRequest(base);
  assert.equal(typeof unlimited.body.max_tokens, "number");
  assert.ok(unlimited.body.max_tokens > 0);
  // 显式给了值就照给的来。
  assert.equal(buildRequest({ ...base, maxTokens: 1024 }).body.max_tokens, 1024);
});

test("builds an anthropic messages request with system hoisted out", () => {
  const request = buildRequest({
    type: PROVIDER_TYPES.ANTHROPIC,
    baseUrl: "https://api.anthropic.com/v1",
    apiKey: "sk-ant-test",
    model: "some-model",
    system: "你是分类器",
    user: "请分类"
  });
  assert.equal(request.url, "https://api.anthropic.com/v1/messages");
  assert.equal(request.headers["x-api-key"], "sk-ant-test");
  assert.ok(request.headers["anthropic-version"], "必须带版本头");
  assert.equal(request.headers.authorization, undefined, "Anthropic 用 x-api-key，不用 Bearer");
  // system 是顶层字段，不能混进 messages。
  assert.equal(request.body.system, "你是分类器");
  assert.deepEqual(request.body.messages, [{ role: "user", content: "请分类" }]);
  assert.ok(request.body.max_tokens, "max_tokens 必填");
});

test("reads the reply text out of either response shape", () => {
  assert.equal(
    extractText(PROVIDER_TYPES.OPENAI, { choices: [{ message: { content: " {\"a\":1} " } }] }),
    '{"a":1}'
  );
  assert.equal(
    extractText(PROVIDER_TYPES.ANTHROPIC, {
      content: [{ type: "text", text: "前半" }, { type: "thinking", text: "忽略" }, { type: "text", text: "后半" }]
    }),
    "前半后半"
  );
  assert.equal(extractText(PROVIDER_TYPES.OPENAI, {}), "");
  assert.equal(extractText(PROVIDER_TYPES.ANTHROPIC, {}), "");
});

test("surfaces provider error messages and falls back to the status code", () => {
  assert.match(extractError(401, { error: { message: "Invalid API key" } }), /401.*Invalid API key/);
  assert.match(extractError(400, { message: "模型不存在" }), /400.*模型不存在/);
  assert.match(extractError(500, {}), /HTTP 500/);
  assert.match(extractError(503, null), /HTTP 503/);
});

test("retries only on rate limits and server faults", () => {
  assert.equal(isRetryableStatus(429), true);
  assert.equal(isRetryableStatus(500), true);
  assert.equal(isRetryableStatus(502), true);
  assert.equal(isRetryableStatus(401), false);
  assert.equal(isRetryableStatus(400), false);
  assert.equal(isRetryableStatus(404), false);
});

test("builds a models request authenticated the same way as chat", () => {
  const openai = buildModelsRequest({
    type: PROVIDER_TYPES.OPENAI,
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-test"
  });
  assert.equal(openai.url, "https://api.deepseek.com/v1/models");
  assert.equal(openai.headers.authorization, "Bearer sk-test");

  const anthropic = buildModelsRequest({
    type: PROVIDER_TYPES.ANTHROPIC,
    baseUrl: "https://api.anthropic.com/v1",
    apiKey: "sk-ant-test"
  });
  assert.equal(anthropic.url, "https://api.anthropic.com/v1/models");
  assert.equal(anthropic.headers["x-api-key"], "sk-ant-test");
  assert.ok(anthropic.headers["anthropic-version"]);
});

test("reads model ids out of the shapes providers actually return", () => {
  // OpenAI / Anthropic
  assert.deepEqual(extractModels({ data: [{ id: "b-model" }, { id: "a-model" }] }), ["a-model", "b-model"]);
  // Ollama 之类
  assert.deepEqual(extractModels({ models: [{ name: "local-model" }] }), ["local-model"]);
  assert.deepEqual(extractModels({ data: ["plain-string"] }), ["plain-string"]);
  // 有的中转会把同一个模型报好几遍。
  assert.deepEqual(extractModels({ data: [{ id: "same" }, { id: "same" }] }), ["same"]);
  assert.deepEqual(extractModels({}), []);
  assert.deepEqual(extractModels(null), []);
});
