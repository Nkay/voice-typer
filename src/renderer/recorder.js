// The captures that run, by id. A triple-tap recording goes on while normal
// dictations start and stop, so more than one can be open. Each capture has a
// microphone stream and an audio context of its own. The id is echoed with
// every chunk and the final PCM, so the main process can match them to the
// press that started the capture.
const captures = new Map();
// Streaming providers get the audio during the hold, in slices of about 50 ms:
// small enough for live text, large enough to keep the IPC traffic low.
const STREAM_SLICE_SECONDS = 0.05;

// Frees what `capture` opened so far. Opening the microphone takes time, and
// quick taps can stop a capture before it has opened it; startCapture then
// frees the rest when it gets there.
function release(capture) {
  if (capture.source) capture.source.disconnect();
  if (capture.node) capture.node.disconnect();
  if (capture.stream) capture.stream.getTracks().forEach((t) => t.stop());
  if (capture.context) capture.context.close();
  capture.source = capture.node = capture.stream = capture.context = null;
}

async function startCapture(opts) {
  const id = opts && opts.id != null ? opts.id : null;
  if (captures.has(id)) return;
  const capture = {
    id,
    chunks: [],
    streaming: Boolean(opts && opts.stream),
    streamBlocks: [],
    streamLength: 0,
    sampleRate: 48000,
    stream: null,
    context: null,
    source: null,
    node: null,
  };
  captures.set(id, capture);
  // False once this capture was stopped.
  const current = () => captures.get(id) === capture;
  const fail = (err) => {
    if (current()) captures.delete(id);
    release(capture);
    throw err;
  };

  const constraints = {
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      ...(opts && opts.micDeviceId ? { deviceId: { ideal: opts.micDeviceId } } : {}),
    },
  };
  capture.stream = await navigator.mediaDevices.getUserMedia(constraints).catch(fail);
  if (!current()) return release(capture);
  capture.context = new AudioContext();
  capture.sampleRate = capture.context.sampleRate;
  await capture.context.audioWorklet.addModule("recorder-worklet.js").catch(fail);
  if (!current()) return release(capture);
  capture.source = capture.context.createMediaStreamSource(capture.stream);
  capture.node = new AudioWorkletNode(capture.context, "recorder-processor");
  capture.node.port.onmessage = (e) => {
    if (!current()) return;
    capture.chunks.push(e.data);
    if (capture.streaming) {
      capture.streamBlocks.push(e.data);
      capture.streamLength += e.data.length;
      if (capture.streamLength >= capture.sampleRate * STREAM_SLICE_SECONDS) flushStream(capture);
    }
  };
  capture.source.connect(capture.node);
  // Do not connect to destination — we must not play the mic back.
}

function merge(blocks) {
  let total = 0;
  for (const b of blocks) total += b.length;
  const merged = new Float32Array(total);
  let offset = 0;
  for (const b of blocks) {
    merged.set(b, offset);
    offset += b.length;
  }
  return merged;
}

function flushStream(capture) {
  if (capture.streamLength === 0) return;
  const merged = merge(capture.streamBlocks);
  capture.streamBlocks = [];
  capture.streamLength = 0;
  window.capture.sendChunk(merged.buffer, capture.sampleRate, capture.id);
}

function stopCapture(capture) {
  // The last slice must go out before capture:pcm: the main process finishes
  // the stream when the WAV arrives.
  if (capture.streaming) flushStream(capture);
  captures.delete(capture.id);
  const merged = merge(capture.chunks);
  capture.chunks = [];
  window.capture.sendPcm(merged.buffer, capture.sampleRate, capture.id);
  release(capture);
}

window.capture.onStart((opts) => {
  startCapture(opts).catch((err) => console.error(err));
});
// Without an id, every capture stops.
window.capture.onStop((id) => {
  for (const capture of [...captures.values()]) {
    if (id == null || capture.id === id) stopCapture(capture);
  }
});
