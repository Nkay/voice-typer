import { describe, it, expect } from "vitest";
import EventEmitter from "events";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { createLocalAsr } from "../src/main/localAsr.js";

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const ZIP = Buffer.from("zip-bytes");
const GGUF = Buffer.from("model-bytes");
const RUNTIME = { version: "9.9.9", url: "https://x/runtime.zip", sha256: sha(ZIP), exe: path.join("bin", "crispasr.exe") };
const MODEL = { file: "model.gguf", url: "https://x/model.gguf", sha256: sha(GGUF), size: GGUF.length };

const flush = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

function response(buf, status = 200) {
  return {
    ok: status === 200,
    status,
    headers: { get: (h) => (h === "content-length" ? String(buf.length) : null) },
    body: (async function* () {
      yield buf.subarray(0, 3);
      yield buf.subarray(3);
    })(),
  };
}

function harness({ files = { [RUNTIME.url]: ZIP, [MODEL.url]: GGUF }, healthy = true, getFreePort } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voicetyper-local-"));
  const statuses = [];
  const spawned = [];
  const waits = [];
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    if (url.endsWith("/health")) {
      if (!healthy) throw new Error("ECONNREFUSED");
      return { ok: true };
    }
    return response(files[url]);
  };
  const spawn = (exe, args, opts) => {
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      proc.emit("exit", null);
    };
    spawned.push({ exe, args, opts, proc });
    return proc;
  };
  const unzip = async (_zip, dest) => {
    fs.mkdirSync(path.join(dest, "bin"), { recursive: true });
    fs.writeFileSync(path.join(dest, "bin", "crispasr.exe"), "exe");
  };
  const waitsDone = [];
  const wait = (ms) => {
    waits.push(ms);
    return new Promise((resolve) => waitsDone.push(resolve));
  };
  const asr = createLocalAsr({
    dir,
    fetchImpl,
    spawn,
    unzip,
    getFreePort: getFreePort || (async () => 40123),
    wait,
    threads: 6,
    onStatus: (s) => statuses.push(s),
    runtime: RUNTIME,
    model: MODEL,
  });
  const exePath = path.join(dir, `crispasr-${RUNTIME.version}`, RUNTIME.exe);
  const modelPath = path.join(dir, MODEL.file);
  return { asr, dir, exePath, modelPath, statuses, spawned, waits, fetched, waitsDone };
}

describe("local model", () => {
  it("downloads and checks both files, then starts the server on 127.0.0.1 with a random API key", async () => {
    const h = harness();
    h.asr.enable();
    await flush();

    expect(h.fetched.slice(0, 2)).toEqual([RUNTIME.url, MODEL.url]);
    expect(fs.readFileSync(h.modelPath)).toEqual(GGUF);
    expect(fs.existsSync(h.exePath)).toBe(true);
    expect(fs.readdirSync(h.dir).filter((f) => f.endsWith(".part") || f.endsWith(".zip"))).toEqual([]);

    const [{ exe, args, opts }] = h.spawned;
    expect(exe).toBe(h.exePath);
    expect(args).toEqual(expect.arrayContaining(["--server", "--host", "127.0.0.1", "--port", "40123", "-t", "6"]));
    expect(args.join(" ")).toContain(`-m ${h.modelPath}`);
    expect(opts.env.CRISPASR_API_KEYS).toMatch(/^[0-9a-f]{48}$/);
    expect(h.asr.server()).toEqual({ url: "http://127.0.0.1:40123", apiKey: opts.env.CRISPASR_API_KEYS });
    expect(h.asr.status().state).toBe("ready");
    expect(h.statuses.some((s) => s.state === "installing" && s.progress > 0)).toBe(true);
  });

  it("does not download again when both files are there", async () => {
    const h = harness();
    h.asr.enable();
    await flush();
    h.asr.disable();
    const before = h.fetched.filter((u) => !u.endsWith("/health")).length;

    h.asr.enable();
    await flush();
    expect(h.fetched.filter((u) => !u.endsWith("/health")).length).toBe(before);
    expect(h.spawned).toHaveLength(2);
  });

  it("keeps no file and fails when a download does not match its checksum", async () => {
    const h = harness({ files: { [RUNTIME.url]: ZIP, [MODEL.url]: Buffer.from("tampered!!!") } });
    h.asr.enable();
    await flush();

    expect(h.asr.status()).toMatchObject({ state: "failed", error: expect.stringContaining("checksum") });
    expect(fs.existsSync(h.modelPath)).toBe(false);
    expect(fs.existsSync(`${h.modelPath}.part`)).toBe(false);
    expect(h.spawned).toEqual([]);
    expect(h.asr.server()).toBeNull();
  });

  it("stops the server when switched off", async () => {
    const h = harness();
    h.asr.enable();
    await flush();
    h.asr.disable();

    expect(h.spawned[0].proc.killed).toBe(true);
    expect(h.asr.server()).toBeNull();
    expect(h.asr.status().state).toBe("off");
  });

  it("restarts the server after a crash, after a wait", async () => {
    const h = harness();
    h.asr.enable();
    await flush();
    h.spawned[0].proc.emit("exit", 3);
    await flush();

    expect(h.asr.server()).toBeNull();
    expect(h.asr.status()).toMatchObject({ state: "failed", restarting: true });
    expect(h.waits).toContain(2000);

    h.waitsDone.splice(0).forEach((resolve) => resolve());
    await flush();
    expect(h.spawned).toHaveLength(2);
    expect(h.asr.status().state).toBe("ready");
  });

  it("gives up after five crashes in a row", async () => {
    const h = harness();
    h.asr.enable();
    await flush();
    for (let i = 0; i < 6; i++) {
      h.spawned.at(-1).proc.emit("exit", 3);
      await flush();
      h.waitsDone.splice(0).forEach((resolve) => resolve());
      await flush();
    }

    expect(h.spawned).toHaveLength(6);
    expect(h.asr.status()).toMatchObject({ state: "failed", restarting: false });
  });

  it("does not start twice when switched on twice", async () => {
    const h = harness();
    h.asr.enable();
    h.asr.enable();
    await flush();

    expect(h.fetched.filter((u) => !u.endsWith("/health"))).toEqual([RUNTIME.url, MODEL.url]);
    expect(h.spawned).toHaveLength(1);
  });

  it("downloads once and starts once when switched off and on during the download", async () => {
    const h = harness();
    h.asr.enable();
    h.asr.disable();
    h.asr.enable();
    await flush();

    expect(h.fetched.filter((u) => !u.endsWith("/health"))).toEqual([RUNTIME.url, MODEL.url]);
    expect(fs.readFileSync(h.modelPath)).toEqual(GGUF);
    expect(h.spawned).toHaveLength(1);
    expect(h.asr.status().state).toBe("ready");
  });

  it("starts no server when switched off while it looks for a port", async () => {
    let givePort;
    const h = harness({ getFreePort: () => new Promise((resolve) => (givePort = resolve)) });
    h.asr.enable();
    await flush();

    h.asr.disable();
    givePort(40123);
    await flush();

    expect(h.spawned).toEqual([]);
    expect(h.asr.status().state).toBe("off");
  });

  it("fails and keeps no file when the download cannot be written", async () => {
    const h = harness();
    fs.mkdirSync(`${h.modelPath}.part`, { recursive: true });
    h.asr.enable();
    await flush();

    expect(h.asr.status().state).toBe("failed");
    expect(fs.existsSync(h.modelPath)).toBe(false);
    expect(h.spawned).toEqual([]);
  });
});
