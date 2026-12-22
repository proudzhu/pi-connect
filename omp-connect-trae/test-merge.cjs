/**
 * Offline regression test for the OMP merge rules.
 *
 * Covers, without OMP, Pi, or a network:
 *   1. the enterprise rows appear exactly once in the merged provider config,
 *      and the SOLO rows keep their place;
 *   2. an enterprise row is handed back to the Pi dispatcher untouched, so the
 *      wire id / tenant base URL / tenant key / bearer header are decided in one
 *      place — the OMP adapter never sees the plaintext key at all;
 *   3. a SOLO row goes to the loopback shim with the region credential, and the
 *      host's own auth headers never travel with either kind of row;
 *   4. a provider without enterprise rows is registered exactly as before.
 *
 * Run with: node omp-connect-trae/test-merge.cjs
 */
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const MODULE = pathToFileURL(join(__dirname, "lib", "merge.js")).href;

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok ${name}`);
};

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** A Pi-side enterprise descriptor, as `directory.catalogModels()` returns it. */
const descriptor = (id, api = "openai-responses", baseUrl = "https://gw.example/v1/ai/b") => ({
  id,
  name: id,
  api,
  provider: "trae",
  baseUrl,
  input: ["text"],
  cost: { ...ZERO_COST },
  reasoning: false,
  contextWindow: 200000,
  maxTokens: 32768,
});

/** The Pi enterprise directory, reduced to what the adapter consumes. */
function directoryOf(rows) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return {
    has: (id) => byId.has(id),
    model: (id) => byId.get(id),
    catalogModels: () => [...byId.values()],
    ensureCatalog: async () => true,
    /** Simulate a tenant console that removed the row mid-session. */
    drop(id) {
      byId.delete(id);
    },
  };
}

/** The captured Pi provider: OMP delegates every request to it. */
function providerOf() {
  const calls = [];
  return {
    calls,
    streamSimple(model, context, options) {
      calls.push({ model, context, options });
      return { model, context, options };
    },
  };
}

const registrationOf = (directory, models) => {
  const provider = providerOf();
  const auth = { baseUrl: "http://127.0.0.1:4567/v1", apiKey: "shim-token" };
  return {
    name: "trae",
    provider,
    auth,
    directory,
    config: { baseUrl: auth.baseUrl, apiKey: auth.apiKey, api: "openai-completions", models },
  };
};

const soloModel = (id) => ({
  id,
  name: id,
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:4567/v1",
  reasoning: false,
  input: ["text"],
  cost: { ...ZERO_COST },
  contextWindow: 200000,
  maxTokens: 200000,
});

(async () => {
  const { mergeEnterprise, toOmpModel } = await import(MODULE);

  await check("enterprise rows are merged once, SOLO rows keep their place", async () => {
    const directory = directoryOf([descriptor("model-b"), descriptor("model-d")]);
    const registration = registrationOf(directory, [soloModel("DeepSeek-V4"), soloModel("model-b")]);
    const config = mergeEnterprise(registration, directory);
    assert.equal(config.api, "trae-dispatch");
    assert.equal(typeof config.streamSimple, "function");
    assert.deepEqual(config.models.map((model) => model.id), ["DeepSeek-V4", "model-b", "model-d"]);
    for (const model of config.models) assert.equal(model.api, "trae-dispatch");
    // The tenant base URL survives as picker metadata; the dispatcher decides
    // what actually goes on the wire.
    assert.equal(config.models.find((model) => model.id === "model-d").baseUrl, "https://gw.example/v1/ai/b");
    // The static provider config still carries the shim credential.
    assert.equal(config.baseUrl, registration.auth.baseUrl);
    assert.equal(config.apiKey, registration.auth.apiKey);
  });

  await check("an enterprise row is handed back to the Pi dispatcher untouched", async () => {
    const directory = directoryOf([descriptor("model-d", "anthropic-messages", "https://gw.example/M")]);
    const registration = registrationOf(directory, [soloModel("DeepSeek-V4")]);
    const config = mergeEnterprise(registration, directory);
    const context = { messages: [] };
    const options = { apiKey: "shim-token", headers: { "x-api-key": "shim-token", Authorization: "Bearer shim-token", "x-trace": "t1" } };
    config.streamSimple(
      { ...soloModel("model-d"), headers: { ...options.headers } },
      context,
      options,
    );
    const [call] = registration.provider.calls;
    assert.equal(call.model.id, "model-d", "the merged id is what the Pi dispatcher resolves");
    assert.equal(call.model.api, "anthropic-messages");
    assert.equal(call.model.baseUrl, "https://gw.example/M");
    assert.equal(call.options, options, "the Pi dispatcher owns the tenant key, so options pass through");
    assert.equal(call.model.headers, undefined, "the host credential must never travel with the row");
  });

  await check("an adaptive Anthropic row is handed over as non-reasoning for OMP", async () => {
    const adaptive = {
      ...descriptor("opus", "anthropic-messages", "https://gw.example/M"),
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high" },
      compat: { forceAdaptiveThinking: true },
    };
    const reasoning = {
      ...descriptor("gemini", "openai-completions", "https://gw.example/v1/ai/g"),
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high" },
      compat: { supportsReasoningEffort: true },
    };
    const directory = directoryOf([adaptive, reasoning]);
    const registration = registrationOf(directory, [soloModel("DeepSeek-V4")]);
    const config = mergeEnterprise(registration, directory);

    config.streamSimple({ ...soloModel("opus") }, { messages: [] }, {});
    config.streamSimple({ ...soloModel("gemini") }, { messages: [] }, {});
    const [opus, gemini] = registration.provider.calls;

    // OMP's Anthropic client would send `thinking.type: "enabled"`, which the
    // tenant gateway rejects, so the row travels as a non-reasoning model.
    assert.equal(opus.model.reasoning, false);
    assert.equal(opus.model.thinkingLevelMap, undefined);
    assert.equal(opus.model.api, "anthropic-messages");
    // OMP still needs a compat object to read its own fields from.
    assert.deepEqual(opus.model.compat, { forceAdaptiveThinking: true });

    // OpenAI-compatible rows keep their profile: OMP sends reasoning_effort.
    assert.equal(gemini.model.reasoning, true);
    assert.deepEqual(gemini.model.thinkingLevelMap, reasoning.thinkingLevelMap);
    assert.deepEqual(gemini.model.compat, { supportsReasoningEffort: true });
  });

  await check("Responses enterprise rows disable connection-bound native history for OMP", async () => {
    const gpt = {
      ...descriptor("GPT6.3"),
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high" },
    };
    const directory = directoryOf([gpt]);
    const registration = registrationOf(directory, [soloModel("DeepSeek-V4")]);
    const config = mergeEnterprise(registration, directory);
    config.streamSimple({ ...soloModel("GPT6.3"), reasoning: true }, { messages: [] }, {});
    const [call] = registration.provider.calls;

    assert.equal(call.model.api, "openai-responses");
    assert.equal(call.model.reasoning, true);
    assert.deepEqual(call.model.thinkingLevelMap, gpt.thinkingLevelMap);
    assert.deepEqual(call.model.compat, { connectionBoundNativeHistory: false });
  });

  await check("a SOLO row goes to the shim with the region credential", async () => {
    const directory = directoryOf([descriptor("model-b")]);
    const registration = registrationOf(directory, [soloModel("DeepSeek-V4")]);
    const config = mergeEnterprise(registration, directory);
    config.streamSimple(
      { ...soloModel("DeepSeek-V4"), headers: { Authorization: "Bearer stale" } },
      { messages: [] },
      { apiKey: undefined },
    );
    const [call] = registration.provider.calls;
    assert.equal(call.model.api, "openai-completions");
    assert.equal(call.model.baseUrl, registration.auth.baseUrl);
    assert.equal(call.options.apiKey, "shim-token", "falls back to the resolved region token");
    assert.equal(call.model.compat.supportsStrictMode, false);
    assert.deepEqual(call.model.headers, {}, "stale host headers are stripped");
  });

  await check("a row the directory dropped no longer routes to the tenant", async () => {
    const directory = directoryOf([descriptor("gone")]);
    const registration = registrationOf(directory, [soloModel("DeepSeek-V4")]);
    const config = mergeEnterprise(registration, directory);
    directory.drop("gone");
    // The id is no longer known, so the dispatcher must not silently send the
    // tenant base URL to the shim: it falls back to the explicit SOLO shape.
    config.streamSimple({ ...soloModel("gone"), headers: {} }, {}, {});
    const [call] = registration.provider.calls;
    assert.equal(call.model.api, "openai-completions");
    assert.equal(call.model.baseUrl, registration.auth.baseUrl);
  });

  await check("both row kinds carry the identity OMP's stream wrapper dereferences", async () => {
    // OMP 19.4 reads `model.identity.class` unconditionally in its stream
    // wrapper (loop guard / glyph tokenization). A Pi descriptor has no such
    // field, so delegating one verbatim aborted every turn with
    // "undefined is not an object (evaluating 't.identity.class')".
    const directory = directoryOf([descriptor("model-d")]);
    const registration = registrationOf(directory, [soloModel("DeepSeek-V4")]);
    const config = mergeEnterprise(registration, directory);
    config.streamSimple(
      { ...soloModel("model-d"), identity: { class: "qwen", family: "qwen4" } },
      {},
      {},
    );
    config.streamSimple({ ...soloModel("DeepSeek-V4"), identity: { class: "deepseek" } }, {}, {});
    const [enterprise, solo] = registration.provider.calls;
    assert.deepEqual(enterprise.model.identity, { class: "qwen", family: "qwen4" });
    assert.deepEqual(solo.model.identity, { class: "deepseek" });

    // A host row without an identity still gets a usable one.
    config.streamSimple({ ...soloModel("model-d") }, {}, {});
    config.streamSimple({ ...soloModel("DeepSeek-V4") }, {}, {});
    assert.deepEqual(registration.provider.calls[2].model.identity, { class: "unknown" });
    assert.deepEqual(registration.provider.calls[3].model.identity, { class: "unknown" });
  });

  await check("a provider without enterprise rows is registered unchanged", async () => {
    const directory = directoryOf([]);
    const registration = registrationOf(directory, [soloModel("DeepSeek-V4")]);
    assert.equal(mergeEnterprise(registration, directory), registration.config);
    const global = registrationOf(undefined, [soloModel("DeepSeek-V4")]);
    assert.equal(mergeEnterprise(global, undefined), global.config);
    const renamed = registrationOf(directoryOf([descriptor("model-b")]), [soloModel("DeepSeek-V4")]);
    renamed.name = "trae-global";
    assert.equal(mergeEnterprise(renamed, renamed.directory), renamed.config, "only the CN provider is merged");
  });

  await check("toOmpModel keeps the fields OMP needs and drops the rest", async () => {
    const converted = toOmpModel({ ...descriptor("model-b"), headers: { "x-a": "1" }, wireId: "wire" }, { api: "trae-dispatch" });
    assert.equal(converted.id, "model-b");
    assert.equal(converted.api, "trae-dispatch");
    assert.equal(converted.baseUrl, "https://gw.example/v1/ai/b");
    assert.deepEqual(converted.headers, { "x-a": "1" });
    assert.equal(converted.wireId, undefined, "internal entry fields must not leak into the host config");
    assert.deepEqual(toOmpModel({ ...descriptor("x"), input: [] }).input, ["text"], "input always has a modality");
  });

  console.log(`\n${passed} assertions passed`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
