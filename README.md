# pi-auto-provider

A [pi](https://github.com/earendil-works/pi-coding-agent) extension that auto-registers
OpenAI-compatible (or Anthropic/Google-compatible) endpoints as pi providers, discovering
models from `{baseUrl}/models` at startup.

No per-provider code needed: add an entry to `endpoints.json`, then `/reload` (or restart)
and the provider + models appear in `/model` and `pi --list-models`.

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
      "name": "My LLM",                          // optional display name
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
3. `./endpoints.json` next to the extension file (legacy fallback, with a notice)

Your live config with API keys should stay out of the repo — the canonical location is
outside the extension directory entirely.

## Debug logging

Set `PI_AUTO_PROVIDER_DEBUG=1` (or any truthy value) to enable verbose pi-native debug
logging (`console.log` from the extension, visible in pi's process output):

```
PI_AUTO_PROVIDER_DEBUG=1 pi
```

This logs config resolution, per-endpoint discovery requests, capability detection per
model, and registration results.