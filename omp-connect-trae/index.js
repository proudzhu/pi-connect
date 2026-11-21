/**
 * OMP (oh-my-pi) adapter for `pi-connect-trae`.
 *
 * OMP and Pi disagree on the provider-registration surface:
 *
 *   Pi  : pi.registerProvider(providerObject)
 *   OMP : pi.registerProvider(name, config)
 *
 * Loading `pi-connect-trae/index.js` directly therefore passes a provider
 * object as OMP's `name` and leaves `config` undefined; OMP then dereferences
 * `config.streamSimple` and aborts the extension load with
 * "undefined is not an object (evaluating 'p.streamSimple')".
 *
 * This adapter runs the Pi factory with a proxy that captures its provider
 * objects, then re-registers each authenticated region through OMP's
 * declarative API. OMP's provider config has no per-request auth hook, so the
 * loopback shim's URL and bearer token — both only known once a region is
 * resolved — are resolved up front. The shim stays in-process for the
 * session's lifetime, which is what makes the static baseUrl/apiKey valid.
 *
 * Enterprise-built-in models (one base URL/key per model) are merged into the
 * same CN provider by `lib/merge.js`; the model list still reads `trae/<name>`.
 * The rows — and their ids, snapshot, TTL and per-request dispatch — come from
 * the Pi directory captured with the provider, so the adapter never runs a
 * second tenant discovery (or a second DLL scan) of its own.
 *
 * The adapter is loaded as an OMP extension module, so OMP's legacy Pi compat
 * layer rewrites the package's `@earendil-works/*` imports onto its bundled
 * host modules.
 *
 * Trade-off: unlike the Pi entry point (which starts no sockets in the
 * factory), OMP registration must resolve each region before it can hand over
 * a usable baseUrl/token. A cold start therefore pays the model-directory
 * discovery once; after that the on-disk catalog makes it a short wait.
 */
import activate from "../pi-connect-trae/index.js";
import { mergeEnterprise, toOmpModel } from "./lib/merge.js";

/** Region registrations resolved on the first factory call, reused afterwards. */
let registrations;

/**
 * Resolve every captured region provider into an OMP registration.
 *
 * The enterprise directory is read, never own-discovered: its rows are the Pi
 * factory's rows, which keeps one id space (and one key cache) across the two
 * hosts. `ensureCatalog()` only blocks when no snapshot answered for this
 * account — it reads the tenant catalogue but not the client DLLs, because the
 * keys stay lazy.
 */
async function resolveRegistrations(pi) {
  const captured = [];
  const proxy = new Proxy(pi, {
    get(target, prop) {
      if (prop === "registerProvider") {
        return (provider) => {
          captured.push(provider);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  await activate(proxy);

  const resolved = [];
  for (const provider of captured) {
    let resolution;
    try {
      resolution = await provider.auth?.apiKey?.resolve({});
    } catch (error) {
      console.warn(`[trae-omp] ${provider.id}: region resolve failed`, error);
      continue;
    }
    const auth = resolution?.auth;
    if (auth?.apiKey === undefined || auth?.baseUrl === undefined) continue;
    // Pi attaches the (bounded, snapshot-first) enterprise directory to the CN
    // provider; other regions have none.
    const directory = provider.enterprise;
    if (directory !== undefined) {
      try {
        await directory.ensureCatalog();
      } catch (error) {
        console.warn("[trae-omp] enterprise catalog unavailable; listing SOLO models only", error);
      }
    }
    const enterpriseIds = new Set((directory?.catalogModels(provider.id) ?? []).map((model) => model.id));
    // The Pi factory already lists the enterprise rows; they are re-added by
    // `mergeEnterprise` with this host's dispatch, so drop them here rather
    // than registering each of them twice.
    const models = provider
      .getModels()
      .filter((model) => !enterpriseIds.has(model.id))
      .map((model) => toOmpModel(model));
    if (models.length + enterpriseIds.size === 0) continue;
    resolved.push({
      name: provider.id,
      config: {
        baseUrl: auth.baseUrl,
        apiKey: auth.apiKey,
        api: "openai-completions",
        models,
      },
      provider,
      auth,
      directory,
    });
  }
  return resolved;
}

export default async function (pi) {
  // Child sessions bind a fresh API and run factories again. Reuse the first
  // resolution: registering again is required, but a second shim (and a second
  // enterprise catalogue) is not.
  registrations ??= await resolveRegistrations(pi);
  for (const registration of registrations) {
    pi.registerProvider(registration.name, mergeEnterprise(registration, registration.directory));
  }
}
