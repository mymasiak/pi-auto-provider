# pi-auto-provider

A [pi](https://github.com/earendil-works/pi-coding-agent) extension that auto-registers
OpenAI-compatible (or Anthropic/Google-compatible) endpoints as pi providers, discovering
models from `{baseUrl}/models` at startup.

No per-provider code needed: add an entry to `endpoints.json`, then `/reload` (or restart)
and the provider + models appear in `/model` and `pi --list-models`.

## Model list refresh

There is no fixed refresh interval — the catalog is fetched whenever the extension runs
and whenever pi asks for a refresh:

- **Startup** and **`/reload`** (also session changes that reload extensions)
- **Every model-picker open** (Ctrl+L) — each provider registers a `refreshModels`
  callback, so pi re-fetches `{baseUrl}/models` on demand and swaps in the new list
- **`pi update --models`** — forces an immediate refresh of all provider catalogs

A failed refresh keeps the previously registered catalog (pi falls back to cached models
and reports the error in the model picker), so a flaky gateway never empties your model
list.

## Setup

1. Copy the template: `cp endpoints.json.example endpoints.json`
2. Fill in your endpoint(s). `apiKey` accepts a literal value or an environment variable
   reference (`$VAR` / `${VAR}`).
3. Add the extension to your pi settings (`+extensions/pi-auto-provider/index.ts`), or
   point `$PI_AUTO_PROVIDER_CONFIG` at a different `endpoints.json`.

## Configuration

```jsonc
{
  "endpoints": [
    {
      "id": "my-llm",                            // provider name in /model
      "baseUrl": "https://api.example.com/v1",   // /models lives under this
      "apiKey": "$MY_LLM_API_KEY",               // $ENV_VAR, ${ENV_VAR} or literal
      "api": "openai-completions",               // default; see below
      "compat": { "supportsDeveloperRole": false },
      "reasoning": false,                        // fallback default per model
      "input": ["text"],                         // fallback default per model
      "contextWindow": 128000,
      "maxTokens": 4096,
      "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
    }
  ]
}
```

`api` accepts: `"openai-completions"` (default) | `"openai-responses"` |
`"anthropic-messages"` | `"google-generative-ai"`.

When `/v1/models` includes capability metadata (e.g. Kunavo's `kunavo.capabilities`),
reasoning and vision are auto-detected per model; the endpoint-level `reasoning` and
`input` fields act as fallback defaults for models lacking capability data.

Pick an `id` that does not shadow a built-in provider (opencode-go, deepseek, ...) or you
will override its models.

## Config resolution

1. `$PI_AUTO_PROVIDER_CONFIG` (explicit override), if set
2. `~/.pi/agent/config/pi-auto-provider-endpoints.json` (canonical; `~/.pi/agent` can be
   overridden with `PI_CODING_AGENT_DIR`)

Your live config with API keys should stay out of the repo — the canonical location is
outside the extension directory entirely.

## Error handling

- Per-request timeout (default **10s**, override with `PI_AUTO_PROVIDER_TIMEOUT_MS`), so a
dead endpoint can never hang pi startup
- Up to 2 retries with backoff (500ms, 1s) for transient failures — network errors and
  HTTP 408/429/5xx; auth/config errors (4xx) are never retried
- HTTP errors include a truncated response body; non-JSON responses report their
  content-type instead of a cryptic parse error
- Endpoints are discovered **in parallel** — one failure never blocks the others
- Config validation: missing/duplicate `id`s and invalid `baseUrl`s are skipped with an
  explicit error; an `apiKey` referencing an unset env var warns instead of silently
  registering without auth

## Debug logging

Set `PI_AUTO_PROVIDER_DEBUG=1` (or any truthy value) to enable verbose pi-native debug
logging (`console.log` from the extension, visible in pi's process output):

```
PI_AUTO_PROVIDER_DEBUG=1 pi
```

This logs config resolution, per-endpoint discovery requests (including retries),
capability detection per model, and registration results.