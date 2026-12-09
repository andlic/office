# AI Writer

A right-hand panel plugin for ONLYOFFICE DocumentServer that helps to write a
document with a large language model. It reads the text selected in the
document, sends it to the model together with a writing instruction, and puts
the answer back into the document.

The model vendors are the Chinese ones — **MiniMax**, **Zhipu GLM** and
**DeepSeek**. All of them expose an Anthropic compatible `/v1/messages`
endpoint, so the plugin speaks a single protocol no matter which vendor is
selected.

## What it does

* Reads the current selection (`GetSelectedText`) and shows it in the panel.
* Offers writing actions — polish, expand, shorten, continue, translate,
  summarise, outline, plus a free-form instruction — and a target language for
  the translation action.
* Streams the answer into the panel as it is produced.
* Puts the answer back into the document: `PasteText` inserts it at the cursor
  (replacing the selection, as a normal paste does), `ReplaceTextSmart`
  rewrites the selected paragraphs one by one.
* Works in the document, spreadsheet and presentation editors. Replacing the
  selected paragraphs is a word processor feature, in the other editors the
  button stays disabled and the result is pasted.

## Providers and keys

The panel has an **API settings** section with three parts.

### The vendor

A dropdown lists the providers the DocumentServer knows about. Their list and
their model list come from the server configuration (`aiSettings.providers` and
`aiSettings.models`); a model entry may name the provider it belongs to:

```json
"providers": {
  "minimax":  {"url": "https://api.minimaxi.com/anthropic",    "key": "sk-cp-...", "allowUserKey": true},
  "zhipu":    {"url": "https://open.bigmodel.cn/api/anthropic", "key": "2756...",  "allowUserKey": true},
  "deepseek": {"url": "https://api.deepseek.com/anthropic",     "key": "",         "allowUserKey": true}
},
"models": [
  {"id": "MiniMax-M4",     "name": "MiniMax M4",       "provider": "minimax"},
  {"id": "MiniMax-M3.1-Flash", "name": "MiniMax M3.1 Flash", "provider": "minimax"},
  {"id": "glm-5.4",        "name": "GLM-5.4",          "provider": "zhipu"},
  {"id": "glm-5.3-flash",  "name": "GLM-5.3 Flash",    "provider": "zhipu"},
  {"id": "deepseek-chat",  "name": "DeepSeek Chat",    "provider": "deepseek"}
]
```

The credential of such a provider stays on the server — the plugin never sees
it. The request goes through the DocumentServer endpoint `/ai-proxy`
(`server/DocService/sources/ai/aiProxyHandler.js`), which authenticates the
caller with the editor session token, checks that the requested URL belongs to
a configured provider and injects the credential.

### Your own key

The **API key** field shows the credential of the selected provider and
replaces it when you save another one. The key is kept in the browser storage
of the panel, is sent along with the request and is injected by the proxy in
the same place as the server side credential — it is never written into the
outgoing headers of the upstream request, so it does not show up in the debug
log of the proxy either.

A provider only accepts a user key when it is declared with
`"allowUserKey": true`; for every other provider the field has no effect.

The **Reset** button drops the key you saved and switches back to the one of
the server.

For the field to show the configured key at all, the server has to publish it:

```json
"aiSettings": {
  "exposeProviderKeys": true
}
```

Without that flag the server strips the credentials from the settings it sends
to the plugins (the default), the field stays empty and the server side key is
used behind the scenes. With the flag on, every browser that opens a document
receives the credentials of the configured providers — that is the price of
showing them, so it stays opt in.

Only a key you saved yourself travels with the request. The key of the server
is already known there and does not have to be sent.

### A custom provider

The **custom provider** section takes a name, an Anthropic compatible base URL
and a key, and adds the vendor to the dropdown. Such a provider is called
**straight from the browser**, so the key only lives in the browser — but the
vendor has to allow cross origin requests. DeepSeek does, Zhipu does not.

The base URL is the address of the Anthropic compatible endpoint, `/v1/messages`
is appended to it:

```
https://api.deepseek.com/anthropic   ->  https://api.deepseek.com/anthropic/v1/messages
```

The **anthropic-version header** checkbox controls whether the request carries
that header. It is optional for the Chinese vendors, and some of them reject
it in their cross origin configuration — turn it off if the browser complains
about the request.

## How it talks to the model

The plugin never calls a model provider through the browser unless the user
added a custom provider:

* `api.anthropic.com` answers the CORS preflight of a browser request with
  `403`, so a direct `fetch` from the plugin frame is impossible.
* The provider credential must not be exposed to the browser in any case.

Requests for a provider of the server therefore go through `/ai-proxy`, which

1. authenticates the caller with the editor session token,
2. checks that the requested URL belongs to a configured provider,
3. injects the provider credential — `x-api-key` for `*.anthropic.com`,
   `?key=` for `generativelanguage.googleapis.com`, `Authorization: Bearer`
   for everything else — or the key the caller supplied for a provider that
   allows it,
4. pipes the upstream answer back unchanged.

The plugin therefore sends an ordinary [Anthropic Messages API](https://docs.anthropic.com/en/api/messages)
request (`model`, `system`, `messages`, `stream`) to the provider URL of the
selected provider, and parses the SSE stream itself.

The session token is read from `window.Asc.plugin.info.jwt`; the proxy URL and
the list of providers/models come from `window.Asc.plugin.info.aiPluginSettings`,
which the server publishes to every plugin that declares the
`onAIPluginSettings` event.

## Model parameters

The plugin sends the parameters the model supports and stays inside the plain
Messages API otherwise:

| Parameter | When it is sent |
| --- | --- |
| `stream: true` | always |
| `thinking: {type: "adaptive"}` | for Claude 4.6+/5 models |
| `output_config: {effort}` | for Claude 5 models |
| `fallbacks: "default"` + `anthropic-beta: server-side-fallback-2026-07-01` | for Claude 5 models |

The Chinese vendors are addressed by their own model ids and get none of these,
they only receive the plain request. Thinking blocks are part of the answer, so
the plugin keeps only the `text` content blocks and drops the thinking ones.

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

* The provider key of the server never leaves the server — the plugin only ever
  sees the provider URL and the model names.
* The session token is sent as the `Authorization` header of the `/ai-proxy`
  request only. It is deliberately **not** placed in `body.headers`, because
  the proxy forwards those headers to the provider.
* `/ai-proxy` refuses any target that does not belong to a configured
  provider, so the plugin cannot be used to reach arbitrary hosts. A user key
  is injected only for a provider that is declared with `allowUserKey`.
* A key the user typed into the panel stays in the browser storage of that
  browser.

## License

Apache License 2.0, see [LICENSE](LICENSE).
