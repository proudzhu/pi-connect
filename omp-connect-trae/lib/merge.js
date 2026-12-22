/**
 * Pure merge helpers for the OMP adapter.
 *
 * Deliberately free of `@earendil-works/pi-ai` imports (and of any I/O), so the
 * merge rules are unit-testable offline: the OMP entry point imports the Pi
 * factory, which cannot load without the host's compat layer.
 *
 * Two things are merged into OMP's single static `trae` provider config:
 *
 *   - the SOLO rows, which keep going through the region's loopback shim;
 *   - the tenant's enterprise built-in rows, which carry their own api,
 *     base URL and key.
 *
 * OMP's provider config has exactly one `baseUrl`/`apiKey`, so the per-model
 * routing has to live in `streamSimple`. That dispatcher does not re-implement
 * the routing: it hands enterprise rows back to the Pi provider, whose own
 * `stream`/`streamSimple` resolves the wire id, the tenant base URL, the tenant
 * key (decrypting it on first use) and the Anthropic bearer header.
 */

/** Convert Pi's model descriptor to OMP's ProviderModelConfig. */
export function toOmpModel(m, extra = {}) {
  const input = (m.input ?? ["text"]).filter((value) => value === "text" || value === "image");
  return {
    id: m.id,
    name: m.name,
    api: m.api,
    baseUrl: m.baseUrl,
    reasoning: Boolean(m.reasoning),
    input: input.length > 0 ? input : ["text"],
    cost: m.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    ...(m.headers === undefined ? {} : { headers: m.headers }),
    ...extra,
  };
}

/**
 * The descriptor OMP hands to the Pi dispatcher for one enterprise row.
 *
 * OMP's bundled Anthropic client sends the classic
 * `thinking: {type: "enabled", budget_tokens}` form and ignores
 * `compat.forceAdaptiveThinking`, which the tenant's Claude 4/5 gateway rejects
 * (`"thinking.type.enabled" is not supported for this model` — it wants
 * `thinking.type: "adaptive"` plus `output_config.effort`). Handing such a row
 * over as a non-reasoning model keeps it usable: OMP loses the level selector
 * for that one route instead of failing every turn. Pi itself passes the
 * descriptor through untouched and does send the adaptive form.
 *
 * The `compat` object must stay present even for a disabled row — OMP's compat
 * layer dereferences fields of its own from it (`honorsClaudeCodeBetaKillSwitch`,
 * `streamMarkupHealingPattern`) and throws when `model.compat` is missing.
 *
 * `identity` is OMP's own resolution for the selected row, and its stream
 * wrapper dereferences `identity.class` unconditionally; Pi's descriptor has no
 * such field, so it is attached here rather than inherited from `row`.
 *
 * OMP's Responses transport also dereferences `compat` unconditionally. Pi
 * omits that block when no override is needed, so supply it here and keep the
 * enterprise route on independent request history rather than an upstream
 * connection-bound Responses session.
 */
function delegatedRow(row, identity) {
  const base = {
    ...row,
    identity: identity ?? { class: "unknown" },
    compat: {
      ...(row.api === "openai-responses" ? { connectionBoundNativeHistory: false } : {}),
      ...(row.compat ?? {}),
    },
  };
  if (row.api !== "anthropic-messages" || row.reasoning !== true) return base;
  return { ...base, reasoning: false, thinkingLevelMap: undefined };
}

/**
 * Add the enterprise rows to the CN `trae` provider and dispatch each request
 * to the right transport:
 *
 *   - enterprise rows are recognised by the Pi directory's own id set, so the
 *     display-unique id rule (a tenant display name vs the same SOLO wire id) means
 *     exactly the same thing in both hosts;
 *   - `streamSimple` strips whatever credential the host attached to the model
 *     and delegates: enterprise rows to the Pi dispatcher (wire id + tenant
 *     api/baseUrl/key + bearer), SOLO rows to the shim.
 *
 * @param {{name: string, config: object, provider: object, auth: object}} registration
 * @param {object} [directory] the Pi-side enterprise directory (`provider.enterprise`).
 */
export function mergeEnterprise(registration, directory) {
  if (registration.name !== "trae" || directory === undefined) return registration.config;
  const { config, provider, auth } = registration;
  if (typeof provider.streamSimple !== "function") return config;
  const rows = directory.catalogModels("trae");
  if (rows.length === 0) return config;
  const enterpriseIds = new Set(rows.map((row) => row.id));
  // The Pi factory already lists these rows; re-adding them verbatim would
  // double every enterprise model in the picker.
  const soloModels = config.models.filter((model) => !enterpriseIds.has(model.id));
  const mergedModels = [
    ...soloModels.map((model) => ({ ...model, api: "trae-dispatch" })),
    ...rows.map((row) => toOmpModel({ ...row, api: "trae-dispatch" })),
  ];
  const streamSimple = (model, context, options) => {
    // The host's own credential/headers must never travel with the row: the Pi
    // dispatcher below owns the tenant key, and the shim owns the SOLO one.
    const headers = { ...(model.headers ?? {}) };
    delete headers.Authorization;
    delete headers.authorization;
    delete headers["x-api-key"];
    // OMP's own stream wrapper dereferences `model.identity.class` (loop
    // guard, glyph tokenization, prompt cache) and a Pi descriptor has no such
    // field, so the row must carry the identity the host resolved for it.
    const identity = model.identity ?? { class: "unknown" };
    const base = { ...model, headers, identity };
    // A row the directory still knows: let the Pi provider route it. This is
    // also where a cold start's first request waits for the key to be unsealed
    // (the Pi dispatcher returns a deferred stream, which is synchronous).
    const row = directory.model(model.id);
    if (row !== undefined) return provider.streamSimple(delegatedRow(row, identity), context, options);
    return provider.streamSimple(
      {
        ...base,
        api: "openai-completions",
        baseUrl: auth.baseUrl,
        compat: { ...(model.compat ?? {}), supportsStrictMode: false },
      },
      context,
      { ...(options ?? {}), apiKey: options?.apiKey || auth.apiKey },
    );
  };
  // Supplying `streamSimple` makes OMP treat this as a command-backed
  // provider, whose top-level `api` must be extension-owned. Per-model
  // `api`/`baseUrl` still describe the real wire transport for the registry
  // and picker; the dispatcher above selects it.
  return { ...config, api: "trae-dispatch", models: mergedModels, streamSimple };
}
