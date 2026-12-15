/**
 * Tests for `src/claim/client.ts` — mock fetch asserts request shape (URL,
 * query params, headers incl. captcha/version/platform) and canned responses
 * verify preview parsing and the claim biz-code failure mapping.
 */
import { describe, it, expect, mock } from "bun:test";
import os from "node:os";
import { createClaimClient } from "./client.js";
import type { ClaimFailureKind } from "./types.js";

function makeMockFetch(impl: (req: Request, init?: RequestInit) => Promise<Response>): typeof fetch {
  return mock((url: string | URL | Request, init?: RequestInit) => {
    const req = new Request(typeof url === "string" ? url : url.toString(), init);
    return impl(req, init);
  }) as unknown as typeof fetch;
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const PREVIEW_BODY = {
  code: 0,
  data: {
    plans: [
      {
        plan_id: "weekend-free-1024",
        name: "Weekend Free",
        description: "weekend trial",
        priority: 5,
        starts_at: 1783000000,
        ends_at: 1783200000,
        entitlements: [
          {
            entitlement_id: "ent-1",
            show_name: "GLM-5.2",
            meter: "token",
            unit_type: "tokens",
            capabilities: ["chat"],
            grant_units: 100000,
            period: "daily",
            priority: 1,
            effective_at: 1783000000,
          },
          { no_id: "dropped" },
        ],
      },
      { name: "no plan_id — dropped" },
    ],
  },
};

describe("createClaimClient — getPreviews", () => {
  it("fetches preview with app_version + platform query and parses plans/entitlements", async () => {
    let capturedUrl = "";
    const fetchImpl = makeMockFetch((req) => {
      capturedUrl = req.url;
      return Promise.resolve(jsonResp(PREVIEW_BODY));
    });
    const client = createClaimClient({ origin: "https://zcode.z.ai/", jwt: "jwt-1", appVersion: "3.11.2", platform: "win32-x64", fetchImpl });

    const plans = await client.getPreviews();

    expect(capturedUrl).toBe("https://zcode.z.ai/api/v1/zcode-plan/billing/preview?app_version=3.11.2&platform=win32-x64");
    expect(plans).toHaveLength(1);
    const p = plans[0];
    expect(p.planId).toBe("weekend-free-1024");
    expect(p.name).toBe("Weekend Free");
    expect(p.priority).toBe(5);
    expect(p.startsAt).toBe(1783000000);
    expect(p.endsAt).toBe(1783200000);
    expect(p.entitlements).toHaveLength(1);
    expect(p.entitlements[0]).toEqual({
      entitlementId: "ent-1",
      showName: "GLM-5.2",
      meter: "token",
      unitType: "tokens",
      capabilities: ["chat"],
      grantUnits: 100000,
      period: "daily",
      priority: 1,
      effectiveAt: 1783000000,
    });
  });

  it("sends Authorization only when jwt provided", async () => {
    const auths: (string | null)[] = [];
    const fetchImpl = makeMockFetch((req) => {
      auths.push(req.headers.get("authorization"));
      return Promise.resolve(jsonResp(PREVIEW_BODY));
    });
    const withJwt = createClaimClient({ origin: "https://zcode.z.ai", jwt: "jwt-1", appVersion: "3.11.2", platform: "win32-x64", fetchImpl });
    await withJwt.getPreviews();
    const anon = createClaimClient({ origin: "https://zcode.z.ai", appVersion: "3.11.2", platform: "win32-x64", fetchImpl });
    await anon.getPreviews();
    expect(auths[0]).toBe("Bearer jwt-1");
    expect(auths[1]).toBeNull();
  });

  it("throws on non-zero biz code; code 0 + missing data enumerates as empty (wk-1030 shape)", async () => {
    const fetchImpl = makeMockFetch(() => Promise.resolve(jsonResp({ code: 1002, msg: "campaign ended" })));
    const client = createClaimClient({ origin: "https://zcode.z.ai", appVersion: "3.11.2", platform: "win32-x64", fetchImpl });
    await expect(client.getPreviews()).rejects.toThrow("1002");
    // 2026-10-30 live shape: the billing preview returns code 0 with NO data
    // field when the campaign is banner-distributed — the desktop client
    // throws `manual_claim_preview_missing_data`, we enumerate it as empty so
    // the marketing fallback can supply the plans (see getMarketingPlans).
    const fetchNoData = makeMockFetch(() => Promise.resolve(jsonResp({ code: 0, msg: "", logid: "x" })));
    const client2 = createClaimClient({ origin: "https://zcode.z.ai", appVersion: "3.11.2", platform: "win32-x64", fetchImpl: fetchNoData });
    expect(await client2.getPreviews()).toEqual([]);
  });
});

describe("createClaimClient — marketing/touch enumeration (wk-1030)", () => {
  const MARKETING_BODY = {
    code: 0,
    msg: "",
    data: {
      server_time: 1793364305,
      deliveries: [
        {
          campaign_id: "2101141259813175296",
          resource_position: "banner",
          banner: {
            buttons: [
              { text: { content: "" }, action: { type: "close", args: null } },
              { text: { content: "" }, action: { type: "claim_zcode_plan", args: { plan_id: "zcode-v3-start-plan-1030-wk" } } },
            ],
            background: {
              type: "bundle",
              bundle: { bundle: { src: "https://cdn-zcode.z.ai/x.zip", sha256: "aa" }, entry: "index.html" },
              args: {
                zcode_plan: {
                  plan_id: "zcode-v3-start-plan-1030-wk",
                  name: "ZCODE WEEKEND BUILD",
                  priority: 101,
                  starts_at: 1793358000,
                  ends_at: 1793581200,
                  entitlements: [
                    { entitlement_id: "ent-1", show_name: "GLM-5.3-Flash", meter: "model_usage", unit_type: "requests", capabilities: ["chat"], grant_units: 500000000, period: "weekly", priority: 1 },
                  ],
                },
              },
            },
          },
        },
        {
          campaign_id: "other",
          resource_position: "popup",
          popup: { buttons: [{ action: { type: "open_url", args: { url: "https://x" } } }] },
        },
      ],
    },
  };

  it("surfaces claim_zcode_plan banners with the enriched zcode_plan payload", async () => {
    const seen: Array<{ path: string; seq: string | null; dm: string | null; lang: string | null; ver: string | null; auth: string | null }> = [];
    const fetchImpl = makeMockFetch((req) => {
      const u = new URL(req.url);
      seen.push({ path: u.pathname, seq: u.searchParams.get("seq"), dm: req.headers.get("x-device-mid"), lang: req.headers.get("x-client-language"), ver: req.headers.get("x-zcode-app-version"), auth: req.headers.get("authorization") });
      return Promise.resolve(jsonResp(MARKETING_BODY));
    });
    const client = createClaimClient({ origin: "https://zcode.z.ai", jwt: "jwt-9", appVersion: "3.17.1", platform: "win32-x64", marketingDeviceMid: "11111111-2222-4333-8444-555555555555", fetchImpl });
    const plans = await client.getMarketingPlans();

    expect(seen[0].path).toBe("/api/v1/marketing/touch");
    expect(seen[0].seq).toBe("0"); // seq counter starts at 0
    expect(seen[0].dm).toBe("11111111-2222-4333-8444-555555555555");
    expect(seen[0].lang).toBe("zh-CN");
    expect(seen[0].ver).toBe("3.17.1");
    expect(seen[0].auth).toBe("Bearer jwt-9");

    expect(plans).toHaveLength(1);
    const p = plans[0];
    expect(p.planId).toBe("zcode-v3-start-plan-1030-wk");
    expect(p.name).toBe("ZCODE WEEKEND BUILD");
    expect(p.source).toBe("banner");
    expect(p.campaignId).toBe("2101141259813175296");
    expect(p.startsAt).toBe(1793358000);
    expect(p.entitlements[0].grantUnits).toBe(500000000);
  });

  it("returns [] without marketingDeviceMid and swallows marketing errors", async () => {
    const fetchImpl = makeMockFetch(() => Promise.resolve(new Response("{}", { status: 500 })));
    const client = createClaimClient({ origin: "https://zcode.z.ai", appVersion: "3.17.1", platform: "win32-x64", fetchImpl });
    expect(await client.getMarketingPlans()).toEqual([]);
    const errClient = createClaimClient({ origin: "https://zcode.z.ai", appVersion: "3.17.1", platform: "win32-x64", marketingDeviceMid: "11111111-2222-4333-8444-555555555555", fetchImpl });
    expect(await errClient.getMarketingPlans()).toEqual([]);
  });

  it("listPlans merges preview + banner, deduped by planId (preview wins)", async () => {
    const fetchImpl = makeMockFetch((req) => {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/billing/preview")) {
        return Promise.resolve(jsonResp({ code: 0, data: { plans: [{ plan_id: "preview-plan", name: "Preview Plan", priority: 5 }] } }));
      }
      return Promise.resolve(jsonResp(MARKETING_BODY));
    });
    const client = createClaimClient({ origin: "https://zcode.z.ai", jwt: "j", appVersion: "3.17.1", platform: "win32-x64", marketingDeviceMid: "11111111-2222-4333-8444-555555555555", fetchImpl });
    const plans = await client.listPlans();
    expect(plans.map((p) => p.planId)).toEqual(["preview-plan", "zcode-v3-start-plan-1030-wk"]);
    expect(plans[0].source ?? "preview").toBe("preview");
    expect(plans[1].source).toBe("banner");
  });

  it("listPlans falls back to banner plans when preview is empty-no-data", async () => {
    const fetchImpl = makeMockFetch((req) => {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/billing/preview")) {
        return Promise.resolve(jsonResp({ code: 0, msg: "", logid: "l" })); // wk-1030 live shape
      }
      return Promise.resolve(jsonResp(MARKETING_BODY));
    });
    const client = createClaimClient({ origin: "https://zcode.z.ai", jwt: "j", appVersion: "3.17.1", platform: "win32-x64", marketingDeviceMid: "11111111-2222-4333-8444-555555555555", fetchImpl });
    const plans = await client.listPlans();
    expect(plans.map((p) => p.planId)).toEqual(["zcode-v3-start-plan-1030-wk"]);
  });
});

describe("createClaimClient — NodeApiClient wrapper headers (4.2.0 host)", () => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  it("preview carries the full context base set + Authorization + x-request-id", async () => {
    let req: Request | undefined;
    const fetchImpl = makeMockFetch((r) => {
      req = r;
      return Promise.resolve(jsonResp(PREVIEW_BODY));
    });
    const client = createClaimClient({
      origin: "https://zcode.z.ai",
      jwt: "jwt-1",
      appVersion: "3.12.3",
      platform: "win32-x64",
      deviceMid: "0cd664d3-08fb-49c6-ac89-1eab3e630e78",
      fetchImpl,
    });

    await client.getPreviews();

    const h = req!.headers;
    expect(new URL(req!.url).pathname).toBe("/api/v1/zcode-plan/billing/preview");
    // Caller overlay (host getManualClaimPlanPreviews).
    expect(h.get("authorization")).toBe("Bearer jwt-1");
    // NodeApiClient base context headers (buildZCodeSourceHeaders iT).
    expect(h.get("user-agent")).toBe("ZCode/3.12.3");
    expect(h.get("http-referer")).toBe("https://zcode.z.ai");
    expect(h.get("x-title")).toBe("Z Code@electron");
    expect(h.get("x-zcode-app-version")).toBe("3.12.3");
    expect(h.get("x-platform")).toBe(`${process.platform}-${os.arch()}`);
    expect(h.get("x-release-channel")).toBe("production");
    expect(h.get("x-client-language")).toBeTruthy();
    expect(h.get("x-client-timezone")).toBeTruthy();
    expect(h.get("x-os-category")).toBeTruthy();
    expect(h.get("x-os-version")).toBeTruthy();
    expect(h.get("x-device-mid")).toBe("0cd664d3-08fb-49c6-ac89-1eab3e630e78");
    // kd withRequestIdHeader auto-adds x-request-id.
    expect(h.get("x-request-id")).toMatch(UUID_RE);
    // No explicit overlay leakage.
    expect(h.get("content-type")).toBeNull();
    expect(h.get("x-zcode-agent")).toBeNull();
  });

  it("claim carries base context set + explicit overlay (Authorization, Content-Type, captcha, version, platform) + x-request-id", async () => {
    let req: Request | undefined;
    let reqInit: RequestInit | undefined;
    const fetchImpl = makeMockFetch((r, init) => {
      req = r;
      reqInit = init;
      return Promise.resolve(jsonResp({ code: 0, data: { plan: { plan_id: "weekend-free-1024", starts_at: 1, ends_at: 2 } } }));
    });
    const client = createClaimClient({ origin: "https://zcode.z.ai", jwt: "jwt-1", appVersion: "3.12.3", platform: "win32-x64", fetchImpl });

    await client.claim("weekend-free-1024", { verifyParam: "cap-param", region: "cn-hangzhou" });

    const h = req!.headers;
    expect(reqInit?.headers).toBeInstanceOf(Headers);
    expect(new URL(req!.url).pathname).toBe("/api/v1/zcode-plan/billing/claim");
    expect(h.get("authorization")).toBe("Bearer jwt-1");
    expect(h.get("content-type")).toBe("application/json");
    expect(h.get("x-aliyun-captcha-verify-param")).toBe("cap-param");
    expect(h.get("x-aliyun-captcha-verify-region")).toBe("cn-hangzhou");
    expect(h.get("x-zcode-app-version")).toBe("3.12.3");
    expect(h.get("x-platform")).toBe("win32-x64");
    expect(h.get("user-agent")).toBe("ZCode/3.12.3");
    expect(h.get("http-referer")).toBe("https://zcode.z.ai");
    expect(h.get("x-title")).toBe("Z Code@electron");
    expect(h.get("x-release-channel")).toBe("production");
    expect(h.get("x-device-mid")).toBeNull(); // no deviceMid supplied
    expect(h.get("x-request-id")).toMatch(UUID_RE);
    expect(h.get("x-zcode-agent")).toBeNull();
    expect([...h.keys()]).toEqual([
      "authorization",
      "content-type",
      "http-referer",
      "user-agent",
      "x-aliyun-captcha-verify-param",
      "x-aliyun-captcha-verify-region",
      "x-client-language",
      "x-client-timezone",
      "x-os-category",
      "x-os-version",
      "x-platform",
      "x-release-channel",
      "x-request-id",
      "x-title",
      "x-zcode-app-version",
    ]);
  });

  it("claim without a captcha token omits both captcha headers (3.16.3 switch off)", async () => {
    let req: Request | undefined;
    const fetchImpl = makeMockFetch((r) => {
      req = r;
      return Promise.resolve(jsonResp({ code: 0, data: { plan: { plan_id: "weekend-free-1024" } } }));
    });
    const client = createClaimClient({ origin: "https://zcode.z.ai", jwt: "jwt-1", appVersion: "3.16.3", platform: "win32-x64", fetchImpl });

    await client.claim("weekend-free-1024");

    const h = req!.headers;
    expect(h.get("authorization")).toBe("Bearer jwt-1");
    expect(h.get("content-type")).toBe("application/json");
    expect(h.get("x-aliyun-captcha-verify-param")).toBeNull();
    expect(h.get("x-aliyun-captcha-verify-region")).toBeNull();
    expect(h.get("x-zcode-app-version")).toBe("3.16.3");
    expect(h.get("x-platform")).toBe("win32-x64");
    expect(h.get("user-agent")).toBe("ZCode/3.16.3");
    expect(h.get("x-title")).toBe("Z Code@electron");
    expect(h.get("x-request-id")).toMatch(UUID_RE);
  });

  it("marketing/touch carries base context headers + explicit overlay + x-request-id and uses redirect:error", async () => {
    let req: Request | undefined;
    let init: RequestInit | undefined;
    const fetchImpl = makeMockFetch((r, i) => {
      req = r;
      init = i;
      return Promise.resolve(jsonResp({ code: 0, data: { deliveries: [] } }));
    });
    const client = createClaimClient({
      origin: "https://zcode.z.ai",
      jwt: "jwt-1",
      appVersion: "4.2.0",
      platform: "win32-x64",
      deviceMid: "0cd664d3-08fb-49c6-ac89-1eab3e630e78",
      marketingDeviceMid: "11111111-2222-4333-8444-555555555555",
      fetchImpl,
    });
    await client.getMarketingPlans();
    const h = req!.headers;
    expect(init?.redirect).toBe("error");
    expect(h.get("x-device-mid")).toBe("11111111-2222-4333-8444-555555555555");
    expect(h.get("x-client-language")).toBe("zh-CN");
    expect(h.get("x-zcode-app-version")).toBe("4.2.0");
    expect(h.get("authorization")).toBe("Bearer jwt-1");
    expect(h.get("user-agent")).toBe("ZCode/4.2.0");
    expect(h.get("http-referer")).toBe("https://zcode.z.ai");
    expect(h.get("x-title")).toBe("Z Code@electron");
    expect(h.get("x-request-id")).toMatch(UUID_RE);
  });
});

describe("createClaimClient — deviceMid through the NodeApiClient base set", () => {
  it("preview carries X-Device-Mid from the base context set with Authorization when provided", async () => {
    const seen: Array<{ auth: string | null; mid: string | null }> = [];
    const fetchImpl = makeMockFetch((req) => {
      seen.push({ auth: req.headers.get("authorization"), mid: req.headers.get("x-device-mid") });
      return Promise.resolve(jsonResp(PREVIEW_BODY));
    });
    const client = createClaimClient({
      origin: "https://zcode.z.ai",
      jwt: "jwt-1",
      appVersion: "3.12.3",
      platform: "win32-x64",
      deviceMid: "0cd664d3-08fb-49c6-ac89-1eab3e630e78",
      fetchImpl,
    });
    await client.getPreviews();
    expect(seen[0].auth).toBe("Bearer jwt-1");
    expect(seen[0].mid).toBe("0cd664d3-08fb-49c6-ac89-1eab3e630e78");

    const anon = createClaimClient({
      origin: "https://zcode.z.ai",
      appVersion: "3.12.3",
      platform: "win32-x64",
      deviceMid: "0cd664d3-08fb-49c6-ac89-1eab3e630e78",
      fetchImpl,
    });
    await anon.getPreviews();
    expect(seen[1].auth).toBeNull();
    expect(seen[1].mid).toBe("0cd664d3-08fb-49c6-ac89-1eab3e630e78"); // base header still present
  });

  it("claim includes X-Device-Mid from the base set", async () => {
    const seen: { mid: string | null; title: string | null; rid: string | null }[] = [];
    const fetchImpl = makeMockFetch((req) => {
      seen.push({ mid: req.headers.get("x-device-mid"), title: req.headers.get("x-title"), rid: req.headers.get("x-request-id") });
      return Promise.resolve(jsonResp({ code: 0, data: { plan: { plan_id: "p1" } } }));
    });
    const client = createClaimClient({
      origin: "https://zcode.z.ai",
      jwt: "jwt-1",
      appVersion: "3.12.3",
      platform: "win32-x64",
      deviceMid: "0cd664d3-08fb-49c6-ac89-1eab3e630e78",
      fetchImpl,
    });
    await client.claim("p1", { verifyParam: "cap", region: "sgp" });
    expect(seen[0].mid).toBe("0cd664d3-08fb-49c6-ac89-1eab3e630e78");
    expect(seen[0].title).toBe("Z Code@electron");
    expect(seen[0].rid).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("blank deviceMid is treated as absent", async () => {
    const fetchImpl = makeMockFetch((req) => {
      expect(req.headers.get("x-device-mid")).toBeNull();
      expect(req.headers.get("x-title")).toBe("Z Code@electron");
      return Promise.resolve(jsonResp(PREVIEW_BODY));
    });
    const client = createClaimClient({ origin: "https://zcode.z.ai", jwt: "j", appVersion: "3.12.3", platform: "p", deviceMid: "  ", fetchImpl });
    await client.getPreviews();
  });
});

describe("createClaimClient — claim", () => {
  function capture(req: Request) {
    return {
      url: req.url,
      auth: req.headers.get("authorization"),
      captchaParam: req.headers.get("x-aliyun-captcha-verify-param"),
      captchaRegion: req.headers.get("x-aliyun-captcha-verify-region"),
      appVersion: req.headers.get("x-zcode-app-version"),
      platform: req.headers.get("x-platform"),
      contentType: req.headers.get("content-type"),
    };
  }

  it("POSTs plan_id with jwt + captcha + version + platform headers", async () => {
    let cap: ReturnType<typeof capture> | undefined;
    let body = "";
    const fetchImpl = makeMockFetch(async (req) => {
      cap = capture(req);
      body = await req.text();
      return jsonResp({ code: 0, data: { plan: { starts_at: 1783000000, ends_at: 1783200000 } } });
    });
    const client = createClaimClient({ origin: "https://zcode.z.ai", jwt: "jwt-1", appVersion: "3.11.2", platform: "linux-x64", fetchImpl });

    const out = await client.claim("weekend-free-1024", { verifyParam: "cap-token", region: "cn-hangzhou" });

    expect(cap!.url).toBe("https://zcode.z.ai/api/v1/zcode-plan/billing/claim");
    expect(cap!.auth).toBe("Bearer jwt-1");
    expect(cap!.captchaParam).toBe("cap-token");
    expect(cap!.captchaRegion).toBe("cn-hangzhou");
    expect(cap!.appVersion).toBe("3.11.2");
    expect(cap!.platform).toBe("linux-x64");
    expect(cap!.contentType).toBe("application/json");
    expect(JSON.parse(body)).toEqual({ plan_id: "weekend-free-1024" });
    expect(out).toEqual({ ok: true, planId: "weekend-free-1024", startsAt: 1783000000, endsAt: 1783200000 });
  });

  it("omits region header when region missing/empty", async () => {
    let region: string | null = "sentinel";
    const fetchImpl = makeMockFetch((req) => {
      region = req.headers.get("x-aliyun-captcha-verify-region");
      return Promise.resolve(jsonResp({ code: 0, data: { plan: {} } }));
    });
    const client = createClaimClient({ origin: "https://zcode.z.ai", jwt: "jwt-1", appVersion: "3.11.2", platform: "win32-x64", fetchImpl });
    await client.claim("p1", { verifyParam: "t" });
    expect(region).toBeNull();
  });

  it("maps biz codes to failure kinds and surfaces failureEndsAt", async () => {
    const cases: Array<[number, ClaimFailureKind]> = [
      [1001, "not_found"],
      [1002, "unavailable"],
      [1003, "already_claimed"],
      [1004, "ineligible"],
      [1005, "quota_exhausted"],
      [3001, "invalid_request"],
      [3007, "captcha"],
      [9999, "unknown"],
    ];
    for (const [code, kind] of cases) {
      const fetchImpl = makeMockFetch(() =>
        Promise.resolve(jsonResp({ code, msg: `biz ${code}`, data: { plan: { ends_at: 1783100000 } } })),
      );
      const client = createClaimClient({ origin: "https://zcode.z.ai", jwt: "jwt-1", appVersion: "3.11.2", platform: "win32-x64", fetchImpl });
      const out = await client.claim("p1", { verifyParam: "t" });
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.failureKind).toBe(kind);
        expect(out.code).toBe(code);
        expect(out.failureEndsAt).toBe(1783100000);
      }
    }
  });

  it("derives http_error / login_required from HTTP status without biz code", async () => {
    const fetch500 = makeMockFetch(() => Promise.resolve(jsonResp({ msg: "boom" }, 500)));
    const c1 = createClaimClient({ origin: "https://zcode.z.ai", jwt: "j", appVersion: "3.11.2", platform: "p", fetchImpl: fetch500 });
    const out1 = await c1.claim("p1", { verifyParam: "t" });
    expect(out1.ok).toBe(false);
    if (!out1.ok) expect(out1.failureKind).toBe("http_error");

    const fetch401 = makeMockFetch(() => Promise.resolve(new Response("", { status: 401 })));
    const c2 = createClaimClient({ origin: "https://zcode.z.ai", jwt: "j", appVersion: "3.11.2", platform: "p", fetchImpl: fetch401 });
    const out2 = await c2.claim("p1", { verifyParam: "t" });
    expect(out2.ok).toBe(false);
    if (!out2.ok) expect(out2.failureKind).toBe("login_required");
  });

  it("returns login_required without HTTP call when jwt missing", async () => {
    const fetchImpl = makeMockFetch(() => {
      throw new Error("should not be called");
    });
    const client = createClaimClient({ origin: "https://zcode.z.ai", appVersion: "3.11.2", platform: "p", fetchImpl });
    const out = await client.claim("p1", { verifyParam: "t" });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.failureKind).toBe("login_required");
  });
});
