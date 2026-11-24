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
 *   5. one unusable row costs only that row, never the tenant's whole list;
 *   6. the credential profile is derived from whichever client layout is
 *      installed — 3.4.x keeps the key/AAD/salt in `ai_agent.dll` only, older
 *      builds repeat it in `harness.dll` and are cross-checked, newer builds
 *      drop `ai_agent.dll` and materialize the AAD in `harness.dll` code — and
 *      the app root comes from the installer's registry entry, not just the
 *      default `%LOCALAPPDATA%\Programs` path.
 *
 * Run with: node pi-connect-trae/test-enterprise-models.cjs
 */
const assert = require("node:assert/strict");
const { createCipheriv, randomBytes } = require("node:crypto");
const { mkdirSync, mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const MODULE = pathToFileURL(join(__dirname, "lib", "enterprise-models.js")).href;
const TRAE_CORE = pathToFileURL(join(__dirname, "lib", "trae-core.js")).href;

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

const AI_AGENT_MARKER = "apps\\icube_server_rs\\crates\\llm-client\\src\\crypto\\crypto.rs";
const HARNESS_MARKER = "key too shortrandom too short";

/** The code sequence newer clients use to materialize the 10-digit AAD. */
function aadInitializer(aadText, slot = 0x40) {
  const head = Buffer.from([0x66, 0xc7, 0x44, 0x24, slot + 14, 0x00, 0x00, 0xc7, 0x44, 0x24, slot + 10, 0, 0, 0, 0, 0x48, 0xb8]);
  const middle = Buffer.from([0x48, 0x89, 0x44, 0x24, slot, 0x66, 0xc7, 0x44, 0x24, slot + 8]);
  const tail = Buffer.from([0x48, 0x8d, 0x54, 0x24, slot, 0x41, 0xb8, 0x01, 0x00, 0x00, 0x00]);
  return Buffer.concat([
    head,
    Buffer.from(aadText.slice(0, 8), "ascii"),
    middle,
    Buffer.from(aadText.slice(8, 10), "ascii"),
    tail,
  ]);
}

/**
 * A fake Trae CN install with the credential markers in place.
 *
 * `ai_agent.dll` carries `keyHex(64) + aad(10 digits) + saltHex(20)` in front of
 * the crypto module's source path, which is the whole envelope key material in
 * the 3.4.x layout. `harness: true` adds the older `harness.dll` copy holding
 * `keyHex(64) + saltHex(20)` in front of its panic string. `harnessOnly: true`
 * omits `ai_agent.dll` and stores the AAD in the harness code instead.
 */
function fakeClient(options = {}) {
  const keyHex = options.keyHex ?? "11".repeat(16) + "22".repeat(16);
  const saltHex = options.saltHex ?? "0a0b0c0d0e0f10111213";
  const aadText = options.aadText ?? "1234567890";
  const root = mkdtempSync(join(tmpdir(), "trae-app-"));
  const moduleRoot = join(root, "modules", "ai-agent");
  mkdirSync(moduleRoot, { recursive: true });
  if (options.harnessOnly !== true) {
    writeFileSync(
      join(moduleRoot, "ai_agent.dll"),
      Buffer.from(`${keyHex}${aadText}${saltHex}${AI_AGENT_MARKER}`, "ascii"),
    );
  }
  if (options.harnessOnly === true) {
    const parts = [Buffer.from(`${keyHex}${saltHex}${HARNESS_MARKER}`, "ascii")];
    if (options.includeAad !== false) parts.push(aadInitializer(aadText));
    writeFileSync(join(moduleRoot, "harness.dll"), Buffer.concat(parts));
  } else if (options.harness === true) {
    const harnessKey = options.harnessKeyHex ?? keyHex;
    writeFileSync(
      join(moduleRoot, "harness.dll"),
      Buffer.from(`${harnessKey}${saltHex}${HARNESS_MARKER}`, "ascii"),
    );
  }
  const expectedKey = Buffer.from(keyHex, "hex");
  const salt = Buffer.from(saltHex, "hex");
  for (let index = 0; index < 8; index += 1) expectedKey[index] ^= salt[index];
  return { root, expectedKey, aadText };
}

/**
 * A minimal ELF64 executable shaped like the Linux Trae CLI: the credential
 * helper's code in `.text` (movabs prefix store, two 16-byte key-block loads,
 * a 10-byte AAD `lea`), those constants in `.rodata`, and a `.symtab` naming
 * the helper. Mirrors `traex_model_gateway::custom_model_ak`.
 */
function fakeCli(options = {}) {
  const prefix = options.prefix ?? randomBytes(8);
  const tail = options.tail ?? "lkln0qs2tuxyjk9ln0qs2tu5";
  const aadText = options.aadText ?? "1741255278";
  const TEXT = 0x1000;
  const RODATA = 0x2000;
  const SYMTAB = 0x3000;
  const STRTAB = 0x4000;
  const SHSTRTAB = 0x5000;
  const SHTABLE = 0x6000;
  const AAD = RODATA + 32;

  const code = [];
  const at = () => TEXT + code.reduce((total, part) => total + part.length, 0);
  const movups = (target) => {
    const instruction = Buffer.alloc(7);
    instruction[0] = 0x0f;
    instruction[1] = 0x10;
    instruction[2] = 0x05;
    instruction.writeInt32LE(target - (at() + 7), 3);
    return instruction;
  };
  code.push(movups(RODATA), Buffer.from([0x0f, 0x29, 0x44, 0x24, 0x30]));
  code.push(movups(RODATA + 16), Buffer.from([0x0f, 0x29, 0x44, 0x24, 0x40]));
  const movabs = Buffer.alloc(10);
  movabs[0] = 0x48;
  movabs[1] = 0xb8;
  prefix.copy(movabs, 2);
  code.push(movabs, Buffer.from([0x48, 0x89, 0x44, 0x24, 0x30]));
  const lea = Buffer.alloc(7);
  lea[0] = 0x48;
  lea[1] = 0x8d;
  lea[2] = 0x0d;
  lea.writeInt32LE(AAD - (at() + 7), 3);
  code.push(lea, Buffer.from([0x41, 0xb8, 0x0a, 0x00, 0x00, 0x00, 0xc3]));
  const text = Buffer.concat(code);

  const keyBlock = Buffer.concat([Buffer.from("f4gh7jk9", "latin1"), Buffer.from(tail, "latin1")]);
  const rodata = Buffer.concat([keyBlock, Buffer.from(aadText, "ascii")]);

  const helper = options.helper ?? "_ZN19traex_model_gateway15custom_model_ak28decrypt_custom_model_api_key17h0123456789abcdefE";
  const strtab = Buffer.from(`\0${helper}\0`, "latin1");
  const symbol = Buffer.alloc(24);
  symbol.writeUInt32LE(1, 0);
  symbol[4] = 0x12; // STT_FUNC, STB_GLOBAL
  symbol.writeUInt16LE(1, 6);
  symbol.writeBigUInt64LE(BigInt(TEXT), 8);
  symbol.writeBigUInt64LE(BigInt(text.length), 16);
  const symtab = Buffer.concat([Buffer.alloc(24), symbol]);

  const sectionNames = options.stripped === true
    ? ["", ".text", ".rodata", ".shstrtab"]
    : ["", ".text", ".rodata", ".symtab", ".strtab", ".shstrtab"];
  const shstrtab = Buffer.concat(sectionNames.map((name) => Buffer.from(`${name}\0`, "latin1")));
  const nameOffset = (name) => shstrtab.indexOf(Buffer.from(`${name}\0`, "latin1"));

  const image = Buffer.alloc(SHTABLE + sectionNames.length * 64);
  const ident = image.subarray(0, 16);
  ident.writeUInt32BE(0x7f454c46, 0);
  ident[4] = 2; // ELFCLASS64
  ident[5] = 1; // little-endian
  ident[6] = 1;
  image.writeUInt16LE(2, 16); // ET_EXEC
  image.writeUInt16LE(0x3e, 18); // x86-64
  image.writeUInt32LE(1, 20);
  image.writeBigUInt64LE(BigInt(SHTABLE), 0x28);
  image.writeUInt16LE(64, 0x34); // e_ehsize
  image.writeUInt16LE(64, 0x3a); // e_shentsize
  image.writeUInt16LE(sectionNames.length, 0x3c); // e_shnum
  image.writeUInt16LE(sectionNames.length - 1, 0x3e); // e_shstrndx

  const section = (index, name, type, flags, address, offset, size, link, info, align, entrySize) => {
    const head = SHTABLE + index * 64;
    image.writeUInt32LE(nameOffset(name), head);
    image.writeUInt32LE(type, head + 4);
    image.writeBigUInt64LE(BigInt(flags), head + 8);
    image.writeBigUInt64LE(BigInt(address), head + 0x10);
    image.writeBigUInt64LE(BigInt(offset), head + 0x18);
    image.writeBigUInt64LE(BigInt(size), head + 0x20);
    image.writeUInt32LE(link, head + 0x28);
    image.writeUInt32LE(info, head + 0x2c);
    image.writeBigUInt64LE(BigInt(align), head + 0x30);
    image.writeBigUInt64LE(BigInt(entrySize), head + 0x38);
  };
  section(1, ".text", 1, 6, TEXT, TEXT, text.length, 0, 0, 16, 0);
  section(2, ".rodata", 1, 2, RODATA, RODATA, rodata.length, 0, 0, 16, 0);
  if (options.stripped === true) {
    section(3, ".shstrtab", 3, 0, 0, SHSTRTAB, shstrtab.length, 0, 0, 1, 0);
  } else {
    section(3, ".symtab", 2, 0, 0, SYMTAB, symtab.length, 4, 1, 8, 24);
    section(4, ".strtab", 3, 0, 0, STRTAB, strtab.length, 0, 0, 1, 0);
    section(5, ".shstrtab", 3, 0, 0, SHSTRTAB, shstrtab.length, 0, 0, 1, 0);
  }

  text.copy(image, TEXT);
  rodata.copy(image, RODATA);
  if (options.stripped !== true) {
    symtab.copy(image, SYMTAB);
    strtab.copy(image, STRTAB);
  }
  shstrtab.copy(image, SHSTRTAB);

  const file = join(mkdtempSync(join(tmpdir(), "trae-cli-")), "traex");
  writeFileSync(file, image);
  return { file, key: Buffer.concat([prefix, Buffer.from(tail, "latin1")]), aadText };
}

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

  await check("thinking is inferred from the model family and the wire route", async () => {
    const positive = (name, provider, baseUrl, extra = {}) =>
      row(name, provider, baseUrl, extra);
    const rows = [
      positive("gemini_pro3.1", "custom", "https://gw.example/v1/ai/g"),
      positive("GPT-6", "custom_responses_compatible", "https://gw.example/v1/ai/r/responses"),
      { ...positive("Opus_Claude_5.5", "custom_anthropic_compatible", "https://gw.example/M/v1/messages"), custom_model_type: "claude4" },
      { ...positive("海外GPT5.5", "custom", "https://gw.example/v1/ai/p"), custom_model_type: "gpt5" },
      positive("llama-3.3-70b", "custom", "https://gw.example/v1/ai/l"),
      { ...positive("sonnet", "custom_anthropic_compatible", "https://gw.example/M2/v1/messages"), custom_model_type: "claude4" },
      positive("claude-3-5-sonnet", "custom_anthropic_compatible", "https://gw.example/M3/v1/messages"),
    ];
    const byId = Object.fromEntries(
      parseEnterpriseModels({ function_configs: [{ function: "solo_agent", config_info_list: rows }] }, profile)
        .map((entry) => [entry.model.id, entry.model]),
    );
    assert.equal(byId["gemini_pro3.1"].reasoning, true);
    assert.deepEqual(byId["gemini_pro3.1"].reasoningLevels, ["low", "medium", "high"]);
    assert.equal(byId["gemini_pro3.1"].adaptiveThinking, undefined);
    assert.equal(byId["GPT-6"].reasoning, true);
    assert.deepEqual(byId["GPT-6"].reasoningLevels, ["low", "medium", "high"]);
    assert.equal(byId["Opus_Claude_5.5"].reasoning, true);
    assert.equal(byId["Opus_Claude_5.5"].adaptiveThinking, true);
    // A tenant model named just `sonnet` has no family in its name; the
    // console's own `custom_model_type` is what identifies it.
    assert.equal(byId.sonnet.reasoning, true);
    assert.equal(byId.sonnet.adaptiveThinking, true);
    assert.equal(byId["海外GPT5.5"].reasoning, true);
    // Not every enterprise model reasons: an unrecognised family stays as it was.
    assert.equal(byId["llama-3.3-70b"].reasoning, false);
    assert.equal(byId["llama-3.3-70b"].reasoningLevels, undefined);
    assert.equal(byId["llama-3.3-70b"].adaptiveThinking, undefined);
    // Claude 3.5 predates extended thinking; a level there would be a 400.
    assert.equal(byId["claude-3-5-sonnet"].reasoning, false);
  });

  await check("the inference table covers the families and the version floors", async () => {
    const { inferEnterpriseThinking } = await import(MODULE);
    const infer = (api, ...names) => inferEnterpriseThinking({ api, names });
    const openai = "openai-completions";
    const anthropic = "anthropic-messages";
    const reasoning = (profile) => profile !== undefined;

    assert.equal(reasoning(infer(openai, "gpt-5.1")), true);
    assert.equal(reasoning(infer(openai, "gpt-4o")), false, "GPT-4 does not take reasoning_effort");
    assert.equal(reasoning(infer(openai, "o3-mini")), true);
    assert.equal(reasoning(infer(openai, "opus-4")), false, "o-series must not match `opus`");
    assert.equal(reasoning(infer(openai, "gemini-3.1-pro")), true);
    assert.equal(reasoning(infer(openai, "gemini-2.5-flash")), true);
    assert.equal(reasoning(infer(openai, "gemini-1.5-pro")), false);
    assert.equal(reasoning(infer(openai, "qwen4-max")), true);
    assert.equal(reasoning(infer(openai, "qwen2.5-coder")), false);
    assert.equal(reasoning(infer(openai, "kimi-k3.1-pro")), true);
    assert.equal(reasoning(infer(openai, "kimi-k2-thinking")), true);
    assert.equal(reasoning(infer(openai, "deepseek-v4-pro")), true);
    assert.equal(reasoning(infer(openai, "deepseek-r1")), true);
    assert.equal(reasoning(infer(openai, "glm-5.2")), true);
    assert.equal(reasoning(infer(openai, "chatglm4")), false);
    assert.equal(reasoning(infer(openai, "doubao-seed-1.6")), true);
    assert.equal(reasoning(infer(openai, "my-thinking-model")), true);
    assert.equal(reasoning(infer(openai, "llama-3.3-70b")), false);

    // The Anthropic route only trusts the Claude family, and only 4+ is adaptive.
    assert.equal(infer(anthropic, "Opus_Claude_5.5").adaptive, true);
    assert.equal(infer(anthropic, "claude-sonnet-4-5").adaptive, true);
    assert.equal(infer(anthropic, "claude-3-7-sonnet").adaptive, false, "3.7 takes the budget form");
    assert.equal(reasoning(infer(anthropic, "claude-3-5-sonnet")), false);
    assert.equal(reasoning(infer(anthropic, "gpt-6")), false, "a non-Claude on the Anthropic route is not guessed");
    assert.equal(reasoning(infer(anthropic, "glm-5")), false);
    // No hint at all means no claim.
    assert.equal(inferEnterpriseThinking({}), undefined);
    assert.equal(inferEnterpriseThinking({ api: openai }), undefined);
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

  await check("the profile is derived from ai_agent.dll alone (3.4.x layout)", async () => {
    const { readNativeCredentialProfile, decodeEnterpriseKey } = await import(MODULE);
    const layout = fakeClient();
    const profile = readNativeCredentialProfile({ appRoots: [layout.root] });
    assert.deepEqual(profile.key, layout.expectedKey);
    assert.equal(profile.aad.toString("ascii"), layout.aadText);
    assert.equal(profile.appRoot, layout.root);
    // The derived profile is the one the tenant catalog is sealed with.
    const ak = envelope("provider-key-12345", layout.expectedKey, profile.aad);
    assert.equal(decodeEnterpriseKey(ak, profile), "provider-key-12345");
  });

  await check("older clients that repeat the key in harness.dll are cross-checked", async () => {
    const { readNativeCredentialProfile } = await import(MODULE);
    const layout = fakeClient({ harness: true });
    const profile = readNativeCredentialProfile({ appRoots: [layout.root] });
    assert.deepEqual(profile.key, layout.expectedKey);
    // A harness copy that disagrees means the DLLs are mismatched: refuse.
    const mismatched = fakeClient({ harness: true, harnessKeyHex: "ab".repeat(32) });
    assert.throws(
      () => readNativeCredentialProfile({ appRoots: [mismatched.root] }),
      /do not agree across DLLs/,
    );
  });

  await check("newer harness-only clients take the AAD from the client code", async () => {
    const { readNativeCredentialProfile, decodeEnterpriseKey } = await import(MODULE);
    const layout = fakeClient({ harnessOnly: true });
    const profile = readNativeCredentialProfile({ appRoots: [layout.root] });
    assert.deepEqual(profile.key, layout.expectedKey);
    assert.equal(profile.aad.toString("ascii"), layout.aadText);
    assert.equal(profile.appRoot, layout.root);
    const ak = envelope("provider-key-12345", layout.expectedKey, profile.aad);
    assert.equal(decodeEnterpriseKey(ak, profile), "provider-key-12345");
    // No AAD initializer means no key material: refuse instead of guessing.
    const noAad = fakeClient({ harnessOnly: true, includeAad: false });
    assert.throws(
      () => readNativeCredentialProfile({ appRoots: [noAad.root] }),
      /credential AAD not found/,
    );
  });

  await check("an install outside %LOCALAPPDATA%\\Programs is found through the registry", async () => {
    const { windowsTraeInstallLocations, traeAppRoots } = await import(MODULE);
    const regOutput = [
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{1111}",
      "    DisplayName    REG_SZ    TRAE CN (User)",
      "    InstallLocation    REG_SZ    D:\\Program Files\\Trae.CN\\",
      "",
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{2222}",
      "    DisplayName    REG_SZ    Some Other App",
      "    InstallLocation    REG_SZ    C:\\Other\\",
      "",
    ].join("\r\n");
    const fakeExec = () => regOutput;
    assert.deepEqual(windowsTraeInstallLocations(fakeExec), ["D:\\Program Files\\Trae.CN\\"]);
    const roots = traeAppRoots("win32", "C:\\Users\\someone", { LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local" }, fakeExec);
    assert.equal(roots[0], join("D:\\Program Files\\Trae.CN\\", "resources", "app"));
    // An unreadable hive must not cost the other candidates.
    assert.deepEqual(windowsTraeInstallLocations(() => { throw new Error("denied"); }), []);
  });

  await check("TRAE_CN_APP_ROOT wins over every probe", async () => {
    const { traeAppRoots } = await import(MODULE);
    const roots = traeAppRoots("win32", "C:\\Users\\someone", {
      LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local",
      TRAE_CN_APP_ROOT: "E:\\Custom\\Trae",
      ProgramFiles: "C:\\Program Files",
    }, () => {
      throw new Error("no registry");
    });
    assert.equal(roots[0], join("E:\\Custom\\Trae", "resources", "app"));
  });

  await check("the Trae CLI's own constants open the tenant envelope (Linux)", async () => {
    const { readCliCredentialProfile, decodeEnterpriseKey } = await import(MODULE);
    const layout = fakeCli();
    const ak = envelope("provider-key-12345", layout.key, Buffer.from(layout.aadText, "ascii"));
    const profile = readCliCredentialProfile({ cliBinaries: [layout.file], ak });
    assert.deepEqual(profile.key, layout.key);
    assert.equal(profile.aad.toString("ascii"), layout.aadText);
    assert.equal(profile.cliBinary, layout.file);
    assert.equal(decodeEnterpriseKey(ak, profile), "provider-key-12345");
    // Without a sample envelope the layout must still be unambiguous.
    const unverified = readCliCredentialProfile({ cliBinaries: [layout.file] });
    assert.deepEqual(unverified.key, layout.key);
  });

  await check("a stripped Trae CLI yields only envelope-verified constants", async () => {
    const { readCliCredentialProfile, decodeEnterpriseKey } = await import(MODULE);
    const layout = fakeCli({ stripped: true });
    const ak = envelope("provider-key-12345", layout.key, Buffer.from(layout.aadText, "ascii"));
    const profile = readCliCredentialProfile({ cliBinaries: [layout.file], ak });
    assert.deepEqual(profile.key, layout.key);
    assert.equal(profile.aad.toString("ascii"), layout.aadText);
    assert.equal(profile.cliBinary, layout.file);
    assert.equal(decodeEnterpriseKey(ak, profile), "provider-key-12345");
    const unverified = readCliCredentialProfile({ cliBinaries: [layout.file] });
    assert.deepEqual(unverified.key, layout.key);
    const wrong = envelope("provider-key-12345", randomBytes(32), Buffer.from(layout.aadText, "ascii"));
    assert.throws(
      () => readCliCredentialProfile({ cliBinaries: [layout.file], ak: wrong }),
      /no credential constant opens the tenant envelope/,
    );
  });

  await check("CLI candidates honour TRAE_CLI_BIN, TRAECLI_HOME and XDG_DATA_HOME", async () => {
    const { traeCliBinaryCandidates } = await import(MODULE);
    assert.equal(
      traeCliBinaryCandidates("linux", "/home/u", { TRAE_CLI_BIN: "/opt/traex" })[0],
      "/opt/traex",
    );
    assert.equal(
      traeCliBinaryCandidates("linux", "/home/u", { TRAECLI_HOME: "/opt/traecli" })[0],
      join("/opt/traecli", "current", "traex"),
    );
    assert.equal(
      traeCliBinaryCandidates("linux", "/home/u", { XDG_DATA_HOME: "/data" })[0],
      join("/data", "traecli", "current", "traex"),
    );
    assert.equal(
      traeCliBinaryCandidates("win32", "C:\\Users\\someone", {
        LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local",
      })[0],
      join("C:\\Users\\someone\\AppData\\Local", "TraeCLI", "current", "traex.exe"),
    );
  });

  await check("CLI constants are proven against the envelope, not trusted by shape", async () => {
    const { readCliCredentialProfile } = await import(MODULE);
    const layout = fakeCli();
    // A copy of the same build sealed with another key: the shape matches, the
    // tag does not, so discovery must not hand the wrong key to a provider.
    const wrong = envelope("provider-key-12345", randomBytes(32), Buffer.from(layout.aadText, "ascii"));
    assert.throws(
      () => readCliCredentialProfile({ cliBinaries: [layout.file], ak: wrong }),
      /no credential constant opens the tenant envelope/,
    );
    // A build whose helper moved is reported, never guessed.
    const moved = fakeCli({ helper: "_ZN19traex_model_gateway18something_else17h0123456789abcdefE" });
    assert.throws(
      () => readCliCredentialProfile({ cliBinaries: [moved.file] }),
      /credential helper symbol not found/,
    );
  });

  await check("a storage.json without a machine id falls back to the CLI identity", async () => {
    const { resolveTraeIdentity } = await import(TRAE_CORE);
    const home = mkdtempSync(join(tmpdir(), "trae-home-"));
    const storage = join(home, "Trae CN", "User", "globalStorage");
    mkdirSync(storage, { recursive: true });
    // A leftover Windows profile seen through WSL: present, but no machine id.
    writeFileSync(join(storage, "storage.json"), JSON.stringify({ "telemetry.devDeviceId": "device-only" }));
    const candidates = [{ edition: "cn", path: join(storage, "storage.json") }];
    // Without CLI state the desktop error must stay visible, not be masked.
    await assert.rejects(
      resolveTraeIdentity(candidates, "cn", { home, platform: "linux" }),
      /no stable machine identity/,
    );
    mkdirSync(join(home, ".trae-cn"), { recursive: true });
    const identity = await resolveTraeIdentity(candidates, "cn", { home, platform: "linux" });
    assert.match(identity.machineId, /^[0-9a-f]{64}$/);
    assert.match(identity.deviceId, /^[0-9a-f]{32}$/);
  });

  console.log(`\n${passed} assertions passed`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
