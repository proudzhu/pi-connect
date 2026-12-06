/**
 * Offline regression test for the enterprise (企业版) Trae CN support.
 *
 * Covers, without a network or a signed-in account:
 *   1. gateway detection + cache semantics against a fake Trae CN install
 *      (fresh scan, cache hit, rotated logs, personal account, no IDE);
 *   2. `PI_TRAE_CN_CHAT_BASE` winning over detection, normalised;
 *   3. every SOLO body carrying `request_id`/`session_id` (the tenant gateway
 *      answers `4001 "param is invalid"` without them);
 *   4. an upstream error leaving the bridge as an OpenAI-style error frame
 *      instead of erroring the stream (which used to kill the Pi process);
 *   5. a healthy stream still terminating with its finish reason + `[DONE]`.
 *
 * Run with: node pi-connect-trae/test-enterprise.cjs
 */
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, dirname } = require("node:path");
const { pathToFileURL } = require("node:url");

const CORE = pathToFileURL(join(__dirname, "lib", "trae-core.js")).href;
const TENANT = "https://console.enterprise.trae.cn";

const SANDBOX = mkdtempSync(join(tmpdir(), "trae-enterprise-"));
const HOME = join(SANDBOX, "home");
const APPDATA = join(SANDBOX, "appdata");
const LOGS = join(APPDATA, "Trae CN", "logs");

/** A synthetic IDE log carrying one login response. */
const hostInfo = (host) =>
  `[info] login response {"HostInfo":{"Console":"${host}","Api":"${host}","Core":"${host}"},"x":1}\n`;

/** Write one IDE log session (`YYYYMMDDThhmmss`). */
const session = (stamp, body) => {
  mkdirSync(join(LOGS, stamp), { recursive: true });
  writeFileSync(join(LOGS, stamp, "main.log"), body);
};

/** Recreate an empty fake machine: no logs, no cache. */
const reset = () => {
  rmSync(HOME, { recursive: true, force: true });
  rmSync(APPDATA, { recursive: true, force: true });
  mkdirSync(join(HOME, ".pi", "agent", "cache", "dsh-connect-trae"), { recursive: true });
  mkdirSync(join(APPDATA, "Trae CN", "User", "globalStorage"), { recursive: true });
  writeFileSync(join(APPDATA, "Trae CN", "User", "globalStorage", "storage.json"), "{}");
};

/**
 * Import the core in a child process with a redirected home/appdata, and report
 * what the detection produced. A child keeps each scenario's import-time work
 * (and its cache file) isolated.
 */
const probe = (env = {}) => {
  const run = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const core = await import(${JSON.stringify(CORE)});
       console.log(JSON.stringify({
         base: core.TRAE_CN_ENTERPRISE_BASE,
         chat: core.REGION_GATEWAYS.cn.chat,
         remote: core.REGION_GATEWAYS.cn.remote,
         pay: core.REGION_GATEWAYS.cn.pay,
         globalChat: core.REGION_GATEWAYS.ai.chat,
       }));`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, USERPROFILE: HOME, HOME, APPDATA, PI_TRAE_CN_CHAT_BASE: "", ...env },
    },
  );
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout.trim());
};

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok ${name}`);
};

(async () => {
  // --- 1. detection and cache semantics (fake install) ---
  await check("fresh scan finds the tenant host in the newest IDE log", () => {
    reset();
    session("20260101T000001", hostInfo(TENANT));
    const out = probe();
    assert.equal(out.base, TENANT);
    assert.equal(out.chat, TENANT);
    assert.equal(out.remote, `${TENANT}/api/remote/v1`);
    assert.equal(out.pay, "https://api.trae.cn", "credit/check-in base stays public");
    assert.equal(out.globalChat, "https://coresg-normal.trae.ai", "global region untouched");
  });

  await check("same IDE session reuses the remembered host (cache hit)", () => {
    assert.equal(probe().base, TENANT);
  });

  await check("rotated/cleaned logs keep the remembered host", () => {
    rmSync(LOGS, { recursive: true, force: true });
    assert.equal(probe().base, TENANT);
  });

  await check("a log without a tenant host never drops a known tenant host", () => {
    reset();
    session("20260101T000001", hostInfo(TENANT));
    assert.equal(probe().base, TENANT);
    session("20260102T000001", '[info] login response {"HostInfo":{"Api":"https://api.trae.cn"}}\n');
    assert.equal(probe().base, TENANT);
  });

  await check("an ignored sibling directory (logs/aha_log) is not a session", () => {
    reset();
    session("20260101T000001", hostInfo(TENANT));
    mkdirSync(join(LOGS, "aha_log"), { recursive: true });
    writeFileSync(join(LOGS, "aha_log", "aha.log"), "zzz\n");
    const out = probe();
    assert.equal(out.base, TENANT);
    const cache = JSON.parse(
      readFileSync(join(HOME, ".pi", "agent", "cache", "dsh-connect-trae", "gateway-cn.json"), "utf8"),
    );
    assert.match(cache.generation, /20260101T000001[\\/]main\.log$/);
  });

  await check("personal machine: no tenant host -> public gateway", () => {
    reset();
    session("20260101T000001", "[info] nothing interesting here\n");
    const out = probe();
    assert.equal(out.base, undefined);
    assert.equal(out.chat, "https://trae-api-cn.mchost.guru");
  });

  await check("no IDE installed -> public gateway", () => {
    reset();
    const out = probe();
    assert.equal(out.base, undefined);
    assert.equal(out.chat, "https://trae-api-cn.mchost.guru");
  });

  // --- 2. explicit override beats detection ---
  await check("PI_TRAE_CN_CHAT_BASE overrides both cn bases and is normalised", () => {
    reset();
    session("20260101T000001", hostInfo(TENANT));
    const out = probe({ PI_TRAE_CN_CHAT_BASE: "https://tenant.example.test///" });
    assert.equal(out.base, "https://tenant.example.test");
    assert.equal(out.chat, "https://tenant.example.test");
    assert.equal(out.remote, "https://tenant.example.test/api/remote/v1");
    assert.equal(out.pay, "https://api.trae.cn");
  });

  // --- 3. request_id / session_id are always present ---
  const core = await import(CORE);
  await check("prepareSoloBody fills request_id/session_id and keeps caller values", () => {
    const generated = JSON.parse(
      core.prepareSoloBody(JSON.stringify({ model: "glm-5.2", messages: [{ role: "user", content: "hi" }] })),
    );
    assert.match(generated.request_id, /^[0-9a-f-]{36}$/);
    assert.match(generated.session_id, /^[0-9a-f-]{36}$/);
    assert.notEqual(generated.request_id, generated.session_id);
    const kept = JSON.parse(
      core.prepareSoloBody(JSON.stringify({ model: "glm-5.2", messages: [], request_id: "r1", session_id: "s1" })),
    );
    assert.equal(kept.request_id, "r1");
    assert.equal(kept.session_id, "s1");
  });

  // --- 4/5. bridge stream: upstream errors and healthy streams ---
  const encoder = new TextEncoder();
  const sse = (chunk) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    );

  await check("upstream error becomes an error frame + [DONE]", async () => {
    const text = await core
      .bridgeTraeSoloStream(
        sse('event:error\ndata: {"code":4008,"message":"Your requests have exceeded the quota."}\n\n'),
        "glm-5.2",
      )
      .text();
    assert.match(text, /"type":"trae_upstream_error"/);
    assert.match(text, /exceeded the quota/);
    assert.match(text, /data: \[DONE\]/);
  });

  await check("healthy stream still ends with its finish reason + [DONE]", async () => {
    const text = await core
      .bridgeTraeSoloStream(sse('event:done\ndata: {"finish_reason":"stop"}\n\n'), "glm-5.2")
      .text();
    assert.match(text, /"finish_reason":"stop"/);
    assert.match(text, /data: \[DONE\]/);
    assert.doesNotMatch(text, /trae_upstream_error/);
  });

  // --- 6. the numeric version code follows the installed client ---
  // Module init reads the client's own cache, so every case that depends on the
  // frozen constant runs in a child process with a sandboxed home; a pure
  // `readTraeClientVersionCode(...)` call in this process cannot prove it.
  const versionCodeProbe = (env = {}) => {
    const run = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const core = await import(${JSON.stringify(CORE)});
         console.log(JSON.stringify({
           fallback: core.traeVersionCodeFallback(),
           dotted: core.normalizeTraeVersionCode("2.3.108162"),
           numeric: core.normalizeTraeVersionCode("20250101"),
           none: core.normalizeTraeVersionCode(undefined),
         }));`,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          USERPROFILE: HOME,
          HOME,
          APPDATA,
          // A developer's own export must never mask what is under test.
          PI_TRAE_VERSION_CODE: "",
          ...env,
        },
      },
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    return JSON.parse(run.stdout.trim());
  };
  const writeClientCache = (relative, versionCode) => {
    const target = join(HOME, ".trae", relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(
      target,
      JSON.stringify({
        fetched_at: "2026-12-06T04:19:33.935328600Z",
        client_version: `0.216.0:trae_tob:${JSON.stringify({ version_code: versionCode, agent_type: "chat" })}`,
        provider_mode: "replaces_bundled_catalog",
        cache_schema_version: 8,
        models: [],
      }),
    );
  };

  await check("the client's own model cache supplies the numeric version code", async () => {
    reset();
    writeClientCache(join("cli", "models_cache.json"), "20260908");
    const sandboxEnv = { USERPROFILE: HOME, HOME };
    assert.equal(core.readTraeClientVersionCode({ home: HOME, platform: "win32", env: sandboxEnv }), "20260908");
    // The dotted desktop build cannot bind as the numeric header, so the client
    // cache's code must win over it; a numeric code passes through untouched.
    const out = versionCodeProbe();
    assert.equal(out.fallback, "20260908", "module init must read the client cache");
    assert.equal(out.dotted, "20260908", "a dotted build falls back to the detected code");
    assert.equal(out.numeric, "20250101", "a persisted numeric code passes through untouched");
    assert.equal(out.none, "20260908");
  });

  await check("the newest of several client caches wins", async () => {
    reset();
    writeClientCache(join("cli", "models_cache.json"), "20260908");
    writeClientCache(join("model-provider", "trae", "models_cache.json"), "20261124");
    assert.equal(versionCodeProbe().fallback, "20261124");
  });

  await check("a malformed cache never yields a code", async () => {
    reset();
    for (const broken of ["not json", JSON.stringify({}), JSON.stringify({ client_version: 42 }), JSON.stringify({ client_version: "1.0.0:cn:" }), JSON.stringify({ client_version: '1.0.0:cn:{"version_code":"2026"}' })]) {
      const target = join(HOME, ".trae", "cli", "models_cache.json");
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, broken);
      assert.equal(core.readTraeClientVersionCode({ home: HOME, platform: "win32", env: { USERPROFILE: HOME, HOME } }), undefined, broken);
    }
  });

  await check("PI_TRAE_VERSION_CODE overrides detection and a persisted numeric code", () => {
    reset();
    writeClientCache(join("cli", "models_cache.json"), "20260908");
    const out = versionCodeProbe({ PI_TRAE_VERSION_CODE: "20261124" });
    assert.equal(out.fallback, "20261124", "the override wins over the client cache");
    assert.equal(out.numeric, "20261124", "the override wins over a persisted numeric build version");
    assert.equal(out.dotted, "20261124");
  });

  await check("a malformed PI_TRAE_VERSION_CODE is ignored, never sent upstream", () => {
    reset();
    writeClientCache(join("cli", "models_cache.json"), "20260908");
    // The upstream binds this header as a NUMBER; a typo must not take the region
    // down with `4001 ... parameter type does not match binding data`.
    for (const bad of ["abc", "2026112", "202611240", "2026-11-24", "20261124x"]) {
      const out = versionCodeProbe({ PI_TRAE_VERSION_CODE: bad });
      assert.equal(out.fallback, "20260908", bad);
      assert.match(out.dotted, /^\d{8}$/, bad);
    }
    // Surrounding whitespace is trimmed before validation, so it is still honoured.
    assert.equal(versionCodeProbe({ PI_TRAE_VERSION_CODE: " 20261124 " }).fallback, "20261124");
  });

  await check("a machine with no client cache keeps the static fallback", async () => {
    reset();
    assert.equal(core.readTraeClientVersionCode({ home: HOME, platform: "win32", env: { USERPROFILE: HOME, HOME } }), undefined);
    const out = versionCodeProbe();
    assert.equal(out.fallback, "20260908", "the static last-known-good, not an arbitrary 8-digit value");
    assert.equal(out.none, "20260908");
  });

  // --- 7. an appended directory function may add rows, never reassign one ---
  await check("the merge keeps an already-resolved row on its wire function", () => {
    // Same display name, different wire ids: only the name tier can match the
    // remote row, and it must resolve to the function that answered first.
    const merged = core.mergeTraeModelSources(
      [{ id: "kimi-k3-display", name: "Kimi K3" }],
      [
        { id: "kimi-k3", name: "Kimi K3", function: "solo_work_remote" },
        { id: "kimi-k3-v2", name: "Kimi K3", function: "solo_agent" },
      ],
    );
    assert.equal(merged.length, 1);
    assert.equal(merged[0].wireFunction, "solo_work_remote", "appending solo_agent must not reroute an existing row");
  });

  await check("an optional directory function failing leaves the directory complete", async () => {
    const calls = [];
    const client = new core.TraeSoloUpstreamClient({
      credential: async () => ({ accessToken: "t", userRegion: "cn", edition: "cn" }),
      identity: async () => ({}),
      log: () => {},
      fetchImpl: async (_url, init) => {
        const fn = JSON.parse(init.body).function;
        calls.push(fn);
        if (fn === "solo_agent") return { ok: false, status: 503, json: async () => ({}) };
        return {
          ok: true,
          status: 200,
          json: async () => ({ config_info_list: [{ config_name: fn === "solo_work_remote" ? "glm-5.3" : "kimi-k3", display_config: { display_name: "x" } }] }),
        };
      },
    });
    const result = await client.fetchModelsDetailed();
    assert.deepStrictEqual(calls, ["solo_work_remote", "solo_work_lite", "solo_agent"]);
    assert.deepStrictEqual(result.models.map((m) => m.id).sort(), ["glm-5.3", "kimi-k3"]);
    // `complete: failures.length === 0` gates the 30-minute TTL; a CN tenant
    // without `solo_agent` must stay cacheable instead of retrying every 60 s.
    assert.deepStrictEqual(result.failures, [], "a missing optional function is not a failure");
  });

  await check("a required directory function failing still reports a failure", async () => {
    const client = new core.TraeSoloUpstreamClient({
      credential: async () => ({ accessToken: "t", userRegion: "cn", edition: "cn" }),
      identity: async () => ({}),
      log: () => {},
      fetchImpl: async (_url, init) => {
        const fn = JSON.parse(init.body).function;
        if (fn === "solo_work_lite") return { ok: false, status: 503, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ config_info_list: [{ config_name: "glm-5.3", display_config: { display_name: "x" } }] }) };
      },
    });
    const result = await client.fetchModelsDetailed();
    assert.deepStrictEqual(result.models.map((m) => m.id), ["glm-5.3"]);
    assert.match(result.failures.join(";"), /solo_work_lite.*HTTP 503/);
  });

  rmSync(SANDBOX, { recursive: true, force: true });
  console.log(`\n${passed} assertions passed`);
})().catch((error) => {
  rmSync(SANDBOX, { recursive: true, force: true });
  console.error(error);
  process.exit(1);
});
