/**
 * ai.js — AI API client for PinMate.
 * Exposes:
 *   AI.testConnection(cfg)
 *   AI.analyzeImage(cfg, { imageUrl, pageText, lang })
 *   AI.generateContent(cfg, { analysis, lang })
 *   AI.generateDirect(cfg, { imageUrl, pageText, lang })
 *   AI.generateSingle(cfg, { analysis, lang, field, imageUrl })
 *
 * Supports two API shapes:
 *   - OpenAI-compatible (siliconflow / openai / custom): POST {base}/chat/completions
 *   - Gemini: POST {base}/models/{model}:generateContent?key=KEY
 *
 * Single API key per provider, stored at cfg.apiKey.
 * No API key is bundled; keys come from chrome.storage.local.
 */
const AI = {
  /**
   * In-memory cooldown set for failed keys within the current session.
   * Keyed as "<provider>::<last8chars>". Prevents the failover loop from
   * re-trying a key that just returned 401/403/429 in the same session.
   * Reset on extension reload.
   */
  _cooldown: new Set(),

  /**
   * Curated vision-capable model presets shown in the Settings UI.
   * Only models that officially accept image input (multimodal / VLM) are
   * included — PinMate needs image-to-text. Each provider list ends with
   * the sentinel "__custom__" which the UI maps to a free-form input.
   *
   * Sources verified 2026-09-08:
   *   siliconflow: https://www.siliconflow.com/models/qwen (Vision tab)
   *   openai:       https://platform.openai.com/docs/models (gpt-4o / gpt-4.1 family)
   *   gemini:       https://ai.google.dev/gemini-api/docs/models (2.5 family)
   */
  VISION_MODEL_PRESETS: Object.freeze({
    siliconflow: [
      // 2026-09-08 (rev.2): curated against the user's second SiliconFlow Vision
      // screenshot (docs/reference/siliconflow-vision-models.png). Only the
      // non-deprecated, non-Thinking Qwen vision models that actually appear in
      // that list are kept. User-favourites pinned to top. Total = 5 vision
      // presets; __custom__ is the free-form escape hatch and is not counted.
      // Removed this round: Qwen/Qwen2.5-VL-3B-Instruct, -7B-Instruct,
      // -32B-Instruct and -72B-Instruct — none of these appear in the user's
      // actual screenshot (the 2.5-VL family is gone / deprecated on SiliconFlow).
      { id: "Qwen/Qwen3-Omni-30B-A3B-Captioner" },
      { id: "Qwen/Qwen3-Omni-30B-A3B-Instruct" },
      { id: "Qwen/Qwen3-VL-8B-Instruct" },
      { id: "Qwen/Qwen3-VL-30B-A3B-Instruct" },
      { id: "Qwen/Qwen3-VL-32B-Instruct" },
      { id: "__custom__" }
    ],
    openai: [
      { id: "gpt-4o" },
      { id: "gpt-4o-mini" },
      { id: "gpt-4.1" },
      { id: "gpt-4.1-mini" },
      { id: "__custom__" }
    ],
    gemini: [
      { id: "gemini-2.5-flash" },
      { id: "gemini-2.5-pro" },
      { id: "gemini-2.0-flash" },
      { id: "__custom__" }
    ],
    custom: [
      { id: "__custom__" }
    ],
    // Local Ollama. The user's installed model is the preset; __custom__ covers
    // anything else they pull later (e.g. minicpm-v, llama3.2-vision).
    ollama: [
      { id: "qwen2.5vl:7b" },
      { id: "__custom__" }
    ],
    hosted: [{ id: "hosted" }]
  }),

  /** A cfg pointing at a local model server (Ollama / LM Studio)? */
  _isLocal(cfg) {
    return (typeof Storage !== "undefined" && Storage.isLocalEndpoint)
      ? Storage.isLocalEndpoint(cfg && cfg.provider, cfg && cfg.apiBase)
      : (cfg && cfg.provider) === "ollama";
  },

  /**
   * Tag the provider config with a fresh operation id. One user action ("one
   * click of Generate") fires several AI calls (main pass + an alt-text retry
   * when the draft overflows the limit); the relay charges the op once and
   * answers the retries free of charge.
   */
  _beginOp(cfg) {
    try {
      if (cfg && cfg.provider === "hosted") {
        // A fresh user action starts unmarked (chargeable). Follow-up calls in
        // the same action are marked retry by _ensureAltText below.
        cfg.__opId = "";
        cfg.__retry = false;
      }
    } catch (_) {}
    return cfg;
  },

  _normalizeBase(input, provider) {
    let b = (input || "").trim().replace(/\/+$/, "");
    // Default fallback is for the most common provider (siliconflow) since the
    // helper is provider-agnostic. In practice settings.js always persists a
    // apiBase before any real call runs, so this fallback is only hit for
    // edge cases (e.g. user wiped base in storage). Picking siliconflow is
    // safer than picking gemini because gemini has a unique path shape
    // (`/models/{m}:generateContent`) and would 404 on /chat/completions
    // calls if a non-gemini provider ever inherits this fallback.
    if (!b) return provider === "ollama" ? "http://localhost:11434/v1" : "https://api.siliconflow.cn/v1";
    b = b.replace(/\/(chat|images|embeddings|audio)\/(completions|messages)$/i, "");
    b = b.replace(/\/v1\/messages$/i, "");
    return b;
  },

  _isGemini(cfg) {
    return (cfg.provider || "") === "gemini";
  },

  /** Resolve the effective key pool for a cfg. */
  _resolveKeyPool(cfg) {
    let keys = Array.isArray(cfg.apiKeys)
      ? cfg.apiKeys.filter((k) => typeof k === "string" && k.trim())
      : [];
    // A local server / hosted relay authenticates via headers or nothing at all:
    // never let an empty key block it, and never rotate/cooldown the placeholder.
    if (!keys.length && this._isLocal(cfg)) keys = ["local"];
    if (this._isLocal(cfg)) {
      return { keys: keys.slice(0, 1), index: 0, mode: "manual" };
    }
    let index = 0;
    if (Number.isInteger(cfg.activeKeyIndex) && cfg.activeKeyIndex >= 0 && cfg.activeKeyIndex < keys.length) {
      index = cfg.activeKeyIndex;
    }
    // Local servers have no quota and no key rotation worth doing.
    const mode = this._isLocal(cfg) ? "manual" : (cfg.rotationMode === "manual" ? "manual" : "auto");
    return { keys, index, mode };
  },

  /** Stable cooldown key per (provider, api-key). */
  _cooldownKey(provider, key) {
    return (provider || "") + "::" + String(key || "").slice(-8);
  },

  /** Decide whether an error should trigger failover to the next key. */
  _shouldFailover(err) {
    return !!(err && err._failoverEligible === true);
  },

  // ---------- OpenAI-compatible chat ----------
  _endpoint(cfg) {
    const base = this._normalizeBase(cfg.apiBase, cfg && cfg.provider).replace(/\/chat\/completions$/, "");
    return base + "/chat/completions";
  },

  async _openaiChat(cfg, { model, messages, jsonMode = false, maxTokens = 800, apiKey }) {
    const local = this._isLocal(cfg);
    const body = {
      model,
      messages,
      temperature: 0.7,
      max_tokens: maxTokens
    };
    if (jsonMode) body.response_format = { type: "json_object" };

    // Local models are slow (a 7B vision model on one GPU can take 30-120s for a
    // single pin), so they get a much longer budget than the cloud endpoints.
    const timeoutMs = local ? 180000 : 60000;
    const send = async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const headers = {
        "Content-Type": "application/json",
        Authorization: "Bearer " + apiKey
      };
      if (cfg.provider === "hosted") {
        // The relay identifies the user by the PayPal email cookie and a device id.
        try {
          const st = await new Promise((resolve) =>
            chrome.storage.local.get(["pmHostedEmail", "pmHostedDevice"], resolve));
          if (st.pmHostedEmail) headers["X-PM-Email"] = st.pmHostedEmail;
          if (st.pmHostedDevice) headers["X-PM-Device"] = st.pmHostedDevice;
          if (cfg.__retry) headers["X-PM-Retry"] = "1";
        } catch (_) {}
      }
      try {
        return await fetch(this._endpoint(cfg), {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: controller.signal
        });
      } catch (netErr) {
        const aborted = !!(netErr && netErr.name === "AbortError");
        const e = new Error(aborted ? "TIMEOUT" : "NETWORK");
        e.code = aborted ? "TIMEOUT" : (local ? "LOCAL_DOWN" : "NETWORK");
        throw e;
      } finally {
        clearTimeout(timer);
      }
    };

    let resp = await send();

    // Some local servers reject `response_format` outright; retry once without it
    // so a strict JSON-mode flag cannot cost the whole generation.
    if (jsonMode && resp.status === 400) {
      try {
        const detail = (await resp.text()).slice(0, 200);
        console.debug("[PinMate] json mode rejected (" + detail + "), retrying without response_format");
      } catch (_) {}
      delete body.response_format;
      resp = await send();
    }

    if (resp.status === 401 || resp.status === 403) {
      let detail = "";
      try { detail = (await resp.text()).slice(0, 300); } catch (_) {}
      // A local server answers 403 when the extension's Origin is not allowed
      // (OLLAMA_ORIGINS). That is not a bad key — saying so would send the user
      // hunting for a key that does not exist.
      const originBlocked = local && /origin|cors|not allowed|forbidden/i.test(detail);
      if (originBlocked) {
        const e = new Error("LOCAL_ORIGIN");
        e.code = "LOCAL_ORIGIN";
        e.status = resp.status;
        e.detail = detail;
        throw e;
      }
      const e = new Error("INVALID_API_KEY");
      e.code = "AUTH";
      e.status = resp.status;
      e._failoverEligible = true;
      throw e;
    }
    if (resp.status === 429) {
      // Hosted relay 429 = upstream AI busy (temporary); BYO-Key 429 = quota.
      const e = new Error("RATE_LIMITED");
      e.code = (cfg && cfg.provider === "hosted") ? "BUSY" : "QUOTA_EXHAUSTED";
      e.status = 429;
      e._failoverEligible = true;
      throw e;
    }
    if (!resp.ok) {
      let detail = "";
      try { detail = (await resp.text()).slice(0, 300); } catch (_) {}
      const e = new Error("API " + resp.status + " " + detail);
      e.code = "API";
      e.status = resp.status;
      throw e;
    }

    const data = await resp.json();
    const content = data && data.choices && data.choices[0] &&
      data.choices[0].message && data.choices[0].message.content;
    if (!content) {
      const e = new Error("EMPTY");
      e.code = "API";
      throw e;
    }
    return content;
  },

  // ---------- Gemini chat ----------
  _geminiEndpoint(cfg, model) {
    const base = this._normalizeBase(cfg.apiBase) || "https://generativelanguage.googleapis.com/v1beta";
    return base + "/models/" + encodeURIComponent(model) + ":generateContent";
  },

  async _geminiChat(cfg, { model, messages, jsonMode = false, maxTokens = 800, apiKey }) {
    // Convert OpenAI-style messages into Gemini contents.
    const contents = [];
    let systemInstruction = "";
    for (const m of messages) {
      if (m.role === "system") { systemInstruction += (systemInstruction ? "\n" : "") + m.content; continue; }
      const role = m.role === "assistant" ? "model" : "user";
      const parts = [];
      const content = m.content;
      if (typeof content === "string") {
        parts.push({ text: content });
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (part.type === "text") parts.push({ text: part.text });
          else if (part.type === "image_url") {
            const url = part.image_url && part.image_url.url;
            if (url) {
              if (url.startsWith("data:")) {
                const m = url.match(/^data:([^;]+);base64,(.*)$/);
                if (m) parts.push({ inline_data: { mime_type: m[1], data: m[2] } });
              } else {
                parts.push({ file_data: { file_uri: url } });
              }
            }
          }
        }
      }
      if (parts.length) contents.push({ role, parts });
    }

    const generationConfig = { maxOutputTokens: maxTokens, temperature: 0.7 };
    if (jsonMode) generationConfig.responseMimeType = "application/json";

    const payload = { contents };
    if (systemInstruction) payload.systemInstruction = { parts: [{ text: systemInstruction }] };
    payload.generationConfig = generationConfig;

    const url = this._geminiEndpoint(cfg, model) + "?key=" + encodeURIComponent(apiKey);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);

    let resp;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
    } catch (netErr) {
      clearTimeout(timer);
      const e = new Error((netErr && netErr.name === "AbortError") ? "TIMEOUT" : "NETWORK");
      e.code = (netErr && netErr.name === "AbortError") ? "TIMEOUT" : "NETWORK";
      throw e;
    }
    clearTimeout(timer);

    if (resp.status === 400 && jsonMode) {
      // Gemini may reject JSON mode for some models; retry once without it.
      try {
        const retry = await this._geminiChatRaw(cfg, { model, messages, maxTokens, apiKey });
        return retry;
      } catch (_) {}
    }
    if (resp.status === 400) {
      // Could be an invalid model name; surface a clearer error.
      let detail = "";
      try { detail = (await resp.text()).slice(0, 300); } catch (_) {}
      const e = new Error("API 400 " + detail);
      e.code = "API";
      e.status = 400;
      throw e;
    }
    if (resp.status === 403) {
      const e = new Error("INVALID_API_KEY");
      e.code = "AUTH";
      e.status = 403;
      e._failoverEligible = true;
      throw e;
    }
    if (resp.status === 429) {
      const e = new Error("QUOTA_EXHAUSTED");
      e.code = "QUOTA_EXHAUSTED";
      e.status = 429;
      e._failoverEligible = true;
      throw e;
    }
    if (!resp.ok) {
      let detail = "";
      try { detail = (await resp.text()).slice(0, 300); } catch (_) {}
      const e = new Error("API " + resp.status + " " + detail);
      e.code = "API";
      e.status = resp.status;
      throw e;
    }

    const data = await resp.json();
    const text = data && data.candidates && data.candidates[0] &&
      data.candidates[0].content && data.candidates[0].content.parts &&
      data.candidates[0].content.parts.map((p) => p.text || "").join("");
    if (!text) {
      const e = new Error("EMPTY");
      e.code = "API";
      throw e;
    }
    return text;
  },

  async _geminiChatRaw(cfg, { model, messages, maxTokens, apiKey }) {
    const contents = [];
    let systemInstruction = "";
    for (const m of messages) {
      if (m.role === "system") { systemInstruction += (systemInstruction ? "\n" : "") + m.content; continue; }
      const role = m.role === "assistant" ? "model" : "user";
      const parts = [];
      const content = m.content;
      if (typeof content === "string") parts.push({ text: content });
      else if (Array.isArray(content)) {
        for (const part of content) {
          if (part.type === "text") parts.push({ text: part.text });
          else if (part.type === "image_url") {
            const url = part.image_url && part.image_url.url;
            if (url && url.startsWith("data:")) {
              const mm = url.match(/^data:([^;]+);base64,(.*)$/);
              if (mm) parts.push({ inline_data: { mime_type: mm[1], data: mm[2] } });
            }
          }
        }
      }
      if (parts.length) contents.push({ role, parts });
    }
    const payload = { contents, generationConfig: { maxOutputTokens: maxTokens, temperature: 0.7 } };
    if (systemInstruction) payload.systemInstruction = { parts: [{ text: systemInstruction }] };
    const url = this._geminiEndpoint(cfg, model) + "?key=" + encodeURIComponent(apiKey);
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await resp.json();
    const t = data && data.candidates && data.candidates[0] &&
      data.candidates[0].content && data.candidates[0].content.parts &&
      data.candidates[0].content.parts.map((p) => p.text || "").join("");
    if (!t) { const e = new Error("EMPTY"); e.code = "API"; throw e; }
    return t;
  },

  /**
   * Pick a sensible model fallback for a given provider when cfg.model is empty.
   * Picks a vision-capable default so image analysis still works out of the box.
   */
  _defaultModel(cfg) {
    if (cfg.provider === "gemini") return "gemini-2.5-flash";
    if (cfg.provider === "ollama") return "qwen2.5vl:7b";
    return "Qwen/Qwen3-Omni-30B-A3B-Instruct";
  },

  /**
   * Unified chat entry: routes to OpenAI or Gemini with key-pool failover.
   * Auto mode = tries keys from activeKeyIndex, skips cooldown, switches on
   *   key-level failures (401/403/429). Persists the new active index on
   *   successful failover so reloads stick.
   * Manual mode = always uses activeKeyIndex; no failover, no auto-skip.
   */
  async _chat(cfg, opts) {
    const pool = this._resolveKeyPool(cfg);
    if (!pool.keys.length) {
      const e = new Error("NO_API_KEY");
      e.code = "NO_API_KEY";
      throw e;
    }
    const provider = cfg.provider || "";
    const tryCount = pool.mode === "auto" ? pool.keys.length : 1;
    let lastErr = null;
    for (let i = 0; i < tryCount; i++) {
      const idx = (pool.index + i) % pool.keys.length;
      const k = pool.keys[idx];
      const ck = this._cooldownKey(provider, k);
      // A keyless relay (hosted/local) has no alternate key to fail over to —
      // a stale cooldown entry from an earlier failed attempt must not block it.
      if (!this._isLocal(cfg) && this._cooldown.has(ck)) continue;
      try {
        const result = this._isGemini(cfg)
          ? await this._geminiChat(cfg, Object.assign({}, opts, { apiKey: k }))
          : await this._openaiChat(cfg, Object.assign({}, opts, { apiKey: k }));
        if (pool.mode === "auto" && idx !== pool.index) {
          cfg.activeKeyIndex = idx;
          cfg.apiKey = k;
          try { await Storage.setActiveKeyIndex(provider, idx); } catch (_) {}
        }
        return result;
      } catch (err) {
        lastErr = err;
        if (this._shouldFailover(err) && i < tryCount - 1) {
          this._cooldown.add(ck);
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
    const e = new Error("ALL_KEYS_FAILED");
    e.code = "ALL_KEYS_FAILED";
    throw e;
  },

  /** Lightweight probe: validate key + endpoint by hitting the models list. */
  async testConnection(cfg) {
    const pool = this._resolveKeyPool(cfg);
    const idx = pool.index;
    const key = ((pool.keys[idx] || pool.keys[0]) || "").trim();
    if (!key) {
      const e = new Error("NO_API_KEY");
      e.code = "NO_API_KEY";
      throw e;
    }
    const local = this._isLocal(cfg);
    const base = this._normalizeBase(cfg.apiBase, cfg && cfg.provider);
    const model = cfg.model || "";

    const isGemini = this._isGemini(cfg);
    const url = isGemini
      ? base + "/models?key=" + encodeURIComponent(key)
      : base + "/models";

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let res;
    try {
      const opts = { method: "GET", signal: controller.signal };
      if (!isGemini) opts.headers = { Authorization: "Bearer " + key };
      res = await fetch(url, opts);
    } catch (err) {
      const aborted = !!(err && err.name === "AbortError");
      const e = new Error(aborted ? "TIMEOUT" : "NETWORK_ERROR");
      e.code = aborted ? "TIMEOUT" : (local ? "LOCAL_DOWN" : "NETWORK");
      throw e;
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 401 || res.status === 403) {
      let detail = "";
      try { detail = (await res.text()).slice(0, 300); } catch (_) {}
      if (local && /origin|cors|not allowed|forbidden/i.test(detail)) {
        const e = new Error("LOCAL_ORIGIN");
        e.code = "LOCAL_ORIGIN";
        e.status = res.status;
        e.detail = detail;
        throw e;
      }
      const e = new Error("INVALID_API_KEY");
      e.code = "AUTH";
      throw e;
    }
    if (res.status === 404) {
      const e = new Error("MODEL_NOT_FOUND");
      e.code = "BAD_URL";
      throw e;
    }
    if (!res.ok) {
      let detail = "";
      try { detail = (await res.text()).slice(0, 200); } catch (_) {}
      const e = new Error("HTTP_" + res.status + (detail ? ": " + detail : ""));
      e.code = "API";
      throw e;
    }

    let models = [];
    try {
      const data = await res.json();
      if (isGemini) {
        const list = data.models || [];
        models = list.map((m) => (m && (m.name || m.model)) || "").filter(Boolean)
          .map((n) => n.replace(/^models\//, ""));
      } else {
        const list = data.models || data.data || data.list || (Array.isArray(data) ? data : []);
        models = list.map((m) => (m && (m.id || m.name || m.model)) || "").filter(Boolean);
      }
    } catch (_) {}

    const hasModel = !model || models.some((id) => id.toLowerCase() === model.toLowerCase());
    return { ok: true, models, hasModel };
  },

  /** Analyze the Pinterest image with a vision model. Returns a structured object. */
  async analyzeImage(cfg, { imageUrl, pageText = "", lang = "en" }) {
    this._beginOp(cfg); // one click = one charge, retries included
    const isZh = lang === "zh";
    const langLabel = isZh ? "Chinese (简体中文)" : "English";
    const sys = isZh
      ? "你是一名 Pinterest SEO 专家与图片分析师。请分析图片并以严格 JSON 格式返回，不要使用 markdown 代码块。所有文本字段必须用中文。"
      : "You are a Pinterest SEO expert and image analyst. " +
        "Analyze the image and return STRICT JSON only, no markdown fences.";
    const userText = isZh
      ? "分析这张图片用于 Pinterest，用中文回答。\n" +
        "页面上下文（可能为空）：" + (pageText || "无").slice(0, 500) + "\n\n" +
        "返回严格 JSON，包含以下字段：\n" +
        "{\n" +
        '  "subject": string,        // 图片主体\n' +
        '  "productType": string,    // 产品/品类（如有）\n' +
        '  "scene": string,          // 场景/环境\n' +
        '  "style": string,          // 视觉风格/氛围\n' +
        '  "audience": string,       // 目标 Pinterest 受众\n' +
        '  "keywords": string[]      // 6-10 个 Pinterest 搜索关键词（中文）\n' +
        "}"
      : "Analyze this image for Pinterest. Respond in " + langLabel + ".\n" +
        "Page context (may be empty): " + (pageText || "N/A").slice(0, 500) + "\n\n" +
        "Return JSON with exactly these keys:\n" +
        "{\n" +
        '  "subject": string,        // main subject of the image\n' +
        '  "productType": string,    // product/category if any\n' +
        '  "scene": string,          // scene/context\n' +
        '  "style": string,          // visual style/mood\n' +
        '  "audience": string,       // target Pinterest audience\n' +
        '  "keywords": string[]      // 6-10 Pinterest search keywords\n' +
        "}";

    const messages = [
      { role: "system", content: sys },
      {
        role: "user",
        content: [
          { type: "text", text: userText },
          { type: "image_url", image_url: { url: imageUrl } }
        ]
      }
    ];

    // Follow the user-configured model for the active provider. If empty,
    // fall back to a sensible vision-capable default per provider.
    const raw = await this._chat(cfg, {
      model: cfg.model || this._defaultModel(cfg),
      messages,
      jsonMode: false,
      maxTokens: 700
    });

    return this._parseAnalysis(raw);
  },

  _parseAnalysis(raw) {
    let text = String(raw).trim();
    text = text.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end !== -1) text = text.slice(start, end + 1);

    let obj = {};
    try {
      obj = JSON.parse(text);
    } catch (_) {
      obj = { subject: String(raw).slice(0, 120) };
    }

    const arr = (v) => Array.isArray(v) ? v.filter(Boolean).map(String) : (v ? [String(v)] : []);
    return {
      subject: obj.subject || "",
      productType: obj.productType || obj.product_type || "",
      scene: obj.scene || "",
      style: obj.style || "",
      audience: obj.audience || obj.targetAudience || "",
      keywords: arr(obj.keywords)
    };
  },

  /** Generate Pinterest title + description (with hashtags) from an analysis object. */
  async generateContent(cfg, { analysis, lang = "en" }) {
    const isZh = lang === "zh";
    const sys = isZh
      ? "你是一名 Pinterest SEO 文案专家。请撰写高点击率、利于搜索的内容。只返回严格 JSON，不要使用 markdown 代码块。所有文本必须用中文。"
      : "You are a Pinterest SEO copywriter. Write high-CTR, search-friendly content. " +
        "Return STRICT JSON only, no markdown fences.";

    const user = isZh
      ? "基于以下分析，用中文撰写 Pinterest 内容：\n" +
        JSON.stringify(analysis) + "\n\n" +
        "规则：\n" +
        "- title：SEO 友好、简洁（不超过 100 字）、包含核心关键词，符合 Pinterest 搜索习惯。\n" +
        "- description：2-3 句自然流畅的中文描述，包含相关关键词，提升点击率。\n" +
        "- 将 3-6 个话题标签（#关键词）自然融入描述句子中。**绝对禁止**输出「Hashtags:」或「标签:」等前缀词，也不要把 hashtag 单独成行。\n" +
        "- keywords：另外返回 6-10 个独立的 Pinterest 搜索关键词（不含 # 号，纯关键词），用于标签/话题推荐。\n" +
        "- altText：1 句话（**不超过 500 字符**）的图片替代文字（alt text，与生成语言一致），客观描述图片的视觉主体与场景，便于屏幕阅读器，不要堆砌关键词。\n" +
        this._limitsLine("zh") +
        "返回 JSON：{ \"title\": string, \"description\": string, \"keywords\": string[], \"altText\": string }"
      : "Write Pinterest content in " + (lang === "zh" ? "Chinese (简体中文)" : "English") +
        " based on this analysis:\n" +
        JSON.stringify(analysis) + "\n\n" +
        "Rules:\n" +
        "- title: SEO-friendly, concise (<= 100 chars), includes core keyword, matches Pinterest search habits.\n" +
        "- description: 2-3 natural sentences describing the image, includes relevant keywords, boosts click-through.\n" +
        "- Weave 3-6 hashtags (#Keyword) naturally into the description sentences. **NEVER** output a 'Hashtags:' or 'Tags:' prefix line, and never put hashtags on their own line.\n" +
        "- keywords: ALSO return 6-10 separate Pinterest search keywords (without the # sign, plain keywords) for tag/topic suggestions.\n" +
        "- altText: 1 sentence (**<= 500 characters**) of image alt text (in the same language as the generation) describing the visual subject and scene objectively for screen readers, without stuffing keywords.\n" +
        this._limitsLine("en") +
        "Return JSON: { \"title\": string, \"description\": string, \"keywords\": string[], \"altText\": string }";

    const raw = await this._chat(cfg, {
      model: cfg.model || this._defaultModel(cfg),
      messages: [
        { role: "system", content: sys },
        { role: "user", content: user }
      ],
      jsonMode: true,
      maxTokens: 600
    });

    const content = this._parseContent(raw, analysis);
    // A too-long alt text is regenerated rather than truncated (Pinterest caps
    // alt text at 500 characters).
    return await this._ensureAltText(cfg, content, { analysis: analysis, lang: lang });
  },

  _parseContent(raw, analysis) {
    let text = String(raw).trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end !== -1) text = text.slice(start, end + 1);

    let obj = {};
    try {
      obj = JSON.parse(text);
    } catch (_) {}

    let title = (obj.title || "").trim();
    let description = (obj.description || "").trim();
    const keywords = Array.isArray(obj.keywords) ? obj.keywords.filter(Boolean).map(String) : [];
    const altText = (obj.altText || "").trim();

    description = description.replace(/\n?[Hh]ashtags?\s*[:：]?\s*\n?(.*)/g, (match, tagsPart) => {
      return " " + tagsPart.trim();
    }).replace(/\n?[Tt]ags?\s*[:：]?\s*\n?(.*)/g, (match, tagsPart) => {
      return " " + tagsPart.trim();
    });

    if (description && !/#[^\s#]+/.test(description)) {
      const tags = (analysis && analysis.keywords ? analysis.keywords : [])
        .slice(0, 4)
        .map((k) => "#" + String(k).replace(/[^\p{L}\p{N}]/gu, ""))
        .filter((s) => s.length > 1);
      if (tags.length) description += " " + tags.join(" ");
    }

    return this._clampContent({ title, description, keywords, altText });
  },

  /**
   * One-shot: analyze the image AND write title/description in a single call.
   */
  async generateDirect(cfg, { imageUrl, pageText = "", lang = "en" }) {
    this._beginOp(cfg); // one click = one charge, retries included
    const isZh = lang === "zh";
    const sys = isZh
      ? "你是一名 Pinterest SEO 文案专家。请直接基于图片生成高点击率、利于搜索的标题与描述。只返回严格 JSON，不要使用 markdown 代码块。所有文本必须用中文。"
      : "You are a Pinterest SEO copywriter. Generate high-CTR, search-friendly title and description directly from the image. Return STRICT JSON only, no markdown fences.";

    const userText = isZh
      ? "分析这张图片，直接为 Pinterest 生成 SEO 友好的标题和描述。\n" +
        "页面上下文（可能为空）：" + (pageText || "无").slice(0, 500) + "\n\n" +
        "要求：\n" +
        "- title：SEO 友好、简洁（不超过 100 字）、包含核心关键词，符合 Pinterest 搜索习惯。\n" +
        "- description：2-3 句自然流畅的中文描述，包含相关关键词，提升点击率。\n" +
        "- 将 3-6 个话题标签（#关键词）自然融入描述句子中。**绝对禁止**输出「Hashtags:」或「标签:」等前缀词，也不要把 hashtag 单独成行。\n" +
        "- keywords：另外返回 6-10 个独立的 Pinterest 搜索关键词（不含 # 号，纯关键词），用于标签/话题推荐。\n" +
        "- altText：1 句话（**不超过 500 字符**）的图片替代文字（alt text，与生成语言一致），客观描述图片的视觉主体与场景，便于屏幕阅读器，不要堆砌关键词。\n" +
        this._limitsLine("zh") +
        "返回 JSON：{ \"title\": string, \"description\": string, \"keywords\": string[], \"altText\": string }"
      : "Analyze this image and directly write Pinterest title + description.\n" +
        "Page context (may be empty): " + (pageText || "N/A").slice(0, 500) + "\n\n" +
        "Rules:\n" +
        "- title: SEO-friendly, concise (<= 100 chars), includes core keyword, matches Pinterest search habits.\n" +
        "- description: 2-3 natural sentences describing the image, includes relevant keywords, boosts click-through.\n" +
        "- Weave 3-6 hashtags (#Keyword) naturally into the description sentences. **NEVER** output a 'Hashtags:' or 'Tags:' prefix line, and never put hashtags on their own line.\n" +
        "- keywords: ALSO return 6-10 separate Pinterest search keywords (without the # sign, plain keywords) for tag/topic suggestions.\n" +
        "- altText: 1 sentence (**<= 500 characters**) of image alt text (in the same language as the generation) describing the visual subject and scene objectively for screen readers, without stuffing keywords.\n" +
        this._limitsLine("en") +
        "Return JSON: { \"title\": string, \"description\": string, \"keywords\": string[], \"altText\": string }";

    const messages = [
      { role: "system", content: sys },
      {
        role: "user",
        content: [
          { type: "text", text: userText },
          { type: "image_url", image_url: { url: imageUrl } }
        ]
      }
    ];

    const raw = await this._chat(cfg, {
      model: cfg.model || this._defaultModel(cfg),
      messages,
      jsonMode: true,
      maxTokens: 800
    });

    const content = this._parseContent(raw, null);
    // No analysis object in the one-shot path, so the alt text retry re-asks
    // with the image itself.
    return await this._ensureAltText(cfg, content, {
      analysis: null, lang: lang, imageUrl: imageUrl
    });
  },

  /**
   * Regenerate a SINGLE field (title | description | keywords | altText) from an
   * existing analysis object. Avoids re-running vision analysis, so it is cheap.
   */
  _FIELD_LIMITS: { title: 100, description: 500, keywords: 300, altText: 500 },

  /** One-line hard-limit reminder for the full-content prompts (zh/en). */
  _limitsLine(lang) {
    const L = this._FIELD_LIMITS;
    return lang === "zh"
      ? "- 硬性上限（**超出会被自动裁剪**）：title ≤ " + L.title + " 字符，description ≤ " +
        L.description + " 字符，altText ≤ " + L.altText + " 字符（均含空格与标点）。\n"
      : "- HARD LIMITS (anything longer is automatically cut): title <= " + L.title +
        " chars, description <= " + L.description + " chars, altText <= " + L.altText +
        " chars, spaces and punctuation included.\n";
  },

  /** Clamp one field to its Pinterest limit -> { value, cut }. */
  _clampField(field, value) {
    const limit = this._FIELD_LIMITS[field];
    if (!limit || typeof value !== "string" || value.length <= limit) {
      return { value: value, cut: false };
    }
    const head = value.slice(0, limit);
    // Prefer a clean break so the text never stops mid-word: last sentence
    // punctuation, else last word boundary, else a hard cut at the limit.
    let idx = -1;
    for (const ch of ["。", "！", "？", "；", ".", "!", "?", ";"]) {
      idx = Math.max(idx, head.lastIndexOf(ch));
    }
    let out = idx >= limit * 0.5 ? head.slice(0, idx + 1) : "";
    if (!out) {
      const sp = head.lastIndexOf(" ");
      out = sp > limit * 0.6 ? head.slice(0, sp) : head;
    }
    return { value: out.trim(), cut: true };
  },

  /**
   * Clamp every text field of a generated content object and attach
   * `__truncated: [field, ...]` when something had to be cut. Models regularly
   * ignore the prompt's hard limit (altText is the usual offender), so the
   * limit must be enforced here — Pinterest rejects/cuts over-long fields.
   */
  _clampContent(content) {
    const out = {};
    const cut = [];
    for (const key of ["title", "description"]) {
      const r = this._clampField(key, content[key] || "");
      out[key] = r.value;
      if (r.cut) cut.push(key);
    }
    // altText is deliberately NOT cut here: an over-long alt text is regenerated
    // instead (see _altTextWithinLimit) — the user wants a fresh, complete
    // sentence rather than a chopped one.
    out.altText = content.altText || "";
    out.keywords = Array.isArray(content.keywords) ? content.keywords : [];
    if (cut.length) out.__truncated = cut;
    return out;
  },

  /** One API call for a single field. Returns the RAW value (never cut). */
  async _askField(cfg, { analysis, lang = "en", field, imageUrl, limit }) {
    const isZh = lang === "zh";
    const LIMIT = limit || this._FIELD_LIMITS[field] || 500;
    const FIELD_PROMPT = {
      title:
        isZh
          ? "- title：SEO 友好、简洁（不超过 100 字）、包含核心关键词，符合 Pinterest 搜索习惯。"
          : "- title: SEO-friendly, concise (<= 100 chars), includes core keyword, matches Pinterest search habits.",
      description:
        isZh
          ? "- description：2-3 句自然流畅的中文描述，包含相关关键词，提升点击率；将 3-6 个话题标签（#关键词）自然融入描述句子中，**绝对禁止**输出「Hashtags:」或「标签:」前缀词。"
          : "- description: 2-3 natural sentences describing the image, includes relevant keywords, boosts click-through; weave 3-6 hashtags (#Keyword) naturally into the sentences. **NEVER** output a 'Hashtags:' or 'Tags:' prefix line.",
      keywords:
        isZh
          ? "- keywords：返回 6-10 个独立的 Pinterest 搜索关键词（不含 # 号，纯关键词）。"
          : "- keywords: return 6-10 separate Pinterest search keywords (without the # sign, plain keywords).",
      altText:
        isZh
          ? "- altText：用中文写图片替代文字（alt text），1 句话即可，客观描述图片的视觉主体与场景，便于屏幕阅读器，不要堆砌关键词、不要编造图中没有的东西。"
          : "- altText: 1 sentence ONLY of image alt text (in English) describing the actual visual subject and scene objectively for screen readers, without stuffing keywords and without inventing objects not present in the image."
    };
    const LIMIT_LINE = isZh
      ? "\n- 硬性限制：本字段总长度**绝对不得超过 " + LIMIT + " 个字符**（含空格）。必须严格遵守。"
      : "\n- HARD LIMIT: this field MUST NOT exceed " + LIMIT + " characters total (including spaces). Strictly enforced.";
    const sys = isZh
      ? "你是一名 Pinterest SEO 文案专家。请基于图片（你真正看到的画面）生成指定字段。只返回严格 JSON，不要使用 markdown 代码块。所有文本必须用中文。"
      : "You are a Pinterest SEO copywriter. Generate the requested field from the actual image you see. Return STRICT JSON only, no markdown fences.";

    const userText = (isZh
      ? "基于这张图片（请看图），仅生成「" + field + "」字段。\n\n"
      : "Based on THIS image (look at it), generate ONLY the \"" + field + "\" field.\n\n") +
      "Image analysis context (use as reference, but trust what you actually see):\n" +
      JSON.stringify(analysis || {}) + "\n\n" +
      "Rules:\n" + (FIELD_PROMPT[field] || "") + LIMIT_LINE + "\n" +
      "Return JSON: { \"" + field + "\": " + (field === "keywords" ? "string[]" : "string") + " }";

    const userContent = imageUrl
      ? [
          { type: "text", text: userText },
          { type: "image_url", image_url: { url: imageUrl } }
        ]
      : userText;

    const raw = await this._chat(cfg, {
      model: cfg.model || this._defaultModel(cfg),
      messages: [
        { role: "system", content: sys },
        { role: "user", content: userContent }
      ],
      jsonMode: true,
      // 500 CJK characters do not fit in 200 tokens, so altText needs headroom
      // (otherwise the JSON comes back cut and parses as empty).
      maxTokens: field === "keywords" ? 300 : (field === "altText" ? 500 : 400)
    });

    return this._parseSingle(raw, field, analysis);
  },

  /**
   * Ask for alt text until it fits Pinterest's 500-character cap. Each retry
   * tightens the target (100% → 80% → 60% of the cap) so the model aims lower;
   * cutting is only the very last resort, when every attempt overshoots.
   */
  async _altTextWithinLimit(cfg, { analysis, lang, imageUrl }) {
    const hard = this._FIELD_LIMITS.altText;
    const targets = [1, 0.8, 0.6];
    let shortest = "";
    for (let attempt = 0; attempt < targets.length; attempt++) {
      let val = "";
      try {
        val = String(await this._askField(cfg, {
          analysis: analysis,
          lang: lang,
          field: "altText",
          imageUrl: imageUrl,
          limit: Math.round(hard * targets[attempt])
        }) || "").trim();
      } catch (e) {
        console.warn("[PinMate] alt text attempt " + (attempt + 1) + " failed:",
          e && e.message ? e.message : e);
        continue;
      }
      if (!val) continue;
      if (val.length <= hard) return { value: val, cut: false, attempts: attempt + 1 };
      if (!shortest || val.length < shortest.length) shortest = val;
    }
    console.warn("[PinMate] alt text still over " + hard + " chars after " +
      targets.length + " attempts — cutting as a last resort");
    return {
      value: this._clampField("altText", shortest).value,
      cut: true,
      attempts: targets.length
    };
  },

  /** Swap an over-long altText of a generated content object for a fresh one. */
  async _ensureAltText(cfg, content, { analysis, lang, imageUrl }) {
    const hard = this._FIELD_LIMITS.altText;
    const alt = String((content && content.altText) || "").trim();
    if (!alt || alt.length <= hard) return content;
    // Follow-up calls in the same user action must not be charged again.
    if (cfg && cfg.provider === "hosted") cfg.__retry = true;
    const r = await this._altTextWithinLimit(cfg, {
      analysis: analysis, lang: lang, imageUrl: imageUrl
    });
    if (r.value) content.altText = r.value;
    if (r.cut) content.__truncated = (content.__truncated || []).concat(["altText"]);
    return content;
  },

  async generateSingle(cfg, { analysis, lang = "en", field, imageUrl }) {
    this._beginOp(cfg); // one click = one charge, retries included
    // altText: regenerate until it fits instead of truncating on the first miss.
    if (field === "altText") {
      const r = await this._altTextWithinLimit(cfg, {
        analysis: analysis, lang: lang, imageUrl: imageUrl
      });
      const res = { altText: r.value };
      if (r.cut) res.__truncated = ["altText"];
      return res;
    }
    if (field === "keywords") {
      const kws = await this._askField(cfg, {
        analysis: analysis, lang: lang, field: field, imageUrl: imageUrl
      });
      return { keywords: Array.isArray(kws) ? kws : [] };
    }
    const hard = this._FIELD_LIMITS[field] || 500;
    let val = String(await this._askField(cfg, {
      analysis: analysis, lang: lang, field: field, imageUrl: imageUrl
    }) || "").trim();
    let cut = false;
    if (val.length > hard) {
      val = this._clampField(field, val).value;
      cut = true;
    }
    const res = {};
    res[field] = val;
    // Same shape as _clampContent's flag: the array of fields that were cut.
    if (cut) res.__truncated = [field];
    return res;
  },

  _parseSingle(raw, field, analysis) {
    let text = String(raw).trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end !== -1) text = text.slice(start, end + 1);

    let obj = {};
    try { obj = JSON.parse(text); } catch (_) {}

    if (field === "keywords") {
      let kws = Array.isArray(obj.keywords) ? obj.keywords.filter(Boolean).map(String) : [];
      if (!kws.length && Array.isArray(obj[field])) kws = obj[field].filter(Boolean).map(String);
      return kws;
    }
    let val = (obj[field] || "").trim();
    if (field === "description") {
      val = val.replace(/\n?[Hh]ashtags?\s*[:：]?\s*\n?(.*)/g, (m, tags) => " " + tags.trim())
               .replace(/\n?[Tt]ags?\s*[:：]?\s*\n?(.*)/g, (m, tags) => " " + tags.trim());
      if (val && !/#[^\s#]+/.test(val)) {
        const tags = (analysis && analysis.keywords ? analysis.keywords : [])
          .slice(0, 4)
          .map((k) => "#" + String(k).replace(/[^\p{L}\p{N}]/gu, ""))
          .filter((s) => s.length > 1);
        if (tags.length) val += " " + tags.join(" ");
      }
    }
    return val;
  },

  /** Map an error to an i18n key for friendly UI messages. */
  errorKey(err) {
    if (!err) return "errApi";
    if (err.code === "NO_API_KEY") return "errNoApiKey";
    if (err.code === "AUTH") return "errAuth";
    if (err.code === "QUOTA_EXHAUSTED") return "errQuotaExhausted";
    if (err.code === "BUSY") return "errBusy";
    if (err.code === "ALL_KEYS_FAILED") return "errAllKeysFailed";
    if (err.code === "BAD_URL") return "errBadUrl";
    if (err.code === "NETWORK") return "errNetwork";
    if (err.code === "TIMEOUT") return "errTimeout";
    if (err.code === "LOCAL_ORIGIN") return "errLocalOrigin";
    if (err.code === "LOCAL_DOWN") return "errLocalDown";
    return "errApi";
  }
};
