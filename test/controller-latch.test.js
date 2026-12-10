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
    stopped: [],
    start(opts) { this.starts.push(opts); },
    stop(id) { this.stops++; this.stopped.push(id); },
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
  const history = [];
  const states = [];
  // The time limits that run: { ms, fire }.
  const timers = [];
  // The capture of the triple-tap recording whose audio did not arrive yet.
  let latchId = null;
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
    googleTranscribe: overrides.googleTranscribe || (async () => "google-text"),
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
        finish: overrides.finish || (() => new Promise(() => {})),
        delta: (text) => opts.onDelta(text),
      };
      sessions.push(session);
      return session;
    },
    typer: {
      type: async (t) => typed.push(t),
      typeParts: async (parts, separator) => typed.push({ parts, separator }),
    },
    tray: { setState: (state) => states.push(state) },
    getApiKey: () => "key",
    getGoogleApiKey: () => "google-key",
    getMicrosoftApiKey: () => "ms-key",
    getConfig: () => config,
    notify: (_title, body) => notifications.push(body),
    copyToClipboard: (t) => clipboard.push(t),
    wait: () => new Promise((resolve) => openWaits.push(resolve)),
    startTimer: (ms, fire) => {
      const timer = { ms, fire };
      timers.push(timer);
      return () => timers.splice(timers.indexOf(timer), 1);
    },
    minDurationMs: 200,
    minHoldMs: 1000,
    now: () => nowMs,
    sampleRate: 16000,
    history: { add: (t) => history.push(t), update() {} },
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
  // The audio of a capture arrives: by default of the triple-tap recording,
  // or else of the capture that started last.
  const fireWav = (ms, id) => {
    if (id === undefined) {
      id = latchId ?? recorder.starts.at(-1).id;
      latchId = null;
    }
    wavCb(wavOfMs(ms), id);
  };
  // The recorder sends the audio of each tap, as the real one does.
  const tripleTap = () => {
    advance(1000);
    press(100);
    fireWav(100);
    press(100);
    fireWav(100);
    press(100);
    latchId = recorder.starts.at(-1).id;
  };
  // Three taps that stop a triple-tap recording; `modes` are those of the taps.
  const tripleStop = ({ gapMs = 5000, modes = [] } = {}) => {
    press(100, { gapMs, mode: modes[0] });
    press(100, { mode: modes[1] });
    press(100, { mode: modes[2] });
  };

  return {
    controller,
    hotkey,
    recorder,
    typed,
    notifications,
    clipboard,
    sessions,
    history,
    states,
    timers,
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
    expect(h.recorder.stopped).toEqual([1, 2, 4, 5]);
  });

  it("stops with three taps and copies the transcript to the clipboard instead of typing it", async () => {
    const h = harness();
    h.tripleTap();

    h.tripleStop();
    h.fireWav(5800);
    await flush();

    expect(h.recorder.stopped).toEqual([1, 2, 4, 5, 6, 3]);
    expect(h.controller.isRecording()).toBe(false);
    expect(h.typed).toEqual([]);
    expect(h.clipboard).toEqual(["text"]);
    expect(h.notifications.at(-1)).toBe("Transcript copied to the clipboard");
  });

  it("does not stop for three taps that are too slow", () => {
    const h = harness();
    h.tripleTap();

    h.press(100, { gapMs: 5000 });
    h.press(100, { gapMs: 500 });
    h.press(100, { gapMs: 500 });

    expect(h.controller.isRecording()).toBe(true);
  });

  it("does not stop when a hold breaks the row", () => {
    const h = harness();
    h.tripleTap();

    h.press(100, { gapMs: 5000 });
    h.press(100);
    h.press(1200);
    h.press(100);

    expect(h.controller.isRecording()).toBe(true);
  });

  it("marks the dictation in the history as copied to the clipboard", async () => {
    const h = harness();
    h.press(1200);
    h.fireWav(1200);
    // The text for the clipboard does not wait for the typed one, so the
    // typed dictation ends first only when it gets the time to.
    await flush();
    h.tripleTap();

    h.tripleStop();
    h.fireWav(5800);
    await flush();

    expect(h.history.map((t) => t.clipboard)).toEqual([false, true]);
  });

  it("says so when the clipboard cannot be written", async () => {
    const h = harness({
      deps: {
        copyToClipboard: () => {
          throw new Error("busy");
        },
      },
    });
    h.tripleTap();

    h.tripleStop();
    h.fireWav(5800);
    await flush();

    expect(h.typed).toEqual([]);
    expect(h.notifications.at(-1)).toBe("Could not copy to the clipboard");
  });

  it("copies the summary as well when one of the stop taps asks for one", async () => {
    const h = harness();
    h.tripleTap();

    h.tripleStop({ modes: ["summary"] });
    h.fireWav(5800);
    await flush();

    expect(h.typed).toEqual([]);
    expect(h.clipboard).toEqual(["text\n\nsummary"]);
  });

  it("copies the summary when only the last stop tap asks for one", async () => {
    const h = harness();
    h.tripleTap();

    h.tripleStop({ modes: [undefined, undefined, "summary"] });
    h.fireWav(5800);
    await flush();

    expect(h.clipboard).toEqual(["text\n\nsummary"]);
  });

  it("forgets the summary of a stop tap when the row breaks", async () => {
    const h = harness();
    h.tripleTap();

    h.press(100, { gapMs: 5000, mode: "summary" });
    h.tripleStop();
    h.fireWav(5800);
    await flush();

    expect(h.clipboard).toEqual(["text"]);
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

    expect(h.recorder.starts).toHaveLength(7);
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
    h.tripleStop({ modes: ["summary"] });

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

  it("copies the transcript only when the app is paused after a summary tap", async () => {
    const h = harness();
    h.tripleTap();
    h.press(100, { gapMs: 5000, mode: "summary" });
    h.advance(5000);

    h.controller.setPaused(true);
    h.fireWav(10300);
    await flush();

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

  it("does not type Microsoft live text, and copies the final text of the session", async () => {
    const h = harness({
      config: { transcriptionModels: ["microsoft"], microsoftEndpoint: "https://res.services.ai.azure.com" },
      finish: async () => "live text",
    });
    h.tripleTap();

    h.advance(2000);
    h.sessions.at(-1).delta("live text");
    await flush();
    expect(h.typed).toEqual([]);

    h.tripleStop();
    h.fireWav(7800);
    await flush();
    await flush();

    expect(h.typed).toEqual([]);
    expect(h.clipboard).toEqual(["live text"]);
  });

  it("keeps the Microsoft session of a long recording when a stop tap goes down", () => {
    const h = harness({
      config: { transcriptionModels: ["microsoft"], microsoftEndpoint: "https://res.services.ai.azure.com" },
    });
    h.tripleTap();

    h.advance(60000);
    h.hotkey.emit("record-start");

    expect(h.sessions[2].cancelled).toBe(false);
    expect(h.sessions).toHaveLength(4);
  });

  it("types a normal dictation while the recording runs", async () => {
    const h = harness();
    h.tripleTap();

    h.press(1500, { gapMs: 5000 });
    h.fireWav(1500, h.recorder.starts.at(-1).id);
    await flush();

    expect(h.typed).toEqual(["text"]);
    expect(h.clipboard).toEqual([]);
    expect(h.controller.isRecording()).toBe(true);
    expect(h.recorder.stopped).not.toContain(3);

    h.tripleStop();
    h.fireWav(12000);
    await flush();

    expect(h.typed).toEqual(["text"]);
    expect(h.clipboard).toEqual(["text"]);
  });

  it("types a dictation while the transcript of the recording is still in work", async () => {
    let answers = 0;
    const h = harness({
      // The first request is that of the long recording; it gets no answer.
      deps: { transcribe: () => (answers++ === 0 ? new Promise(() => {}) : Promise.resolve("short")) },
    });
    h.tripleTap();
    h.tripleStop();
    h.fireWav(5800);
    await flush();

    h.press(1500, { gapMs: 2000 });
    h.fireWav(1500);
    await flush();

    expect(h.typed).toEqual(["short"]);
  });

  it("shows the recording in the tray while a dictation during it is in work", async () => {
    const h = harness({ deps: { transcribe: () => new Promise(() => {}) } });
    h.tripleTap();

    h.press(1500, { gapMs: 5000 });
    h.fireWav(1500, h.recorder.starts.at(-1).id);
    await flush();

    expect(h.states.at(-1)).toBe("recording");
  });

  it("shows the work on the transcript of the recording in the tray, then the idle state", async () => {
    let answer;
    const h = harness({ deps: { transcribe: () => new Promise((resolve) => (answer = resolve)) } });
    h.tripleTap();
    h.tripleStop();
    h.fireWav(5800);
    await flush();
    expect(h.states.at(-1)).toBe("processing");

    answer("text");
    await flush();
    expect(h.states.at(-1)).toBe("active");
  });

  it("copies nothing for two taps during the recording", async () => {
    const h = harness();
    h.press(1200);
    h.fireWav(1200);
    await flush();
    h.tripleTap();

    h.press(100, { gapMs: 5000 });
    h.press(100);
    await h.endWaits();

    expect(h.clipboard).toEqual([]);
    expect(h.controller.isRecording()).toBe(true);
    expect(h.controller.isHolding()).toBe(false);
  });

  it("keeps the texts of a dictation apart from those of a recording that is still in work", async () => {
    let answerLong;
    let requests = 0;
    const h = harness({
      config: { transcriptionModels: ["mistral", "google"] },
      deps: {
        // The first request is that of the long recording.
        transcribe: () => (requests++ === 0 ? new Promise((resolve) => (answerLong = resolve)) : Promise.resolve("short")),
      },
      googleTranscribe: () => new Promise(() => {}),
    });
    h.tripleTap();
    h.tripleStop();
    h.fireWav(5800);
    await flush();
    h.press(1500, { gapMs: 2000 });
    h.fireWav(1500);
    await flush();
    answerLong("long");
    await flush();

    // The double press copies the last dictation only.
    h.press(100, { gapMs: 2000 });
    h.press(100);
    await h.endWaits();

    expect(h.clipboard).toEqual(["long", "short"]);
  });

  it("keeps the text of the other pieces when Google hears nothing in one piece", async () => {
    let piece = 0;
    const h = harness({
      config: { transcriptionModels: ["google"] },
      googleTranscribe: async () => {
        if (++piece === 2) throw Object.assign(new Error("empty"), { code: "EMPTY" });
        return `part${piece}`;
      },
    });

    await h.controller.retry(wavOfMs(11 * 60 * 1000), "2026-12-10_15-15-23-000");

    expect(h.clipboard).toEqual(["part1 part3"]);
  });

  it("goes on with a dictation when the recording reaches one hour during it", async () => {
    const h = harness();
    h.tripleTap();
    h.advance(5000);
    h.hotkey.emit("record-start");
    h.timers[0].fire();

    expect(h.controller.isHolding()).toBe(true);
    expect(h.recorder.stopped.at(-1)).toBe(3);
    h.advance(1500);
    h.hotkey.emit("record-stop", { mode: "transcript" });
    h.fireWav(1500, 4);
    await flush();

    expect(h.typed).toEqual(["text"]);
  });

  it("stops the recording after one hour and says so", async () => {
    const h = harness();
    h.tripleTap();
    expect(h.timers.map((t) => t.ms)).toEqual([60 * 60 * 1000]);

    h.advance(60 * 60 * 1000);
    h.timers[0].fire();
    expect(h.recorder.stopped.at(-1)).toBe(3);
    expect(h.controller.isRecording()).toBe(false);
    expect(h.notifications.at(-1)).toBe("The recording stopped after one hour — its transcript goes to the clipboard");

    h.fireWav(5000);
    await flush();
    expect(h.clipboard).toEqual(["text"]);
  });

  it("stops a held recording after one hour and types it", async () => {
    const h = harness();
    h.hotkey.emit("record-start");
    h.advance(60 * 60 * 1000);
    h.timers[0].fire();

    expect(h.recorder.stopped).toEqual([1]);
    expect(h.notifications).toEqual(["The recording stopped after one hour"]);
    h.fireWav(5000);
    await flush();
    expect(h.typed).toEqual(["text"]);

    // The release of the key afterwards stops nothing more.
    h.hotkey.emit("record-stop", { mode: "transcript" });
    expect(h.recorder.stops).toBe(1);
  });

  it("cancels the time limit when the key comes up", () => {
    const h = harness();
    h.press(1200);
    expect(h.timers).toEqual([]);
  });

  it("transcribes a recording again for the history window and copies the text", async () => {
    const h = harness();

    await h.controller.retry(wavOfMs(3000), "2026-12-10_15-15-23-000");

    expect(h.typed).toEqual([]);
    expect(h.clipboard).toEqual(["text"]);
    expect(h.history).toHaveLength(1);
    expect(h.history[0]).toMatchObject({
      retry: true,
      clipboard: true,
      recordMs: 3000,
      recording: "2026-12-10_15-15-23-000",
    });
  });

  it("sends a long recording to the model in pieces and joins the texts", async () => {
    const sent = [];
    const h = harness({
      deps: {
        transcribe: async (bytes, opts) => {
          sent.push({ seconds: (bytes.length - 44) / 32000, timeoutMs: opts.timeoutMs, maxAttempts: opts.maxAttempts });
          return `part${sent.length}`;
        },
      },
    });

    await h.controller.retry(wavOfMs(11 * 60 * 1000), "2026-12-10_15-15-23-000");

    expect(sent.map((s) => s.seconds)).toEqual([299.9, 299.9, 60.2]);
    expect(sent.every((s) => s.timeoutMs === 120000 && s.maxAttempts === 1)).toBe(true);
    expect(h.clipboard).toEqual(["part1 part2 part3"]);
  });
});
