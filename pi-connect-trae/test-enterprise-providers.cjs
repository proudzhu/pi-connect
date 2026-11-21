/**
 * Offline regression test for the Pi enterprise-model wiring.
 *
 * Covers, without a network, a signed-in account, or the Pi host:
 *   1. a discovered row becomes a `trae` model descriptor whose id is the
 *      display-unique name while the tenant's `config_name` stays on the entry;
 *   2. that row's request is rewritten back to the wire id and the row's own
 *      api/baseUrl, so the endpoint gets what it expects;
 *   3. the tenant key replaces the host's region credential, and the Anthropic
 *      route additionally gets the bearer header its beta endpoint demands;
 *   4. the on-disk snapshot drives the listing across runs and drops the
 *      plaintext key, while a damaged row is refused.
 *
 * Run with: node pi-connect-trae/test-enterprise-providers.cjs
 */
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const MODULE = pathToFileURL(join(__dirname, "lib", "enterprise-providers.js")).href;

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok ${name}`);
};

/** One entry shaped like `parseEnterpriseModels()` output. */
const entry = (overrides = {}) => ({
  wireId: "model-b",
  api: "openai-responses",
  baseUrl: "https://gw.example/v1/ai/b",
  apiKey: "provider-key-12345",
  model: {
    id: "model-b 企业版",
    name: "model-b 企业版",
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 32768,
  },
  ...overrides,
});

(async () => {
  const {
    enterpriseRequest,
    enterpriseRequestOptions,
    fromCachedEnterpriseEntry,
    toCachedEnterpriseEntry,
    toMergedPiEnterpriseModel,
  } = await import(MODULE);

  await check("a row is listed under trae with its display-unique id", async () => {
    const merged = toMergedPiEnterpriseModel(entry(), "trae", "租户qwen4-max");
    assert.equal(merged.id, "租户qwen4-max");
    assert.equal(merged.provider, "trae");
    assert.equal(merged.name, "model-b 企业版");
    assert.equal(merged.api, "openai-responses");
    assert.equal(merged.baseUrl, "https://gw.example/v1/ai/b");
    assert.equal(merged.reasoning, false);
    assert.deepEqual(merged.input, ["text", "image"]);
    assert.equal(merged.contextWindow, 200000);
    assert.equal(merged.maxTokens, 32768);
  });

  await check("the request keeps the wire id, the row's api and the row's base URL", async () => {
    const model = toMergedPiEnterpriseModel(entry(), "trae", "租户qwen4-max");
    // The host resolved the merged row against the region provider (loopback
    // shim base URL); the dispatcher must send the tenant's own transport.
    const request = enterpriseRequest(entry(), {
      ...model,
      baseUrl: "http://127.0.0.1:50123/v1",
      thinkingLevelMap: { high: "high" },
    });
    assert.equal(request.id, "model-b", "the tenant endpoint expects its config_name");
    assert.equal(request.api, "openai-responses");
    assert.equal(request.baseUrl, "https://gw.example/v1/ai/b");
    assert.equal(request.name, "model-b 企业版");
    assert.equal(request.provider, "trae");
    assert.equal(request.contextWindow, 200000);
    assert.deepEqual(request.thinkingLevelMap, { high: "high" });
  });

  await check("the tenant key replaces the region credential", async () => {
    const options = enterpriseRequestOptions(entry(), "tenant-key", {
      apiKey: "loopback-shim-token",
      maxTokens: 4096,
      signal: undefined,
    });
    assert.equal(options.apiKey, "tenant-key");
    assert.equal(options.maxTokens, 4096);
    assert.equal(options.headers, undefined, "OpenAI-compatible rows need no extra header");
  });

  await check("anthropic rows also carry the bearer header their beta endpoint requires", async () => {
    const options = enterpriseRequestOptions(
      entry({ api: "anthropic-messages" }),
      "tenant-key",
      { apiKey: "loopback-shim-token", headers: { "x-extra": "1" } },
    );
    assert.equal(options.apiKey, "tenant-key");
    assert.deepEqual(options.headers, { "x-extra": "1", Authorization: "Bearer tenant-key" });
  });

  await check("the shim credential never travels to a tenant endpoint", async () => {
    const options = enterpriseRequestOptions(entry(), "tenant-key", {
      apiKey: "loopback-shim-token",
      headers: { Authorization: "Bearer loopback-shim-token", "x-api-key": "loopback-shim-token", "x-extra": "1" },
    });
    assert.equal(options.apiKey, "tenant-key");
    assert.deepEqual(options.headers, { "x-extra": "1" }, "only caller headers survive on OpenAI-compatible rows");
    // Without caller headers there is nothing to add for a non-Anthropic row.
    assert.equal(enterpriseRequestOptions(entry(), "tenant-key", { apiKey: "shim" }).headers, undefined);
    // Anthropic gets the tenant bearer, never the shim one.
    const anthropic = enterpriseRequestOptions(entry({ api: "anthropic-messages" }), "tenant-key", {
      headers: { authorization: "Bearer shim", "X-Api-Key": "shim" },
    });
    assert.deepEqual(anthropic.headers, { Authorization: "Bearer tenant-key" });
  });

  await check("the snapshot keeps the listing and drops the key", async () => {
    const cached = toCachedEnterpriseEntry(entry());
    assert.equal(cached.apiKey, undefined);
    assert.equal(JSON.stringify(cached).includes("provider-key-12345"), false);
    const { apiKey: _dropped, ...withoutKey } = entry();
    assert.deepEqual(fromCachedEnterpriseEntry(cached), withoutKey);

    const anthropic = entry({
      wireId: "model-c",
      api: "anthropic-messages",
      baseUrl: "https://gw.example/M",
      model: { ...entry().model, id: "model-c", name: "model-c", input: ["text"] },
    });
    const { apiKey: _droppedAnthropic, ...anthropicWithoutKey } = anthropic;
    assert.deepEqual(fromCachedEnterpriseEntry(toCachedEnterpriseEntry(anthropic)), anthropicWithoutKey);
  });

  await check("a damaged snapshot row is refused", async () => {
    assert.equal(fromCachedEnterpriseEntry(undefined), undefined);
    assert.equal(fromCachedEnterpriseEntry(null), undefined);
    assert.equal(fromCachedEnterpriseEntry({ wireId: "x", api: "openai-completions", baseUrl: "" }), undefined);
    assert.equal(
      fromCachedEnterpriseEntry({ wireId: "x", api: "openai-completions", baseUrl: "https://gw.example", model: {} }),
      undefined,
    );
    assert.equal(
      fromCachedEnterpriseEntry({
        wireId: "x",
        api: "openai-completions",
        baseUrl: "https://gw.example",
        model: { contextWindow: 0, maxTokens: 32768 },
      }),
      undefined,
    );
    // Non-modal / missing input degrades to text instead of failing the row.
    const repaired = fromCachedEnterpriseEntry({
      wireId: "x",
      api: "openai-completions",
      baseUrl: "https://gw.example",
      model: { contextWindow: 128000, maxTokens: 32768, input: ["audio"] },
    });
    assert.deepEqual(repaired.model.input, ["text"]);
    assert.equal(repaired.model.name, "x");
  });

  console.log(`\n${passed} assertions passed`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
