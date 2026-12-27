import type { Credential } from "./types.js";
import type { ProviderId } from "../provider/types.js";
import type { FetchFn } from "./oauth.js";
import { DEFAULT_APP_VERSION } from "../config/loader.js";

const ZAI_API_KEY_NAME = "zcode-api-key";
const DEFAULT_ORG_MARKER = "\u9ED8\u8BA4\u673A\u6784"; // 默认机构
const DEFAULT_PROJECT_MARKER = "\u9ED8\u8BA4\u9879\u76EE"; // 默认项目

async function requestBizApi(
  fetchImpl: FetchFn,
  url: string,
  authorization: string,
  init?: RequestInit,
): Promise<any> {
  const resp = await fetchImpl(url, {
    ...init,
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!resp.ok) {
    throw new Error(`Biz API ${url} failed: ${resp.status}`);
  }
  const body = await resp.json();
  const code = body.code ?? body.status;
  if (code != null && code !== 0 && code !== 200 && code !== "0" && code !== "200") {
    throw new Error(body.msg ?? `Biz API error ${code}`);
  }
  return body.data ?? body;
}

export class KeyResolver {
  constructor(private fetchImpl: FetchFn = fetch) {}

  async resolveZaiBizToken(accessToken: string): Promise<string> {
    const resp = await this.fetchImpl("https://api.z.ai/api/auth/z/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: accessToken }),
    });
    if (!resp.ok) {
      throw new Error(`z/login failed: ${resp.status}`);
    }
    const data = await resp.json();
    const token = data.access_token ?? data.accessToken ?? data.data?.access_token;
    // Shape guard: silently returning undefined used to store a bogus
    // credential that surfaced only as cryptic upstream 401s.
    if (typeof token !== "string" || token.length === 0) {
      throw new Error("z/login returned unexpected shape: access_token missing or empty");
    }
    return token;
  }

  async resolveCustomerInfo(
    host: string,
    authorization: string,
  ): Promise<{ orgId: string; projectId: string }> {
    const data = await requestBizApi(
      this.fetchImpl,
      `${host}/api/biz/customer/getCustomerInfo`,
      authorization,
      { method: "GET" },
    );

    const orgs: any[] = data.organizations ?? data.orgs ?? [];
    if (!Array.isArray(orgs) || orgs.length === 0) {
      throw new Error("No organizations found");
    }
    const org = orgs.find((o) =>
      (o.organizationName ?? o.name ?? "").includes(DEFAULT_ORG_MARKER),
    ) ?? orgs[0];
    const orgId = org.organizationId ?? org.id ?? org.orgId;

    const projects: any[] = org.projects ?? [];
    if (!Array.isArray(projects) || projects.length === 0) {
      throw new Error("No projects found in default organization");
    }
    const project = projects.find((p) =>
      (p.projectName ?? p.name ?? "").includes(DEFAULT_PROJECT_MARKER),
    ) ?? projects[0];
    const projectId = project.projectId ?? project.id;

    return { orgId, projectId };
  }

  async findOrCreateApiKey(
    host: string,
    authorization: string,
    orgId: string,
    projectId: string,
  ): Promise<{ apiKey: string }> {
    const listUrl = `${host}/api/biz/v1/organization/${orgId}/projects/${projectId}/api_keys`;

    let existing: any[] = [];
    try {
      existing = await requestBizApi(this.fetchImpl, listUrl, authorization, { method: "GET" }) ?? [];
    } catch { /* ignore — will create */ }

    if (Array.isArray(existing)) {
      const found = existing.find((k: any) => k.name === ZAI_API_KEY_NAME);
      // Reuse the listed key only when it has a usable shape; a malformed
      // entry falls through to the create path instead of poisoning the
      // stored credential.
      if (found && typeof found.apiKey === "string" && found.apiKey.length > 0) {
        return { apiKey: found.apiKey };
      }
    }

    const created = await requestBizApi(this.fetchImpl, listUrl, authorization, {
      method: "POST",
      // 4.2.1 ProjectAccessTokenClient create body carries usageScene (CODING_PLAN = 1).
      body: JSON.stringify({ name: ZAI_API_KEY_NAME, usageScene: 1 }),
    });
    // Shape guard (CL-06): an upstream response drift (renamed/nested field)
    // must fail the login with a clear error — not store the string
    // "undefined" and 401 on every later request.
    if (typeof created?.apiKey !== "string" || created.apiKey.length === 0) {
      throw new Error("API key creation returned unexpected shape: apiKey missing or empty");
    }
    return { apiKey: created.apiKey };
  }

  /**
   * 3.15.1+ project-access-token plane (4.2.1 ProjectAccessTokenClient):
   * `POST …/api_keys/{apiKeyId}/access_tokens` (Bearer login token) mints a
   * short-lived `project_access` HS256 JWT. `api_keys/copy` + secretKey are
   * gone from the official client (0 references since 3.15.1) — the login
   * flow validates the key by minting here, and the runtime re-mints with the
   * same endpoint (auth/project-token.ts).
   */
  async mintProjectAccessToken(
    host: string,
    authorization: string,
    orgId: string,
    projectId: string,
    apiKeyId: string,
    appVersion: string = DEFAULT_APP_VERSION,
  ): Promise<{ accessToken: string; expiresIn?: number }> {
    const url =
      `${host}/api/biz/v1/organization/${encodeURIComponent(orgId)}` +
      `/projects/${encodeURIComponent(projectId)}` +
      `/api_keys/${encodeURIComponent(apiKeyId)}/access_tokens`;
    const data = await requestBizApi(this.fetchImpl, url, authorization, {
      method: "POST",
      body: JSON.stringify({ clientType: "zcode", clientVersion: appVersion }),
    });
    if (data?.enable === false) {
      throw new Error("project access token disabled (access_tokens enable=false)");
    }
    const accessToken = data?.accessToken;
    if (typeof accessToken !== "string" || !accessToken.trim()) {
      throw new Error("access_tokens returned unexpected shape: accessToken missing or empty");
    }
    return {
      accessToken: accessToken.trim(),
      ...(typeof data?.expiresIn === "number" ? { expiresIn: data.expiresIn } : {}),
    };
  }

  async resolveCodingPlanCredential(
    accessToken: string,
    provider: ProviderId,
    userId?: string,
    /** Zai-family poll payload `data.bigmodel` — REQUIRED for zai_cn. */
    linkedBigModel?: { customerId: string; accessToken: string },
  ): Promise<Credential> {
    if (provider === "zai") {
      const bizToken = await this.resolveZaiBizToken(accessToken);
      const host = "https://api.z.ai";
      const authorization = `Bearer ${bizToken}`;

      const { orgId, projectId } = await this.resolveCustomerInfo(host, authorization);
      const { apiKey } = await this.findOrCreateApiKey(host, authorization, orgId, projectId);
      // 4.2.1 login (loginZCodeCli → resolveCodingPlanMaterial) validates the
      // key by minting a project_access JWT; the login token (bizToken) is
      // stored so the runtime can re-mint (fresh 5h JWT) per request plane.
      await this.mintProjectAccessToken(host, authorization, orgId, projectId, apiKey);

      // The credential keeps the login flavor — the family folding happens per
      // consumer (credentialFamily in providers.ts: zai_cn → bigmodel).
      return { apiKey, apiKeyId: apiKey, provider, userId, oauthAccessToken: bizToken };
    }

    // zai_cn AND bigmodel walk the bigmodel chain: the raw OAuth token is the
    // Authorization itself against bigmodel.cn. For zai_cn the raw token is
    // NOT the zai-side accessToken (live 2026-11-14: bigmodel.cn rejects it
    // with "令牌已过期或验证不正确") but the LINKED BigModel credential from
    // the poll payload `data.bigmodel` — mirror of host materialFromSnapshot:
    // bigmodel-family `accessToken = linkedBigModel.accessToken` (the Z.ai CN
    // account is linked to the user's BigModel account; the poll returns both
    // tokens). Live-verified: a zai_cn login surfaces the user's BigModel
    // subscription (resolveStartPlanFamilyFromOAuthProvider: zai_cn → bigmodel).
    const rawToken = provider === "zai_cn" ? linkedBigModel?.accessToken : accessToken;
    if (provider === "zai_cn" && !rawToken) {
      throw new Error(
        "zai_cn login: no linked BigModel credential in the poll response (data.bigmodel missing) — " +
        "this CN account is not linked to a BigModel account; use the zai or bigmodel login instead",
      );
    }
    const host = "https://bigmodel.cn";
    const authorization = rawToken as string;

    const { orgId, projectId } = await this.resolveCustomerInfo(host, authorization);
    const { apiKey } = await this.findOrCreateApiKey(host, authorization, orgId, projectId);
    // Same 4.2.1 validation mint as zai (official login calls
    // resolveCodingPlanMaterial for the bigmodel family too); access_tokens
    // always takes Bearer auth even though getCustomerInfo/api_keys use the
    // bare token on bigmodel.cn.
    await this.mintProjectAccessToken(host, `Bearer ${authorization}`, orgId, projectId, apiKey);

    // 3.15.1 project-access-token plane: the raw/linked token rides along so
    // AuthManager can mint the request JWT (`…/access_tokens`) at runtime.
    return { apiKey, apiKeyId: apiKey, provider, userId, oauthAccessToken: rawToken };
  }
}
