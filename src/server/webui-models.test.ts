import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { ADVERTISED_MODEL_IDS } from "../provider/models.js";

describe("webui model fallback", () => {
  it("mirrors the advertised model list", () => {
    const markup = readFileSync(new URL("./webui.txt", import.meta.url), "utf8");
    const block = markup.match(/var KNOWN_MODELS = \[([\s\S]*?)\];/);
    expect(block).not.toBeNull();
    const ids = [...block![1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(ids).toEqual([...ADVERTISED_MODEL_IDS]);
  });
});
