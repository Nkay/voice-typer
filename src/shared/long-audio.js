const { wavOf } = require("./wav.js");

// A recording longer than this goes to the models in pieces. One request with
// an hour of audio is too large for every provider: the upload does not end
// before the timeout. A piece of five minutes also fits the inline limit of
// Google (see google-transcriber.js).
const PIECE_SECONDS = 300;

// The last piece can be this much longer, so it is never only a moment long.
const SLACK_SECONDS = 10;

// A cut is made at the quietest moment in this long before the end of a piece,
// so it does not go through a word.
const SEARCH_SECONDS = 20;
const FRAME_SECONDS = 0.2;

// Each piece gets this long, and a second try. The second try is made here,
// so the model makes none of its own.
const PIECE_TIMEOUT_MS = 120000;

// The pieces of one model that are sent at the same time.
const PARALLEL = 3;

// The middle of the quietest frame between the byte offsets `from` and `to` of
// the PCM in `view`; of equally quiet frames, the last one.
function quietPoint(view, from, to, frame) {
  let best = to;
  let least = Infinity;
  for (let at = from; at + frame <= to; at += frame) {
    let energy = 0;
    for (let i = at; i < at + frame; i += 2) energy += Math.abs(view.getInt16(i, true));
    if (energy <= least) {
      least = energy;
      best = at + (frame >> 2) * 2;
    }
  }
  return best;
}

// The WAV files to send for one recording, in order: the recording itself, or
// its pieces when it is long.
function splitWav(wavBytes, sampleRate = 16000, pieceSeconds = PIECE_SECONDS) {
  const bytesOf = (seconds) => Math.round(seconds * sampleRate) * 2;
  const max = bytesOf(pieceSeconds);
  const length = wavBytes.length - 44;
  const limit = max + bytesOf(SLACK_SECONDS);
  if (length <= limit) return [wavBytes];

  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset + 44, length);
  const search = Math.min(bytesOf(SEARCH_SECONDS), bytesOf(pieceSeconds / 2));
  const pieces = [];
  let start = 0;
  while (length - start > limit) {
    const cut = quietPoint(view, start + max - search, start + max, bytesOf(FRAME_SECONDS));
    pieces.push(wavOf(wavBytes.subarray(44 + start, 44 + cut), sampleRate));
    start = cut;
  }
  pieces.push(wavOf(wavBytes.subarray(44 + start), sampleRate));
  return pieces;
}

// Resolves with the transcript of all `pieces`. `send(piece, opts)` asks the
// model for one piece. One piece is sent as it is, so a normal dictation is one
// request, as before.
async function transcribeInPieces(pieces, send, parallel = PARALLEL) {
  if (pieces.length === 1) return send(pieces[0], {});
  const opts = { timeoutMs: PIECE_TIMEOUT_MS, maxAttempts: 1 };
  const texts = new Array(pieces.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < pieces.length) {
      const i = next++;
      try {
        texts[i] = await send(pieces[i], opts).catch(() => send(pieces[i], opts));
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, pieces.length) }, worker));
  return texts.filter(Boolean).join(" ");
}

module.exports = { splitWav, transcribeInPieces };
