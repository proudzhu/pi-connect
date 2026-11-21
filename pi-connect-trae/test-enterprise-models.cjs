/**
 * Offline regression test for the OMP enterprise-model path.
 *
 * Covers, without a network or a signed-in account:
 *   1. the native credential envelope round-trip (AES-256-GCM, key/AAD from
 *      the installed client in production);
 *   2. `config_source: 2` rows carrying their own wire API and base URL,
 *      with the endpoint the OMP transport appends stripped;
 *   3. tenant/user distinction: `config_source: 3` and disabled rows are not
 *      surfaced, and missing output caps default to 32K instead of the
 *      context window (Anthropic rejects the latter);
 *   4. the native scanner still finds the marker when it (or the key before it)
 *      spans a 1 MiB read boundary, and rejects a missing or duplicated one;
 *   5. one unusable row costs only that row, never the tenant's whole list.
 *
 * Run with: node pi-connect-trae/test-enterprise-models.cjs
 */
const assert = require("node:assert/strict");
const { createCipheriv, randomBytes } = require("node:crypto");
const { mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const MODULE = pathToFileURL(join(__dirname, "lib", "enterprise-models.js")).href;

/** Produce the same envelope the Trae native client writes into `custom_config.ak`. */
function envelope(plaintext, key, aad, nonce = randomBytes(12)) {
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString("base64");
}

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok ${name}`);
};

(async () => {
  const { parseEnterpriseModels } = await import(MODULE);
  const key = randomBytes(32);
  const aad = Buffer.from("a".repeat(10), "ascii");
  const profile = { key, aad };
  const ak = envelope("provider-key-12345", key, aad);

  const row = (name, provider, baseUrl, extra = {}) => ({
    config_name: name,
    config_source: 2,
    config_switch: true,
    display_config: { display_name: name, multimodal: true },
    model_detail_list: [{
      provider,
      model_name: name,
      prompt_max_tokens: 200000,
      custom_config: {
        ak,
        base_url: baseUrl,
        client_connect: true,
        status: true,
        ...extra,
      },
    }],
  });
  const payload = {
    function_configs: [{
      function: "solo_agent",
      config_info_list: [
        row("model-a", "custom", "https://gw.example/v1/ai/a"),
        row("model-b", "custom_responses_compatible", "https://gw.example/v1/ai/b/responses"),
        row("model-c", "custom_anthropic_compatible", "https://gw.example/M/v1/messages"),
        row("qwen4-max", "custom", "https://gw.example/compatible-mode/v1", { custom_model_id: 1 }),
        { ...row("user-model", "custom", "https://gw.example/v1/ai/c"), config_source: 3 },
        { ...row("disabled", "custom", "https://gw.example/v1/ai/d"), config_switch: false },
        { ...row("offline", "custom", "https://gw.example/v1/ai/e"), model_detail_list: [{ provider: "custom", model_name: "offline", custom_config: { ak, base_url: "https://gw.example/v1/ai/e", status: false, client_connect: true } }] },
        { ...row("no-connect", "custom", "https://gw.example/v1/ai/f"), model_detail_list: [{ provider: "custom", model_name: "no-connect", custom_config: { ak, base_url: "https://gw.example/v1/ai/f", status: true } }] },
      ],
    }],
  };

  await check("the native envelope decrypts back to the provider key", async () => {
    const { decodeEnterpriseKey } = await import(MODULE);
    assert.equal(decodeEnterpriseKey(ak, profile), "provider-key-12345");
    assert.throws(() => decodeEnterpriseKey(envelope("x", randomBytes(32), aad), profile));
  });

  await check("only callable config_source:2 rows become providers", async () => {
    const models = parseEnterpriseModels(payload, profile);
    assert.deepEqual(
      models.map((entry) => entry.model.id).sort(),
      ["model-a", "model-b", "model-c", "qwen4-max"],
    );
    for (const entry of models) assert.equal(entry.apiKey, "provider-key-12345");
  });

  await check("wire API follows the provider tag and base URL loses the appended endpoint", async () => {
    const byId = Object.fromEntries(parseEnterpriseModels(payload, profile).map((entry) => [entry.model.id, entry]));
    assert.equal(byId["model-a"].api, "openai-completions");
    assert.equal(byId["model-a"].baseUrl, "https://gw.example/v1/ai/a");
    assert.equal(byId["model-b"].api, "openai-responses");
    assert.equal(byId["model-b"].baseUrl, "https://gw.example/v1/ai/b");
    assert.equal(byId["model-c"].api, "anthropic-messages");
    assert.equal(byId["model-c"].baseUrl, "https://gw.example/M");
    assert.equal(byId["qwen4-max"].api, "openai-completions");
    assert.equal(byId["qwen4-max"].baseUrl, "https://gw.example/compatible-mode/v1");
  });

  await check("a tenant display name keeps colliding SOLO ids distinct", async () => {
    const collision = row("qwen4-max", "custom", "https://gw.example/compatible-mode/v1");
    collision.display_config.display_name = "租户qwen4-max";
    const [model] = parseEnterpriseModels({ function_configs: [{ config_info_list: [collision] }] }, profile);
    assert.equal(model.model.id, "租户qwen4-max");
    assert.equal(model.wireId, "qwen4-max");
  });

  await check("output caps default to 32K, not the context window", async () => {
    const models = parseEnterpriseModels(payload, profile);
    for (const entry of models) {
      assert.equal(entry.model.maxTokens, 32768);
      assert.equal(entry.model.contextWindow, 200000);
    }
    const declared = row("declared", "custom", "https://gw.example/v1/g");
    declared.model_detail_list[0].max_tokens = 40000;
    const [model] = parseEnterpriseModels({ function_configs: [{ config_info_list: [declared] }] }, profile);
    assert.equal(model.model.maxTokens, 40000);
  });

  await check("one unusable row costs only that row", async () => {
    const broken = row("broken", "custom", "https://gw.example/v1/z");
    // Sealed with another key: unsealing fails, the row must be skipped.
    broken.model_detail_list[0].custom_config.ak = envelope("provider-key-12345", randomBytes(32), aad);
    const models = parseEnterpriseModels({
      function_configs: [{
        function: "solo_agent",
        config_info_list: [row("good", "custom", "https://gw.example/v1/y"), broken],
      }],
    }, profile);
    assert.deepEqual(models.map((entry) => entry.model.id), ["good"]);
    assert.equal(models[0].apiKey, "provider-key-12345");
  });

  await check("the native scanner survives a 1 MiB read boundary", async () => {
    const { findMarkerPrefix } = await import(MODULE);
    const CHUNK = 1024 * 1024;
    const marker = "key too shortrandom too short";
    const prefix = "a1b2c3d4e5f60718".repeat(6).slice(0, 84);
    const dir = mkdtempSync(join(tmpdir(), "trae-dll-"));

    /** Fill a 2 MiB file, then write one prefix/marker pair at `at`. */
    const fileAt = (name, atBytes, body = marker) => {
      const buffer = Buffer.alloc(CHUNK * 2, 0x20);
      buffer.write(prefix, atBytes - prefix.length, "ascii");
      buffer.write(body, atBytes, "ascii");
      const file = join(dir, name);
      writeFileSync(file, buffer);
      return file;
    };

    // The marker starts before the boundary and ends after it, so neither read
    // window contains the whole thing.
    assert.equal(
      findMarkerPrefix(fileAt("straddled-marker.dll", CHUNK - 10), marker, 84).toString("ascii"),
      prefix,
    );
    // The key sits in the first window and the marker in the second.
    assert.equal(
      findMarkerPrefix(fileAt("straddled-prefix.dll", CHUNK), marker, 84).toString("ascii"),
      prefix,
    );
    // A file with no marker at all, and one with two.
    assert.throws(
      () => findMarkerPrefix(fileAt("none.dll", CHUNK + 40, "x".repeat(marker.length)), marker, 84),
      /not found/,
    );
    assert.throws(
      () => {
        const buffer = Buffer.alloc(CHUNK * 2, 0x20);
        for (const offset of [1000, CHUNK + 1000]) {
          buffer.write(prefix, offset - prefix.length, "ascii");
          buffer.write(marker, offset, "ascii");
        }
        const file = join(dir, "two.dll");
        writeFileSync(file, buffer);
        return findMarkerPrefix(file, marker, 84);
      },
      /ambiguous/,
    );
  });

  console.log(`\n${passed} assertions passed`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
