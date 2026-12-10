import { describe, it, expect } from "vitest";
import path from "path";
import os from "os";
import fs from "fs";
import { boot } from "../src/main/boot.js";

function fakeDeps() {
  // Memoized so it returns the SAME directory every time app.getPath("userData")
  // is called within one boot() — letting a test pre-write a key.enc at a path
  // it can predict — while still being a fresh, unique directory per test.
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "voicetyper-boot-"));
  const captured = {
    readyCb: null,
    tray: null,
    notifications: [],
    handlers: {},
    userDataDir,
    setKeysCalls: [],
    // The file name each window loaded, and every message sent to a window.
    loaded: [],
    sent: [],
  };

  class FakeBrowserWindow {
    constructor() {
      this.webContents = { send: (...args) => captured.sent.push(args) };
    }
    loadFile(file) {
      captured.loaded.push(path.basename(file));
    }
    setMenuBarVisibility() {}
    focus() {}
    isDestroyed() {
      return false;
    }
  }
  class FakeTray {
    constructor() {
      captured.tray = this;
      this.menus = [];
    }
    setContextMenu(menu) {
      this.menus.push(menu);
    }
    setImage() {}
    setToolTip() {}
    destroy() {}
  }
  class FakeNotification {
    static isSupported() {
      return true;
    }
    constructor(opts) {
      captured.notifications.push(opts);
    }
    show() {}
  }

  const deps = {
    app: {
      requestSingleInstanceLock: () => true,
      // Thenable instead of a real promise so tests can run the ready
      // callback synchronously and observe a throw instead of an
      // unhandled rejection.
      whenReady: () => ({ then: (cb) => (captured.readyCb = cb) }),
      getPath: () => userDataDir,
      setLoginItemSettings: () => {},
      on: () => {},
      quit: () => {},
    },
    BrowserWindow: FakeBrowserWindow,
    Tray: FakeTray,
    Menu: { buildFromTemplate: (template) => template },
    nativeImage: { createFromPath: () => ({}) },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(s),
      decryptString: (b) => String(b),
    },
    ipcMain: {
      on: () => {},
      handle: (channel, handler) => (captured.handlers[channel] = handler),
    },
    Notification: FakeNotification,
    createListener: () => ({
      addListener() {},
      setKeys: (names) => captured.setKeysCalls.push(names),
      kill() {},
    }),
    keyboard: { config: {} },
    Key: { LeftShift: "LeftShift", Enter: "Enter" },
    fetchChatModels: async () => ["mistral-large-latest", "mistral-small-latest"],
    fetchGeminiModels: async () => ["gemini-2.5-flash", "gemini-3.7-flash"],
  };
  return { deps, captured };
}

describe("boot wiring", () => {
  it("runs the ready sequence without throwing and attaches a tray menu", () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    expect(captured.readyCb).toBeTypeOf("function");

    expect(() => captured.readyCb()).not.toThrow();

    const menu = captured.tray.menus.at(-1);
    expect(menu).toBeDefined();
    const labels = menu.map((item) => item.label);
    expect(labels).toContain("Settings…");
    expect(labels).toContain("Quit");
    expect(menu.find((item) => item.label === "Paused").checked).toBe(false);
  });

  it("toggling pause from the tray menu rebuilds it with the new state", () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    const pauseItem = captured.tray.menus.at(-1).find((item) => item.label === "Paused");
    pauseItem.click();

    const rebuilt = captured.tray.menus.at(-1).find((item) => item.label === "Paused");
    expect(rebuilt.checked).toBe(true);
  });

  it("keeps booting and notifies when the hotkey listener fails to start", () => {
    const { deps, captured } = fakeDeps();
    deps.createListener = () => {
      throw new Error("native listener unavailable");
    };
    boot(deps);

    expect(() => captured.readyCb()).not.toThrow();
    expect(captured.tray.menus.length).toBeGreaterThan(0);
    expect(
      captured.notifications.some(
        (n) => n.body === "Hotkey listener failed to start — recording is disabled."
      )
    ).toBe(true);
  });

  it("settings:get returns the key catalog", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:get"]();
    expect(Array.isArray(result.keys)).toBe(true);
    expect(result.keys.some((k) => k.name === "RIGHT ALT")).toBe(true);
    expect(result.keys.some((k) => k.name === "F24")).toBe(true);
    expect(result.config.summaryModifier).toBe("RIGHT SHIFT");
  });

  it("settings:get reports no models and no error when there is no API key", async () => {
    const { deps, captured } = fakeDeps();
    let fetched = 0;
    deps.fetchChatModels = async () => {
      fetched++;
      return [];
    };
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:get"]();
    expect(result.hasKey).toBe(false);
    expect(result.models).toBeNull();
    expect(result.modelsError).toBeNull();
    expect(fetched).toBe(0);
  });

  it("settings:save rejects a modifier that collides with the record key and saves nothing", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: { recordKey: "LEFT CTRL", summaryModifier: "LEFT CTRL" },
      apiKey: "sk-should-not-be-saved",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/record key/i);

    const after = await captured.handlers["settings:get"]();
    expect(after.config.recordKey).toBe("RIGHT ALT");

    // "Saves nothing" means all the way down: no config file, no persisted
    // API key, and the hotkey listener was never re-targeted.
    expect(fs.existsSync(path.join(captured.userDataDir, "config.json"))).toBe(false);
    expect(fs.existsSync(path.join(captured.userDataDir, "key.enc"))).toBe(false);
    expect(captured.setKeysCalls).toEqual([]);
  });

  it("settings:save accepts a valid modifier and reports ok", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: { recordKey: "RIGHT ALT", summaryModifier: "F13", separator: "dash" },
      apiKey: "",
    });

    expect(result.ok).toBe(true);

    const after = await captured.handlers["settings:get"]();
    expect(after.config.summaryModifier).toBe("F13");
    expect(after.config.separator).toBe("dash");
  });

  it("settings:save accepts an empty summaryModifier as a deliberate opt-out", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: { recordKey: "RIGHT ALT", summaryModifier: "" },
      apiKey: "",
    });

    expect(result.ok).toBe(true);

    const after = await captured.handlers["settings:get"]();
    expect(after.config.summaryModifier).toBe("");
  });

  it("settings:save fetches models once a key is supplied", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: { recordKey: "RIGHT ALT", summaryModifier: "F13" },
      apiKey: "sk-test",
    });

    expect(result.ok).toBe(true);
    expect(result.models).toEqual(["mistral/mistral-large-latest", "mistral/mistral-small-latest"]);
    expect(result.modelsError).toBeNull();
  });

  it("records a model fetch failure as a message instead of throwing", async () => {
    const { deps, captured } = fakeDeps();
    deps.fetchChatModels = async () => {
      const err = new Error("Invalid Mistral API key");
      err.code = "UNAUTHORIZED";
      throw err;
    };
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: { recordKey: "RIGHT ALT", summaryModifier: "F13" },
      apiKey: "sk-bad",
    });

    expect(result.ok).toBe(true);
    expect(result.models).toBeNull();
    expect(result.modelsError).toMatch(/Invalid Mistral API key/);
  });

  it("fetches models once at startup when a key already exists, and settings:get joins the in-flight fetch instead of starting a second one", async () => {
    const { deps, captured } = fakeDeps();
    // A key.enc written exactly as secrets.js/setKey + the fake safeStorage
    // would produce it, so secrets.hasKey() is true when boot runs.
    fs.writeFileSync(path.join(captured.userDataDir, "key.enc"), Buffer.from("test-api-key"));

    let fetchCalls = 0;
    let resolveFetch;
    deps.fetchChatModels = () => {
      fetchCalls++;
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    };

    boot(deps);
    captured.readyCb();
    expect(fetchCalls).toBe(1);

    // settings:get fires while the startup fetch is still pending.
    const pending = captured.handlers["settings:get"]();
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchCalls).toBe(1); // joined, not duplicated

    resolveFetch(["mistral-large-latest", "mistral-small-latest"]);
    const result = await pending;

    expect(fetchCalls).toBe(1);
    expect(result.models).toEqual(["mistral/mistral-large-latest", "mistral/mistral-small-latest"]);
    expect(result.modelsError).toBeNull();
  });

  it("does not let a failed startup fetch poison later attempts (Fix 1 regression)", async () => {
    const { deps, captured } = fakeDeps();
    fs.writeFileSync(path.join(captured.userDataDir, "key.enc"), Buffer.from("test-api-key"));

    let calls = 0;
    deps.fetchChatModels = async () => {
      calls++;
      if (calls === 1) throw new Error("offline at launch");
      return ["mistral-large-latest"];
    };

    boot(deps);
    captured.readyCb();
    // Let the startup fetch's rejection be observed and the memo cleared.
    await new Promise((r) => setTimeout(r, 0));

    const result = await captured.handlers["settings:get"]();

    expect(calls).toBe(2);
    expect(result.models).toEqual(["mistral/mistral-large-latest"]);
    expect(result.modelsError).toBeNull();
  });

  it("settings:get returns hasGoogleKey", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:get"]();
    expect("hasGoogleKey" in result).toBe(true);
    expect(result.hasGoogleKey).toBe(false);
  });

  it("settings:get returns merged models with provider prefixes", async () => {
    const { deps, captured } = fakeDeps();
    fs.writeFileSync(path.join(captured.userDataDir, "key.enc"), Buffer.from("mistral-key"));
    fs.writeFileSync(path.join(captured.userDataDir, "google-key.enc"), Buffer.from("google-key"));
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:get"]();
    expect(result.models).toContain("mistral/mistral-large-latest");
    expect(result.models).toContain("mistral/mistral-small-latest");
    expect(result.models).toContain("google/gemini-2.5-flash");
    expect(result.models).toContain("google/gemini-3.7-flash");
  });

  it("settings:save stores the Google API key", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: { recordKey: "RIGHT ALT", summaryModifier: "F13" },
      apiKey: "",
      googleApiKey: "goog-test-key",
    });
    expect(result.ok).toBe(true);

    const after = await captured.handlers["settings:get"]();
    expect(after.hasGoogleKey).toBe(true);
  });

  it("settings:save rejects the Google model without a Google key", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: { recordKey: "RIGHT ALT", summaryModifier: "F13", transcriptionModels: ["google"] },
      apiKey: "",
      googleApiKey: "",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Google API key/i);
  });

  it("settings:save rejects google/ summary model without a Google key", async () => {
    const { deps, captured } = fakeDeps();
    fs.writeFileSync(path.join(captured.userDataDir, "key.enc"), Buffer.from("mistral-key"));
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: {
        recordKey: "RIGHT ALT",
        summaryModifier: "F13",
        transcriptionModels: ["mistral"],
        summaryModel: "google/gemini-3.7-flash",
      },
      apiKey: "",
      googleApiKey: "",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Google API key/i);
  });

  it("settings:save rejects a google/ merge model without a Google key", async () => {
    const { deps, captured } = fakeDeps();
    fs.writeFileSync(path.join(captured.userDataDir, "key.enc"), Buffer.from("mistral-key"));
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: {
        recordKey: "RIGHT ALT",
        summaryModifier: "F13",
        transcriptionModels: ["mistral"],
        mergeModel: "google/gemini-flash-lite",
      },
      apiKey: "",
      googleApiKey: "",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("Google API key is required for this merge model.");
  });

  it("settings:save rejects a Mistral merge model without a Mistral key", async () => {
    const { deps, captured } = fakeDeps();
    fs.writeFileSync(path.join(captured.userDataDir, "google-key.enc"), Buffer.from("gk"));
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: {
        recordKey: "RIGHT ALT",
        summaryModifier: "F13",
        transcriptionModels: ["google"],
        summaryModel: "google/gemini-3.7-flash",
        mergeModel: "mistral/mistral-small-latest",
      },
      apiKey: "",
      googleApiKey: "",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("Mistral API key is required for this merge model.");
  });

  it("settings:save accepts the Google model when Google key exists", async () => {
    const { deps, captured } = fakeDeps();
    fs.writeFileSync(path.join(captured.userDataDir, "google-key.enc"), Buffer.from("gk"));
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: { recordKey: "RIGHT ALT", summaryModifier: "F13", transcriptionModels: ["google"] },
      apiKey: "",
      googleApiKey: "",
    });
    expect(result.ok).toBe(true);
    expect(result.models).toBeDefined();
  });

  it("save stores the primary model", async () => {
    const { deps, captured } = fakeDeps();
    fs.writeFileSync(path.join(captured.userDataDir, "key.enc"), Buffer.from("mk"));
    fs.writeFileSync(path.join(captured.userDataDir, "google-key.enc"), Buffer.from("gk"));
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: {
        recordKey: "RIGHT ALT",
        summaryModifier: "F13",
        transcriptionModels: ["mistral", "google"],
        primaryModel: "google",
      },
      apiKey: "",
      googleApiKey: "",
    });

    expect(result.ok).toBe(true);
    expect((await captured.handlers["settings:get"]()).config.primaryModel).toBe("google");
  });

  it("fetches models from both providers when both keys exist", async () => {
    const { deps, captured } = fakeDeps();
    fs.writeFileSync(path.join(captured.userDataDir, "key.enc"), Buffer.from("mk"));
    fs.writeFileSync(path.join(captured.userDataDir, "google-key.enc"), Buffer.from("gk"));

    let mistralCalls = 0;
    let googleCalls = 0;
    deps.fetchChatModels = async () => { mistralCalls++; return ["mistral-small-latest"]; };
    deps.fetchGeminiModels = async () => { googleCalls++; return ["gemini-3.7-flash"]; };

    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:get"]();
    expect(mistralCalls).toBe(1);
    expect(googleCalls).toBe(1);
    expect(result.models).toContain("mistral/mistral-small-latest");
    expect(result.models).toContain("google/gemini-3.7-flash");
  });

  it("settings:save stores the Microsoft key and endpoint for the Microsoft model", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: {
        recordKey: "RIGHT ALT",
        summaryModifier: "F13",
        transcriptionModels: ["microsoft"],
        microsoftEndpoint: "https://res.services.ai.azure.com/",
      },
      apiKey: "",
      googleApiKey: "",
      microsoftApiKey: "ms-key",
    });
    expect(result.ok).toBe(true);

    const after = await captured.handlers["settings:get"]();
    expect(after.hasMicrosoftKey).toBe(true);
    expect(after.config.transcriptionModels).toEqual(["microsoft"]);
    expect(after.config.microsoftEndpoint).toBe("https://res.services.ai.azure.com");
    expect(fs.existsSync(path.join(captured.userDataDir, "microsoft-key.enc"))).toBe(true);
  });

  it("settings:save rejects the Microsoft model without a key or endpoint", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    const noKey = await captured.handlers["settings:save"](null, {
      config: {
        recordKey: "RIGHT ALT",
        summaryModifier: "F13",
        transcriptionModels: ["microsoft"],
        microsoftEndpoint: "https://res.services.ai.azure.com",
      },
      microsoftApiKey: "",
    });
    expect(noKey.ok).toBe(false);
    expect(noKey.error).toMatch(/Microsoft API key/i);

    const noEndpoint = await captured.handlers["settings:save"](null, {
      config: { recordKey: "RIGHT ALT", summaryModifier: "F13", transcriptionModels: ["microsoft"] },
      microsoftApiKey: "ms-key",
    });
    expect(noEndpoint.ok).toBe(false);
    expect(noEndpoint.error).toMatch(/Microsoft endpoint is required/i);
  });

  it("settings:save rejects a malformed Microsoft endpoint even when it is not in use", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: {
        recordKey: "RIGHT ALT",
        summaryModifier: "F13",
        microsoftEndpoint: "https://res.services.ai.azure.com/mai/v1/realtime",
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/must look like/i);
  });

  it("settings:save requires the key of every checked model", async () => {
    const { deps, captured } = fakeDeps();
    fs.writeFileSync(path.join(captured.userDataDir, "google-key.enc"), Buffer.from("gk"));
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: {
        recordKey: "RIGHT ALT",
        summaryModifier: "F13",
        transcriptionModels: ["mistral", "google", "microsoft"],
        microsoftEndpoint: "https://res.services.ai.azure.com",
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Microsoft API key/i);
  });

  it("settings:save rejects an empty model selection", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    const result = await captured.handlers["settings:save"](null, {
      config: { recordKey: "RIGHT ALT", summaryModifier: "F13", transcriptionModels: [] },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/at least one transcription model/i);
  });

  it("registers the streamed-chunk IPC channel", () => {
    const { deps, captured } = fakeDeps();
    const channels = [];
    deps.ipcMain.on = (channel) => channels.push(channel);
    boot(deps);
    captured.readyCb();
    expect(channels).toContain("capture:pcm");
    expect(channels).toContain("capture:chunk");
  });
});

describe("boot dictionary file", () => {
  const validConfig = (extra) => ({
    recordKey: "RIGHT ALT",
    summaryModifier: "RIGHT SHIFT",
    transcriptionModels: ["mistral"],
    ...extra,
  });

  function bootWithDialog(dialog) {
    const { deps, captured } = fakeDeps();
    const opened = [];
    deps.dialog = dialog;
    deps.shell = { openPath: async (p) => (opened.push(p), "") };
    deps.env = { OneDriveCommercial: path.join(captured.userDataDir, "OneDrive - Firma") };
    boot(deps);
    captured.readyCb();
    return { captured, opened };
  }

  it("creates a new file from the template in the OneDrive folder and never overwrites one", async () => {
    let defaultPath;
    const { captured } = bootWithDialog({
      showSaveDialog: async (_win, opts) => {
        defaultPath = opts.defaultPath;
        return { canceled: false, filePath: path.join(captured.userDataDir, "dict.txt") };
      },
    });
    expect(captured.handlers).toHaveProperty("dictionary:create");
    const result = await captured.handlers["dictionary:create"]();
    expect(defaultPath).toBe(path.join(captured.userDataDir, "OneDrive - Firma", "VoiceTyper dictionary.txt"));
    expect(result.info).toEqual({ ok: true, terms: 0, corrections: 0 });
    fs.writeFileSync(result.path, "chax\n");
    const again = await captured.handlers["dictionary:create"]();
    expect(fs.readFileSync(again.path, "utf8")).toBe("chax\n");
    expect(again.info).toMatchObject({ terms: 1 });
  });

  it("saves only a path that the user selected and then lets the Settings window open it", async () => {
    const { captured, opened } = bootWithDialog({ showOpenDialog: async () => ({ canceled: false, filePaths: [] }) });
    const file = path.join(captured.userDataDir, "dict.txt");
    fs.writeFileSync(file, "chax\n");

    const refused = await captured.handlers["settings:save"]({}, { config: validConfig({ dictionaryPath: file }) });
    expect(refused.ok).toBe(false);
    expect(await captured.handlers["dictionary:open"]({}, file)).toBe("This file cannot be opened.");

    const { captured: c2, opened: opened2 } = bootWithDialog({
      showOpenDialog: async () => ({ canceled: false, filePaths: [file] }),
    });
    const chosen = await c2.handlers["dictionary:choose"]();
    expect(chosen).toEqual({ path: file, info: { ok: true, terms: 1, corrections: 0 } });
    const saved = await c2.handlers["settings:save"]({}, { config: validConfig({ dictionaryPath: file }) });
    expect(saved.ok).toBe(true);
    expect(await c2.handlers["dictionary:open"]({}, file)).toBe("");
    expect(opened2).toEqual([file]);
    expect(opened).toEqual([]);
  });

  it("returns null when the user cancels the dialog", async () => {
    const { captured } = bootWithDialog({ showOpenDialog: async () => ({ canceled: true, filePaths: [] }) });
    expect(await captured.handlers["dictionary:choose"]()).toBeNull();
  });
});

describe("timing history window", () => {
  const storedEntry = {
    at: 1000,
    live: false,
    recordMs: 6400,
    audioMs: 80,
    queueMs: 0,
    models: [{ label: "Mistral", ms: 1210, status: "ok", typed: true }],
    summaryMs: null,
    summaryFailed: false,
    typingMs: 2550,
    chars: 412,
    totalMs: 3900,
  };

  const openHistory = (captured) =>
    captured.tray.menus.at(-1).find((item) => item.label === "Timing history…").click();

  it("opens from the tray menu", () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    openHistory(captured);

    expect(captured.loaded).toContain("history.html");
  });

  it("opens only one window", () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    openHistory(captured);
    openHistory(captured);

    expect(captured.loaded.filter((file) => file === "history.html")).toHaveLength(1);
  });

  it("get returns the stored dictations as display rows", async () => {
    const { deps, captured } = fakeDeps();
    fs.writeFileSync(path.join(captured.userDataDir, "timings.json"), JSON.stringify([storedEntry]), "utf8");
    boot(deps);
    captured.readyCb();

    const list = await captured.handlers["history:get"]();

    expect(list).toHaveLength(1);
    expect(list[0].at).toBe(1000);
    expect(list[0].rows.map((r) => r.label)).toEqual(["audio ready", "queue wait", "Mistral", "typing"]);
  });

  it("clear empties the history and updates the open window", async () => {
    const { deps, captured } = fakeDeps();
    fs.writeFileSync(path.join(captured.userDataDir, "timings.json"), JSON.stringify([storedEntry]), "utf8");
    boot(deps);
    captured.readyCb();
    openHistory(captured);

    await captured.handlers["history:clear"]();

    expect(await captured.handlers["history:get"]()).toEqual([]);
    expect(captured.sent).toContainEqual(["history:changed", []]);
  });

  it("a change without an open window sends nothing", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();

    await captured.handlers["history:clear"]();

    expect(captured.sent.filter(([channel]) => channel === "history:changed")).toEqual([]);
  });

  it("gives the window the audio of a recording, and nothing for another file", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();
    const dir = path.join(captured.userDataDir, "recordings");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "2026-11-15_16-05-19-007.wav"), "RIFF");

    expect((await captured.handlers["history:audio"]({}, "2026-11-15_16-05-19-007")).toString()).toBe("RIFF");
    expect(await captured.handlers["history:audio"]({}, "../config")).toBeNull();
  });

  it("transcribes a recording again for the window, and nothing for another file", async () => {
    const { deps, captured } = fakeDeps();
    boot(deps);
    captured.readyCb();
    const dir = path.join(captured.userDataDir, "recordings");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "2026-11-15_16-05-19-007.wav"), Buffer.alloc(44 + 32000));

    expect(await captured.handlers["history:retry"]({}, "../config")).toBe(false);
    expect(await captured.handlers["history:retry"]({}, "2026-11-15_16-05-19-007")).toBe(true);

    const list = await captured.handlers["history:get"]();
    expect(list).toHaveLength(1);
    expect(list[0].summary).toContain("recorded 1.0 s · retry · ");
    expect(list[0].recording).toBe("2026-11-15_16-05-19-007");
  });

  it("creates and opens the recordings folder", async () => {
    const { deps, captured } = fakeDeps();
    const opened = [];
    deps.shell = { openPath: async (p) => (opened.push(p), "") };
    boot(deps);
    captured.readyCb();

    await captured.handlers["history:open-folder"]();

    const dir = path.join(captured.userDataDir, "recordings");
    expect(opened).toEqual([dir]);
    expect(fs.existsSync(dir)).toBe(true);
  });
});
