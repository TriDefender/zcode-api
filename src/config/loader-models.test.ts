import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./loader.js";

const TMP = join(tmpdir(), `zcode-models-test-${Date.now()}`);

function load(yaml: string) {
  mkdirSync(TMP, { recursive: true });
  const path = join(TMP, "config.yaml");
  writeFileSync(path, yaml, "utf-8");
  return loadConfig(path);
}

beforeEach(() => {
  delete process.env.ZCODE_PROVIDER;
  delete process.env.ZCODE_PROXY_PORT;
});

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

const BASE = `server:
  port: 19091
  host: "127.0.0.1"
provider: zai
`;

describe("plan-aware default advertised models", () => {
  it("uses the coding-plan list (rev 47) when models is omitted", () => {
    const config = load(`${BASE}plan: coding-plan\n`);
    expect(config.models).toEqual(["glm-5.4", "glm-5.3", "glm-5.3-flash"]);
  });

  it("uses the start-plan gateway list when models is omitted", () => {
    const config = load(`${BASE}plan: start-plan\n`);
    // validate() appends defaultModel (glm-5.3) when it is not already listed.
    expect(config.models).toEqual(["glm-5.4", "glm-5.3-flash", "glm-5.2", "glm-5-turbo", "glm-5.3"]);
  });

  it("still lets an explicit models list win", () => {
    const config = load(`${BASE}plan: coding-plan\nmodels:\n  - glm-4.6\n`);
    // validate() always appends defaultModel (glm-5.3) when the list omits it.
    expect(config.models).toEqual(["glm-4.6", "glm-5.3"]);
  });
});
