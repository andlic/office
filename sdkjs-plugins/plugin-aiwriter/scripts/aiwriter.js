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
 * The plugin talks the Anthropic Messages API to a Chinese model vendor
 * (MiniMax, Zhipu GLM, DeepSeek — all of them expose an Anthropic compatible
 * /v1/messages endpoint).
 *
 * Two ways to reach the vendor:
 *
 *   - through the DocumentServer endpoint /ai-proxy, for the providers the
 *     server knows about. The proxy authenticates the caller with the editor
 *     session token, checks the target against the configured providers and
 *     injects the credential. The credential stays on the server; the user may
 *     still replace it with their own key, which travels in the request body
 *     and is injected by the proxy the same way.
 *
 *   - straight from the browser, for a custom provider the user added in the
 *     panel. That needs a vendor that allows cross origin requests, and the
 *     key then only lives in the browser storage.
 */
(function (window, document) {
	"use strict";

	/* ------------------------------------------------------------------ *
	 * constants                                                          *
	 * ------------------------------------------------------------------ */

	var API_VERSION = "2026-10-21";
	var FALLBACK_BETA = "server-side-fallback-2026-07-01";
	var DEFAULT_MAX_TOKENS = 16384;
	var DEFAULT_EFFORT = "medium";
	var DEFAULT_MODEL_ID = "claude-opus-5-5";

	var STORE_PROVIDERS = "aiwriter.providers";
	var STORE_SELECTION = "aiwriter.selection";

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
		provider: null,
		modelId: "",
		action: ACTIONS[0],
		targetLang: LANGUAGES[0],
		selectionType: "none",
		canReplaceSelection: true,
		run: {
			state: "idle",
			stage: "",
			startedAt: 0,
			duration: 0,
			timer: null,
			chars: 0
		},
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

	/* ------------------------------------------------------------------ *
	 * run state                                                          *
	 * ------------------------------------------------------------------ */

	function formatElapsed(ms) {
		var seconds = Math.floor(ms / 100) / 10;
		if (seconds < 60) {
			return seconds.toFixed(1) + "s";
		}
		var minutes = Math.floor(seconds / 60);
		return minutes + "m" + " " + Math.floor(seconds - minutes * 60) + "s";
	}

	function updateRunMetrics() {
		if (!el.metrics) {
			return;
		}
		var parts = [];
		if (state.run.state === "running") {
			parts.push(formatElapsed(Date.now() - state.run.startedAt));
		} else if (state.run.duration) {
			parts.push(formatElapsed(state.run.duration));
		}
		if (state.run.chars) {
			parts.push(state.run.chars + " " + tr("characters"));
		}
		if (state.outputTokens !== undefined) {
			parts.push("out " + state.outputTokens);
		}
		el.metrics.textContent = parts.join(" · ");
	}

	/**
	 * The state of the run: idle, running, done, error or stopped. The stage
	 * says what the request is doing right now - without it a model that
	 * thinks for a while looks like the plugin hung.
	 */
	function setRunState(nextState, stage) {
		state.run.state = nextState;
		if (stage !== undefined) {
			state.run.stage = stage;
		}
		if (el.run) {
			el.run.setAttribute("data-state", nextState);
			el.stage.textContent = state.run.stage;
			el.progress.className = "aiw-progress" + (nextState === "running" ? " active" : "");
		}
		if (nextState === "running") {
			if (!state.run.timer) {
				state.run.startedAt = Date.now();
				state.run.timer = window.setInterval(updateRunMetrics, 200);
			}
		} else if (state.run.timer) {
			window.clearInterval(state.run.timer);
			state.run.timer = null;
			state.run.duration = Date.now() - state.run.startedAt;
		}
		updateRunMetrics();
	}

	function isClaude5(id) {
		return /^claude-(opus|sonnet|fable)-5/.test(id || "");
	}

	function supportsAdaptiveThinking(id) {
		return /^claude-(opus|sonnet|fable)-(4\.[6-9]|5)/.test(id || "");
	}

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

	function buildTargetUrl(baseUrl) {
		var base = (baseUrl || "").replace(/\/+$/, "");
		if (/\/messages$/.test(base)) {
			return base;
		}
		return base + "/v1/messages";
	}

	/* ------------------------------------------------------------------ *
	 * browser storage                                                    *
	 * ------------------------------------------------------------------ */

	function loadProviders() {
		try {
			var raw = window.localStorage.getItem(STORE_PROVIDERS);
			var parsed = raw ? JSON.parse(raw) : {};
			return (parsed && typeof parsed === "object") ? parsed : {};
		} catch (e) {
			return {};
		}
	}

	function saveProviders(store) {
		try {
			window.localStorage.setItem(STORE_PROVIDERS, JSON.stringify(store));
		} catch (e) {
			setStatus(tr("The browser storage is not available, the settings cannot be saved."), "error");
		}
	}

	function loadSelection() {
		try {
			var raw = window.localStorage.getItem(STORE_SELECTION);
			var parsed = raw ? JSON.parse(raw) : {};
			return (parsed && typeof parsed === "object") ? parsed : {};
		} catch (e) {
			return {};
		}
	}

	function saveSelection(selection) {
		try {
			window.localStorage.setItem(STORE_SELECTION, JSON.stringify(selection));
		} catch (e) {
			// a selection that cannot be stored is not worth an error
		}
	}

	/* ------------------------------------------------------------------ *
	 * providers and models                                               *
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
	}

	/**
	 * The providers the server knows about keep their credential on the
	 * server, the ones the user added in the panel carry their own key.
	 */
	function collectProviders() {
		var list = [];
		var settings = state.settings;
		var store = loadProviders();

		if (settings) {
			var providers = settings.providers || {};
			for (var name in providers) {
				if (!has(providers, name)) {
					continue;
				}
				var entry = providers[name];
				if (!entry || !entry.url) {
					continue;
				}
				list.push({
					id: name,
					name: name,
					url: entry.url,
					custom: false,
					allowUserKey: entry.allowUserKey === true,
					// The server publishes the credential only when the
					// administrator asked for it (aiSettings.exposeProviderKeys).
					serverKey: entry.key || "",
					versionHeader: true
				});
			}
		}

		for (var id in store) {
			if (!has(store, id)) {
				continue;
			}
			var item = store[id];
			if (!item || !item.custom || !item.url) {
				continue;
			}
			list.push({
				id: id,
				name: item.name || id,
				url: item.url,
				custom: true,
				allowUserKey: true,
				versionHeader: item.versionHeader === true
			});
		}

		return list;
	}

	function modelsFor(provider) {
		var out = [];
		var settings = state.settings;
		var models = (settings && settings.models) || [];
		if (!Array.isArray(models)) {
			return out;
		}
		for (var i = 0; i < models.length; i++) {
			var item = models[i];
			var id = (typeof item === "string") ? item : (item.id || item.model || item.name);
			if (!id) {
				continue;
			}
			var owner = (typeof item === "object") ? (item.provider || item.providerId || "") : "";
			if (owner && provider && owner !== provider.id) {
				continue;
			}
			out.push({
				id: id,
				name: (typeof item === "object" && item.name) ? item.name : id,
				thinking: (typeof item === "object") ? item.thinking : undefined,
				fallbacks: (typeof item === "object") ? item.fallbacks : undefined,
				effort: (typeof item === "object") ? item.effort : undefined
			});
		}
		return out;
	}

	/** The configuration of the model that is currently selected. */
	function currentModelConfig() {
		var list = modelsFor(state.provider);
		for (var i = 0; i < list.length; i++) {
			if (list[i].id === state.modelId) {
				return list[i];
			}
		}
		return null;
	}

	function defaultModelFor(provider) {
		// A provider the user added has no models of its own, the model id is
		// typed by hand.
		if (provider.custom) {
			return "";
		}
		var settings = state.settings;
		var actions = (settings && settings.actions) || {};
		var models = modelsFor(provider);
		for (var key in actions) {
			if (!has(actions, key)) {
				continue;
			}
			var mid = actions[key] && actions[key].model;
			if (!mid) {
				continue;
			}
			for (var i = 0; i < models.length; i++) {
				if (models[i].id === mid) {
					return mid;
				}
			}
		}
		return models.length ? models[0].id : "";
	}

	function findProvider(id) {
		for (var i = 0; i < state.providers.length; i++) {
			if (state.providers[i].id === id) {
				return state.providers[i];
			}
		}
		return null;
	}

	/**
	 * The key of the selected provider: the one the user typed wins, otherwise
	 * the one the server published (aiSettings.exposeProviderKeys).
	 */
	function currentKey() {
		if (!state.provider) {
			return "";
		}
		var store = loadProviders();
		var item = store[state.provider.id];
		if (item && item.key) {
			return String(item.key);
		}
		return state.provider.serverKey || "";
	}

	/** The key the user typed himself - only that one is sent along. */
	function userKey() {
		if (!state.provider) {
			return "";
		}
		var store = loadProviders();
		var item = store[state.provider.id];
		return (item && item.key) ? String(item.key) : "";
	}

	function setCurrentKey(key) {
		var store = loadProviders();
		var item = store[state.provider.id] || {};
		if (key) {
			item.key = key;
		} else {
			delete item.key;
		}
		store[state.provider.id] = item;
		saveProviders(store);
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
		var selection = loadSelection();
		var wanted = selection.provider || "";
		var provider = findProvider(wanted);
		if (!provider) {
			provider = state.providers.length ? state.providers[0] : null;
		}
		state.provider = provider;

		if (!state.providers.length) {
			el.provider.innerHTML = "";
			el.provider.appendChild(new Option(tr("(no provider configured)"), ""));
			el.provider.disabled = true;
			return;
		}
		el.provider.disabled = false;
		fillSelect(el.provider, state.providers, provider ? provider.id : "",
			function (p) { return p.id; },
			function (p) { return p.name; });
	}

	function renderModels() {
		var list = modelsFor(state.provider);
		el.modelList.innerHTML = "";
		list.forEach(function (model) {
			var option = document.createElement("option");
			option.value = model.id;
			option.textContent = model.name;
			el.modelList.appendChild(option);
		});

		var selection = loadSelection();
		var wanted = selection.model || "";
		var known = false;
		for (var i = 0; i < list.length; i++) {
			if (list[i].id === wanted) {
				known = true;
				break;
			}
		}
		if (!known) {
			wanted = defaultModelFor(state.provider);
		}
		state.modelId = wanted;
		el.model.value = wanted;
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
		if (state.provider) {
			parts.push(state.provider.name);
		}
		if (state.modelId) {
			parts.push(state.modelId);
		}
		el.badge.textContent = parts.join(" · ");
		el.badge.title = parts.join(" · ");
	}

	function renderKeyField() {
		var provider = state.provider;
		var key = currentKey();
		var own = userKey();
		el.key.value = key;
		el.key.setAttribute("placeholder", provider && provider.custom
			? tr("API key")
			: tr("Leave empty to use the server key"));

		if (!provider) {
			el.keyHint.textContent = "";
			el.keySave.disabled = true;
			el.keyClear.disabled = true;
			el.versionRow.style.display = "none";
			return;
		}
		el.keySave.disabled = false;
		el.keyClear.disabled = !own;

		if (provider.custom) {
			el.keyHint.textContent = own
				? tr("The key is stored in this browser only and the request goes straight to the vendor.")
				: tr("This provider needs an API key.");
		} else if (own) {
			el.keyHint.textContent = tr("Your own key is used for this provider.");
		} else if (provider.serverKey) {
			el.keyHint.textContent = tr("The key configured on the server is used. Save to replace it.");
		} else {
			el.keyHint.textContent = tr("The key configured on the server is used.");
		}

		// The version header is only in the way of the cross origin check of
		// some vendors, and it only matters for a direct request.
		el.versionRow.style.display = provider.custom ? "" : "none";
		el.versionHeader.checked = provider.versionHeader === true;
	}

	function renderCustomProviders() {
		var store = loadProviders();
		el.cpList.innerHTML = "";
		var found = false;
		for (var id in store) {
			if (!has(store, id)) {
				continue;
			}
			var item = store[id];
			if (!item || !item.custom) {
				continue;
			}
			found = true;
			var row = document.createElement("div");
			row.className = "aiw-cprow";

			var name = document.createElement("span");
			name.className = "aiw-cpname";
			name.textContent = item.name || id;
			name.title = item.url;

			var remove = document.createElement("button");
			remove.type = "button";
			remove.className = "aiw-btn aiw-btn-small";
			remove.textContent = tr("Remove");
			remove.onclick = function () {
				var current = loadProviders();
				delete current[id];
				saveProviders(current);
				refreshProviders();
			};

			row.appendChild(name);
			row.appendChild(remove);
			el.cpList.appendChild(row);
		}
		el.cpList.style.display = found ? "" : "none";
	}

	function refreshProviders() {
		state.providers = collectProviders();
		renderProviders();
		renderModels();
		renderKeyField();
		renderCustomProviders();
		updateBadge();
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
		el.modelList = $("aiw-model-list");
		el.key = $("aiw-key");
		el.keyHint = $("aiw-key-hint");
		el.versionRow = $("aiw-version-row");
		el.versionHeader = $("aiw-version-header");
		el.keySave = $("aiw-key-save");
		el.keyClear = $("aiw-key-clear");
		el.cpName = $("aiw-cp-name");
		el.cpUrl = $("aiw-cp-url");
		el.cpKey = $("aiw-cp-key");
		el.cpAdd = $("aiw-cp-add");
		el.cpHint = $("aiw-cp-hint");
		el.cpList = $("aiw-cp-list");
		el.input = $("aiw-input");
		el.output = $("aiw-output");
		el.run = $("aiw-run");
		el.stage = $("aiw-stage");
		el.metrics = $("aiw-metrics");
		el.progress = $("aiw-progress");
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
			renderModels();
			renderKeyField();
			updateBadge();
			rememberSelection();
		};

		el.model.onchange = function () {
			state.modelId = el.model.value.trim();
			updateBadge();
			rememberSelection();
		};
		el.model.oninput = function () {
			state.modelId = el.model.value.trim();
			updateBadge();
		};

		el.lang.onchange = function () {
			state.targetLang = el.lang.value;
		};

		el.keySave.onclick = function () {
			setCurrentKey(el.key.value.trim());
			renderKeyField();
			setStatus(tr("The API key was saved in this browser."));
		};

		el.keyClear.onclick = function () {
			setCurrentKey("");
			renderKeyField();
			setStatus(tr("The API key was reset."));
		};

		el.versionHeader.onchange = function () {
			var store = loadProviders();
			var item = store[state.provider.id] || {};
			item.versionHeader = el.versionHeader.checked;
			store[state.provider.id] = item;
			saveProviders(store);
			state.provider.versionHeader = el.versionHeader.checked;
		};

		el.cpAdd.onclick = function () {
			var name = el.cpName.value.trim();
			var url = el.cpUrl.value.trim();
			var key = el.cpKey.value.trim();
			if (!name || !url) {
				el.cpHint.textContent = tr("The name and the base URL are required.");
				return;
			}
			if (!/^https:\/\//i.test(url)) {
				el.cpHint.textContent = tr("The base URL must start with https://");
				return;
			}
			var id = "custom:" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
			if (!id || id === "custom:") {
				id = "custom:" + Date.now();
			}
			var store = loadProviders();
			store[id] = { custom: true, name: name, url: url.replace(/\/+$/, ""), key: key, versionHeader: el.versionHeader.checked };
			saveProviders(store);
			el.cpName.value = "";
			el.cpUrl.value = "";
			el.cpKey.value = "";
			el.cpHint.textContent = "";
			rememberSelection({ provider: id });
			refreshProviders();
			el.provider.value = id;
			state.provider = findProvider(id);
			renderModels();
			renderKeyField();
			updateBadge();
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

	function rememberSelection(override) {
		var selection = loadSelection();
		if (override) {
			selection = override;
		} else {
			selection.provider = state.provider ? state.provider.id : "";
			selection.model = state.modelId;
		}
		saveSelection(selection);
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
		// Replacing the selected paragraphs is a word processor feature only,
		// the other editors paste the result instead.
		el.replace.disabled = (state.selectionType !== "text") || !state.canReplaceSelection;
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
		var modelId = state.modelId || DEFAULT_MODEL_ID;
		var body = {
			model: modelId,
			max_tokens: DEFAULT_MAX_TOKENS,
			system: SYSTEM_PROMPT,
			messages: [{ role: "user", content: buildUserPrompt() }],
			stream: true
		};

		// A model entry may override what is sent; otherwise it follows the
		// model family (the Chinese vendors take the same parameters).
		var model = currentModelConfig();
		var thinking = (model && model.thinking !== undefined)
			? !!model.thinking
			: supportsAdaptiveThinking(modelId);
		var fallbacks = (model && model.fallbacks !== undefined)
			? !!model.fallbacks
			: isClaude5(modelId);
		var effort = (model && model.effort)
			? model.effort
			: (isClaude5(modelId) ? DEFAULT_EFFORT : "");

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

	function sessionToken() {
		var info = window.Asc.plugin && window.Asc.plugin.info;
		return (info && info.jwt) ? info.jwt : "";
	}

	/**
	 * Build the request. A provider the server knows about goes through
	 * /ai-proxy - the credential is injected there, the user key (if any) is
	 * passed along in the envelope. A provider the user added is called from
	 * the browser with its own key.
	 */
	function buildRequest() {
		var provider = state.provider;
		var body = buildRequestBody();
		// Only a key the user typed is sent along. The key of the server is
		// already known there and does not have to travel with the request.
		var key = userKey();
		var target = buildTargetUrl(provider.url);

		if (provider.custom) {
			var directHeaders = {
				"content-type": "application/json"
			};
			if (key) {
				directHeaders["authorization"] = "Bearer " + key;
			}
			if (provider.versionHeader) {
				directHeaders["anthropic-version"] = API_VERSION;
			}
			return {
				url: target,
				headers: directHeaders,
				data: JSON.stringify(body)
			};
		}

		var proxyHeaders = {
			"content-type": "application/json",
			"anthropic-version": API_VERSION,
			// The proxy pipes the upstream bytes through untouched, so ask the
			// provider for an uncompressed answer: a gzipped SSE stream would
			// arrive as binary noise.
			"accept-encoding": "identity"
		};
		if (body.fallbacks) {
			proxyHeaders["anthropic-beta"] = FALLBACK_BETA;
		}
		var envelope = {
			target: target,
			method: "POST",
			headers: proxyHeaders,
			data: JSON.stringify(body)
		};
		if (key) {
			envelope.key = key;
		}
		return {
			url: state.proxyUrl,
			headers: {
				"Content-Type": "application/json",
				"Authorization": "Bearer " + sessionToken()
			},
			data: JSON.stringify(envelope)
		};
	}

	function generate() {
		if (state.busy) {
			return;
		}
		if (!state.provider) {
			setStatus(tr("No AI provider is configured on the server."), "error");
			return;
		}
		if (!state.provider.custom && !state.proxyUrl) {
			setStatus(tr("The server did not publish any AI settings. Configure aiSettings.providers, aiSettings.actions and aiSettings.models in the DocumentServer configuration."), "error");
			return;
		}
		if (state.provider.custom && !currentKey()) {
			setStatus(tr("This provider needs an API key."), "error");
			return;
		}
		if (!state.provider.custom && !sessionToken()) {
			setStatus(tr("No editor session token is available, the request cannot be authorised."), "error");
			return;
		}

		state.output = "";
		state.inputTokens = undefined;
		state.outputTokens = undefined;
		state.errorMessage = "";
		state.run.chars = 0;
		state.run.duration = 0;
		el.output.value = "";
		el.output.placeholder = tr("Waiting for the model");
		el.tokeninfo.textContent = "";
		setBusy(true);
		setRunState("running", tr("Preparing"));
		setStatus("");

		state.controller = window.AbortController ? new window.AbortController() : null;

		var request = buildRequest();
		var options = {
			method: "POST",
			headers: request.headers,
			body: request.data
		};
		if (state.controller) {
			options.signal = state.controller.signal;
		}

		window.fetch(request.url, options).then(function (response) {
			if (!response.ok) {
				return response.text().then(function (text) {
					throw new Error(describeHttpError(response.status, text));
				});
			}
			setRunState("running", tr("Waiting for the model"));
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
			el.output.placeholder = "";
			if (state.errorMessage) {
				setRunState("error", tr("Failed"));
				setStatus(state.errorMessage, "error");
			} else if (!state.output) {
				setRunState("done", tr("Done"));
				setStatus(tr("The model returned an empty answer."));
			} else {
				setRunState("done", tr("Done"));
				setStatus(tr("Done."));
			}
		}).catch(function (error) {
			setBusy(false);
			state.controller = null;
			el.output.placeholder = "";
			if (error && error.name === "AbortError") {
				setRunState("stopped", tr("Stopped"));
				setStatus(tr("Stopped."));
				return;
			}
			setRunState("error", tr("Failed"));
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
					setRunState("running", tr("Generating"));
					break;
				case "content_block_start":
					blockTypes[payload.index] = (payload.content_block || {}).type;
					setRunState("running", blockTypes[payload.index] === "thinking"
						? tr("Thinking")
						: tr("Generating"));
					break;
				case "content_block_delta":
					var delta = payload.delta || {};
					if (delta.type === "text_delta" && blockTypes[payload.index] !== "thinking") {
						appendText(delta.text || "");
						state.run.chars += (delta.text || "").length;
						updateRunMetrics();
					}
					break;
				case "message_delta":
					if (payload.delta && payload.delta.stop_reason === "refusal") {
						state.errorMessage = tr("The model declined this request. Try to rephrase it.");
						setStatus(state.errorMessage, "error");
					}
					setRunState("running", tr("Finishing"));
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
		el.generate.textContent = busy ? tr("Running...") : tr("Generate");
	}

	/* ------------------------------------------------------------------ *
	 * lifecycle                                                          *
	 * ------------------------------------------------------------------ */

	function init() {
		if (!state.uiReady) {
			cacheElements();
			bindEvents();
			state.uiReady = true;
			setRunState("idle", tr("Idle"));
		}

		var info = window.Asc.plugin && window.Asc.plugin.info;
		state.canReplaceSelection = !info || !info.editorType || info.editorType === "word";

		readSettings();
		applyStaticLabels();
		setBusy(state.busy);
		refreshProviders();
		renderLanguages();
		renderActions();
		applyTheme(window.Asc.plugin.theme);
		updateSelectionInfo();

		if (!state.proxyUrl && !state.providers.length) {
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
