/**
 * Build-time catalogue invariants: both official gateway path forms are
 * accepted, aggregated keys stay unique, and the marketplace pass covers the
 * updated finance + legal ToolHub plugins while skipping local-only stores.
 */
import { describe, it, expect } from "bun:test";
import { OFFICIAL_MCP_CATALOGUE, cataloguePathError } from "./catalogue.js";

describe("official MCP catalogue — ToolHub coverage", () => {
  const servers = OFFICIAL_MCP_CATALOGUE.servers;
  const byKey = new Map(servers.map((s) => [s.key, s]));
  const plugins = new Set(servers.map((s) => s.plugin));

  it("includes the updated finance ToolHub plugins and their new routes", () => {
    expect(byKey.get("wind-stock")).toMatchObject({
      plugin: "wind",
      version: "0.2.2",
      routeId: "wind_mcp/stock",
      path: "/api/v1/toolhub/mcp/wind_mcp/stock",
    });
    expect(byKey.has("wind-analytics")).toBe(true);
    expect(byKey.has("wind-global-stock")).toBe(false);
    expect(byKey.get("wind-docs")?.routeId).toBe("wind_mcp/financial-docs");
    expect(byKey.get("hexin-stock")?.path).toBe("/api/v1/toolhub/mcp/ifind_mcp/stock");
    expect(byKey.get("tianyancha")?.path).toBe("/api/v1/toolhub/mcp/tianyancha_mcp/mcp");
    expect(byKey.get("finance-search")).toMatchObject({
      plugin: "finance-search",
      routeId: "finance_search_mcp/default",
    });
    expect(byKey.get("sec-search")).toMatchObject({
      plugin: "sec-search",
      routeId: "sec_search_mcp/default",
    });
    expect(byKey.get("jianwei")).toMatchObject({
      plugin: "jianwei",
      routeId: "jianwei_mcp/default",
    });
  });

  it("includes the ToolHub legal data plugins under plugin-prefixed keys", () => {
    expect(byKey.get("pkulaw-law-search")?.path).toBe("/api/v1/toolhub/mcp/pkulaw_mcp/mcp-law-search-service");
    expect(byKey.get("pkulaw-citation-check")?.path).toBe("/api/v1/toolhub/mcp/pkulaw_mcp/pku_citation_validator");
    expect(byKey.get("yuandian-law")?.path).toBe("/api/v1/toolhub/mcp/yuandian_mcp/law");
    expect(byKey.get("yuandian-case")?.path).toBe("/api/v1/toolhub/mcp/yuandian_mcp/case");
    expect(byKey.get("fatianshi-templates")?.path).toBe("/api/v1/toolhub/mcp/fatianshi_mcp/template");
    expect(byKey.get("mozlen")?.path).toBe("/api/v1/toolhub/mcp/mozlen_mcp/default");
    expect(byKey.get("zhihuiya-patent-value")?.path).toBe("/api/v1/toolhub/mcp/zhihuiya_mcp/patent-value");
    expect(byKey.get("zhihuiya-s-telecom-mcp-tools")?.path).toBe("/api/v1/toolhub/mcp/zhihuiya_mcp/s-telecom-mcp-tools");
  });

  it("skips local stdio-only plugins and retains the manual video-edit route", () => {
    expect(plugins.has("finance")).toBe(false);
    expect(plugins.has("legal")).toBe(false);
    expect(byKey.get("video-edit")).toMatchObject({
      routeId: "video_edit",
      path: "/api/v1/mcp/server/video_edit",
    });
  });

  it("has unique keys and canonical paths for every entry", () => {
    const keys = new Set<string>();
    for (const s of servers) {
      expect(keys.has(s.key)).toBe(false);
      keys.add(s.key);
      expect(cataloguePathError(s.path, s.routeId)).toBeNull();
    }
  });
});

describe("cataloguePathError", () => {
  it("accepts legacy and ToolHub canonical paths", () => {
    expect(cataloguePathError("/api/v1/mcp/server/video_edit", "video_edit")).toBeNull();
    expect(cataloguePathError("/api/v1/mcp/server/finance_tianyancha", "finance_tianyancha")).toBeNull();
    expect(cataloguePathError("/api/v1/toolhub/mcp/wind_mcp/stock", "wind_mcp/stock")).toBeNull();
    expect(cataloguePathError("/api/v1/toolhub/mcp/zhihuiya_mcp/s-telecom-mcp-tools", "zhihuiya_mcp/s-telecom-mcp-tools")).toBeNull();
  });

  it("rejects mismatched, malformed, and traversal paths", () => {
    const bad: Array<[string, string]> = [
      ["/api/v1/mcp/server/video_edit", "other_route"],
      ["/api/v1/mcp/server/a/b", "a/b"],
      ["/api/v1/mcp/server/", ""],
      ["/api/v1/mcp/server/video_edit/", "video_edit"],
      ["/api/v1/toolhub/mcp/wind_mcp", "wind_mcp"],
      ["/api/v1/toolhub/mcp/wind_mcp/stock/extra", "wind_mcp/stock/extra"],
      ["/api/v1/toolhub/mcp/../stock", "../stock"],
      ["/api/v1/toolhub/mcp/wind_mcp/stock?x=1", "wind_mcp/stock"],
      ["/api/v1/toolhub/mcp/wind_mcp/stock", "other_mcp/stock"],
      ["/evil/path", "wind_mcp/stock"],
    ];
    for (const [path, routeId] of bad) {
      expect(cataloguePathError(path, routeId)).not.toBeNull();
    }
  });
});
