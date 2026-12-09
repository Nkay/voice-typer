const { fetchWithTimeout } = require("./mistral.js");

class LocalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "LocalError";
    this.code = code;
  }
}

// Sends one recording to the local CrispASR server (Cohere Transcribe 2 Nano).
// `server` is { url, apiKey } of the running server. No retry: the local model
// is only the fallback of the cloud models.
async function transcribe(wavBytes, opts = {}) {
  const { server, language = "auto", fetchImpl = fetch, timeoutMs = 30000 } = opts;
  if (!server) throw new LocalError("NOT_READY", "The local model is not running");

  const form = new FormData();
  form.append("file", new Blob([wavBytes], { type: "audio/wav" }), "audio.wav");
  form.append("response_format", "json");
  form.append("language", language && language !== "auto" ? language : "auto");
  let res;
  try {
    res = await fetchWithTimeout(
      `${server.url}/inference`,
      { method: "POST", headers: { Authorization: `Bearer ${server.apiKey}` }, body: form },
      { fetchImpl, timeoutMs }
    );
  } catch (err) {
    throw new LocalError(err && err.name === "AbortError" ? "TIMEOUT" : "NETWORK", `Local model: ${err.message}`);
  }
  if (!res.ok) throw new LocalError("HTTP", `Local model: HTTP ${res.status}`);

  let data;
  try {
    data = await res.json();
  } catch {
    throw new LocalError("BAD_RESPONSE", "Malformed response from the local model");
  }
  if (data && typeof data.text === "string") return data.text.trim();
  const segments = Array.isArray(data && data.segments) ? data.segments : [];
  return segments.map((s) => (s && typeof s.text === "string" ? s.text.trim() : "")).filter(Boolean).join(" ");
}

module.exports = { transcribe, LocalError };
