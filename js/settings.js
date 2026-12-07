/**
 * settings.js — PinMate options page controller.
 * Manages language, multi-provider single API key, per-provider model,
 * and the active provider. Everything is stored in chrome.storage.local.
 *
 * Storage shape (see storage.js):
 *   defaultProvider: "siliconflow"
 *   providers: { <name>: { apiKey, apiBase, model } }
 */
(function () {
  const els = {
    notice: document.getElementById("notice"),
    langSelect: document.getElementById("langSelect"),
    providerSelect: document.getElementById("providerSelect"),
    apiBaseField: document.getElementById("apiBaseField"),
    apiBase: document.getElementById("apiBase"),
    apiKeysField: document.getElementById("apiKeysField"),
    ollamaHint: document.getElementById("ollamaHint"),
    hostedHint: document.getElementById("hostedHint"),
    hostedBuy: document.getElementById("hostedBuy"),
    hostedBuyFirst: document.getElementById("hostedBuyFirst"),
    hostedEmail: document.getElementById("hostedEmail"),
    hostedClaim: document.getElementById("hostedClaim"),
    hostedBalance: document.getElementById("hostedBalance"),
    hostedBalanceText: document.getElementById("hostedBalanceText"),
    hostedRefresh: document.getElementById("hostedRefresh"),
    hostedDaily: document.getElementById("hostedDaily"),
    // Key-pool (multi-key) UI.
    apiKeysList: document.getElementById("apiKeysList"),
    apiKeyAdd: document.getElementById("apiKeyAdd"),
    activeKeySelect: document.getElementById("activeKeySelect"),
    rotationAuto: document.getElementById("rotationAuto"),
    rotationManual: document.getElementById("rotationManual"),
    modelCustom: document.getElementById("model-custom"),
    // Per-provider model select containers (one per provider, JS shows the active one).
    modelSelects: {},
    generationLangSelect: document.getElementById("generationLangSelect"),
    injectModeSelect: document.getElementById("injectModeSelect"),
    panelDefaultSelect: document.getElementById("panelDefaultSelect"),
    productLinkEnabled: document.getElementById("productLinkEnabled"),
    autoFill: document.getElementById("autoFill"),
    fillModeSelect: document.getElementById("fillMode"),
    tagConflictSelect: document.getElementById("tagConflictMode"),
    autoFillLink: document.getElementById("autoFillLink"),
    affiliateDisclosure: document.getElementById("affiliateDisclosure"),
    scheduleLater: document.getElementById("scheduleLater"),
    autoClearPanel: document.getElementById("autoClearPanel"),
    btnSave: document.getElementById("btnSave"),
    btnTest: document.getElementById("btnTest"),
    connPill: document.getElementById("connPill"),
    connText: document.getElementById("connText")
  };

  // Map provider name → its .pm-model-select container.
  document.querySelectorAll(".pm-model-select[data-provider]").forEach((wrap) => {
    els.modelSelects[wrap.dataset.provider] = wrap;
  });

  // Eye icons for the per-key show/hide toggle. Inline SVG so the affordance is
  // always visible (no dependency on i18n text), stroke follows currentColor.
  const EYE_OPEN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

  // Delete icon — same specs as the eye icons so both read as one icon set.
  const X_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  // External links used by the support / guide UI.
  const SUPPORT = {
    paypalUrl: "https://www.paypal.com/ncp/payment/WVD4GLTERHKNQ"
  };

  // Preset endpoints per provider. Custom uses a user-supplied base.
  const PROVIDER_BASE = {
    siliconflow: "https://api.siliconflow.cn/v1",
    openai: "https://api.openai.com/v1",
    gemini: "https://generativelanguage.googleapis.com/v1beta",
    custom: "",
    ollama: "http://localhost:11434/v1",
    hosted: "https://pinmate-store.pages.dev/api"
  };

  let cfg = null;          // full config (defaultProvider + providers)
  let currentProvider = "siliconflow";
  let _saveTimer = null;
  let _saveBtnTimer = null;

  /**
   * Build a fresh providers snapshot from the live UI for the given provider,
   * falling back to the stored value for every other provider. This guarantees
   * that an in-progress edit is committed and never silently clobbered by an
   * older `cfg` snapshot held in the closure.
   */
  function buildProvidersFromUI(activeProvider) {
    const next = cloneProviders();
    const slot = next[activeProvider];
    const apiKeys = readApiKeysFromUI();
    const activeKeyIndex = Math.max(0, Math.min(apiKeys.length - 1, parseInt(els.activeKeySelect.value, 10) || 0));
    const rotationMode = (els.rotationManual && els.rotationManual.checked) ? "manual" : "auto";
    slot.apiKeys = apiKeys;
    slot.activeKeyIndex = activeKeyIndex;
    slot.rotationMode = rotationMode;
    slot.apiKey = apiKeys[activeKeyIndex] || "";  // mirror for back-compat
    slot.apiBase = els.apiBase.value.trim() || PROVIDER_BASE[activeProvider] || "";
    slot.model = readModelFromUI(activeProvider);
    next[activeProvider] = slot;
    return next;
  }

  /** Debounced auto-save of a single provider field (apiKey / apiBase / model). */
  function autoSaveField(field) {
    clearTimeout(_saveTimer);
    _saveTimer = setTimeout(async () => {
      cfg = await Storage.setConfig({ providers: buildProvidersFromUI(currentProvider) });
      flashSaveButton();
    }, 200);
  }

  /**
   * Feedback after any save (auto or manual): the Save button turns green and its
   * label switches to "✓ 已保存" / "✓ Saved" for ~2s, then reverts to its normal
   * color and the "保存" / "Save" label. No toast is shown (the button itself is
   * the only signal, per user preference).
   */
  function flashSaveButton() {
    if (!els.btnSave) return;
    els.btnSave.classList.add("saved");
    els.btnSave.textContent = t("savedShort");
    clearTimeout(_saveBtnTimer);
    _saveBtnTimer = setTimeout(() => {
      els.btnSave.classList.remove("saved");
      els.btnSave.textContent = t("save");
    }, 2000);
  }

  function showNotice(keyOrText, type = "ok") {
    const isKey = I18N.en[keyOrText] != null || (I18N.zh && I18N.zh[keyOrText] != null);
    els.notice.textContent = isKey ? t(keyOrText) : keyOrText;
    els.notice.className = "notice show " + type;
    setTimeout(() => {
      els.notice.className = "notice";
    }, 2500);
  }

  function setConn(connected) {
    els.connPill.className = "status-pill" + (connected ? "" : " off");
    els.connText.textContent = connected ? t("statusConnected") : t("statusNotConnected");
  }

  function applyAll() {
    applyStaticI18n(document);
    setConn(els.connPill.classList.contains("off") ? false : true);
    // Re-render the model dropdown so its dynamic list items (e.g. the
    // "__custom__" sentinel row uses t("modelCustomOption")) reflect the
    // current CURRENT_LANG. renderModelSelect's `menu.dataset.populated`
    // guard takes the else branch and just refreshes text — no duplicate
    // event handlers, no DOM rebuild, selection preserved via aria-selected.
    renderModelSelect(currentProvider, readModelFromUI(currentProvider));
    // The guide body lives in i18n (guideHtml) — re-inject on every language change.
    renderGuide();
  }

  /**
   * Read the currently-selected model id from the UI for `provider`.
   *  - Preset pick → returns the preset's id (e.g. "Qwen/Qwen3-Omni-30B-A3B-Captioner")
   *  - Custom pick or value outside preset list → returns the free-form input value
   *
   * Operates entirely on the DOM (no closure state), so it's safe to call from
   * anywhere (applyAll, readForm, save handlers, etc.).
   */
  function readModelFromUI(provider) {
    const selected = _getSelectedPresetId(provider);
    if (selected === "__custom__") {
      return els.modelCustom.value.trim();
    }
    return selected || "";
  }

  /**
   * Get the preset id currently highlighted in the dropdown for `provider`.
   * Returns "__custom__" if the user picked the custom option (or the stored
   * value doesn't match any preset). Returns "" if the menu hasn't been rendered yet.
   */
  function _getSelectedPresetId(provider) {
    const wrap = els.modelSelects[provider];
    if (!wrap) return "";
    const li = wrap.querySelector(".pm-model-select-menu li[aria-selected='true']");
    if (!li) {
      // Fallback to the trigger's data-id (set when an option is clicked).
      const t = wrap.querySelector(".pm-model-select-trigger");
      return t && t.dataset.id ? t.dataset.id : "";
    }
    return li.dataset.id || "";
  }

  /** Read the current provider slot from the form into a provider object. */
  function readProviderSlot() {
    const slot = cloneProvider(currentProvider);
    const apiKeys = readApiKeysFromUI();
    slot.apiKeys = apiKeys;
    slot.activeKeyIndex = Math.max(0, Math.min(apiKeys.length - 1, parseInt(els.activeKeySelect.value, 10) || 0));
    slot.rotationMode = (els.rotationManual && els.rotationManual.checked) ? "manual" : "auto";
    slot.apiKey = apiKeys[slot.activeKeyIndex] || "";
    slot.apiBase = els.apiBase.value.trim() || PROVIDER_BASE[currentProvider] || "";
    slot.model = readModelFromUI(currentProvider);
    return slot;
  }

  /**
   * Render the multi-key pool for the active provider slot. Each row is:
   *   [#n] [password input] [Show] [×]
   * The row matching activeKeyIndex is highlighted. The Active-key select
   * mirrors activeKeyIndex. Rotation-mode radios mirror `rotationMode`.
   */
  function renderApiKeyPool(slot) {
    const apiKeys = (Array.isArray(slot.apiKeys) && slot.apiKeys.length)
      ? slot.apiKeys.map((k) => typeof k === "string" ? k : "")
      : [""];
    const activeIdx = (Number.isInteger(slot.activeKeyIndex) && slot.activeKeyIndex >= 0 && slot.activeKeyIndex < apiKeys.length)
      ? slot.activeKeyIndex
      : 0;
    const mode = slot.rotationMode === "manual" ? "manual" : "auto";

    // Re-render rows.
    els.apiKeysList.innerHTML = "";
    apiKeys.forEach((k, idx) => {
      els.apiKeysList.appendChild(buildApiKeyRow(idx, k, idx === activeIdx));
    });

    // Active-key dropdown.
    refreshActiveKeyOptions();
    els.activeKeySelect.value = String(activeIdx);

    // Rotation mode radios.
    if (els.rotationAuto) els.rotationAuto.checked = (mode !== "manual");
    if (els.rotationManual) els.rotationManual.checked = (mode === "manual");
  }

  /** Build one key row DOM node with wired input/toggle/remove handlers. */
  function buildApiKeyRow(idx, value, isActive) {
    const row = document.createElement("div");
    row.className = "api-key-row" + (isActive ? " is-active" : "");
    row.dataset.idx = String(idx);

    const num = document.createElement("span");
    num.className = "api-key-num";
    num.textContent = "#" + (idx + 1);
    row.appendChild(num);

    // Input wrapper: the eye toggle floats inside the input's right edge.
    const wrap = document.createElement("div");
    wrap.className = "api-key-input-wrap";

    const input = document.createElement("input");
    input.className = "input api-key-input";
    input.type = "password";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = value || "";
    input.dataset.idx = String(idx);
    input.addEventListener("input", () => onApiKeyRowInput(idx));
    wrap.appendChild(input);

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "api-key-toggle";
    toggle.dataset.idx = String(idx);
    // Inline SVG eye icons (open = masked, slashed = revealed) so the affordance
    // stays visible even if the i18n strings for show/hide are unavailable.
    toggle.innerHTML = EYE_OPEN;
    toggle.setAttribute("aria-label", t("show"));
    toggle.title = t("show");
    toggle.addEventListener("click", () => {
      const showing = input.type === "text";
      input.type = showing ? "password" : "text";
      toggle.innerHTML = showing ? EYE_OPEN : EYE_OFF;
      toggle.setAttribute("aria-label", showing ? t("show") : t("hide"));
      toggle.title = showing ? t("show") : t("hide");
      toggle.classList.toggle("is-visible", !showing);
    });
    wrap.appendChild(toggle);

    row.appendChild(wrap);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "api-key-remove";
    remove.dataset.idx = String(idx);
    remove.innerHTML = X_ICON;
    remove.setAttribute("aria-label", t("removeKey"));
    remove.title = t("removeKey");
    remove.addEventListener("click", () => removeApiKeyRow(idx));
    row.appendChild(remove);

    return row;
  }

  /** Mask an api key for display: "…last4" (preserves last 4 chars). */
  function maskKey(k) {
    if (!k || typeof k !== "string") return "—";
    const s = k.trim();
    if (s.length <= 6) return "••••";
    return "…" + s.slice(-4);
  }

  /** Read all keys from the UI inputs (in order). */
  function readApiKeysFromUI() {
    const inputs = els.apiKeysList.querySelectorAll(".api-key-input");
    const out = [];
    inputs.forEach((inp) => out.push(inp.value.trim()));
    if (out.length === 0) out.push("");
    return out;
  }

  /** Append a blank key row and refresh the active-key dropdown. */
  function addApiKeyRow() {
    const inputs = els.apiKeysList.querySelectorAll(".api-key-row");
    const newIdx = inputs.length;
    els.apiKeysList.appendChild(buildApiKeyRow(newIdx, "", false));
    refreshActiveKeyOptions();
    refreshActiveRowHighlight();
    autoSaveField("apiKeys");
  }

  /** Remove a key row by index; keep at least one row.
   *  Rows are rebuilt from the remaining values so the "#N" labels renumber
   *  immediately (deleting #1 turns the old #2 into the new #1). The active
   *  index is adjusted for the shortened list: removed==active -> 0,
   *  removed<active -> shift down one, removed>active -> unchanged. */
  function removeApiKeyRow(idx) {
    const rows = els.apiKeysList.querySelectorAll(".api-key-row");
    if (rows.length <= 1) {
      // Always keep at least one row — clear it instead.
      rows[0].querySelector(".api-key-input").value = "";
      refreshActiveKeyOptions();
      refreshActiveRowHighlight();
      autoSaveField("apiKeys");
      return;
    }
    // Snapshot the values BEFORE mutating the DOM.
    const inputs = Array.from(els.apiKeysList.querySelectorAll(".api-key-input"));
    const kept = inputs.filter((_, i) => i !== idx).map((el) => el.value.trim());

    // Adjust the active index for the shortened list.
    const oldActive = parseInt(els.activeKeySelect.value, 10) || 0;
    let newActive;
    if (oldActive === idx) newActive = 0;
    else if (oldActive > idx) newActive = oldActive - 1;
    else newActive = oldActive;

    // Rebuild every row so numbering and data-idx stay in sync.
    els.apiKeysList.innerHTML = "";
    kept.forEach((v, i) => {
      els.apiKeysList.appendChild(buildApiKeyRow(i, v, i === newActive));
    });
    // Set before refreshActiveKeyOptions(): it re-selects using the current value.
    els.activeKeySelect.value = String(newActive);
    refreshActiveKeyOptions();
    refreshActiveRowHighlight();
    autoSaveField("apiKeys");
  }

  /** When a row input changes, refresh active options + auto-save. */
  function onApiKeyRowInput() {
    refreshActiveKeyOptions();
    autoSaveField("apiKeys");
  }

  /** Rebuild the active-key dropdown options from current rows. */
  function refreshActiveKeyOptions() {
    const inputs = els.apiKeysList.querySelectorAll(".api-key-input");
    const prevIdx = parseInt(els.activeKeySelect.value, 10) || 0;
    els.activeKeySelect.innerHTML = "";
    inputs.forEach((inp, idx) => {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = "Key #" + (idx + 1) + " (" + maskKey(inp.value) + ")";
      if (idx === prevIdx) opt.selected = true;
      els.activeKeySelect.appendChild(opt);
    });
  }

  /** Highlight the row matching activeKeyIndex. */
  function refreshActiveRowHighlight() {
    const activeIdx = parseInt(els.activeKeySelect.value, 10) || 0;
    const rows = els.apiKeysList.querySelectorAll(".api-key-row");
    rows.forEach((row, idx) => {
      row.classList.toggle("is-active", idx === activeIdx);
    });
  }

  function onActiveKeyChange() {
    refreshActiveRowHighlight();
    autoSaveField("apiKeys");
  }

  function onRotationModeChange() {
    autoSaveField("apiKeys");
  }

  function readForm() {
    const providers = cloneProviders();
    providers[currentProvider] = readProviderSlot();
    return {
      lang: els.langSelect.value,
      defaultProvider: cfg.defaultProvider || currentProvider,
      providers: providers,
      generationLang: els.generationLangSelect.value,
      injectMode: els.injectModeSelect ? els.injectModeSelect.value : "full",
      panelDefaultCollapsed: els.panelDefaultSelect ? els.panelDefaultSelect.value === "collapsed" : false,
      productLinkEnabled: !!els.productLinkEnabled.checked,
      autoFill: !!els.autoFill.checked,
      autoFillSet: true, // the user has an explicit choice — don't auto-migrate
      fillMode: (els.fillModeSelect && els.fillModeSelect.value === "append") ? "append" : "replace",
      tagConflictMode: (els.tagConflictSelect && ["replace", "add"].includes(els.tagConflictSelect.value))
        ? els.tagConflictSelect.value : "ask",
      autoFillLink: !!(els.autoFillLink && els.autoFillLink.checked),
      affiliateDisclosure: !!(els.affiliateDisclosure && els.affiliateDisclosure.checked),
      scheduleLater: !!(els.scheduleLater && els.scheduleLater.checked),
      autoClearPanel: !!els.autoClearPanel.checked
    };
  }

  function cloneProviders() {
    const out = {};
    for (const p of Storage.PROVIDERS) {
      const s = (cfg.providers && cfg.providers[p]) || {};
      const apiKeys = Array.isArray(s.apiKeys) && s.apiKeys.length ? s.apiKeys.map((k) => typeof k === "string" ? k : "") : [""];
      const activeKeyIndex = (Number.isInteger(s.activeKeyIndex) && s.activeKeyIndex >= 0 && s.activeKeyIndex < apiKeys.length)
        ? s.activeKeyIndex
        : 0;
      out[p] = {
        apiKey: apiKeys[activeKeyIndex] || "",
        apiKeys: apiKeys,
        activeKeyIndex: activeKeyIndex,
        rotationMode: s.rotationMode === "manual" ? "manual" : "auto",
        apiBase: s.apiBase || "",
        model: s.model || ""
      };
    }
    return out;
  }

  function cloneProvider(name) {
    const s = (cfg.providers && cfg.providers[name]) || {};
    const apiKeys = Array.isArray(s.apiKeys) && s.apiKeys.length ? s.apiKeys.map((k) => typeof k === "string" ? k : "") : [""];
    const activeKeyIndex = (Number.isInteger(s.activeKeyIndex) && s.activeKeyIndex >= 0 && s.activeKeyIndex < apiKeys.length)
      ? s.activeKeyIndex
      : 0;
    return {
      apiKey: apiKeys[activeKeyIndex] || "",
      apiKeys: apiKeys,
      activeKeyIndex: activeKeyIndex,
      rotationMode: s.rotationMode === "manual" ? "manual" : "auto",
      apiBase: s.apiBase || "",
      model: s.model || ""
    };
  }

  /** Switch the visible provider: flush current edits, then load the next slot. */
  async function syncProvider() {
    const prev = currentProvider;
    currentProvider = els.providerSelect.value;

    // Flush any pending edit in the slot we are leaving (e.g. the user typed a
    // key but the 500ms auto-save debounce hasn't fired yet) before we reload
    // the form with the next provider's data — otherwise those edits are lost.
    if (prev !== currentProvider) {
      cfg = await Storage.setConfig({
        providers: buildProvidersFromUI(prev),
        defaultProvider: currentProvider
      });
    } else {
      // Same provider (e.g. re-entrancy) — just persist the selection.
      cfg = await Storage.setConfig({ defaultProvider: currentProvider });
    }

    const slot = cloneProvider(currentProvider);
    renderApiKeyPool(slot);
    els.apiBase.value = slot.apiBase || PROVIDER_BASE[currentProvider] || "";
    if (currentProvider !== "custom" && !slot.apiBase) {
      els.apiBase.value = PROVIDER_BASE[currentProvider] || "";
    }
    // A local server needs no key: hide the whole key pool and show the setup card.
    const isLocal = currentProvider === "ollama" || currentProvider === "hosted";
    els.apiBaseField.style.display = (currentProvider === "custom" || currentProvider === "ollama") ? "block" : "none";
    if (els.apiKeysField) els.apiKeysField.style.display = isLocal ? "none" : "block";
    if (els.ollamaHint) els.ollamaHint.style.display = (currentProvider === "ollama") ? "block" : "none";
    if (els.hostedHint) els.hostedHint.style.display = (currentProvider === "hosted") ? "block" : "none";
    renderModelSelect(currentProvider, slot.model || "");
    flashSaveButton();
  }

  /**
   * Render the model dropdown for the active provider and reflect the stored
   * model id. Behaviour:
   *   - Show the matching provider's `.pm-model-select`, hide the others.
   *   - Populate its menu from AI.VISION_MODEL_PRESETS[provider].
   *   - If `storedModel` matches a preset exactly → select that preset, hide custom input.
   *   - Otherwise → select "__custom__", show custom input, fill it with `storedModel`.
   *   - Set up click + keyboard + outside-click handlers (lazy init).
   */
  function renderModelSelect(provider, storedModel) {
    const presets = AI.VISION_MODEL_PRESETS[provider] || AI.VISION_MODEL_PRESETS.custom;

    // Show only the active provider's container.
    Object.entries(els.modelSelects).forEach(([p, wrap]) => {
      wrap.hidden = (p !== provider);
    });

    const wrap = els.modelSelects[provider];
    if (!wrap) return;
    const trigger = wrap.querySelector(".pm-model-select-trigger");
    const triggerText = wrap.querySelector(".pm-model-select-text");
    const menu = wrap.querySelector(".pm-model-select-menu");

    // Lazily populate menu items (only once per provider).
    if (!menu.dataset.populated) {
      const frag = document.createDocumentFragment();
      presets.forEach((opt) => {
        const li = document.createElement("li");
        li.dataset.id = opt.id;
        li.setAttribute("role", "option");
        li.textContent = opt.id === "__custom__" ? t("modelCustomOption") : opt.id;
        li.tabIndex = 0;
        frag.appendChild(li);
      });
      menu.appendChild(frag);
      menu.dataset.populated = "1";
      // Wire up the JS-driven custom scrollbar (replaces native scrollbar).
      initModelSelectScrollbar(wrap);

      // Close menu when clicking outside.
      document.addEventListener("click", (e) => {
        if (!wrap.contains(e.target)) _closeMenu(wrap);
      });
      // Close on Escape.
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") _closeMenu(wrap);
      });
    } else {
      // Refresh item text (in case presets changed between provider switches — rare).
      const items = menu.querySelectorAll("li");
      presets.forEach((opt, idx) => {
        const li = items[idx];
        if (!li) return;
        li.dataset.id = opt.id;
        li.textContent = opt.id === "__custom__" ? t("modelCustomOption") : opt.id;
      });
      // Trim if the list shrank.
      while (items.length > presets.length) {
        items[items.length - 1].remove();
      }
    }

    // Decide initial selection: exact preset match vs custom.
    const matched = presets.find((p) => p.id === storedModel);
    const useCustom = !matched || storedModel === "__custom__";

    if (useCustom) {
      _selectItem(wrap, "__custom__", storedModel);
    } else {
      _selectItem(wrap, matched.id, matched.id);
    }

    // Wire click / keyboard only once (use a guard to avoid duplicate handlers on re-render).
    if (!wrap.dataset.wired) {
      trigger.addEventListener("click", (e) => {
        e.stopPropagation();
        _toggleMenu(wrap);
      });
      menu.addEventListener("click", (e) => {
        const li = e.target.closest("li");
        if (!li) return;
        _selectItem(wrap, li.dataset.id, li.textContent);
        _closeMenu(wrap);
        // Persist immediately so users don't lose their pick.
        autoSaveField("model");
      });
      menu.addEventListener("keydown", (e) => {
        const li = e.target.closest("li");
        if (!li) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          _selectItem(wrap, li.dataset.id, li.textContent);
          _closeMenu(wrap);
          autoSaveField("model");
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const items = Array.from(menu.querySelectorAll("li"));
          const idx = items.indexOf(li);
          const next = e.key === "ArrowDown" ? items[idx + 1] : items[idx - 1];
          if (next) next.focus();
        }
      });
      // Custom free-form input → debounced auto-save.
      els.modelCustom.addEventListener("input", () => autoSaveField("model"));
      wrap.dataset.wired = "1";
    }
  }

  function _openMenu(wrap) {
    const menu = wrap.querySelector(".pm-model-select-menu");
    const trigger = wrap.querySelector(".pm-model-select-trigger");
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    // Re-sync the custom scrollbar once the menu is laid out (measurements are
    // only valid after it's visible).
    if (wrap._syncScrollbar) requestAnimationFrame(() => wrap._syncScrollbar());
    // Focus the selected item for keyboard users.
    const sel = wrap.querySelector(".pm-model-select-menu li[aria-selected='true']");
    if (sel) requestAnimationFrame(() => sel.focus());
  }
  function _closeMenu(wrap) {
    const menu = wrap.querySelector(".pm-model-select-menu");
    const trigger = wrap.querySelector(".pm-model-select-trigger");
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  }
  function _toggleMenu(wrap) {
    const menu = wrap.querySelector(".pm-model-select-menu");
    if (menu.hidden) _openMenu(wrap);
    else _closeMenu(wrap);
  }

  /**
   * Replace a native scrollbar with a slim themed one, driven entirely by JS
   * (wheel / thumb drag / track click → scroller.scrollTop). The native bar is
   * hidden via CSS; this paints track + thumb and keeps them in sync.
   *
   * @param host     element carrying the [data-scrolling] flag (CSS hook)
   * @param scroller the actually scrolling box
   * @param box      absolutely-positioned wrapper that holds the track
   * @param track    the track element (fades in while scrolling)
   * @param thumb    the draggable thumb
   * @param pad      px to subtract from the scroller height (e.g. menu margins)
   * Idempotent: guarded by host.dataset.customScrollbarInit, and the live sync fn
   * is exposed as host._syncScrollbar so a modal can re-sync once it is visible.
   */
  function initCustomScrollbar(host, scroller, box, track, thumb, pad) {
    if (!host || !scroller || !box || !track || !thumb) return null;
    if (host.dataset.customScrollbarInit) {
      if (host._syncScrollbar) {
        host._syncScrollbar();
        requestAnimationFrame(host._syncScrollbar);
      }
      return host._syncScrollbar;
    }
    host.dataset.customScrollbarInit = "1";

    const PAD = pad || 0;
    let dragging = false, dragStartY = 0, scrollStart = 0, hideTimer = 0;

    function sync() {
      const overflow = scroller.scrollHeight - scroller.clientHeight;
      if (overflow <= 0) {
        box.style.display = "none";
        return;
      }
      // "block", not "": the stylesheet sets `display: none` on the bar, so an
      // empty inline value would fall straight back to hidden.
      box.style.display = "block";
      const boxH = scroller.offsetHeight - PAD;
      box.style.height = boxH + "px";
      const ratio = scroller.clientHeight / scroller.scrollHeight;
      const thumbH = Math.max(24, ratio * boxH);
      thumb.style.height = thumbH + "px";
      const maxTop = Math.max(0, boxH - thumbH);
      thumb.style.transform = "translateY(" + ((scroller.scrollTop / overflow) * maxTop) + "px)";
    }

    function flashTrack() {
      host.dataset.scrolling = "1";
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => { delete host.dataset.scrolling; }, 600);
    }

    scroller.addEventListener("wheel", (e) => {
      e.preventDefault();
      scroller.scrollTop += e.deltaY;
      sync();
      flashTrack();
    }, { passive: false });

    thumb.addEventListener("mousedown", (e) => {
      dragging = true;
      dragStartY = e.clientY;
      scrollStart = scroller.scrollTop;
      e.preventDefault();
    });
    document.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const overflow = scroller.scrollHeight - scroller.clientHeight;
      const boxH = scroller.offsetHeight - PAD;
      const span = boxH - thumb.offsetHeight;
      if (span <= 0) return;
      scroller.scrollTop = scrollStart + (e.clientY - dragStartY) * (overflow / span);
      sync();
    });
    document.addEventListener("mouseup", () => { dragging = false; });

    box.addEventListener("mousedown", (e) => {
      if (e.target === thumb) return;
      const r = box.getBoundingClientRect();
      const ratio = (e.clientY - r.top) / r.height;
      scroller.scrollTop = ratio * (scroller.scrollHeight - scroller.clientHeight);
      sync();
      flashTrack();
    });

    scroller.addEventListener("scroll", sync);
    if (window.ResizeObserver) new ResizeObserver(sync).observe(scroller);
    host._syncScrollbar = sync;
    sync();
    requestAnimationFrame(sync);
    return sync;
  }

  /** Model-select dropdown: same custom bar, with the menu's 8px inner padding. */
  function initModelSelectScrollbar(wrap) {
    const menu = wrap.querySelector(".pm-model-select-menu");
    const sb = wrap.querySelector(".pm-model-select-scrollbar");
    return initCustomScrollbar(
      wrap,
      menu,
      sb,
      sb && sb.querySelector(".pm-model-select-scrollbar-track"),
      sb && sb.querySelector(".pm-model-select-scrollbar-thumb"),
      8
    );
  }

  /**
   * Fill the usage-guide modal from i18n "guideHtml".
   * The body scrolls (wheel / trackpad / keyboard) with the native bar hidden and
   * no painted replacement — see .guide-body in style.css.
   */
  function renderGuide() {
    const body = document.getElementById("guideBody");
    if (!body) return;
    body.innerHTML = t("guideHtml");
  }

  /** Visually mark `id` as selected, update trigger label, and toggle the custom input. */
  function _selectItem(wrap, id, triggerLabel) {
    const menu = wrap.querySelector(".pm-model-select-menu");
    const trigger = wrap.querySelector(".pm-model-select-trigger");
    const triggerText = wrap.querySelector(".pm-model-select-text");
    menu.querySelectorAll("li").forEach((li) => {
      li.setAttribute("aria-selected", li.dataset.id === id ? "true" : "false");
    });
    trigger.dataset.id = id;

    if (id === "__custom__") {
      triggerText.textContent = _presetLabelById(wrap, "__custom__") || t("modelCustomOption");
      els.modelCustom.hidden = false;
      // If the triggerLabel came from a stored-value fallback, populate the input.
      // (Only happens via renderModelSelect's custom branch.)
      if (triggerLabel && triggerLabel !== t("modelCustomOption")) {
        els.modelCustom.value = triggerLabel;
      }
    } else {
      triggerText.textContent = triggerLabel || _presetLabelById(wrap, id) || id;
      els.modelCustom.hidden = true;
    }
  }
  function _presetLabelById(wrap, id) {
    const li = wrap.querySelector(`.pm-model-select-menu li[data-id="${CSS.escape(id)}"]`);
    if (!li) return "";
    return id === "__custom__" ? t("modelCustomOption") : li.textContent;
  }

  async function onSave() {
    cfg = await Storage.setConfig(readForm());
    flashSaveButton();
  }

  // Hosted mode has no API key and no /models endpoint: "Test Connection" just
  // checks that the PinMate relay is reachable (its public config endpoint).
  async function testHosted() {
    const url = "https://pinmate-store.pages.dev/api/config";
    const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(10000) });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error("hosted_unreachable");
    setConn(true);
    const total = await (async () => {
      try {
        const st = await new Promise((resolve) =>
          chrome.storage.local.get(["pmHostedEmail", "pmHostedDevice"], resolve));
        const qs = new URLSearchParams();
        if (st.pmHostedEmail) qs.set("email", st.pmHostedEmail);
        if (st.pmHostedDevice) qs.set("device", st.pmHostedDevice);
        if (!qs.toString()) return null;
        const r = await fetch("https://pinmate-store.pages.dev/api/credits?" + qs.toString(),
          { cache: "no-store", signal: AbortSignal.timeout(10000) });
        const j = await r.json();
        return j && j.ok ? j.total : null;
      } catch (_) { return null; }
    })();
    showNotice(total === null ? "statusConnected" : "hostedConnectedCredits", "ok",
      total === null ? undefined : { n: String(total) });
  }

  // ---------- hosted account: claim + live balance ----------
  const HOSTED_API = "https://pinmate-store.pages.dev/api";
  let hostedTimer = 0;

  async function hostedIdentity() {
    const st = await new Promise((resolve) =>
      chrome.storage.local.get(["pmHostedEmail", "pmHostedDevice"], resolve));
    let email = st.pmHostedEmail || "";
    try {
      const c = await new Promise((resolve) => {
        if (!chrome.cookies || !chrome.cookies.get) return resolve(null);
        chrome.cookies.get({ url: "https://pinmate-store.pages.dev/", name: "pm_email" }, resolve);
      });
      if (c && c.value) email = decodeURIComponent(c.value);
    } catch (_) {}
    let device = st.pmHostedDevice;
    if (!device) {
      device = "pm-" + crypto.randomUUID().replace(/-/g, "");
      await new Promise((resolve) => chrome.storage.local.set({ pmHostedDevice: device }, resolve));
    }
    if (email && email !== st.pmHostedEmail) {
      await new Promise((resolve) => chrome.storage.local.set({ pmHostedEmail: email }, resolve));
    }
    if (els.hostedEmail && email && !els.hostedEmail.value) els.hostedEmail.value = email;
    return { email, device };
  }

  async function refreshHostedBalance() {
    if (!els.hostedBalance || currentProvider !== "hosted") return;
    const id = await hostedIdentity();
    if (!id.email) {
      els.hostedBalance.style.display = "none";
      if (els.hostedBuyFirst) els.hostedBuyFirst.style.display = "block";
      return;
    }
    try {
      const r = await fetch(HOSTED_API + "/credits?email=" + encodeURIComponent(id.email),
        { cache: "no-store", signal: AbortSignal.timeout(8000) });
      const d = await r.json();
      if (!d.ok) return;
      // One unified balance: trial credits + purchases + daily check-ins all
      // live in the same number. No more "purchased 300 · trial 5" confusion.
      const available = Number(d.available != null ? d.available : d.total || 0);
      els.hostedBalanceText.textContent = t("hostedAvailable").replace("{n}", String(available));
      els.hostedBalance.style.display = "block";
      if (els.hostedBuyFirst) els.hostedBuyFirst.style.display = "none";
      // Daily check-in only after the 5 trial credits are used up.
      if (els.hostedDaily) {
        els.hostedDaily.style.display = d.canDaily ? "inline-block" : "none";
      }
    } catch (_) {}
  }

  async function claimHosted() {
    const email = (els.hostedEmail ? els.hostedEmail.value : "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      showNotice("invalidEmail", "error");
      return;
    }
    const id = await hostedIdentity();
    try {
      const r = await fetch(HOSTED_API + "/claim", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, device: id.device }),
        signal: AbortSignal.timeout(10000),
      });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || "claim_failed");
      await new Promise((resolve) =>
        chrome.storage.local.set({ pmHostedEmail: email }, resolve));
      // Render the balance from the claim response directly — no extra fetch
      // that could silently time out and leave the panel hidden.
      const available = Number(d.available != null ? d.available : d.total || 0);
      els.hostedBalanceText.textContent = t("hostedAvailable").replace("{n}", String(available));
      els.hostedBalance.style.display = "block";
      if (els.hostedBuyFirst) els.hostedBuyFirst.style.display = "none";
      if (els.hostedDaily) els.hostedDaily.style.display = d.canDaily ? "inline-block" : "none";
      showNotice("hostedClaimed", "ok");
    } catch (e) {
      showNotice("hostedClaimFailed", "error");
    }
  }

  function startHostedPolling() {
    clearInterval(hostedTimer);
    hostedTimer = setInterval(() => {
      if (currentProvider === "hosted") void refreshHostedBalance();
    }, 5000);
    void refreshHostedBalance();
    // Coming back from the purchase tab / switching windows: re-read at once.
    window.addEventListener("focus", () => {
      if (currentProvider === "hosted") void refreshHostedBalance();
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && currentProvider === "hosted") void refreshHostedBalance();
    });
  }

  async function onTest() {
    if (currentProvider === "hosted") {
      const old = els.btnTest.textContent;
      els.btnTest.disabled = true;
      els.btnTest.textContent = t("testing");
      try { await testHosted(); }
      catch (err) { setConn(false); showNotice("statusNotConnected", "error"); }
      finally { els.btnTest.disabled = false; els.btnTest.textContent = old; }
      return;
    }
    const form = readForm();
    const slot = Object.assign({}, form.providers[currentProvider], { provider: currentProvider });
    if (!slot.apiKey && !Storage.isLocalEndpoint(currentProvider, slot.apiBase)) {
      return showNotice("errNoApiKey", "error");
    }
    // Save first so a successful test reflects persisted config.
    cfg = await Storage.setConfig(form);

    const old = els.btnTest.textContent;
    els.btnTest.disabled = true;
    els.btnTest.textContent = t("testing");
    try {
      const result = await AI.testConnection(slot);
      setConn(true);
      if (result.hasModel === false) {
        showNotice("statusModelMissing", "warn");
      } else {
        showNotice("statusConnected", "ok");
      }
    } catch (err) {
      setConn(false);
      showNotice(AI.errorKey(err), "error");
    } finally {
      els.btnTest.disabled = false;
      els.btnTest.textContent = old;
    }
    startHostedPolling();
  }

  function toggleApiKeyVisibility() {
    // Removed: per-key Show/Hide is now wired inside each row (buildApiKeyRow).
    // This stub remains only so old code paths don't break if anything still
    // references the name — safe to delete in a follow-up.
  }

  async function onLangChange() {
    setLang(els.langSelect.value);
    cfg = await Storage.setConfig({ lang: els.langSelect.value });
    applyAll();
    flashSaveButton();
  }

  async function onGenLangChange() {
    cfg = await Storage.setConfig({ generationLang: els.generationLangSelect.value });
    flashSaveButton();
  }

  async function autoSaveInjectMode() {
    cfg = await Storage.setConfig({ injectMode: els.injectModeSelect.value });
    flashSaveButton();
  }

  /** Panel default state (expanded / collapsed) — saved on change. */
  async function autoSavePanelDefault() {
    cfg = await Storage.setConfig({ panelDefaultCollapsed: els.panelDefaultSelect.value === "collapsed" });
    flashSaveButton();
  }

  /** Debounced auto-save of the product-link toggle. */
  function autoSaveProductLink() {
    clearTimeout(_saveTimer);
    _saveTimer = setTimeout(async () => {
      cfg = await Storage.setConfig({ productLinkEnabled: !!els.productLinkEnabled.checked });
      flashSaveButton();
    }, 200);
  }

  /** Debounced auto-save of the auto-fill-after-generate toggle. */
  function autoSaveAutoFill() {
    clearTimeout(_saveTimer);
    _saveTimer = setTimeout(async () => {
      cfg = await Storage.setConfig({ autoFill: !!els.autoFill.checked, autoFillSet: true });
      flashSaveButton();
    }, 200);
  }

  /** Debounced auto-save of the auto-fill-product-link toggle. */
  function autoSaveAutoFillLink() {
    clearTimeout(_saveTimer);
    _saveTimer = setTimeout(async () => {
      cfg = await Storage.setConfig({ autoFillLink: !!els.autoFillLink.checked });
      flashSaveButton();
    }, 200);
  }

  /** Debounced auto-save of the affiliate-disclosure toggle. */
  function autoSaveAffiliateDisclosure() {
    clearTimeout(_saveTimer);
    _saveTimer = setTimeout(async () => {
      cfg = await Storage.setConfig({ affiliateDisclosure: !!els.affiliateDisclosure.checked });
      flashSaveButton();
    }, 200);
  }

  /** Debounced auto-save of the "publish at a later date" toggle. */
  function autoSaveScheduleLater() {
    clearTimeout(_saveTimer);
    _saveTimer = setTimeout(async () => {
      cfg = await Storage.setConfig({ scheduleLater: !!els.scheduleLater.checked });
      flashSaveButton();
    }, 200);
  }

  /** Debounced auto-save of the panel auto-clear toggle. */
  function autoSaveAutoClearPanel() {
    clearTimeout(_saveTimer);
    _saveTimer = setTimeout(async () => {
      cfg = await Storage.setConfig({ autoClearPanel: !!els.autoClearPanel.checked });
      flashSaveButton();
    }, 200);
  }

  function initSupport() {
    const paypalBtn = document.getElementById("paypalBtn");
    if (paypalBtn) paypalBtn.href = SUPPORT.paypalUrl;

    const guideLink = document.getElementById("apiKeyGuide");
    const apiLink = document.getElementById("apiGuide");
    const supportLink = document.getElementById("supportAuthor");
    const guideModal = document.getElementById("guideModal");
    const apiModal = document.getElementById("apiModal");
    const supportModal = document.getElementById("supportModal");

    function bindModal(link, modal) {
      if (!link || !modal) return;
      const close = modal.querySelector(".modal-close");
      link.addEventListener("click", (e) => { e.preventDefault(); modal.classList.add("show"); });
      if (close) close.addEventListener("click", () => modal.classList.remove("show"));
      modal.addEventListener("click", (e) => { if (e.target === modal) modal.classList.remove("show"); });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && modal.classList.contains("show")) modal.classList.remove("show");
      });
    }

    bindModal(guideLink, guideModal);
    bindModal(apiLink, apiModal);
    bindModal(supportLink, supportModal);
  }

  async function init() {
    cfg = await Storage.getConfig();
    currentProvider = cfg.defaultProvider || "siliconflow";
    const lang = resolveInitialLang(cfg.lang);
    setLang(lang);
    if (!cfg.lang) { cfg.lang = lang; await Storage.setConfig({ lang }); }
    document.documentElement.lang = CURRENT_LANG;

    els.langSelect.value = lang;
    els.providerSelect.value = currentProvider;
    startHostedPolling();
    els.generationLangSelect.value = cfg.generationLang || "en";
    if (els.injectModeSelect) els.injectModeSelect.value = cfg.injectMode || "full";
    if (els.panelDefaultSelect) els.panelDefaultSelect.value = cfg.panelDefaultCollapsed ? "collapsed" : "expanded";
    if (els.productLinkEnabled) els.productLinkEnabled.checked = !!(cfg.productLinkEnabled);
    // Off by default: auto-fill only when the user opted in.
    if (els.autoFill) els.autoFill.checked = !!cfg.autoFill;
    if (els.fillModeSelect) els.fillModeSelect.value = cfg.fillMode === "append" ? "append" : "replace";
    if (els.tagConflictSelect) {
      els.tagConflictSelect.value = ["replace", "add"].includes(cfg.tagConflictMode) ? cfg.tagConflictMode : "ask";
    }
    if (els.autoFillLink) els.autoFillLink.checked = !!cfg.autoFillLink;
    if (els.affiliateDisclosure) els.affiliateDisclosure.checked = !!cfg.affiliateDisclosure;
    if (els.scheduleLater) els.scheduleLater.checked = !!cfg.scheduleLater;
    // Default ON: only an explicit `false` in storage turns auto-clear off.
    if (els.autoClearPanel) els.autoClearPanel.checked = cfg.autoClearPanel !== false;

    syncProvider();
    setConn(false);
    applyAll();

    els.btnSave.addEventListener("click", onSave);
    els.btnTest.addEventListener("click", onTest);
    els.langSelect.addEventListener("change", onLangChange);
    els.generationLangSelect.addEventListener("change", onGenLangChange);
    els.providerSelect.addEventListener("change", syncProvider);

    // Key-pool wiring.
    if (els.apiKeyAdd) els.apiKeyAdd.addEventListener("click", addApiKeyRow);
    if (els.activeKeySelect) els.activeKeySelect.addEventListener("change", onActiveKeyChange);
    if (els.rotationAuto) els.rotationAuto.addEventListener("change", onRotationModeChange);
    if (els.rotationManual) els.rotationManual.addEventListener("change", onRotationModeChange);

    // Per-field independent auto-save: each provider field patches only its own
    // slot, so editing the base never clobbers the keys, etc.
    els.apiBase.addEventListener("input", () => autoSaveField("apiBase"));
    // The model custom free-form input's "input" listener is wired lazily inside
    // renderModelSelect so it only fires while the custom input is actually visible.
    if (els.injectModeSelect) els.injectModeSelect.addEventListener("change", autoSaveInjectMode);
    if (els.panelDefaultSelect) els.panelDefaultSelect.addEventListener("change", autoSavePanelDefault);
    if (els.productLinkEnabled) els.productLinkEnabled.addEventListener("change", autoSaveProductLink);
    if (els.autoFill) els.autoFill.addEventListener("change", autoSaveAutoFill);
    if (els.fillModeSelect) {
      els.fillModeSelect.addEventListener("change", async () => {
        cfg = await Storage.setConfig({ fillMode: els.fillModeSelect.value === "append" ? "append" : "replace" });
        flashSaveButton();
      });
    }
    const openStore = () => window.open("https://pinmate-store.pages.dev/?lang=" +
      (CURRENT_LANG === "zh" ? "zh" : "en"), "_blank", "noopener");
    if (els.hostedBuy) els.hostedBuy.addEventListener("click", openStore);
    if (els.hostedBuyFirst) els.hostedBuyFirst.addEventListener("click", openStore);
    if (els.hostedClaim) els.hostedClaim.addEventListener("click", claimHosted);
    if (els.hostedRefresh) els.hostedRefresh.addEventListener("click", refreshHostedBalance);
    if (els.hostedDaily) {
      els.hostedDaily.addEventListener("click", async () => {
        const id = await hostedIdentity();
        try {
          const r = await fetch(HOSTED_API + "/daily", {
            method: "POST",
            headers: { "Content-Type": "application/json",
              "X-PM-Email": id.email || "", "X-PM-Device": id.device || "" },
            signal: AbortSignal.timeout(10000),
          });
          const d = await r.json();
          if (!r.ok || !d.ok) throw new Error(d.reason || "daily_failed");
          showNotice("hostedDailyClaimed", "ok");
        } catch (e) {
          showNotice("hostedDailyFailed", "error");
        }
        await refreshHostedBalance();
      });
    }
    if (els.hostedEmail) {
      els.hostedEmail.addEventListener("keydown", (e) => {
        if (e.key === "Enter") claimHosted();
      });
    }
    if (els.tagConflictSelect) {
      els.tagConflictSelect.addEventListener("change", async () => {
        const v = ["replace", "add"].includes(els.tagConflictSelect.value) ? els.tagConflictSelect.value : "ask";
        cfg = await Storage.setConfig({ tagConflictMode: v });
        flashSaveButton();
      });
    }
    if (els.autoFillLink) els.autoFillLink.addEventListener("change", autoSaveAutoFillLink);
    if (els.affiliateDisclosure) els.affiliateDisclosure.addEventListener("change", autoSaveAffiliateDisclosure);
    if (els.scheduleLater) els.scheduleLater.addEventListener("change", autoSaveScheduleLater);
    if (els.autoClearPanel) els.autoClearPanel.addEventListener("change", autoSaveAutoClearPanel);

    initSupport();
  }

  document.addEventListener("DOMContentLoaded", init);
})();