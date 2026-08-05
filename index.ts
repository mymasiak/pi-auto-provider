// pi-auto-provider
//
// Auto-registers OpenAI-compatible (or Anthropic/Google-compatible)
// endpoints as pi providers, discovering models from {baseUrl}/models at
// startup. No per-provider code: add an entry to endpoints.json, then
// /reload (or restart) and the provider + models appear in /model and
// `pi --list-models`.
//
// Per-model auto-detection: when /v1/models includes capability metadata
// (e.g. Kunavo's "kunavo.capabilities"), reasoning and vision are auto-set
// per model. The endpoint-level "reasoning" and "input" fields act as
// fallback defaults for models lacking capability data.
//
//   endpoints.json (canonical location: ~/.pi/agent/config/pi-auto-provider-endpoints.json):
//   {
//     "endpoints": [
//       {
//         "id": "my-llm",                              // provider name in /model
//         "name": "My LLM",                            // optional display name
//         "baseUrl": "https://api.example.com/v1",     // /models lives under this
//         "apiKey": "$MY_LLM_API_KEY",                 // $ENV_VAR, ${ENV_VAR} or literal
//         "api": "openai-completions",                 // default; see below
//         "compat": { "supportsDeveloperRole": false, "supportsReasoningEffort": false, "maxTokensField": "max_tokens" },
//         "reasoning": false,                          // fallback default per model
//         "contextWindow": 128000,
//         "maxTokens": 4096
//       }
//     ]
//   }
//
//   Config is read from ~/.pi/agent/config/pi-auto-provider-endpoints.json (the
//   standard pi package config location). A legacy endpoints.json next to this
//   file is still honored as a fallback. Set $PI_AUTO_PROVIDER_CONFIG to point
//   at a different endpoints.json.
//
//   api: "openai-completions" (default) | "openai-responses" |
//        "anthropic-messages" | "google-generative-ai"
//
// For known quirks of OpenAI-compatible endpoints (thinking formats, field
// names, developer-role support, cache control...) see pi docs/models.md
// "OpenAI Compatibility". Pick an `id` that does not shadow a built-in
// provider (opencode-go, deepseek, ...) or you will override its models.
//
// Set $PI_AUTO_PROVIDER_CONFIG to point at a different endpoints.json.
//
// Debug logging: set $PI_AUTO_PROVIDER_DEBUG (any truthy value) for verbose
// pi-native debug output via console.log, covering config resolution, per-
// endpoint discovery requests, capability detection, and registration.

import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";

const DEFAULT_API = "openai-completions";

type Endpoint = {
  id: string;
  name?: string;
  baseUrl: string;
  apiKey?: string;
  api?: string;
  compat?: Record<string, unknown>;
  /** Fallback for models lacking capability data. */
  reasoning?: boolean;
  /** Fallback for models lacking capability data. */
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

// ── Debug logging ────────────────────────────────────────────────────────

const DEBUG = Boolean(process.env.PI_AUTO_PROVIDER_DEBUG);

function debug(...args: unknown[]): void {
  if (DEBUG) console.log("[pi-auto-provider:debug]", ...args);
}

type RawModel = {
  id: string;
  kunavo?: { capabilities?: string[]; endpoint?: string };
  capabilities?: string[];
  object?: string;
  owned_by?: string;
};

// ── Per-model capability detection ──────────────────────────────────────

function getCapabilities(m: RawModel): string[] {
  // Kunavo gateways: capabilities live in a provider-specific wrapper
  if (Array.isArray(m.kunavo?.capabilities)) return m.kunavo!.capabilities!;
  // Generic: some providers list capabilities at top level
  if (Array.isArray(m.capabilities)) return m.capabilities;
  return [];
}

function hasCap(caps: string[], needle: string): boolean {
  return caps.some((c) => c.toLowerCase() === needle.toLowerCase());
}

/** Return true when a model's endpoint field marks it as non-chat. */
function isNonChat(m: RawModel): boolean {
  if (m.kunavo?.endpoint && m.kunavo.endpoint !== "chat") return true;
  return false;
}

// ── Config loading ──────────────────────────────────────────────────────

/** Standard pi package config dir: ~/.pi/agent/config (PI_CODING_AGENT_DIR overridable). */
function defaultConfigPath(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  return join(agentDir, "config", "pi-auto-provider-endpoints.json");
}

/** Legacy location next to this extension file. */
function legacyConfigPath(): string {
  return fileURLToPath(new URL("./endpoints.json", import.meta.url));
}

function loadConfig(): { endpoints?: Endpoint[] } | null {
  const explicit = process.env.PI_AUTO_PROVIDER_CONFIG;
  const canonical = defaultConfigPath();
  const legacy = legacyConfigPath();
  // Fall back to the legacy location only when no explicit path is set and the
  // canonical one is absent.
  const useLegacy = !explicit && !existsSync(canonical) && existsSync(legacy);
  const path = useLegacy ? legacy : explicit ?? canonical;
  debug(`config path: ${path}${useLegacy ? " (legacy fallback)" : ""}`);
  try {
    const config = JSON.parse(readFileSync(path, "utf8")) as { endpoints?: Endpoint[] };
    const ids = (config.endpoints ?? []).map((e) => e.id).join(", ");
    debug(`parsed config: ${config.endpoints?.length ?? 0} endpoint(s): ${ids || "(none)"}`);
    if (useLegacy) {
      console.log(
        `[pi-auto-provider] using legacy config ${legacy} — move it to ${canonical} ` +
          `(or set $PI_AUTO_PROVIDER_CONFIG)`,
      );
    }
    return config;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      console.log(
        `[pi-auto-provider] no config at ${canonical} yet — add endpoints there to register providers`,
      );
    } else {
      console.error(
        `[pi-auto-provider] cannot read config ${path}: ${err instanceof Error ? err.message : err}`,
      );
    }
    return null;
  }
}

// ── Key resolution for the discovery request ────────────────────────────

/** $VAR / ${VAR} interpolation; literal values pass through. */
function resolveValue(value: string): string {
  return value.replace(/\$\{([A-Za-z0-9_]+)\}|\$([A-Za-z0-9_]+)/g, (m, braced, plain) => {
    const name = braced ?? plain;
    return process.env[name] ?? m;
  });
}

/** Resolve the key; undefined when unresolvable. */
function resolvedOrUndefined(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const resolved = resolveValue(value);
  return resolved.includes("$") ? undefined : resolved;
}

// ── Registration ────────────────────────────────────────────────────────

async function register(pi: ExtensionAPI, ep: Endpoint): Promise<void> {
  const base = ep.baseUrl.replace(/\/+$/, "");
  const key = resolvedOrUndefined(ep.apiKey);
  debug(`register "${ep.id}": GET ${base}/models (auth: ${key ? "bearer key" : "none"})`);
  const res = await fetch(`${base}/models`, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
  });
  if (!res.ok) throw new Error(`GET ${base}/models -> HTTP ${res.status} ${res.statusText}`);
  debug(`"${ep.id}": HTTP ${res.status}, parsing payload`);
  const payload = (await res.json()) as { data?: RawModel[] } | RawModel[];
  const data = Array.isArray(payload) ? payload : (payload.data ?? []);
  debug(`"${ep.id}": ${data.length} raw model(s) in /v1/models`);

  // Filter out non-chat models (image, video, audio, etc.)
  const skipped = data.filter((m) => m.id && isNonChat(m));
  const chatModels = data.filter((m) => m.id && !isNonChat(m));
  if (skipped.length > 0) {
    debug(`"${ep.id}": skipping ${skipped.length} non-chat model(s): ${skipped.map((m) => m.id).join(", ")}`);
  }
  if (chatModels.length === 0) throw new Error("no chat models in /v1/models response");
  let reasoningCount = 0;
  let visionCount = 0;
  const models = chatModels.map((m) => {
    const caps = getCapabilities(m);
    const modelReasoning = hasCap(caps, "thinking") || (ep.reasoning ?? false);
    const modelVision = hasCap(caps, "vision");
    if (modelReasoning) reasoningCount++;
    if (modelVision) visionCount++;
    debug(
      `"${ep.id}" "${m.id}": caps=[${caps.join(", ")}] -> reasoning=${modelReasoning} vision=${modelVision}`,
    );
    return {
      id: m.id,
      name: m.id,
      reasoning: modelReasoning,
      input: (modelVision ? ["text", "image"] : (ep.input ?? ["text"])) as ("text" | "image")[],
      cost: ep.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: ep.contextWindow ?? 128000,
      maxTokens: ep.maxTokens ?? 4096,
    };
  });

  const config: ProviderConfig = {
    name: ep.name ?? ep.id,
    baseUrl: base,
    api: (ep.api ?? DEFAULT_API) as ProviderConfig["api"],
    ...(ep.apiKey ? { apiKey: ep.apiKey } : {}),
    ...(ep.compat ? { compat: ep.compat as ProviderConfig["compat"] } : {}),
    models,
  };
  pi.registerProvider(ep.id, config);
  debug(`"${ep.id}": registered provider, ${models.length} chat models`);
  console.log(
    `[pi-auto-provider] "${ep.id}": ${models.length} chat models, ` +
      `${reasoningCount} thinking, ${visionCount} vision | ${base}`,
  );
}

// ── Main ────────────────────────────────────────────────────────────────

export default async function (pi: ExtensionAPI) {
  const config = loadConfig();
  const endpoints = config?.endpoints ?? [];
  for (const ep of endpoints) {
    try {
      await register(pi, ep);
    } catch (err) {
      console.error(
        `[pi-auto-provider] "${ep.id}" failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  if (endpoints.length > 0) {
    console.log(`[pi-auto-provider] done — ${endpoints.length} endpoint(s)`);
  }
}
