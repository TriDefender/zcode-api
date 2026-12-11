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
  // Specs synced to the ZCode 4.2.0 provider config
  // (`resources/config/provider/zcode-builtin.json`, revision 53):
  // contextWindow + maxOutputTokens per model. Order is a deliberate
  // deviation from the upstream catalog: current-gen defaults lead the
  // advertised list; consumers are id-keyed, not positional.
  //
  // GLM-5.4 / GLM-5.3 / GLM-5.3-Flash (2026-12-11, rev 53): all three now
  // resolve to 500K context. rev 53 keeps the generic `glm[^/]*` rule at 1M
  // but appends `.*glm-5\.4.*` and `.*glm-5\.3` overrides that lower
  // contextWindow to 500K (the latter also matches the -flash variant).
  // GLM-5.4 keeps the generic rule's image+video+pdf input and
  // reasoningLevel low·high·max, hence vision:true. GLM-5.3 remains
  // text-only (its `.*glm-5\.3.*` rule sets image/video/pdf false), and
  // -flash re-enables all three. Highspeed-card lists remain GLM-5.3 +
  // GLM-5.3-Flash.
  //
  // Effort channel live-verified (coding-plan, 2026-11-25): glm-5.4 output
  // grew monotonically with reasoning_effort (low 58 → high 289 → max 411
  // tokens). Context/output remain RULE-SOURCED: rev 53 sets 500K/128K.
  { id: "glm-5.4", name: "GLM 5.4", contextWindow: 500_000, maxOutputTokens: 128_000, reasoning: true, vision: true },
  { id: "glm-5.3", name: "GLM 5.3", contextWindow: 500_000, maxOutputTokens: 128_000, reasoning: true },
  // start-plan gateway serves the -flash variant (used by claimed trial plans
  // like the weekend package); advertised so client-side discovery lists it.
  // Multimodal (text + image input).
  { id: "glm-5.3-flash", name: "GLM 5.3 Flash", contextWindow: 500_000, maxOutputTokens: 128_000, reasoning: true, vision: true },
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
 * Advertised defaults per plan, from zcode-builtin rev 53
 * (`resources/config/provider/zcode-builtin.json`): the coding-plan providers
 * list GLM-5.4/5.3/5.3-Flash, while the start-plan gateway lists
 * GLM-5.4/5.3-Flash/5.2/5-Turbo. An explicit `models:` in config.yaml always
 * wins. Single source for the loader and the advertised face.
 */
export const DEFAULT_MODELS_BY_PLAN = {
  "coding-plan": ["glm-5.4", "glm-5.3", "glm-5.3-flash"],
  "start-plan": ["glm-5.4", "glm-5.3-flash", "glm-5.2", "glm-5-turbo"],
} as const;

/**
 * Default advertised list for `/v1/models` and the webui picker, used when
 * config.yaml omits `models:` (derived from the coding-plan list above). Do not
 * trim MODELS itself to match: the translator still needs the full catalog
 * for maxOutputTokens clamps and reasoning detection on unadvertised (but
 * forwardable) models. The live advertised list is config.models —
 * handleListModels enriches it with MODELS catalog metadata.
 */
export const ADVERTISED_MODEL_IDS: readonly string[] = DEFAULT_MODELS_BY_PLAN["coding-plan"];
