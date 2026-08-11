// pi-auto-provider
//
// Auto-registers OpenAI-compatible (or Anthropic/Google-compatible)
// endpoints as pi providers, discovering models from {baseUrl}/models at
// startup. No per-provider code: add an entry to endpoints.json, then
// /reload (or restart) and the provider + models appear in /model and
// `pi --list-models`.
//
// Model-list freshness:
//   - initial fetch when the extension factory runs (startup, /reload, and
//     session changes that reload extensions)
//   - each provider also registers a `refreshModels` callback, so pi
//     refreshes the catalog every time the model picker opens (Ctrl+L) and
//     on `pi update --models` — no /reload needed when a gateway's model
//     list changes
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
//   standard pi package config location). Set $PI_AUTO_PROVIDER_CONFIG to point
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
// Error handling:
//   - per-request timeout (default 10s, override with $PI_AUTO_PROVIDER_TIMEOUT_MS),
//     so a dead endpoint can never hang pi startup
//   - up to 2 retries with backoff (500ms, 1s) for transient failures:
//     network errors, timeouts, and HTTP 408/429/5xx; 4xx/auth errors are
//     never retried
//   - HTTP errors include a truncated response body; non-JSON responses are
//     reported with their content-type instead of a cryptic parse error
//   - endpoints are discovered in parallel; one failure never blocks others
//   - config validation: missing/duplicate ids, invalid baseUrls, and
//     unresolvable $ENV apiKeys are reported explicitly instead of failing
//     cryptically or silently registering without auth
//   - a failed discovery/refresh keeps the previously registered catalog
//
// Debug logging: set $PI_AUTO_PROVIDER_DEBUG (any truthy value) for verbose
// pi-native debug output via console.log, covering config resolution, per-
// endpoint discovery requests, capability detection, and registration.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

const DEFAULT_API = "openai-completions";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 2;
const RETRY_BASE_MS = 500;

type Endpoint = {
  id: string;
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

function loadConfig(): { endpoints?: Endpoint[] } | null {
  const path = process.env.PI_AUTO_PROVIDER_CONFIG ?? defaultConfigPath();
  debug(`config path: ${path}`);
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { endpoints?: unknown };
    if (raw.endpoints !== undefined && !Array.isArray(raw.endpoints)) {
      console.error(`[pi-auto-provider] config ${path}: "endpoints" must be an array`);
      return null;
    }
    const config = raw as { endpoints?: Endpoint[] };
    const ids = (config.endpoints ?? []).map((e) => e.id).join(", ");
    debug(`parsed config: ${config.endpoints?.length ?? 0} endpoint(s): ${ids || "(none)"}`);
    return config;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      debug(`no config at ${path} yet — add endpoints there to register providers`);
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

// ── Discovery (fetch with timeout, retries, descriptive errors) ─────────

function timeoutMs(): number {
  const raw = Number(process.env.PI_AUTO_PROVIDER_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Statuses worth retrying: 408, 429, 5xx. 4xx = config/auth errors, never retried. */
function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Truncated, whitespace-collapsed response body for error messages. */
async function responseSnippet(res: Response): Promise<string> {
  try {
    const text = (await res.text()).replace(/\s+/g, " ").trim();
    return text ? text.slice(0, 300) : "";
  } catch {
    return "";
  }
}

async function parseModelsJson(res: Response, base: string): Promise<RawModel[]> {
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new Error(
      `GET ${base}/models returned non-JSON (content-type: ${res.headers.get("content-type") ?? "unknown"})`,
    );
  }
  const data = Array.isArray(payload) ? payload : (payload as { data?: unknown })?.data;
  if (!Array.isArray(data)) {
    throw new Error(`GET ${base}/models: unexpected payload (expected { "data": [...] } or [...])`);
  }
  return data as RawModel[];
}

/**
 * GET {base}/models with:
 *  - a per-attempt timeout; when a caller signal is given both apply and the
 *    caller's abort wins (never retried)
 *  - up to MAX_RETRIES retries with backoff for transient failures
 *  - descriptive errors: HTTP status + truncated body, timeout, network
 *    error, non-JSON payload
 */
async function fetchModels(
  base: string,
  key: string | undefined,
  signal?: AbortSignal,
): Promise<RawModel[]> {
  const timeout = timeoutMs();
  let lastError: Error | undefined;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      if (signal?.aborted) throw lastError ?? new Error("aborted");
      await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
    }
    const abort = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeout)])
      : AbortSignal.timeout(timeout);
    try {
      const res = await fetch(`${base}/models`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        signal: abort,
      });
      if (!res.ok) {
        const snippet = await responseSnippet(res);
        lastError = new Error(
          `GET ${base}/models -> HTTP ${res.status} ${res.statusText}${snippet ? `: ${snippet}` : ""}`,
        );
        if (!isTransientStatus(res.status) || attempt === MAX_RETRIES) throw lastError;
        debug(`"${base}": HTTP ${res.status}, retrying (attempt ${attempt + 1}/${MAX_RETRIES})`);
        continue;
      }
      return await parseModelsJson(res, base);
    } catch (err) {
      if (signal?.aborted) throw err; // caller asked to stop — never retry
      if (err instanceof Error && err.name === "TimeoutError") {
        lastError = new Error(`GET ${base}/models timed out after ${timeout}ms`);
      } else if (err instanceof TypeError) {
        lastError = new Error(`GET ${base}/models network error: ${err.message}`);
      } else {
        throw err; // HTTP / JSON / payload errors: not retryable
      }
      if (attempt === MAX_RETRIES) throw lastError;
      debug(`"${base}": retrying after ${lastError.message} (attempt ${attempt + 1}/${MAX_RETRIES})`);
    }
  }
  throw lastError ?? new Error(`GET ${base}/models failed`);
}

// ── Registration ────────────────────────────────────────────────────────

/** Fetch, filter, and map a fresh chat-model list for one endpoint. */
async function discover(ep: Endpoint, signal?: AbortSignal): Promise<ProviderModelConfig[]> {
  const base = ep.baseUrl.replace(/\/+$/, "");
  const key = resolvedOrUndefined(ep.apiKey);
  debug(`"${ep.id}": GET ${base}/models (auth: ${key ? "bearer key" : "none"})`);
  const raw = await fetchModels(base, key, signal);
  debug(`"${ep.id}": ${raw.length} raw model(s) in /v1/models`);

  // Filter out non-chat models (image, video, audio, etc.)
  const skipped = raw.filter((m) => m.id && isNonChat(m));
  const chatModels = raw.filter((m) => m.id && !isNonChat(m));
  if (skipped.length > 0) {
    debug(
      `"${ep.id}": skipping ${skipped.length} non-chat model(s): ${skipped.map((m) => m.id).join(", ")}`,
    );
  }
  if (chatModels.length === 0) {
    throw new Error(`no chat models in /v1/models response (${raw.length} raw entr${raw.length === 1 ? "y" : "ies"})`);
  }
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

  debug(
    `"${ep.id}": ${models.length} chat models, ${reasoningCount} thinking, ${visionCount} vision | ${base}`,
  );
  return models;
}

async function register(pi: ExtensionAPI, ep: Endpoint): Promise<void> {
  const base = ep.baseUrl.replace(/\/+$/, "");
  const key = resolvedOrUndefined(ep.apiKey);
  if (ep.apiKey && !key) {
    console.error(
      `[pi-auto-provider] "${ep.id}": apiKey "${ep.apiKey}" does not resolve to a set environment variable — registering without auth (expect HTTP 401)`,
    );
  }
  if (ep.apiKey?.startsWith("!")) {
    console.error(
      `[pi-auto-provider] "${ep.id}": apiKey uses the "!command" form, which /models discovery cannot resolve — the literal value will be sent and likely rejected`,
    );
  }
  const models = await discover(ep);

  const config: ProviderConfig = {
    name: ep.id,
    baseUrl: base,
    api: (ep.api ?? DEFAULT_API) as ProviderConfig["api"],
    ...(ep.apiKey ? { apiKey: ep.apiKey } : {}),
    ...(ep.compat ? { compat: ep.compat as ProviderModelConfig["compat"] } : {}),
    models,
    // pi calls this on every model-picker open (Ctrl+L) and on
    // `pi update --models`, keeping the catalog fresh without /reload.
    // On failure pi keeps the previously registered catalog and surfaces
    // the error in the picker ("showing cached models").
    refreshModels: async (context) => {
      if (!context.allowNetwork) return models; // pi startup refresh: cache-only
      debug(`"${ep.id}": refreshing models via pi model refresh`);
      try {
        return await discover(ep, context.signal);
      } catch (err) {
        console.error(
          `[pi-auto-provider] "${ep.id}" model refresh failed: ${err instanceof Error ? err.message : err}`,
        );
        throw err;
      }
    },
  };
  pi.registerProvider(ep.id, config);
  debug(`"${ep.id}": registered provider (refreshModels active) | ${base}`);
}

// ── Config validation ───────────────────────────────────────────────────

/** Skip malformed endpoints with explicit errors instead of cryptic failures. */
function validateEndpoints(endpoints: Endpoint[]): Endpoint[] {
  const seen = new Set<string>();
  return endpoints.filter((ep, i) => {
    if (typeof ep !== "object" || ep === null) {
      console.error(`[pi-auto-provider] skipping endpoint #${i + 1}: not an object`);
      return false;
    }
    if (!ep.id || !ep.baseUrl) {
      console.error(`[pi-auto-provider] skipping endpoint #${i + 1}: missing "id" or "baseUrl"`);
      return false;
    }
    if (seen.has(ep.id)) {
      console.error(`[pi-auto-provider] skipping "${ep.id}": duplicate endpoint id — the first entry wins`);
      return false;
    }
    seen.add(ep.id);
    try {
      const url = new URL(ep.baseUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("scheme");
    } catch {
      console.error(`[pi-auto-provider] skipping "${ep.id}": invalid baseUrl "${ep.baseUrl}" (need http(s)://...)`);
      return false;
    }
    return true;
  });
}

// ── Main ────────────────────────────────────────────────────────────────

export default async function (pi: ExtensionAPI) {
  const config = loadConfig();
  const endpoints = validateEndpoints(config?.endpoints ?? []);
  // Discover all endpoints in parallel: one slow or failing endpoint must
  // not delay or block the others.
  const results = await Promise.allSettled(endpoints.map((ep) => register(pi, ep)));
  for (let i = 0; i < endpoints.length; i++) {
    const result = results[i];
    if (result.status === "rejected") {
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      console.error(`[pi-auto-provider] "${endpoints[i].id}" failed: ${reason}`);
      console.error(
        `[pi-auto-provider] "${endpoints[i].id}": keeping any previously registered catalog — fix the endpoint and run /reload`,
      );
    }
  }
  const ok = results.filter((r) => r.status === "fulfilled").length;
  if (endpoints.length > 0) debug(`done — ${ok}/${endpoints.length} endpoint(s) registered`);
}
