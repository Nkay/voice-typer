const fs = require("fs");
const path = require("path");

const configModule = require("../shared/config.js");
const { encodeWav } = require("../shared/wav.js");
const { transcribe } = require("../shared/transcriber.js");
const { createSecrets } = require("./secrets.js");
const { Hotkey } = require("./hotkey.js");
const { createTyper } = require("./typer.js");
const { createTray } = require("./tray.js");
const { createRecorderBridge } = require("./recorderBridge.js");
const { Controller } = require("./controller.js");
const { summarize } = require("../shared/summarizer.js");
const { fetchChatModels: defaultFetchChatModels } = require("../shared/models.js");
const { transcribe: googleTranscribe } = require("../shared/google-transcriber.js");
const { summarize: googleSummarize } = require("../shared/google-summarizer.js");
const { fetchGeminiModels: defaultFetchGeminiModels } = require("../shared/google-models.js");
const { openStream: defaultOpenMicrosoftStream } = require("../shared/microsoft-streamer.js");
const { transcribe: microsoftTranscribe } = require("../shared/microsoft-transcriber.js");
const { normalizeEndpoint } = require("../shared/microsoft.js");
const { KEYS } = require("../shared/keys.js");
const { createTimingHistory } = require("./timingHistory.js");
const { createRecordings } = require("./recordings.js");
const { createLocalAsr } = require("./localAsr.js");
const { transcribe: localTranscribe } = require("../shared/local-transcriber.js");
const { describeTiming } = require("../shared/timing-format.js");
const { TEMPLATE, createDictionaryStore, describeDictionaryFile } = require("../shared/dictionary.js");

const DICTIONARY_FILTERS = [
  { name: "Text files", extensions: ["txt"] },
  { name: "All files", extensions: ["*"] },
];

// All Electron and native-module surfaces are injected so the wiring can be
// exercised in tests without an Electron runtime.
function boot({
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  safeStorage,
  ipcMain,
  Notification,
  createListener,
  keyboard,
  Key,
  fetchChatModels = defaultFetchChatModels,
  fetchGeminiModels = defaultFetchGeminiModels,
  openMicrosoftStream = defaultOpenMicrosoftStream,
  // True while Shift, Ctrl, Alt/AltGr or Win is physically down; typing waits.
  isModifierDown = () => false,
  clipboard = null,
  // Sends a run of characters at once; the typer falls back to keyboard.type.
  typeBlock,
  dialog = null,
  shell = null,
  env = process.env,
}) {
  // The pause nut-js makes before each key press and release (the default is
  // 300 ms). Text does not go through it; see typeBlock.
  keyboard.config.autoDelayMs = 2;

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  let state = { models: null, modelsError: null, modelsPromise: null };

  const notify = (title, body) => {
    if (Notification.isSupported()) new Notification({ title, body }).show();
  };

  // Cached because the Settings window may open repeatedly and the list rarely
  // changes. A failure is recorded as a message, never thrown: the app must boot
  // and record without a model list.
  const refreshModels = async () => {
    const hasMistral = state.secrets.hasKey();
    const hasGoogle = state.secrets.hasGoogleKey();

    if (!hasMistral && !hasGoogle) {
      state.models = null;
      state.modelsError = null;
      return;
    }

    const results = await Promise.allSettled([
      hasMistral
        ? fetchChatModels({ apiKey: state.secrets.getKey() })
        : Promise.resolve([]),
      hasGoogle
        ? fetchGeminiModels({ apiKey: state.secrets.getGoogleKey() })
        : Promise.resolve([]),
    ]);

    const mistralModels = results[0].status === "fulfilled" ? results[0].value : [];
    const googleModels = results[1].status === "fulfilled" ? results[1].value : [];
    const errors = [];
    if (results[0].status === "rejected" && hasMistral) {
      errors.push(`Mistral: ${results[0].reason?.message || "failed"}`);
    }
    if (results[1].status === "rejected" && hasGoogle) {
      errors.push(`Google: ${results[1].reason?.message || "failed"}`);
    }

    const merged = [
      ...mistralModels.map((id) => `mistral/${id}`),
      ...googleModels.map((id) => `google/${id}`),
    ].sort();

    state.models = merged.length > 0 ? merged : null;
    state.modelsError = errors.length > 0 ? errors.join("; ") : null;

    if (errors.length > 0) {
      state.modelsPromise = null;
    }
  };

  const modelsReady = () => {
    // Join the in-flight fetch rather than starting a second one.
    if (!state.modelsPromise) state.modelsPromise = refreshModels();
    return state.modelsPromise;
  };

  const createHiddenWindow = () => {
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(__dirname, "..", "renderer", "recorder-preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.loadFile(path.join(__dirname, "..", "renderer", "recorder.html"));
    return win;
  };

  // Opens the window of the folder src/<name>, or focuses it when it is open.
  const openWindow = (name, options) => {
    const key = `${name}Win`;
    if (state[key] && !state[key].isDestroyed()) {
      state[key].focus();
      return;
    }
    state[key] = new BrowserWindow({
      ...options,
      webPreferences: {
        preload: path.join(__dirname, "..", name, `${name}-preload.js`),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    state[key].setMenuBarVisibility(false);
    state[key].loadFile(path.join(__dirname, "..", name, `${name}.html`));
  };

  const openSettings = () =>
    openWindow("settings", { width: 420, height: 700, resizable: false, title: "VoiceTyper Settings" });

  const openHistory = () => openWindow("history", { width: 560, height: 640, title: "VoiceTyper Timing History" });

  const historyRows = () => state.history.list().map(describeTiming);

  app.whenReady().then(() => {
    const userData = app.getPath("userData");
    const configPath = path.join(userData, "config.json");
    const keyPath = path.join(userData, "key.enc");

    state.config = configModule.loadConfig(configPath);
    const googleKeyPath = path.join(userData, "google-key.enc");
    const microsoftKeyPath = path.join(userData, "microsoft-key.enc");
    state.secrets = createSecrets({
      safeStorage,
      filePath: keyPath,
      googleFilePath: googleKeyPath,
      microsoftFilePath: microsoftKeyPath,
    });

    if (state.secrets.hasKey() || state.secrets.hasGoogleKey()) {
      state.modelsPromise = refreshModels();
    }

    state.recordings = createRecordings({ dir: path.join(userData, "recordings") });
    state.history = createTimingHistory({
      filePath: path.join(userData, "timings.json"),
      // The dictation log next to the recording follows each change, and an
      // open history window follows each dictation as it happens.
      onChange: (entry) => {
        state.recordings.writeEntry(entry);
        if (state.historyWin && !state.historyWin.isDestroyed()) {
          state.historyWin.webContents.send("history:changed", historyRows());
        }
      },
    });

    app.setLoginItemSettings({ openAtLogin: state.config.autoLaunch });

    // Only the end of a download and a failure without a restart are notified.
    let downloaded = false;
    state.localAsr = createLocalAsr({
      dir: path.join(userData, "local-model"),
      onStatus: (status) => {
        if (status.state === "installing") downloaded = true;
        if (status.state === "off") downloaded = false;
        if (status.state === "ready" && downloaded) {
          downloaded = false;
          notify("VoiceTyper", "The local model is installed and ready");
        }
        if (status.state === "failed" && !status.restarting) {
          downloaded = false;
          notify("VoiceTyper", `Local model: ${status.error}`);
        }
        if (state.settingsWin && !state.settingsWin.isDestroyed()) {
          state.settingsWin.webContents.send("local:status", status);
        }
      },
    });
    if (state.config.localFallback) state.localAsr.enable();

    state.hiddenWin = createHiddenWindow();

    const recorder = createRecorderBridge({
      send: (channel, ...args) => state.hiddenWin.webContents.send(channel, ...args),
      encodeWav,
      // Renderer needs the currently-configured mic each time capture starts.
      getStartOpts: () => ({ micDeviceId: state.config.micDeviceId }),
    });
    ipcMain.on("capture:pcm", (_e, arrayBuffer, sampleRate, captureId) =>
      recorder.handlePcm(arrayBuffer, sampleRate, captureId)
    );
    ipcMain.on("capture:chunk", (_e, arrayBuffer, sampleRate, captureId) =>
      recorder.handleChunk(arrayBuffer, sampleRate, captureId)
    );

    state.hotkey = new Hotkey({
      recordKey: state.config.recordKey,
      summaryModifier: state.config.summaryModifier,
      createListener,
    });
    try {
      state.hotkey.start();
    } catch (err) {
      console.error("VoiceTyper: hotkey listener failed to start", err);
      notify("VoiceTyper", "Hotkey listener failed to start — recording is disabled.");
    }

    const typer = createTyper({
      keyboard,
      Key,
      typeBlock,
      isModifierDown,
      // Holding the record key (often AltGr) while live text waits is normal.
      isHoldActive: () => Boolean(state.controller && state.controller.isHolding()),
    });

    state.tray = createTray({
      Tray,
      Menu,
      nativeImage,
      iconDir: path.join(__dirname, "..", "..", "assets", "tray"),
      onTogglePause: () => state.controller.setPaused(!state.controller.isPaused()),
      onOpenSettings: openSettings,
      onOpenHistory: openHistory,
      onQuit: () => app.quit(),
      // createTray builds the menu once immediately, before the controller
      // below exists — report unpaused until it does.
      isPaused: () => (state.controller ? state.controller.isPaused() : false),
    });

    const dictionary = createDictionaryStore({
      getPath: () => state.config.dictionaryPath,
      onError: (message) => notify("VoiceTyper", message),
    });

    state.controller = new Controller({
      hotkey: state.hotkey,
      recorder,
      transcribe,
      googleTranscribe,
      summarize,
      googleSummarize,
      typer,
      tray: state.tray,
      getApiKey: () => state.secrets.getKey(),
      getGoogleApiKey: () => state.secrets.getGoogleKey(),
      getMicrosoftApiKey: () => state.secrets.getMicrosoftKey(),
      openMicrosoftStream,
      microsoftTranscribe,
      local: {
        ready: () => Boolean(state.localAsr.server()),
        transcribe: (bytes, opts) => localTranscribe(bytes, { ...opts, server: state.localAsr.server() }),
      },
      copyToClipboard: clipboard ? (text) => clipboard.writeText(text) : null,
      dictionary,
      history: state.history,
      recordings: state.recordings,
      getConfig: () => state.config,
      notify,
      minDurationMs: 200,
      minHoldMs: 1000,
      sampleRate: 16000,
    });
    state.controller.start();

    if (!state.secrets.hasKey() && !state.secrets.hasGoogleKey() && !state.secrets.hasMicrosoftKey()) {
      notify("VoiceTyper", "Set your API key in Settings (tray icon → Settings).");
    }

    // --- Timing history IPC ---
    ipcMain.handle("history:get", async () => historyRows());
    ipcMain.handle("history:clear", async () => state.history.clear());
    ipcMain.handle("history:audio", async (_e, name) => state.recordings.read(name));
    // Resolves when the text is on the clipboard; false when the audio is gone.
    ipcMain.handle("history:retry", async (_e, name) => {
      const bytes = await state.recordings.read(name);
      if (!bytes) return false;
      await state.controller.retry(bytes, name);
      return true;
    });
    ipcMain.handle("history:open-folder", async () => {
      fs.mkdirSync(state.recordings.dir, { recursive: true });
      return shell ? shell.openPath(state.recordings.dir) : "";
    });

    // --- Settings IPC ---
    ipcMain.handle("settings:get", async () => {
      if (state.secrets.hasKey() || state.secrets.hasGoogleKey()) await modelsReady();
      return {
        config: state.config,
        hasKey: state.secrets.hasKey(),
        hasGoogleKey: state.secrets.hasGoogleKey(),
        hasMicrosoftKey: state.secrets.hasMicrosoftKey(),
        keys: KEYS,
        models: state.models,
        modelsError: state.modelsError,
        localStatus: state.localAsr.status(),
      };
    });

    // --- Dictionary file ---
    // The Settings window can only open or describe a file that the user
    // selected in a dialog of this session or that the config already names.
    const allowedDictionaryPaths = new Set();
    const isAllowedDictionary = (p) =>
      typeof p === "string" && p.length > 0 && (p === state.config.dictionaryPath || allowedDictionaryPaths.has(p));
    // A synced folder first, so every PC with the same OneDrive finds the file.
    const dictionaryDir = () => {
      if (state.config.dictionaryPath) return path.dirname(state.config.dictionaryPath);
      return env.OneDriveCommercial || env.OneDrive || app.getPath("documents");
    };
    const chosen = async (filePath) => {
      allowedDictionaryPaths.add(filePath);
      return { path: filePath, info: await describeDictionaryFile(filePath) };
    };

    ipcMain.handle("settings:save", async (_e, { config, apiKey, googleApiKey, microsoftApiKey }) => {
      const candidate = configModule.mergeConfig(config);
      // mergeConfig silently disables an invalid modifier; re-check the raw
      // input so the user is told why rather than finding the summary
      // command quietly switched off.
      const modifierError = configModule.summaryModifierError(
        candidate.recordKey,
        config && config.summaryModifier
      );
      if (modifierError) return { ok: false, error: modifierError };

      // mergeConfig falls back to Mistral when no model is checked.
      if (config && Array.isArray(config.transcriptionModels) && config.transcriptionModels.length === 0) {
        return { ok: false, error: "Select at least one transcription model." };
      }

      // Validate model/key requirements
      const googleKeyChanged = typeof googleApiKey === "string" && googleApiKey.length > 0;
      const willHaveGoogleKey = googleKeyChanged || state.secrets.hasGoogleKey();
      const needs = candidate.transcriptionModels;
      if (needs.includes("google") && !willHaveGoogleKey) {
        return { ok: false, error: "Google API key is required for the Google transcription model." };
      }

      const rawEndpoint = config && typeof config.microsoftEndpoint === "string" ? config.microsoftEndpoint.trim() : "";
      if (rawEndpoint && !normalizeEndpoint(rawEndpoint)) {
        return {
          ok: false,
          error: "Microsoft endpoint must look like https://<resource>.services.ai.azure.com",
        };
      }
      const microsoftKeyChanged = typeof microsoftApiKey === "string" && microsoftApiKey.length > 0;
      if (needs.includes("microsoft")) {
        if (!microsoftKeyChanged && !state.secrets.hasMicrosoftKey()) {
          return { ok: false, error: "Microsoft API key is required for the Microsoft transcription model." };
        }
        if (!candidate.microsoftEndpoint) {
          return { ok: false, error: "Microsoft endpoint is required for the Microsoft transcription model." };
        }
      }
      if (candidate.summaryModel.startsWith("google/") && !willHaveGoogleKey) {
        return { ok: false, error: "Google API key is required for this summary model." };
      }
      if (candidate.mergeModel.startsWith("google/") && !willHaveGoogleKey) {
        return { ok: false, error: "Google API key is required for this merge model." };
      }
      // The merge runs at each dictation, so a missing key would fail each time.
      const willHaveMistralKey = (typeof apiKey === "string" && apiKey.length > 0) || state.secrets.hasKey();
      if (candidate.mergeModel && !candidate.mergeModel.startsWith("google/") && !willHaveMistralKey) {
        return { ok: false, error: "Mistral API key is required for this merge model." };
      }
      if (candidate.dictionaryPath && !isAllowedDictionary(candidate.dictionaryPath)) {
        return { ok: false, error: "Select the dictionary file with Choose… or New…." };
      }

      state.config = candidate;
      configModule.saveConfig(configPath, state.config);

      const keyChanged = typeof apiKey === "string" && apiKey.length > 0;
      if (keyChanged) state.secrets.setKey(apiKey);
      if (googleKeyChanged) state.secrets.setGoogleKey(googleApiKey);
      if (microsoftKeyChanged) state.secrets.setMicrosoftKey(microsoftApiKey);

      app.setLoginItemSettings({ openAtLogin: state.config.autoLaunch });
      if (state.config.localFallback) state.localAsr.enable();
      else state.localAsr.disable();
      state.hotkey.setBindings({
        recordKey: state.config.recordKey,
        summaryModifier: state.config.summaryModifier,
      });
      state.controller.refreshKeyState();

      if (keyChanged || googleKeyChanged) {
        state.modelsPromise = refreshModels();
        await state.modelsPromise;
      }

      return { ok: true, models: state.models, modelsError: state.modelsError };
    });

    // --- Dictionary file IPC ---
    ipcMain.handle("dictionary:choose", async () => {
      if (!dialog) return null;
      const result = await dialog.showOpenDialog(state.settingsWin, {
        title: "Select the dictionary file",
        defaultPath: dictionaryDir(),
        properties: ["openFile"],
        filters: DICTIONARY_FILTERS,
      });
      if (result.canceled || result.filePaths.length === 0) return null;
      return chosen(result.filePaths[0]);
    });

    ipcMain.handle("dictionary:create", async () => {
      if (!dialog) return null;
      const result = await dialog.showSaveDialog(state.settingsWin, {
        title: "Create a dictionary file",
        defaultPath: path.join(dictionaryDir(), "VoiceTyper dictionary.txt"),
        filters: DICTIONARY_FILTERS,
      });
      if (result.canceled || !result.filePath) return null;
      try {
        // "wx": an existing file is used as it is, never overwritten.
        fs.writeFileSync(result.filePath, TEMPLATE, { encoding: "utf8", flag: "wx" });
      } catch (err) {
        if (err.code !== "EEXIST") return { error: `Could not create the file: ${err.message}` };
      }
      return chosen(result.filePath);
    });

    ipcMain.handle("dictionary:open", async (_e, filePath) => {
      if (!shell || !isAllowedDictionary(filePath)) return "This file cannot be opened.";
      return shell.openPath(filePath);
    });

    ipcMain.handle("dictionary:describe", async (_e, filePath) => {
      if (!isAllowedDictionary(filePath)) return null;
      return describeDictionaryFile(filePath);
    });
  });

  app.on("second-instance", () => openSettings());
  app.on("window-all-closed", (event) => event.preventDefault());
  app.on("before-quit", () => {
    if (state.hotkey) state.hotkey.stop();
    if (state.tray) state.tray.destroy();
    if (state.localAsr) state.localAsr.disable();
  });
}

module.exports = { boot };
