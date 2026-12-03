/**
 * Pi-facing wiring for Trae enterprise built-in (企业内置) models.
 *
 * `lib/enterprise-models.js` knows how to find those rows and decrypt their
 * provider key; this module turns a discovered row into a Pi model descriptor,
 * keeps the on-disk catalog snapshot, and owns the per-model routing.
 *
 * The rows are listed inside the region's `trae` provider — one provider shows
 * the whole account (`trae/<显示名>`) — while that provider's `stream` /
 * `streamSimple` dispatches each request: enterprise rows travel on their own
 * wire API, base URL and tenant key, everything else keeps going through the
 * SOLO loopback shim.
 *
 * Two id spaces meet here:
 *
 *   - the picker id (`entry.model.id`, display-unique so a tenant display name never
 *     collides with the SOLO `qwen4-max`);
 *   - the wire id (`config_name`), which is what the tenant endpoint expects in
 *     the request body.
 *
 * `enterpriseRequest()` converts one into the other; `enterpriseRequestOptions()`
 * swaps the host's region credential for the tenant key.
 *
 * Plaintext keys never leave memory: the snapshot helpers below drop `apiKey`,
 * and the directory re-derives it from the installed Trae client on first use.
 *
 * The module is host-agnostic on purpose (no `@earendil-works/pi-ai` import, no
 * sockets): the Pi entry point passes pi-ai's `createAssistantMessageEventStream`
 * in, the OMP adapter reuses the very same directory instance instead of
 * discovering the tenant catalog a second time, and the offline tests drive it
 * with stubs.
 *
 * @module dsh-connect-trae/enterprise-providers
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { discoverEnterpriseModels, inferEnterpriseThinking } from "./enterprise-models.js";
import { regionOfCredential } from "./trae-core.js";

/** Default cost block: tenant models are billed by the enterprise console. */
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Thinking levels spelled out by Pi's model schema, in level order. */
const PI_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** Levels a row falls back to when its stored profile is unusable. */
const DEFAULT_REASONING_LEVELS = ["low", "medium", "high"];

/**
 * Pi's `thinkingLevelMap` for one enterprise row.
 *
 * `off` is always hidden: the OpenAI-compatible gateways it rides on have no
 * "do not think" expression (omitting the field only restores their own
 * default), and the Anthropic route answers
 * `"thinking.type.disabled" is not supported for this model` outright.
 * `xhigh`/`max` stay hidden because Pi only offers them when a map gives them a
 * string, and the tenant gateways disagree on whether they exist at all.
 */
function thinkingLevelMapFor(model) {
  const requested = Array.isArray(model.reasoningLevels) ? model.reasoningLevels : [];
  const levels = requested.length > 0 ? requested.filter((level) => PI_THINKING_LEVELS.includes(level)) : DEFAULT_REASONING_LEVELS;
  const map = { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null };
  for (const level of levels) map[level] = level;
  return map;
}

/**
 * The `compat` block one reasoning row needs so the level is actually sent.
 *
 *  - `openai-completions`: `reasoning_effort`. Pi already auto-detects this for
 *    a custom URL, but the enterprise base URL is supplied by the tenant and
 *    must not depend on that heuristic.
 *  - `anthropic-messages`: `forceAdaptiveThinking` makes Pi send
 *    `thinking: {type: "adaptive"}` plus `output_config.effort`, which is the
 *    only form the tenant's Claude 4/5 gateway accepts (`thinking.type`
 *    `enabled` and `disabled` are both rejected there).
 *  - `openai-responses`: nothing — Pi sends `reasoning.effort` whenever the
 *    model is reasoning and a level is set.
 */
function reasoningCompatFor(entry, model) {
  if (entry.api === "openai-completions") return { supportsReasoningEffort: true };
  if (entry.api === "anthropic-messages" && model.adaptiveThinking === true) return { forceAdaptiveThinking: true };
  return undefined;
}

/**
 * How long a tenant's enterprise catalogue is served before a re-read.
 *
 * The tenant console rarely changes its model list, and every refresh that has
 * to decrypt keys scans the installed Trae client (hundreds of MiB), so this is
 * deliberately much slower than the SOLO catalog's 30-minute TTL.
 */
export const ENTERPRISE_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * The same TTL for a *negative* snapshot (an account whose tenant publishes no
 * enterprise model). Much shorter than the positive one: a user who is granted
 * an enterprise model should see it the same day, and the cost of finding out
 * is one HTTP call, not a DLL scan.
 */
export const ENTERPRISE_NEGATIVE_TTL_MS = 30 * 60 * 1000;

/** Backoff after a failed discovery, matching the SOLO catalog path. */
export const ENTERPRISE_RETRY_AFTER_FAILURE_MS = 60 * 1000;

/** Snapshot schema version; bump when the stored shape changes. */
const SNAPSHOT_VERSION = 1;

/**
 * Model descriptor for a row listed inside the `trae` provider.
 *
 * `id` is the display-unique id; `wireId` stays on the entry so the dispatcher
 * can send it, and `api`/`baseUrl` advertise the real transport that request
 * will use.
 */
export function toMergedPiEnterpriseModel(entry, providerId, id) {
  const model = entry.model;
  const reasoning = model.reasoning === true;
  const compat = reasoning ? reasoningCompatFor(entry, model) : undefined;
  return {
    id: id ?? entry.wireId,
    name: model.name ?? entry.wireId,
    api: entry.api,
    provider: providerId,
    baseUrl: entry.baseUrl,
    input: Array.isArray(model.input) && model.input.length > 0 ? model.input : ["text"],
    cost: model.cost ?? { ...ZERO_COST },
    reasoning,
    ...(reasoning ? { thinkingLevelMap: thinkingLevelMapFor(model) } : {}),
    ...(compat === undefined ? {} : { compat }),
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  };
}

/**
 * The descriptor to hand pi-ai for one enterprise call.
 *
 * The host resolved the selected row (display id, region base URL, shim
 * credential); the tenant endpoint expects its own `config_name` in the body
 * and the row's own wire API + base URL. Context window, thinking map and
 * image support stay as the host resolved them.
 */
export function enterpriseRequest(entry, model) {
  return { ...model, id: entry.wireId, api: entry.api, baseUrl: entry.baseUrl };
}

/**
 * Request options for one enterprise call.
 *
 * The tenant gateways authenticate with the tenant key, so it replaces whatever
 * the host plugged in for the region that was selected. Auth headers the host
 * may have added for the shim are dropped for the same reason, and the
 * Anthropic route additionally gets `Authorization: Bearer` because its beta
 * endpoint ignores `x-api-key` (the header pi-ai's Anthropic implementation
 * sends).
 */
export function enterpriseRequestOptions(entry, apiKey, options) {
  const next = { ...(options ?? {}), apiKey };
  const incoming = options?.headers;
  if (incoming !== null && typeof incoming === "object") {
    const headers = { ...incoming };
    // The shim's bearer/`x-api-key` must never reach a tenant endpoint.
    delete headers.Authorization;
    delete headers.authorization;
    delete headers["x-api-key"];
    delete headers["X-Api-Key"];
    next.headers = headers;
  }
  if (entry.api === "anthropic-messages") {
    next.headers = { ...(next.headers ?? {}), Authorization: `Bearer ${apiKey}` };
  }
  return next;
}

/** Catalog-only copy of one entry for the on-disk snapshot (no plaintext key). */
export function toCachedEnterpriseEntry(entry) {
  const model = entry.model;
  const reasoning = model.reasoning === true;
  return {
    wireId: entry.wireId,
    api: entry.api,
    baseUrl: entry.baseUrl,
    model: {
      id: model.id,
      name: model.name,
      reasoning,
      ...(reasoning
        ? {
            ...(Array.isArray(model.reasoningLevels) ? { reasoningLevels: [...model.reasoningLevels] } : {}),
            ...(model.adaptiveThinking === true ? { adaptiveThinking: true } : {}),
          }
        : {}),
      input: Array.isArray(model.input) ? [...model.input] : ["text"],
      cost: model.cost ?? { ...ZERO_COST },
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
    },
  };
}

/**
 * The stored thinking profile of one snapshot row.
 *
 * Snapshots written before thinking was inferred carry `reasoning: false` for
 * every row and none of the newer fields. Those are re-derived from the
 * metadata the row does carry (wire api + names) instead of waiting out the
 * six-hour TTL — or, worse, a DLL rescan that may not be possible at all after
 * a Trae client update. The inference is the only producer of this field, so
 * re-deriving it can never disagree with a live discovery for the same name.
 */
function cachedThinkingProfile(cached, api, names) {
  const model = cached.model;
  if (model.reasoning === true) {
    const stored = Array.isArray(model.reasoningLevels)
      ? model.reasoningLevels.filter((level) => PI_THINKING_LEVELS.includes(level))
      : [];
    return {
      reasoning: true,
      reasoningLevels: stored.length > 0 ? stored : [...DEFAULT_REASONING_LEVELS],
      ...(model.adaptiveThinking === true ? { adaptiveThinking: true } : {}),
    };
  }
  const inferred = inferEnterpriseThinking({ api, names });
  if (inferred === undefined) return { reasoning: false };
  return {
    reasoning: true,
    reasoningLevels: [...inferred.levels],
    ...(inferred.adaptive ? { adaptiveThinking: true } : {}),
  };
}

/**
 * Rebuild one entry from the snapshot, or `undefined` when the stored row is
 * unusable. A damaged snapshot must only cost a rediscovery, never a broken
 * model row in the picker.
 */
export function fromCachedEnterpriseEntry(cached) {
  if (cached === null || typeof cached !== "object") return undefined;
  const wireId = typeof cached.wireId === "string" ? cached.wireId.trim() : "";
  const api = typeof cached.api === "string" ? cached.api : "";
  const baseUrl = typeof cached.baseUrl === "string" ? cached.baseUrl.trim() : "";
  const model = cached.model;
  if (wireId === "" || api === "" || baseUrl === "") return undefined;
  if (model === null || typeof model !== "object") return undefined;
  const contextWindow = Number(model.contextWindow);
  const maxTokens = Number(model.maxTokens);
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return undefined;
  const input = Array.isArray(model.input)
    ? model.input.filter((value) => value === "text" || value === "image")
    : [];
  const id = typeof model.id === "string" && model.id !== "" ? model.id : wireId;
  const name = typeof model.name === "string" && model.name !== "" ? model.name : wireId;
  return {
    wireId,
    api,
    baseUrl,
    model: {
      id,
      name,
      ...cachedThinkingProfile(cached, api, [name, id, wireId]),
      input: input.length > 0 ? input : ["text"],
      cost: model.cost !== null && typeof model.cost === "object" ? model.cost : { ...ZERO_COST },
      contextWindow: Math.floor(contextWindow),
      maxTokens: Math.floor(maxTokens),
    },
  };
}

/** Path of the tenant catalogue snapshot inside the Pi agent dir. */
export function enterpriseCachePath() {
  return join(homedir(), ".pi", "agent", "cache", "dsh-connect-trae", "enterprise-models.json");
}

/**
 * Read the snapshot, or `undefined` when it is missing or unusable.
 *
 * An empty `models` array is a valid snapshot: it records "this account's
 * tenant publishes no enterprise model", which is what keeps a normal CN
 * account from paying a tenant round-trip on every single start.
 */
export function loadEnterpriseCache(path = enterpriseCachePath()) {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed?.version !== SNAPSHOT_VERSION) return undefined;
    if (!Array.isArray(parsed.models)) return undefined;
    const models = parsed.models.map((row) => fromCachedEnterpriseEntry(row)).filter((row) => row !== undefined);
    if (models.length === 0 && parsed.models.length > 0) return undefined;
    return {
      account: typeof parsed.account === "string" ? parsed.account : undefined,
      savedAt: Number(parsed.savedAt) || 0,
      models,
    };
  } catch {
    // A damaged snapshot is ignored; the next discovery replaces it.
    return undefined;
  }
}

/** Persist the snapshot. Best-effort: a failure only costs a cold start. */
export function saveEnterpriseCache(account, entries, path = enterpriseCachePath()) {
  const tmp = `${path}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const models = entries.map((entry) => toCachedEnterpriseEntry(entry));
    writeFileSync(
      tmp,
      JSON.stringify({ version: SNAPSHOT_VERSION, savedAt: Date.now(), account, models }, null, 2),
      { encoding: "utf8", mode: 0o600 },
    );
    renameSync(tmp, path);
  } catch {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Leftover temp file is inert.
    }
  }
}

/**
 * Identity of the locally signed-in CN account, or `undefined`.
 *
 * Enterprise models belong to one tenant, so a snapshot taken under another
 * account must not be served. `current()` is used deliberately: it is a plain
 * local read, while `resolve()` may start a token refresh and this runs during
 * activation.
 */
export async function enterpriseAccount(stack) {
  try {
    const credential = await stack.store.current();
    if (credential === undefined || regionOfCredential(credential) !== "cn") return undefined;
    // Same identity rule the credential store itself uses for its per-account
    // files, so a snapshot is reused only for the account that produced it.
    return credential.userId || credential.accountName || "unknown";
  } catch {
    return undefined;
  }
}

/**
 * Pipe a stream that can only be obtained asynchronously.
 *
 * Pi's `stream`/`streamSimple` must return synchronously, but an enterprise row
 * may be requested before its key has been decrypted (the first request after
 * a cold start). The deferred outlet forwards the real transport's events; once
 * the process has resolved its keys, requests take the synchronous branch and
 * never reach this path.
 */
export function deferredStream(model, start, createEventStream) {
  const outlet = createEventStream();
  void (async () => {
    try {
      const inner = await start();
      for await (const event of inner) outlet.push(event);
    } catch (error) {
      outlet.push({
        type: "error",
        reason: "error",
        error: {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "error",
          errorMessage: error instanceof Error ? error.message : String(error),
          timestamp: Date.now(),
        },
      });
    }
    outlet.end();
  })();
  return outlet;
}

/**
 * Identity of one entry across refreshes: the wire model and the transport it
 * is served on. Two tenant rows may share a `config_name` on different
 * providers, so the wire id alone is not unique.
 */
function routeKeyOf(entry) {
  return `${entry.api}\0${entry.baseUrl}\0${entry.wireId}`;
}

/**
 * The CN tenant's enterprise built-in (企业内置) models.
 *
 * These rows carry their own wire API, base URL and key, so the SOLO loopback
 * shim cannot serve them (`4001 param is invalid`). They are listed inside the
 * region's `trae` provider — one provider shows the whole account — and that
 * provider's `stream`/`streamSimple` dispatches each request by model:
 *
 *   - the listing is driven by the on-disk snapshot, so startup and `pi
 *     --list-models` are complete without waiting on the tenant API;
 *   - the live tenant catalog refreshes in the background, and a model the
 *     console removed stops being listed;
 *   - keys are decrypted on first use and kept in memory only.
 *
 * A failure anywhere in here must leave the ordinary `trae` models alone: those
 * still serve the SOLO roster through the shim.
 */
export class EnterpriseProviders {
  /**
   * @param {{store: object, catalog: {current: () => object[]}}} stack the CN
   *   region stack: only `store.current()` and the SOLO catalogue are used.
   * @param {{info?: Function, warn?: Function}} logger
   * @param {{createEventStream: Function, discoverEnterprise?: Function,
   *   providerId?: string, cachePath?: () => string}} options
   *   `createEventStream` is pi-ai's `createAssistantMessageEventStream` on the
   *   Pi host; the injected pieces exist for the offline tests.
   */
  constructor(stack, logger, options = {}) {
    const createEventStream = options.createEventStream;
    if (typeof createEventStream !== "function") {
      throw new Error("enterprise models: createEventStream is required");
    }
    this.stack = stack;
    this.logger = logger;
    this.createEventStream = createEventStream;
    this.discoverEnterprise = options.discoverEnterprise ?? discoverEnterpriseModels;
    this.cachePath = options.cachePath ?? enterpriseCachePath;
    this.providerId = options.providerId ?? "trae";
    /** Merged `trae` row id → entry (the live listing). */
    this.merged = new Map();
    /** Route key → merged row id, so a refresh never renames a listed model. */
    this.ids = new Map();
    /** The in-flight discovery, shared by callers arriving during it. */
    this.pending = undefined;
    /** When the live catalog last landed; 0 means never. Seeded from the
     * snapshot's timestamp on a warm start. */
    this.landedAt = 0;
    /** TTL for the current landing; a negative snapshot gets the short one. */
    this.ttl = ENTERPRISE_TTL_MS;
    /** When the last discovery failed; drives the retry backoff. */
    this.failedAt = 0;
    /** Why the last discovery failed; surfaced when a key cannot be resolved. */
    this.failure = undefined;
    /** Account id the current listing belongs to. */
    this.account = undefined;
    /** Account id of the last discovery attempt (landed or failed), so a
     * failed run still gets its backoff before the account is re-checked. */
    this.attemptedAccount = undefined;
    /** Whether a snapshot (positive or negative) answered for this account. */
    this.seeded = false;
  }

  /**
   * Seed the listing from the snapshot. Returns false when the snapshot is
   * missing or belongs to a different account, so the caller knows it must pay
   * a live discovery instead.
   */
  seed(snapshot, account) {
    if (snapshot === undefined) return false;
    if (account === undefined || snapshot.account !== account) return false;
    this.publish(snapshot.models);
    this.account = account;
    this.attemptedAccount = account;
    // Count the snapshot as the last landing, so a fresh snapshot also keeps
    // the session-start refresh from rescanning the client DLLs.
    this.landedAt = snapshot.savedAt;
    this.ttl = snapshot.models.length === 0 ? ENTERPRISE_NEGATIVE_TTL_MS : ENTERPRISE_TTL_MS;
    this.seeded = true;
    return true;
  }

  /**
   * Replace the listing with `entries`.
   *
   * Ids are display-unique so a tenant row never shadows a SOLO model in the
   * picker (a tenant display name vs the same SOLO wire id); the wire id stays on the entry for
   * dispatch. An id already handed out is reused, so a background refresh never
   * renames a model mid-session.
   */
  publish(entries) {
    const soloIds = new Set(this.stack.catalog.current().map((model) => model.id));
    const merged = new Map();
    for (const entry of entries) {
      const key = routeKeyOf(entry);
      let id = this.ids.get(key);
      if (id === undefined) {
        const base = entry.model.id ?? entry.wireId;
        id = soloIds.has(base) ? `${base} (企业)` : base;
        while (merged.has(id)) id = `${id} (企业)`;
        this.ids.set(key, id);
      }
      merged.set(id, entry);
    }
    this.merged = merged;
    // A model the tenant console removed must not stay listed.
    for (const [key, id] of [...this.ids]) if (!merged.has(id)) this.ids.delete(key);
  }

  /** Whether `id` is one of the listed enterprise rows. */
  has(id) {
    return this.merged.has(id);
  }

  /** The Pi descriptor for one listed row, or `undefined`. */
  model(id) {
    const entry = this.merged.get(id);
    return entry === undefined ? undefined : toMergedPiEnterpriseModel(entry, this.providerId, id);
  }

  /** Enterprise rows as `trae/<id>` model descriptors. */
  catalogModels(providerId = this.providerId) {
    return [...this.merged].map(([id, entry]) => toMergedPiEnterpriseModel(entry, providerId, id));
  }

  /**
   * Route one `trae` request.
   *
   * Enterprise rows are addressed by their merged id but travel on their own
   * wire api/baseUrl/key; everything else keeps going through the loopback
   * shim exactly as before.
   */
  dispatch(impl, model, context, options) {
    const entry = this.merged.get(model.id);
    if (entry === undefined) {
      // Not one of ours. A stale row from a previous account/session can still
      // be selected (Pi persists its own model snapshot), and sending that
      // tenant base URL to the SOLO shim answers `4001` — which is correct but
      // inscrutable, so say what it means.
      const shim = this.stack.baseUrlOrPlaceholder?.();
      if (typeof model.baseUrl === "string" && shim !== undefined && model.baseUrl !== shim) {
        this.logger?.warn?.(
          `trae: ${model.id} is not in the current tenant catalogue; it will be sent to the SOLO shim (refresh the model list if this is a stale enterprise row)`,
        );
      }
      return impl(model, context, options);
    }
    const request = enterpriseRequest(entry, model);
    const signal = options?.signal;
    if (entry.apiKey !== undefined) {
      return impl(request, context, enterpriseRequestOptions(entry, entry.apiKey, options));
    }
    // Cold start: the key is still encrypted. `resolveKey` shares the
    // discovery, so concurrent requests wait on one scan instead of one each.
    return deferredStream(
      request,
      async () =>
        impl(
          request,
          context,
          enterpriseRequestOptions(entry, await this.resolveKey(model.id, signal), options),
        ),
      this.createEventStream,
    );
  }

  /**
   * Plaintext key for one listed row, discovering on first use.
   *
   * The first request after a cold start pays the tenant read plus the DLL
   * scan once; afterwards the key lives in the entry. A failure keeps the
   * backoff so a broken install cannot rescan hundreds of megabytes per
   * request.
   */
  async resolveKey(id, signal) {
    const known = this.merged.get(id)?.apiKey;
    if (known !== undefined) return known;
    if (this.failedAt === 0 || Date.now() - this.failedAt >= ENTERPRISE_RETRY_AFTER_FAILURE_MS) {
      await this.refresh({ force: true, signal });
    }
    const key = this.merged.get(id)?.apiKey;
    if (key !== undefined) return key;
    throw new Error(
      `Trae 企业内置模型 ${this.merged.get(id)?.wireId ?? id} 的密钥不可用：${
        this.failure === undefined
          ? "该租户目录里已没有这个模型"
          : String(this.failure?.message ?? this.failure)
      }`,
    );
  }

  /**
   * Re-read the tenant catalog, unless a discovery is already in flight, the
   * last one landed recently, or the last one just failed.
   */
  async refresh({ force = false, signal } = {}) {
    if (this.pending !== undefined) return this.pending;
    const account = await enterpriseAccount(this.stack);
    // Signed out: nothing of ours may stay listed (the SOLO roster goes inert
    // on its own through `auth.apiKey.check`).
    if (account === undefined) {
      this.reset();
      return false;
    }
    // A different account signed in: its rows, ids and keys are not ours. The
    // comparison is against the last *attempt*, so a failed run keeps its
    // backoff instead of being read as "a new account arrived".
    if (this.attemptedAccount !== undefined && account !== this.attemptedAccount) force = true;
    const now = Date.now();
    if (!force && this.landedAt !== 0 && now - this.landedAt < this.ttl) return false;
    if (!force && this.failedAt !== 0 && now - this.failedAt < ENTERPRISE_RETRY_AFTER_FAILURE_MS) return false;
    const flight = this.discover(account, signal).finally(() => {
      // Only the flight that still owns the slot may release it.
      if (this.pending === flight) this.pending = undefined;
    });
    this.pending = flight;
    return this.pending;
  }

  /**
   * Make sure the catalogue has been read at least once for the current
   * account. Hosts whose model list is a static snapshot (the OMP adapter) call
   * this once at registration; the Pi host stays fully lazy because its
   * `getModels()` is evaluated on demand.
   */
  async ensureCatalog(signal) {
    if (this.seeded) return this.landedAt !== 0;
    await this.refresh({ force: true, signal });
    return this.landedAt !== 0;
  }

  async discover(account, signal) {
    this.attemptedAccount = account;
    try {
      const entries = await this.discoverEnterprise({ store: this.stack.store, signal });
      this.failure = undefined;
      this.failedAt = 0;
      this.account = account;
      this.publish(entries);
      // An empty answer is a result, not a failure: record it so the next
      // start does not pay the tenant round-trip again.
      saveEnterpriseCache(account, entries, this.cachePath());
      this.landedAt = Date.now();
      this.ttl = entries.length === 0 ? ENTERPRISE_NEGATIVE_TTL_MS : ENTERPRISE_TTL_MS;
      this.seeded = true;
      if (entries.length > 0) {
        this.logger?.info?.(
          `enterprise models: ${entries.length} row(s) listed under ${this.providerId} for ${account}`,
        );
      }
      return true;
    } catch (error) {
      // Keep whatever the snapshot already serves: a tenant API hiccup or a
      // moved client DLL must not empty the model list mid-session.
      this.failure = error;
      this.failedAt = Date.now();
      this.logger?.warn?.("trae: enterprise model discovery failed; keeping the cached catalog", error);
      return false;
    }
  }

  /** Drop the listing (signed out, or a different account took over). */
  reset() {
    this.publish([]);
    this.account = undefined;
    this.attemptedAccount = undefined;
    this.landedAt = 0;
    this.failure = undefined;
    this.failedAt = 0;
    this.seeded = true;
  }
}
