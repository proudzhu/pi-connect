/**
 * Offline regression test for the Pi enterprise-model directory.
 *
 * Covers, without a network, a signed-in account, the Pi host, or the installed
 * Trae client:
 *   1. seeding from the snapshot (including the negative one) and the id rules
 *      that keep a tenant row from shadowing a SOLO row;
 *   2. per-request dispatch: SOLO rows go through untouched, enterprise rows
 *      travel on their own wire id / api / baseUrl / tenant key (and the
 *      Anthropic bearer header);
 *   3. the cold-start path: `stream*` returns a deferred stream, the key is
 *      unsealed once, and later requests are synchronous;
 *   4. TTL, backoff, account switch, removal, and the key-free snapshot.
 *
 * Run with: node pi-connect-trae/test-enterprise-directory.cjs
 */
const assert = require("node:assert/strict");
const { mkdtempSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const MODULE = pathToFileURL(join(__dirname, "lib", "enterprise-providers.js")).href;
const CORE = pathToFileURL(join(__dirname, "lib", "trae-core.js")).href;

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok ${name}`);
};

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** One row as `discoverEnterpriseModels()` / the snapshot produces it. */
const entry = (overrides = {}) => ({
  wireId: "model-b",
  api: "openai-responses",
  baseUrl: "https://gw.example/v1/ai/b",
  apiKey: "tenant-key-12345",
  model: {
    id: "model-b",
    name: "model-b",
    reasoning: false,
    input: ["text", "image"],
    cost: { ...ZERO_COST },
    contextWindow: 200000,
    maxTokens: 32768,
  },
  ...overrides,
});

/** The same row as the snapshot stores it: no plaintext key. */
const cached = (overrides = {}) => {
  const { apiKey: _ignored, ...rest } = entry(overrides);
  return rest;
};

/** A run of `stream`/`streamSimple` calls, each yielding one event. */
function recorder() {
  const calls = [];
  const impl = (model, context, options) => {
    calls.push({ model, context, options });
    return (async function* () {
      yield { type: "text", text: "hi" };
    })();
  };
  return { calls, impl };
}

/** pi-ai's `createAssistantMessageEventStream()`, reduced to what we touch. */
function eventStreamStub() {
  const outlet = {
    events: [],
    ended: false,
    push(event) {
      outlet.events.push(event);
    },
    end() {
      outlet.ended = true;
    },
  };
  return outlet;
}

const until = async (predicate) => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("condition was never met");
};

(async () => {
  const {
    EnterpriseProviders,
    ENTERPRISE_NEGATIVE_TTL_MS,
    loadEnterpriseCache,
  } = await import(MODULE);
  const { regionOfCredential } = await import(CORE);

  const tempDir = mkdtempSync(join(tmpdir(), "trae-enterprise-"));
  const cachePath = () => join(tempDir, "enterprise-models.json");

  /** A CN region stack: only `store.current()` and the SOLO roster are used. */
  const stackOf = (account = "u1", soloIds = ["qwen4-max"]) => {
    const credential = { edition: "cn", userId: account };
    assert.equal(regionOfCredential(credential), "cn", "the fixture must read as a CN credential");
    return {
      store: { current: async () => credential },
      catalog: { current: () => soloIds.map((id) => ({ id })) },
    };
  };

  const directoryOf = (options = {}) =>
    new EnterpriseProviders(stackOf(options.account), { info: () => {}, warn: () => {} }, {
      createEventStream: eventStreamStub,
      discoverEnterprise: options.discoverEnterprise,
      cachePath,
      providerId: "trae",
      ...options.extra,
    });

  await check("a seeded snapshot is listed, and a colliding tenant id is disambiguated", async () => {
    const directory = directoryOf();
    const seeded = directory.seed({ account: "u1", savedAt: Date.now(), models: [cached({
      wireId: "qwen4-max",
      api: "openai-completions",
      baseUrl: "https://dashscope.example/v1",
      model: { ...entry().model, id: "qwen4-max", name: "qwen4-max" },
    })] }, "u1");
    assert.equal(seeded, true);
    // `qwen4-max` is a SOLO id in the fixture stack, so the tenant row must not
    // take it over — this is the exact bug the "(企业)" suffix exists for.
    assert.deepEqual(directory.catalogModels("trae").map((model) => model.id), ["qwen4-max (企业)"]);
    assert.equal(directory.has("qwen4-max (企业)"), true);
    assert.equal(directory.has("qwen4-max"), false);
    const descriptor = directory.model("qwen4-max (企业)");
    assert.equal(descriptor.baseUrl, "https://dashscope.example/v1");
    assert.equal(descriptor.provider, "trae");
    assert.equal(directory.model("nope"), undefined);
  });

  await check("a seeded reasoning row lists with its thinking levels", async () => {
    const directory = directoryOf();
    const reasoningEntry = cached({
      wireId: "Opus_Claude_5.5",
      api: "anthropic-messages",
      baseUrl: "https://gw.example/M",
      model: {
        ...entry().model,
        id: "Opus_Claude_5.5",
        name: "Opus_Claude_5.5",
        reasoning: true,
        reasoningLevels: ["low", "medium", "high"],
        adaptiveThinking: true,
      },
    });
    assert.equal(directory.seed({ account: "u1", savedAt: Date.now(), models: [reasoningEntry] }, "u1"), true);
    const descriptor = directory.model("Opus_Claude_5.5");
    assert.equal(descriptor.reasoning, true);
    assert.deepEqual(descriptor.thinkingLevelMap, {
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: null,
    });
    assert.deepEqual(descriptor.compat, { forceAdaptiveThinking: true });
  });

  await check("a snapshot from another account is refused", async () => {
    const directory = directoryOf();
    assert.equal(directory.seed({ account: "u2", savedAt: Date.now(), models: [cached()] }, "u1"), false);
    assert.deepEqual(directory.catalogModels("trae"), []);
    assert.equal(directory.seed(undefined, "u1"), false);
  });

  await check("SOLO rows pass through dispatch untouched", async () => {
    const directory = directoryOf();
    const { calls, impl } = recorder();
    const options = { apiKey: "shim-token" };
    const model = { id: "qwen4-max", api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1" };
    directory.dispatch(impl, model, { messages: [] }, options);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, model, "the SOLO row must not be rewritten");
    assert.equal(calls[0].options, options);
  });

  await check("an enterprise row travels on its own wire id, api, baseUrl and key", async () => {
    const directory = directoryOf();
    directory.publish([entry({
      wireId: "model-c",
      api: "anthropic-messages",
      baseUrl: "https://gw.example/M",
      model: { ...entry().model, id: "model-c", name: "model-c" },
    })]);
    const { calls, impl } = recorder();
    directory.dispatch(impl, { id: "model-c", api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1" }, {}, {
      apiKey: "shim-token",
      headers: { "x-request-id": "r1" },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model.id, "model-c");
    assert.equal(calls[0].model.api, "anthropic-messages");
    assert.equal(calls[0].model.baseUrl, "https://gw.example/M");
    assert.equal(calls[0].options.apiKey, "tenant-key-12345");
    assert.equal(calls[0].options.headers.Authorization, "Bearer tenant-key-12345");
    assert.equal(calls[0].options.headers["x-request-id"], "r1", "caller headers are preserved");
  });

  await check("a cold start defers the first request, unseals once, then is synchronous", async () => {
    let discoveries = 0;
    const directory = directoryOf({
      discoverEnterprise: async () => {
        discoveries += 1;
        return [entry()];
      },
    });
    directory.seed({ account: "u1", savedAt: Date.now(), models: [cached()] }, "u1");
    const { calls, impl } = recorder();
    const outlet = directory.dispatch(impl, { id: "model-b", provider: "trae" }, {}, { apiKey: "shim-token" });
    // Synchronous return, but nothing has been sent yet.
    assert.equal(typeof outlet.push, "function");
    assert.equal(calls.length, 0, "the request must wait for the key");
    await until(() => outlet.ended);
    assert.equal(discoveries, 1, "one scan for the whole directory");
    assert.deepEqual(outlet.events, [{ type: "text", text: "hi" }]);
    assert.equal(calls[0].model.id, "model-b");
    assert.equal(calls[0].model.baseUrl, "https://gw.example/v1/ai/b");
    assert.equal(calls[0].options.apiKey, "tenant-key-12345");
    // Warm now: the same call is no longer deferred.
    const second = directory.dispatch(impl, { id: "model-b", provider: "trae" }, {}, { apiKey: "shim-token" });
    assert.equal(calls.length, 2);
    assert.equal(second.ended, undefined, "no deferred outlet on the warm path");
  });

  await check("an unseal failure surfaces as an error event, not a rejection", async () => {
    const directory = directoryOf({
      discoverEnterprise: async () => {
        throw new Error("tenant api down");
      },
    });
    directory.seed({ account: "u1", savedAt: Date.now(), models: [cached()] }, "u1");
    const { impl } = recorder();
    const outlet = directory.dispatch(impl, { id: "model-b", provider: "trae" }, {}, {});
    await until(() => outlet.ended);
    assert.equal(outlet.events.length, 1);
    assert.equal(outlet.events[0].type, "error");
    assert.match(outlet.events[0].error.errorMessage, /tenant api down/);
    assert.equal(outlet.events[0].error.model, "model-b");
  });

  await check("a negative snapshot is authoritative for the short TTL", async () => {
    let discoveries = 0;
    const directory = directoryOf({
      discoverEnterprise: async () => {
        discoveries += 1;
        return [];
      },
    });
    directory.seed({ account: "u1", savedAt: Date.now(), models: [] }, "u1");
    assert.equal(await directory.refresh(), false);
    assert.equal(discoveries, 0, "a fresh negative snapshot must not hit the tenant API");
    // Aged past the (short) negative TTL: the next check re-reads.
    const stale = new EnterpriseProviders(stackOf(), {}, {
      createEventStream: eventStreamStub,
      discoverEnterprise: async () => {
        discoveries += 1;
        return [];
      },
      cachePath,
    });
    stale.seed({ account: "u1", savedAt: Date.now() - ENTERPRISE_NEGATIVE_TTL_MS - 1, models: [] }, "u1");
    assert.equal(await stale.refresh(), true);
    assert.equal(discoveries, 1);
  });

  await check("a failed discovery backs off, and force overrides the backoff", async () => {
    let attempts = 0;
    const directory = directoryOf({
      discoverEnterprise: async () => {
        attempts += 1;
        throw new Error("boom");
      },
    });
    assert.equal(await directory.refresh({ force: true }), false);
    assert.equal(attempts, 1);
    assert.equal(await directory.refresh(), false);
    assert.equal(attempts, 1, "the backoff must not hammer a broken install");
    assert.equal(await directory.refresh({ force: true }), false);
    assert.equal(attempts, 2);
    assert.match(String(directory.failure?.message), /boom/);
  });

  await check("a removed row stops being listed", async () => {
    const directory = directoryOf();
    const gpt = entry();
    const opus = entry({ wireId: "model-d", api: "anthropic-messages", model: { ...entry().model, id: "model-d", name: "model-d" } });
    directory.publish([gpt, opus]);
    assert.deepEqual(directory.catalogModels("trae").map((model) => model.id).sort(), ["model-b", "model-d"]);
    directory.publish([gpt]);
    assert.deepEqual(directory.catalogModels("trae").map((model) => model.id), ["model-b"]);
    assert.equal(directory.has("model-d"), false);
  });

  await check("a signed-out account drops the listing instead of serving it", async () => {
    const directory = directoryOf();
    directory.publish([entry()]);
    directory.stack.store.current = async () => undefined;
    assert.equal(await directory.refresh(), false);
    assert.deepEqual(directory.catalogModels("trae"), []);
  });

  await check("a different account forces a rediscovery and replaces the listing", async () => {
    let seeded = 0;
    const directory = directoryOf({
      discoverEnterprise: async () => {
        seeded += 1;
        return [entry({ wireId: "Only-New", model: { ...entry().model, id: "Only-New", name: "Only-New" } })];
      },
    });
    directory.seed({ account: "u1", savedAt: Date.now(), models: [cached()] }, "u1");
    directory.stack.store.current = async () => ({ edition: "cn", userId: "u2" });
    assert.equal(await directory.refresh(), true, "the TTL must not hide an account switch");
    assert.equal(seeded, 1);
    assert.deepEqual(directory.catalogModels("trae").map((model) => model.id), ["Only-New"]);
  });

  await check("the snapshot written by a discovery holds no plaintext key", async () => {
    const directory = directoryOf({ discoverEnterprise: async () => [entry()] });
    assert.equal(await directory.refresh({ force: true }), true);
    const raw = readFileSync(cachePath(), "utf8");
    assert.equal(raw.includes("tenant-key-12345"), false);
    const snapshot = loadEnterpriseCache(cachePath());
    assert.equal(snapshot.account, "u1");
    assert.equal(snapshot.models.length, 1);
    assert.equal(snapshot.models[0].wireId, "model-b");
    assert.equal(snapshot.models[0].apiKey, undefined);
    // And a discovery that found nothing records the negative result.
    const empty = directoryOf({ discoverEnterprise: async () => [] });
    assert.equal(await empty.refresh({ force: true }), true);
    assert.deepEqual(loadEnterpriseCache(cachePath()).models, []);
  });

  console.log(`\n${passed} assertions passed`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
