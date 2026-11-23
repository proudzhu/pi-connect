/**
 * Enterprise (企业内置) model discovery, shared by both hosts.
 *
 * A Trae enterprise tenant's "enterprise built-in" models are ordinary
 * `config_source: 2` custom models: the tenant console owns their provider
 * URL and key, and the client is expected to call the provider directly
 * (`custom_config.client_connect === true`) rather than through
 * `llm_utils_chat`. The public SOLO gateway answers `4001` for them, which is
 * why the SOLO loopback shim cannot expose them.
 *
 * The provider key in the catalog is not plaintext. It is the Trae native
 * credential envelope: base64(nonce[12] || AES-256-GCM ciphertext || tag[16]),
 * with a key/AAD derived from the installed Trae client's own DLLs. The
 * derivation is the same contract the Trae native client (and the
 * magpie-agent-trae-intl project) uses; only the marker bytes are read, never
 * the client's own credentials.
 *
 * This module only knows how to *find* and *decrypt* the rows. Turning them
 * into model descriptors, caching the catalog, and routing a request to the
 * right transport lives in `enterprise-providers.js`, which both the Pi entry
 * point and the OMP adapter drive; the SOLO roster keeps using the shim.
 */
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { createDecipheriv } from "node:crypto";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  REGION_GATEWAYS,
  TraeCredentialStore,
  buildTraeCnHeaders,
  regionOfCredential,
  resolveTraeIdentity,
  traeWindowsAppNames,
} from "./trae-core.js";

/** Markers embedded by Trae's Rust crypto module. */
const HARNESS_MARKER = "key too shortrandom too short";
const AI_AGENT_MARKER = "apps\\icube_server_rs\\crates\\llm-client\\src\\crypto\\crypto.rs";
const HARNESS_PREFIX_BYTES = 84;
const AI_AGENT_PREFIX_BYTES = 94;

const HARNESS_SHAPE = /^[0-9a-f]{84}$/;
const AI_AGENT_SHAPE = /^[0-9a-f]{64}[0-9]{10}[0-9a-f]{20}$/;

/** Read at most 1 MiB per step; the DLLs are hundreds of MiB. */
const SCAN_CHUNK_BYTES = 1024 * 1024;

/**
 * Locate the marker in one DLL and keep the `prefixBytes` bytes before it.
 * Mirrors the native client's own scanner: exactly one marker, and the
 * candidate must lie wholly inside the current chunk window.
 */
export function findMarkerPrefix(file, marker, prefixBytes) {
  const markerBytes = Buffer.from(marker, "ascii");
  const tailBytes = prefixBytes + markerBytes.length;
  const chunk = Buffer.alloc(SCAN_CHUNK_BYTES);
  const candidates = [];
  let tail = Buffer.alloc(0);
  let total = 0;
  let handle;
  try {
    handle = openSync(file, "r");
  } catch {
    throw new Error(`enterprise models: cannot open ${file}`);
  }
  try {
    let count;
    while ((count = readSync(handle, chunk, 0, chunk.length, null)) > 0) {
      const current = chunk.subarray(0, count);
      const window = tail.length > 0 ? Buffer.concat([tail, current]) : current;
      const windowStart = total - tail.length;
      let at = -1;
      while ((at = window.indexOf(markerBytes, at + 1)) >= 0) {
        if (at >= prefixBytes && windowStart + at + markerBytes.length > total) {
          candidates.push(Buffer.from(window.subarray(at - prefixBytes, at)));
        }
      }
      total += count;
      tail = Buffer.from(window.subarray(Math.max(0, window.length - tailBytes)));
    }
  } finally {
    closeSync(handle);
  }
  if (candidates.length === 0) {
    throw new Error(`enterprise models: credential marker not found in ${file}`);
  }
  if (candidates.length > 1) {
    throw new Error(`enterprise models: credential marker is ambiguous in ${file}`);
  }
  return candidates[0];
}

/**
 * Install directories the Trae CN installer registered for this user.
 *
 * The default per-user location is `%LOCALAPPDATA%\Programs\Trae CN`, but the
 * installer honours a custom directory (`D:\Program Files\Trae.CN` on the
 * machine this was reported from). Probing only the default path therefore
 * failed on an installed client and made every enterprise row disappear, so the
 * registry — where the installer always records the real location — is read
 * first. `reg.exe` is spawned at most once per discovery, which only happens on
 * accounts whose tenant actually publishes enterprise models.
 */
export function windowsTraeInstallLocations(execFileSyncImpl = execFileSync) {
  const hives = [
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  ];
  const locations = [];
  for (const hive of hives) {
    let output;
    try {
      output = execFileSyncImpl("reg.exe", ["query", hive, "/s"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch {
      // Missing hive (32-bit view on ARM, no access): just no candidates.
      continue;
    }
    let record = undefined;
    const records = [];
    for (const line of String(output).split(/\r?\n/)) {
      if (/^[^\s]/.test(line)) {
        record = {};
        records.push(record);
        continue;
      }
      if (record === undefined || line.trim() === "") continue;
      const value = /^\s+(\S+)\s+REG_\w+\s+(.*)$/.exec(line);
      if (value === null) continue;
      record[value[1].toLowerCase()] = value[2].trim();
    }
    for (const item of records) {
      const name = item.displayname ?? "";
      if (!/trae/i.test(name)) continue;
      const location = (item.installlocation ?? "").replace(/^"|"$/g, "").trim();
      if (location !== "") {
        locations.push(location);
        continue;
      }
      // Some installers only record the executable (`DisplayIcon`).
      const icon = (item.displayicon ?? "").replace(/^"|"$/g, "").replace(/,\d+$/, "").trim();
      if (icon !== "") locations.push(dirname(icon));
    }
  }
  return [...new Set(locations)];
}

/** Installed Trae app roots to probe, most likely first. */
export function traeAppRoots(platform = process.platform, home = homedir(), env = process.env, execFileSyncImpl = execFileSync) {
  const roots = [];
  if (platform === "win32") {
    // Explicit override, for an install the registry does not describe.
    const override = typeof env.TRAE_CN_APP_ROOT === "string" ? env.TRAE_CN_APP_ROOT.trim() : "";
    if (override !== "") {
      roots.push(override.endsWith("app") ? override : join(override, "resources", "app"));
    }
    for (const location of windowsTraeInstallLocations(execFileSyncImpl)) {
      roots.push(join(location, "resources", "app"));
    }
    const localRoots = [env.LOCALAPPDATA, join(home, "AppData", "Local")].filter(
      (value, index, all) => typeof value === "string" && value !== "" && all.indexOf(value) === index,
    );
    const programRoots = [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"]].filter(
      (value, index, all) => typeof value === "string" && value !== "" && all.indexOf(value) === index,
    );
    for (const root of localRoots) {
      for (const name of traeWindowsAppNames("cn")) roots.push(join(root, "Programs", name, "resources", "app"));
    }
    for (const root of programRoots) {
      for (const name of traeWindowsAppNames("cn")) roots.push(join(root, name, "resources", "app"));
    }
  } else if (platform === "darwin") {
    roots.push(join("/Applications", "Trae CN.app", "Contents", "Resources", "app"));
  }
  return [...new Set(roots)];
}

/** Derive the AES-256-GCM key/AAD used by the Trae native credential envelope. */
export function readNativeCredentialProfile(options = {}) {
  const roots = options.appRoots ?? traeAppRoots(options.platform, options.home, options.env);
  const errors = [];
  for (const root of roots) {
    const moduleRoot = join(root, "modules", "ai-agent");
    const harnessFile = join(moduleRoot, "harness.dll");
    const aiAgentFile = join(moduleRoot, "ai_agent.dll");
    if (!existsSync(aiAgentFile)) continue;
    try {
      // The 94-byte run in front of the crypto module's own source path is
      // self-describing: key (64 hex) + AAD (10 digits) + salt (20 hex).
      const aiAgent = findMarkerPrefix(aiAgentFile, AI_AGENT_MARKER, AI_AGENT_PREFIX_BYTES);
      const a = aiAgent.toString("ascii");
      if (!AI_AGENT_SHAPE.test(a)) throw new Error("credential markers have an unexpected shape");
      // Builds up to ~2.3.x repeated the key+salt in front of harness.dll's
      // `key too shortrandom too short` panic string; 3.4.x dropped that copy,
      // so harness.dll is optional and only cross-checked when it still has it.
      const harness = existsSync(harnessFile) ? optionalMarkerPrefix(harnessFile, HARNESS_MARKER, HARNESS_PREFIX_BYTES) : undefined;
      if (harness !== undefined) {
        const h = harness.toString("ascii");
        if (!HARNESS_SHAPE.test(h)) throw new Error("credential markers have an unexpected shape");
        if (a.slice(0, 64) !== h.slice(0, 64) || a.slice(74, 94) !== h.slice(64, 84)) {
          throw new Error("credential markers do not agree across DLLs");
        }
      }
      const key = Buffer.from(a.slice(0, 64), "hex");
      const salt = Buffer.from(a.slice(74, 94), "hex");
      for (let index = 0; index < 8; index += 1) key[index] ^= salt[index];
      salt.fill(0);
      return { key, aad: Buffer.from(a.slice(64, 74), "ascii"), appRoot: root };
    } catch (error) {
      errors.push(`${root}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(
    `enterprise models: no usable Trae CN install (${errors.join("; ") || "no resources/app/modules/ai-agent"})`,
  );
}

/**
 * Same as `findMarkerPrefix`, but `undefined` when the marker is absent.
 *
 * A newer client build than the one we know is not an error: the envelope only
 * needs the `ai_agent.dll` copy. An *ambiguous* marker still is one.
 */
function optionalMarkerPrefix(file, marker, prefixBytes) {
  try {
    return findMarkerPrefix(file, marker, prefixBytes);
  } catch (error) {
    if (error instanceof Error && error.message.includes("marker not found")) return undefined;
    throw error;
  }
}

/** Decrypt one `custom_config.ak` envelope with the derived profile. */
export function decodeEnterpriseKey(ak, profile) {
  if (typeof ak !== "string" || ak.trim() === "") throw new Error("enterprise models: empty provider key");
  const buffer = Buffer.from(ak, "base64");
  if (buffer.length < 12 + 16 + 1) throw new Error("enterprise models: provider key envelope is too short");
  const nonce = buffer.subarray(0, 12);
  const tag = buffer.subarray(buffer.length - 16);
  const ciphertext = buffer.subarray(12, buffer.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", profile.key, nonce);
  decipher.setAAD(profile.aad);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  if (plaintext.trim() === "") throw new Error("enterprise models: provider key decrypted to an empty value");
  return plaintext;
}

/** Wire API and normalized base URL for one Trae custom-model provider. */
function routeFor(provider, baseUrl) {
  const trimmed = String(baseUrl).replace(/\/+$/, "");
  if (provider === "custom_responses_compatible") {
    return { api: "openai-responses", baseUrl: trimmed.replace(/\/responses$/i, "") };
  }
  if (provider === "custom_anthropic_compatible") {
    return {
      api: "anthropic-messages",
      baseUrl: trimmed.replace(/\/v1\/messages$/i, "").replace(/\/messages$/i, ""),
    };
  }
  return {
    api: "openai-completions",
    baseUrl: trimmed.replace(/\/chat\/completions$/i, "").replace(/\/responses$/i, ""),
  };
}

/** Context window: the tenant detail publishes either a scalar or `{dev,max}`. */
function contextWindowOf(detail, row) {
  const prompt = Number(detail.prompt_max_tokens);
  if (Number.isFinite(prompt) && prompt > 0) return Math.floor(prompt);
  const tokens = row.context_window_tokens;
  if (typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0) return Math.floor(tokens);
  if (tokens !== null && typeof tokens === "object") {
    const dev = Number(tokens.dev ?? tokens.default);
    if (Number.isFinite(dev) && dev > 0) return Math.floor(dev);
  }
  return 128000;
}

/**
 * Normalize a `batch_get_detail_param` payload into direct-call models.
 *
 * Only `config_source: 2` rows qualify: those are the tenant console's
 * enterprise models. `config_source: 3` is the member's own custom model and
 * stays out of the shared provider list.
 */
export function parseEnterpriseModels(payload, profile) {
  const groups = Array.isArray(payload?.function_configs)
    ? payload.function_configs
    : payload?.function_configs !== null && typeof payload?.function_configs === "object"
      ? Object.entries(payload.function_configs).map(([name, group]) => ({ function: name, ...group }))
      : [];
  const byRoute = new Map();
  for (const group of groups) {
    if (group === null || typeof group !== "object") continue;
    if (group.error_code !== undefined && group.error_code !== null && group.error_code !== 0 && group.error_code !== "0") {
      continue;
    }
    const rows = Array.isArray(group.config_info_list) ? group.config_info_list : [];
    for (const row of rows) {
      if (row === null || typeof row !== "object") continue;
      if (row.config_source !== 2 || row.config_switch === false) continue;
      const detail = Array.isArray(row.model_detail_list) ? row.model_detail_list[0] : undefined;
      if (detail === null || typeof detail !== "object") continue;
      const config = detail.custom_config;
      if (config === null || typeof config !== "object") continue;
      if (config.status === false || config.client_connect !== true) continue;
      if (typeof config.base_url !== "string" || config.base_url.trim() === "") continue;
      if (typeof config.ak !== "string" || config.ak.trim() === "") continue;
      const modelName = typeof detail.model_name === "string" && detail.model_name.trim() !== ""
        ? detail.model_name.trim()
        : String(row.config_name ?? "").trim();
      if (modelName === "") continue;
      // One unusable row (a key that does not unseal because the client moved,
      // a malformed detail) must not cost the tenant the rest of its models:
      // the same partial-discovery rule the SOLO directory already follows.
      try {
        const provider = typeof detail.provider === "string" && detail.provider !== "" ? detail.provider : "custom";
        const route = routeFor(provider, config.base_url);
        const routeKey = `${route.api}\0${route.baseUrl}\0${modelName}`;
        if (byRoute.has(routeKey)) continue;
        const display = row.display_config;
        const displayName = display !== null && typeof display === "object" && typeof display.display_name === "string" && display.display_name !== ""
          ? display.display_name
          : modelName;
        const contextWindow = contextWindowOf(detail, row);
        const declaredMax = Number(detail.max_tokens);
        // The tenant detail often omits the output cap. Never fall back to the
        // context window: the Anthropic-compatible tenant route rejects a
        // `max_tokens` above its own limit, so 32K (accepted by every route
        // here, and what the native clients send) is the safe default.
        const maxTokens = Number.isFinite(declaredMax) && declaredMax > 0
          ? Math.floor(declaredMax)
          : Math.max(1, Math.min(contextWindow, 32768));
        byRoute.set(routeKey, {
          wireId: modelName,
          api: route.api,
          baseUrl: route.baseUrl,
          apiKey: decodeEnterpriseKey(config.ak, profile),
          model: {
            // The picker id is display-unique so a tenant-prefixed display name
            // collides with the SOLO `qwen4-max`. The wire id travels
            // separately so the transport still sends `qwen4-max`.
            id: displayName === modelName ? modelName : displayName,
            name: displayName,
            reasoning: false,
            input: display?.multimodal === true ? ["text", "image"] : ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow,
            maxTokens,
          },
        });
      } catch {
        // Skipped: see above.
      }
    }
  }
  return [...byRoute.values()];
}

/**
 * Resolve the CN enterprise models for the locally signed-in account.
 *
 * Returns an empty list (instead of throwing) when the region is not CN, the
 * account cannot be resolved, the tenant API is unreachable, or the installed
 * Trae client is not readable: the ordinary `trae` provider must keep working
 * in all of those cases.
 */
export async function discoverEnterpriseModels(options = {}) {
  const store = options.store ?? new TraeCredentialStore({ region: "cn", edition: "auto" });
  const credential = await store.resolve();
  if (credential === undefined || regionOfCredential(credential) !== "cn") return [];
  const identity = await resolveTraeIdentity(store.candidates().filter((item) => item.edition === credential.edition), "cn");
  const headers = {
    ...buildTraeCnHeaders(credential, identity, { profile: "model-detail" }),
    Accept: "application/json",
  };
  const base = REGION_GATEWAYS.cn.chat;
  const response = await (options.fetchImpl ?? fetch)(`${base}/api/ide/v1/batch_get_detail_param`, {
    method: "POST",
    headers,
    body: JSON.stringify({ functions: ["solo_agent", "chat_v3"], config_names: null }),
    signal: options.signal ?? AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`enterprise models: HTTP ${response.status}`);
  const payload = await response.json();
  const rawGroups = payload?.function_configs;
  const groups = Array.isArray(rawGroups)
    ? rawGroups
    : rawGroups !== null && typeof rawGroups === "object"
      ? Object.entries(rawGroups).map(([name, group]) => ({ function: name, ...group }))
      : [];
  const hasEnterprise = groups.some((group) => Array.isArray(group?.config_info_list)
    && group.config_info_list.some((row) => row?.config_source === 2
      && row?.config_switch !== false
      && row?.model_detail_list?.[0]?.custom_config?.client_connect === true));
  if (!hasEnterprise) return [];
  // Read the installed client's markers only after the tenant payload proves
  // there is an enterprise model to decrypt; ordinary accounts never pay the
  // 500 MiB DLL scan.
  const profile = readNativeCredentialProfile(options);
  return parseEnterpriseModels(payload, profile);
}
