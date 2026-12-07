// The extension's OpenAI-compatible client appends "/chat/completions" to the
// configured apiBase. Hosted mode uses apiBase = /api, so requests land here.
// Re-export the same handler as /api/generate.
export { onRequestPost, onRequestOptions } from '../generate.js';
