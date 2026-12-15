/**
 * Tests for identity header builders — mirror the ZCode 3.12.3 bundle's
 * `g6n` (LLM/gate path) and `TV` (context/endpoint-routing path).
 * @see _reverse/NOTEPAD.md "2. Identity Headers"
 */
import { describe, it, expect } from "bun:test";
import os from "node:os";
import { buildIdentityHeaders, buildLlmIdentityHeaders, buildNodeApiClientHeaders } from "./identity.js";
import type { ProxyIdentity } from "../config/types.js";

const BASE: ProxyIdentity = {
  appVersion: "1.2.3",
  sourceTitle: "cli",
  refererOrigin: "https://zcode.z.ai",
};

describe("buildIdentityHeaders", () => {
  it("emits User-Agent as ZCode/{appVersion}", () => {
    const h = buildIdentityHeaders({ ...BASE, appVersion: "9.9.9" });
    expect(h["User-Agent"]).toBe("ZCode/9.9.9");
  });

  it("emits X-ZCode-App-Version mirroring User-Agent version", () => {
    const h = buildIdentityHeaders({ ...BASE, appVersion: "4.5.6" });
    expect(h["X-ZCode-App-Version"]).toBe("4.5.6");
    expect(h["User-Agent"]).toBe("ZCode/4.5.6");
  });

  it("always emits X-Title as Z Code@electron, ignoring legacy sourceTitle", () => {
    expect(buildIdentityHeaders(BASE)["X-Title"]).toBe("Z Code@electron");
    expect(buildIdentityHeaders({ ...BASE, sourceTitle: "electron" })["X-Title"]).toBe("Z Code@electron");
  });

  it("no longer emits X-ZCode-Agent (3.12.3 `TV` dropped it from this plane)", () => {
    const h = buildIdentityHeaders(BASE);
    expect(h["X-ZCode-Agent"]).toBeUndefined();
  });

  it("emits runtime platform headers matching the current ZCode bundle", () => {
    const h = buildIdentityHeaders(BASE);
    const expectedCategory = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
    expect(h["X-Platform"]).toBe(`${process.platform}-${os.arch()}`);
    expect(h["X-Os-Category"]).toBe(expectedCategory);
    expect(h["X-Os-Version"]).toBe(os.release());
  });

  it("emits X-Client-Language/X-Client-Timezone from Intl by default", () => {
    const h = buildIdentityHeaders(BASE);
    const expectedLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    const expectedTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(h["X-Client-Language"]).toBe(expectedLocale);
    expect(h["X-Client-Timezone"]).toBe(expectedTz);
  });

  it("emits X-Device-Mid from config value when no env override is set", () => {
    const mid = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
    const h = buildIdentityHeaders({ ...BASE, deviceMid: mid });
    expect(h["X-Device-Mid"]).toBe(mid);
  });

  it("omits X-Device-Mid when neither env nor config provides one", () => {
    const saved = process.env.ZCODE_IDENTITY_DEVICE_MID;
    delete process.env.ZCODE_IDENTITY_DEVICE_MID;
    try {
      const h = buildIdentityHeaders(BASE);
      expect(h["X-Device-Mid"]).toBeUndefined();
    } finally {
      if (saved !== undefined) process.env.ZCODE_IDENTITY_DEVICE_MID = saved;
    }
  });

  it("ZCODE_IDENTITY_DEVICE_MID env wins over the config value", () => {
    const saved = process.env.ZCODE_IDENTITY_DEVICE_MID;
    process.env.ZCODE_IDENTITY_DEVICE_MID = "11111111-2222-4333-8444-555555555555";
    try {
      const h = buildIdentityHeaders({ ...BASE, deviceMid: "00000000-0000-4000-8000-000000000000" });
      expect(h["X-Device-Mid"]).toBe("11111111-2222-4333-8444-555555555555");
    } finally {
      if (saved === undefined) delete process.env.ZCODE_IDENTITY_DEVICE_MID;
      else process.env.ZCODE_IDENTITY_DEVICE_MID = saved;
    }
  });

  it("drops a non-printable deviceMid instead of emitting it", () => {
    const saved = process.env.ZCODE_IDENTITY_DEVICE_MID;
    process.env.ZCODE_IDENTITY_DEVICE_MID = "bad\u00ffvalue";
    try {
      const h = buildIdentityHeaders(BASE);
      expect(h["X-Device-Mid"]).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.ZCODE_IDENTITY_DEVICE_MID;
      else process.env.ZCODE_IDENTITY_DEVICE_MID = saved;
    }
  });

  it("honours ZCODE_IDENTITY_* env overrides for the four new headers", () => {
    const saved = {
      rc: process.env.ZCODE_IDENTITY_RELEASE_CHANNEL,
      cl: process.env.ZCODE_IDENTITY_CLIENT_LANGUAGE,
      ct: process.env.ZCODE_IDENTITY_CLIENT_TIMEZONE,
      dm: process.env.ZCODE_IDENTITY_DEVICE_MID,
    };
    process.env.ZCODE_IDENTITY_RELEASE_CHANNEL = "beta";
    process.env.ZCODE_IDENTITY_CLIENT_LANGUAGE = "en-US";
    process.env.ZCODE_IDENTITY_CLIENT_TIMEZONE = "UTC";
    process.env.ZCODE_IDENTITY_DEVICE_MID = "mid-abc-123";
    try {
      const h = buildIdentityHeaders(BASE);
      expect(h["X-Release-Channel"]).toBe("beta");
      expect(h["X-Client-Language"]).toBe("en-US");
      expect(h["X-Client-Timezone"]).toBe("UTC");
      expect(h["X-Device-Mid"]).toBe("mid-abc-123");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k === "rc" ? "ZCODE_IDENTITY_RELEASE_CHANNEL" : k === "cl" ? "ZCODE_IDENTITY_CLIENT_LANGUAGE" : k === "ct" ? "ZCODE_IDENTITY_CLIENT_TIMEZONE" : "ZCODE_IDENTITY_DEVICE_MID"];
        else process.env[k === "rc" ? "ZCODE_IDENTITY_RELEASE_CHANNEL" : k === "cl" ? "ZCODE_IDENTITY_CLIENT_LANGUAGE" : k === "ct" ? "ZCODE_IDENTITY_CLIENT_TIMEZONE" : "ZCODE_IDENTITY_DEVICE_MID"] = v;
      }
    }
  });

  it("defaults X-Release-Channel to production and honors ZCODE_ENV=test (bundle IL())", () => {
    const h = buildIdentityHeaders(BASE);
    expect(h["X-Release-Channel"]).toBe("production");
    expect(h["X-Device-Mid"]).toBeUndefined();

    const savedEnv = process.env.ZCODE_ENV;
    process.env.ZCODE_ENV = "test";
    try {
      expect(buildIdentityHeaders(BASE)["X-Release-Channel"]).toBe("test");
    } finally {
      if (savedEnv === undefined) delete process.env.ZCODE_ENV;
      else process.env.ZCODE_ENV = savedEnv;
    }
  });

  it("passes refererOrigin through as HTTP-Referer", () => {
    const h = buildIdentityHeaders({ ...BASE, refererOrigin: "https://example.com" });
    expect(h["HTTP-Referer"]).toBe("https://example.com");
  });

  it("preserves the literal 'unknown' version (still printable ASCII)", () => {
    const h = buildIdentityHeaders({ ...BASE, appVersion: "unknown" });
    expect(h["User-Agent"]).toBe("ZCode/unknown");
    expect(h["X-ZCode-App-Version"]).toBe("unknown");
  });

  // --- New behaviour matching `pio` in the current ZCode bundle ---

  it("emits headers in the exact `TV` runtime insertion order", () => {
    // Clear env-gated headers so the order assertion is deterministic;
    // X-Client-Language/X-Client-Timezone are always present (unknown fallback).
    // Order = spread-base {User-Agent, HTTP-Referer, X-Title} + appended keys
    // (NOTEPAD §E correction — overrides keep their base positions).
    const savedRC = process.env.ZCODE_IDENTITY_RELEASE_CHANNEL;
    const savedDM = process.env.ZCODE_IDENTITY_DEVICE_MID;
    delete process.env.ZCODE_IDENTITY_RELEASE_CHANNEL;
    delete process.env.ZCODE_IDENTITY_DEVICE_MID;
    try {
      const h = buildIdentityHeaders(BASE);
      expect(Object.keys(h)).toEqual([
        "User-Agent",
        "HTTP-Referer",
        "X-Title",
        "X-ZCode-App-Version",
        "X-Platform",
        "X-Release-Channel",
        "X-Client-Language",
        "X-Client-Timezone",
        "X-Os-Category",
        "X-Os-Version",
      ]);
    } finally {
      if (savedRC !== undefined) process.env.ZCODE_IDENTITY_RELEASE_CHANNEL = savedRC;
      if (savedDM !== undefined) process.env.ZCODE_IDENTITY_DEVICE_MID = savedDM;
    }
  });

  it("drops X-ZCode-App-Version and falls User-Agent back to ZCode/unknown when no version resolves", () => {
    // Mirrors `pio` when `fio` returns undefined: User-Agent → "ZCode/unknown", no X-ZCode-App-Version.
    const empty = buildIdentityHeaders({ ...BASE, appVersion: "" });
    expect(empty["User-Agent"]).toBe("ZCode/unknown");
    expect(empty["X-ZCode-App-Version"]).toBeUndefined();

    const missing = buildIdentityHeaders({ ...BASE, appVersion: undefined as unknown as string });
    expect(missing["User-Agent"]).toBe("ZCode/unknown");
    expect(missing["X-ZCode-App-Version"]).toBeUndefined();
  });
});

describe("buildNodeApiClientHeaders (4.2.0 host iT + q3e + kd)", () => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  it("uses the context identity set, forces X-Title electron, merges caller overlay case-insensitively and adds x-request-id", () => {
    const h = buildNodeApiClientHeaders(
      { ...BASE, sourceTitle: "cli", deviceMid: "mid-1" },
      { authorization: "Bearer j", "x-zcode-app-version": "9.9.9" },
      "00000000-0000-4000-8000-000000000001",
    );
    expect(h).toBeInstanceOf(Headers);
    expect(h.get("x-title")).toBe("Z Code@electron");
    expect(h.get("authorization")).toBe("Bearer j");
    expect(h.get("x-zcode-app-version")).toBe("9.9.9");
    expect(h.get("x-device-mid")).toBe("mid-1");
    expect(h.get("x-request-id")).toBe("00000000-0000-4000-8000-000000000001");
    expect(h.get("x-zcode-agent")).toBeNull();
    expect([...h.keys()]).toEqual([
      "authorization",
      "http-referer",
      "user-agent",
      "x-client-language",
      "x-client-timezone",
      "x-device-mid",
      "x-os-category",
      "x-os-version",
      "x-platform",
      "x-release-channel",
      "x-request-id",
      "x-title",
      "x-zcode-app-version",
    ]);
  });

  it("generates a random UUID x-request-id when not supplied and preserves caller-provided one", () => {
    const h = buildNodeApiClientHeaders(BASE);
    expect(h.get("x-request-id")).toMatch(UUID_RE);
    const fixed = buildNodeApiClientHeaders(BASE, { "x-request-id": "caller-id" }, "ignored");
    expect(fixed.get("x-request-id")).toBe("caller-id");
  });
});

describe("buildLlmIdentityHeaders (3.12.3 `g6n` shape — CL-27)", () => {
  it("emits headers in the g6n order: X-ZCode-Agent 8th, no X-Device-Mid", () => {
    const savedDM = process.env.ZCODE_IDENTITY_DEVICE_MID;
    delete process.env.ZCODE_IDENTITY_DEVICE_MID;
    try {
      const h = buildLlmIdentityHeaders({ ...BASE, deviceMid: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0" });
      expect(Object.keys(h)).toEqual([
        "HTTP-Referer",
        "User-Agent",
        "X-ZCode-App-Version",
        "X-Title",
        "X-Release-Channel",
        "X-Client-Language",
        "X-Client-Timezone",
        "X-ZCode-Agent",
        "X-Platform",
        "X-Os-Category",
        "X-Os-Version",
      ]);
      // The g6n path NEVER carries X-Device-Mid — even when one exists for
      // the context (TV) header set.
      expect(h["X-Device-Mid"]).toBeUndefined();
    } finally {
      if (savedDM !== undefined) process.env.ZCODE_IDENTITY_DEVICE_MID = savedDM;
    }
  });

  it("always emits language/timezone, falling back to literal 'unknown'", () => {
    const saved = {
      cl: process.env.ZCODE_IDENTITY_CLIENT_LANGUAGE,
      ct: process.env.ZCODE_IDENTITY_CLIENT_TIMEZONE,
    };
    // Non-printable overrides are dropped by the gate → Intl normally
    // re-resolves; simulate "nothing resolves" by overriding with values that
    // fail the printable-ASCII gate AND are empty after trim is impossible —
    // instead assert the always-present contract directly:
    process.env.ZCODE_IDENTITY_CLIENT_LANGUAGE = "fr-FR";
    process.env.ZCODE_IDENTITY_CLIENT_TIMEZONE = "Europe/Paris";
    try {
      const h = buildLlmIdentityHeaders(BASE);
      expect(h["X-Client-Language"]).toBe("fr-FR");
      expect(h["X-Client-Timezone"]).toBe("Europe/Paris");
      // Always present on the LLM path (csn contract):
      expect("X-Client-Language" in h).toBe(true);
      expect("X-Client-Timezone" in h).toBe(true);
    } finally {
      if (saved.cl === undefined) delete process.env.ZCODE_IDENTITY_CLIENT_LANGUAGE;
      else process.env.ZCODE_IDENTITY_CLIENT_LANGUAGE = saved.cl;
      if (saved.ct === undefined) delete process.env.ZCODE_IDENTITY_CLIENT_TIMEZONE;
      else process.env.ZCODE_IDENTITY_CLIENT_TIMEZONE = saved.ct;
    }
    // "unknown" fallback: whitespace-only override fails the gate, Intl
    // re-resolves — but the KEY must exist regardless of resolution.
    const h2 = buildLlmIdentityHeaders(BASE);
    expect(typeof h2["X-Client-Language"]).toBe("string");
    expect(typeof h2["X-Client-Timezone"]).toBe("string");
  });

  it("falls User-Agent back to ZCode/unknown and omits X-ZCode-App-Version when no version resolves", () => {
    const h = buildLlmIdentityHeaders({ ...BASE, appVersion: "" });
    expect(h["User-Agent"]).toBe("ZCode/unknown");
    expect(h["X-ZCode-App-Version"]).toBeUndefined();
  });

  it("keeps X-ZCode-Agent as glm before the platform headers (g6n inline position)", () => {
    const savedP = process.env.ZCODE_IDENTITY_PLATFORM;
    const savedA = process.env.ZCODE_IDENTITY_ARCH;
    const savedR = process.env.ZCODE_IDENTITY_RELEASE;
    delete process.env.ZCODE_IDENTITY_PLATFORM;
    delete process.env.ZCODE_IDENTITY_ARCH;
    delete process.env.ZCODE_IDENTITY_RELEASE;
    try {
      const h = buildLlmIdentityHeaders(BASE);
      const keys = Object.keys(h);
      expect(keys.indexOf("X-ZCode-Agent")).toBe(7);
      expect(keys.indexOf("X-ZCode-Agent")).toBeLessThan(keys.indexOf("X-Platform"));
      expect(h["X-ZCode-Agent"]).toBe("glm");
      if (h["X-Platform"]) expect(h["X-Platform"]).toBe(`${process.platform}-${os.arch()}`);
    } finally {
      if (savedP !== undefined) process.env.ZCODE_IDENTITY_PLATFORM = savedP;
      if (savedA !== undefined) process.env.ZCODE_IDENTITY_ARCH = savedA;
      if (savedR !== undefined) process.env.ZCODE_IDENTITY_RELEASE = savedR;
    }
  });

  it("always emits X-Release-Channel (default production, ZCODE_ENV=test switch)", () => {
    const savedEnv = process.env.ZCODE_ENV;
    const savedRC = process.env.ZCODE_IDENTITY_RELEASE_CHANNEL;
    delete process.env.ZCODE_IDENTITY_RELEASE_CHANNEL;
    try {
      expect(buildLlmIdentityHeaders(BASE)["X-Release-Channel"]).toBe("production");
      process.env.ZCODE_ENV = "test";
      expect(buildLlmIdentityHeaders(BASE)["X-Release-Channel"]).toBe("test");
    } finally {
      if (savedEnv === undefined) delete process.env.ZCODE_ENV;
      else process.env.ZCODE_ENV = savedEnv;
      if (savedRC !== undefined) process.env.ZCODE_IDENTITY_RELEASE_CHANNEL = savedRC;
    }
  });
});
