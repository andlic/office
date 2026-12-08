/*
 (c) Copyright Ascensio System SIA 2026

 Licensed under the Apache License, Version 2.0 (the "License");
 you may not use this file except in compliance with the License.
 You may obtain a copy of the License at

     http://www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, software
 distributed under the License is distributed on an "AS IS" BASIS,
 WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 See the License for the specific language governing permissions and
 limitations under the License.
 */

/**
 * AI Writer — a right-hand panel plugin for ONLYOFFICE DocumentServer.
 *
 * The plugin never talks to a model provider directly: a browser cannot call
 * api.anthropic.com (the CORS preflight is answered with 403), and the API key
 * must not reach the browser anyway. Instead every request is relayed through
 * the DocumentServer endpoint /ai-proxy, which
 *
 *   - authenticates the caller with the editor session token (Asc.plugin.info.jwt),
 *   - checks that the requested URL belongs to a configured provider,
 *   - injects the provider credential (x-api-key for Anthropic, Bearer for the rest),
 *   - streams the upstream answer back untouched.
 *
 * The upstream speaks the Anthropic Messages API, so the payload built here is
 * a plain /v1/messages request (model, system, messages, stream).
 */
(function (window, document) {
	"use strict";

	/* ------------------------------------------------------------------ *
	 * constants                                                          *
	 * ------------------------------------------------------------------ */

	var API_VERSION = "2026-10-21";
	var FALLBACK_BETA = "server-side-fallback-2026-07-01";
	var DEFAULT_MAX_TOKENS = 8192;
	var DEFAULT_EFFORT = "medium";
	var DEFAULT_MODEL_ID = "claude-opus-5-5";

	var SYSTEM_PROMPT =
		"You are a professional writing assistant embedded in a word processor. " +
		"You polish, extend, shorten, translate, summarise and continue the text the user gives you. " +
		"Always answer in the same language as that text unless the user asks for another language. " +
		"Return only the requested content: no preamble, no explanation, no surrounding quotes, " +
		"and no markdown code fences unless the user explicitly asks for code.";

	var ACTIONS = [
		{
			id: "polish",
			label: "Polish",
			instruction: "Polish the text below: fix grammar, punctuation and awkward phrasing, improve clarity and flow, keep the meaning and the tone."
		},
		{
			id: "expand",
			label: "Expand",
			instruction: "Expand the text below: add useful detail, examples and transitions, keep the original meaning, tone and language."
		},
		{
			id: "shorten",
			label: "Shorten",
			instruction: "Shorten the text below: remove redundancy and filler, keep every key fact, keep the original language."
		},
		{
			id: "continue",
			label: "Continue",
			instruction: "Continue writing after the text below: match its voice, tone, register and language, and do not repeat the original text."
		},
		{
			id: "translate",
			label: "Translate",
			instruction: "Translate the text below into {lang}."
		},
		{
			id: "summary",
			label: "Summarise",
			instruction: "Summarise the text below in one short paragraph."
		},
		{
			id: "outline",
			label: "Outline",
			instruction: "Turn the text below into a bullet list: one point per line, each line starting with '- '."
		},
		{
			id: "custom",
			label: "Custom",
			instruction: ""
		}
	];

	var LANGUAGES = [
		"English", "Chinese", "Russian", "French", "German", "Spanish",
		"Portuguese", "Italian", "Japanese", "Korean", "Arabic", "Ukrainian"
	];

	/* ------------------------------------------------------------------ *
	 * state                                                              *
	 * ------------------------------------------------------------------ */

	var state = {
		settings: null,
		proxyUrl: "",
		providers: [],
		models: [],
		provider: null,
		model: null,
		action: ACTIONS[0],
		targetLang: LANGUAGES[0],
		selectionType: "none",
		output: "",
		errorMessage: "",
		inputTokens: undefined,
		outputTokens: undefined,
		busy: false,
		controller: null,
		uiReady: false
	};

	var el = {};

	/* ------------------------------------------------------------------ *
	 * helpers                                                            *
	 * ------------------------------------------------------------------ */

	function tr(key) {
		return (window.Asc.plugin && window.Asc.plugin.tr) ? window.Asc.plugin.tr(key) : key;
	}

	function $(id) {
		return document.getElementById(id);
	}

	function has(obj, key) {
		return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
	}

	function setStatus(text, kind) {
		if (!el.status) {
			return;
		}
		el.status.textContent = text || "";
		el.status.className = "aiw-status" + (kind ? " " + kind : "");
	}

	function isClaude5(id) {
		return /^claude-(opus|sonnet|fable)-5/.test(id || "");
	}

	function supportsAdaptiveThinking(id) {
		return /^claude-(opus|sonnet|fable)-(4\.[6-9]|5)/.test(id || "");
	}

	/** Resolve the proxy URL injected by the server into an absolute URL. */
	function resolveProxyUrl(raw) {
		if (!raw) {
			return "";
		}
		try {
			return new window.URL(raw, window.location.href).href;
		} catch (e) {
			return raw;
		}
	}

	/** Build the upstream /v1/messages URL for the selected provider. */
	function buildTargetUrl() {
		var base = (state.provider && state.provider.url) ? state.provider.url : "";
		base = base.replace(/\/+$/, "");
		if (/\/messages$/.test(base)) {
			return base;
		}
		return base + "/v1/messages";
	}

	/* ------------------------------------------------------------------ *
	 * settings                                                           *
	 * ------------------------------------------------------------------ */

	function readSettings() {
		var raw = (window.Asc.plugin && window.Asc.plugin.info) ? window.Asc.plugin.info.aiPluginSettings : null;
		var settings = null;

		if (raw) {
			if (typeof raw === "string") {
				try {
					settings = JSON.parse(raw);
				} catch (e) {
					settings = null;
				}
			} else {
				settings = raw;
			}
		}

		state.settings = settings || null;
		state.proxyUrl = settings ? resolveProxyUrl(settings.proxy) : "";
		state.providers = collectProviders(settings);
		state.models = collectModels(settings);

		if (!state.models.length) {
			state.models.push({ id: DEFAULT_MODEL_ID, name: DEFAULT_MODEL_ID });
		}
	}

	function collectProviders(settings) {
		var out = [];
		if (!settings) {
			return out;
		}

		function push(name, url) {
			if (!url) {
				return;
			}
			for (var i = 0; i < out.length; i++) {
				if (out[i].url === url) {
					return;
				}
			}
			out.push({ name: name || url, url: url });
		}

		var providers = settings.providers || {};
		for (var name in providers) {
			if (!has(providers, name)) {
				continue;
			}
			var entry = providers[name];
			push(name, typeof entry === "string" ? entry : (entry && entry.url));
		}

		var custom = settings.customProviders;
		if (Array.isArray(custom)) {
			custom.forEach(function (item) {
				if (item && item.url) {
					push(item.name, item.url);
				}
			});
		} else if (custom && typeof custom === "object") {
			for (var cname in custom) {
				if (!has(custom, cname)) {
					continue;
				}
				var centry = custom[cname];
				push(cname, typeof centry === "string" ? centry : (centry && centry.url));
			}
		}

		return out;
	}

	function collectModels(settings) {
		var list = [];
		if (!settings) {
			return list;
		}

		function already(id) {
			for (var i = 0; i < list.length; i++) {
				if (list[i].id === id) {
					return true;
				}
			}
			return false;
		}

		var raw = settings.models;
		if (Array.isArray(raw)) {
			raw.forEach(function (item) {
				if (!item) {
					return;
				}
				if (typeof item === "string") {
					if (!already(item)) {
						list.push({ id: item, name: item });
					}
					return;
				}
				var id = item.id || item.model || item.name;
				if (!id || already(id)) {
					return;
				}
				list.push({
					id: id,
					name: item.name || id,
					provider: item.provider || item.providerId || "",
					thinking: item.thinking,
					fallbacks: item.fallbacks,
					effort: item.effort
				});
			});
		}

		// Actions may reference a model that is not part of the models list.
		var actions = settings.actions || {};
		for (var key in actions) {
			if (!has(actions, key)) {
				continue;
			}
			var mid = actions[key] && actions[key].model;
			if (mid && !already(mid)) {
				list.push({ id: mid, name: mid });
			}
		}

		return list;
	}

	function defaultModelId() {
		if (!state.settings) {
			return DEFAULT_MODEL_ID;
		}
		var actions = state.settings.actions || {};
		for (var key in actions) {
			if (!has(actions, key)) {
				continue;
			}
			if (actions[key] && actions[key].model) {
				return actions[key].model;
			}
		}
		return (state.models[0] && state.models[0].id) || DEFAULT_MODEL_ID;
	}

	/* ------------------------------------------------------------------ *
	 * ui                                                                 *
	 * ------------------------------------------------------------------ */

	function fillSelect(select, items, selected, valueFn, labelFn) {
		select.innerHTML = "";
		items.forEach(function (item) {
			var option = document.createElement("option");
			option.value = valueFn(item);
			option.textContent = labelFn(item);
			if (option.value === selected) {
				option.selected = true;
			}
			select.appendChild(option);
		});
	}

	function renderProviders() {
		if (!state.providers.length) {
			el.provider.innerHTML = "";
			el.provider.appendChild(new Option(tr("(no provider configured)"), ""));
			el.provider.disabled = true;
			return;
		}
		el.provider.disabled = false;
		var current = state.provider ? state.provider.url : state.providers[0].url;
		fillSelect(el.provider, state.providers, current,
			function (p) { return p.url; },
			function (p) { return p.name; });
		state.provider = findProvider(el.provider.value);
	}

	function renderModels() {
		var current = state.model ? state.model.id : defaultModelId();
		fillSelect(el.model, state.models, current,
			function (m) { return m.id; },
			function (m) { return m.name; });
		state.model = findModel(el.model.value);
	}

	function findProvider(url) {
		for (var i = 0; i < state.providers.length; i++) {
			if (state.providers[i].url === url) {
				return state.providers[i];
			}
		}
		return null;
	}

	function findModel(id) {
		for (var i = 0; i < state.models.length; i++) {
			if (state.models[i].id === id) {
				return state.models[i];
			}
		}
		return null;
	}

	function renderActions() {
		el.actions.innerHTML = "";
		ACTIONS.forEach(function (action) {
			var button = document.createElement("button");
			button.type = "button";
			button.className = "aiw-action" + (action.id === state.action.id ? " active" : "");
			button.textContent = tr(action.label);
			button.setAttribute("data-action", action.id);
			button.onclick = function () {
				state.action = action;
				renderActions();
				updateLanguageVisibility();
			};
			el.actions.appendChild(button);
		});
		updateLanguageVisibility();
	}

	function updateLanguageVisibility() {
		el.lang.style.display = (state.action.id === "translate") ? "" : "none";
	}

	function renderLanguages() {
		fillSelect(el.lang, LANGUAGES, state.targetLang,
			function (l) { return l; },
			function (l) { return l; });
	}

	function updateBadge() {
		var parts = [];
		if (state.model) {
			parts.push(state.model.id);
		}
		if (state.provider) {
			parts.push(state.provider.name);
		}
		el.badge.textContent = parts.join(" · ");
		el.badge.title = parts.join(" · ");
	}

	function applyStaticLabels() {
		var nodes = document.querySelectorAll("[data-i18n]");
		for (var i = 0; i < nodes.length; i++) {
			nodes[i].textContent = tr(nodes[i].getAttribute("data-i18n"));
		}
		var placeholders = document.querySelectorAll("[data-i18n-placeholder]");
		for (var j = 0; j < placeholders.length; j++) {
			placeholders[j].placeholder = tr(placeholders[j].getAttribute("data-i18n-placeholder"));
		}
		document.title = tr("AI Writer");
	}

	function applyTheme(theme) {
		if (!theme) {
			return;
		}
		var root = document.documentElement;
		function set(name, value, fallback) {
			root.style.setProperty(name, value || fallback);
		}
		set("--aiw-fg", theme["text-normal"], "#333333");
		set("--aiw-fg-muted", theme["text-secondary"] || theme["text-normal"], "#767676");
		set("--aiw-bg-input", theme["background-normal"], "#ffffff");
		set("--aiw-bg-output", theme["background-toolbar-additional"], "#f7f7f7");
		set("--aiw-bg-btn", theme["background-normal"], "#ffffff");
		set("--aiw-border", theme["border-regular-control"], "#cccccc");
		set("--aiw-accent", theme["background-primary"] || theme["highlight-button-hover"], "#4b8ef7");
		set("--aiw-accent-hover", theme["highlight-button-hover"], "#3a7ae0");
		set("--aiw-accent-fg", theme["text-invers"], "#ffffff");
		set("--aiw-hover", theme["highlight-button-hover"], "#eeeeee");
		set("--aiw-danger", theme["background-danger"], "#d9534f");
	}

	function cacheElements() {
		el.badge = $("aiw-badge");
		el.provider = $("aiw-provider");
		el.model = $("aiw-model");
		el.input = $("aiw-input");
		el.output = $("aiw-output");
		el.actions = $("aiw-actions");
		el.lang = $("aiw-lang");
		el.instruction = $("aiw-instruction");
		el.status = $("aiw-status");
		el.selinfo = $("aiw-selinfo");
		el.tokeninfo = $("aiw-tokeninfo");
		el.generate = $("aiw-generate");
		el.stop = $("aiw-stop");
		el.insert = $("aiw-insert");
		el.replace = $("aiw-replace");
	}

	function bindEvents() {
		el.provider.onchange = function () {
			state.provider = findProvider(el.provider.value);
			updateBadge();
		};

		el.model.onchange = function () {
			state.model = findModel(el.model.value);
			updateBadge();
		};

		el.lang.onchange = function () {
			state.targetLang = el.lang.value;
		};

		el.generate.onclick = function () {
			generate();
		};

		el.stop.onclick = function () {
			stopStreaming();
		};

		el.insert.onclick = function () {
			insertAtCursor();
		};

		el.replace.onclick = function () {
			replaceSelection();
		};

		$("aiw-read-selection").onclick = function () {
			readSelection(true);
		};

		$("aiw-clear-input").onclick = function () {
			el.input.value = "";
		};

		$("aiw-use-result").onclick = function () {
			if (!el.output.value) {
				return;
			}
			el.input.value = el.output.value;
			setStatus(tr("Result copied into the source text field."));
		};

		$("aiw-copy").onclick = function () {
			copyToClipboard(el.output.value);
		};

		window.Asc.plugin.onThemeChanged = function (theme) {
			applyTheme(theme);
		};
	}

	/* ------------------------------------------------------------------ *
	 * editor access                                                      *
	 * ------------------------------------------------------------------ */

	function readSelection(force) {
		window.Asc.plugin.executeMethod("GetSelectionType", [], function (type) {
			state.selectionType = type || "none";
			updateSelectionInfo();

			window.Asc.plugin.executeMethod("GetSelectedText", [{
				Numbering: false,
				Math: false,
				TableCellSeparator: "\n",
				ParaSeparator: "\n",
				NewLineSeparator: "\n",
				TabSymbol: " "
			}], function (text) {
				if (!text) {
					if (force) {
						setStatus(tr("Nothing is selected in the document."));
					}
					return;
				}
				el.input.value = text;
				if (force) {
					setStatus(tr("Selection loaded."));
				}
			});
		});
	}

	function updateSelectionInfo() {
		if (!el.selinfo) {
			return;
		}
		if (state.selectionType === "text") {
			el.selinfo.textContent = tr("text selected");
		} else if (state.selectionType === "none") {
			el.selinfo.textContent = tr("no selection");
		} else {
			el.selinfo.textContent = state.selectionType;
		}
		el.replace.disabled = (state.selectionType !== "text");
	}

	function insertAtCursor() {
		var text = el.output.value;
		if (!text) {
			setStatus(tr("There is no result to insert."), "error");
			return;
		}
		window.Asc.plugin.executeMethod("PasteText", [text], function () {
			setStatus(tr("Result inserted."));
		});
	}

	function replaceSelection() {
		var text = el.output.value;
		if (!text) {
			setStatus(tr("There is no result to insert."), "error");
			return;
		}
		if (state.selectionType !== "text") {
			setStatus(tr("Select some text in the document first."), "error");
			return;
		}
		var paragraphs = text.split(/\r\n|\r|\n/);
		window.Asc.plugin.executeMethod("ReplaceTextSmart", [paragraphs], function () {
			setStatus(tr("Selection replaced."));
		});
	}

	function copyToClipboard(text) {
		if (!text) {
			return;
		}
		var self = this;
		function fallback() {
			var area = document.createElement("textarea");
			area.value = text;
			area.style.position = "fixed";
			area.style.opacity = "0";
			document.body.appendChild(area);
			area.select();
			try {
				document.execCommand("copy");
				setStatus(tr("Result copied to the clipboard."));
			} catch (e) {
				setStatus(tr("Could not copy the result."), "error");
			}
			document.body.removeChild(area);
		}
		if (window.navigator && window.navigator.clipboard && window.navigator.clipboard.writeText) {
			window.navigator.clipboard.writeText(text).then(function () {
				setStatus(tr("Result copied to the clipboard."));
			}, fallback);
		} else {
			fallback();
		}
	}

	/* ------------------------------------------------------------------ *
	 * model request                                                      *
	 * ------------------------------------------------------------------ */

	function buildUserPrompt() {
		var action = state.action;
		var text = el.input.value;
		var extra = el.instruction.value.trim();
		var parts = [];

		if (action.id === "custom") {
			parts.push(extra || tr("Continue the text below."));
			if (text) {
				parts.push(tr("Text:") + "\n" + text);
			}
			return parts.join("\n\n");
		}

		var head = action.instruction.replace("{lang}", state.targetLang);
		if (text) {
			head += "\n\n" + tr("Text:") + "\n" + text;
		} else {
			head += "\n\n" + tr("There is no source text yet - write the result from this instruction alone.");
		}
		parts.push(head);

		if (extra) {
			parts.push(tr("Additional requirement:") + " " + extra);
		}
		return parts.join("\n\n");
	}

	function buildRequestBody() {
		var model = state.model || { id: DEFAULT_MODEL_ID };
		var body = {
			model: model.id,
			max_tokens: DEFAULT_MAX_TOKENS,
			system: SYSTEM_PROMPT,
			messages: [{ role: "user", content: buildUserPrompt() }],
			stream: true
		};

		var thinking = (model.thinking !== undefined) ? !!model.thinking : supportsAdaptiveThinking(model.id);
		var fallbacks = (model.fallbacks !== undefined) ? !!model.fallbacks : isClaude5(model.id);
		var effort = model.effort || (isClaude5(model.id) ? DEFAULT_EFFORT : "");

		if (thinking) {
			body.thinking = { type: "adaptive" };
		}
		if (effort) {
			body.output_config = { effort: effort };
		}
		if (fallbacks) {
			body.fallbacks = "default";
		}
		return body;
	}

	function buildEnvelope() {
		var body = buildRequestBody();
		var headers = {
			"content-type": "application/json",
			"anthropic-version": API_VERSION,
			// The proxy pipes the upstream bytes through untouched, so ask the
			// provider for an uncompressed answer: a gzipped SSE stream would
			// arrive as binary noise.
			"accept-encoding": "identity"
		};
		if (body.fallbacks) {
			headers["anthropic-beta"] = FALLBACK_BETA;
		}
		return {
			target: buildTargetUrl(),
			method: "POST",
			headers: headers,
			data: JSON.stringify(body)
		};
	}

	function sessionToken() {
		var info = window.Asc.plugin && window.Asc.plugin.info;
		return (info && info.jwt) ? info.jwt : "";
	}

	function generate() {
		if (state.busy) {
			return;
		}
		if (!state.proxyUrl) {
			setStatus(tr("The server did not publish any AI settings. Configure aiSettings.providers, aiSettings.actions and aiSettings.models in the DocumentServer configuration."), "error");
			return;
		}
		if (!state.provider) {
			setStatus(tr("No AI provider is configured on the server."), "error");
			return;
		}
		var token = sessionToken();
		if (!token) {
			setStatus(tr("No editor session token is available, the request cannot be authorised."), "error");
			return;
		}

		state.output = "";
		state.inputTokens = undefined;
		state.outputTokens = undefined;
		state.errorMessage = "";
		el.output.value = "";
		el.tokeninfo.textContent = "";
		setBusy(true);
		setStatus(tr("Generating..."), "busy");

		state.controller = window.AbortController ? new window.AbortController() : null;

		var options = {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Authorization": "Bearer " + token
			},
			body: JSON.stringify(buildEnvelope())
		};
		if (state.controller) {
			options.signal = state.controller.signal;
		}

		window.fetch(state.proxyUrl, options).then(function (response) {
			if (!response.ok) {
				return response.text().then(function (text) {
					throw new Error(describeHttpError(response.status, text));
				});
			}
			var contentType = response.headers.get("content-type") || "";
			if (contentType.indexOf("text/event-stream") !== -1) {
				return readEventStream(response);
			}
			return response.text().then(function (text) {
				var parsed = null;
				try {
					parsed = JSON.parse(text);
				} catch (e) {
					throw new Error(tr("The server returned an unreadable answer.") + " " + text.substring(0, 300));
				}
				// The proxy pipes the upstream answer through without copying its
				// status code, so an upstream error arrives as HTTP 200 with an
				// error body. Report it instead of showing an empty answer.
				if (parsed && parsed.error) {
					throw new Error(describeUpstreamError(parsed.error));
				}
				appendText(collectText(parsed));
				if (parsed.usage) {
					state.inputTokens = parsed.usage.input_tokens;
					state.outputTokens = parsed.usage.output_tokens;
				}
				renderUsage();
			});
		}).then(function () {
			setBusy(false);
			state.controller = null;
			if (state.errorMessage) {
				setStatus(state.errorMessage, "error");
			} else if (!state.output) {
				setStatus(tr("The model returned an empty answer."));
			} else {
				setStatus(tr("Done."));
			}
		}).catch(function (error) {
			setBusy(false);
			state.controller = null;
			if (error && error.name === "AbortError") {
				setStatus(tr("Stopped."));
				return;
			}
			setStatus((error && error.message) ? error.message : String(error), "error");
		});
	}

	function describeUpstreamError(error) {
		if (!error) {
			return tr("The model returned an error.");
		}
		if (typeof error === "string") {
			return error;
		}
		return error.message || JSON.stringify(error);
	}

	function describeHttpError(status, text) {
		var message = "";
		try {
			var parsed = JSON.parse(text);
			message = (parsed.error && parsed.error.message) || parsed.message || "";
			if (!message && parsed.error) {
				message = String(parsed.error);
			}
		} catch (e) {
			message = text || "";
		}
		return tr("Request failed with status") + " " + status + (message ? ": " + message : "");
	}

	function collectText(message) {
		if (!message || !message.content) {
			return "";
		}
		var text = "";
		message.content.forEach(function (block) {
			if (block && block.type === "text" && block.text) {
				text += block.text;
			}
		});
		return text;
	}

	function renderUsage() {
		if (!el.tokeninfo) {
			return;
		}
		var parts = [];
		if (state.inputTokens !== undefined) {
			parts.push("in " + state.inputTokens);
		}
		if (state.outputTokens !== undefined) {
			parts.push("out " + state.outputTokens);
		}
		el.tokeninfo.textContent = parts.join(" / ");
	}

	function appendText(text) {
		if (!text) {
			return;
		}
		state.output += text;
		el.output.value = state.output;
		el.output.scrollTop = el.output.scrollHeight;
	}

	/**
	 * Read an Anthropic style SSE stream and keep only the visible text.
	 * Adaptive thinking also produces content blocks, and those must not end
	 * up in the document.
	 */
	function readEventStream(response) {
		var blockTypes = {};
		var buffer = "";

		function handleEvent(raw) {
			var dataLines = [];
			raw.split("\n").forEach(function (line) {
				if (line.indexOf("data:") === 0) {
					dataLines.push(line.substring(5).trim());
				}
			});
			if (!dataLines.length) {
				return;
			}
			var payload;
			try {
				payload = JSON.parse(dataLines.join("\n"));
			} catch (e) {
				return;
			}

			switch (payload.type) {
				case "message_start":
					var startUsage = (payload.message || {}).usage;
					if (startUsage && startUsage.input_tokens) {
						state.inputTokens = startUsage.input_tokens;
					}
					renderUsage();
					break;
				case "content_block_start":
					blockTypes[payload.index] = (payload.content_block || {}).type;
					break;
				case "content_block_delta":
					var delta = payload.delta || {};
					if (delta.type === "text_delta" && blockTypes[payload.index] !== "thinking") {
						appendText(delta.text || "");
					}
					break;
				case "message_delta":
					if (payload.delta && payload.delta.stop_reason === "refusal") {
						state.errorMessage = tr("The model declined this request. Try to rephrase it.");
						setStatus(state.errorMessage, "error");
					}
					// Some providers report the input tokens only in the final
					// message_delta, others only in message_start — take both.
					if (payload.usage) {
						if (payload.usage.input_tokens) {
							state.inputTokens = payload.usage.input_tokens;
						}
						if (payload.usage.output_tokens !== undefined) {
							state.outputTokens = payload.usage.output_tokens;
						}
					}
					renderUsage();
					break;
				case "error":
					state.errorMessage = describeUpstreamError(payload.error);
					setStatus(state.errorMessage, "error");
					break;
				default:
					break;
			}
		}

		function drain() {
			var index;
			while ((index = buffer.indexOf("\n\n")) !== -1) {
				handleEvent(buffer.substring(0, index));
				buffer = buffer.substring(index + 2);
			}
		}

		if (!response.body || !response.body.getReader) {
			// No streaming support: fall back to a single buffered read.
			return response.text().then(function (text) {
				text.split("\n\n").forEach(handleEvent);
			});
		}

		var reader = response.body.getReader();
		var decoder = new window.TextDecoder("utf-8");

		function pump() {
			return reader.read().then(function (result) {
				if (result.done) {
					drain();
					if (buffer.trim()) {
						handleEvent(buffer);
						buffer = "";
					}
					return;
				}
				buffer += decoder.decode(result.value, { stream: true });
				buffer = buffer.replace(/\r\n/g, "\n");
				drain();
				return pump();
			});
		}

		return pump();
	}

	function stopStreaming() {
		if (state.controller) {
			state.controller.abort();
		}
	}

	function setBusy(busy) {
		state.busy = busy;
		el.generate.disabled = busy;
		el.stop.disabled = !busy;
	}

	/* ------------------------------------------------------------------ *
	 * lifecycle                                                          *
	 * ------------------------------------------------------------------ */

	function init() {
		if (!state.uiReady) {
			cacheElements();
			bindEvents();
			state.uiReady = true;
		}

		readSettings();
		applyStaticLabels();
		renderProviders();
		renderModels();
		renderLanguages();
		renderActions();
		updateBadge();
		applyTheme(window.Asc.plugin.theme);
		updateSelectionInfo();

		if (!state.proxyUrl) {
			setStatus(tr("The server did not publish any AI settings. Configure aiSettings.providers, aiSettings.actions and aiSettings.models in the DocumentServer configuration."), "error");
		} else {
			setStatus("");
		}

		readSelection(false);
	}

	window.Asc.plugin.init = init;
	window.Asc.plugin.button = function () {
		// The plugin has no modal buttons.
	};

})(window, document);
