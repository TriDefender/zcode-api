/**
 * Project-access-token plane — mirror of ZCode 4.2.1's ProjectAccessTokenClient
 * (`_reverse/app/out/host/chunk-YNR7T4V4.js` ~@917k) + ProjectAccessTokenCache.
 *
 * 3.15.1 dropped `api_keys/copy` + `secretKey` and moved BOTH coding-plan
 * families to short-lived `project_access` HS256 JWTs minted from the stored
 * login token:
 *   GET  {host}/api/biz/customer/getCustomerInfo
 *        zai: Authorization `Bearer <loginToken>`; bigmodel family: bare token
 *   POST {host}/api/biz/v1/organization/{org}/projects/{proj}/api_keys/{apiKeyId}/access_tokens
 *        Authorization: `Bearer <loginToken>`  body {clientType:"zcode", clientVersion}
 *        → data.{enable,accessToken,tokenType,expiresIn,expiresAt}
 * The JWT is the coding-plan request credential (`x-api-key` + Bearer) and the
 * V4 signing credential (`accessToken` handshake form, api_key claim = apiKeyId).
 *
 * The proxy stores the login token in `Credential.oauthAccessToken` (zai: the
 * business token from POST api.z.ai/api/auth/z/login; bigmodel/zai_cn: the raw
 * or linked BigModel OAuth token) and derives the live JWT in
 * AuthManager.getCredential(). Fail-open: any mint failure returns the stored
 * credential unchanged (legacy `{apiKey}.{secret}` credentials keep working;
 * new logins store the apiKeyId instead of a secret).
 *
 * @see _reverse/NOTEPAD.md "4.2.1 增补"
 */
import type { Credential } from "./types.js";
import type { FetchFn } from "./oauth.js";
import type { ProviderId } from "../provider/types.js";
import { DEFAULT_APP_VERSION } from "../config/loader.js";

export interface ProjectTokenDeps {
  fetchImpl?: FetchFn;
  now?: () => number;
  appVersion?: string;
}

const MINT_TIMEOUT_MS = 15_000;
/** Negative cache after a failed mint (mirrors the old client-signing cooldown). */
const MINT_FAILURE_COOLDOWN_MS = 60_000;
/** Refresh lead before JWT expiry (official cache: expiresAt - 120s - jitter). */
const REFRESH_LEAD_MS = 120_000;
const DEFAULT_TTL_MS = 60 * 60_000;

interface CachedToken {
  token: string;
  expMs: number;
  refreshAtMs: number;
}

const cache = new Map<string, CachedToken>();
const inflight = new Map<string, Promise<CachedToken | null>>();
const negativeUntil = new Map<string, number>();

interface MintTarget {
  host: string;
  /** getCustomerInfo auth: zai sends `Bearer <token>`, bigmodel family sends the bare token. */
  customerInfoAuth: (token: string) => string;
}

function mintTarget(provider: ProviderId): MintTarget | null {
  if (provider === "zai") {
    // Deliberate deviation from the 4.2.1 host literal (`Authorization: bare`
    // even for zai getCustomerInfo): the zai login has always sent
    // `Bearer <bizToken>` and issue #88's trace proves org/project resolution
    // passes with it, so keep the live-verified form.
    return { host: "https://api.z.ai", customerInfoAuth: (t) => `Bearer ${t}` };
  }
  if (provider === "zai_cn" || provider === "bigmodel") {
    return { host: "https://bigmodel.cn", customerInfoAuth: (t) => t };
  }
  return null;
}

function isBizOkEnvelope(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const record = body as Record<string, unknown>;
  if (record.success === false) return false;
  const code = record.code ?? record.status;
  if (code == null) return "data" in record;
  return code === 0 || code === 200 || code === "0" || code === "200";
}

function pickDefaultProject(data: unknown): { orgId: string; projectId: string } | null {
  const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const orgs = Array.isArray(record.organizations)
    ? (record.organizations as Array<Record<string, unknown>>)
    : Array.isArray(record.orgs)
      ? (record.orgs as Array<Record<string, unknown>>)
      : [];
  const usable = orgs
    .map((org) => {
      const projects = Array.isArray(org?.projects) ? (org.projects as Array<Record<string, unknown>>) : [];
      // 4.2.1 runtime selection filters projectType "2" out (team-only projects).
      const filtered = projects.filter((p) => String(p?.projectType ?? "").trim() !== "2");
      return { org, projects: filtered };
    })
    .filter(({ org, projects }) => {
      const id = org.organizationId ?? org.id ?? org.orgId;
      return typeof id === "string" && id.length > 0 && projects.length > 0;
    });
  const pickedOrg =
    usable.find(({ org }) => String(org.organizationName ?? org.name ?? "").includes("默认机构")) ?? usable[0];
  if (!pickedOrg) return null;
  const orgId = pickedOrg.org.organizationId ?? pickedOrg.org.id ?? pickedOrg.org.orgId;
  const project =
    pickedOrg.projects.find((p) => String(p.projectName ?? p.name ?? "").includes("默认项目")) ?? pickedOrg.projects[0];
  const projectId = project?.projectId ?? project?.id;
  if (typeof orgId !== "string" || !orgId || typeof projectId !== "string" || !projectId) return null;
  return { orgId, projectId };
}

function jwtExpMs(token: string): number | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
    ) as { exp?: unknown };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) return payload.exp * 1000;
  } catch {
    /* not a decodable JWT — caller falls back to DEFAULT_TTL_MS */
  }
  return undefined;
}

async function fetchJson(
  fetchImpl: FetchFn,
  url: string,
  init: RequestInit,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MINT_TIMEOUT_MS);
  try {
    const resp = await fetchImpl(url, { ...init, redirect: "manual", signal: controller.signal });
    let body: unknown = null;
    try {
      body = await resp.json();
    } catch {
      body = null;
    }
    return { ok: resp.ok, status: resp.status, body };
  } finally {
    clearTimeout(timer);
  }
}

async function mintToken(
  target: MintTarget,
  bareLoginToken: string,
  apiKeyId: string,
  deps: ProjectTokenDeps,
): Promise<CachedToken | null> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const appVersion = deps.appVersion ?? DEFAULT_APP_VERSION;

  const info = await fetchJson(fetchImpl, `${target.host}/api/biz/customer/getCustomerInfo`, {
    method: "GET",
    headers: { Authorization: target.customerInfoAuth(bareLoginToken), "Content-Type": "application/json" },
  });
  if (!info.ok || !isBizOkEnvelope(info.body)) return null;
  const infoRecord = info.body as Record<string, unknown>;
  const loc = pickDefaultProject(infoRecord.data ?? infoRecord);
  if (!loc) return null;

  const url =
    `${target.host}/api/biz/v1/organization/${encodeURIComponent(loc.orgId)}` +
    `/projects/${encodeURIComponent(loc.projectId)}` +
    `/api_keys/${encodeURIComponent(apiKeyId)}/access_tokens`;
  const minted = await fetchJson(fetchImpl, url, {
    method: "POST",
    headers: { Authorization: `Bearer ${bareLoginToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ clientType: "zcode", clientVersion: appVersion }),
  });
  if (!minted.ok || !isBizOkEnvelope(minted.body)) return null;
  const mintedRecord = minted.body as Record<string, unknown>;
  const data = mintedRecord.data;
  if (!data || typeof data !== "object") return null;
  const tokenData = data as Record<string, unknown>;
  if (tokenData.enable === false) return null;
  const token = tokenData.accessToken;
  if (typeof token !== "string" || !token.trim()) return null;
  const trimmed = token.trim();

  let expMs: number | undefined;
  if (typeof tokenData.expiresIn === "number" && Number.isFinite(tokenData.expiresIn) && tokenData.expiresIn > 0) {
    expMs = now() + tokenData.expiresIn * 1000;
  }
  if (expMs === undefined) expMs = jwtExpMs(trimmed);
  if (expMs === undefined || expMs <= now()) expMs = now() + DEFAULT_TTL_MS;
  const refreshAtMs = Math.max(now(), expMs - Math.min(REFRESH_LEAD_MS, Math.max(0, expMs - now())));
  return { token: trimmed, expMs, refreshAtMs };
}

/**
 * Resolve the current project-access JWT for a credential, or null when the
 * credential carries no login token (legacy store / API-key import) or the
 * mint fails. Tokens are cached until (expiry - refresh lead); failures are
 * negative-cached for MINT_FAILURE_COOLDOWN_MS.
 */
export async function resolveProjectAccessToken(
  cred: Credential,
  deps: ProjectTokenDeps = {},
): Promise<string | null> {
  const target = mintTarget(cred.provider);
  const loginToken = cred.oauthAccessToken?.trim();
  const apiKeyId = cred.apiKey?.trim();
  if (!target || !loginToken || !apiKeyId) return null;
  const bare = loginToken.replace(/^Bearer\s+/i, "").trim();
  if (!bare) return null;

  const now = deps.now ?? Date.now;
  const key = `${target.host}\n${cred.provider}\n${bare}\n${apiKeyId}`;
  const cached = cache.get(key);
  if (cached && now() < Math.min(cached.refreshAtMs, cached.expMs)) return cached.token;
  if (now() < (negativeUntil.get(key) ?? 0)) return null;
  const pending = inflight.get(key);
  if (pending) return (await pending)?.token ?? null;

  const promise = mintToken(target, bare, apiKeyId, deps)
    .then((value) => {
      if (value) {
        cache.set(key, value);
        negativeUntil.delete(key);
      } else {
        negativeUntil.set(key, now() + MINT_FAILURE_COOLDOWN_MS);
      }
      return value;
    })
    .catch(() => {
      negativeUntil.set(key, now() + MINT_FAILURE_COOLDOWN_MS);
      return null;
    })
    .finally(() => {
      if (inflight.get(key) === promise) inflight.delete(key);
    });
  inflight.set(key, promise);
  return (await promise)?.token ?? null;
}

/**
 * Credential -> effective coding-plan credential: when a project-access JWT
 * can be minted, `apiKey` becomes the JWT and the legacy `secret` is dropped
 * (`credentialString` then yields the raw JWT; client-signing parses it into
 * the accessToken handshake form). Mint failure returns the credential as-is.
 */
export async function resolveEffectiveCredential(
  cred: Credential,
  deps: ProjectTokenDeps = {},
): Promise<Credential> {
  const token = await resolveProjectAccessToken(cred, deps);
  if (!token) return cred;
  const effective: Credential = { ...cred, apiKey: token };
  if (!effective.apiKeyId) effective.apiKeyId = cred.apiKey;
  delete effective.secret;
  return effective;
}

/** Test seam: drop cached project tokens / failure cooldowns. */
export function __resetProjectTokenCacheForTests(): void {
  cache.clear();
  inflight.clear();
  negativeUntil.clear();
}
