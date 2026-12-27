/**
 * Pinned model catalog for GLM coding plan.
 *
 * Hardcoded to the exact models available on the Z.AI / Bigmodel coding-plan
 * tier. This replaces the previous `_reverse/models_catalog.json` import,
 * removing that runtime dependency. Update this list when new GLM models are
 * released or specs change.
 *
 */
import type { ModelDef } from "./types.js";

/** All models available on the GLM coding plan, pinned with verified specs. */
export const MODELS: ModelDef[] = [
  // Specs synced to ZCode 3.11.2 `_reverse/models_catalog.json` (zai/bigmodel
  // entries are identical): contextWindow + maxOutputTokens per model.
  // Order is a deliberate deviation from the upstream catalog: current-gen
  // defaults lead the advertised list; consumers are id-keyed, not positional.
  //
  // GLM-5.4 / GLM-5.3 (2026-12-14): specs from the ZCode 4.2.0 bundled
  // provider config (zcode-builtin revision 53). Rules overlay, later match
  // wins, and each modelMatch is anchored `^(?:pattern)$` (`Dun`). The
  // generic `glm[^/]*` rule is still 1M / 128K / image+video+pdf /
  // low·high·max; `.*glm-5\.4.*` and the end-anchored `.*glm-5\.3` then
  // lower contextWindow to 500K. The end anchor does NOT match
  // glm-5.3-flash, so flash stays on the `.*glm-5\.3.*` 1M rule and the
  // flash rule turns vision back on. Highspeed-card lists remain
  // GLM-5.3 + GLM-5.3-Flash. RULE-SOURCED, not live-measured.
  //
  // Effort channel live-verified (coding-plan, 2026-11-25): glm-5.4 output
  // grew monotonically with reasoning_effort (low 58 → high 289 → max 411).
  { id: "glm-5.4", name: "GLM 5.4", contextWindow: 500_000, maxOutputTokens: 128_000, reasoning: true, vision: true },
  { id: "glm-5.3", name: "GLM 5.3", contextWindow: 500_000, maxOutputTokens: 128_000, reasoning: true },
  // start-plan gateway serves the -flash variant (used by claimed trial plans
  // like the weekend package); advertised so client-side discovery lists it.
  // Multimodal (text + image input). Context stays 1M — see the anchor note above.
  { id: "glm-5.3-flash", name: "GLM 5.3 Flash", contextWindow: 1_000_000, maxOutputTokens: 128_000, reasoning: true, vision: true },
  // glm-5.2 is absent from the 3.11.2 catalog (kept for forwarding compatibility).
  { id: "glm-5.2", name: "GLM 5.2", contextWindow: 1_000_000, maxOutputTokens: 128_000, reasoning: true },
  { id: "glm-5.1", name: "GLM 5.1", contextWindow: 200_000, maxOutputTokens: 64_000, reasoning: true },
  { id: "glm-5", name: "GLM 5", contextWindow: 200_000, maxOutputTokens: 64_000, reasoning: true },
  { id: "glm-5-turbo", name: "GLM 5 Turbo", contextWindow: 200_000, maxOutputTokens: 64_000, reasoning: true },
  { id: "glm-5v-turbo", name: "GLM 5V Turbo", contextWindow: 200_000, maxOutputTokens: 131_072, vision: true },
  { id: "glm-4.7", name: "GLM 4.7", contextWindow: 200_000, maxOutputTokens: 131_072, reasoning: true },
  { id: "glm-4.6", name: "GLM 4.6", contextWindow: 200_000, maxOutputTokens: 131_072, reasoning: true },
  { id: "glm-4.6v", name: "GLM 4.6V", contextWindow: 131_072, maxOutputTokens: 32_768, vision: true },
  { id: "glm-4.5-air", name: "GLM 4.5 Air", contextWindow: 131_072, maxOutputTokens: 98_304, reasoning: true },
];

/**
 * Default advertised list for `/v1/models` and the webui picker, used when
 * config.yaml omits `models:` (mirrored by loader DEFAULTS.MODELS). Mirrors
 * the bundled ZCode 4.2.1 rev53 coding-plan provider rule
 * `account:{zai|bigmodel}-individual-coding-plan.config.builtinModelIds`
 * (GLM-5.4 / GLM-5.3 / GLM-5.3-Flash). Runtime hot-updates from the remote
 * zcode-builtin provider config (`resolveEffectiveModelIds`) when models are
 * not explicitly pinned in YAML. Do not trim MODELS itself to match: the
 * translator still needs the full catalog for maxOutputTokens clamps and
 * reasoning detection on unadvertised (but forwardable) models.
 */
export const ADVERTISED_MODEL_IDS: readonly string[] = ["glm-5.4", "glm-5.3", "glm-5.3-flash"];
