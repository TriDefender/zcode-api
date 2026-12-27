/**
 * Tests for coding plan key resolver.
 */
import { describe, it, expect } from "bun:test";
import { KeyResolver } from "./resolver.js";

function bizResponse(data: unknown): Response {
  return new Response(JSON.stringify({ code: 0, data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function mockFetch(
  responses: Record<string, (body?: string, authorization?: string, url?: string) => Response>,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const body = init?.body as string | undefined;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const authorization = headers.authorization ?? headers.Authorization;
    for (const [pattern, handler] of Object.entries(responses)) {
      if (url.includes(pattern)) return handler(body, authorization, url);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

describe("KeyResolver", () => {
  it("resolveZaiBizToken THROWS on shape drift (access_token missing) instead of returning undefined (CL-06)", async () => {
    const fetchImpl = mockFetch({
      "/auth/z/login": () => new Response(JSON.stringify({ renamed_token: "biz_token_123" }), {
        status: 200, headers: { "content-type": "application/json" },
      }),
    });
    const resolver = new KeyResolver(fetchImpl);
    await expect(resolver.resolveZaiBizToken("access_abc")).rejects.toThrow(/unexpected shape/);
  });

  it("resolveZaiBizToken exchanges access token for biz token", async () => {
    const fetchImpl = mockFetch({
      "/auth/z/login": () => new Response(JSON.stringify({
        access_token: "biz_token_123",
      }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    const resolver = new KeyResolver(fetchImpl);
    const bizToken = await resolver.resolveZaiBizToken("access_abc");
    expect(bizToken).toBe("biz_token_123");
  });

  it("resolveCustomerInfo picks default org using bundle field names", async () => {
    const fetchImpl = mockFetch({
      "getCustomerInfo": () => bizResponse({
        organizations: [
          { organizationId: "org1", organizationName: "Some Org", projects: [] },
          { organizationId: "org2", organizationName: "默认机构", projects: [
            { projectId: "proj1", projectName: "默认项目" },
            { projectId: "proj2", projectName: "Other" },
          ]},
        ],
      }),
    });
    const resolver = new KeyResolver(fetchImpl);
    const { orgId, projectId } = await resolver.resolveCustomerInfo("https://api.z.ai", "Bearer tok");
    expect(orgId).toBe("org2");
    expect(projectId).toBe("proj1");
  });

  it("resolveCustomerInfo falls back to first org when no default", async () => {
    const fetchImpl = mockFetch({
      "getCustomerInfo": () => bizResponse({
        organizations: [
          { organizationId: "orgA", organizationName: "Org A", projects: [{ projectId: "projA", projectName: "Proj A" }] },
        ],
      }),
    });
    const resolver = new KeyResolver(fetchImpl);
    const { orgId, projectId } = await resolver.resolveCustomerInfo("https://api.z.ai", "Bearer tok");
    expect(orgId).toBe("orgA");
    expect(projectId).toBe("projA");
  });

  it("resolveCustomerInfo throws when no orgs", async () => {
    const fetchImpl = mockFetch({
      "getCustomerInfo": () => bizResponse({ organizations: [] }),
    });
    const resolver = new KeyResolver(fetchImpl);
    expect(resolver.resolveCustomerInfo("https://api.z.ai", "Bearer tok")).rejects.toThrow(/No organizations/);
  });

  it("findOrCreateApiKey finds existing key named zcode-api-key", async () => {
    const fetchImpl = mockFetch({
      "api_keys": () => bizResponse([
        { name: "other-key", apiKey: "xxx" },
        { name: "zcode-api-key", apiKey: "existingApiKey" },
      ]),
    });
    const resolver = new KeyResolver(fetchImpl);
    const result = await resolver.findOrCreateApiKey("https://api.z.ai", "Bearer tok", "org1", "proj1");
    expect(result.apiKey).toBe("existingApiKey");
  });

  it("findOrCreateApiKey creates new key when not found (4.2.1 body carries usageScene=1)", async () => {
    const createdBodies: Record<string, unknown>[] = [];
    const fetchImpl = mockFetch({
      "api_keys": (body) => {
        if (body) {
          createdBodies.push(JSON.parse(body) as Record<string, unknown>);
          return bizResponse({ apiKey: "newApiKey123" });
        }
        return bizResponse([]);
      },
    });
    const resolver = new KeyResolver(fetchImpl);
    const result = await resolver.findOrCreateApiKey("https://api.z.ai", "Bearer tok", "org1", "proj1");
    expect(createdBodies[0]).toEqual({ name: "zcode-api-key", usageScene: 1 });
    expect(result.apiKey).toBe("newApiKey123");
  });

  it("findOrCreateApiKey THROWS when the create response loses apiKey (shape drift, CL-06)", async () => {
    const fetchImpl = mockFetch({
      "api_keys": (body) => {
        if (body) return bizResponse({ key: "renamed-field" }); // drift: apiKey → key
        return bizResponse([]);
      },
    });
    const resolver = new KeyResolver(fetchImpl);
    await expect(resolver.findOrCreateApiKey("https://api.z.ai", "Bearer tok", "org1", "proj1"))
      .rejects.toThrow(/unexpected shape/);
  });

  it("findOrCreateApiKey falls through to create when the listed key entry is malformed (CL-06)", async () => {
    let created = false;
    const fetchImpl = mockFetch({
      "api_keys": (body) => {
        if (body) {
          created = true;
          return bizResponse({ apiKey: "freshlyCreated" });
        }
        return bizResponse([{ name: "zcode-api-key", apiKey: "" }]);
      },
    });
    const resolver = new KeyResolver(fetchImpl);
    const result = await resolver.findOrCreateApiKey("https://api.z.ai", "Bearer tok", "org1", "proj1");
    expect(created).toBe(true);
    expect(result.apiKey).toBe("freshlyCreated");
  });

  it("resolveCodingPlanCredential zai mints a project_access JWT (no api_keys/copy; login token rides along)", async () => {
    const calls: { copy: number; accessTokensAuth: string[]; accessTokensBody: Record<string, unknown>[]; accessTokensUrl: string[] } = {
      copy: 0, accessTokensAuth: [], accessTokensBody: [], accessTokensUrl: [],
    };
    const fetchImpl = mockFetch({
      "/auth/z/login": () => new Response(JSON.stringify({ access_token: "bizTok" }), {
        status: 200, headers: { "content-type": "application/json" },
      }),
      "getCustomerInfo": () => bizResponse({
        organizations: [{ organizationId: "o1", organizationName: "默认机构", projects: [{ projectId: "p1", projectName: "默认项目" }] }],
      }),
      // Negative-suppression trap: the removed 3.12.3 api_keys/copy endpoint must never be hit.
      "api_keys/copy": () => { calls.copy += 1; return new Response("gone", { status: 404 }); },
      "access_tokens": (_body, auth, url) => {
        calls.accessTokensAuth.push(auth ?? "");
        calls.accessTokensUrl.push(url ?? "");
        calls.accessTokensBody.push(JSON.parse(_body ?? "{}") as Record<string, unknown>);
        return bizResponse({ enable: true, accessToken: "project.jwt.token", tokenType: "Bearer", expiresIn: 18000, expiresAt: 123 });
      },
      "api_keys": (body) => {
        if (body) return bizResponse({ apiKey: "myApiKey" });
        return bizResponse([]);
      },
    });
    const resolver = new KeyResolver(fetchImpl);
    const cred = await resolver.resolveCodingPlanCredential("accessTok", "zai");
    expect(calls.copy).toBe(0);
    expect(calls.accessTokensUrl[0]).toContain("/organization/o1/projects/p1/api_keys/myApiKey/access_tokens");
    expect(calls.accessTokensAuth[0]).toBe("Bearer bizTok");
    expect(calls.accessTokensBody[0]).toEqual({ clientType: "zcode", clientVersion: "4.2.1" });
    expect(cred.apiKey).toBe("myApiKey");
    expect(cred.provider).toBe("zai");
    // 4.2.1 saveZaiLoginCredentials stores the z/login business token; runtime re-mints from it.
    expect(cred.oauthAccessToken).toBe("bizTok");
    expect(cred.secret).toBeUndefined();
  });

  it("resolveCodingPlanCredential zai fails when access_tokens returns no accessToken or enable=false", async () => {
    const mk = (data: unknown) => mockFetch({
      "/auth/z/login": () => new Response(JSON.stringify({ access_token: "bizTok" }), { status: 200 }),
      "getCustomerInfo": () => bizResponse({
        organizations: [{ organizationId: "o1", organizationName: "默认机构", projects: [{ projectId: "p1", projectName: "默认项目" }] }],
      }),
      "access_tokens": () => bizResponse(data),
      "api_keys": (body) => (body ? bizResponse({ apiKey: "myApiKey" }) : bizResponse([])),
    });
    await expect(new KeyResolver(mk({})).resolveCodingPlanCredential("accessTok", "zai"))
      .rejects.toThrow(/accessToken missing or empty/);
    await expect(new KeyResolver(mk({ enable: false })).resolveCodingPlanCredential("accessTok", "zai"))
      .rejects.toThrow(/enable=false/);
  });

  it("resolveCodingPlanCredential zai_cn uses the LINKED bigmodel token on bigmodel.cn (zai-side token never sent) and keeps the flavor", async () => {
    let zLoginCalls = 0;
    let bigmodelHostSeen = false;
    let copyCalls = 0;
    let mintAuth = "";
    let mintUrl = "";
    const fetchImpl = mockFetch({
      "/auth/z/login": () => {
        zLoginCalls += 1;
        return new Response(JSON.stringify({ access_token: "bizTok" }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      },
      "getCustomerInfo": (_body, auth, url) => {
        // The bigmodel-family credential is the poll payload's LINKED
        // data.bigmodel token (host materialFromSnapshot:
        // `accessToken = linkedBigModel.accessToken`) — live 2026-11-14: the
        // zai-side accessToken is rejected by bigmodel.cn ("令牌已过期或验证不正确").
        if (!(url ?? "").includes("bigmodel.cn")) return new Response("wrong host", { status: 404 });
        bigmodelHostSeen = true;
        if (auth !== "linked_bm_token") return new Response("unauthorized", { status: 401 });
        return bizResponse({
          organizations: [{ organizationId: "o1", organizationName: "默认机构", projects: [{ projectId: "p1", projectName: "默认项目" }] }],
        });
      },
      "api_keys/copy": () => { copyCalls += 1; return bizResponse({ secretKey: "mySecret" }); },
      "access_tokens": (_body, auth, url) => {
        mintAuth = auth ?? "";
        mintUrl = url ?? "";
        return bizResponse({ enable: true, accessToken: "project.jwt.token", tokenType: "Bearer", expiresIn: 18000 });
      },
      "api_keys": (body) => {
        if (body) return bizResponse({ apiKey: "myApiKey" });
        return bizResponse([]);
      },
    });
    const resolver = new KeyResolver(fetchImpl);
    const cred = await resolver.resolveCodingPlanCredential("zai_side_token", "zai_cn", undefined, {
      customerId: "bm_customer_1",
      accessToken: "linked_bm_token",
    });
    // Mirror of the host adapter: NO z/login exchange for the CN flavor.
    expect(zLoginCalls).toBe(0);
    expect(bigmodelHostSeen).toBe(true);
    expect(copyCalls).toBe(0);
    // access_tokens always uses Bearer even on bigmodel (getCustomerInfo used the bare token).
    expect(mintAuth).toBe("Bearer linked_bm_token");
    expect(mintUrl).toContain("https://bigmodel.cn/api/biz/v1/organization/o1/projects/p1/api_keys/myApiKey/access_tokens");
    expect(cred.apiKey).toBe("myApiKey");
    expect(cred.secret).toBeUndefined();
    // The credential keeps its flavor; consumers fold zai_cn into the bigmodel family.
    expect(cred.provider).toBe("zai_cn");
    // The LINKED token rides along so AuthManager can mint the runtime request JWT.
    expect(cred.oauthAccessToken).toBe("linked_bm_token");
  });

  it("resolveCodingPlanCredential zai_cn without a linked bigmodel credential fails with a clear message", async () => {
    const fetchImpl = mockFetch({});
    const resolver = new KeyResolver(fetchImpl);
    await expect(resolver.resolveCodingPlanCredential("zai_side_token", "zai_cn"))
      .rejects.toThrow(/no linked BigModel credential/);
  });

  it("resolveCodingPlanCredential bigmodel mints via access_tokens and returns the apiKeyId (no copy/secret)", async () => {
    let copyCalls = 0;
    let mintAuth = "";
    const fetchImpl = mockFetch({
      "getCustomerInfo": (_body, auth) => {
        if (auth !== "accessTok") return new Response("unauthorized", { status: 401 });
        return bizResponse({
          organizations: [{ organizationId: "o1", organizationName: "默认机构", projects: [{ projectId: "p1", projectName: "默认项目" }] }],
        });
      },
      "api_keys/copy": () => { copyCalls += 1; return bizResponse({}); },
      "access_tokens": (_body, auth) => {
        mintAuth = auth ?? "";
        return bizResponse({ enable: true, accessToken: "project.jwt.token", tokenType: "Bearer", expiresIn: 18000 });
      },
      "api_keys": (body) => {
        if (body) return bizResponse({ apiKey: "bmKey" });
        return bizResponse([]);
      },
    });
    const resolver = new KeyResolver(fetchImpl);
    const cred = await resolver.resolveCodingPlanCredential("accessTok", "bigmodel");
    expect(copyCalls).toBe(0);
    expect(mintAuth).toBe("Bearer accessTok");
    expect(cred.apiKey).toBe("bmKey");
    expect(cred.secret).toBeUndefined();
    expect(cred.provider).toBe("bigmodel");
    expect(cred.oauthAccessToken).toBe("accessTok");
  });
});
