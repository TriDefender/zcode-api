/**
 * OpenAI → Anthropic request translator and Anthropic → OpenAI response translator.
 */
import type {
  OpenAIChatRequest,
  OpenAIChatResponse,
  OpenAIUsage,
  OpenAIMessage,
  OpenAIContentPart,
  OpenAIToolDefinition,
  AnthropicMessagesRequest,
  AnthropicMessagesResponse,
  AnthropicMessage,
  AnthropicContentBlock,
  AnthropicToolDefinition,
  AnthropicThinkingConfig,
  AnthropicUsage,
  AnthropicOutputConfig,
} from "./types.js";
import { MODELS } from "../provider/models.js";
import {
  isGlm53Model,
  isGlm52Model,
  normalizeGlm53Effort,
  normalizeGlm52Effort,
  buildGlm53Reasoning,
  clampGlm53BudgetToModel,
  GLM53_MIN_THINKING_BUDGET,
} from "../provider/reasoning.js";

/** Default max_tokens if the OpenAI request doesn't specify one. */
const DEFAULT_MAX_TOKENS = 4096;

/** Translate an OpenAI chat request into an Anthropic messages request. */
export function translateRequestOpenAIToAnthropic(req: OpenAIChatRequest): AnthropicMessagesRequest {
  const systemMessages = req.messages.filter((m) => m.role === "system" || m.role === "developer");
  const nonSystemMessages = req.messages.filter((m) => m.role !== "system" && m.role !== "developer");

  const system = systemMessages.length > 0
    ? systemMessages.map((m) => extractText(m)).join("\n\n")
    : undefined;

  const anthropicMessages = translateMessagesWithToolCoalescing(nonSystemMessages);

  const result: AnthropicMessagesRequest = {
    model: req.model,
    messages: anthropicMessages,
    max_tokens: req.max_completion_tokens ?? req.max_tokens ?? resolveDefaultMaxTokens(req.model),
  };

  if (system) result.system = system;
  if (req.temperature !== undefined) result.temperature = req.temperature;
  if (req.top_p !== undefined) result.top_p = req.top_p;
  if (req.stream !== undefined) result.stream = req.stream;
  if (req.stop) result.stop_sequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  if (isGlm53Model(req.model)) {
    const { thinking, output_config } = translateGlm53Reasoning(req);
    result.thinking = thinking;
    if (output_config) result.output_config = output_config;
  } else if (isGlm52Model(req.model) && req.reasoning_effort !== undefined) {
    // GLM-5.2 rev53 effort channel (disabled|high|max) — only when the caller
    // actually expressed reasoning_effort; thinking-only requests keep the
    // generic reasoning-model path (budget/adaptive semantics unchanged).
    const { thinking, output_config } = translateGlm52Reasoning(req);
    result.thinking = thinking;
    if (output_config) result.output_config = output_config;
  } else {
    const thinking = translateThinking(req);
    if (thinking) result.thinking = thinking;
  }
  applyAnthropicThinkingCompat(result);
  if (req.tools?.length && req.tool_choice !== "none") {
    result.tools = req.tools.map(translateToolOpenAIToAnthropic);
  }
  if (req.tool_choice !== undefined && req.tool_choice !== "none") {
    const translated = translateToolChoice(req.tool_choice);
    if (translated) result.tool_choice = translated;
  }
  // OpenAI's `parallel_tool_calls:false` lives inside Anthropic's `tool_choice`
  // as `disable_parallel_tool_use` — there is no top-level equivalent. Dropping
  // it lets the model emit parallel tool_use blocks that sequential-execution
  // clients cannot process (issue #65). Only meaningful when tools survive
  // translation; `true`/omitted is the upstream default and is not serialized.
  if (result.tools?.length && req.parallel_tool_calls === false) {
    result.tool_choice = {
      ...(result.tool_choice ?? { type: "auto" as const }),
      disable_parallel_tool_use: true,
    };
  }

  return result;
}

/**
 * Post-pass mirroring the bundle's anthropic request-builder compat rules
 * (applied AFTER thinking injection, exactly like the SDK does):
 *   - thinking enabled → `temperature`, `top_k`, `top_p` are VOIDED (the
 *     upstream rejects sampling params alongside extended thinking; the real
 *     client never sends the combination);
 *   - thinking enabled without a budget → default budget 1024;
 *   - thinking enabled → `max_tokens += budget`, clamped to the model's
 *     catalog maxOutputTokens (real traffic always carries the additive
 *     total — the budget is spent on top of the answer allowance);
 *   - no thinking + `temperature` + `top_p` both set → `top_p` voided
 *     (SDK: "topP is not supported when temperature is set").
 */
function applyAnthropicThinkingCompat(result: AnthropicMessagesRequest): void {
  const thinking = result.thinking;
  const enabled = thinking?.type === "enabled" || thinking?.type === "adaptive";
  if (!enabled || !thinking) {
    if (result.temperature !== undefined && result.top_p !== undefined) {
      delete result.top_p;
    }
    return;
  }
  let budget = thinking.budget_tokens;
  if (thinking.type === "enabled" && (budget === undefined || !Number.isFinite(budget))) {
    budget = GLM53_MIN_THINKING_BUDGET;
    thinking.budget_tokens = budget;
  }
  delete result.temperature;
  delete result.top_k;
  delete result.top_p;
  const effective = budget ?? 0;
  result.max_tokens = result.max_tokens + effective;
  const modelMax = MODELS.find((m) => m.id === result.model)?.maxOutputTokens;
  if (modelMax !== undefined && result.max_tokens > modelMax) result.max_tokens = modelMax;
}

function translateThinking(req: OpenAIChatRequest): AnthropicThinkingConfig | undefined {
  const explicit = req.thinking;
  if (explicit && typeof explicit === "object") {
    if (explicit.type === "disabled") return { type: "disabled" };
    if (explicit.type === "enabled" || explicit.type === "adaptive") {
      const budget = explicit.budget_tokens ?? explicit.budgetTokens;
      return {
        type: explicit.type,
        ...(typeof budget === "number" && Number.isFinite(budget) && budget > 0
          ? { budget_tokens: Math.floor(budget) }
          : {}),
        ...(explicit.type === "adaptive" && typeof explicit.display === "boolean"
          ? { display: explicit.display }
          : {}),
      };
    }
  }
  if (req.reasoning_effort === "none") return { type: "disabled" };
  // Catalog "enabled" default for reasoning models (glm-5.1/5/4.x): thinking
  // on with the SDK's default 1024 budget — the bundle's builder forces a
  // budget whenever thinking is enabled, never a bare {type:"enabled"}.
  if (isReasoningModel(req.model)) return { type: "enabled", budget_tokens: GLM53_MIN_THINKING_BUDGET };
  return undefined;
}

function isReasoningModel(model: string): boolean {
  return MODELS.some((m) => m.id === model && m.reasoning === true);
}

/**
 * Resolve the max_tokens fallback when the OpenAI client omits it.
 *
 * Mirrors the bundle's `Z = maxOutputTokens ?? modelDefault`: the real client
 * falls back to the model's CATALOG maxOutputTokens ceiling (e.g. 128,000 for
 * glm-5.3, 131,072 for glm-4.6, 64,000 for glm-5.1) — never a small generic
 * constant. Falls back to the generic default only for model ids that aren't
 * in the catalog.
 */
function resolveDefaultMaxTokens(model: string): number {
  const catalogEntry = MODELS.find((m) => m.id === model);
  return catalogEntry?.maxOutputTokens ?? DEFAULT_MAX_TOKENS;
}

/**
 * Build the `thinking` + `output_config` pair for a GLM-5.3 family request.
 *
 * `output_config.effort` is the only channel the Anthropic upstream honors
 * for this family — bare `reasoning_effort` is silently ignored — so every
 * GLM-5.3 request gets an explicit effort level, defaulting to ZCode's
 * catalog default (`max`) rather than falling through to a near-zero
 * upstream default. `reasoning_effort:"none"` maps to `"low"` here (via
 * `normalizeGlm53Effort`) instead of `{type:"disabled"}`: disabling does not
 * actually work for plain glm-5.3 (54 chars of thinking still came back in
 * live testing), so routing it through the effort channel is the closer
 * approximation across the whole family.
 *
 * An explicit `req.thinking:{type:"disabled"}` is still forwarded as-is
 * (rather than overridden to an effort level) since it does work for
 * glm-5.3-flash, and is the closest available signal for plain glm-5.3.
 * An explicit `req.thinking` budget is respected over the effort-level
 * default budget, but `output_config.effort` is still attached — without it
 * the upstream runs at its own near-zero default regardless of budget.
 */
function translateGlm53Reasoning(
  req: OpenAIChatRequest,
): { thinking: AnthropicThinkingConfig; output_config?: AnthropicOutputConfig } {
  const explicit = req.thinking;
  if (explicit && typeof explicit === "object" && explicit.type === "disabled") {
    return { thinking: { type: "disabled" } };
  }

  const effort = normalizeGlm53Effort(req.reasoning_effort);
  const base = buildGlm53Reasoning(effort);

  let budget: number = base.thinking.budget_tokens;
  if (explicit && typeof explicit === "object" && (explicit.type === "enabled" || explicit.type === "adaptive")) {
    const explicitBudget = explicit.budget_tokens ?? explicit.budgetTokens;
    if (typeof explicitBudget === "number" && Number.isFinite(explicitBudget)) {
      // Floor before the positivity test, not after: JSON permits a fractional
      // budget, and a value like 0.5 passes `> 0` yet floors to 0 — which would
      // hand the upstream `budget_tokens: 0`.
      const floored = Math.floor(explicitBudget);
      if (floored > 0) budget = floored;
    }
  }

  // Catalog-patch clamp: budget vs the MODEL ceiling (not the request's
  // max_tokens). The request-level split is handled by the SDK-mirror
  // applyAnthropicThinkingCompat (max_tokens += budget, capped at model max).
  const modelMax = MODELS.find((m) => m.id === req.model)?.maxOutputTokens;
  const fitted = clampGlm53BudgetToModel(budget, modelMax);
  return {
    thinking: { type: "enabled", budget_tokens: fitted },
    output_config: base.output_config,
  };
}

/**
 * GLM-5.2 rev53 optionSpecs map: `disabled` → thinking disabled; `high`/`max`
 * → thinking enabled + output_config.effort (no `low` level). Only engaged
 * when the OpenAI client actually expresses an effort/thinking preference —
 * the default (no fields) keeps the generic reasoning-model path so existing
 * glm-5.2 callers keep their prior wire shape.
 */
function translateGlm52Reasoning(
  req: OpenAIChatRequest,
): { thinking: AnthropicThinkingConfig; output_config?: AnthropicOutputConfig } {
  const explicit = req.thinking;
  if (explicit && typeof explicit === "object" && explicit.type === "disabled") {
    return { thinking: { type: "disabled" } };
  }
  const effort = normalizeGlm52Effort(req.reasoning_effort);
  if (effort === "disabled") {
    return { thinking: { type: "disabled" } };
  }
  let budget: number = buildGlm53Reasoning(effort).thinking.budget_tokens;
  if (explicit && typeof explicit === "object" && (explicit.type === "enabled" || explicit.type === "adaptive")) {
    const explicitBudget = explicit.budget_tokens ?? explicit.budgetTokens;
    if (typeof explicitBudget === "number" && Number.isFinite(explicitBudget)) {
      const floored = Math.floor(explicitBudget);
      if (floored > 0) budget = floored;
    }
  }
  const modelMax = MODELS.find((m) => m.id === req.model)?.maxOutputTokens;
  const fitted = clampGlm53BudgetToModel(budget, modelMax);
  return {
    thinking: { type: "enabled", budget_tokens: fitted },
    output_config: { effort },
  };
}

function translateToolChoice(
  choice: "none" | "auto" | "required" | { type: "function"; function: { name: string | undefined } },
): { type: "auto" | "any" | "tool"; name?: string } | undefined {
  if (choice === "auto") return { type: "auto" };
  if (choice === "required") return { type: "any" };
  if (typeof choice === "object" && choice.type === "function") {
    return { type: "tool", name: choice.function.name };
  }
  return undefined;
}

/**
 * Translate non-system OpenAI messages into Anthropic messages, coalescing
 * consecutive `role:"tool"` messages into a single Anthropic `user` message
 * with multiple `tool_result` blocks (Anthropic's expected shape for parallel
 * tool results).
 */
function translateMessagesWithToolCoalescing(messages: OpenAIMessage[]): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (m.role === "tool" && m.tool_call_id) {
      const results: AnthropicContentBlock[] = [];
      while (i < messages.length) {
        const tool = messages[i];
        const toolCallId = tool.tool_call_id;
        if (tool.role !== "tool" || !toolCallId) break;
        results.push({
          type: "tool_result",
          tool_use_id: toolCallId,
          content: toolResultContent(tool),
        });
        i++;
      }
      out.push({ role: "user", content: results });
      continue;
    }
    out.push(translateMessageOpenAIToAnthropic(m));
    i++;
  }
  return out;
}

function translateMessageOpenAIToAnthropic(msg: OpenAIMessage): AnthropicMessage {
  if (msg.role === "assistant" && msg.tool_calls?.length) {
    const blocks: AnthropicContentBlock[] = [];
    const text = extractText(msg);
    if (text.length > 0) blocks.push({ type: "text", text });
    for (const tc of msg.tool_calls) {
      blocks.push({
        type: "tool_use",
        id: tc.id,
        name: tc.function.name,
        input: parseToolArguments(tc.function.arguments),
      });
    }
    return { role: "assistant", content: blocks };
  }
  return {
    role: msg.role === "assistant" ? "assistant" : "user",
    content: translateContentOpenAIToAnthropic(msg),
  };
}

function parseToolArguments(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function toolResultContent(msg: OpenAIMessage): string | AnthropicContentBlock[] {
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  if (msg.content.every((c) => c.type === "text")) {
    const joined = msg.content.map((c) => c.text ?? "").join("");
    return joined;
  }
  return msg.content.map((c) => {
    if (c.type === "text") return { type: "text" as const, text: c.text ?? "" };
    if (c.type === "image_url" && c.image_url?.url) {
      return imageUrlToAnthropicBlock(c.image_url.url);
    }
    if (c.type === "video_url" && c.video_url?.url) {
      return videoUrlToAnthropicBlock(c.video_url.url);
    }
    if (c.type === "file") {
      return filePartToAnthropicDocument(c);
    }
    return { type: "text" as const, text: "" };
  });
}

function parseDataUrl(url: string): { mediaType: string; data: string } | undefined {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
  if (!m) return undefined;
  return { mediaType: m[1], data: m[2] };
}

/**
 * Map an OpenAI `image_url` string to an Anthropic image block.
 *
 * `data:` base64 URLs become inline base64 sources; http(s) URLs become
 * url-source image blocks — the same two shapes the ZCode client emits
 * (`image-data` → base64 source, `image-url` → url source). Anything else
 * (non-base64 data URLs, exotic schemes) degrades to a text block carrying
 * the URL verbatim rather than emitting a block the upstream would reject.
 * OpenAI's `detail` hint has no Anthropic equivalent and is dropped.
 */
function imageUrlToAnthropicBlock(url: string): AnthropicContentBlock {
  const parsed = parseDataUrl(url);
  if (parsed) {
    return {
      type: "image",
      source: { type: "base64", media_type: parsed.mediaType, data: parsed.data },
    };
  }
  if (/^https?:\/\//i.test(url)) {
    return { type: "image", source: { type: "url", url } };
  }
  return { type: "text", text: url };
}

/**
 * Map an OpenAI `video_url` part to an Anthropic video block.
 *
 * The ZCode-plan Anthropic gateway accepts base64-source video blocks even
 * though the public open-platform API documents URL-only video input (live
 * verified 2026-10-03: glm-5.3-flash via `zcode.z.ai/api/v1/zcode-plan`
 * correctly described a base64 test clip sent as
 * `{type:"video",source:{type:"base64",...}}` — the shape the official client
 * emits). Same two-shape rule as images: data: base64 URL → inline source,
 * http(s) → url source, anything else degrades to a text block carrying the
 * URL verbatim rather than a block the upstream would reject.
 */
function videoUrlToAnthropicBlock(url: string): AnthropicContentBlock {
  const parsed = parseDataUrl(url);
  if (parsed) {
    return {
      type: "video",
      source: { type: "base64", media_type: parsed.mediaType, data: parsed.data },
    };
  }
  if (/^https?:\/\//i.test(url)) {
    return { type: "video", source: { type: "url", url } };
  }
  return { type: "text", text: url };
}

/**
 * Map an OpenAI `file` part to an Anthropic document block.
 *
 * `file_data` data URLs become base64-source documents with the data-URL media
 * type preserved (the OpenAI ecosystem only realistically sends PDFs here —
 * the official client hard-codes `application/pdf` for the same translation);
 * http(s) URLs become url-source documents. A bare `file_id` or unparseable
 * `file_data` degrades to a text block carrying whatever identifying info the
 * part still has — an OpenAI-hosted file_id has no fetchable payload here, and
 * silently dropping the part would leave the model answering questions about a
 * document it never saw.
 */
function filePartToAnthropicDocument(part: OpenAIContentPart): AnthropicContentBlock {
  const file = part.file;
  const fileData = file?.file_data;
  if (fileData) {
    const parsed = parseDataUrl(fileData);
    if (parsed) {
      return {
        type: "document",
        source: { type: "base64", media_type: parsed.mediaType, data: parsed.data },
        ...(file?.filename ? { title: file.filename } : {}),
      };
    }
    if (/^https?:\/\//i.test(fileData)) {
      return {
        type: "document",
        source: { type: "url", url: fileData },
        ...(file?.filename ? { title: file.filename } : {}),
      };
    }
  }
  return { type: "text", text: file?.filename ?? fileData ?? "" };
}

/**
 * Convert an Anthropic usage block into OpenAI's cache-inclusive usage
 * semantics — the counterpart of `openaiUsageToAnthropic`.
 *
 * Anthropic reports the fresh (uncached) input in `input_tokens` and keeps the
 * three buckets mutually exclusive; OpenAI's `prompt_tokens` is *inclusive* of
 * cache hits. So prompt = input + cache_read + cache_creation, with the cache
 * read additionally surfaced through the standard `prompt_tokens_details`.
 * The Anthropic-style cache fields are deliberately not mirrored onto the
 * OpenAI usage object — strict-schema clients reject unknown members.
 *
 * Totals round-trip exactly; buckets do not. OpenAI has no cache-creation
 * member, so a converted-and-converted-back usage reclassifies those tokens as
 * fresh input. `prompt_tokens` and `total_tokens` stay correct either way.
 */
export function anthropicUsageToOpenAI(usage: AnthropicUsage | undefined): OpenAIUsage {
  const inputTokens = usage?.input_tokens ?? 0;
  const outputTokens = usage?.output_tokens ?? 0;
  const cacheRead = usage?.cache_read_input_tokens ?? 0;
  const cacheCreation = usage?.cache_creation_input_tokens ?? 0;
  const promptTokens = inputTokens + cacheRead + cacheCreation;

  return {
    prompt_tokens: promptTokens,
    completion_tokens: outputTokens,
    total_tokens: promptTokens + outputTokens,
    // Presence-preserving: an upstream explicitly reporting 0 cache reads stays
    // distinguishable from one reporting no cache breakdown at all.
    ...(usage?.cache_read_input_tokens != null
      ? { prompt_tokens_details: { cached_tokens: cacheRead } }
      : {}),
  };
}

/** Translate an Anthropic messages response into an OpenAI chat completion response. */
export function translateResponseAnthropicToOpenAI(
  resp: AnthropicMessagesResponse,
  model: string,
): OpenAIChatResponse {
  const textBlocks = resp.content.filter((b) => b.type === "text");
  const toolUseBlocks = resp.content.filter((b) => b.type === "tool_use");
  const thinkingBlocks = resp.content.filter((b) => b.type === "thinking");

  const content = textBlocks.map((b) => (b as any).text).join("") || null;
  const reasoningContent = thinkingBlocks.map((b) => (b as any).thinking ?? "").join("") || undefined;
  const toolCalls = toolUseBlocks.length > 0
    ? toolUseBlocks.map((b) => ({
        id: (b as any).id,
        type: "function" as const,
        function: {
          name: (b as any).name,
          arguments: JSON.stringify((b as any).input ?? {}),
        },
      }))
    : undefined;

  const finishReason = mapStopReasonToFinishReason(resp.stop_reason);

  return {
    id: resp.id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content,
        ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: finishReason,
    }],
    usage: anthropicUsageToOpenAI(resp.usage),
  };
}

function extractText(msg: OpenAIMessage): string {
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("");
  }
  return "";
}

function translateContentOpenAIToAnthropic(msg: OpenAIMessage): string | AnthropicContentBlock[] {
  if (typeof msg.content === "string") return msg.content;
  if (msg.content === null) return "";
  if (Array.isArray(msg.content)) {
    return msg.content.map((c) => {
      if (c.type === "text") return { type: "text" as const, text: c.text ?? "" };
      if (c.type === "image_url" && c.image_url?.url) {
        return imageUrlToAnthropicBlock(c.image_url.url);
      }
      if (c.type === "video_url" && c.video_url?.url) {
        return videoUrlToAnthropicBlock(c.video_url.url);
      }
      if (c.type === "file") {
        return filePartToAnthropicDocument(c);
      }
      return { type: "text" as const, text: "" };
    });
  }
  return "";
}

function translateToolOpenAIToAnthropic(tool: OpenAIToolDefinition): AnthropicToolDefinition {
  return {
    name: tool.function.name,
    ...(tool.function.description ? { description: tool.function.description } : {}),
    ...(tool.function.parameters ? { input_schema: tool.function.parameters } : {}),
  };
}

function mapStopReasonToFinishReason(
  stopReason: string | null | undefined,
): "stop" | "length" | "tool_calls" | "content_filter" | null {
  switch (stopReason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    default:
      return null;
  }
}
