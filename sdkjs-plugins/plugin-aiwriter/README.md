# AI Writer

A right-hand panel plugin for ONLYOFFICE DocumentServer that helps to write a
document with a large language model. It reads the text selected in the
document, sends it to the model together with a writing instruction, and puts
the answer back into the document.

## What it does

* Reads the current selection (`GetSelectedText`) and shows it in the panel.
* Offers writing actions — polish, expand, shorten, continue, translate,
  summarise, outline, plus a free-form instruction — and a target language for
  the translation action.
* Streams the answer into the panel as it is produced.
* Puts the answer back into the document: `PasteText` inserts it at the cursor
  (replacing the selection, as a normal paste does), `ReplaceTextSmart`
  rewrites the selected paragraphs one by one.
* Works in the document editor (`word`).

## How it talks to the model

The plugin never calls a model provider from the browser:

* `api.anthropic.com` answers the CORS preflight of a browser request with
  `403`, so a direct `fetch` from the plugin frame is impossible.
* The provider credential must not be exposed to the browser in any case.

Instead every request is relayed through the DocumentServer endpoint
`/ai-proxy` (`server/DocService/sources/ai/aiProxyHandler.js`). That endpoint

1. authenticates the caller with the editor session token,
2. checks that the requested URL belongs to a configured provider,
3. injects the provider credential — `x-api-key` for `*.anthropic.com`,
   `?key=` for `generativelanguage.googleapis.com`, `Authorization: Bearer`
   for everything else,
4. pipes the upstream answer back unchanged.

The plugin therefore sends an ordinary [Anthropic Messages API](https://docs.anthropic.com/en/api/messages)
request (`model`, `system`, `messages`, `stream`) to the provider URL of the
selected provider, and parses the SSE stream itself.

The session token is read from `window.Asc.plugin.info.jwt`; the proxy URL and
the list of providers/models come from `window.Asc.plugin.info.aiPluginSettings`,
which the server publishes to every plugin that declares the
`onAIPluginSettings` event.

## Server configuration

Add an `aiSettings` section to the DocumentServer configuration
(`/etc/onlyoffice/documentserver/local.json`):

```json
{
  "aiSettings": {
    "providers": {
      "anthropic": {
        "url": "https://api.anthropic.com",
        "key": "sk-ant-..."
      }
    },
    "models": [
      { "id": "claude-opus-5-5", "name": "Claude Opus 5.5" }
    ],
    "actions": {
      "Chat": { "model": "claude-opus-5-5" }
    }
  }
}
```

* `providers` — the URL of every endpoint the proxy may relay to, and its
  credential. The plugin builds `<provider.url>/v1/messages`; a provider URL
  that already ends in `/messages` is used as it is. Any endpoint that speaks
  the Anthropic Messages API works, including compatible gateways.
* `models` — the models offered in the panel. A model entry accepts
  `id`, `name` and the optional overrides `provider`, `thinking`, `fallbacks`
  and `effort`.
* `actions` — **at least one action must name a model**, otherwise the server
  publishes no AI settings at all and the plugin stays idle.

`aiSettings.allowedCorsOrigins` only matters for browser clients served from a
different origin than the DocumentServer; the plugin itself is served by the
DocumentServer and therefore talks to `/ai-proxy` on its own origin.

## Model parameters

The plugin sends the parameters the model supports and stays inside the plain
Messages API otherwise:

| Parameter | When it is sent |
| --- | --- |
| `stream: true` | always |
| `thinking: {type: "adaptive"}` | for Claude 4.6+/5 models, or when the model entry sets `thinking: true` |
| `output_config: {effort}` | for Claude 5 models, or when the model entry sets `effort` |
| `fallbacks: "default"` + `anthropic-beta: server-side-fallback-2026-07-01` | for Claude 5 models, or when the model entry sets `fallbacks: true` |

Thinking blocks are part of the answer, so the plugin keeps only the `text`
content blocks and drops the thinking ones.

## Installation

Copy the plugin folder into the plugin directory of the DocumentServer and
reload the editor:

```bash
cp -r plugin-aiwriter /var/www/onlyoffice/documentserver/sdkjs-plugins/
```

The server watches that directory and refreshes `/plugins.json` (the cache
expires after five minutes; a restart of the DocumentServer clears it
immediately). The plugin then appears in the plugins section of the right
sidebar.

## Security notes

* The provider key never leaves the server — the plugin only ever sees the
  provider URL and the model names.
* The session token is sent as the `Authorization` header of the `/ai-proxy`
  request only. It is deliberately **not** placed in `body.headers`, because
  the proxy forwards those headers to the provider.
* `/ai-proxy` refuses any target that does not belong to a configured
  provider, so the plugin cannot be used to reach arbitrary hosts.

## License

Apache License 2.0, see [LICENSE](LICENSE).
