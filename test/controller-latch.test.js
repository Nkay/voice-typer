import { describe, it, expect } from "vitest";
import EventEmitter from "events";
import { Controller } from "../src/main/controller.js";

function wavOfMs(ms, sampleRate = 16000) {
  const samples = Math.round((ms / 1000) * sampleRate);
  return new Uint8Array(44 + samples * 2);
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function harness(overrides = {}) {
  const hotkey = new EventEmitter();
  let wavCb = () => {};
  const recorder = {
    starts: [],
    stops: 0,
    start(opts) { this.starts.push(opts); },
    stop() { this.stops++; },
    onWav(cb) { wavCb = cb; },
    onChunk() {},
  };
  let nowMs = 0;
  const advance = (ms) => { nowMs += ms; };
  const typed = [];
  const notifications = [];
  const clipboard = [];
  const sessions = [];
  const openWaits = [];
  const config = {
    model: "voxtral-mini-transcribe-3",
    language: "auto",
    summaryModel: "mistral-small-latest",
    summaryPrompt: "Be terse.",
    separator: "blank-line",
    ...overrides.config,
  };
  const controller = new Controller({
    hotkey,
    recorder,
    transcribe: async () => "text",
    googleTranscribe: async () => "google-text",
    microsoftTranscribe: () => new Promise(() => {}),
    summarize: async () => "summary",
    googleSummarize: async () => "google-summary",
    openMicrosoftStream: (opts) => {
      const session = {
        cancelled: false,
        append() {},
        cancel() {
          this.cancelled = true;
        },
        finish: () => new Promise(() => {}),
        delta: (text) => opts.onDelta(text),
      };
      sessions.push(session);
      return session;
    },
    typer: {
      type: async (t) => typed.push(t),
      typeParts: async (parts, separator) => typed.push({ parts, separator }),
    },
    tray: { setState() {} },
    getApiKey: () => "key",
    getGoogleApiKey: () => "google-key",
    getMicrosoftApiKey: () => "ms-key",
    getConfig: () => config,
    notify: (_title, body) => notifications.push(body),
    copyToClipboard: (t) => clipboard.push(t),
    wait: () => new Promise((resolve) => openWaits.push(resolve)),
    minDurationMs: 200,
    minHoldMs: 1000,
    now: () => nowMs,
    sampleRate: 16000,
    ...overrides.deps,
  });
  controller.start();

  // A press of `holdMs`, `gapMs` after the release before it.
  const press = (holdMs, { gapMs = 200, mode = "transcript" } = {}) => {
    advance(gapMs);
    hotkey.emit("record-start");
    advance(holdMs);
    hotkey.emit("record-stop", { mode });
  };
  // The audio of a capture arrives: by default of the one that started last.
  const fireWav = (ms, id = recorder.starts.at(-1).id) => wavCb(wavOfMs(ms), id);
  // The recorder sends the audio of each tap, as the real one does.
  const tripleTap = () => {
    advance(1000);
    press(100);
    fireWav(100);
    press(100);
    fireWav(100);
    press(100);
  };
  // Three taps that stop a triple-tap recording; `mode` is that of the first one.
  const tripleStop = ({ gapMs = 5000, mode = "transcript" } = {}) => {
    press(100, { gapMs, mode });
    press(100);
    press(100);
  };

  return {
    controller,
    hotkey,
    recorder,
    typed,
    notifications,
    clipboard,
    sessions,
    advance,
    press,
    tripleTap,
    tripleStop,
    fireWav,
    endWaits: async () => {
      openWaits.splice(0).forEach((resolve) => resolve());
      await flush();
    },
  };
}

describe("Controller triple tap", () => {
  it("keeps the recording of the third tap running after the release", () => {
    const h = harness();

    h.tripleTap();

    expect(h.recorder.starts).toHaveLength(3);
    expect(h.recorder.stops).toBe(2);
    expect(h.controller.isRecording()).toBe(true);
    expect(h.notifications).toEqual(["Recording — tap the record key three times to stop"]);
  });

  it("goes on after one or two taps", () => {
    const h = harness();
    h.tripleTap();

    h.press(100, { gapMs: 5000 });
    h.press(100);

    expect(h.controller.isRecording()).toBe(true);
    expect(h.recorder.stops).toBe(2);
    expect(h.recorder.starts).toHaveLength(3);
  });

  it("stops with three taps and copies the transcript to the clipboard instead of typing it", async () => {
    const h = harness();
    h.tripleTap();

    h.tripleStop();
    h.fireWav(5800);
    await flush();

    expect(h.recorder.starts).toHaveLength(3);
    expect(h.recorder.stops).toBe(3);
    expect(h.controller.isRecording()).toBe(false);
    expect(h.typed).toEqual([]);
    expect(h.clipboard).toEqual(["text"]);
    expect(h.notifications.at(-1)).toBe("Transcript copied to the clipboard");
  });

  it("does not stop for three taps that are too slow, or when a hold breaks the row", () => {
    const h = harness();
    h.tripleTap();

    h.press(100, { gapMs: 5000 });
    h.press(100, { gapMs: 500 });
    h.press(100, { gapMs: 500 });
    expect(h.controller.isRecording()).toBe(true);

    h.press(100, { gapMs: 5000 });
    h.press(100);
    h.press(1200);
    h.press(100);
    expect(h.controller.isRecording()).toBe(true);
  });

  it("copies the summary as well when one of the stop taps asks for one", async () => {
    const h = harness();
    h.tripleTap();

    h.tripleStop({ mode: "summary" });
    h.fireWav(5800);
    await flush();

    expect(h.typed).toEqual([]);
    expect(h.clipboard).toEqual(["text\n\nsummary"]);
  });

  it("copies nothing when the recording is stopped before the minimum length", async () => {
    const h = harness();
    h.tripleTap();

    h.tripleStop({ gapMs: 50 });
    h.fireWav(150);
    await flush();

    expect(h.typed).toEqual([]);
    expect(h.clipboard).toEqual([]);
    expect(h.controller.isRecording()).toBe(false);
  });

  it("does not copy the transcripts of the last dictation", async () => {
    const h = harness();
    h.press(1200);
    h.fireWav(1200);
    await flush();

    h.tripleTap();
    await h.endWaits();

    expect(h.clipboard).toEqual([]);
  });

  it("does not start for three taps that are too slow", () => {
    const h = harness();

    h.press(100);
    h.press(100, { gapMs: 500 });
    h.press(100, { gapMs: 500 });

    expect(h.controller.isRecording()).toBe(false);
    expect(h.recorder.stops).toBe(3);
  });

  it("does not start when the third press is a hold", async () => {
    const h = harness();

    h.press(100);
    h.press(100);
    h.press(1200);
    h.fireWav(1200);
    await flush();

    expect(h.controller.isRecording()).toBe(false);
    expect(h.typed).toEqual(["text"]);
  });

  it("records and types with a normal hold again after the recording was stopped", async () => {
    const h = harness();
    h.tripleTap();
    h.tripleStop();
    h.fireWav(5800);
    await flush();

    h.press(1200, { gapMs: 2000 });
    h.fireWav(1200);
    await flush();

    expect(h.recorder.starts).toHaveLength(4);
    expect(h.clipboard).toEqual(["text"]);
    expect(h.typed).toEqual(["text"]);
  });

  it("needs three new taps to start again", async () => {
    const h = harness();
    h.tripleTap();
    h.tripleStop();
    h.fireWav(5800);
    await flush();

    h.press(100, { gapMs: 1000 });
    h.press(100);

    expect(h.controller.isRecording()).toBe(false);
  });

  it("still copies when another tap follows the stop taps before the audio arrives", async () => {
    const h = harness();
    h.tripleTap();
    h.tripleStop({ mode: "summary" });

    h.press(100);
    h.fireWav(5800, h.recorder.starts[2].id);
    await flush();

    expect(h.clipboard).toEqual(["text\n\nsummary"]);
  });

  it("stops and copies the transcript when the app is paused", async () => {
    const h = harness();
    h.tripleTap();
    h.advance(5000);

    h.controller.setPaused(true);
    h.fireWav(5100);
    await flush();

    expect(h.recorder.stops).toBe(3);
    expect(h.controller.isRecording()).toBe(false);
    expect(h.typed).toEqual([]);
    expect(h.clipboard).toEqual(["text"]);
  });

  it("copies the streamed merge text instead of typing it", async () => {
    const h = harness({
      config: { transcriptionModels: ["mistral", "google"], mergeModel: "mistral/small" },
      deps: {
        summarize: async (_text, { onDelta }) => {
          onDelta("merged ");
          onDelta("text");
          return "merged text";
        },
      },
    });
    h.tripleTap();
    h.tripleStop();
    h.fireWav(5800);
    await flush();
    await h.endWaits();
    await flush();

    expect(h.typed).toEqual([]);
    expect(h.clipboard).toEqual(["merged text"]);
  });

  it("does not type Microsoft live text while the recording runs", async () => {
    const h = harness({
      config: { transcriptionModels: ["microsoft"], microsoftEndpoint: "https://res.services.ai.azure.com" },
    });
    h.tripleTap();

    h.advance(2000);
    h.sessions.at(-1).delta("live text");
    await flush();

    expect(h.typed).toEqual([]);
  });

  it("keeps the Microsoft session of a long recording when a stop tap goes down", () => {
    const h = harness({
      config: { transcriptionModels: ["microsoft"], microsoftEndpoint: "https://res.services.ai.azure.com" },
    });
    h.tripleTap();

    h.advance(60000);
    h.hotkey.emit("record-start");

    expect(h.sessions.at(-1).cancelled).toBe(false);
    expect(h.sessions).toHaveLength(3);
  });
});
