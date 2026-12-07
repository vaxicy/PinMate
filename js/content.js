/**
 * content.js — PinMate in-page panel (runs on pinterest.com).
 * Injects a draggable floating panel that analyzes the page image, generates
 * SEO title/description via the background service worker, and fills the
 * Pinterest Create Pin fields directly in the page DOM.
 *
 * Depends on i18n.js (I18N/t/setLang/CURRENT_LANG) and storage.js (Storage),
 * which are injected before this file (see manifest content_scripts).
 */
(function () {
  if (window.__pinmateInjected) return;
  window.__pinmateInjected = true;

  // Manifest handles URL filtering — panel always builds on match.
  const state = {
    content: null, // { title, description, keywords, altText }
    hasKey: false,
    generationLang: "en",
    isRegen: false,
    productLinkEnabled: false,
    autoClearPanel: true, // settings toggle: wipe the panel by itself on image change
    panelDefaultCollapsed: false, // settings: panel state right after a page load
    autoFill: false, // settings: write a fresh generation into Pinterest without pressing "Fill All"
    autoFillLink: false, // settings: a link landing in the link box runs "Fill All link" by itself
    fillMode: "replace", // settings: replace the field's content ("replace") or append to it
    tagConflictMode: "ask", // settings: what to do when a product tag already exists ("ask" | "replace" | "add")
    affiliateDisclosure: false, // settings: tick "Affiliate link or sponsored product" when adding a product tag
    scheduleLater: false // settings: switch Pinterest's "Publish at a later date" on by itself
  };

  let root, panel, els;

  // ---------- DOM scraping / filling (same page context) ----------
  // exclude tracking pixels / tiny icons
  // Allow blob: URLs (upload previews) and normal http(s) URLs.
  function isTiny(src) {
    if (!src) return true;
    if (src.startsWith("data:image/gif")) return true;
    // width <= 32px query param is likely a tracking/icon
    if (/[?&]w=\d{1,2}(&|$)/.test(src)) return true;
    return false;
  }

  function srcOf(el) {
    return (el && (el.currentSrc || el.src)) || "";
  }

  // ---------- shadow-DOM / deep tree helpers ----------
  // Recursively walk shadow roots and iframes so we can find images inside
  // Pinterest's React/Web Component trees.
  function querySelectorAllDeep(selector, rootNode = document) {
    const results = [];
    try {
      rootNode.querySelectorAll(selector).forEach((el) => results.push(el));
      rootNode.querySelectorAll("*").forEach((el) => {
        if (el.shadowRoot) {
          results.push(...querySelectorAllDeep(selector, el.shadowRoot));
        }
        if (el.tagName === "IFRAME" && el.contentDocument) {
          try {
            results.push(...querySelectorAllDeep(selector, el.contentDocument));
          } catch (_) {}
        }
      });
    } catch (_) {}
    return results;
  }
  function querySelectorDeep(selector, rootNode = document) {
    const all = querySelectorAllDeep(selector, rootNode);
    return all[0] || null;
  }

  function allImagesDeep() {
    return querySelectorAllDeep("img");
  }
  function allCanvasesDeep() {
    return querySelectorAllDeep("canvas");
  }

  // Wait until an image element has a real src / natural size.
  async function waitForImageReady(imgEl, timeout = 2000) {
    return new Promise((resolve) => {
      if (!imgEl) return resolve(false);
      if (imgEl.complete && imgEl.naturalWidth > 0) return resolve(true);
      const done = () => resolve(imgEl.complete && imgEl.naturalWidth > 0);
      imgEl.addEventListener("load", done, { once: true });
      imgEl.addEventListener("error", done, { once: true });
      setTimeout(done, timeout);
    });
  }

  // Pinterest may render the pin preview as a CSS background-image
  function pickBackgroundImage() {
    const cand = [];
    const walk = (node) => {
      node.querySelectorAll("div, section, figure, a, span").forEach((el) => {
        if (root && root.contains(el)) return;
        const r = el.getBoundingClientRect();
        if (r.width < 100 || r.height < 100) return;
        const bi = getComputedStyle(el).backgroundImage || "";
        const m = bi.match(/url\(["']?(.*?)["']?\)/);
        if (m && m[1] && !m[1].startsWith("data:")) {
          cand.push({ url: m[1], area: r.width * r.height });
        }
      });
      // Also descend into shadow roots
      node.querySelectorAll("*").forEach((el) => {
        if (el.shadowRoot) walk(el.shadowRoot);
      });
    };
    walk(document);
    if (!cand.length) return null;
    cand.sort((a, b) => b.area - a.area);
    return cand[0].url;
  }

  // Best-effort image locator. Returns { kind:'img'|'canvas'|'url', value } or null.
  async function pickImageElement() {
    const logs = [];
    const note = (tag, el, url) => {
      const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
      logs.push(`${tag} ${Math.round(r.width)}x${Math.round(r.height)} ${String(url || "").slice(0, 60)}`);
    };
    const insidePanel = (el) => root && root.contains(el);

    // 1) Known Pinterest image containers (deep search through shadow DOM / iframes).
    const pinterestSels = [
      'div[data-test-id="pin-draft-image"] img',
      'div[data-test-id="storyboard-image"] img',
      'div[data-test-id="pin-image"] img',
      '[data-test-id="pin-closeup-image"] img',
      'div[data-test-id="storyboard-selector-image"] img',
      'div[data-test-id="pin-builder-draft-image"] img',
      'div[data-test-id="imageUploader"] img',
      'div[data-test-id="uploaded-image"] img',
      'div[data-test-id="draggable-image"] img',
      '[data-test-id="pin-builder-image"] img',
      'div[data-test-id="image-cropper"] img',
      'div[data-test-id="media-image"] img',
      ".pin-draft-image img",
      ".pin-draft img",
      "#image-container img",
      ".Upload img",
      ".upload img",
      'picture img',
      '[role="img"] img',
      '[role="image"] img',
      'img[fetchpriority="high"]',
      'img[srcset]'
    ];
    for (const s of pinterestSels) {
      const hits = querySelectorAllDeep(s);
      for (const el of hits) {
        if (insidePanel(el)) continue;
        const url = srcOf(el);
        note("pinterest", el, url);
        if (url && !isTiny(url)) {
          if (el.tagName === "IMG") await waitForImageReady(el, 500);
          console.debug("[PinMate] img candidates:\n" + logs.join("\n"));
          return { kind: "img", value: el };
        }
        // URL missing / suspicious, but element has real rendered size -> use it anyway
        if (el.tagName === "IMG" && (el.naturalWidth > 50 || el.naturalHeight > 50)) {
          console.debug("[PinMate] pinterest selector img with natural size " + el.naturalWidth + "x" + el.naturalHeight);
          console.debug("[PinMate] img candidates:\n" + logs.join("\n"));
          return { kind: "img", value: el };
        }
      }
    }

    // 2) ARIA image role container (Pinterest Create Pin sometimes uses div[role="image"])
    const ariaImgSels = ['[role="image"]', '[role="img"]'];
    for (const s of ariaImgSels) {
      const hits = querySelectorAllDeep(s);
      for (const el of hits) {
        if (insidePanel(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 60 || r.height < 60) continue;
        note("aria", el);
        const childTags = Array.from(el.children).map(c => c.tagName.toLowerCase() +
          (c.className ? '.' + String(c.className).split(' ')[0].slice(0, 20) : '')).join(', ');
        console.debug("[PinMate] found " + s + " (" + Math.round(r.width) + "x" + Math.round(r.height) +
          ") children: [" + childTags + "] innerHTML-len: " + (el.innerHTML || "").length);

        // 2a) inner <img>
        let innerImg = el.querySelector(":scope > img");
        if (!innerImg) innerImg = el.querySelector("img");
        if (innerImg) {
          const url = srcOf(innerImg);
          console.debug("[PinMate]   inner img src: " + String(url).slice(0, 120) +
            " naturalSize: " + innerImg.naturalWidth + "x" + innerImg.naturalHeight);
          if (url && !isTiny(url)) {
            await waitForImageReady(innerImg, 500);
            console.debug("[PinMate] img candidates:\n" + logs.join("\n"));
            return { kind: "img", value: innerImg };
          }
          if (innerImg.naturalWidth > 50 || innerImg.naturalHeight > 50) {
            console.debug("[PinMate]   using img despite suspicious src (has natural size)");
            console.debug("[PinMate] img candidates:\n" + logs.join("\n"));
            return { kind: "img", value: innerImg };
          }
        }

        // 2b) inner <canvas>
        const innerCv = el.querySelector("canvas");
        if (innerCv) {
          const cr = innerCv.getBoundingClientRect();
          if (cr.width > 50 && cr.height > 50) {
            console.debug("[PinMate] img candidates:\n" + logs.join("\n") + "\naria-canvas");
            return { kind: "canvas", value: innerCv };
          }
        }

        // 2c) CSS background-image on the container itself
        const bi = getComputedStyle(el).backgroundImage || "";
        const m = bi.match(/url\(["']?(.*?)["']?\)/);
        if (m && m[1] && !m[1].startsWith("data:")) {
          console.debug("[PinMate] img candidates:\n" + logs.join("\n") + "\naria-bg " + m[1].slice(0, 60));
          return { kind: "url", value: m[1] };
        }

        // 2d) deep recursive <img> search
        const allImgs = el.querySelectorAll("img");
        let bestDeepImg = null, bestDeepArea = 0;
        allImgs.forEach((img) => {
          const area = (img.naturalWidth || img.width) * (img.naturalHeight || img.height);
          if (area > bestDeepArea) { bestDeepImg = img; bestDeepArea = area; }
        });
        if (bestDeepImg && bestDeepArea > 2500) {
          console.debug("[PinMate]   deep-recursive img found: " + srcOf(bestDeepImg).slice(0, 100) +
            " area: " + bestDeepArea);
          console.debug("[PinMate] img candidates:\n" + logs.join("\n") + "\naria-deep-img");
          return { kind: "img", value: bestDeepImg };
        }

        console.debug("[PinMate]   WARNING: [role=\"image\"] found but NO extractable image source!" +
          " html-preview: " + (el.outerHTML || "").slice(0, 300));
      }
    }

    // 3) <picture> with <source> (Pinterest sometimes uses responsive picture)
    const pictures = querySelectorAllDeep("picture");
    for (const pic of pictures) {
      if (insidePanel(pic)) continue;
      const img = pic.querySelector("img");
      if (img) {
        const url = srcOf(img);
        if (url && !isTiny(url)) {
          note("picture", img, url);
          await waitForImageReady(img, 500);
          console.debug("[PinMate] img candidates:\n" + logs.join("\n"));
          return { kind: "img", value: img };
        }
      }
    }

    // 4) canvas (Pinterest upload preview is sometimes a <canvas>)
    let bestCanvas = null, bestC = 0;
    allCanvasesDeep().forEach((cv) => {
      if (insidePanel(cv)) return;
      const r = cv.getBoundingClientRect();
      const area = r.width * r.height;
      if (r.width > 80 && r.height > 80 && area > bestC) { bestCanvas = cv; bestC = area; }
    });
    if (bestCanvas) {
      console.debug("[PinMate] img candidates:\n" + logs.join("\n") + "\ncanvas " + Math.round(bestCanvas.width) + "x" + Math.round(bestCanvas.height));
      return { kind: "canvas", value: bestCanvas };
    }

    // 5) CSS background-image on any reasonably-sized element
    const bg = pickBackgroundImage();
    if (bg) return { kind: "url", value: bg };

    // 6) Broadest fallback: largest reasonably visible <img> (incl. blob: previews)
    let best = null, bestArea = 0;
    allImagesDeep().forEach((img) => {
      if (insidePanel(img)) return;
      const url = srcOf(img);
      if (isTiny(url)) return;
      const r = img.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea && r.width > 60 && r.height > 60) { best = img; bestArea = area; }
    });
    if (best) {
      note("fallback", best, srcOf(best));
      await waitForImageReady(best, 500);
      console.debug("[PinMate] img candidates:\n" + logs.join("\n"));
      return { kind: "img", value: best };
    }

    console.debug("[PinMate] no image element found");
    return null;
  }

  // Vision models turn pixels into tokens: a tall multi-image collage (very
  // common on Pinterest) sent at 1024 x ~4000 produces thousands of vision
  // tokens and minutes of prefill on a local 7B model. Capping the LONG edge at
  // 1280 keeps more than enough detail for SEO copy at ~1/5 of the tokens.
  const IMAGE_MAX_EDGE = 1280;

  /** Long-edge-capped JPEG data URL of a canvas. Returns null on failure. */
  function canvasToDataUrl(cv) {
    try {
      const w = cv.width || cv.naturalWidth;
      const h = cv.height || cv.naturalHeight;
      if (!w || !h) return null;
      const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(w, h));
      if (scale >= 1) return cv.toDataURL("image/jpeg", 0.85);
      const out = document.createElement("canvas");
      out.width = Math.max(1, Math.round(w * scale));
      out.height = Math.max(1, Math.round(h * scale));
      out.getContext("2d").drawImage(cv, 0, 0, out.width, out.height);
      return out.toDataURL("image/jpeg", 0.85);
    } catch (e) {
      return null; // tainted canvas (cross-origin, no CORS)
    }
  }

  // Draw an <img> to a canvas and return a JPEG data URL (long edge <= 1280).
  function toDataUrl(imgEl) {
    return new Promise((resolve) => {
      try {
        const w = imgEl.naturalWidth || imgEl.width;
        const h = imgEl.naturalHeight || imgEl.height;
        if (!w || !h) return resolve(null);
        const cv = document.createElement("canvas");
        const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(w, h));
        cv.width = Math.max(1, Math.round(w * scale));
        cv.height = Math.max(1, Math.round(h * scale));
        cv.getContext("2d").drawImage(imgEl, 0, 0, cv.width, cv.height);
        resolve(cv.toDataURL("image/jpeg", 0.85));
      } catch (e) {
        resolve(null); // tainted canvas (cross-origin, no CORS)
      }
    });
  }

  // Convert a fetched blob to a base64 data URL.
  async function blobToDataUrl(blob) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  }

  // Load a URL as an Image with CORS so it can be read by canvas.
  function loadCrossOrigin(src) {
    return new Promise((resolve) => {
      const im = new Image();
      im.crossOrigin = "anonymous";
      im.onload = () => resolve(im);
      im.onerror = () => resolve(null);
      im.src = src;
    });
  }

  // Fetch a URL (blob or http(s)) and return a JPEG data URL.
  async function fetchAsDataUrl(src) {
    try {
      const res = await fetch(src);
      if (!res.ok) return null;
      const blob = await res.blob();
      if (!blob.type.startsWith("image/")) return null;
      const du = await blobToDataUrl(blob);
      return du;
    } catch (e) {
      return null;
    }
  }

  // Build a payload SiliconFlow can consume: a data URL when possible,
  // otherwise the raw http(s) URL (fetched server-side by SiliconFlow).
  async function getImagePayload() {
    const found = await pickImageElement();
    if (!found) return null;

    // Direct canvas (upload preview) -> data URL (long edge capped)
    if (found.kind === "canvas") {
      const du = canvasToDataUrl(found.value);
      if (du) return du;
    }

    // CSS background-image -> load then read
    if (found.kind === "url") {
      const src = found.value;
      if (src.startsWith("blob:")) {
        const du = await fetchAsDataUrl(src);
        if (du) return du;
      }
      const im = await loadCrossOrigin(src);
      if (im) {
        const du = await toDataUrl(im);
        if (du) return du;
      }
      return src; // raw URL fallback (SiliconFlow fetches server-side)
    }

    // <img> element
    const el = found.value;
    const url = srcOf(el);

    // Blob previews (common after uploading in Pinterest) are same-origin;
    // fetch + FileReader is more reliable than canvas drawImage.
    if (url.startsWith("blob:")) {
      const du = await fetchAsDataUrl(url);
      if (du) return du;
    }

    const du = await toDataUrl(el);
    if (du) return du;

    const im = await loadCrossOrigin(url);
    if (im) {
      const du2 = await toDataUrl(im);
      if (du2) return du2;
    }

    // Last resort: return the raw URL and let the AI provider fetch it server-side.
    return url;
  }

  function scrape() {
    const text = (document.title || "") + " " +
      (document.querySelector('meta[name="description"]')?.content || "");
    return { pageText: text.trim().slice(0, 500) };
  }

  function setNativeValue(el, value) {
    const proto = el.tagName === "TEXTAREA"
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    el.focus();
    if (setter) setter.call(el, value); else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }
  /**
   * Join old + new for the "append" fill mode: space-separated, no trailing glue
   * (used by plain <input>/<textarea> fields; the description handles its own).
   */
  function appendText(prev, next) {
    const p = String(prev || "").replace(/\s+$/, "");
    const n = String(next || "").trim();
    if (!p) return n;
    if (!n) return p;
    return p + " " + n;
  }

  // Fill a contenteditable (Draft.js) field — IMPROVED click-to-fill.
  //
  // Pinterest uses Draft.js (React-based rich text editor) for the description.
  // Draft.js renders from INTERNAL React state, NOT from the DOM, so a naive
  // `textContent = value` only changes the DOM and gets overwritten on the next
  // React re-render (e.g. when the user clicks/focuses the field).
  //
  // The reliable path is to let Draft.js capture the edit itself: focus the
  // editor, select all, then `document.execCommand('insertText')`. This fires
  // Draft.js's `editOnBeforeInput` -> `onChange`, which commits the text into
  // React state. From then on clicking/focusing does NOT revert it.
  //
  // Title (<input>) is handled in setNativeValue(); this only runs for
  // contenteditable fields.
  async function fillEditable(el, value) {
    if (!el) return false;
    const want = (value || "").replace(/\s+/g, "");
    if (!want) return false;

    // Wait for Draft.js editor to be present and editable
    await new Promise((resolve) => {
      let checks = 0;
      const ready = () =>
        el.matches('[contenteditable="true"]') ||
        el.querySelector('[contenteditable="true"], .public-DraftEditor-content');
      const iv = setInterval(() => {
        checks++;
        if (ready() || checks >= 15) { clearInterval(iv); resolve(); }
      }, 200);
    });

    /**
     * Resolve a *connected* contenteditable. Draft.js replaces this node on focus
     * and on every re-render; calling Selection.addRange with a range pointing at
     * a detached node throws "addRange(): The given range isn't in document",
     * which surfaced as an extension error and left the description blank until a
     * reload (reported 2026-10-19).
     */
    const resolveLive = () => {
      const ae = document.activeElement;
      if (ae && ae.isContentEditable && document.contains(ae)) return ae;
      if (el && el.isConnected) {
        const inner = el.matches('[contenteditable="true"]')
          ? el
          : el.querySelector('[contenteditable="true"]');
        if (inner && document.contains(inner)) return inner;
      }
      const any = document.querySelector('[contenteditable="true"]');
      return any && document.contains(any) ? any : null;
    };

    /** Caret-at-end insert on a connected node. Never throws. */
    const insertAtEnd = (node, text) => {
      if (!node || !node.isConnected) return false;
      const sel = window.getSelection();
      if (!sel) return false;
      try {
        sel.removeAllRanges();
        const range = document.createRange();
        range.selectNodeContents(node);
        range.collapse(false); // caret at end
        sel.addRange(range);
      } catch (e) {
        console.debug("[PinMate] fillEditable: could not place the caret:", e && e.message);
        return false;
      }
      try {
        return document.execCommand("insertText", false, text);
      } catch (e) {
        console.debug("[PinMate] fillEditable: insertText failed:", e && e.message);
        return false;
      }
    };

    /**
     * Replace the whole content: select everything, then insert. Going through
     * the editor's own input path keeps Draft.js' internal state in sync (a raw
     * `textContent = …` would be undone on the next render).
     */
    const insertReplacing = (node, text) => {
      if (!node || !node.isConnected) return false;
      const sel = window.getSelection();
      if (!sel) return false;
      try {
        sel.removeAllRanges();
        const range = document.createRange();
        range.selectNodeContents(node);
        sel.addRange(range);
      } catch (e) {
        console.debug("[PinMate] fillEditable: could not select the content:", e && e.message);
        return false;
      }
      try {
        return document.execCommand("insertText", false, text);
      } catch (e) {
        console.debug("[PinMate] fillEditable: insertText failed:", e && e.message);
        return false;
      }
    };

    let live = resolveLive();
    if (!live) {
      console.debug("[PinMate] fillEditable: no live contenteditable found");
      return false;
    }

    // Settings → Panel → "when the field already has content": replace (default)
    // or append. Reported 2026-11-13: the description was only ever appended to.
    const mode = state.fillMode === "append" ? "append" : "replace";

    // Up to three rounds: focus → re-resolve (Draft.js remounts on focus) → insert.
    let ok = false;
    for (let round = 0; round < 3 && !ok; round++) {
      try { live.focus(); } catch (_) {}
      await new Promise((r) => setTimeout(r, 80));
      live = resolveLive() || live;
      ok = mode === "append" ? insertAtEnd(live, value) : insertReplacing(live, value);
      if (!ok && mode === "replace" && live && live.isConnected) {
        // Some Draft.js builds only honour a real (non-collapsed) selection.
        try {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(live);
          sel.removeAllRanges();
          sel.addRange(range);
          ok = document.execCommand("insertText", false, value);
        } catch (e) {
          console.debug("[PinMate] fillEditable: full-select insert failed:", e && e.message);
        }
      }
      if (!ok) await new Promise((r) => setTimeout(r, 120));
    }

    if (!ok) {
      // Last resort: write the DOM directly (may revert on the next re-render).
      const target = (live && live.isConnected)
        ? (live.querySelector('span[data-text="true"]') || live)
        : null;
      if (!target) {
        console.debug("[PinMate] fillEditable: node detached, giving up");
        return false;
      }
      console.debug("[PinMate] fillEditable: execCommand failed, using DOM fallback");
      if (mode === "append") {
        const prev = String(target.textContent || "").replace(/\s+$/, "");
        target.textContent = prev ? prev + "\n" + value : value;
      } else {
        target.textContent = value;
      }
      try {
        live.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
        live.dispatchEvent(new Event("change", { bubbles: true }));
        live.blur();
      } catch (_) {}
      console.debug("[PinMate] fillEditable: committed via DOM fallback (" + mode + ")");
      return true;
    }

    try {
      live.dispatchEvent(new Event("change", { bubbles: true }));
      live.blur(); // hand focus back so the page behaves normally
    } catch (_) {}
    console.debug("[PinMate] fillEditable: committed via execCommand");
    return true;
  }
  async function fillField(selectors, value, label) {
    try {
      // Collect known title elements so we can avoid accidentally re-filling them
      const titleEl = document.querySelector('#storyboard-selector-title')
        || document.querySelector('input[id*="title" i]')
        || document.querySelector('textarea[id*="title" i]');

      for (let i = 0; i < selectors.length; i++) {
        const s = selectors[i];
        const el = document.querySelector(s);
        if (!el) {
          console.debug("[PinMate] " + label + " selector[" + i + "] \"" + s + "\" -> NOT FOUND");
          continue;
        }
        if (root && root.contains(el)) {
          console.debug("[PinMate] " + label + " selector[" + i + "] \"" + s + "\" -> FOUND but inside panel, skipping");
          continue;
        }
        // For description: skip if this element IS the title field or inside it
        if (label === "description" && titleEl && (el === titleEl || titleEl.contains(el))) {
          console.debug("[PinMate] " + label + " selector[" + i + "] \"" + s + "\" -> FOUND but is title field, skipping");
          continue;
        }
        console.debug("[PinMate] filling " + label + " via \"" + s + "\" -> " +
          el.tagName + (el.id ? "#" + el.id : "") +
          (el.className ? "." + String(el.className).split(" ")[0].slice(0, 30) : "") +
          (el.isContentEditable ? " [contenteditable]" : "") +
          (el.getAttribute("aria-label") ? ' aria-label="' + el.getAttribute("aria-label") + '"' : "") +
          (el.getAttribute("placeholder") ? ' placeholder="' + el.getAttribute("placeholder") + '"' : ""));
        // Plain inputs are overwritten by default; "append" concatenates instead.
        const nextValue = (!el.isContentEditable && state.fillMode === "append")
          ? appendText(el.value, value)
          : value;
        const ok = el.isContentEditable
          ? await fillEditable(el, value)
          : setNativeValue(el, nextValue);
        console.debug("[PinMate] " + label + " fill result via \"" + s + "\" -> " + (ok ? "OK" : "FAILED"));
        if (ok) return true;
      }
      // Fallback for Pinterest: find by position — desc field is usually the
      // contenteditable sibling right after the title input area.
      if (label === "description") {
        const titleEl = document.querySelector('#storyboard-selector-title')
          || document.querySelector('input[id*="title" i]')
          || document.querySelector('textarea[id*="title" i]');
        if (titleEl) {
          // Walk up to a common container, then look for next contenteditable
          const container = titleEl.closest('[class*="draft"]') || titleEl.parentElement?.parentElement;
          if (container) {
            const candidates = container.querySelectorAll('[contenteditable="true"], div[placeholder], div[aria-label]');
            for (const c of candidates) {
              if (c === titleEl || titleEl.contains(c)) continue;
              if (c.isContentEditable || c.getAttribute("placeholder") || c.getAttribute("aria-label")) {
                console.debug("[PinMate] filling " + label + " via POSITION fallback -> " +
                  c.tagName + (c.className ? "." + String(c.className).split(" ")[0].slice(0, 20) : "") +
                  (c.isContentEditable ? " [contenteditable]" : "") +
                  (c.getAttribute("placeholder") ? ' placeholder="' + c.getAttribute("placeholder") + '"' : ""));
                const ok = c.isContentEditable ? await fillEditable(c, value) : setNativeValue(c, value);
                if (ok) return true;
              }
            }
          }
        }
        // Last resort: find any contenteditable div with description-like placeholder on the whole page
        const allDivs = document.querySelectorAll('div[placeholder], div[aria-label]');
        for (const d of allDivs) {
          if (root && root.contains(d)) continue;
          const ph = d.getAttribute("placeholder") || "";
          const al = d.getAttribute("aria-label") || "";
          if (/描述|description/i.test(ph + " " + al)) {
            console.debug("[PinMate] filling " + label + " via PAGE-SCAN fallback -> " +
              d.tagName + "." + String(d.className).split(" ")[0].slice(0, 20) +
              ' placeholder="' + ph + '"');
            const ok = d.isContentEditable ? await fillEditable(d, value) : setNativeValue(d, value);
            if (ok) return true;
          }
        }
      }
      console.debug("[PinMate] could NOT find field for " + label);
      return false;
    } catch (e) {
      console.error("[PinMate] fillField error:", e.message || e);
      return false;
    }
  }

  // Shared title selectors (same order/behaviour as the Fill-All path).
  // Extracted so filling and clearing always address the exact same element.
  const TitleSels = [
    '#storyboard-selector-title',
    'input[id*="title" i]',
    'textarea[id*="title" i]',
    'input[placeholder*="title" i]',
    'textarea[placeholder*="title" i]',
    'input[aria-label*="title" i]',
    'textarea[aria-label*="title" i]'
  ];

  // Shared description selectors (Draft.js contenteditable on Pinterest)
  const DescSels = [
    '.public-DraftEditor-content[contenteditable="true"]',
    'div[aria-label*="描述你的 Pin" i]',
    'div[aria-label*="describe your pin" i]',
    '#pin-draft-description [contenteditable="true"]',
    '#pin-draft-description',
    'div[data-test-id="pin-draft-description"] [contenteditable="true"]',
    'div[data-test-id="pin-draft-description"]',
    'textarea[id*="description" i]',
    'textarea[placeholder*="description" i]',
    'textarea[aria-label*="description" i]',
    'div[contenteditable="true"][aria-label*="description" i]',
    'div[contenteditable="true"][placeholder*="description" i]',
    'div[contenteditable="true"][data-test-id*="description" i]',
    'div[placeholder*="描述" i]',
    'div[aria-label*="描述" i]',
    'div[placeholder*="description" i]',
    'div[aria-label*="description" i]',
    '[contenteditable="true"][placeholder*="pin" i]',
    '[contenteditable="true"][aria-label*="pin" i]'
  ];

  // NOTE: kept for a possible future "also clear Pinterest's fields" action.
  // The Clear button intentionally no longer calls this (2026-09-19): clearing
  // the panel must never blank the title/description the user is editing.
  async function fillPinterest(title, description) {
    const titleSels = [
      '#storyboard-selector-title',
      'input[id*="title" i]',
      'textarea[id*="title" i]',
      'input[placeholder*="title" i]',
      'textarea[placeholder*="title" i]',
      'input[aria-label*="title" i]',
      'textarea[aria-label*="title" i]'
    ];
    const okTitle = await fillField(titleSels, title, "title");
    const okDesc = await fillField(DescSels, description, "description");
    return { okTitle, okDesc };
  }

  // Alt Text lives inside Pinterest's "More options" disclosure. We must expand
  // that section first, then target the textarea by its label / placeholder.
  const AltTextSels = [
    'textarea[id*="alt" i]',
    'textarea[aria-label*="alt text" i]',
    'textarea[aria-label*="visual details" i]',
    'textarea[placeholder*="alt text" i]',
    'textarea[placeholder*="visual details" i]',
    'textarea[placeholder*="替代文字" i]',
    'textarea[aria-label*="替代文字" i]',
    'div[contenteditable="true"][aria-label*="alt text" i]',
    'div[contenteditable="true"][placeholder*="alt text" i]'
  ];

  async function fillAltText(value) {
    // 1) Expand "More options" if it is collapsed.
    //    F12 confirms Pinterest's pin-draft "More options" button uses
    //    data-test-id="storyboard-show-more-options-button" and
    //    aria-controls="more-options-menu-items".
    //    NEVER match by aria-label: the top-nav account menu button also
    //    contains "options" and would open the profile dropdown instead.
    const moreBtn =
      document.querySelector('[data-test-id="storyboard-show-more-options-button"]') ||
      document.querySelector('button[aria-controls="more-options-menu-items"]') ||
      document.querySelector('button[aria-expanded][aria-controls*="more-options" i]');

    if (moreBtn && moreBtn.getAttribute("aria-expanded") !== "true") {
      try {
        moreBtn.click();
        await new Promise((r) => setTimeout(r, 400));
        console.debug("[PinMate] clicked 'More options' to reveal Alt Text field");
      } catch (e) {
        console.debug("[PinMate] could not click 'More options':", e.message || e);
      }
    }
    // 2) Fill the alt text field once it is available.
    return await fillField(AltTextSels, value, "altText");
  }

  // ---------- background messaging ----------
  function ask(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, errorKey: "errNetwork" });
        } else {
          resolve(res || { ok: false, errorKey: "errApi" });
        }
      });
    });
  }

  // ---------- helpers ----------
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }
  let _noticeKey = null;
  let _noticeType = "info";
  let _noticeTimer = 0;
  /**
   * Every notice auto-dismisses after this many ms, so no status message can
   * ever linger on the panel. It's a single fixed value by design — change it
   * here and the whole panel follows.
   */
  const NOTICE_AUTO_HIDE_MS = 4000;
  /**
   * Show a notice. Pass an i18n KEY (not the translated string) so that
   * applyAll() can re-render it when the user toggles language.
   * If you pass an unknown string, it's stored as-is and won't auto-refresh.
   *
   * `autoHideMs` defaults to NOTICE_AUTO_HIDE_MS; pass 0 to keep it on screen
   * until the next action instead.
   */
  function showNotice(keyOrText, type = "info", autoHideMs = NOTICE_AUTO_HIDE_MS) {
    clearTimeout(_noticeTimer);
    _noticeTimer = 0;
    // Support an object form: showNotice({ type: "ok", text: "..." })
    if (keyOrText && typeof keyOrText === "object") {
      _noticeKey = null;
      _noticeType = keyOrText.type || "info";
      els.notice.textContent = keyOrText.text || "";
      els.notice.className = "pm-notice show " + _noticeType;
      scheduleNoticeHide(autoHideMs);
      return;
    }
    const isKey = I18N.en[keyOrText] != null || (I18N.zh && I18N.zh[keyOrText] != null);
    _noticeKey = isKey ? keyOrText : null;
    _noticeType = type;
    els.notice.textContent = isKey ? t(keyOrText) : keyOrText;
    els.notice.className = "pm-notice show " + type;
    scheduleNoticeHide(autoHideMs);
  }
  function scheduleNoticeHide(ms) {
    if (!ms) return;
    _noticeTimer = setTimeout(() => {
      _noticeTimer = 0;
      clearNotice();
      console.debug("[PinMate] notice auto-hidden after " + ms + "ms");
    }, ms);
  }
  function clearNotice() {
    clearTimeout(_noticeTimer);
    _noticeTimer = 0;
    _noticeKey = null;
    els.notice.className = "pm-notice";
  }
  /**
   * The generate button carries the loading state itself (spinner + label),
   * so there is no separate status bar competing for vertical space.
   * The button's idle label is cached on first use and restored afterwards.
   */
  function setLoading(on, key) {
    const btn = els.btnGenerate;
    if (!btn) return;

    if (on) {
      // Keep the panel from stacking a stale notice (e.g. a previous success /
      // error toast) on top of the spinner — one status element at a time.
      if (els.notice.classList.contains("show")) clearNotice();
      if (!btn.dataset.idleLabel) btn.dataset.idleLabel = btn.textContent;
      btn.classList.add("is-loading");
      btn.disabled = true;
      if (key) {
        // remember the key so a language switch can re-translate in place
        btn.dataset.loadingKey = key;
        btn.textContent = t(key);
      }
    } else {
      btn.classList.remove("is-loading");
      if (btn.dataset.idleLabel) btn.textContent = btn.dataset.idleLabel;
      // `busy(false)` re-enables it; keep it enabled in case busy() isn't called.
      btn.disabled = false;
    }
  }
  function busy(on) {
    els.btnGenerate.disabled = on;
    els.btnInsert.disabled = on;
    els.btnInsertTitle.disabled = on;
    els.btnInsertDesc.disabled = on;
    if (els.btnInsertTags) els.btnInsertTags.disabled = on;
    if (els.plinkAll) els.plinkAll.disabled = on;
    if (els.plinkFill) els.plinkFill.disabled = on;
    if (els.plinkProduct) els.plinkProduct.disabled = on;
    // Every action of ours makes Pinterest re-render the form (and sometimes
    // swap the preview's url). Keep the image watcher quiet while an action runs
    // (a long generation included) and for a few seconds after it finishes (the
    // form keeps settling), so its after-shocks can never look like a new
    // picture. A fresh window is started at both ends on purpose: a short fill
    // must not inherit the long window opened when it started.
    if (on) {
      quietDraftWatch(60000);
    } else {
      // A fresh, short window from *now*: a quick fill must not inherit the long
      // "action running" window that was opened when it started.
      draftQuietUntil = Date.now() + 5000;
    }
  }

  // ---------- render ----------
  function renderStatus() {
    els.statusText.textContent = state.hasKey ? t("aiReady") : t("aiNotConfigured");
    els.status.className = "pm-status" + (state.hasKey ? "" : " off");
    if (els.pmKeyTag) {
      const a = state.active;
      if (state.hasKey && a && Array.isArray(a.apiKeys) && a.apiKeys.length > 1) {
        const idx = (Number.isInteger(a.activeKeyIndex) && a.activeKeyIndex >= 0 && a.activeKeyIndex < a.apiKeys.length)
          ? a.activeKeyIndex
          : 0;
        const k = (a.apiKeys[idx] || "").trim();
        const last4 = k.length > 4 ? k.slice(-4) : "••••";
        els.pmKeyTag.textContent = "key " + (idx + 1) + "/" + a.apiKeys.length + " (…" + last4 + ")";
        els.pmKeyTag.style.display = "";
      } else {
        els.pmKeyTag.style.display = "none";
      }
    }
  }
  function renderContent() {
    const c = state.content;
    if (!c) {
      els.titleCard.style.display = "none";
      els.descCard.style.display = "none";
      els.insertRow.style.display = "none";
      if (els.keywordsCard) els.keywordsCard.style.display = "none";
      if (els.altCard) els.altCard.style.display = "none";
      return;
    }
    els.titleBody.textContent = c.title || "";
    els.descBody.textContent = c.description || "";
    els.titleCard.style.display = "block";
    els.descCard.style.display = "block";
    els.insertRow.style.display = "flex";

    // Alt Text card
    if (els.altCard && els.altBody) {
      const alt = (c.altText || "").trim();
      if (alt) {
        els.altBody.textContent = alt;
        els.altCard.style.display = "block";
        if (els.btnInsertAlt) els.btnInsertAlt.disabled = false;
      } else {
        els.altCard.style.display = "none";
        if (els.btnInsertAlt) els.btnInsertAlt.disabled = true;
      }
    }

    // Keywords (tags)
    const kws = (c.keywords || []).filter(Boolean);
    if (els.keywordsCard && els.keywordsList) {
      if (kws.length) {
        els.keywordsList.innerHTML = "";
        kws.forEach((kw) => {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "pm-chip pm-chip-copy";
          chip.textContent = kw;
          chip.title = t("copyTagHint");
          chip.addEventListener("click", (e) => {
            e.stopPropagation();
            onCopyChip(kw, chip);
          });
          els.keywordsList.appendChild(chip);
        });
        els.keywordsCard.style.display = "block";
        if (els.btnInsertTags) els.btnInsertTags.disabled = false;
      } else {
        els.keywordsCard.style.display = "none";
      }
    }
  }
  function renderPlaceholder() {
    els.placeholder.style.display = state.content ? "none" : "block";
  }

  function applyAll() {
    // translate static labels inside panel
    panel.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.getAttribute("data-i18n"));
    });
    // Placeholders need their own pass (data-i18n sets textContent, not the
    // placeholder attribute) — without this the link input stayed English
    // on a Chinese UI.
    panel.querySelectorAll("[data-i18n-ph]").forEach((el) => {
      el.setAttribute("placeholder", t(el.getAttribute("data-i18n-ph")));
    });
    // Tooltips are rendered from data-tip, which is NOT covered by data-i18n
    // (that one sets textContent). Refresh both data-tip and aria-label so a
    // language switch doesn't leave English tooltips on a Chinese UI.
    panel.querySelectorAll("[data-i18n-tip]").forEach((el) => {
      const text = t(el.getAttribute("data-i18n-tip"));
      el.setAttribute("data-tip", text);
      el.setAttribute("aria-label", text);
    });
    // collapse button label/tooltip is dynamic (open vs close), keep it translated
    syncCollapseButton(panel.classList.contains("pm-collapsed"));
    renderStatus();
    renderContent();
    renderPlaceholder();
    // Re-render notice so it follows the current language
    if (_noticeKey && els.notice.classList.contains("show")) {
      els.notice.textContent = t(_noticeKey);
      els.notice.className = "pm-notice show " + _noticeType;
    }
    // Safety: if the generate button is mid-request, refresh its in-button
    // loading label immediately so we never show a stale translation.
    if (els.btnGenerate && els.btnGenerate.classList.contains("is-loading")) {
      const k = els.btnGenerate.dataset.loadingKey;
      if (k) els.btnGenerate.textContent = t(k);
    }
    els.langBtns.forEach((b) => b.classList.toggle("active", b.dataset.lang === CURRENT_LANG));
  }

  // ---------- actions ----------
  async function onGenerate() {
    clearNotice();
    if (!state.hasKey) return showNotice("errNoApiKey", "error");

    setLoading(true, "generating");
    // Retry a few times: Pinterest renders the uploaded image asynchronously,
    // so the first click right after upload may run before the <img>/<canvas>
    // has appeared in the DOM. First 2 attempts run back-to-back (selector
    // glitch); remaining 3 wait 500ms each. Worst case ≈ 1.5s, not 3.5s.
    let payload = null;
    for (let attempt = 0; attempt < 5 && !payload; attempt++) {
      if (attempt >= 2) await new Promise((r) => setTimeout(r, 500));
      payload = await getImagePayload();
    }
    if (!payload) {
      setLoading(false);
      return showNotice("errNoImage", "error");
    }
    const s = scrape();

    setLoading(true, "generating");
    busy(true);

    // After 15s with no response, surface a hint that the user can refresh
    // the page to retry. We don't abort the request — vision models often
    // legitimately take 20-40s — but the hint reassures the user that the
    // extension is still alive and offers a path forward.
    let slowTimer = null;
    let slowHinted = false;
    slowTimer = setTimeout(() => {
      slowHinted = true;
      showNotice({
        type: "info",
        text: t("slowGenHint") + " · " + t("refreshHint")
      });
    }, 15000);

    let res;
    try {
      res = await ask({
        type: "PINMATE_GENERATE_DIRECT",
        imageUrl: payload,
        pageText: s.pageText,
        lang: state.generationLang
      });
    } catch (e) {
      clearTimeout(slowTimer);
      busy(false); setLoading(false);
      // If background errored with TIMEOUT code, surface a clear message.
      const code = e && (e.code || (e.message && e.message.includes("TIMEOUT") ? "TIMEOUT" : ""));
      if (code === "TIMEOUT") return showNotice("errTimeout", "error");
      return showNotice("errApi", "error");
    }
    clearTimeout(slowTimer);
    if (slowHinted) clearNotice();
    busy(false); setLoading(false);

    if (!res.ok) return showNotice(res.errorKey || "errApi", "error");
    state.content = res.data;
    renderContent(); renderPlaceholder();
    notifyTruncated(res.data);
    // Keep the panel balance exactly in sync with Settings: use the fresh
    // number returned by the relay on this very request. refreshHostedCredits
    // lives inside build(), so publish via a DOM event instead of calling it
    // directly (calling it here threw a ReferenceError that aborted auto-fill).
    if (typeof res.data.credits === "number") {
      document.dispatchEvent(new CustomEvent("pinmate:credits", {
        detail: { credits: res.data.credits }
      }));
    } else {
      document.dispatchEvent(new CustomEvent("pinmate:credits-refresh"));
    }
    // Opt-in setting: put the fresh result straight into the form, so the user
    // does not have to click "Fill All" for every generation.
    if (state.autoFill) await autoFillGenerated();
  }

  // ai.js clamps every field to Pinterest's limits and reports what it had to
  // cut (altText is the usual offender at its 500-character cap), so tell the
  // user instead of silently showing a shortened field.
  function notifyTruncated(data) {
    const cut = data && data.__truncated;
    if (!Array.isArray(cut) || !cut.length) return;
    if (cut.length === 1 && cut[0] === "altText") return showNotice("altTextTruncated", "info");
    showNotice({
      type: "info",
      text: t("fieldsTruncated", { fields: cut.map((k) => t(k + "Field")).join("、") })
    });
  }

  // Regenerate a SINGLE field (title | description | keywords | altText) for the
  // current image. Reads the cached image; analyzes lazily on first use, then
  // reuses the cached analysis so only the chosen field is re-generated.
  async function onRegenerate(field, btn) {
    if (state.isRegen) return;
    if (!state.content) return showNotice("errNoContent", "error");
    state.isRegen = true;
    if (btn) { btn.disabled = true; btn.classList.add("is-regenerating"); }

    let payload = null;
    for (let attempt = 0; attempt < 5 && !payload; attempt++) {
      if (attempt >= 2) await new Promise((r) => setTimeout(r, 500));
      payload = await getImagePayload();
    }
    if (!payload) {
      state.isRegen = false;
      if (btn) { btn.disabled = false; btn.classList.remove("is-regenerating"); }
      return showNotice("errNoImage", "error");
    }

    const s = scrape();
    let res;
    try {
      res = await ask({
        type: "PINMATE_REGENERATE",
        field,
        imageUrl: payload,
        pageText: s.pageText,
        lang: state.generationLang
      });
    } catch (e) {
      res = { ok: false, errorKey: "errApi" };
    }

    state.isRegen = false;
    if (btn) { btn.disabled = false; btn.classList.remove("is-regenerating"); }

    if (!res || !res.ok) return showNotice(res.errorKey || "errApi", "error");
    state.content = Object.assign({}, state.content, res.data);
    renderContent();
    notifyTruncated(res.data);
    if (typeof res.data.credits === "number") {
      document.dispatchEvent(new CustomEvent("pinmate:credits", {
        detail: { credits: res.data.credits }
      }));
    }
  }

  /**
   * Write every generated field into the Pinterest form. Shared body of the
   * manual "Fill All" button (`onInsert`) and of the auto-fill-after-generate
   * setting (`autoFillGenerated`).
   * Returns the field keys that were actually filled (possibly empty).
   */
  async function fillGeneratedFields() {
    // Blur any currently focused field so Pinterest's React tree can flush
    // pending state before we touch multiple inputs in sequence. Without this,
    // filling tags right after Draft.js description commit leaves the tag
    // input in a half-mounted state and only ~2 keywords stick.
    try { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); } catch (_) {}

    const results = [];

    // Order matters: fill tags FIRST, before the heavyweight Draft.js
    // description commit. Draft.js triggers a full re-render of the form
    // and can detach / re-mount the tag input mid-loop, silently dropping
    // any keywords still queued. Filling tags while the form is quiet
    // matches the behavior of clicking the dedicated "Insert tags" button.
    const kws = (state.content.keywords || []).filter(Boolean);
    if (kws.length) {
      const tagsOk = await fillTaggedTopics(kws);
      if (tagsOk) results.push("keywords");
    }
    // Alt Text — only if generated
    const alt = (state.content.altText || "").trim();
    if (alt) {
      const altOk = await fillAltText(alt);
      if (altOk) results.push("altText");
    }

    // Title + description last: Draft.js description commit is the slowest
    // (React state propagation) and we don't want it to interrupt earlier work.
    if (await fillField(TitleSels, state.content.title || "", "title")) results.push("title");
    // Description: committed into Draft.js state (no refresh needed)
    if (await fillField(DescSels, state.content.description || "", "description")) results.push("description");

    return results;
  }

  async function onInsert() {
    clearNotice();
    if (!state.content) return;
    busy(true);

    const results = await fillGeneratedFields();

    busy(false);

    if (results.length === 0) {
      return showNotice("errFieldsNotFound", "error");
    }
    // Build a localized notice based on which fields were filled.
    const labels = results.map((k) => t(k + "Field")).join("、");
    showNotice({ type: "ok", text: t("insertedFields", { fields: labels }) });
  }

  /**
   * Auto-fill path used when the `autoFill` setting is on: a fresh generation is
   * written into the Pinterest form right away, so the user never has to press
   * "Fill All". A DOM mismatch only surfaces as a notice — it must never break
   * the generate flow itself.
   */
  async function autoFillGenerated() {
    if (!state.content) return;
    busy(true);
    let results = [];
    try {
      results = await fillGeneratedFields();
    } catch (e) {
      console.warn("[PinMate] auto-fill failed:", e && e.message ? e.message : e);
    }
    busy(false);
    if (results.length === 0) {
      return showNotice("errFieldsNotFound", "error");
    }
    const labels = results.map((k) => t(k + "Field")).join("、");
    showNotice({ type: "ok", text: t("autoFillDone", { fields: labels }) });
  }
  async function onInsertTitle() {
    clearNotice();
    if (!state.content) return;
    busy(true);
    const ok = await fillField(TitleSels, state.content.title || "");
    busy(false);
    if (ok) showNotice("inserted", "ok");
    else showNotice("errFieldsNotFound", "error");
  }
  async function onInsertDesc() {
    clearNotice();
    if (!state.content) return;
    busy(true);
    const ok = await fillField(DescSels, state.content.description || "", "description");
    busy(false);
    if (ok) showNotice("descInserted", "ok");
    else showNotice("errFieldsNotFound", "error");
  }

  // (persistentFillDescription removed — Draft.js cannot be filled programmatically.
  //  Use fillEditable() which does a direct DOM write; user must refresh to see content.)

  // Wipe everything the PANEL itself produced: generated content (title /
  // description / keywords / alt text) + the per-image product link.
  // It deliberately does NOT touch Pinterest's own Title / Description fields:
  // "清空" means "clear the panel", and blanking the page's title by accident
  // was a recurring complaint (2026-09-19).
  function resetPanel(noticeKey) {
    clearNotice();
    state.content = null;
    renderContent();
    renderPlaceholder();
    if (els.plinkInput) {
      els.plinkInput.value = "";
      updatePlinkClear();
    }
    if (noticeKey) showNotice(noticeKey, "ok");
  }

  /** True when the panel holds anything a reset would wipe. */
  function panelHasContent() {
    return !!state.content || !!getPlinkValue();
  }

  function onClear() {
    resetPanel("cleared");
  }

  // Pinterest's "Tagged topics" input: an input with placeholder/text containing
  // "tag"/"topic", plus a Draft.js contenteditable that may appear after focusing.
  const TAG_INPUT_SELS = [
    'input[placeholder*="tag" i]',
    'input[aria-label*="tag" i]',
    'input[id*="tag" i]',
    'input[placeholder*="topic" i]',
    'input[aria-label*="topic" i]'
  ];

  /**
   * The current tag input, resolved fresh every call on purpose: after filling
   * title/description Pinterest may re-render and replace the node, and an old
   * reference would be detached (writes into it are silently lost).
   */
  function findTagInput() {
    for (const sel of TAG_INPUT_SELS) {
      const el = document.querySelector(sel);
      if (el && el.isConnected) return el;
    }
    return null;
  }

  async function onCopyChip(text, btn) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      btn.classList.add("pm-chip-copied");
      setTimeout(() => { btn.classList.remove("pm-chip-copied"); }, 1200);
      showNotice({ type: "ok", text: t("copiedChip", { tag: text }) });
    } catch (_) {}
  }

  async function onCopy(kind, btn) {
    let text;
    if (kind === "title") text = state.content && state.content.title;
    else if (kind === "desc") text = state.content && state.content.description;
    else if (kind === "keywords") text = (state.content && state.content.keywords || []).filter(Boolean).join(", ");
    else if (kind === "alt") text = state.content && state.content.altText;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      const old = btn.textContent;
      btn.textContent = t("copied");
      setTimeout(() => { btn.textContent = old; }, 1200);
    } catch (_) {}
  }

  // Fill Pinterest "Alt Text" field (inside "More options") with the generated alt text.
  async function onInsertAlt() {
    clearNotice();
    const val = state.content && state.content.altText;
    if (!val) return showNotice("errNoAlt", "error");
    busy(true);
    const ok = await fillAltText(val);
    busy(false);
    if (ok) showNotice("altInserted", "ok");
    else showNotice("errFieldsNotFound", "error");
  }

  // Fill Pinterest "Tagged topics" field with the generated keywords.
  async function onInsertTags() {
    clearNotice();
    if (!state.content) return;
    const kws = (state.content.keywords || []).filter(Boolean);
    if (!kws.length) return showNotice("errNoKeywords", "error");

    busy(true);
    const ok = await fillTaggedTopics(kws);
    busy(false);
    if (ok) showNotice("tagsInserted", "ok");
    else showNotice("errTagFieldNotFound", "error");
  }

  async function fillTaggedTopics(kws) {
    // Must be re-resolved on every iteration (see findTagInput): Pinterest can
    // replace the input node mid-loop, and writes into a detached one are lost.
    const findInput = findTagInput;

    let input = findInput();
    if (!input) return false;

    let committed = 0;
    for (const kw of kws) {
      // Re-resolve before each keyword in case the previous commit replaced the node.
      input = findInput();
      if (!input) break;
      // Pinterest occasionally disables the tag input while it is mid-commit;
      // wait briefly for it to come back to a writable state.
      for (let waits = 0; waits < 5 && (input.disabled || input.readOnly); waits++) {
        await new Promise((r) => setTimeout(r, 80));
        input = findInput();
        if (!input) break;
      }
      if (!input) break;

      input.focus();
      setNativeValue(input, kw);
      await new Promise((r) => setTimeout(r, 120));
      // Pinterest commits a tag on Enter or comma keydown.
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: ",", code: "Comma", keyCode: 188, bubbles: true }));
      // Wait for Pinterest to actually commit the tag chip and reset the input.
      // 250ms is empirically the minimum that survives the Draft.js / React
      // re-render cycle on Pinterest Create Pin.
      await new Promise((r) => setTimeout(r, 250));
      // If the input is now disconnected (Pinterest swapped in a new node),
      // the next iteration will pick the fresh one via findInput() — that's
      // already covered at the top of the loop.
      if (input.isConnected && input.value !== "") {
        // Pinterest's controlled input did not clear; force-clear for the next kw.
        setNativeValue(input, "");
      }
      committed++;
    }
    return committed > 0;
  }

  // ---------- Product Link (per-image affiliate / product URL) ----------
  function updatePlinkCard() {
    if (!els.plinkCard) return;
    els.plinkCard.style.display = state.productLinkEnabled ? "" : "none";
  }

  /** The clear × is only shown while the input actually has text. */
  function updatePlinkClear() {
    if (!els.plinkClear) return;
    const value = getPlinkValue();
    els.plinkClear.hidden = !value;
    // An emptied box may be filled with the same link again — let it auto-run.
    if (!value) plinkAutoDone = "";
  }

  /**
   * The product notices describe an in-page state ("searching…"), so they must
   * not outlive the Product Tags dialog. Poll for the dialog being closed (or
   * torn down by Pinterest) and dismiss the notice at that point.
   */
  let _dialogWatchTimer = 0;
  function watchProductDialogClose(dialog) {
    clearInterval(_dialogWatchTimer);
    _dialogWatchTimer = 0;
    if (!dialog) return;
    let ticks = 0;
    _dialogWatchTimer = setInterval(() => {
      // ~400ms × 300 = 2 min safety cap.
      if (!document.contains(dialog) || ++ticks > 300) {
        clearInterval(_dialogWatchTimer);
        _dialogWatchTimer = 0;
        // Never clobber an unrelated notice (e.g. a generation result).
        if (_noticeKey && /^productLink(Notice|Err)/.test(_noticeKey)) clearNotice();
      }
    }, 400);
  }

  function getPlinkValue() {
    return ((els.plinkInput && els.plinkInput.value) || "").trim();
  }

  // Fill the main "Add a link" field on the Pinterest Create Pin form.
  async function fillMainLink(url) {
    const sels = [
      'input[placeholder*="link" i]',
      'input[aria-label*="link" i]',
      'textarea[placeholder*="link" i]',
      'input[placeholder*="链接" i]',
      'input[aria-label*="链接" i]',
      'input[id*="link" i]',
      'input[aria-label*="destination" i]',
      'input[aria-label*="website" i]'
    ];
    for (const s of sels) {
      const el = document.querySelector(s);
      if (!el) continue;
      if (root && root.contains(el)) continue; // never the panel's own input
      console.debug("[PinMate] filling main link via \"" + s + "\" -> " +
        el.tagName + (el.id ? "#" + el.id : "") +
        (el.getAttribute("placeholder") ? ' placeholder="' + el.getAttribute("placeholder") + '"' : ""));
      setNativeValue(el, url);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    return false;
  }

  // Resolve the "Add products" entry point on the Create Pin form.
  //
  // Live DOM (2026-11-13) shows it as a plain <div data-test-id="add-tags-button">
  // wrapping <svg aria-label="Add product tag">, with NO text — the old
  // `button[data-test-id="add-product-tags-button"]` selector missed it, which is
  // why the dialog "could not open" as soon as a product had been tagged.
  function findAddProductsButton() {
    const sels = [
      '[data-test-id="add-tags-button"]',
      '[data-test-id="add-product-tags-button"]',
      'button[aria-label*="add product" i]',
      'div[aria-label*="add product" i]'
    ];
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (root && root.contains(el)) continue;
        return el;
      }
    }
    const svg = document.querySelector('svg[aria-label*="add product" i]');
    if (svg && !(root && root.contains(svg))) {
      return svg.closest('[data-test-id], button, div[role="button"]') || svg;
    }
    for (const b of document.querySelectorAll('button, div[role="button"]')) {
      if (root && root.contains(b)) continue;
      const label = (b.getAttribute("aria-label") || "") + " " + (b.textContent || "");
      if (/add products?|add product tag|添加产品/i.test(label)) return b;
    }
    return null;
  }

  // ---------- already tagged products ----------
  // [data-test-id="tagged-items-grid"] holds one tile per tagged product plus the
  // "+" tile; each product tile carries
  //   [data-test-id="remove-tagged-item-button"] > button[aria-label="Remove tagged product"]
  const TAGGED_GRID_SEL = '[data-test-id="tagged-items-grid"]';

  /** Tagged product tiles (the "+" tile excluded). */
  function taggedProducts() {
    const tiles = [];
    const push = (node) => {
      if (!node || root && root.contains(node)) return;
      if (tiles.some((t) => t.tile === node)) return;
      const removeBtn = node.querySelector('[data-test-id="remove-tagged-item-button"]')
        || node.querySelector('button[aria-label*="remove tagged" i]');
      if (removeBtn) tiles.push({ tile: node, removeBtn });
    };
    const grid = document.querySelector(TAGGED_GRID_SEL);
    if (grid) for (const child of grid.children) {
      if (child.matches('[data-test-id="add-tags-button"]')) continue;
      if (child.querySelector('[data-test-id="add-tags-button"]')) continue;
      push(child);
    }
    // Fallback: the grid may be re-mounted, so look at every remove button too.
    if (!tiles.length) {
      document.querySelectorAll('[data-test-id="remove-tagged-item-button"]').forEach((btn) => {
        if (root && root.contains(btn)) return;
        const tile = btn.closest('[data-test-id="tagged-items-grid"] > *') || btn;
        if (!tiles.some((t) => t.tile === tile)) tiles.push({ tile, removeBtn: btn });
      });
    }
    return tiles;
  }

  /** Click every "remove tagged product" button. True when the grid is empty. */
  async function removeTaggedProducts() {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let remaining = taggedProducts();
    if (!remaining.length) return true;
    console.log("[PinMate] removing " + remaining.length + " tagged product(s)…");
    for (const { removeBtn } of remaining) {
      const btn = removeBtn.querySelector("button") || removeBtn;
      try { btn.click(); } catch (_) {}
      await sleep(350);
    }
    for (let i = 0; i < 10; i++) {
      remaining = taggedProducts();
      if (!remaining.length) {
        console.log("[PinMate] tagged products removed ✓");
        return true;
      }
      await sleep(200);
    }
    console.warn("[PinMate] could not remove all tagged products (" + remaining.length + " left)");
    return false;
  }

  // Open the "Product Tags" dialog -> click the "Use a Link" tab -> paste the URL
  // -> Enter to search. Selectors confirmed via DevTools:
  //   trigger : [data-test-id="add-tags-button"] (+ the older "add-product-tags-button")
  //   tab     : #use-a-link-tab   (2nd tab; aria-controls="use-a-link-panel")
  //   input   : #storyboard-product-tags-asset-picker--search-by-link--search-field
  //             (note the DOUBLE dash before "search-by-link": Pinterest renamed it,
  //              so every lookup below matches on [id*="search-by-link"] instead)
  const PRODUCT_LINK_INPUT_SEL = 'input[id*="search-by-link"], input[aria-label*="product link" i]';
  async function addProductTag(url) {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // 1) Click "Add products" (poll briefly — it only renders once the Link
    //    field is present on the create form).
    let trigger = null;
    for (let i = 0; i < 10; i++) {
      trigger = findAddProductsButton();
      if (trigger) break;
      await sleep(150);
    }
    if (!trigger) {
      console.debug("[PinMate] addProductTag: 'Add products' button not found");
      return "dialog";
    }
    trigger.click();

    // 2) Wait for the dialog + the "Use a Link" tab to render.
    let dialog = null, tab = null;
    for (let i = 0; i < 25; i++) {
      dialog = document.querySelector('[role="dialog"]') || document.querySelector('div[aria-modal="true"]');
      if (dialog) {
        tab = dialog.querySelector("#use-a-link-tab") ||
              dialog.querySelector('button[role="tab"][aria-controls="use-a-link-panel"]');
        if (tab) break;
      }
      await sleep(150);
    }
    if (!dialog || !tab) {
      console.debug("[PinMate] addProductTag: dialog / 'Use a Link' tab not found");
      return "dialog";
    }

    // 3) Click the 2nd tab ("Use a Link") when it isn't already active.
    if (tab.getAttribute("aria-selected") !== "true") {
      tab.click();
      await sleep(250);
    }

    // 4) Fill the link input inside the tab panel, then Enter to search.
    const panel = dialog.querySelector("#use-a-link-panel") || dialog;
    const findInput = () =>
      panel.querySelector(PRODUCT_LINK_INPUT_SEL) ||
      panel.querySelector('input[placeholder*="product link" i]');

    let input = null;
    for (let i = 0; i < 15; i++) {
      input = findInput();
      if (input && !input.disabled) break;
      await sleep(120);
    }
    if (!input || input.disabled) {
      console.debug("[PinMate] addProductTag: link input not found in dialog");
      return "input";
    }

    console.debug("[PinMate] addProductTag: filling " + (input.id || "(no id)") + " -> " + url);
    input.focus();
    setNativeValue(input, url);
    await sleep(200);
    // Opt-in disclosure: one early attempt (it sticks when Pinterest already
    // shows the switch enabled), then a long document-wide watcher — Pinterest
    // only enables that switch once a product has actually been added, which is
    // after the search results appear and the user picks one.
    await checkAffiliateDisclosure(dialog);
    watchAffiliateDisclosure();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
    // Drop the "searching…" notice as soon as the dialog goes away.
    watchProductDialogClose(dialog);
    return true;
  }

  // Pinterest's "Affiliate link or sponsored product" checkbox in the Product Tags
  // dialog — id confirmed from the live DOM (2026-10-15):
  //   #storyboard-product-tags-asset-picker--search-by-link--affiliate-link-disclosure
  const AFFILIATE_DISCLOSURE_SEL =
    '#storyboard-product-tags-asset-picker--search-by-link--affiliate-link-disclosure';

  /**
   * Tick the affiliate-link disclosure when the user opted in (Settings). Opt-in
   * only, and it never blocks the tag flow: a layout without the checkbox just
   * proceeds. Returns whether it is ticked (false = off / already ticked /
   * not found / could not tick).
   *
   * Everything it observes is logged with console.log on purpose — DevTools hides
   * `console.debug` (Verbose) by default, and "why wasn't the box ticked?" is the
   * first question when the toggle stays off.
   */
  async function checkAffiliateDisclosure(dialog) {
    if (!state.affiliateDisclosure) {
      console.log("[PinMate] affiliate disclosure: setting is OFF -> leaving the checkbox alone");
      return false;
    }
    let box = null;
    for (let i = 0; i < 8 && !box; i++) {
      box = findAffiliateBox(dialog);
      if (!box) await new Promise((r) => setTimeout(r, 150));
    }
    if (!box) {
      console.log("[PinMate] affiliate disclosure: no switch yet -> the watcher keeps looking");
      return false;
    }
    if (pinterestSwitchOn(box)) {
      console.log("[PinMate] affiliate disclosure: already ticked -> nothing to do");
      return true;
    }
    if (box.disabled) {
      console.log("[PinMate] affiliate disclosure: found but disabled (Pinterest enables it once a product is added) -> the watcher will keep trying");
      return false;
    }
    console.log("[PinMate] affiliate disclosure: ticking " + (box.id || "(no id)") + " …");
    const ticked = await setPinterestSwitch(box, true);
    console.log("[PinMate] affiliate disclosure: " + (ticked ? "ticked ✓" : "FAILED to tick ✗ (tick it by hand)"));
    return ticked;
  }

  /**
   * The affiliate checkbox: the dialog first, then the whole document. A disabled
   * match is still returned (callers check `.disabled`), because the switch can
   * exist but only become usable after a product has been added — "not found"
   * and "not clickable yet" read very differently in the log.
   */
  function findAffiliateBox(dialog) {
    const sels = [
      AFFILIATE_DISCLOSURE_SEL,
      'input[type="checkbox"][id*="affiliate" i]',
      'input[type="checkbox"][aria-label*="affiliate" i]',
      'input[type="checkbox"][id*="disclosure" i]'
    ];
    let fallback = null;
    for (const sel of sels) {
      const el = (dialog && dialog.querySelector(sel)) || document.querySelector(sel);
      if (!el) continue;
      if (!el.disabled) return el;
      if (!fallback) fallback = el;
    }
    return fallback;
  }

  /**
   * Did the USER untick the disclosure themselves? Then it stays off for this
   * product: the watcher stops instead of fighting back (reported 2026-10-26:
   * "关了又一直打开"). Cleared by a NEW product (another search/link) or by
   * reopening the Product Tags dialog.
   */
  let affiliateUserOff = false;

  /** Watch for a real (trusted) click on the affiliate switch. */
  function installAffiliateUserGuard() {
    document.addEventListener("click", (e) => {
      if (!e.isTrusted || !state.affiliateDisclosure) return;
      const t = e.target;
      if (!t || !t.closest) return;
      const wrap = t.closest('[class*="switch" i]');
      if (!wrap) return;
      const input = wrap.querySelector('input[type="checkbox"]');
      if (!input) return;
      // Identify the disclosure switch WITHOUT depending on the exact id (the
      // real one is `…asset-picker--search-by-link--affiliate-link-disclosure`,
      // and pins get renamed): id/aria-label or the surrounding row's text must
      // mention affiliate / disclosure / sponsored.
      const marker = (input.id || "") + " " + (input.getAttribute("aria-label") || "");
      const row = wrap.parentElement ? String(wrap.parentElement.textContent || "") : "";
      if (!/affiliate|disclosure|sponsored/i.test(marker) && !/affiliate|sponsored/i.test(row)) return;
      // Marked synchronously: a 700ms watcher tick must not sneak in between.
      affiliateUserOff = true;
      console.log("[PinMate] affiliate disclosure: you switched it off -> leaving it off for this product");
    }, true);
    // A new search in the dialog means a new product: respect the setting again.
    document.addEventListener("keydown", (e) => {
      if (!e.isTrusted || e.key !== "Enter") return;
      const t = e.target;
      if (!t || !t.closest) return;
      if (!t.closest(PRODUCT_LINK_INPUT_SEL)) return;
      affiliateUserOff = false;
      console.log("[PinMate] affiliate disclosure: new product search -> the setting applies again");
    }, true);
  }

  /** The Product Tags dialog, or null when it is not on screen. */
  function productTagsDialog() {
    const dlg = document.querySelector('[role="dialog"]') || document.querySelector('div[aria-modal="true"]');
    if (!dlg) return null;
    const isTagsUi = dlg.querySelector(
      PRODUCT_LINK_INPUT_SEL + ', [id*="product-tags" i], ' + AFFILIATE_DISCLOSURE_SEL
    );
    return isTagsUi ? dlg : null;
  }

  /**
   * Keep the disclosure switch ticked while the Product Tags dialog lives.
   *
   * Two hard-won details (reported 2026-10-19 then 2026-10-20):
   *  1) Pinterest only ENABLES that switch once a product exists, and the product
   *     is picked by the user after the search results appear — so the early tick
   *     lands on a disabled/absent node and we must keep looking (up to 3 min).
   *  2) Rendering the search results REMOUNTS the switch and drops the tick. The
   *     previous version stopped watching as soon as it succeeded, which is why
   *     the box was off again exactly when the products showed up. Never stop on
   *     success — only when the dialog is gone (or the budget runs out).
   */
  let affiliateWatchBusy = false;
  let affiliateWatchTimer = 0;
  let affiliateWatchStartedAt = 0;
  function stopAffiliateWatch() {
    clearInterval(affiliateWatchTimer);
    affiliateWatchTimer = 0;
    affiliateWatchStartedAt = 0;
  }
  function watchAffiliateDisclosure() {
    if (!state.affiliateDisclosure) return;
    if (affiliateWatchTimer) return; // already watching
    affiliateWatchStartedAt = Date.now();
    let failures = 0;
    let lastNote = "";
    function note(kind, text) {
      if (lastNote === kind) return;
      lastNote = kind;
      console.log("[PinMate] affiliate disclosure: " + text);
    }
    affiliateWatchTimer = setInterval(async () => {
      if (!state.affiliateDisclosure) { stopAffiliateWatch(); return; }
      if (affiliateUserOff) {
        console.log("[PinMate] affiliate disclosure: you switched it off -> not touching it for this product");
        stopAffiliateWatch();
        return;
      }
      const elapsed = Date.now() - affiliateWatchStartedAt;
      if (elapsed > 180000 || failures >= 5) { stopAffiliateWatch(); return; }
      if (affiliateWatchBusy) return;
      // The dialog node can be replaced by React — resolve it on every tick and
      // fall back to the whole document (the switch may live in the form once the
      // product has been added and the dialog closed).
      const dialog = productTagsDialog();
      const box = findAffiliateBox(dialog);
      if (!box) {
        if (!dialog) {
          console.log("[PinMate] affiliate disclosure: dialog closed -> stop watching");
          // A fresh open is a fresh session: the user's OFF does not carry over.
          affiliateUserOff = false;
          stopAffiliateWatch();
          return;
        }
        note("missing", "no switch in the dialog yet -> still watching (" + Math.round(elapsed / 1000) + "s)");
        return;
      }
      if (pinterestSwitchOn(box)) {
        // Keep watching: Pinterest drops the tick when the results re-render.
        note("on", "ticked ✓ (" + Math.round(elapsed / 1000) + "s) — still watching");
        return;
      }
      if (box.disabled) {
        note("disabled", "switch found but disabled (waiting for the product) -> still watching");
        return;
      }
      affiliateWatchBusy = true;
      note("ticking", "ticking it now (" + Math.round(elapsed / 1000) + "s)…");
      const ticked = await setPinterestSwitch(box, true);
      affiliateWatchBusy = false;
      if (ticked) {
        lastNote = "";
        note("on", "ticked ✓ (" + Math.round(elapsed / 1000) + "s) — still watching");
      } else {
        failures++;
        lastNote = "";
        console.warn("[PinMate] affiliate disclosure: attempt failed (" + failures + "/5) -> retrying");
      }
    }, 700);
  }

  /**
   * State of one of Pinterest's styled switches. The app paints its own classes
   * on the slider (`k_sliderOn_18 sliderOn_18` / `…sliderOff_18 sliderOff_18`) and
   * keeps the real <input> in sync, so the classes are the most reliable signal —
   * `input.checked` alone can be flipped by us without the app accepting it.
   */
  function pinterestSwitchOn(input) {
    const wrap = input.closest('[class*="switch" i]') || input.parentElement;
    const slider = wrap && wrap.querySelector('[class*="slider" i]');
    const cls = String((slider && slider.className) || (wrap && wrap.className) || "");
    if (/sliderOff|k_sliderOff|enabledUnchecked/i.test(cls)) return false;
    if (/sliderOn|k_sliderOn|enabledSelected|enabledChecked/i.test(cls)) return !!input.checked;
    return !!input.checked;
  }

  /** Full pointer sequence on one element (some switches only listen there). */
  function dispatchPointerClick(el) {
    const r = el.getBoundingClientRect();
    const base = { bubbles: true, cancelable: true, view: window, button: 0,
                   clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    try {
      el.dispatchEvent(new PointerEvent("pointerdown", Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true }, base)));
      el.dispatchEvent(new MouseEvent("mousedown", base));
      el.dispatchEvent(new PointerEvent("pointerup", Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true }, base)));
      el.dispatchEvent(new MouseEvent("mouseup", base));
    } catch (_) {}
    el.click();
  }

  // ---------- console self-test (troubleshooting hook) ----------
  // The content script runs in an isolated world, so DevTools cannot reach into
  // it — but DOM events cross that boundary. With the Product Tags dialog open,
  // paste this into the page Console:
  //   document.dispatchEvent(new CustomEvent("pinmate:selftest", { detail: { tick: true } }))
  // The report is printed here as JSON (and mirrored onto
  // #pinmate-root[data-selftest], which the snippet below also prints):
  //   setTimeout(() => console.log(JSON.parse(document.getElementById("pinmate-root").dataset.selftest)), 4000)
  async function onSelfTest(detail) {
    const report = {
      when: new Date().toISOString(),
      version: (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest)
        ? chrome.runtime.getManifest().version : "unknown",
      page: location.href,
      settings: {
        affiliateDisclosure: state.affiliateDisclosure,
        autoFillLink: state.autoFillLink,
        productLinkEnabled: state.productLinkEnabled,
        autoFill: state.autoFill,
        autoClearPanel: state.autoClearPanel,
        scheduleLater: state.scheduleLater
      },
      affiliateCheckbox: null,
      tickNow: null,
      publishLater: null,
      scheduleTick: null
    };
    const dialog = document.querySelector('[role="dialog"]') || document.querySelector('div[aria-modal="true"]');
    const box = findAffiliateBox(dialog);
    if (box) {
      const wrap = box.closest('[class*="switch" i]') || box.parentElement;
      report.affiliateCheckbox = {
        id: box.id || null,
        disabled: !!box.disabled,
        domChecked: box.checked,
        appAccepted: pinterestSwitchOn(box),
        switchClass: wrap ? String(wrap.className || "").slice(0, 100) : null
      };
      if (detail && detail.tick) report.tickNow = await setPinterestSwitch(box, true);
    }

    // "Publish at a later date" switch (create page) — same diagnostic shape, so
    // one paste tells us whether it was found, what Pinterest painted, and
    // whether a forced click sticks.
    const sched = findScheduleSwitch();
    if (sched) {
      const wrap = sched.closest('[class*="switch" i]') || sched.parentElement;
      const slider = wrap && wrap.querySelector('[class*="slider" i]');
      report.publishLater = {
        found: true,
        id: sched.id || null,
        disabled: !!sched.disabled,
        domChecked: sched.checked,
        painted: pinterestSwitchOn(sched),
        userOff: scheduleUserOff,
        switchClass: wrap ? String(wrap.className || "").slice(0, 120) : null,
        sliderClass: slider ? String(slider.className || "").slice(0, 120) : null,
        dateSlot: scheduleSlotText() || null
      };
      if (detail && detail.schedule) {
        scheduleDone = false;
        scheduleTries = 0;
        report.scheduleTick = await setPinterestSwitch(sched, true);
      }
    } else {
      report.publishLater = { found: false };
    }
    console.log("[PinMate] self-test\n" + JSON.stringify(report, null, 2));
    if (root && root.dataset) {
      try { root.dataset.selftest = JSON.stringify(report); } catch (_) {}
    }
    return report;
  }

  function installSelfTest() {
    document.addEventListener("pinmate:selftest", (e) => { void onSelfTest(e.detail); });
    if (root && root.dataset) {
      try {
        root.dataset.pmVersion = (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest)
          ? chrome.runtime.getManifest().version : "unknown";
      } catch (_) {}
    }
  }

  /**
   * Drive one of Pinterest's styled switches to `want` and verify it.
   *
   * The real <input> sits under a painted <div class="slider_18 …">, so its own
   * click is sometimes swallowed (React preventDefault) and sometimes the app
   * simply resets it on the next render. Several interaction styles are tried in
   * turn — native setter + bubbling events, a plain click, a full pointer
   * sequence on the slider, then on the wrapping switch element — and after each
   * one the painted state is re-checked. Returns the final state.
   */
  async function setPinterestSwitch(input, want, shouldAbort) {
    if (!input || input.disabled) return false;
    if (pinterestSwitchOn(input) === want) return true;
    const wrap = input.closest('[class*="switch" i]') || input.parentElement;
    const slider = (wrap && wrap.querySelector('[class*="slider" i]')) || null;
    const nativeSet = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "checked").set;
    const write = (v) => { try { nativeSet.call(input, v); } catch (_) { input.checked = v; } };

    const attempts = [
      // 1) React-controlled: write `checked` through the native setter, then let
      //    the app observe a bubbling click + change.
      () => {
        write(want);
        input.dispatchEvent(new Event("click", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      },
      // 2) A plain programmatic click (it toggles, so only when still wrong).
      () => { if (pinterestSwitchOn(input) !== want) input.click(); },
      // 3) The painted slider, with a full pointer sequence (bubbles to any
      //    wrapper handler as well).
      () => { if (pinterestSwitchOn(input) !== want && slider) dispatchPointerClick(slider); },
      // 4) The wrapping switch element itself.
      () => { if (pinterestSwitchOn(input) !== want && wrap) dispatchPointerClick(wrap); },
    ];
    for (let i = 0; i < attempts.length; i++) {
      if (pinterestSwitchOn(input) === want) return true;
      if (shouldAbort && shouldAbort()) {
        console.log("[PinMate] switch: aborted (the user clicked the switch meanwhile)");
        return pinterestSwitchOn(input) === want;
      }
      // Re-align the DOM property with the app's painted state first. An earlier
      // attempt may have flipped `checked` without the app accepting it, and a
      // click-based attempt would then toggle the wrong way (measured: the
      // slider click turned it OFF again because `checked` was already true).
      try { write(!want); } catch (_) {}
      await new Promise((r) => setTimeout(r, 80));
      try { attempts[i](); } catch (e) {
        console.warn("[PinMate] switch: attempt " + (i + 1) + " threw", e);
      }
      await new Promise((r) => setTimeout(r, 350));
      if (pinterestSwitchOn(input) === want) {
        console.log("[PinMate] switch: reached " + (want ? "ON" : "OFF") + " with method " + (i + 1));
        return true;
      }
      console.log("[PinMate] switch: method " + (i + 1) + " did not stick" +
        (i + 1 < attempts.length ? " -> trying the next one" : ""));
    }
    return pinterestSwitchOn(input) === want;
  }

  // ---------- "Publish at a later date" (Settings → opt-in) ----------
  // Pinterest's switch on the Create Pin form. Its id doubles as the wrapper's
  // data-test-id, hence the two lookups (live DOM pasted 2026-10-19):
  //   <div data-test-id="pin-draft-switch-group">
  //     <div class="switch_18 enabledUnchecked_18">
  //       <input class="checkbox_18 checkboxEnabled_18" id="pin-draft-switch-group" type="checkbox">
  //       <div class="slider_18 … k_sliderOff_18 sliderOff_18">…
  const SCHEDULE_LATER_ID = "pin-draft-switch-group";

  /**
   * The Publish-later switch, or null when this form does not show it. A disabled
   * match is returned on purpose: Pinterest keeps it disabled until the Pin has
   * media, and "not there" vs "not usable yet" must read differently in the log
   * (and must not spend a retry).
   */
  function findScheduleSwitch() {
    const byId = document.getElementById(SCHEDULE_LATER_ID);
    if (byId && byId.tagName === "INPUT" && byId.type === "checkbox") return byId;
    const wrap = document.querySelector('[data-test-id="' + SCHEDULE_LATER_ID + '"]');
    const inner = wrap && wrap.querySelector('input[type="checkbox"]');
    return inner || null;
  }

  /** The date/time Pinterest pre-filled next to the switch (for the log line). */
  function scheduleSlotText() {
    const wrap = document.querySelector('[data-test-id="' + SCHEDULE_LATER_ID + '"]');
    const scope = (wrap && wrap.parentElement) || document;
    const values = [];
    for (const el of scope.querySelectorAll("input")) {
      const v = String(el.value || "").trim();
      if (!v) continue;
      const looksDate = /\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}/.test(v);
      const looksTime = /\d{1,2}:\d{2}/.test(v);
      if ((looksDate || looksTime) && !values.includes(v)) values.push(v);
    }
    return values.join(" ");
  }

  // "Every Pin defaults to on" (while the setting is on). Two guards keep this
  // from fighting the user or Pinterest:
  //   * a switch that is DISABLED (no media yet) waits — waiting costs no try;
  //   * if the USER turned the switch off (a trusted click), it stays off for
  //     this Pin; a form reset for the NEXT Pin fires no trusted event, so that
  //     one is switched on again.
  const SCHEDULE_MAX_TRIES = 20;
  let scheduleTries = 0;
  let scheduleDone = false;      // "ON ✓" already logged for the current Pin
  let scheduleBusy = false;
  let scheduleSearchedLogged = false;
  let scheduleDisabledLogged = false;
  let scheduleUserOff = false;   // the user themselves turned it off

  /** Watch for a real (trusted) user click on the Publish-later switch. */
  function installScheduleUserGuard() {
    document.addEventListener("click", (e) => {
      if (!e.isTrusted || !state.scheduleLater) return;
      const t = e.target;
      if (!t || !t.closest) return;
      const hit = t.closest('#pin-draft-switch-group, [data-test-id="pin-draft-switch-group"]');
      if (!hit) return;
      const input = hit.matches("input[type='checkbox']")
        ? hit
        : hit.querySelector('input[type="checkbox"]');
      if (!input) return;
      // Mark the user's intent SYNCHRONOUSLY: a 1s poll tick could otherwise
      // re-enable the switch inside the window between their click and any
      // delayed check (measured: the user's OFF bounced back ON).
      scheduleUserOff = true;
      console.log("[PinMate] publish-at-a-later-date: you clicked the switch -> PinMate leaves it as you set it");
    }, true);
  }

  /**
   * Forget the "already handled this Pin" state. Pinterest is an SPA: publishing
   * a Pin and starting the next one does NOT reload the page, so the content
   * script keeps living — without this reset the second Pin was skipped, because
   * the first one had already been switched on (reported 2026-10-19). The user's
   * manual OFF is forgotten too: a NEW Pin defaults to on again.
   */
  function resetScheduleForNewPin(reason) {
    scheduleDone = false;
    scheduleTries = 0;
    scheduleDisabledLogged = false;
    scheduleSearchedLogged = false;
    scheduleUserOff = false;
    if (reason) console.debug("[PinMate] publish-at-a-later-date: reset (" + reason + ")");
  }
  async function applyScheduleLater() {
    if (!state.scheduleLater || scheduleBusy) return;
    const box = findScheduleSwitch();
    if (!box) {
      // The form is not rendered yet — say so once, so the log explains itself.
      if (!scheduleSearchedLogged) {
        scheduleSearchedLogged = true;
        console.log("[PinMate] publish-at-a-later-date: waiting for the create form…");
      }
      return;
    }
    if (pinterestSwitchOn(box)) {        // on — nothing to do for this Pin
      if (!scheduleDone) {
        scheduleDone = true;
        const slot = scheduleSlotText();
        console.log("[PinMate] publish-at-a-later-date: ON ✓" + (slot ? " (" + slot + ")" : ""));
      }
      return;
    }
    // The user themselves turned it off for this Pin — respect that. Pinterest
    // resetting the form for the NEXT Pin fires no trusted event, so that case
    // still gets switched on (this is what "every Pin defaults to on" means).
    if (scheduleUserOff) return;
    // Pinterest keeps the switch DISABLED until the Pin has media. Waiting for it
    // must not consume an attempt, otherwise a first load (image still uploading)
    // burns the whole budget and the switch never gets switched on — that is
    // exactly why a manual refresh "fixed" it (reported 2026-10-19).
    if (box.disabled) {
      if (!scheduleDisabledLogged) {
        scheduleDisabledLogged = true;
        console.log("[PinMate] publish-at-a-later-date: switch is disabled until the Pin has an image -> waiting");
      }
      return;
    }
    scheduleBusy = true;
    scheduleTries++;
    try {
      const ok = await setPinterestSwitch(box, true, () => scheduleUserOff);
      if (ok) {
        // A click that stuck proves the mechanism works — the failure budget is
        // for consecutive failures (e.g. Pinterest refusing), not for the normal
        // one-click-per-Pin cadence.
        scheduleTries = 0;
        scheduleDone = true;
        const slot = scheduleSlotText();
        console.log("[PinMate] publish-at-a-later-date: ON ✓" + (slot ? " (" + slot + ")" : ""));
      } else {
        console.warn("[PinMate] publish-at-a-later-date: click did not stick (try " +
          scheduleTries + "/" + SCHEDULE_MAX_TRIES + ") — still looking for the switch" +
          " (id " + SCHEDULE_LATER_ID + ", disabled: " + !!box.disabled +
          ", painted: " + pinterestSwitchOn(box) + ")");
      }
    } finally {
      scheduleBusy = false;
    }
  }

  /**
   * Ask what to do when the Pin already carries a product tag.
   * Resolves to "replace" | "add" | "cancel". The "remember my choice" box writes
   * the answer into the tagConflictMode setting, so it can be changed (or reset to
   * "ask") in Settings later.
   */
  function askTagConflict(count) {
    return new Promise((resolve) => {
      if (!panel) return resolve("cancel");
      const wrap = document.createElement("div");
      wrap.className = "pm-confirm";
      wrap.innerHTML =
        '<div class="pm-confirm-card" role="dialog" aria-modal="true">' +
          '<div class="pm-confirm-title"></div>' +
          '<div class="pm-confirm-body"></div>' +
          '<button type="button" class="pm-btn pm-btn-primary pm-btn-block" data-act="replace"></button>' +
          '<button type="button" class="pm-btn pm-btn-outline pm-btn-block" data-act="add"></button>' +
          '<button type="button" class="pm-confirm-cancel" data-act="cancel"></button>' +
          '<label class="pm-confirm-remember"><input type="checkbox" data-remember /> <span></span></label>' +
        '</div>';
      wrap.querySelector(".pm-confirm-title").textContent = t("tagConflictTitle");
      wrap.querySelector(".pm-confirm-body").textContent =
        t("tagConflictBody").replace("{n}", String(count));
      wrap.querySelector('[data-act="replace"]').textContent = t("tagConflictReplace");
      wrap.querySelector('[data-act="add"]').textContent = t("tagConflictAdd");
      wrap.querySelector('[data-act="cancel"]').textContent = t("tagConflictCancel");
      wrap.querySelector("[data-remember] + span").textContent = t("tagConflictRemember");
      panel.appendChild(wrap);
      const replaceBtn = wrap.querySelector('[data-act="replace"]');
      try { replaceBtn.focus(); } catch (_) {}

      const finish = (act) => {
        const remember = !!wrap.querySelector("[data-remember]").checked;
        wrap.remove();
        document.removeEventListener("keydown", onKey, true);
        if (remember && (act === "replace" || act === "add")) {
          state.tagConflictMode = act;
          void Storage.setConfig({ tagConflictMode: act });
          console.log("[PinMate] product tag conflict: remembered \"" + act + "\"");
        }
        resolve(act);
      };
      const onKey = (e) => {
        if (e.key === "Escape") { e.stopPropagation(); finish("cancel"); }
      };
      document.addEventListener("keydown", onKey, true);
      wrap.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-act]");
        if (btn) return finish(btn.dataset.act);
        if (e.target === wrap) return finish("cancel");
      });
    });
  }

  /**
   * Decide how to treat an existing product tag before adding a new one:
   *   "add"     -> keep the old tag(s) and add another one
   *   "replace" -> remove the old tag(s) first
   *   "cancel"  -> do nothing
   */
  async function resolveTagConflict() {
    const existing = taggedProducts().length;
    if (!existing) return "add";
    let mode = state.tagConflictMode || "ask";
    if (mode === "ask") {
      busy(false); // never leave the buttons disabled while a dialog is up
      const answer = await askTagConflict(existing);
      busy(true);
      if (!answer || answer === "cancel") return "cancel";
      mode = answer;
    }
    if (mode === "replace") {
      console.log("[PinMate] product tag conflict: replacing " + existing + " existing tag(s)");
      const removed = await removeTaggedProducts();
      if (!removed) {
        showNotice("tagConflictRemoveFailed", "error");
        return "cancel";
      }
      return "replace";
    }
    console.log("[PinMate] product tag conflict: keeping the existing tag(s)");
    return "add";
  }

  async function onPlinkFill() {
    clearNotice();
    const url = getPlinkValue();
    if (!url) return showNotice("productLinkErrEmpty", "error");
    busy(true);
    const ok = await fillMainLink(url);
    busy(false);
    if (ok) showNotice("productLinkNoticeFilled", "ok");
    else showNotice("productLinkErrLinkField", "error");
  }

  async function onPlinkProduct() {
    clearNotice();
    const url = getPlinkValue();
    if (!url) return showNotice("productLinkErrEmpty", "error");
    busy(true);
    const decision = await resolveTagConflict();
    if (decision === "cancel") { busy(false); return; }
    const res = await addProductTag(url);
    busy(false);
    if (res === true) showNotice("productLinkNoticeProduct", "ok");
    else if (res === "dialog") showNotice("productLinkErrDialog", "error");
    else showNotice("productLinkErrTab", "error");
  }

  // One-click: fill the main Link field AND add the product tag in sequence.
  async function onPlinkAll() {
    clearNotice();
    const url = getPlinkValue();
    if (!url) return showNotice("productLinkErrEmpty", "error");
    // A new product: the disclosure setting applies again.
    affiliateUserOff = false;
    busy(true);
    // Existing product tag -> ask (or follow the saved choice) BEFORE touching
    // the page, so "cancel" leaves everything as it was.
    const decision = await resolveTagConflict();
    if (decision === "cancel") { busy(false); return; }
    const okLink = await fillMainLink(url);
    const res = await addProductTag(url);
    busy(false);
    if (okLink && res === true) return showNotice("productLinkNoticeFilledAll", "ok");
    if (res === "dialog") return showNotice("productLinkErrDialog", "error");
    if (res === "input") return showNotice("productLinkErrTab", "error");
    return showNotice("productLinkErrLinkField", "error");
  }

  // ---------- auto-fill the product link (Settings → opt-in) ----------
  // "链接一粘进面板就自动填入": a link landing in the product-link box runs the
  // very same flow as the 一键填入链接 button, no click needed. Off by default.
  const PLINK_AUTO_DELAY = 900; // let a paste settle before acting
  let plinkAutoTimer = 0;
  let plinkAutoDone = ""; // the value already auto-filled — never runs twice

  /** Anything that reads like a link (a half-typed word must not trigger it). */
  function looksLikeLink(value) {
    const v = (value || "").trim();
    if (!v || /\s/.test(v)) return false;
    return /^(https?:\/\/|www\.)\S+$/i.test(v) || /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(v);
  }

  function cancelAutoFillLink() {
    clearTimeout(plinkAutoTimer);
    plinkAutoTimer = 0;
  }

  function scheduleAutoFillLink(delay) {
    if (!state.autoFillLink) return;
    cancelAutoFillLink();
    plinkAutoTimer = setTimeout(runAutoFillLink, delay == null ? PLINK_AUTO_DELAY : delay);
  }

  async function runAutoFillLink() {
    plinkAutoTimer = 0;
    if (!state.autoFillLink || !state.productLinkEnabled) return;
    const url = getPlinkValue();
    if (!looksLikeLink(url) || url === plinkAutoDone) return;
    if (els.plinkAll && els.plinkAll.disabled) {
      // Another action is running (generation, a fill…): try again in a moment.
      scheduleAutoFillLink(1500);
      return;
    }
    plinkAutoDone = url;
    console.debug("[PinMate] auto-filling product link:", url);
    await onPlinkAll();
  }

  async function onLang(lang) {
    // Apply language immediately; persistence is best-effort and must NOT
    // block the UI (a failed chrome.storage call would throw and make the
    // language buttons appear "dead").
    setLang(lang);
    try {
      await Storage.setConfig({ lang });
    } catch (e) {
      console.warn("[PinMate] failed to persist language:", e);
    }
    applyAll();
  }

  /**
   * Expand / collapse the panel. Manual toggling is intentionally NOT persisted:
   * the state at page load is owned by the "Panel default state" setting
   * (`panelDefaultCollapsed`), so a fold/unfold during a session never becomes
   * the next page's initial state.
   */
  function togglePanel(show) {
    const collapsed = typeof show === "boolean" ? !show : panel.classList.contains("pm-collapsed");
    panel.classList.toggle("pm-collapsed", collapsed);
    syncCollapseButton(collapsed);
  }

  /**
   * Collapsed state shows "+" and offers to EXPAND the panel;
   * expanded state shows "−" and offers to COLLAPSE it (the panel folds into a
   * slim strip — it is never fully dismissed, so the wording is expand/collapse).
   * Icon swapping is done in CSS; we only keep the accessible labels in sync.
   */
  function syncCollapseButton(collapsed) {
    const btn = panel && panel.querySelector("#pm-close");
    if (!btn) return;
    const label = t(collapsed ? "openPanel" : "closePanel");
    btn.setAttribute("aria-label", label);
    btn.setAttribute("data-tip", label);
  }

  // ---------- drag ----------
  let didDrag = false;
  function enableDrag(handle, target) {
    let sx, sy, sl, st, dragging = false, moved = false;
    handle.addEventListener("mousedown", (e) => {
      if (e.target.closest(".pm-close")) return;
      dragging = true; moved = false;
      const rect = target.getBoundingClientRect();
      sl = rect.left; st = rect.top; sx = e.clientX; sy = e.clientY;
      target.style.left = sl + "px";
      target.style.top = st + "px";
      target.style.right = "auto";
      document.body.style.userSelect = "none";
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
      let nl = sl + dx;
      let nt = st + dy;
      const maxL = window.innerWidth - target.offsetWidth - 4;
      const maxT = window.innerHeight - target.offsetHeight - 4;
      nl = Math.max(4, Math.min(nl, maxL));
      nt = Math.max(4, Math.min(nt, maxT));
      target.style.left = nl + "px";
      target.style.top = nt + "px";
    });
    window.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      didDrag = moved;
      document.body.style.userSelect = "";
      setTimeout(() => { didDrag = false; }, 0);
    });
  }

  // ---------- build UI ----------
  function build() {
    root = document.createElement("div");
    root.id = "pinmate-root";

    // panel — shown by default; user can collapse to a compact strip
    panel = document.createElement("div");
    panel.id = "pinmate-panel";
    panel.innerHTML = `
      <div class="pm-header" id="pm-header">
        <div class="pm-brand">
          <span class="pm-brand-name" data-i18n="panelName">PinMate</span>
        </div>
        <div class="pm-head-right">
          <span class="pm-status off" id="pm-status">
            <span class="pm-dot"></span><span id="pm-status-text" data-i18n="aiNotConfigured"></span><span id="pm-key-tag" class="pm-key-tag" style="display:none;"></span>
          </span>
          <button class="pm-close" id="pm-close" type="button" data-tip-pos="left">
            <svg class="pm-icon pm-icon-minus" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
              <path d="M2 7h10" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
            </svg>
            <svg class="pm-icon pm-icon-plus" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
              <path d="M7 2v10M2 7h10" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
            </svg>
          </button>
        </div>
      </div>
      <div class="pm-body">
        <div class="pm-card" id="pm-plink-card" style="display:none;">
          <div class="pm-card-head">
            <span class="pm-card-title" data-i18n="productLinkSection"></span>
          </div>
          <div class="pm-input-wrap">
            <input class="pm-input" id="pm-plink-input" type="text"
                   data-i18n-ph="productLinkPlaceholder" placeholder="Paste product link…"
                   autocomplete="off" spellcheck="false" />
            <button class="pm-input-clear" id="pm-plink-clear" type="button"
                    data-i18n-tip="clear" data-tip="Clear" aria-label="Clear">
              <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
              </svg>
            </button>
          </div>
          <div class="pm-insert-row" style="display:flex; margin-top:8px;">
            <button class="pm-btn pm-btn-primary pm-btn-block" id="pm-plink-all" data-i18n="productLinkFillAll"></button>
          </div>
          <div class="pm-insert-row" style="display:flex; gap:10px; margin-top:10px;">
            <button class="pm-btn pm-btn-subtle pm-btn-flex" id="pm-plink-fill" data-i18n="productLinkFill"></button>
            <button class="pm-btn pm-btn-subtle pm-btn-flex" id="pm-plink-product" data-i18n="productLinkAddProduct"></button>
          </div>
        </div>

        <div class="pm-actions">
          <button class="pm-btn pm-btn-primary pm-btn-block" id="pm-generate" data-i18n="oneClickGenerate"></button>
        </div>

        <div class="pm-notice" id="pm-notice"></div>

        <div class="pm-card" id="pm-title-card" style="display:none;">
          <div class="pm-card-head">
            <span class="pm-card-title" data-i18n="titleCard"></span>
            <span class="pm-card-acts">
              <button class="pm-btn pm-btn-icon" data-regen="title" data-i18n-tip="regenTitle" data-tip="${t("regenTitle")}" aria-label="${t("regenTitle")}">↻</button>
              <button class="pm-btn pm-btn-mini" data-copy="title" data-i18n="copy"></button>
            </span>
          </div>
          <div class="pm-card-body" id="pm-title-body"></div>
          <div class="pm-insert-row" id="pm-title-insert" style="display:flex; margin-top:8px;">
            <button class="pm-btn pm-btn-outline pm-btn-block" id="pm-insert-title" data-i18n="insertToPinterest"></button>
          </div>
        </div>

        <div class="pm-card" id="pm-desc-card" style="display:none;">
          <div class="pm-card-head">
            <span class="pm-card-title" data-i18n="descriptionCard"></span>
            <span class="pm-card-acts">
              <button class="pm-btn pm-btn-icon" data-regen="description" data-i18n-tip="regenDescription" data-tip="${t("regenDescription")}" aria-label="${t("regenDescription")}">↻</button>
              <button class="pm-btn pm-btn-mini" data-copy="desc" data-i18n="copy"></button>
            </span>
          </div>
          <div class="pm-card-body" id="pm-desc-body"></div>
          <div class="pm-insert-row" id="pm-desc-insert" style="display:flex; margin-top:8px;">
            <button class="pm-btn pm-btn-outline pm-btn-block" id="pm-insert-desc" data-i18n="insertToPinterest"></button>
          </div>
        </div>

        <div class="pm-card" id="pm-keywords-card" style="display:none;">
          <div class="pm-card-head">
            <span class="pm-card-title" data-i18n="keywordsCard"></span>
            <span class="pm-card-acts">
              <button class="pm-btn pm-btn-icon" data-regen="keywords" data-i18n-tip="regenKeywords" data-tip="${t("regenKeywords")}" aria-label="${t("regenKeywords")}">↻</button>
              <button class="pm-btn pm-btn-mini" data-copy="keywords" data-i18n="copyAll"></button>
            </span>
          </div>
          <div class="pm-chips" id="pm-keywords-list"></div>
          <div class="pm-insert-row" id="pm-keywords-insert" style="display:flex; margin-top:8px;">
            <button class="pm-btn pm-btn-outline pm-btn-block" id="pm-insert-tags" data-i18n="insertToPinterest"></button>
          </div>
        </div>

        <div class="pm-card" id="pm-alt-card" style="display:none;">
          <div class="pm-card-head">
            <span class="pm-card-title" data-i18n="altTextCard"></span>
            <span class="pm-card-acts">
              <button class="pm-btn pm-btn-icon" data-regen="altText" data-i18n-tip="regenAltText" data-tip="${t("regenAltText")}" aria-label="${t("regenAltText")}">↻</button>
              <button class="pm-btn pm-btn-mini" data-copy="alt" data-i18n="copy"></button>
            </span>
          </div>
          <div class="pm-card-body" id="pm-alt-body"></div>
          <div class="pm-insert-row" id="pm-alt-insert" style="display:flex; margin-top:8px;">
            <button class="pm-btn pm-btn-outline pm-btn-block" id="pm-insert-alt" data-i18n="insertToPinterest"></button>
          </div>
        </div>

        <div class="pm-insert-row" id="pm-insert-row" style="display:none;">
          <button class="pm-btn pm-btn-primary pm-btn-flex" id="pm-insert-all" data-i18n="insertAll"></button>
          <button class="pm-btn pm-btn-ghost" id="pm-clear" data-i18n="clear"></button>
        </div>

        <div class="pm-placeholder" id="pm-placeholder" data-i18n="resultPlaceholder"></div>
      </div>
      <div class="pm-credits" id="pm-credits" style="display:none;">
        <span id="pm-credits-text"></span>
        <button type="button" id="pm-buy" data-i18n="buyCredits"></button>
      </div>
      <div class="pm-footer">
        <button class="pm-btn pm-btn-ghost" id="pm-settings" data-i18n="settings"></button>
        <div class="pm-lang">
          <button class="pm-lang-btn" data-lang="en">EN</button>
          <button class="pm-lang-btn" data-lang="zh">中文</button>
        </div>
      </div>
    `;

    root.appendChild(panel);
    document.body.appendChild(root);

    els = {
      status: panel.querySelector("#pm-status"),
      statusText: panel.querySelector("#pm-status-text"),
      btnGenerate: panel.querySelector("#pm-generate"),
      btnInsert: panel.querySelector("#pm-insert-all"),
      btnInsertTitle: panel.querySelector("#pm-insert-title"),
      btnInsertDesc: panel.querySelector("#pm-insert-desc"),
      btnClear: panel.querySelector("#pm-clear"),
      insertRow: panel.querySelector("#pm-insert-row"),
      notice: panel.querySelector("#pm-notice"),
      titleCard: panel.querySelector("#pm-title-card"),
      titleBody: panel.querySelector("#pm-title-body"),
      descCard: panel.querySelector("#pm-desc-card"),
      descBody: panel.querySelector("#pm-desc-body"),
      keywordsCard: panel.querySelector("#pm-keywords-card"),
      keywordsList: panel.querySelector("#pm-keywords-list"),
      btnInsertTags: panel.querySelector("#pm-insert-tags"),
      altCard: panel.querySelector("#pm-alt-card"),
      altBody: panel.querySelector("#pm-alt-body"),
      btnInsertAlt: panel.querySelector("#pm-insert-alt"),
      placeholder: panel.querySelector("#pm-placeholder"),
      langBtns: panel.querySelectorAll(".pm-lang-btn"),
      pmKeyTag: panel.querySelector("#pm-key-tag"),
      plinkCard: panel.querySelector("#pm-plink-card"),
      plinkInput: panel.querySelector("#pm-plink-input"),
      plinkClear: panel.querySelector("#pm-plink-clear"),
      plinkAll: panel.querySelector("#pm-plink-all"),
      plinkFill: panel.querySelector("#pm-plink-fill"),
      plinkProduct: panel.querySelector("#pm-plink-product"),
      creditsBar: panel.querySelector("#pm-credits"),
      creditsText: panel.querySelector("#pm-credits-text"),
      buyCredits: panel.querySelector("#pm-buy")
    };

    // Hosted balance — the SAME single number Settings shows. Refresh after
    // every generation (see onGenerate) and on a short poll so a purchase in
    // another tab shows up without reloading Pinterest.
    const HOSTED_STORE = "https://pinmate-store.pages.dev/";
    async function refreshHostedCredits() {
      try {
        const p = await new Promise((resolve) =>
          chrome.runtime.sendMessage({ type: "PINMATE_GET_PROVIDER" }, resolve));
        if (!p || p.provider !== "hosted") {
          if (els.creditsBar) els.creditsBar.style.display = "none";
          return;
        }
        const id = await new Promise((resolve) =>
          chrome.runtime.sendMessage({ type: "PINMATE_HOSTED_IDENTITY" }, resolve));
        if (!id || !id.ok) return;
        const qs = new URLSearchParams();
        if (id.email) qs.set("email", id.email);
        if (id.device) qs.set("device", id.device);
        const r = await fetch(HOSTED_STORE + "api/credits?" + qs.toString(),
          { cache: "no-store", signal: AbortSignal.timeout(8000) });
        const d = await r.json();
        if (!d.ok) return;
        const n = Number(d.available != null ? d.available : d.total || 0);
        applyHostedCredits(n);
      } catch (_) {}
    }
    function applyHostedCredits(n) {
      if (!els.creditsBar) return;
      els.creditsBar.style.display = "flex";
      els.creditsText.textContent = t("creditsLeft").replace("{n}", String(n));
    }
    if (els.buyCredits) {
      els.buyCredits.addEventListener("click", () =>
        window.open(HOSTED_STORE + "?lang=" + (CURRENT_LANG === "zh" ? "zh" : "en"),
          "_blank", "noopener"));
    }
    void refreshHostedCredits();
    setInterval(() => { void refreshHostedCredits(); }, 5000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) void refreshHostedCredits();
    });
    // onGenerate() lives outside build(): it publishes the fresh balance here.
    document.addEventListener("pinmate:credits", (e) => {
      const n = e && e.detail && e.detail.credits;
      if (typeof n === "number") applyHostedCredits(n);
    });
    document.addEventListener("pinmate:credits-refresh", () => {
      void refreshHostedCredits();
    });

    // events
    els.btnGenerate.addEventListener("click", onGenerate);
    els.btnInsert.addEventListener("click", onInsert);
    els.btnInsertTitle.addEventListener("click", onInsertTitle);
    els.btnInsertDesc.addEventListener("click", onInsertDesc);
    els.btnInsertTags.addEventListener("click", onInsertTags);
    els.btnInsertAlt.addEventListener("click", onInsertAlt);
    els.btnClear.addEventListener("click", onClear);
    els.plinkAll.addEventListener("click", onPlinkAll);
    els.plinkFill.addEventListener("click", onPlinkFill);
    els.plinkProduct.addEventListener("click", onPlinkProduct);
    // Clear-× inside the product-link input: only visible when it has text.
    // A link landing here (paste / typing) may also trigger the opt-in auto-fill.
    els.plinkInput.addEventListener("input", () => {
      updatePlinkClear();
      if (looksLikeLink(getPlinkValue())) scheduleAutoFillLink();
      else cancelAutoFillLink();
    });
    // Enter in the product-link input = "一键填入链接" (fill link + add product tag).
    // Ignore IME composition Enter (Chinese/Japanese input) so committing the
    // candidate word doesn't fire the action; keyCode 229 covers browsers that
    // don't report isComposing consistently.
    els.plinkInput.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      e.stopPropagation();
      if (els.plinkAll.disabled) return; // an action is already running
      onPlinkAll();
    });
    els.plinkClear.addEventListener("click", () => {
      cancelAutoFillLink(); // the box is empty now; nothing should fire
      els.plinkInput.value = "";
      updatePlinkClear();
      els.plinkInput.focus();
    });
    panel.querySelector("#pm-close").addEventListener("click", (e) => {
      e.stopPropagation();
      const collapsed = panel.classList.contains("pm-collapsed");
      togglePanel(collapsed); // if folded, expand; if expanded, fold
    });
    // Click header (when folded) to expand
    panel.querySelector("#pm-header").addEventListener("click", (e) => {
      if (e.target.closest(".pm-close")) return;
      if (didDrag) return;
      if (panel.classList.contains("pm-collapsed")) togglePanel(true);
    });
    panel.querySelector("#pm-settings").addEventListener("click", () =>
      chrome.runtime.sendMessage({ type: "PINMATE_OPEN_SETTINGS" }));
    panel.querySelectorAll("[data-copy]").forEach((btn) =>
      btn.addEventListener("click", () => onCopy(btn.dataset.copy, btn)));
    panel.querySelectorAll("[data-regen]").forEach((btn) =>
      btn.addEventListener("click", () => onRegenerate(btn.dataset.regen, btn)));
    els.langBtns.forEach((b) => b.addEventListener("click", () => onLang(b.dataset.lang)));

    enableDrag(panel.querySelector("#pm-header"), panel);
  }

  // ---------- panel visibility by injection scope ----------
  // Determines whether the panel should show on the CURRENT URL/DOM.
  // mode "full"      -> always show (default, matches current stable behavior)
  // mode "createOnly"-> only on Pinterest Create Pin pages (create panel context)
  //   We combine URL signal + DOM signal so it works even when Pinterest's SPA
  //   URL lacks the expected path segment (e.g. query-only or no trailing slash).
  function isCreatePinContext() {
    const href = location.href.toLowerCase();
    // Only the dedicated Create Pin routes (with or without trailing slash),
    // NOT pin detail pages (/pin/<id>/) which also contain title/description fields.
    const urlHit = /(^|\.)pinterest\.com\/pin-creation-tool(\/|$)|(^|\.)pinterest\.com\/pin-builder(\/|$)|(^|\.)pinterest\.com\/create-pin(\/|$)/.test(href);
    if (urlHit) return true;
    // DOM signal: only the specific Create Pin draft containers, NOT generic
    // title/description fields that also exist on pin detail pages.
    const domHit = !!(
      document.querySelector('[data-test-id="pin-draft-image"]') ||
      document.querySelector('[data-test-id="pin-builder-draft-image"]') ||
      document.querySelector('[data-test-id="pin-draft-description"]') ||
      document.querySelector('[data-test-id="pin-builder-description"]') ||
      document.querySelector('[data-test-id="imageUploader"]')
    );
    return domHit;
  }

  function updatePanelVisibility() {
    if (!root) return;
    const mode = (state.injectMode || "full");
    const show = mode === "full" || isCreatePinContext();
    root.style.display = show ? "" : "none";
  }

  // ---------- auto-reset when the image changes ----------
  // Detecting "the form has an image / has no image" is subtler than it looks.
  // F12 on Create Pin (2026-09-19):
  //   FILLED: <div data-test-id="storyboard-thumbnail"> … <div role="img"
  //           aria-label="Image uploaded for Pin creation" style="background-image:
  //           url(blob:https://www.pinterest.com/…)">      <- NOT an <img> tag
  //   EMPTY : <div data-test-id="storyboard-draft-upload-container"> with the
  //           "Upload your media" text + <input id="storyboard-upload-input">
  // So: the preview is a background-image div, and the empty state has an
  // explicit marker of its own — use both instead of guessing from missing tags.
  const DraftMediaContainers = [
    '[data-test-id="storyboard-thumbnail"]',
    '[data-test-id="pin-draft-image"]',
    '[data-test-id="pin-builder-draft-image"]',
    '[data-test-id="storyboard-image"]',
    '[data-test-id="storyboard-selector-image"]',
    '[data-test-id="draggable-image"]',
    '[data-test-id="imageUploader"]',
    '[data-test-id="uploaded-image"]'
  ].join(", ");
  const DraftEmptyStateSels = [
    '[data-test-id="storyboard-draft-upload-container"]',
    '[data-test-id="storyboard-upload-input"]',
    '#storyboard-upload-input',
    '#upload-button-explanation'
  ].join(", ");
  // Only a media element of preview scale may be adopted as "the draft image":
  // the preview measures ~375x457 ≈ 171k px², while a "Pin drafts" thumbnail —
  // even in a wide sidebar — stays well under this. Anything smaller is treated
  // as "no preview on screen (yet)" and the panel is left alone.
  const PREVIEW_MIN_AREA = 45000; // ~212x212
  // Containers of the "Pin drafts" list: its thumbnails are never the draft.
  const DRAFTS_LIST_RE = /(pin)?drafts?[-_](list|sidebar|item|card|tile)|sidebar|aside/i;

  // Read an image URL out of a CSS background-image (how the draft preview is rendered).
  function backgroundUrlOf(el) {
    try {
      const m = (getComputedStyle(el).backgroundImage || "").match(/url\(["']?(.*?)["']?\)/);
      return m && m[1] && m[1] !== "none" ? m[1] : "";
    } catch (_) {
      return "";
    }
  }

  // Pinterest serves one image at several sizes (/236x/, /originals/, …).
  // Collapse those so a size swap is not mistaken for a different image.
  function normalizeImageUrl(url) {
    if (!url || /^(blob:|data:)/i.test(url)) return url || "";
    try {
      const u = new URL(url, location.href);
      u.search = "";
      u.hash = "";
      u.pathname = u.pathname
        .replace(/\/(?:\d+x\d*|originals|videos)\//g, "/")
        .replace(/_\d+x(?=\.[a-z0-9]+$)/i, ""); // …_474x.jpg -> ….jpg
      return u.href;
    } catch (_) {
      return url;
    }
  }

  /** URL of a media element: <img src> (attribute, not currentSrc) or a background-image. */
  function mediaUrlOf(el) {
    const raw = el.tagName === "IMG"
      ? el.getAttribute("src") || srcOf(el)
      : backgroundUrlOf(el);
    const url = normalizeImageUrl(raw);
    return url && !url.startsWith("data:image/gif") ? url : "";
  }

  /** Is this media part of the "Pin drafts" sidebar rather than the builder? */
  function inDraftsList(el) {
    let node = el;
    for (let depth = 0; node && node !== document.body && depth < 8; depth++, node = node.parentElement) {
      const marker = (node.getAttribute && (node.getAttribute("data-test-id") || node.id)) || "";
      if (marker && DRAFTS_LIST_RE.test(marker)) return true;
    }
    return false;
  }

  /**
   * Largest media found inside one of `sel`'s matches: { url, area } or null.
   * `scopeEl` restricts the search to one container; `filter` may veto elements.
   */
  function largestMediaIn(sel, scopeEl, filter) {
    const inPanel = (el) => !!(root && root.contains(el));
    const containers = scopeEl
      ? Array.from(scopeEl.querySelectorAll(sel))
      : querySelectorAllDeep(sel);
    if (scopeEl && scopeEl.matches && scopeEl.matches(sel)) containers.push(scopeEl);
    let best = null;
    for (const node of containers) {
      if (inPanel(node)) continue;
      const cands = [node, ...node.querySelectorAll('[role="img"], [role="image"], img')];
      for (const el of cands) {
        if (inPanel(el)) continue;
        if (filter && !filter(el)) continue;
        const r = el.getBoundingClientRect();
        const area = r.width * r.height;
        if (best && area <= best.area) continue;
        const url = mediaUrlOf(el);
        if (!url) continue;
        best = { url: url, area: area };
      }
    }
    return best;
  }

  /** True when Pinterest is showing its "Upload your media" drop box (= no image). */
  function hasEmptyUploadState() {
    const el = document.querySelector(DraftEmptyStateSels) || querySelectorDeep(DraftEmptyStateSels);
    if (!el || (root && root.contains(el))) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1; // visible marker only, not a hidden helper
  }

  /**
   * The Create-Pin builder column: the smallest ancestor of the form fields that
   * already holds a large image. Scoping the media search to it is what keeps the
   * "Pin drafts" sidebar out of the picture — while the draft preview was still
   * loading, the sidebar's thumbnail used to be adopted as "the draft image" and
   * the panel was wiped the moment the real preview finally appeared.
   */
  function builderMediaRoot() {
    const anchor = document.querySelector('#storyboard-selector-title')
      || document.querySelector('[data-test-id="pin-draft-description"]')
      || document.querySelector('input[id*="title" i], textarea[id*="description" i]');
    if (!anchor || (root && root.contains(anchor))) return null;
    const hasBigMedia = (node) => {
      for (const el of node.querySelectorAll('[role="img"], [role="image"], img')) {
        if (root && root.contains(el)) continue;
        if (inDraftsList(el)) continue;
        const r = el.getBoundingClientRect();
        // Preview scale only: a draft-list thumbnail must never widen the scope
        // up to a page-level container (which would swallow the sidebar).
        if (r.width * r.height >= PREVIEW_MIN_AREA) return true;
      }
      return false;
    };
    let node = anchor;
    for (let depth = 0; node && node !== document.body && depth < 10; depth++, node = node.parentElement) {
      if (hasBigMedia(node)) return node;
    }
    return null; // no builder preview on screen (yet) -> stay undecided
  }

  /**
   * Identity of the image in the Create Pin form:
   *   { id: "url",  scoped: true }  -> that image is loaded (from the builder area)
   *   { id: null,   scoped: true }  -> Pinterest shows its "Upload your media" box
   *   { id: undefined, scoped: false } -> undecided: the builder preview is not
   *                                      there yet (a draft still loading) or the
   *                                      layout is unknown.
   * Only builder-scoped answers may ever drive the auto-clear — the sidebar, the
   * panel and any other image on the page are ignored by construction.
   */
  function currentDraftImage() {
    const empty = hasEmptyUploadState();
    const skip = (el) => !inDraftsList(el);
    // 1) The preview containers documented from a live Create Pin form.
    const documented = largestMediaIn(DraftMediaContainers, null, skip);
    if (documented && documented.area >= PREVIEW_MIN_AREA) {
      return { id: documented.url, scoped: true };
    }
    // 2) Anything else must sit inside the builder column AND be preview-sized.
    const scope = builderMediaRoot();
    if (scope) {
      const media = largestMediaIn(DraftMediaContainers, scope, skip)
        || largestMediaIn('[role="img"], [role="image"], img', scope, skip);
      if (media && media.area >= PREVIEW_MIN_AREA) return { id: media.url, scoped: true };
    }
    // Explicit empty state = the form holds no image (✕ delete, just published).
    if (empty) return { id: null, scoped: true };
    // Preview not there yet (a draft still loading) or unknown layout: undecided,
    // so a preview that shows up late can never wipe the panel.
    return { id: undefined, scoped: false };
  }

  // Confirmed identity + the raw observations behind it. A change must be seen
  // three times in a row (≈3s at the 1s poll) before it counts, so transient
  // re-renders — cropping, React remounts, opening the drafts list — cannot wipe
  // the panel.
  let draftImage = null; // { id, scoped } of the last confirmed state
  let draftHistory = [];
  let draftRebaseline = false; // set after the Settings toggle flips

  /**
   * Filling the form makes Pinterest re-render the draft preview, which can
   * detach it for a moment or swap its URL (a finished upload replaces a blob:
   * with a CDN url). None of that is a new picture, so the watcher stays quiet
   * for a while after every action of ours — reported 2026-10-10: the panel was
   * cleared right after 全部填入.
   */
  let draftQuietUntil = 0;
  /** Silence the watcher for `ms` from now. The longest case wins (see busy()). */
  function quietDraftWatch(ms) {
    const until = Date.now() + ms;
    if (until > draftQuietUntil) draftQuietUntil = until;
  }

  /** blob: (a local upload) vs a served url — the same picture, different stage. */
  function isLocalUpload(id) {
    return typeof id === "string" && /^blob:/i.test(id);
  }

  function watchDraftImage() {
    if (!state.autoClearPanel) return; // switched off in Settings
    if (!root || root.style.display === "none") return; // panel not in use
    if (document.visibilityState === "hidden") return;  // background tab
    if (els.btnGenerate && els.btnGenerate.disabled) return; // action in flight
    if (Date.now() < draftQuietUntil) { draftHistory = []; return; } // our own doing

    const now = currentDraftImage();
    const id = now.id;
    if (draftHistory[draftHistory.length - 1] !== id) {
      // console.log (not debug) on purpose: DevTools hides Verbose logs by
      // default, and this line is the fastest way to see what the panel thinks
      // the form currently holds.
      console.log("[PinMate] draft image observed -> " +
        (id === undefined ? "undecided (builder preview not on screen)"
          : id === null ? "no image" : id.slice(0, 80)) +
        " (empty-marker: " + hasEmptyUploadState() + ")");
    }
    draftHistory.push(id);
    if (draftHistory.length > 3) draftHistory.shift();
    if (draftHistory.length < 3 || !draftHistory.every((v) => v === id)) return; // unstable
    draftHistory = [];
    // The builder preview has not rendered yet (a draft still loading) or the
    // layout is unknown: adopt nothing, never wipe on a guess.
    if (!now.scoped) return;
    if (draftRebaseline) { // just re-enabled in Settings: adopt, never wipe
      draftRebaseline = false;
      draftImage = now;
      return;
    }
    const prev = draftImage;
    draftImage = now;
    // A newly seen/added image is exactly the moment Pinterest enables the
    // "Publish at a later date" switch. Re-open its eligibility window (only
    // while we never managed to switch it on — a deliberate OFF stays off).
    if (!scheduleDone) {
      scheduleStartedAt = 0;
      scheduleDisabledLogged = false;
      scheduleSearchedLogged = false;
      void applyScheduleLater();
    }
    // Only a change BETWEEN two confirmed, builder-scoped states counts. In
    // particular "nothing seen yet" (prev === null) is an adoption: a preview
    // that appears late must never wipe a reply that was generated meanwhile.
    if (!prev || !prev.scoped || prev.id === id) return;
    // An upload that finished swaps blob: for a served url of the SAME picture:
    // adopt the new identity instead of treating it as a replacement.
    if (prev.id !== null && id !== null && isLocalUpload(prev.id) !== isLocalUpload(id)) {
      console.log("[PinMate] draft image identity upgraded (upload finished) -> " + id.slice(0, 80));
      return;
    }
    // A real image change means the form now holds a different Pin — the
    // Publish-later switch must be handled again for it.
    resetScheduleForNewPin("image changed");
    console.log("[PinMate] draft image changed -> " +
      (id === null ? "no image" : id.slice(0, 80)) +
      " (panel had content: " + panelHasContent() + ")");
    if (!panelHasContent()) return; // nothing to wipe -> stay quiet
    // "no image" (deleted / just published) reads differently from "new image".
    resetPanel(id === null ? "panelNoImage" : "panelAutoCleared");
  }

  // ---------- init ----------
  async function doInit() {
    try {
      build();
      const cfg = await Storage.getConfig();
      const lang = resolveInitialLang(cfg.lang);
      setLang(lang);
      // Persist auto-detected language
      if (!cfg.lang) await Storage.setConfig({ lang });
      state.generationLang = cfg.generationLang || "en";
      state.injectMode = cfg.injectMode || "full";
      state.productLinkEnabled = !!(cfg.productLinkEnabled);
      // Default ON — only an explicit `false` in storage disables auto-clear.
      state.autoClearPanel = cfg.autoClearPanel !== false;
      // Panel state on page load comes from the "Panel default state" setting
      // (default = expanded).
      state.panelDefaultCollapsed = cfg.panelDefaultCollapsed === true;
      state.autoFill = !!cfg.autoFill;
      state.autoFillLink = !!cfg.autoFillLink;
      state.fillMode = cfg.fillMode === "append" ? "append" : "replace";
      state.tagConflictMode = (cfg.tagConflictMode === "replace" || cfg.tagConflictMode === "add")
        ? cfg.tagConflictMode : "ask";
      state.affiliateDisclosure = !!cfg.affiliateDisclosure;
      state.scheduleLater = !!cfg.scheduleLater;
      const res = await ask({ type: "PINMATE_HASKEY" });
      state.hasKey = !!(res && res.hasKey);
      togglePanel(!state.panelDefaultCollapsed);
      applyAll();
      // Apply injection-scope visibility immediately
      updatePanelVisibility();
      // Show / hide the product-link card per setting
      updatePlinkCard();
      updatePlinkClear();
      // Console troubleshooting hook (see installSelfTest) + build marker.
      installSelfTest();
      // "Every Pin defaults to on": watch for the user's own clicks on the switch.
      installScheduleUserGuard();
      // Affiliate disclosure: a manual OFF must stick for this product.
      installAffiliateUserGuard();

      // Live-update visibility when settings change (no page refresh needed).
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener((changes, area) => {
          if (area === "local" && changes.pinmate_config) {
            const next = changes.pinmate_config.newValue || {};
            if (next.injectMode && next.injectMode !== state.injectMode) {
              state.injectMode = next.injectMode;
              updatePanelVisibility();
            }
            if (typeof next.productLinkEnabled === "boolean" && next.productLinkEnabled !== state.productLinkEnabled) {
              state.productLinkEnabled = next.productLinkEnabled;
              updatePlinkCard();
            }
            // Auto-fill-link: turning it on with a link already in the box runs
            // the flow right away; turning it off cancels a pending run.
            if (typeof next.autoFillLink === "boolean" && next.autoFillLink !== state.autoFillLink) {
              state.autoFillLink = next.autoFillLink;
              if (state.autoFillLink) scheduleAutoFillLink(300);
              else cancelAutoFillLink();
            }
            // Affiliate disclosure: applies to the next product tag right away.
            if (typeof next.affiliateDisclosure === "boolean") {
              state.affiliateDisclosure = next.affiliateDisclosure;
            }
            // Publish at a later date: switching it on now runs immediately (a
            // fresh budget, so it is not limited by earlier failed attempts);
            // switching it off leaves the switch exactly as the user set it.
            if (typeof next.scheduleLater === "boolean" && next.scheduleLater !== state.scheduleLater) {
              state.scheduleLater = next.scheduleLater;
              if (state.scheduleLater) {
                scheduleDone = false;
                scheduleTries = 0;
                void applyScheduleLater();
              }
            }
            // Auto-clear can be switched off in Settings without a page reload.
            if (typeof next.autoClearPanel === "boolean" && next.autoClearPanel !== state.autoClearPanel) {
              state.autoClearPanel = next.autoClearPanel;
              // Re-baseline: enabling it must not wipe the panel the user is
              // working on right now — the next image change is what counts.
              draftHistory = [];
              draftRebaseline = true;
            }
            // Default panel state: reflect the pick right away so the panel
            // already looks the way the next page load will.
            if (typeof next.panelDefaultCollapsed === "boolean" && next.panelDefaultCollapsed !== state.panelDefaultCollapsed) {
              state.panelDefaultCollapsed = next.panelDefaultCollapsed;
              togglePanel(!next.panelDefaultCollapsed);
            }
            // Auto-fill after generate can be switched on/off without a reload.
            if (typeof next.autoFill === "boolean" && next.autoFill !== state.autoFill) {
              state.autoFill = next.autoFill;
            }
            // Fill mode applies to the very next fill — no page reload needed.
            if (typeof next.fillMode === "string" && next.fillMode !== state.fillMode) {
              state.fillMode = next.fillMode === "append" ? "append" : "replace";
            }
            if (typeof next.tagConflictMode === "string" && next.tagConflictMode !== state.tagConflictMode) {
              state.tagConflictMode = (next.tagConflictMode === "replace" || next.tagConflictMode === "add")
                ? next.tagConflictMode : "ask";
            }
          }
        });
      }

      // Re-evaluate on SPA route changes (Pinterest uses pushState, no reload).
      let lastHref = location.href;
      const recheck = () => {
        if (location.href !== lastHref) {
          lastHref = location.href;
          // SPA navigation to another Pin / another step: treat it as a new Pin.
          resetScheduleForNewPin("url changed");
          if (state.autoClearPanel) {
            // New pin page: wipe the panel so the previous pin's content and
            // product link never bleed into the next one.
            if (panelHasContent()) resetPanel();
          } else if (els.plinkInput) {
            // Auto-clear off: still drop the per-image product link (it can never
            // belong to the next image), but leave the generated content alone.
            els.plinkInput.value = "";
            updatePlinkClear();
          }
        }
        updatePanelVisibility();
        watchDraftImage();
        // Belt and braces for the affiliate disclosure: the Product Tags dialog
        // can be opened by hand or left open while Pinterest re-renders it, so
        // (re)start the watcher whenever an unticked switch is on screen — but
        // never against the user's own OFF, and reset that intent once the
        // dialog is gone (a fresh open is a fresh session).
        if (state.affiliateDisclosure && !affiliateWatchTimer) {
          const dlg = productTagsDialog();
          const box = findAffiliateBox(dlg);
          if (!dlg && !box) affiliateUserOff = false;
          else if (box && !pinterestSwitchOn(box) && !affiliateUserOff) watchAffiliateDisclosure();
        }
        // The create form renders late and re-renders often; the poll keeps an
        // eye on the Publish-later switch until it is on (or gives up).
        void applyScheduleLater();
      };
      window.addEventListener("popstate", recheck);
      window.addEventListener("hashchange", recheck);
      // Patch pushState/replaceState so SPA navigation triggers a recheck.
      const wrapNav = (orig) => function () {
        const r = orig.apply(this, arguments);
        recheck();
        return r;
      };
      history.pushState = wrapNav(history.pushState);
      history.replaceState = wrapNav(history.replaceState);
      // Lightweight DOM poll as a fallback for SPA + async form rendering.
      setInterval(recheck, 1000);
    } catch (e) {
      console.error("[PinMate] init error:", e && e.message ? e.message : e);
    }
  }

  if (document.body) doInit();
  else document.addEventListener("DOMContentLoaded", doInit);
})();
