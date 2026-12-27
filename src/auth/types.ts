/**
 * Credential and auth type definitions.
 * @see _reverse/NOTEPAD.md "How Credential is Used"
 */
import type { ProviderId } from "../provider/types.js";

/** A resolved credential ready to be injected into upstream requests. */
export interface Credential {
  /** The API key portion (e.g. Z.AI API key id, or Bigmodel API key). On the
   *  effective credential returned by AuthManager.getCredential() this is the
   *  short-lived project_access JWT minted for the request plane. */
  apiKey: string;
  /** Legacy `{apiKey}.{secret}` secret (pre-3.15.1 logins only; new logins use
   *  the project-access-token plane and leave this unset). */
  secret?: string;
  /** Which provider this credential is for. */
  provider: ProviderId;
  /** Unix timestamp (ms) when the credential expires. Present only for OAuth. */
  expiresAt?: number;
  /** Upstream account identifier (OAuth only); LLM metadata.user_id uses a device/session JSON blob. */
  userId?: string;
  /** JWT token for start-plan (zcode.z.ai). Present when login captured the ZCode plan token. */
  jwt?: string;
  /**
   * API key id (`api_keys/{id}` path segment) when it differs from the
   * effective `apiKey` (4.2.1 agent/configs `x-api-key-id`; also stored on new
   * logins before AuthManager swaps `apiKey` for the project_access JWT).
   */
  apiKeyId?: string;
  /**
   * Login token for the 3.15.1+ project-access-token plane (4.2.1
   * ProjectAccessTokenClient): getCustomerInfo + `…/api_keys/{id}/access_tokens`
   * mint the `project_access` JWT used as the request credential + signing
   * secret. zai: the business token from POST api.z.ai/api/auth/z/login;
   * zai_cn/bigmodel: the raw (or linked BigModel) OAuth access token. Absent
   * for API-key imports and pre-patch logins — those keep the legacy
   * `{apiKey}.{secret}` path (or bare apiKey) unchanged.
   */
  oauthAccessToken?: string;
}

/**
 * Convert a `Credential` to the string sent upstream.
 *
 * - Effective credential (AuthManager derived): the minted project_access JWT
 *   (3.15.1+/4.2.1 plane; `secret` is unset on the derived copy).
 * - Legacy credentials: `{apiKey}.{secret}` when a secret exists, otherwise
 *   bare `{apiKey}`.
 */
export function credentialString(cred: Credential): string {
  if (cred.secret) {
    return `${cred.apiKey}.${cred.secret}`;
  }
  return cred.apiKey;
}

/**
 * Coding-plan authorization token for the planes that carry the login token
 * rather than the request JWT — mirror of 4.2.1 host `resolveOfficialMcpCredentials`
 * (`c.accessToken`, i.e. zai business token / bigmodel OAuth token) and the
 * highspeed `codingPlanAuthorization` (`Wl`). Legacy stored credentials without
 * a login token fall back to `credentialString` (`apiKey[.secret]`, the
 * live-verified pre-4.2.1 value).
 */
export function codingPlanLoginToken(cred: Credential): string {
  const login = cred.oauthAccessToken?.trim();
  if (login) return login.replace(/^Bearer\s+/i, "");
  return credentialString(cred);
}

/**
 * API key id for the 4.2.1 agent/configs `x-api-key-id` header (official
 * `P2a` buildConfigHeaders passes `requestAuth.apiKeyId` only for
 * `zhipu-account` access). Explicit `apiKeyId` wins; legacy account
 * credentials (`{apiKeyId}.{secret}` stores / pre-4.2.1 OAuth credentials)
 * keep the key id in `apiKey`; API-key imports have neither and send no auth
 * header (official API-key provider configs omit it too).
 */
export function credentialApiKeyId(cred: Credential): string | undefined {
  const explicit = cred.apiKeyId?.trim();
  if (explicit) return explicit;
  if (cred.secret || cred.oauthAccessToken) return cred.apiKey?.trim() || undefined;
  return undefined;
}

/** Check whether a credential has expired. */
export function isExpired(cred: Credential, now: number = Date.now()): boolean {
  if (cred.expiresAt === undefined) return false;
  return now >= cred.expiresAt;
}
