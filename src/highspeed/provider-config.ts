/**
 * Remote highspeed provider-config resolver — mirrors the official client's
 * zcode-builtin hot-update chain (bundle `U0r` client-config flow +
 * `NodeZCodeBuiltinProviderConfigSource.applyRemoteRelease`):
 *
 *   GET {origin}/api/v1/client/configs?app_version=&platform=
 *     → data.configs.builtin_provider_config_json   (CDN URL string)
 *     → fetch CDN → config.providerConfigRules.providerRules
 *     → account:{zai|bigmodel}-highspeed-card .config.api.baseUrl
 *
 * The official client applies CDN releases with revision gating and persists
 * them (its bundled zcode-builtin.json is only a fallback candidate), so a
 * server-side endpoint change propagates to clients without a package update.
 * We keep an in-memory 1h snapshot and ALWAYS fail open to the pinned default
 * (`highspeedLlmUrl`) — deliberate deviation: no on-disk persistence; a
 * restart simply re-resolves on the first eligible request.
 *
 * @see _reverse/NOTEPAD.md "C. HighSpeed 加速卡平面"（推理端点更正 + 热更新链）
 */

import { buildNodeApiClientHeaders } from "../proxy/identity.js";
import type { ProxyIdentity } from "../config/types.js";

export type HighspeedFamily = "zai" | "bigmodel";

const CONFIGS_TIMEOUT_MS = 15_000; // host `da=15e3` (getClientConfigs apiClient timeout)
const CDN_TIMEOUT_MS = 20_000; // bundle `U0r` client-config flow timeout
const DEFAULT_REFRESH_INTERVAL_SECONDS = 3600; // bundle `Lft` U$s=3600 / clamp z$s=60..$$s=3600

/** Bundle `emt` resolveZCodeBuiltinClientPlatform / host `XA`: windows-x86_64 etc. */
export function resolveClientConfigPlatform(): string {
  const platform = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
  return `${platform}-${arch}`;
}

interface ProviderConfigSnapshot {
  bases: Partial<Record<HighspeedFamily, string>>;
  /** providerConfigRules.providerRules[].config.builtinModelIds, lowercased and keyed by providerId. */
  providerModels: Record<string, string[]>;
  expiresAt: number;
}

let snapshot: ProviderConfigSnapshot | null = null;
let inFlight: Promise<void> | null = null;
/** Test seam for the HTTP fetch — production code never calls this. */
let providerConfigFetch: typeof fetch | null = null;

export function __setProviderConfigFetchForTests(impl: typeof fetch | null): void {
  providerConfigFetch = impl;
}

export function __resetHighspeedProviderConfigForTests(): void {
  snapshot = null;
  inFlight = null;
}

/**
 * Extract the per-family highspeed baseUrls from a zcode-builtin provider
 * config JSON (the CDN document the official client hot-applies). Returns an
 * empty object for any malformed shape — callers treat "absent" as
 * "keep the pinned default" (fail-open).
 */
export function extractHighspeedBaseUrls(json: unknown): Partial<Record<HighspeedFamily, string>> {
  const rules = (json as {
    config?: { providerConfigRules?: { providerRules?: unknown } };
  })?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return {};
  const bases: Partial<Record<HighspeedFamily, string>> = {};
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    const id = (rule as { providerId?: unknown }).providerId;
    if (typeof id !== "string") continue;
    const family = id === "account:zai-highspeed-card" ? "zai"
      : id === "account:bigmodel-highspeed-card" ? "bigmodel"
        : null;
    if (!family) continue;
    const base = (rule as { config?: { api?: { baseUrl?: unknown } } })?.config?.api?.baseUrl;
    if (typeof base === "string" && base.trim()) bases[family] = base.trim();
  }
  return bases;
}

/**
 * Extract each provider rule's `builtinModelIds` (the official advertised
 * coding-plan / start-plan / highspeed model lists) from a zcode-builtin
 * provider config JSON, keyed by account providerId. Model ids are lowercased
 * to match this proxy's catalog (`GLM-5.4` → `glm-5.4`).
 */
export function extractProviderModelLists(json: unknown): Record<string, string[]> {
  const rules = (json as {
    config?: { providerConfigRules?: { providerRules?: unknown } };
  })?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return {};
  const out: Record<string, string[]> = {};
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    const id = (rule as { providerId?: unknown }).providerId;
    const config = (rule as { config?: { builtinModelIds?: unknown } }).config;
    if (typeof id !== "string" || !Array.isArray(config?.builtinModelIds)) continue;
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const raw of config.builtinModelIds) {
      if (typeof raw !== "string") continue;
      const id = raw.trim().toLowerCase();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    if (ids.length > 0) out[id] = ids;
  }
  return out;
}

/** Resolve the two-stage fetch (configs → CDN) into a fresh snapshot. */
async function fetchSnapshot(opts: {
  origin: string;
  appVersion: string;
  platform: string;
  now: () => number;
  identity?: ProxyIdentity;
  authorization?: string;
}): Promise<ProviderConfigSnapshot | null> {
  const configsUrl = `${opts.origin.replace(/\/+$/u, "")}/api/v1/client/configs`
    + `?app_version=${encodeURIComponent(opts.appVersion)}&platform=${encodeURIComponent(opts.platform)}`;

  const explicit: Record<string, string> = {};
  if (opts.authorization) explicit.Authorization = opts.authorization;
  const headers: HeadersInit = opts.identity
    ? buildNodeApiClientHeaders(opts.identity, explicit)
    : explicit;
  const configsJson = (await fetchJson(configsUrl, CONFIGS_TIMEOUT_MS, "client/configs", headers)) as {
    data?: { configs?: { builtin_provider_config_json?: unknown; clientConfigRefreshIntervalSeconds?: unknown } };
  };
  const cdnUrl = configsJson?.data?.configs?.builtin_provider_config_json;
  if (typeof cdnUrl !== "string" || !cdnUrl.trim()) return null; // absent → keep default

  // Bundle Lft: server-controlled refresh interval, clamp [60, 3600]s, default 1h.
  const rawInterval = configsJson?.data?.configs?.clientConfigRefreshIntervalSeconds;
  const intervalSeconds = typeof rawInterval === "number" && Number.isFinite(rawInterval) && rawInterval > 0
    ? Math.min(Math.max(Math.floor(rawInterval), 60), 3600)
    : DEFAULT_REFRESH_INTERVAL_SECONDS;

  // CDN release fetch carries no Authorization (bundle A5r calls c(new URL(v)) bare).
  const cdnJson = await fetchJson(cdnUrl.trim(), CDN_TIMEOUT_MS, "provider-config cdn");
  const bases = extractHighspeedBaseUrls(cdnJson);
  const providerModels = extractProviderModelLists(cdnJson);
  if (!bases.zai && !bases.bigmodel && Object.keys(providerModels).length === 0) return null;
  return { bases, providerModels, expiresAt: opts.now() + intervalSeconds * 1000 };
}

/** Fetch + parse JSON, bounding headers AND body by `ms` (abort-linked). */
async function fetchJson(url: string, ms: number, what: string, headers?: HeadersInit): Promise<unknown> {
  const doFetch = providerConfigFetch ?? fetch;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pipeline = (async () => {
      const resp = await doFetch(url, { signal: controller.signal, ...(headers ? { headers } : {}) });
      if (!resp.ok) {
        void resp.body?.cancel().catch(() => {});
        throw new Error(`${what} HTTP ${resp.status}`);
      }
      return await resp.json();
    })();
    return await Promise.race([
      pipeline,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${what} fetch timed out`));
          controller.abort();
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fire-and-forget snapshot refresh. Never throws — any failure leaves the
 * previous snapshot (or none) in place and the next eligible request retries,
 * mirroring the client-config plane's no-negative-cache behavior.
 */
export function warmHighspeedProviderConfig(opts: {
  origin: string;
  appVersion: string;
  platform?: string;
  now?: () => number;
  identity?: ProxyIdentity;
  authorization?: string;
}): Promise<void> {
  const now = opts.now ?? Date.now;
  if (snapshot && snapshot.expiresAt > now()) return Promise.resolve();
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const fresh = await fetchSnapshot({
        origin: opts.origin,
        appVersion: opts.appVersion,
        platform: opts.platform ?? resolveClientConfigPlatform(),
        now,
        ...(opts.identity ? { identity: opts.identity } : {}),
        ...(opts.authorization ? { authorization: opts.authorization } : {}),
      });
      if (fresh) snapshot = fresh;
    } catch {
      // fail-open: keep default URL
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Fire-and-forget warm of the shared zcode-builtin snapshot from proxy config + JWT. */
export function warmProviderConfigForCredential(
  config: { endpointRouting: { origin: string }; identity: ProxyIdentity },
  jwt?: string,
): Promise<void> {
  return warmHighspeedProviderConfig({
    origin: config.endpointRouting.origin || "https://zcode.z.ai",
    appVersion: config.identity.appVersion,
    identity: config.identity,
    ...(jwt ? { authorization: `Bearer ${jwt}` } : {}),
  });
}

/**
 * Carded-LLM URL override for this credential family, or null when no
 * snapshot has resolved (callers fall back to `HighspeedManager.llmUrl`).
 * Sync by design — mount sites must not await.
 */
export function resolvedHighspeedLlmUrl(family: HighspeedFamily): string | null {
  const base = snapshot?.bases[family];
  return base ? `${base.replace(/\/+$/u, "")}/v1/messages` : null;
}

/**
 * Remote zcode-builtin `providerRules[].config.builtinModelIds` for this
 * proxy's provider/plan (official account provider ids):
 *   zai / zai_cn(bigmodel) × coding-plan → account:{family}-individual-coding-plan
 *   zai / zai_cn(bigmodel) × start-plan  → account:{family}-start-plan
 * Returns null when no remote snapshot has resolved (caller falls back to the
 * pinned default list).
 */
export function resolvedProviderModelIds(
  provider: "zai" | "zai_cn" | "bigmodel",
  plan: "coding-plan" | "start-plan",
): string[] | null {
  const family = provider === "zai" ? "zai" : "bigmodel";
  const mode = plan === "start-plan" ? "start-plan" : "individual-coding-plan";
  const ids = snapshot?.providerModels[`account:${family}-${mode}`];
  return ids && ids.length > 0 ? [...ids] : null;
}

/**
 * Effective advertised model list: a remote zcode-builtin provider list
 * overrides the built-in default when the user did not pin `models:` in YAML
 * (`modelsExplicit === false`; legacy default-valued lists also count as
 * unpinned — see config/loader.ts). Explicit config lists always win.
 */
export function resolveEffectiveModelIds(config: {
  models: string[];
  modelsExplicit?: boolean;
  defaultModel: string;
  provider: "zai" | "zai_cn";
  plan: "coding-plan" | "start-plan";
}): string[] {
  if (config.modelsExplicit !== false) return config.models;
  const remote = resolvedProviderModelIds(config.provider, config.plan);
  if (!remote) return config.models;
  if (!remote.includes(config.defaultModel)) remote.push(config.defaultModel);
  return remote;
}
