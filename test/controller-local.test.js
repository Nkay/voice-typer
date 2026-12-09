import { describe, it, expect } from "vitest";
import EventEmitter from "events";
import os from "os";
import fs from "fs";
import path from "path";
import { Controller } from "../src/main/controller.js";
import { createTimingHistory } from "../src/main/timingHistory.js";
import { TranscriberError } from "../src/shared/transcriber.js";

function wavOfMs(ms, sampleRate = 16000) {
  const samples = Math.round((ms / 1000) * sampleRate);
  return new Uint8Array(44 + samples * 2);
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

// Mistral and Google are the cloud models; the local model runs next to them.
// The test decides when each model answers and when a wait ends.
function harness(overrides = {}) {
  const hotkey = new EventEmitter();
  let wavCb = () => {};
  const recorder = {
    starts: [],
    start(opts) { this.starts.push(opts); },
    stop() {},
    onWav(cb) { wavCb = cb; },
    onChunk() {},
  };
  let nowMs = 0;
  const advance = (ms) => { nowMs += ms; };
  const mistral = deferred();
  const google = deferred();
  const local = deferred();
  const localCalls = [];
  const sessions = [];
  const typed = [];
  const waits = [];
  const notifications = [];
  const history = createTimingHistory({
    filePath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "voicetyper-cl-")), "timings.json"),
  });
  const config = {
    model: "voxtral-mini-transcribe-3",
    language: "de",
    summaryModel: "mistral-small-latest",
    summaryPrompt: "Be terse.",
    separator: "blank-line",
    transcriptionModels: ["mistral", "google"],
    primaryModel: "",
    mergeModel: "",
    microsoftEndpoint: "https://r.services.ai.azure.com",
    localFallback: true,
    ...overrides.config,
  };
  const controller = new Controller({
    hotkey,
    recorder,
    transcribe: () => mistral.promise,
    googleTranscribe: () => google.promise,
    microsoftTranscribe: () => new Promise(() => {}),
    summarize: async () => "sum",
    googleSummarize: async () => "google-summary",
    openMicrosoftStream: (opts) => {
      const finished = deferred();
      const session = {
        append() {},
        cancel() {},
        finish: () => finished.promise,
        fail: finished.reject,
        delta: (text) => opts.onDelta(text),
      };
      sessions.push(session);
      return session;
    },
    local: {
      ready: () => overrides.localReady !== false,
      transcribe: (bytes, opts) => {
        localCalls.push({ bytes, opts });
        return local.promise;
      },
    },
    typer: { type: async (t) => typed.push(t), typeParts: async (parts) => typed.push(parts) },
    tray: { setState() {} },
    getApiKey: () => "key",
    getGoogleApiKey: () => "google-key",
    getMicrosoftApiKey: () => "ms-key",
    getConfig: () => config,
    notify: (_title, body) => notifications.push(body),
    copyToClipboard: () => {},
    history,
    wait: (ms) => {
      const d = deferred();
      waits.push({ ms, end: d.resolve });
      return d.promise;
    },
    minDurationMs: 200,
    minHoldMs: 1000,
    now: () => nowMs,
    sampleRate: 16000,
  });
  controller.start();

  const dictate = async () => {
    hotkey.emit("record-start");
    advance(3000);
    hotkey.emit("record-stop", { mode: "transcript" });
    wavCb(wavOfMs(3000), recorder.starts.at(-1).id);
    await flush();
  };
  const models = () => Object.fromEntries(history.list()[0].models.map((m) => [m.label, m]));

  const fireWav = (ms) => wavCb(wavOfMs(ms), recorder.starts.at(-1).id);

  return {
    hotkey,
    history,
    mistral,
    google,
    local,
    localCalls,
    sessions,
    typed,
    waits,
    notifications,
    advance,
    dictate,
    fireWav,
    models,
  };
}

describe("Controller local fallback", () => {
  it("types the cloud text when it comes before the local text", async () => {
    const h = harness();
    await h.dictate();
    expect(h.localCalls).toHaveLength(1);
    expect(h.localCalls[0].opts).toEqual({ language: "de" });

    h.advance(700);
    h.google.resolve("cloud text");
    await flush();
    expect(h.typed).toEqual(["cloud text"]);

    h.local.resolve("local text");
    await flush();
    expect(h.models()["Nano (local)"]).toMatchObject({ status: "ok", typed: false });
    expect(h.history.list()[0].cloudWaitMs).toBeNull();
  });

  it("waits until 2 s after the start when the local model answers fast, then types the local text", async () => {
    const h = harness();
    await h.dictate();

    h.advance(600);
    h.local.resolve("local text");
    await flush();
    expect(h.typed).toEqual([]);
    expect(h.waits.map((w) => w.ms)).toEqual([1400]);

    h.advance(1400);
    h.waits[0].end();
    await flush();
    expect(h.typed).toEqual(["local text"]);
    expect(h.models()["Nano (local)"]).toMatchObject({ status: "ok", typed: true });
    expect(h.history.list()[0].cloudWaitMs).toBe(1400);
  });

  it("gives the cloud models 2 times the answer time of a slow local model", async () => {
    const h = harness();
    await h.dictate();

    h.advance(1500);
    h.local.resolve("local text");
    await flush();
    expect(h.waits.map((w) => w.ms)).toEqual([1500]);
  });

  it("types the cloud text that comes during the wait", async () => {
    const h = harness();
    await h.dictate();

    h.advance(600);
    h.local.resolve("local text");
    await flush();
    h.advance(900);
    h.mistral.resolve("cloud text");
    await flush();

    expect(h.typed).toEqual(["cloud text"]);
    h.waits[0].end();
    await flush();
    expect(h.typed).toEqual(["cloud text"]);
  });

  it("types the local text without a wait when every cloud model fails", async () => {
    const h = harness();
    await h.dictate();

    h.mistral.reject(new TranscriberError("NETWORK", "down"));
    h.google.reject(new TranscriberError("NETWORK", "down"));
    await flush();
    expect(h.typed).toEqual([]);

    h.local.resolve("local text");
    await flush();
    expect(h.typed).toEqual(["local text"]);
    expect(h.history.list()[0].cloudWaitMs).toBeNull();
  });

  it("reports the cloud error when the local model fails too", async () => {
    const h = harness();
    await h.dictate();
    h.local.reject(new Error("crash"));
    h.mistral.reject(new TranscriberError("NETWORK", "down"));
    h.google.reject(new TranscriberError("NETWORK", "down"));
    await flush();

    expect(h.typed).toEqual([]);
    expect(h.models()["Nano (local)"]).toMatchObject({ status: "failed" });
    expect(h.notifications.at(-1)).toBe("Network error — check your connection");
  });

  it("types nothing when every cloud model heard nothing", async () => {
    const h = harness();
    await h.dictate();
    h.mistral.resolve("");
    h.google.resolve("");
    await flush();

    h.local.resolve("invented text");
    await flush();
    h.waits.forEach((w) => w.end());
    await flush();

    expect(h.typed).toEqual([]);
  });

  it("does not ask the local model when the fallback is switched off or not running", async () => {
    const off = harness({ config: { localFallback: false } });
    await off.dictate();
    expect(off.localCalls).toEqual([]);

    const notReady = harness({ localReady: false });
    await notReady.dictate();
    expect(notReady.localCalls).toEqual([]);
    notReady.mistral.resolve("cloud text");
    await flush();
    expect(notReady.typed).toEqual(["cloud text"]);
  });

  it("types the local text when the live Microsoft session fails before it typed anything", async () => {
    const h = harness({ config: { transcriptionModels: ["microsoft"] } });
    await h.dictate();
    h.local.resolve("local text");
    h.sessions[0].fail(new Error("socket closed"));
    await flush();

    expect(h.typed).toEqual(["local text"]);
    expect(h.models()["Nano (local)"]).toMatchObject({ typed: true });
  });

  it("types only the live text when the session fails after it typed some", async () => {
    const h = harness({ config: { transcriptionModels: ["microsoft"] } });
    h.hotkey.emit("record-start");
    h.advance(1000);
    h.sessions[0].delta("live text");
    await flush();
    h.advance(2000);
    h.hotkey.emit("record-stop", { mode: "transcript" });
    h.fireWav(3000);
    await flush();

    h.local.resolve("local text");
    h.sessions[0].fail(new Error("socket closed"));
    await flush();

    expect(h.typed.join("")).toContain("live text");
    expect(h.typed.join("")).not.toContain("local text");
  });
});
