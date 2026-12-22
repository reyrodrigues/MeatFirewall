/**
 * The LLM host presets (plan §4.5). Pure data and small helpers: the UI and the core both read it.
 * No preset is a default or a recommendation; the order below only groups them.
 *
 * `unverified` lists what was not confirmed against the host's own documentation on 2026-12-21 (the plans: 2026-12-22).
 * No host was called with a real key.
 */
import type { ConnectionKind } from "./llm.ts"

export type ProviderGroup = "frontier" | "app" | "plan" | "router" | "europe" | "china" | "cloud" | "own"

/** Where the model list comes from. "manual": the person types ids (the list, if any, is not usable). "app": the program itself. */
export type ModelListing = "anthropic" | "openai" | "manual" | "app"

/** The programs a "cli" connection can run, by the name of their command. */
export type CliTool = "claude" | "agy" | "codex"

/** How a reasoning effort level is put on the wire. */
export type EffortStyle =
  | "output_config" // Anthropic: output_config.effort
  | "reasoning_effort" // OpenAI-style top-level string
  | "reasoning_object" // OpenRouter: reasoning: { effort }

export interface ProviderPreset {
  id: string
  name: string
  group: ProviderGroup
  kind: ConnectionKind
  /** For kind "cli": the command to run. */
  cli?: CliTool
  /** May hold `{placeholders}`, filled by `resolveBaseUrl`. Empty for "custom" and for kind "cli". */
  baseUrl: string
  /** Alternatives to `baseUrl` for hosts with regions. The first is `baseUrl`. */
  regions?: { id: string; label: string; baseUrl: string }[]
  /** Where to create a key; null when there is no such page. */
  keyUrl: string | null
  keyRequired: boolean
  auth: "bearer" | "x-api-key" | "api-key"
  modelListing: ModelListing
  /** A path that fails without a valid key, for hosts whose model list is public. */
  keyCheckPath?: string
  effort: EffortStyle
  maxTokensParam: "max_tokens" | "max_completion_tokens"
  /** Sent with every request; each is dropped if the host rejects it. */
  extraBody?: Record<string, unknown>
  /** Sent when the connection is `zdrOnly`. Never dropped: a rejection is an error. */
  zdrBody?: Record<string, unknown>
  /** Ask for token usage with `stream_options.include_usage`. */
  streamUsage: boolean
  /** Send a model's reasoning back with the turns that produced it (needed for tool turns on some hosts). */
  replayReasoning: boolean
  /** Calls at once unless the connection says otherwise. */
  defaultParallel: number
  /** How this host treats data, in words for people. */
  privacy: string
  /** Shown prominently when the host's terms may not allow this app. */
  termsWarning?: string
  notes: string[]
  unverified: string[]
}

type Input = Omit<
  ProviderPreset,
  | "kind" | "keyRequired" | "auth" | "modelListing" | "effort" | "maxTokensParam"
  | "streamUsage" | "replayReasoning" | "defaultParallel" | "notes" | "unverified"
> & Partial<ProviderPreset>

const preset = (p: Input): ProviderPreset => ({
  kind: "openai-compatible",
  keyRequired: true,
  auth: "bearer",
  modelListing: "openai",
  effort: "reasoning_effort",
  maxTokensParam: "max_tokens",
  streamUsage: true,
  replayReasoning: true,
  defaultParallel: 3,
  notes: [],
  unverified: [],
  ...p,
})

/** Runs the program already on this computer, with whatever sign-in it has. */
const app = (p: Pick<ProviderPreset, "id" | "name" | "privacy" | "notes" | "unverified"> & { cli: CliTool; termsWarning: string }): ProviderPreset =>
  preset({ ...p, group: "app", kind: "cli", baseUrl: "", keyUrl: null, keyRequired: false, modelListing: "app", defaultParallel: 2 })

const region = (id: string, label: string, baseUrl: string) => ({ id, label, baseUrl })

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  preset({
    id: "anthropic", name: "Claude", group: "frontier", kind: "anthropic",
    baseUrl: "https://api.anthropic.com",
    keyUrl: "https://platform.claude.com/settings/keys",
    auth: "x-api-key", modelListing: "anthropic", effort: "output_config",
    privacy: "Retention is set by your Anthropic organization. Some models require 30-day retention.",
    unverified: ["key page URL"],
  }),
  preset({
    id: "openai", name: "OpenAI", group: "frontier",
    baseUrl: "https://api.openai.com/v1",
    keyUrl: "https://platform.openai.com/api-keys",
    maxTokensParam: "max_completion_tokens",
    extraBody: { store: false },
    replayReasoning: false,
    privacy: "Requests ask not to be stored (store: false). Zero data retention is an account arrangement.",
    notes: ["The model list reports ids only, so context size, effort levels and tool support show as unknown."],
    unverified: ["base URL", "key page URL"],
  }),
  preset({
    id: "gemini", name: "Google Gemini", group: "frontier",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    keyUrl: "https://aistudio.google.com/apikey",
    privacy: "Set by your Google project and billing tier.",
    notes: ["Thought signatures on tool calls are sent back as received."],
    unverified: ["key page URL", "the thought-signature field (extra_content) is from community reports only", "stream_options support", "model list shape"],
  }),
  preset({
    id: "azure-openai", name: "Azure OpenAI", group: "frontier",
    baseUrl: "https://{resource}.openai.azure.com/openai/v1",
    keyUrl: "https://portal.azure.com/",
    auth: "api-key", modelListing: "manual", maxTokensParam: "max_completion_tokens",
    replayReasoning: false,
    privacy: "Set by your Azure subscription.",
    notes: ["Enter your deployment names as the models.", "A *.services.ai.azure.com/openai/v1 address also works."],
    unverified: ["that GET /models works as a key check", "key page URL"],
  }),
  app({
    id: "claude-code", name: "Claude Code", cli: "claude",
    privacy: "Set by the account Claude Code is signed in to.",
    termsWarning:
      "Anthropic lets you sign in to Claude Code with your own plan, but does not let other apps route requests through a plan on your behalf. Its terms do not say which applies to an app that starts your own Claude Code. If that is a concern, use the Claude API instead.",
    notes: ["Briefs only: chat and voice are off.", "Briefs count against the limits of your Claude plan.", "It runs without tools, hooks or your CLAUDE.md, and saves no session."],
    unverified: ["that the terms allow this use"],
  }),
  app({
    id: "antigravity", name: "Antigravity", cli: "agy",
    privacy: "Set by the account Antigravity is signed in to. It can search the web, which cannot be turned off.",
    termsWarning:
      "Google allows other apps to run the unmodified Antigravity CLI, but not to use it as a raw model proxy. Its terms do not say which of the two writing briefs is.",
    notes: ["Briefs only: chat and voice are off.", "Briefs count against your Antigravity quota, and each adds about 18,000 tokens of its own instructions.", "It may not read files, run commands or open pages. Its conversation is deleted afterwards."],
    unverified: ["that the terms allow this use"],
  }),
  app({
    id: "codex", name: "Codex", cli: "codex",
    privacy: "Set by the account Codex is signed in to.",
    termsWarning:
      "OpenAI recommends an API key for running Codex from other programs. Its documentation does not say whether an app may run it on your ChatGPT plan.",
    notes: ["Briefs only: chat and voice are off.", "Briefs count against the limits of your ChatGPT plan.", "It runs read-only without a shell or your config.toml, and saves no session."],
    unverified: ["that the terms allow this use", "everything: written from the documentation, never run against a real Codex"],
  }),
  preset({
    id: "openrouter", name: "OpenRouter", group: "router",
    baseUrl: "https://openrouter.ai/api/v1",
    keyUrl: "https://openrouter.ai/settings/keys",
    keyCheckPath: "/key",
    effort: "reasoning_object",
    zdrBody: { provider: { zdr: true, data_collection: "deny" } },
    privacy: "With “zero data retention only”, requests are routed to such endpoints and providers that collect data are refused.",
    unverified: ["key page URL"],
  }),
  preset({
    id: "deepinfra", name: "DeepInfra", group: "router",
    baseUrl: "https://api.deepinfra.com/v1/openai",
    keyUrl: "https://deepinfra.com/dash/api_keys",
    privacy: "Check DeepInfra's data policy.",
    unverified: ["key page URL", "retention policy", "model list fields", "reasoning field name", "whether the model list is public (which would weaken the key test)"],
  }),
  preset({
    id: "fireworks", name: "Fireworks", group: "cloud",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    keyUrl: "https://app.fireworks.ai/settings/users/api-keys",
    privacy: "Zero data retention for open models on chat completions, with no request setting needed.",
    unverified: ["key page URL", "model list endpoint and fields"],
  }),
  preset({
    id: "cerebras", name: "Cerebras", group: "cloud",
    baseUrl: "https://api.cerebras.ai/v1",
    keyUrl: "https://cloud.cerebras.ai/",
    maxTokensParam: "max_completion_tokens",
    extraBody: { reasoning_format: "parsed" },
    privacy: "Check your Cerebras account's data settings.",
    notes: ["The model list reports ids only."],
    unverified: ["key page URL", "retention policy"],
  }),
  preset({
    id: "groq", name: "Groq", group: "cloud",
    baseUrl: "https://api.groq.com/openai/v1",
    keyUrl: "https://console.groq.com/keys",
    maxTokensParam: "max_completion_tokens",
    extraBody: { reasoning_format: "parsed" },
    privacy: "Zero data retention is an account setting (Data Controls).",
    unverified: ["key page URL", "stream_options support"],
  }),
  preset({
    id: "together", name: "Together AI", group: "cloud",
    baseUrl: "https://api.together.ai/v1",
    keyUrl: "https://api.together.ai/settings/api-keys",
    privacy: "Zero data retention is an organization setting.",
    unverified: ["key page URL", "model list fields"],
  }),
  preset({
    id: "mistral", name: "Mistral", group: "europe",
    baseUrl: "https://api.mistral.ai/v1",
    keyUrl: "https://console.mistral.ai/api-keys",
    privacy: "Set in your Mistral account.",
    unverified: ["key page URL", "retention policy", "stream_options support"],
  }),
  preset({
    id: "zai", name: "Z.ai", group: "china",
    baseUrl: "https://api.z.ai/api/paas/v4",
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    extraBody: { thinking: { type: "enabled", clear_thinking: false } },
    privacy: "Check Z.ai's privacy policy.",
    unverified: ["key page URL", "retention policy", "the model list endpoint", "reasoning_effort support", "clear_thinking inside the thinking object"],
  }),
  preset({
    id: "qwen", name: "Qwen", group: "china",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    regions: [
      region("singapore", "Singapore", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"),
      region("us", "US (Virginia)", "https://dashscope-us.aliyuncs.com/compatible-mode/v1"),
      region("beijing", "China (Beijing)", "https://dashscope.aliyuncs.com/compatible-mode/v1"),
      region("hongkong", "China (Hong Kong)", "https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1"),
    ],
    keyUrl: "https://modelstudio.console.alibabacloud.com/",
    extraBody: { preserve_thinking: true },
    privacy: "Set by your Alibaba Cloud account and region.",
    notes: ["Keys are tied to a region."],
    unverified: ["key page URL", "model list endpoint", "retention policy"],
  }),
  preset({
    id: "deepseek", name: "DeepSeek", group: "china",
    baseUrl: "https://api.deepseek.com",
    keyUrl: "https://platform.deepseek.com/api_keys",
    privacy: "Check DeepSeek's privacy policy.",
    unverified: ["key page URL", "retention policy"],
  }),
  preset({
    id: "moonshot", name: "Moonshot", group: "china",
    baseUrl: "https://api.moonshot.ai/v1",
    regions: [
      region("international", "International", "https://api.moonshot.ai/v1"),
      region("china", "China", "https://api.moonshot.cn/v1"),
    ],
    keyUrl: "https://platform.kimi.ai/console/api-keys",
    privacy: "Check Moonshot's privacy policy.",
    unverified: ["key page URL", "China base URL", "retention policy"],
  }),
  preset({
    id: "qwen-token-plan", name: "Qwen Token Plan", group: "plan",
    baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    regions: [
      region("alibaba", "Alibaba Cloud", "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"),
      region("qwencloud", "Qwen Cloud", "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1"),
    ],
    keyUrl: "https://modelstudio.console.alibabacloud.com/",
    extraBody: { preserve_thinking: true },
    defaultParallel: 2,
    privacy: "Set by your Alibaba Cloud account.",
    termsWarning:
      "Alibaba's documentation limits this plan to interactive coding tools and forbids custom application backends and batch calls. " +
      "Using it here may get the subscription suspended or the key banned. Check the terms before connecting it.",
    notes: ["Needs a Token Plan key (sk-sp-…); ordinary keys are refused.", "Type the model ids if the list is empty."],
    unverified: ["key page URL"],
  }),
  preset({
    id: "kimi-coding-plan", name: "Kimi Coding Plan", group: "plan",
    baseUrl: "https://api.kimi.ai/coding/v1",
    regions: [
      region("international", "International", "https://api.kimi.ai/coding/v1"),
      region("china", "China", "https://api.kimi.com/coding/v1"),
    ],
    keyUrl: "https://www.kimi.com/code/console",
    defaultParallel: 2,
    privacy: "Check Kimi's privacy policy.",
    notes: [
      "Uses your Kimi membership. Needs a key from the Kimi Code Console; Moonshot keys are for another address.",
      "Kimi allows third-party development tools here, and points products and teams to Moonshot's pay-as-you-go API.",
      "If the list is empty, type a model id such as k3.1-pro, k3-256k or kimi-for-coding.",
    ],
    unverified: ["model list fields", "whether Kimi accepts a client it does not know"],
  }),
  preset({
    id: "mistral-vibe", name: "Mistral Vibe", group: "plan",
    baseUrl: "https://api.mistral.ai/v1",
    keyUrl: "https://console.mistral.ai/api-keys",
    defaultParallel: 2,
    privacy: "Set in your Mistral account.",
    notes: [
      "Pro and Team plans include a monthly allowance for calls from other apps. The free mode does not.",
      "After that, Mistral charges only if pay-as-you-go is on in your account.",
      "The same address and keys as Mistral.",
    ],
    unverified: ["key page URL", "stream_options support"],
  }),
  preset({
    id: "zai-coding-plan", name: "Z.ai Coding Plan", group: "plan",
    baseUrl: "https://api.z.ai/api/coding/paas/v4",
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    extraBody: { thinking: { type: "enabled", clear_thinking: false } },
    defaultParallel: 2,
    privacy: "Check Z.ai's privacy policy.",
    termsWarning:
      "Z.ai's terms limit this plan to the tools it lists, and this app is not one of them. They rule out calls from your own applications. " +
      "Using it here may get the plan limited, and after repeated violations the account banned. Check the terms before connecting it.",
    notes: ["If the list is empty, type a model id such as glm-5.4."],
    unverified: ["key page URL", "model list fields"],
  }),
  preset({
    id: "ollama", name: "Ollama", group: "own",
    baseUrl: "http://localhost:11434/v1",
    keyUrl: null, keyRequired: false,
    privacy: "Runs on your machine.",
    notes: ["The context size actually loaded is set in Ollama, so it shows as unknown here."],
  }),
  preset({
    id: "lmstudio", name: "LM Studio", group: "own",
    baseUrl: "http://localhost:1234/v1",
    keyUrl: null, keyRequired: false,
    privacy: "Runs on your machine.",
    unverified: ["stream_options support", "reasoning_effort support"],
  }),
  preset({
    id: "custom", name: "Other endpoint", group: "own",
    baseUrl: "",
    keyUrl: null, keyRequired: false,
    privacy: "Set by whoever runs the endpoint.",
    notes: ["Enter the address that /chat/completions (or, for an Anthropic endpoint, /v1/messages) sits under."],
  }),
]

export function getPreset(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === id)
}

/** The preset for a connection; an unknown id behaves like "custom". */
export function presetFor(connection: { presetId: string }): ProviderPreset {
  return getPreset(connection.presetId) ?? getPreset("custom")!
}

/** Names of the `{placeholders}` in a base URL template. */
export function baseUrlFields(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!)
}

/** Fills a template. Undefined when a value is missing or is not a plain host label. */
export function resolveBaseUrl(template: string, values: Record<string, string> = {}): string | undefined {
  let ok = true
  const url = template.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = values[name]?.trim() ?? ""
    if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,62})$/.test(value)) ok = false
    return value
  })
  return ok ? url : undefined
}

/** Loopback or private-network address: the only places plain http may go. `hostname` as `URL` gives it. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true
  if (host.includes(":")) return host === "::1" || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)
  // `URL` normalises every IPv4 spelling (hex, short forms) to dotted decimal.
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)
}

export type BaseUrlCheck = { ok: true; url: string } | { ok: false; reason: string }

/** Checks and normalises (no trailing slash) a connection's address. */
export function checkBaseUrl(input: string): BaseUrlCheck {
  const bad = (reason: string): BaseUrlCheck => ({ ok: false, reason })
  if (/[{}]/.test(input)) return bad("Fill in the missing part of the address.")
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    return bad("That is not a web address.")
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return bad("The address must start with https://.")
  if (url.username || url.password) return bad("Do not put a name or password in the address.")
  if (url.search || url.hash) return bad("The address must not contain ? or #.")
  if (url.protocol === "http:" && !isPrivateHost(url.hostname))
    return bad("Plain http is allowed only for this computer and private networks. Use https.")
  return { ok: true, url: url.href.replace(/\/+$/, "") }
}
