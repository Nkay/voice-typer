const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { pipeline } = require("stream/promises");
const { spawn: defaultSpawn } = require("child_process");

// The local fallback model: Cohere Transcribe 2 Nano (Apache 2.0), quantized
// to Q4_K, served by CrispASR (MIT). Both downloads are pinned and checked.
const RUNTIME = {
  version: "0.8.57",
  url: "https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.57/crispasr-windows-x86_64-cpu.zip",
  sha256: "08beddf6eb2fed9e4c099211945e0ddb591c16b8825edee46b664a2b2d04807e",
  exe: path.join("crispasr-windows-x86_64-cpu", "crispasr.exe"),
};
const MODEL = {
  file: "cohere-transcribe-2-nano-q4_k.gguf",
  url:
    "https://huggingface.co/cstr/cohere-transcribe-2.0-nano-GGUF/resolve/" +
    "9a191d6b52e9f34aeb69411cb801c0ec4931f857/cohere-transcribe-2-nano-q4_k.gguf",
  sha256: "8371a9b6f043166d2775094de78bf070f949959abb5739be247c5300b8deb3b6",
  size: 283641920,
};

const READY_TIMEOUT_MS = 30000;
const MAX_RESTARTS = 5;

function defaultThreads() {
  return Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2)));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// Windows 10 and later have bsdtar, which also reads zip files.
function extractZip(zipPath, destDir, spawn) {
  const tar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  return new Promise((resolve, reject) => {
    const child = spawn(tar, ["-xf", zipPath, "-C", destDir], { windowsHide: true, stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`tar exited with code ${code}`))));
  });
}

// Downloads `url` to `dest`, checks the SHA-256 and reports the progress
// (0 to 1). A partial file never has the final name.
async function download(url, dest, sha256, { fetchImpl, onProgress }) {
  const res = await fetchImpl(url);
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  const part = `${dest}.part`;
  const hash = crypto.createHash("sha256");
  let done = 0;
  try {
    await pipeline(
      res.body,
      async function* (chunks) {
        for await (const chunk of chunks) {
          hash.update(chunk);
          done += chunk.length;
          if (total) onProgress(done / total);
          yield chunk;
        }
      },
      fs.createWriteStream(part)
    );
  } catch (err) {
    fs.rmSync(part, { force: true });
    throw err;
  }
  if (hash.digest("hex") !== sha256) {
    fs.rmSync(part, { force: true });
    throw new Error("Download is damaged (checksum mismatch)");
  }
  fs.renameSync(part, dest);
}

function createLocalAsr({
  dir,
  fetchImpl = fetch,
  spawn = defaultSpawn,
  unzip = (zip, dest) => extractZip(zip, dest, spawn),
  getFreePort = freePort,
  wait = (ms) => new Promise((r) => setTimeout(r, ms)),
  threads = defaultThreads(),
  onStatus = () => {},
  runtime = RUNTIME,
  model = MODEL,
}) {
  const runtimeDir = path.join(dir, `crispasr-${runtime.version}`);
  const exePath = path.join(runtimeDir, runtime.exe);
  const modelPath = path.join(dir, model.file);

  let status = { state: "off", progress: null, error: null, restarting: false };
  let enabled = false;
  let generation = 0;
  let child = null;
  let server = null;
  let restarts = 0;
  // The running download. A switch off and on again waits for it instead of
  // starting a second one into the same files.
  let installing = null;

  const setStatus = (next) => {
    status = { progress: null, error: null, restarting: false, ...next };
    onStatus(status);
  };

  const installed = () => {
    if (!fs.existsSync(exePath)) return false;
    try {
      return fs.statSync(modelPath).size === model.size;
    } catch {
      return false;
    }
  };

  async function install() {
    fs.mkdirSync(dir, { recursive: true });
    // The runtime is small; the model is about 95 % of the download.
    const progress = (base, share) => (p) => {
      if (enabled) setStatus({ state: "installing", progress: base + p * share });
    };
    if (!fs.existsSync(exePath)) {
      const zip = path.join(dir, "crispasr.zip");
      await download(runtime.url, zip, runtime.sha256, { fetchImpl, onProgress: progress(0, 0.05) });
      const tmp = `${runtimeDir}.tmp`;
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      await unzip(zip, tmp);
      fs.rmSync(zip, { force: true });
      fs.rmSync(runtimeDir, { recursive: true, force: true });
      fs.renameSync(tmp, runtimeDir);
    }
    if (!installed()) {
      await download(model.url, modelPath, model.sha256, { fetchImpl, onProgress: progress(0.05, 0.95) });
    }
  }

  async function launch(gen) {
    setStatus({ state: "starting" });
    const port = await getFreePort();
    if (gen !== generation) return;
    const apiKey = crypto.randomBytes(24).toString("hex");
    const args = ["--server", "-m", modelPath, "--host", "127.0.0.1", "--port", String(port), "-t", String(threads),
      "-l", "auto", "--transcript-mode", "clean"];
    const proc = spawn(exePath, args, {
      env: { ...process.env, CRISPASR_API_KEYS: apiKey },
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    child = proc;
    let tail = "";
    if (proc.stderr) proc.stderr.on("data", (d) => (tail = (tail + d).slice(-2000)));
    let exited = false;
    let reason = null;
    // A process that cannot start sends "error" and maybe no "exit".
    const onEnd = (what) => {
      if (exited) return;
      exited = true;
      if (child === proc) child = null;
      if (gen !== generation) return;
      server = null;
      console.error(`VoiceTyper: local model ended (${what})`, tail);
      restart(gen, reason || `The local model stopped (${what})`);
    };
    proc.on("error", (err) => onEnd(err && err.message));
    proc.on("exit", (code) => onEnd(`code ${code}`));

    const url = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (!exited && gen === generation) {
      try {
        const res = await fetchImpl(`${url}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) break;
      } catch {
        // Not listening yet.
      }
      if (Date.now() > deadline) {
        reason = "The local model did not start in time";
        proc.kill();
        return;
      }
      await wait(100);
    }
    if (exited || gen !== generation) return;
    server = { url, apiKey };
    setStatus({ state: "ready" });
  }

  function restart(gen, message) {
    if (!enabled || gen !== generation) return;
    restarts += 1;
    if (restarts > MAX_RESTARTS) {
      setStatus({ state: "failed", error: message });
      return;
    }
    setStatus({ state: "failed", error: `${message} — restarting`, restarting: true });
    wait(Math.min(30000, 1000 * 2 ** restarts)).then(() => {
      if (enabled && gen === generation && !child) launch(gen).catch((err) => restart(gen, err.message));
    });
  }

  async function run(gen) {
    try {
      if (!installed()) {
        setStatus({ state: "installing", progress: 0 });
        installing = installing || install().finally(() => (installing = null));
        await installing;
      }
      if (gen !== generation) return;
      await launch(gen);
    } catch (err) {
      if (gen !== generation) return;
      console.error("VoiceTyper: local model failed", err);
      setStatus({ state: "failed", error: err.message });
    }
  }

  function kill() {
    server = null;
    if (child) {
      child.kill();
      child = null;
    }
  }

  return {
    // Installs the model if needed and starts the server. Calling it again
    // while it runs changes nothing.
    enable() {
      if (enabled && status.state !== "failed") return;
      enabled = true;
      restarts = 0;
      generation += 1;
      kill();
      run(generation);
    },
    disable() {
      enabled = false;
      generation += 1;
      kill();
      setStatus({ state: "off" });
    },
    server: () => server,
    status: () => status,
  };
}

module.exports = { createLocalAsr };
