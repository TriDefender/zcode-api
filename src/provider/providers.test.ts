/**
 * Tests for provider definitions and model catalog.
 */
import { describe, it, expect } from "bun:test";
import { getProvider } from "./providers.js";
import { MODELS, ADVERTISED_MODEL_IDS } from "./models.js";

describe("providers", () => {
  it("getProvider returns Z.AI definition", () => {
    const p = getProvider("zai");
    expect(p.id).toBe("zai");
    expect(p.anthropicBaseURL).toBe("https://api.z.ai/api/anthropic");
    expect(p.openaiBaseURL).toBe("https://api.z.ai/api/coding/paas/v4");
    expect(p.bizHost).toBe("https://api.z.ai");
  });

  it("getProvider returns Bigmodel definition", () => {
    const p = getProvider("bigmodel");
    expect(p.id).toBe("bigmodel");
    expect(p.anthropicBaseURL).toBe("https://open.bigmodel.cn/api/anthropic");
    expect(p.openaiBaseURL).toBe("https://open.bigmodel.cn/api/coding/paas/v4");
    expect(p.bizHost).toBe("https://open.bigmodel.cn");
  });

  it("getProvider throws on unknown id", () => {
    expect(() => getProvider("openai" as any)).toThrow(/Unknown provider/);
  });
});

describe("models", () => {
  it("MODELS contains exactly the 12 pinned coding-plan models", () => {
    expect(MODELS).toHaveLength(12);
    const ids = MODELS.map((m) => m.id);
    // Current-gen defaults lead the advertised list; the rest newest→oldest.
    // glm-5.4 (2026-11-23) leads as the newest flagship; it is NOT yet the
    // advertised default (ADVERTISED_MODEL_IDS still 5.3 + 5.3-flash).
    expect(ids).toEqual([
      "glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5.2", "glm-5.1", "glm-5",
      "glm-5-turbo", "glm-5v-turbo", "glm-4.7", "glm-4.6", "glm-4.6v",
      "glm-4.5-air",
    ]);
  });

  it("all models have valid id and contextWindow", () => {
    for (const m of MODELS) {
      expect(typeof m.id).toBe("string");
      expect(m.id.length).toBeGreaterThan(0);
      expect(m.contextWindow).toBeGreaterThan(0);
      expect(m.maxOutputTokens).toBeGreaterThan(0);
    }
  });

  it("glm-5.4 specs match the official zcode-builtin rev 47 generic glm rule", () => {
    // rev 47 (2026-11-23 server-side hot update) routes GLM-5.4 onto
    // `(?:.*/)?glm[^/]*`: 1M context / 128K max output / image+video+pdf /
    // reasoningLevel low·high·max — the flagship tier, NOT the 200K/64K
    // tier of the narrowed `glm-5` catch-all.
    const byId = Object.fromEntries(MODELS.map((m) => [m.id, m]));
    expect(byId["glm-5.4"]).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      reasoning: true,
      vision: true,
    });
  });

  it("contextWindow + maxOutputTokens match the 3.11.2 catalog per model", () => {
    // Synced against _reverse/models_catalog.json (zai == bigmodel entries).
    const byId = Object.fromEntries(MODELS.map((m) => [m.id, m]));
    expect(byId["glm-4.5-air"]).toMatchObject({ contextWindow: 131_072, maxOutputTokens: 98_304 });
    expect(byId["glm-4.6"]).toMatchObject({ contextWindow: 200_000, maxOutputTokens: 131_072 });
    expect(byId["glm-4.6v"]).toMatchObject({ contextWindow: 131_072, maxOutputTokens: 32_768 });
    expect(byId["glm-4.7"]).toMatchObject({ contextWindow: 200_000, maxOutputTokens: 131_072 });
    expect(byId["glm-5"]).toMatchObject({ contextWindow: 200_000, maxOutputTokens: 64_000 });
    expect(byId["glm-5-turbo"]).toMatchObject({ contextWindow: 200_000, maxOutputTokens: 64_000 });
    expect(byId["glm-5v-turbo"]).toMatchObject({ contextWindow: 200_000, maxOutputTokens: 131_072 });
    expect(byId["glm-5.1"]).toMatchObject({ contextWindow: 200_000, maxOutputTokens: 64_000 });
    expect(byId["glm-5.3"]).toMatchObject({ contextWindow: 1_000_000, maxOutputTokens: 128_000 });
  });

  it("glm-5.2, glm-5.3 and glm-5.3-flash have 1M context", () => {
    const glm52 = MODELS.find((m) => m.id === "glm-5.2");
    expect(glm52).toBeDefined();
    expect(glm52!.contextWindow).toBe(1_000_000);
    const glm53 = MODELS.find((m) => m.id === "glm-5.3");
    expect(glm53).toBeDefined();
    expect(glm53!.contextWindow).toBe(1_000_000);
    const glm53f = MODELS.find((m) => m.id === "glm-5.3-flash");
    expect(glm53f).toBeDefined();
    expect(glm53f!.contextWindow).toBe(1_000_000);
  });

  it("vision flag: flash + v-suffixed models, glm-5.3 text-only", () => {
    const v = (id: string) => MODELS.find((m) => m.id === id)?.vision;
    expect(v("glm-5.3-flash")).toBe(true);
    expect(v("glm-5v-turbo")).toBe(true);
    expect(v("glm-4.6v")).toBe(true);
    expect(v("glm-5.3")).toBeUndefined();
    expect(v("glm-5.2")).toBeUndefined();
  });

  it("defaults the advertised face to the rev 47 coding-plan list", () => {
    // ADVERTISED_MODEL_IDS is the default /v1/models + webui face (loader
    // DEFAULTS.MODELS mirrors it); every default entry is backed by a full
    // catalog entry (spec parity).
    expect(ADVERTISED_MODEL_IDS).toEqual(["glm-5.4", "glm-5.3", "glm-5.3-flash"]);
    for (const id of ADVERTISED_MODEL_IDS) {
      expect(MODELS.find((e) => e.id === id)).toBeDefined();
    }
  });
});
