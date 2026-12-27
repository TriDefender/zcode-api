/**
 * Tests for the 4.2.1 project-access-token plane (auth/project-token.ts).
 */
import { describe, it, expect, afterEach } from "bun:test";
import {
  resolveProjectAccessToken,
  resolveEffectiveCredential,
  __resetProjectTokenCacheForTests,
} from "./project-token.js";
import { AuthManager } from "./manager.js";
import type { Credential } from "./types.js";

function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

function makeProjectJwt(apiKeyId: string, expSeconds: number): string {
  return `${b64url({ alg: "HS256", typ: "JWT", sign_type: "SIGN" })}.${b64url({ token_use: "project_access", api_key: apiKeyId, exp: expSeconds })}.sig`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const NOW = 1_800_000_000_000;
const FUTURE_EXP_SECONDS = Math.floor(NOW / 1000) + 5 * 3600;
const PROJECT_JWT = makeProjectJwt("keyid", FUTURE_EXP_SECONDS);

interface MintCall {
  url: string;
  method: string;
  auth: string;
  body?: string;
}

function mintFetch(overrides: {
  info?: (call: MintCall) => Response;
  mint?: (call: MintCall) => Response;
} = {}, calls: MintCall[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const call: MintCall = {
      url,
      method: init?.method ?? "GET",
      auth: headers.get("authorization") ?? "",
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    };
    calls.push(call);
    if (url.endsWith("/api/biz/customer/getCustomerInfo")) {
      if (overrides.info) return overrides.info(call);
      return jsonResponse({
        code: 200,
        data: {
          organizations: [{
            organizationId: "org-1",
            organizationName: "默认机构",
            projects: [
              { projectId: "proj-team", projectName: "Team", projectType: "2" },
              { projectId: "proj-1", projectName: "默认项目", projectType: "1" },
            ],
          }],
        },
      });
    }
    if (url.includes("/api_keys/keyid/access_tokens")) {
      if (overrides.mint) return overrides.mint(call);
      return jsonResponse({
        code: 200,
        data: { enable: true, accessToken: PROJECT_JWT, tokenType: "Bearer", expiresIn: 18000, expiresAt: FUTURE_EXP_SECONDS },
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
}

const ZAI_CRED: Credential = { apiKey: "keyid", provider: "zai", oauthAccessToken: "bizTok" };
const ZAI_CN_CRED: Credential = { apiKey: "keyid", provider: "zai_cn", oauthAccessToken: "linkedBmTok" };

afterEach(() => {
  __resetProjectTokenCacheForTests();
});

describe("resolveProjectAccessToken", () => {
  it("zai: getCustomerInfo uses Bearer biz token; access_tokens posts clientType/clientVersion (4.2.1)", async () => {
    const calls: MintCall[] = [];
    const fetchImpl = mintFetch({}, calls);
    const token = await resolveProjectAccessToken(ZAI_CRED, { fetchImpl, now: () => NOW });
    expect(token).toBe(PROJECT_JWT);
    expect(calls.length).toBe(2);
    expect(calls[0]!.url).toBe("https://api.z.ai/api/biz/customer/getCustomerInfo");
    expect(calls[0]!.auth).toBe("Bearer bizTok");
    // projectType "2" filtered out → default project selected
    expect(calls[1]!.url).toBe("https://api.z.ai/api/biz/v1/organization/org-1/projects/proj-1/api_keys/keyid/access_tokens");
    expect(calls[1]!.auth).toBe("Bearer bizTok");
    expect(JSON.parse(calls[1]!.body ?? "{}")).toEqual({ clientType: "zcode", clientVersion: "4.2.1" });
  });

  it("bigmodel family: getCustomerInfo uses the bare token, access_tokens uses Bearer", async () => {
    const calls: MintCall[] = [];
    const fetchImpl = mintFetch({}, calls);
    const token = await resolveProjectAccessToken(ZAI_CN_CRED, { fetchImpl, now: () => NOW });
    expect(token).toBe(PROJECT_JWT);
    expect(calls[0]!.url).toBe("https://bigmodel.cn/api/biz/customer/getCustomerInfo");
    expect(calls[0]!.auth).toBe("linkedBmTok");
    expect(calls[1]!.url).toContain("https://bigmodel.cn/api/biz/v1/organization/org-1/projects/proj-1/api_keys/keyid/access_tokens");
    expect(calls[1]!.auth).toBe("Bearer linkedBmTok");
  });

  it("caches until the refresh lead and re-mints afterwards", async () => {
    const calls: MintCall[] = [];
    let now = NOW;
    const fetchImpl = mintFetch({}, calls);
    expect(await resolveProjectAccessToken(ZAI_CRED, { fetchImpl, now: () => now })).toBe(PROJECT_JWT);
    expect(calls.length).toBe(2);
    expect(await resolveProjectAccessToken(ZAI_CRED, { fetchImpl, now: () => now })).toBe(PROJECT_JWT);
    expect(calls.length).toBe(2);
    // expiresIn 18000s → refresh at exp - 120s
    now = NOW + 18_000_000 - 120_000 + 1;
    expect(await resolveProjectAccessToken(ZAI_CRED, { fetchImpl, now: () => now })).toBe(PROJECT_JWT);
    expect(calls.length).toBe(4);
  });

  it("negative-caches mint failures for 60s (one attempt per window) and recovers after", async () => {
    const calls: MintCall[] = [];
    let now = NOW;
    let fail = true;
    const fetchImpl = mintFetch({
      mint: () => (fail ? jsonResponse({ code: 404 }) : jsonResponse({ code: 200, data: { enable: true, accessToken: PROJECT_JWT, expiresIn: 18000 } })),
    }, calls);
    expect(await resolveProjectAccessToken(ZAI_CRED, { fetchImpl, now: () => now })).toBeNull();
    expect(await resolveProjectAccessToken(ZAI_CRED, { fetchImpl, now: () => now })).toBeNull();
    expect(calls.length).toBe(2); // info + one mint attempt
    fail = false;
    now += 60_001;
    expect(await resolveProjectAccessToken(ZAI_CRED, { fetchImpl, now: () => now })).toBe(PROJECT_JWT);
  });

  it("enable=false or a missing accessToken fails closed to null", async () => {
    const disabled = mintFetch({ mint: () => jsonResponse({ code: 200, data: { enable: false } }) });
    expect(await resolveProjectAccessToken(ZAI_CRED, { fetchImpl: disabled, now: () => NOW })).toBeNull();
    __resetProjectTokenCacheForTests();
    const missing = mintFetch({ mint: () => jsonResponse({ code: 200, data: { enable: true } }) });
    expect(await resolveProjectAccessToken(ZAI_CRED, { fetchImpl: missing, now: () => NOW })).toBeNull();
  });

  it("returns null without a login token (legacy credentials never hit the network)", async () => {
    let fetches = 0;
    const fetchImpl = (async () => { fetches++; return new Response("no"); }) as unknown as typeof fetch;
    expect(await resolveProjectAccessToken({ apiKey: "keyid", provider: "zai" }, { fetchImpl })).toBeNull();
    expect(fetches).toBe(0);
  });
});

describe("resolveEffectiveCredential", () => {
  it("swaps apiKey to the project JWT, drops legacy secret, keeps the login token", async () => {
    const fetchImpl = mintFetch();
    const cred: Credential = { apiKey: "keyid", secret: "legacySecret", provider: "zai", oauthAccessToken: "bizTok", userId: "u1" };
    const effective = await resolveEffectiveCredential(cred, { fetchImpl, now: () => NOW });
    expect(effective.apiKey).toBe(PROJECT_JWT);
    expect(effective.secret).toBeUndefined();
    expect(effective.oauthAccessToken).toBe("bizTok");
    expect(effective.userId).toBe("u1");
  });

  it("falls back to the stored credential when the mint fails", async () => {
    const fetchImpl = mintFetch({ mint: () => jsonResponse({ code: 404 }) });
    const cred: Credential = { apiKey: "keyid", secret: "legacySecret", provider: "zai", oauthAccessToken: "bizTok" };
    const effective = await resolveEffectiveCredential(cred, { fetchImpl, now: () => NOW });
    expect(effective).toEqual(cred);
  });
});

describe("AuthManager project-token derivation", () => {
  it("getCredential returns the derived JWT credential for a login-token credential", async () => {
    const mgr = new AuthManager({ fetchImpl: mintFetch(), now: () => NOW });
    mgr.setOAuthCredential({ apiKey: "keyid", provider: "zai", oauthAccessToken: "bizTok", jwt: "zcodeJwt" });
    const cred = await mgr.getCredential();
    expect(cred.apiKey).toBe(PROJECT_JWT);
    expect(cred.secret).toBeUndefined();
    expect(cred.jwt).toBe("zcodeJwt");
  });

  it("getCredential keeps legacy credentials unchanged (no login token → no mint)", async () => {
    let fetches = 0;
    const fetchImpl = (async () => { fetches++; return new Response("no"); }) as unknown as typeof fetch;
    const mgr = new AuthManager({ fetchImpl });
    mgr.setOAuthCredential({ apiKey: "oa", secret: "sc", provider: "zai" });
    const cred = await mgr.getCredential();
    expect(cred.apiKey).toBe("oa");
    expect(cred.secret).toBe("sc");
    expect(fetches).toBe(0);
  });
});
