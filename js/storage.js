/**
 * storage.js — thin wrapper over chrome.storage.local for PinMate config.
 * All user data (API key, language, models) stays local. Never hard-code a key.
 *
 * Storage shape (multi-provider, single API key per provider):
 *   pinmate_config = {
 *     lang, generationLang, panelDefaultCollapsed, injectMode, autoFill,
 *     productLinkEnabled, autoFillLink, autoClearPanel, affiliateDisclosure,
 *     defaultProvider: "siliconflow",
 *     providers: {
 *       siliconflow: { apiKey, apiBase, model },
 *       openai:      { apiKey, apiBase, model },
 *       gemini:      { apiKey, apiBase, model },
 *       custom:      { apiKey, apiBase, model }
 *     }
 *   }
 * Legacy shapes (flat provider/apiKey/apiBase/model, or provider slot with apiKeys[]) are
 * migrated into the canonical single-key slot on first read.
 */
const PROVIDERS = Object.freeze(["siliconflow", "openai", "gemini", "custom", "ollama", "hosted"]);

// Anything pointing at the loopback interface is a local model server (Ollama /
// LM Studio / llama.cpp): it authenticates nothing, so an empty key must never
// block a request, and it deserves a longer timeout (see ai.js).
const LOOPBACK_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i;
function isLocalEndpoint(provider, apiBase) {
  // "hosted" is a keyless relay: the same no-key path as a local model server.
  // (It is not literally local, but it authenticates with a cookie/device header
  // instead of an API key, which is what this flag actually controls.)
  return provider === "ollama" || provider === "hosted" || LOOPBACK_RE.test(String(apiBase || ""));
}

const DEFAULT_PROVIDERS = Object.freeze({
  siliconflow: {
    apiKey: "",
    apiKeys: [""],
    activeKeyIndex: 0,
    rotationMode: "auto",
    apiBase: "https://api.siliconflow.cn/v1",
    model: "Qwen/Qwen3-Omni-30B-A3B-Instruct",
  },
  openai: {
    apiKey: "",
    apiKeys: [""],
    activeKeyIndex: 0,
    rotationMode: "auto",
    apiBase: "https://api.openai.com/v1",
    model: "gpt-4o",
  },
  gemini: {
    apiKey: "",
    apiKeys: [""],
    activeKeyIndex: 0,
    rotationMode: "auto",
    apiBase: "https://generativelanguage.googleapis.com/v1beta",
    model: "gemini-2.5-flash",
  },
  custom: {
    apiKey: "",
    apiKeys: [""],
    activeKeyIndex: 0,
    rotationMode: "auto",
    apiBase: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
  },
  // Local Ollama (OpenAI-compatible /v1). Ships with a placeholder key so the
  // existing key-pool / "has key" plumbing keeps working untouched — Ollama
  // ignores Authorization entirely. Rotation is meaningless locally.
  ollama: {
    apiKey: "local",
    apiKeys: ["local"],
    activeKeyIndex: 0,
    rotationMode: "manual",
    apiBase: "http://localhost:11434/v1",
    model: "qwen2.5vl:7b",
  },
  // Hosted mode: the relay holds the AI key and counts credits server-side.
  hosted: {
    apiKey: "hosted",
    apiKeys: ["hosted"],
    activeKeyIndex: 0,
    rotationMode: "manual",
    apiBase: "https://pinmate-store.pages.dev/api",
    model: "hosted",
  },
});

const DEFAULT_CONFIG = Object.freeze({
  lang: "en",
  generationLang: "en",
  panelDefaultCollapsed: false, // panel state right after a page load: true = collapsed ("+"), false = expanded
  injectMode: "full", // "full" = show panel on all pinterest pages; "createOnly" = only on Create Pin pages
  autoFill: true, // after a successful generate, write the result into the Pinterest form right away (default on: users expect generated copy to appear in the form)
  fillMode: "replace", // "replace" the field's content or "append" to it when filling again
  tagConflictMode: "ask", // when a product tag already exists: "ask" | "replace" | "add"
  productLinkEnabled: false, // show the per-image product-link card in the panel
  autoFillLink: false, // a link landing in the panel's product-link box runs "Fill All link" by itself
  affiliateDisclosure: false, // tick "Affiliate link or sponsored product" when adding a product tag
  scheduleLater: false, // switch Pinterest's "Publish at a later date" on by itself
  autoClearPanel: true, // wipe the panel by itself when the draft image changes / is removed
  defaultProvider: "siliconflow",
  providers: {
    siliconflow: Object.assign({}, DEFAULT_PROVIDERS.siliconflow),
    openai: Object.assign({}, DEFAULT_PROVIDERS.openai),
    gemini: Object.assign({}, DEFAULT_PROVIDERS.gemini),
    custom: Object.assign({}, DEFAULT_PROVIDERS.custom),
    ollama: Object.assign({}, DEFAULT_PROVIDERS.ollama),
  },
});

let _ctxInvalidated = false;
function _isCtxError(e) {
  return !!e && /Extension context invalidated/i.test(e.message || String(e));
}
function _markCtxInvalidated() {
  _ctxInvalidated = true;
}

function _deepMergeProviders(stored) {
  const out = {};
  for (const p of PROVIDERS) {
    const def = DEFAULT_PROVIDERS[p];
    const s = (stored && stored[p]) || {};
    // Migrate legacy models[]/defaultModel fields into a single model string.
    let model = typeof s.model === "string" ? s.model : def.model;
    if ((!model || !s.model) && Array.isArray(s.models) && s.models.length) {
      model = s.models[0];
    }
    // Build apiKeys array. Precedence (dedup, order-preserving):
    //   1. Stored apiKeys[] (each entry trimmed; empties dropped)
    //   2. Legacy single apiKey string (prepended if not already present)
    // Always end with at least one slot so the UI can render an input row.
    let apiKeys = [];
    if (Array.isArray(s.apiKeys)) {
      for (const k of s.apiKeys) {
        if (typeof k === "string" && k.trim()) apiKeys.push(k.trim());
      }
    }
    if (typeof s.apiKey === "string" && s.apiKey.trim() && apiKeys.indexOf(s.apiKey.trim()) === -1) {
      apiKeys.unshift(s.apiKey.trim());
    }
    if (apiKeys.length === 0) apiKeys = [""];
    // activeKeyIndex: bounds-check against apiKeys length; default 0.
    let activeKeyIndex = 0;
    if (Number.isInteger(s.activeKeyIndex) && s.activeKeyIndex >= 0 && s.activeKeyIndex < apiKeys.length) {
      activeKeyIndex = s.activeKeyIndex;
    }
    // rotationMode: "auto" (failover on quota/invalid) | "manual" (stick to active); default "auto".
    const rotationMode = (s.rotationMode === "manual" || s.rotationMode === "auto") ? s.rotationMode : "auto";
    // Mirror the active key as `apiKey` for back-compat (popup/content still read cfg.apiKey).
    const apiKey = apiKeys[activeKeyIndex] || "";
    out[p] = {
      apiKey: apiKey,
      apiKeys: apiKeys,
      activeKeyIndex: activeKeyIndex,
      rotationMode: rotationMode,
      apiBase: typeof s.apiBase === "string" ? s.apiBase : def.apiBase,
      model: model,
    };
  }
  return out;
}

// One-time migration: legacy flat provider/apiKey/apiBase/model -> siliconflow slot.
function _migrateLegacy(stored) {
  if (!stored || typeof stored !== "object") return null;
  if (stored.provider || stored.apiKey || stored.apiBase || stored.model) {
    const legacy = {
      apiKey: stored.apiKey || "",
      apiBase: stored.apiBase || "https://api.siliconflow.cn/v1",
      model: stored.model || "Qwen/Qwen3-Omni-30B-A3B-Instruct",
    };
    return {
      defaultProvider: "siliconflow",
      providers: {
        siliconflow: Object.assign({}, DEFAULT_PROVIDERS.siliconflow, legacy),
      },
    };
  }
  return null;
}

const Storage = {
  PROVIDERS,
  isLocalEndpoint,

  async getConfig() {
    if (_ctxInvalidated) return Object.assign({}, DEFAULT_CONFIG);
    try {
      const data = await chrome.storage.local.get("pinmate_config");
      const stored = data.pinmate_config || {};
      if (Object.keys(stored).length === 0) return Object.assign({}, DEFAULT_CONFIG);

      const migrated = _migrateLegacy(stored);
      if (migrated) {
        const next = Object.assign({}, DEFAULT_CONFIG, migrated);
        next.providers = _deepMergeProviders(migrated.providers);
        await chrome.storage.local.set({ pinmate_config: next });
        return next;
      }

      const next = Object.assign({}, DEFAULT_CONFIG, stored);
      // Migrate the legacy `panelCollapsed` (last-used state) into the explicit
      // default-state setting so old users keep the state they had.
      if (typeof stored.panelDefaultCollapsed !== "boolean" && typeof stored.panelCollapsed === "boolean") {
        next.panelDefaultCollapsed = stored.panelCollapsed;
      }
      delete next.panelCollapsed;
      // One-time migration: auto-fill is now ON by default. Users who never
      // touched the toggle had `false` stored from the old default; turn it on
      // for them once. Users who explicitly switched it OFF keep their choice
      // (tracked by the `autoFillSet` marker written by settings.js).
      if (next.autoFill === false && !stored.autoFillSet) {
        next.autoFill = true;
        try { await chrome.storage.local.set({ pinmate_config: next }); } catch (_) {}
      }
      next.defaultProvider = stored.defaultProvider || "siliconflow";
      next.providers = _deepMergeProviders(stored.providers);
      return next;
    } catch (e) {
      if (_isCtxError(e)) {
        _markCtxInvalidated();
        return Object.assign({}, DEFAULT_CONFIG);
      }
      throw e;
    }
  },

  async setConfig(partial) {
    if (_ctxInvalidated) return Object.assign({}, DEFAULT_CONFIG, partial);
    try {
      const current = await this.getConfig();
      const next = Object.assign({}, current, partial);
      await chrome.storage.local.set({ pinmate_config: next });
      return next;
    } catch (e) {
      if (_isCtxError(e)) {
        _markCtxInvalidated();
        return Object.assign({}, DEFAULT_CONFIG, partial);
      }
      throw e;
    }
  },

  async getLang() {
    const cfg = await this.getConfig();
    return cfg.lang || "en";
  },

  async hasApiKey() {
    const cfg = await this.getConfig();
    const slot = (cfg.providers && cfg.providers[cfg.defaultProvider || "siliconflow"]) || {};
    return Array.isArray(slot.apiKeys) && slot.apiKeys.some((k) => typeof k === "string" && k.trim());
  },

  // Returns the active (default) provider's full config.
  async getActiveProviderConfig() {
    const cfg = await this.getConfig();
    const name = cfg.defaultProvider || "siliconflow";
    const slot = (cfg.providers && cfg.providers[name]) || {};
    const apiKeys = Array.isArray(slot.apiKeys) && slot.apiKeys.length ? slot.apiKeys : [""];
    const activeKeyIndex = (Number.isInteger(slot.activeKeyIndex) && slot.activeKeyIndex >= 0 && slot.activeKeyIndex < apiKeys.length)
      ? slot.activeKeyIndex
      : 0;
    // Hosted apiBase changed from /api/generate to /api (ai.js appends
    // "/chat/completions" itself). Migrate old saved slots in place.
    let apiBase = slot.apiBase || "";
    if (name === "hosted" && /\/api\/generate\/?$/i.test(apiBase)) {
      apiBase = apiBase.replace(/\/api\/generate\/?$/i, "/api");
      slot.apiBase = apiBase;
      void this.setConfig({ providers: { [name]: slot } });
    }
    return {
      provider: name,
      apiKeys: apiKeys,
      activeKeyIndex: activeKeyIndex,
      rotationMode: slot.rotationMode === "manual" ? "manual" : "auto",
      apiKey: apiKeys[activeKeyIndex] || "",  // back-compat mirror of active key
      apiBase,
      model: slot.model || "",
    };
  },

  /**
   * Persist the active key index for a provider. Called by the AI layer after
   * auto-failover flips to a different key, so manual / restart picks up where
   * the auto-failover left off.
   */
  async setActiveKeyIndex(providerName, idx) {
    if (_ctxInvalidated) return null;
    const cfg = await this.getConfig();
    const slot = (cfg.providers && cfg.providers[providerName]) || null;
    if (!slot) return cfg;
    const apiKeys = Array.isArray(slot.apiKeys) ? slot.apiKeys : [""];
    if (!Number.isInteger(idx) || idx < 0 || idx >= apiKeys.length) return cfg;
    const next = Object.assign({}, cfg);
    next.providers = Object.assign({}, cfg.providers);
    next.providers[providerName] = Object.assign({}, slot, {
      activeKeyIndex: idx,
      apiKey: apiKeys[idx] || "",
    });
    await chrome.storage.local.set({ pinmate_config: next });
    return next;
  },

  isContextInvalidated() {
    return _ctxInvalidated;
  },
};
