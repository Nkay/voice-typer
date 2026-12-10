const { createTypingLanes } = require("./typingLanes.js");
const { separatorText } = require("./typer.js");
const { EMPTY: EMPTY_DICTIONARY, applyDictionary, liveCut } = require("../shared/dictionary.js");
const { splitWav, transcribeInPieces } = require("../shared/long-audio.js");

const PROVIDER_LABELS = { MicrosoftError: "Microsoft", GoogleError: "Google" };

// Taps this short, each this soon after the one before, count as one gesture:
// two copy the last transcripts, three start a recording that continues after
// the release, until three more taps stop it. A tap is known only at its
// release, so a longer press still records as usual.
const TAP_MS = 400;

// A recording stops by itself after this long. A triple-tap recording that the
// user forgot would otherwise run for hours.
const MAX_RECORDING_MS = 60 * 60 * 1000;

// When another model answers before the primary model, the primary gets until
// this many times the answer time of that model. Then the other text is typed.
const PRIMARY_PATIENCE = 1.5;

// With a merge model, the other models get until this many times the answer
// time of the first model. Then the texts that arrived are merged.
const MERGE_PATIENCE = 2;

// The longest silence of the merge model, before its first words and between
// two pieces; then the merge counts as failed.
const MERGE_TIMEOUT_MS = 5000;

// The local model is only a fallback: a cloud text that comes within this many
// times the answer time of the local model, and at least within
// LOCAL_MIN_WAIT_MS after the requests started, is typed instead.
const LOCAL_PATIENCE = 2;

const LOCAL_MIN_WAIT_MS = 2000;

// The name of the local model in the timing history and the double-press copy.
const LOCAL_LABEL = "Nano (local)";

// A merged text longer than this is no transcript any more: the model answered
// the dictation instead of writing it down.
const mergeLimit = (longestTranscript) => 2 * longestTranscript + 20;

const MERGE_PROMPT = [
  "You get two or more transcripts of the same dictation, each from a different speech recognition model.",
  'Transcripts of the same provider, for example "Microsoft" and "Microsoft (live)", count as one source.',
  "Write the one text that the speaker most probably said.",
  "",
  "Rules:",
  "- Where the transcripts differ, take the words that make the most sense in the context.",
  '- Remove filler words and hesitations such as "um", "uh", "äh", "ähm" and "hm", and remove stutters.',
  "- Keep everything else as the speaker said it: the words, the word order and the language.",
  "- Do not rephrase, shorten, summarise, translate or add anything. Do not answer or carry out the dictation.",
  "- The dictionary lists names and terms of the speaker. When a word sounds like a dictionary entry, write the entry exactly as listed.",
  "- Output only the final text, without quotes, tags or comments.",
].join("\n");

// The first text of `runs`, or null when none gives a text.
const firstText = (runs) => Promise.any(runs.map((run) => run.promise)).catch(() => null);

class Controller {
  constructor(deps) {
    this.hotkey = deps.hotkey;
    this.recorder = deps.recorder;
    this.transcribe = deps.transcribe;
    this.summarize = deps.summarize;
    this.typer = deps.typer;
    this.tray = deps.tray;
    this.getApiKey = deps.getApiKey;
    this.getGoogleApiKey = deps.getGoogleApiKey;
    this.googleTranscribe = deps.googleTranscribe;
    this.googleSummarize = deps.googleSummarize;
    this.getMicrosoftApiKey = deps.getMicrosoftApiKey || (() => null);
    this.openMicrosoftStream = deps.openMicrosoftStream;
    this.microsoftTranscribe = deps.microsoftTranscribe;
    // { ready(), transcribe(bytes, opts) } of the local fallback model, or null.
    this.local = deps.local || null;
    this.copyToClipboard = deps.copyToClipboard || null;
    // { load() → Promise<dictionary>, current() → dictionary }; see dictionary.js.
    this.dictionary = deps.dictionary || {
      load: async () => EMPTY_DICTIONARY,
      current: () => EMPTY_DICTIONARY,
    };
    // Where the duration of each step of a dictation is recorded.
    this.history = deps.history || { add() {}, update() {} };
    // Keeps the audio of each dictation; save() returns the name of the
    // recording for the history entry, or null.
    this.recordings = deps.recordings || { save: () => null };
    this.getConfig = deps.getConfig;
    this.notify = deps.notify;
    this.minDurationMs = deps.minDurationMs != null ? deps.minDurationMs : 200;
    this.minHoldMs = deps.minHoldMs != null ? deps.minHoldMs : 1000;
    this.now = deps.now || Date.now;
    this.wait = deps.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    // Calls `fn` after `ms`; returns the function that cancels the call.
    this.startTimer =
      deps.startTimer ||
      ((ms, fn) => {
        const timer = setTimeout(fn, ms);
        if (timer.unref) timer.unref();
        return () => clearTimeout(timer);
      });
    this.sampleRate = deps.sampleRate || 16000;

    this.paused = false;
    // True while the record key is down and its capture runs.
    this.recording = false;
    this.working = false;
    this.queue = [];
    // The dictations for the clipboard that are in work; see _runAside.
    this.aside = 0;
    // The functions that cancel the time limit of each running capture, by
    // capture id.
    this.limits = new Map();
    this.pressedAt = 0;
    this.lastHoldMs = Infinity;
    this.releasedAt = -Infinity;
    // Short taps in a row so far.
    this.taps = 0;
    // The recording started by a triple tap, while it runs with the key up:
    // { captureId, startedAt, summary }, else null. It ends with three more
    // taps (counted in `taps`), and its text goes to the clipboard instead of
    // being typed. `summary` tells whether the stop taps so far asked for a
    // summary. Each press during it starts a capture of its own, so a longer
    // press is a normal dictation.
    this.latch = null;
    // The copy of a double press waits for a possible third tap: `pendingCopy`
    // identifies the running wait, `heldCopy` is a copy whose wait a new press
    // interrupted.
    this.pendingCopy = null;
    this.heldCopy = false;
    // How each capture ended, by capture id, from the release until its WAV
    // arrives. A new press can come before that WAV.
    this.stops = new Map();
    // Every transcript of the last dictation, in arrival order, for the double
    // press. A race keeps adding the slower answers after the first is typed.
    this.lastTranscripts = [];
    this.pendingMode = "transcript";
    // Microsoft sessions by capture id, from key-down until the WAV of that
    // capture arrives. Audio chunks carry the same id.
    this.streams = new Map();
    this.captureSeq = 0;
    this.currentCaptureId = null;
    const laneDeps = {
      type: (text) => this.typer.type(text),
      onDiverted: (text) => this._divertToClipboard(text),
      onError: (err) => {
        console.error("VoiceTyper: typing failed", err);
        this.notify("VoiceTyper", "Typing failed");
      },
    };
    this.lanes = createTypingLanes(laneDeps);
    // The streamed merge text has lanes of its own: a lane opens only after
    // the release, so it must not queue behind the live lane of a later hold.
    this.mergeLanes = createTypingLanes(laneDeps);
  }

  start() {
    this.hotkey.on("record-start", () => this._onStart());
    this.hotkey.on("record-stop", (payload) => this._onStop(payload));
    this.recorder.onWav((bytes, captureId) => this._onWav(bytes, captureId));
    if (typeof this.recorder.onChunk === "function") {
      this.recorder.onChunk((bytes, captureId) => {
        const rec = this.streams.get(captureId);
        if (rec) rec.session.append(bytes);
      });
    }
    this._idle();
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    // No key is held during a triple-tap recording, so it would go on while
    // the app shows "paused". It ends like with the stop taps.
    if (this.paused && this.latch) {
      this.latch.summary = false;
      this._endLatch();
    }
    this._idle();
  }

  isPaused() {
    return this.paused;
  }

  // True while the record key is down or a triple-tap recording runs.
  isRecording() {
    return this.recording || Boolean(this.latch);
  }

  // True while the record key is down.
  isHolding() {
    return this.recording;
  }

  refreshKeyState() {
    this._idle();
  }

  // The message for the first credential a selected model needs but lacks, or null.
  _missingCredential(cfg) {
    for (const need of cfg.transcriptionModels || ["mistral"]) {
      if (need === "mistral" && !this.getApiKey()) return "Set your Mistral API key in Settings";
      if (need === "google" && !this.getGoogleApiKey()) return "Set your Google API key in Settings";
      if (need === "microsoft") {
        if (!this.getMicrosoftApiKey()) return "Set your Microsoft API key in Settings";
        if (!cfg.microsoftEndpoint) return "Set your Microsoft endpoint in Settings";
      }
    }
    return null;
  }

  _idle() {
    if (this.paused) return this._setState("paused");
    // A pump that finishes during the next hold must not hide the recording.
    if (this.isRecording()) return this._setState("recording");
    if (this.working || this.aside > 0) return this._setState("processing");
    this._setState(this._missingCredential(this.getConfig()) ? "error" : "active");
  }

  _setState(state) {
    this.state = state;
    this.tray.setState(state);
  }

  _onStart() {
    if (this.paused) return;
    const cfg = this.getConfig();
    const missing = this._missingCredential(cfg);
    if (missing) {
      this.notify("VoiceTyper", missing);
      this._setState("error");
      return;
    }
    if (this.recording) return;
    // Here, not only when Microsoft is checked: a stale live lane blocks every
    // later dictation, whatever the models are now.
    this._dropStaleStreams();
    // Read the dictionary file during the hold, so it is ready at release.
    this.dictionary.load();

    const models = cfg.transcriptionModels || ["mistral"];
    const captureId = ++this.captureSeq;
    const microsoft = models.includes("microsoft");
    const streams = microsoft && this._openStream(captureId, models.length === 1, cfg);
    // During a triple-tap recording the press must still count as a stop tap.
    if (microsoft && !streams && !this.latch) return;

    if (this.pendingCopy) {
      this.pendingCopy = null;
      this.heldCopy = true;
    }
    this.recording = true;
    this.currentCaptureId = captureId;
    this.pressedAt = this.now();
    this._setState("recording");
    this.recorder.start(streams ? { stream: true, id: captureId } : { id: captureId });
    this.limits.set(captureId, this.startTimer(MAX_RECORDING_MS, () => this._onLimit(captureId)));
  }

  // The capture ran for MAX_RECORDING_MS: it ends as if the user had ended it.
  _onLimit(captureId) {
    if (this.latch && this.latch.captureId === captureId) {
      this.notify("VoiceTyper", "The recording stopped after one hour — its transcript goes to the clipboard");
      this._endLatch();
      return;
    }
    this.notify("VoiceTyper", "The recording stopped after one hour");
    this.taps = 0;
    this._release(this.now(), "transcript");
  }

  // Opens the Microsoft session for this hold. Only Microsoft alone types live;
  // with other models its final transcript joins the race.
  _openStream(captureId, live, cfg) {
    const rec = {
      captureId,
      stoppedAt: null,
      lane: live ? this.lanes.open() : null,
      pending: "",
      typedAny: false,
      qualified: false,
      session: null,
    };
    try {
      rec.session = this.openMicrosoftStream({
        apiKey: this.getMicrosoftApiKey(),
        endpoint: cfg.microsoftEndpoint,
        deployment: cfg.microsoftDeployment,
        language: cfg.language,
        onDelta: (delta) => this._onDelta(rec, delta),
      });
    } catch (err) {
      if (rec.lane) rec.lane.discard();
      this._setState("error");
      this.notify("VoiceTyper", this._errorMessage(err));
      return false;
    }
    this.streams.set(captureId, rec);
    return true;
  }

  // A capture whose WAV never arrives (the microphone failed to open) leaves
  // its session behind. A real WAV follows the release within milliseconds, so
  // a session released this long ago can never finish.
  _dropStaleStreams() {
    for (const [id, rec] of this.streams) {
      if (rec.stoppedAt !== null && this.now() - rec.stoppedAt > 5000) {
        this._discardStream(rec);
        this.streams.delete(id);
      }
    }
  }

  _discardStream(rec) {
    rec.session.cancel();
    if (rec.lane) rec.lane.discard();
  }

  // Finalised text is typed as soon as the hold is long enough to count; text
  // that arrives earlier waits, so a tap that turns out too short types nothing.
  _onDelta(rec, delta) {
    if (!rec.lane) return;
    rec.pending += delta;
    if (!rec.qualified && rec.stoppedAt === null) {
      rec.qualified = this.now() - this.pressedAt >= this.minHoldMs;
    }
    if (rec.qualified) this._flushLive(rec);
  }

  // With dictionary corrections, the last words stay back until the final
  // flush: the next delta can still complete a word or a phrase to correct.
  _flushLive(rec, final = false) {
    if (!rec.lane || rec.pending.length === 0) return;
    const dict = this.dictionary.current();
    const cut = final ? rec.pending.length : liveCut(rec.pending, dict);
    if (cut === 0) return;
    rec.lane.push(applyDictionary(rec.pending.slice(0, cut), dict));
    rec.pending = rec.pending.slice(cut);
    rec.typedAny = true;
  }

  _onStop(payload) {
    if (!this.recording) return;
    const now = this.now();
    const summary = Boolean(payload && payload.mode === "summary");
    const isTap = now - this.pressedAt < TAP_MS;
    const inRow = this.pressedAt - this.releasedAt < TAP_MS;
    this.taps = !isTap ? 0 : inRow ? this.taps + 1 : 1;
    // Three taps in a row stop a triple-tap recording; the summary modifier on
    // any of them adds the summary.
    if (this.latch) this.latch.summary = this.taps > 0 && (summary || (this.taps > 1 && this.latch.summary));
    const heldCopy = this.heldCopy;
    this.heldCopy = false;
    if (this.taps === 3) {
      // The copy of the two taps before this one is dropped.
      this.taps = 0;
      if (this.latch) {
        // The capture of this tap is too short to count.
        this._release(now, "transcript");
        this._endLatch();
      } else {
        // The recording of this tap goes on until three more taps.
        this._startLatch();
      }
      return;
    }
    this._release(now, summary ? "summary" : "transcript");
    // A press that interrupted the wait of a double press was no third tap.
    if (heldCopy) this._copyTranscripts();
    // A double press; the recordings of both taps are too short to count.
    // During a triple-tap recording two taps are the start of the stop.
    if (this.taps === 2 && !this.latch) this._copyAfterWait();
  }

  // The capture of the press that just ended goes on without the key.
  _startLatch() {
    this.latch = { captureId: this.currentCaptureId, startedAt: this.pressedAt, summary: false };
    this.recording = false;
    this.currentCaptureId = null;
    // The text goes to the clipboard, so Microsoft does not type live.
    const rec = this.streams.get(this.latch.captureId);
    if (rec && rec.lane) {
      rec.lane.discard();
      rec.lane = null;
    }
    this.notify("VoiceTyper", "Recording — tap the record key three times to stop");
  }

  // Ends the triple-tap recording. Its text goes to the clipboard instead of
  // being typed.
  _endLatch() {
    const latch = this.latch;
    this.latch = null;
    this.taps = 0;
    const now = this.now();
    this._stopCapture(latch.captureId, now - latch.startedAt, now, latch.summary ? "summary" : "transcript", true);
  }

  // Ends the recording of the press.
  _release(now, mode) {
    this.recording = false;
    this.releasedAt = now;
    this.lastHoldMs = now - this.pressedAt;
    this.pendingMode = mode;
    this._stopCapture(this.currentCaptureId, this.lastHoldMs, now, mode, false);
  }

  _stopCapture(captureId, holdMs, now, mode, clipboard) {
    const cancelLimit = this.limits.get(captureId);
    if (cancelLimit) cancelLimit();
    this.limits.delete(captureId);
    this.stops.set(captureId, { holdMs, mode, releasedAt: now, clipboard });
    const rec = this.streams.get(captureId);
    if (rec) rec.stoppedAt = now;
    this.recorder.stop(captureId);
  }

  // A third tap in time turns the double press into a triple tap, so the copy
  // waits for that long.
  _copyAfterWait() {
    const pending = {};
    this.pendingCopy = pending;
    this.wait(TAP_MS).then(() => {
      if (this.pendingCopy !== pending) return;
      this.pendingCopy = null;
      this._copyTranscripts();
    });
  }

  _onWav(bytes, captureId) {
    const wavAt = this.now();
    // The last release stands in for a WAV whose own release is not known.
    const stop = this.stops.get(captureId) || {
      holdMs: this.lastHoldMs,
      mode: this.pendingMode,
      releasedAt: this.releasedAt,
    };
    this.stops.delete(captureId);
    const rec = this.streams.get(captureId);
    this.streams.delete(captureId);
    const samples = (bytes.length - 44) / 2;
    const durationMs = (samples / this.sampleRate) * 1000;
    if (stop.holdMs < this.minHoldMs || durationMs < this.minDurationMs) {
      if (rec) this._discardStream(rec);
      this._idle();
      return;
    }
    if (rec) {
      rec.qualified = true;
      this._flushLive(rec);
    }
    // A WAV without a release before it has no release time to measure from.
    const releasedAt = Number.isFinite(stop.releasedAt) ? stop.releasedAt : wavAt;
    const timing = this._timing({
      at: releasedAt,
      live: Boolean(rec && rec.lane),
      recordMs: Math.round(durationMs),
      audioMs: wavAt - releasedAt,
      clipboard: Boolean(stop.clipboard),
      recording: this.recordings.save(bytes, releasedAt),
    });
    const job = { bytes, mode: stop.mode, rec, timing };
    if (timing.clipboard) this._runAside(job);
    else {
      this.queue.push(job);
      this._pump().catch((err) => console.error("VoiceTyper: pump failed", err));
    }
  }

  // One entry of the timing history. `at` is the moment the key came up, or
  // for a retry the click in the history window; every
  // duration is in milliseconds. `models` holds one record per asked model.
  _timing(fields) {
    return {
      at: 0,
      live: false,
      recordMs: 0,
      audioMs: 0,
      queueMs: 0,
      models: [],
      primaryWaitMs: null,
      cloudWaitMs: null,
      clipboard: false,
      mergeWaitMs: null,
      mergeMs: null,
      mergeFailed: false,
      summaryMs: null,
      summaryFailed: false,
      typingMs: null,
      chars: 0,
      totalMs: 0,
      // The typed transcript, the raw answer of the merge model, the summary
      // and the name of the saved audio; each model record also holds its own
      // text.
      text: null,
      mergeText: null,
      summaryText: null,
      recording: null,
      ...fields,
    };
  }

  // Transcribes a saved recording again, for the history window. The text goes
  // to the clipboard: the cursor is in the history window, not where the text
  // belongs.
  retry(bytes, recording) {
    const samples = (bytes.length - 44) / 2;
    const timing = this._timing({
      at: this.now(),
      recordMs: Math.round((samples / this.sampleRate) * 1000),
      clipboard: true,
      retry: true,
      recording,
    });
    return this._runAside({ bytes, mode: "transcript", rec: null, timing });
  }

  // A text for the clipboard is not typed, so it does not wait in the queue of
  // the typed dictations, and a dictation after it does not wait for it. A long
  // recording can take minutes.
  async _runAside(job) {
    this.aside++;
    this._idle();
    try {
      await this._process(job);
    } finally {
      this.aside--;
      this._idle();
    }
  }

  async _pump() {
    if (this.working) return;
    this.working = true;
    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift();
        // A triple-tap recording that runs stays visible.
        this._idle();
        job.timing.queueMs = this.now() - (job.timing.at + job.timing.audioMs);
        await this._process(job);
      }
    } finally {
      this.working = false;
      this._idle();
    }
  }

  // Transcribes one dictation, gives out its text and adds it to the history.
  async _process({ bytes, mode, rec, timing }) {
    try {
      const cfg = this.getConfig();
      if (rec && rec.lane) await this._finishLive(bytes, rec, mode, cfg, timing);
      else await this._race(bytes, mode, cfg, rec, timing);
    } catch (err) {
      this._setState("error");
      this.notify("VoiceTyper", this._errorMessage(err));
    }
    timing.totalMs = this.now() - timing.at;
    this.history.add(timing);
  }

  // Adds a model to the timing and returns the function that records how its
  // request, sent at `startedAt`, ended. A slow model can end after the entry
  // is in the history.
  _trackModel(timing, label, startedAt, primary = false) {
    const model = { label, ms: null, status: "pending", typed: false };
    if (primary) model.primary = true;
    timing.models.push(model);
    return (status, err, text) => {
      model.ms = this.now() - startedAt;
      model.status = status;
      if (status === "failed") model.error = (err && err.code) || "ERROR";
      // What the model answered, before the dictionary corrections.
      if (text) model.text = text;
      this.history.update(timing);
      return model;
    };
  }

  // The live text is already typed (or queued); what is left is the final
  // transcript, any text confirmed after release, and an optional summary.
  async _finishLive(bytes, rec, mode, cfg, timing) {
    // A dictation for the clipboard can start while this one runs and replace
    // `lastTranscripts`, so the texts of this one go to its own list.
    const transcripts = [];
    this.lastTranscripts = transcripts;
    const pieces = splitWav(bytes, this.sampleRate);
    const local = this._startLocal(pieces, cfg, timing, this.now(), this.dictionary.current(), transcripts);
    const settle = this._trackModel(timing, "Microsoft (live)", this.now());
    let transcript;
    try {
      transcript = await rec.session.finish();
    } catch (err) {
      settle("failed", err);
      // Nothing is typed yet, so the local text can take the place of the live text.
      const fallback = !rec.typedAny && local ? await local.catch(() => null) : null;
      if (fallback) {
        fallback.model.typed = true;
        rec.pending = "";
        rec.lane.push(fallback.text);
        timing.text = fallback.text;
        await this._closeLane(rec.lane, fallback.text, mode, cfg, timing);
        return;
      }
      this._flushLive(rec, true);
      await rec.lane.close();
      throw err;
    }
    settle(transcript ? "ok" : "empty", null, transcript).typed = Boolean(transcript);
    this._flushLive(rec, true);
    transcript = applyDictionary(transcript, this.dictionary.current());
    timing.text = transcript || null;
    if (transcript) transcripts.push({ label: "Microsoft", text: transcript });
    // The service streams the transcript as deltas; this only matters if it
    // ever sends the final transcript alone.
    if (!rec.typedAny && transcript) {
      rec.lane.push(transcript);
      rec.typedAny = true;
    }
    await this._closeLane(rec.lane, transcript || "", mode, cfg, timing);
  }

  // Ends a lane whose text was pushed as it came: adds the summary in summary
  // mode and records how long the rest of the typing took.
  async _closeLane(lane, text, mode, cfg, timing) {
    let chars = text.length;
    if (mode === "summary" && text) {
      const summary = await this._summarizeOrNotify(text, cfg, timing);
      if (summary) {
        const rest = separatorText(cfg.separator) + summary;
        lane.push(rest);
        chars += rest.length;
      }
    }
    const closeAt = this.now();
    await lane.close();
    timing.typingMs = this.now() - closeAt;
    timing.chars = chars;
  }

  // Asks every selected model at the same time and types one non-empty
  // transcript (see _pickWinner), or, with a merge model, one text written
  // from all of them (see _mergeTexts); later answers and failures are ignored.
  // Microsoft runs both its non-streaming model and, when a session ran during
  // the hold, the session's final transcript. The local model runs next to
  // them and is typed only when the cloud models are too slow or fail (see
  // _cloudOrLocal). A long recording goes to each model in pieces (see
  // long-audio.js).
  async _race(bytes, mode, cfg, rec, timing) {
    const models = cfg.transcriptionModels || ["mistral"];
    const transcripts = [];
    this.lastTranscripts = transcripts;
    const dict = await this.dictionary.load();
    const hints = dict.hints;
    const runs = [];
    const pieces = splitWav(bytes, this.sampleRate);
    const ask = (transcribe, opts) =>
      transcribeInPieces(pieces, (piece, pieceOpts) =>
        transcribe(piece, { ...opts, ...pieceOpts }).catch((err) => {
          // Google gives an error for audio without speech. One silent piece
          // must not lose the text of the others.
          if (pieces.length > 1 && err && err.code === "EMPTY") return "";
          throw err;
        })
      );
    const startedAt = this.now();
    const add = (label, provider, run, live = false) => {
      const primary = provider === cfg.primaryModel;
      runs.push({ primary, live, promise: this._runModel(timing, startedAt, label, primary, run, dict, transcripts) });
    };
    if (models.includes("mistral")) {
      add(
        "Mistral",
        "mistral",
        ask(this.transcribe, { apiKey: this.getApiKey(), model: cfg.model, language: cfg.language, hints })
      );
    }
    if (models.includes("google")) {
      add(
        "Google",
        "google",
        ask(this.googleTranscribe, { apiKey: this.getGoogleApiKey(), language: cfg.language, hints })
      );
    }
    if (models.includes("microsoft")) {
      add("Microsoft", "microsoft", ask(this.microsoftTranscribe, {
        apiKey: this.getMicrosoftApiKey(),
        endpoint: cfg.microsoftEndpoint,
        language: cfg.language,
        hints,
      }));
    }
    if (rec) add("Microsoft (live)", "microsoft", rec.session.finish(), true);
    const local = this._startLocal(pieces, cfg, timing, startedAt, dict, transcripts);

    let winner = local ? await this._cloudOrLocal(runs, local, startedAt, timing) : null;
    if (!winner) {
      winner =
        cfg.mergeModel && runs.length > 1
          ? await this._mergeTexts(runs, dict, cfg, timing, startedAt, mode, transcripts)
          : await this._pickWinner(runs, timing, startedAt);
    }
    // Every cloud model failed: the local text is the answer. When they only
    // heard nothing, nothing is typed, as without the local model.
    if (!winner && local) {
      const settled = await Promise.allSettled(runs.map((run) => run.promise));
      if (settled.some((s) => s.reason)) winner = await local.catch(() => null);
    }
    if (!winner) {
      // Every model failed or heard nothing; the first real error is reported.
      const settled = await Promise.allSettled(runs.map((run) => run.promise));
      const failure = settled.map((result) => result.reason).find(Boolean);
      if (failure) throw failure;
      return;
    }
    winner.model.typed = true;
    if (!winner.streamed) await this._typeResult(winner.text, mode, cfg, timing);
  }

  // Resolves with { model, text } of one model. An empty transcript rejects
  // with null, so a faster silent answer does not hide a slower real one.
  _runModel(timing, startedAt, label, primary, run, dict, transcripts) {
    const settle = this._trackModel(timing, label, startedAt, primary);
    return run.then(
      (raw) => {
        const t = applyDictionary(raw, dict);
        const model = settle(t ? "ok" : "empty", null, raw);
        if (!t) return Promise.reject(null);
        transcripts.push({ label, text: t });
        return { model, text: t };
      },
      (err) => {
        settle("failed", err);
        throw err;
      }
    );
  }

  // Asks the local model next to the cloud models. Returns null when the local
  // fallback is switched off or its server is not running.
  _startLocal(pieces, cfg, timing, startedAt, dict, transcripts) {
    if (!cfg.localFallback || !this.local || !this.local.ready()) return null;
    // One piece at a time: the local server works on one request at a time.
    const run = transcribeInPieces(
      pieces,
      (piece, pieceOpts) => this.local.transcribe(piece, { language: cfg.language, ...pieceOpts }),
      1
    );
    const promise = this._runModel(timing, startedAt, LOCAL_LABEL, false, run, dict, transcripts);
    promise.catch(() => {});
    return promise;
  }

  // Resolves with the local text when no cloud text came within the patience
  // of the local model, or with null when a cloud text came first or every
  // cloud model failed.
  async _cloudOrLocal(runs, local, startedAt, timing) {
    const never = new Promise(() => {});
    const fallback = local.then(async (winner) => {
      const elapsed = this.now() - startedAt;
      const patience = Math.max(elapsed * LOCAL_PATIENCE, LOCAL_MIN_WAIT_MS) - elapsed;
      await this.wait(patience);
      return { winner, patience };
    }, () => never);
    const first = await Promise.race([firstText(runs).then(() => null), fallback]);
    if (!first) return null;
    timing.cloudWaitMs = first.patience;
    return first.winner;
  }

  // Resolves with the run whose text is typed, or with null when no model gave
  // a text. Without a primary model the first text wins. With one, the text of
  // the primary wins if it comes before the limit: PRIMARY_PATIENCE times the
  // answer time of the first other model. A primary that fails or hears
  // nothing ends the wait immediately.
  async _pickWinner(runs, timing, startedAt) {
    const preferred = runs.filter((run) => run.primary);
    const others = runs.filter((run) => !run.primary);
    if (preferred.length === 0 || others.length === 0) return firstText(runs);

    const fromPrimary = firstText(preferred);
    const fromOthers = firstText(others);
    const early = await Promise.race([
      fromPrimary.then((winner) => ({ primary: winner })),
      fromOthers.then((winner) => ({ other: winner })),
    ]);
    if ("primary" in early) return early.primary || fromOthers;
    if (!early.other) return fromPrimary;

    const waitFrom = this.now();
    const timedOut = {};
    const late = await Promise.race([
      fromPrimary,
      this.wait((waitFrom - startedAt) * (PRIMARY_PATIENCE - 1)).then(() => timedOut),
    ]);
    timing.primaryWaitMs = this.now() - waitFrom;
    return late === timedOut || late === null ? early.other : late;
  }

  // Resolves like _pickWinner. Waits for the texts of all models, at most
  // MERGE_PATIENCE times the answer time of the first one, and gives them to
  // the merge model. One text, or a merge that fails before its first words,
  // gives the text of the primary model if it came, else the first text. The
  // merged text is typed while it streams in; the result then has
  // `streamed: true`, also when the merge broke off after some words. The live
  // Microsoft text is ready at the release, so it does not start the clock.
  async _mergeTexts(runs, dict, cfg, timing, startedAt, mode, transcripts) {
    const arrived = [];
    const all = Promise.allSettled(runs.map((run) => run.promise.then((winner) => arrived.push(winner))));
    const timed = runs.filter((run) => !run.live);
    if (!(await firstText(timed)) && !(await firstText(runs))) return null;

    const waitFrom = this.now();
    await Promise.race([all, this.wait((waitFrom - startedAt) * (MERGE_PATIENCE - 1))]);
    timing.mergeWaitMs = this.now() - waitFrom;
    // Later texts are not merged.
    const texts = [...arrived];
    if (texts.length === 1) return texts[0];

    // The merged text is typed while it streams in, like live Microsoft text;
    // for the clipboard it is collected and copied at the end.
    const lane = timing.clipboard ? this._clipboardLane() : this.mergeLanes.open();
    // The fields of a live record (see _flushLive); `typed` collects the text
    // pushed to the lane.
    const out = {
      lane: {
        push(text) {
          out.typed += text;
          lane.push(text);
        },
      },
      pending: "",
      typedAny: false,
      typed: "",
    };
    await this._mergeOrNotify(texts, dict, cfg, timing, out);
    if (!out.typedAny) {
      lane.discard();
      return texts.find((t) => t.model.primary) || texts[0];
    }
    transcripts.push({ label: "Merged", text: out.typed });
    for (const t of texts) t.model.typed = true;
    timing.text = out.typed;
    await this._closeLane(lane, out.typed, mode, cfg, timing);
    return { model: texts[0].model, text: out.typed, streamed: true };
  }

  // Streams the merged text into `out` (see _flushLive). Tells the user when
  // the merge fails; text typed before that stays.
  async _mergeOrNotify(texts, dict, cfg, timing, out) {
    const startedAt = this.now();
    const limit = mergeLimit(Math.max(...texts.map((t) => t.text.length)));
    let tooLong = false;
    timing.mergeText = "";
    const onDelta = (delta) => {
      timing.mergeText += delta;
      if (timing.mergeText.length > limit) {
        tooLong = true;
        throw new Error("merged text too long");
      }
      out.pending += out.typedAny || out.pending ? delta : delta.trimStart();
      // Spaces at the end wait for more text, so a finished text never ends in one.
      const body = out.pending.trimEnd();
      const tail = out.pending.slice(body.length);
      out.pending = body;
      this._flushLive(out);
      out.pending += tail;
    };
    let failure = null;
    try {
      const parts = texts.map((t) => `<transcript model="${t.model.label}">\n${t.text}\n</transcript>`);
      if (dict.hints.length > 0) parts.unshift(`<dictionary>\n${dict.hints.join("\n")}\n</dictionary>`);
      await this._chat(cfg.mergeModel, MERGE_PROMPT, parts.join("\n\n"), MERGE_TIMEOUT_MS, onDelta);
    } catch (err) {
      console.error("VoiceTyper: merge failed", err);
      timing.mergeFailed = true;
      failure = err;
    }
    timing.mergeMs = this.now() - startedAt;
    // The words held back for the dictionary belong to the text, unless the
    // model ran away.
    if (!tooLong) {
      out.pending = out.pending.trimEnd();
      if (out.typedAny || !failure) this._flushLive(out, true);
    }
    if (!failure) return;
    if (!out.typedAny) this.notify("VoiceTyper", "Merge failed — typed one transcript");
    else if (tooLong) this.notify("VoiceTyper", "The merge model wrote too much — typing stopped");
    else this.notify("VoiceTyper", "Merge stopped — the text may be incomplete");
  }

  async _typeResult(text, mode, cfg, timing) {
    const summary = mode === "summary" ? await this._summarizeOrNotify(text, cfg, timing) : null;
    const full = summary ? text + separatorText(cfg.separator) + summary : text;
    const startedAt = this.now();
    if (timing.clipboard) this._copyResult(full, "Transcript copied to the clipboard");
    else if (summary) await this._safeType(() => this.typer.typeParts([text, summary], cfg.separator));
    else await this._safeType(() => this.typer.type(text));
    timing.typingMs = this.now() - startedAt;
    timing.chars = full.length;
    timing.text = text;
  }

  // Returns the summary, or null after telling the user it failed.
  async _summarizeOrNotify(text, cfg, timing) {
    const startedAt = this.now();
    try {
      timing.summaryText = await this._chat(cfg.summaryModel, cfg.summaryPrompt, text);
      return timing.summaryText;
    } catch (err) {
      console.error("VoiceTyper: summarization failed", err);
      this.notify("VoiceTyper", "Summary failed — typed transcript only");
      timing.summaryFailed = true;
      return null;
    } finally {
      timing.summaryMs = this.now() - startedAt;
    }
  }

  // Sends `text` to a chat model: "google/<id>", or "mistral/<id>" or "<id>"
  // for Mistral.
  _chat(modelId, prompt, text, timeoutMs = 10000, onDelta = null) {
    const isGoogle = modelId.startsWith("google/");
    const chatFn = isGoogle ? this.googleSummarize : this.summarize;
    return chatFn(text, {
      apiKey: isGoogle ? this.getGoogleApiKey() : this.getApiKey(),
      model: modelId.replace(/^(google|mistral)\//, ""),
      prompt,
      timeoutMs,
      maxAttempts: 1,
      onDelta,
    });
  }

  async _safeType(fn) {
    try {
      await fn();
    } catch (err) {
      if (err && err.code === "MODIFIER_HELD") {
        this._divertToClipboard(err.remaining || "");
        return;
      }
      console.error("VoiceTyper: typing failed", err);
      this.notify("VoiceTyper", "Typing failed");
    }
  }

  // Collects the text of a streamed merge and copies it when the lane closes.
  _clipboardLane() {
    let text = "";
    return {
      push: (part) => {
        text += part;
      },
      discard() {},
      close: async () => this._copyResult(text, "Transcript copied to the clipboard"),
    };
  }

  _copyResult(text, message) {
    try {
      this.copyToClipboard(text);
      this.notify("VoiceTyper", message);
    } catch (err) {
      console.error("VoiceTyper: clipboard write failed", err);
      this.notify("VoiceTyper", "Could not copy to the clipboard");
    }
  }

  // One transcript is copied as it is; several are labelled by model.
  _copyTranscripts() {
    const list = this.lastTranscripts;
    if (list.length === 0) {
      this.notify("VoiceTyper", "No transcript to copy yet");
      return;
    }
    const text = list.length === 1 ? list[0].text : list.map((t) => `[${t.label}]\n${t.text}`).join("\n\n");
    this._copyResult(text, list.length === 1 ? "Transcript copied" : `${list.length} transcripts copied`);
  }

  // Typing stopped because Shift, Ctrl, Alt or Win stayed down; continuing
  // would have typed shortcuts instead of text.
  _divertToClipboard(text) {
    if (text && this.copyToClipboard) {
      try {
        this.copyToClipboard(text);
        this.notify("VoiceTyper", "A modifier key was held — the rest of the text is on the clipboard");
        return;
      } catch (err) {
        console.error("VoiceTyper: clipboard write failed", err);
      }
    }
    this.notify("VoiceTyper", "A modifier key was held — typing stopped");
  }

  _errorMessage(err) {
    const provider = PROVIDER_LABELS[err && err.name] || "Mistral";
    switch (err && err.code) {
      case "NO_API_KEY":
        return `Set your ${provider} API key in Settings`;
      case "NO_ENDPOINT":
        return "Set your Microsoft endpoint in Settings";
      case "NOT_FOUND":
        return "Microsoft endpoint or deployment not found — check Settings";
      case "UNAUTHORIZED":
        return `Invalid ${provider} API key`;
      case "RATE_LIMIT":
        return "Rate limited — try again";
      case "TOO_LARGE":
        return "Recording too long for Google — try a shorter dictation";
      case "TIMEOUT":
        return `${provider} transcription timed out`;
      case "NETWORK":
        return "Network error — check your connection";
      default:
        return "Transcription failed";
    }
  }
}

module.exports = { Controller };
