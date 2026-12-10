import { describe, it, expect } from "vitest";
import { splitWav, transcribeInPieces } from "../src/shared/long-audio.js";
import { wavOf } from "../src/shared/wav.js";

const RATE = 1000;

// A WAV of `seconds` at 1000 samples per second, loud except in `quiet`
// ([from, to] in seconds).
function wav(seconds, quiet = []) {
  const body = new Uint8Array(seconds * RATE * 2);
  const view = new DataView(body.buffer);
  for (let i = 0; i < seconds * RATE; i++) {
    const t = i / RATE;
    const silent = quiet.some(([from, to]) => t >= from && t < to);
    view.setInt16(i * 2, silent ? 0 : 1000, true);
  }
  return wavOf(body, RATE);
}

const secondsOf = (piece) => (piece.length - 44) / (RATE * 2);

describe("splitWav", () => {
  it("gives a short recording back as it is", () => {
    const bytes = wav(100);
    expect(splitWav(bytes, RATE, 100)).toEqual([bytes]);
    expect(splitWav(bytes, RATE, 100)[0]).toBe(bytes);
  });

  it("does not cut off a last piece of a few seconds", () => {
    expect(splitWav(wav(108), RATE, 100)).toHaveLength(1);
  });

  it("cuts a long recording into pieces that are WAV files of the same audio", () => {
    const bytes = wav(250);
    const pieces = splitWav(bytes, RATE, 100);

    expect(pieces.map(secondsOf)).toEqual([99.9, 99.9, 50.2]);
    for (const piece of pieces) {
      expect(String.fromCharCode(...piece.subarray(0, 4))).toBe("RIFF");
      expect(new DataView(piece.buffer).getUint32(24, true)).toBe(RATE);
      expect(new DataView(piece.buffer).getUint32(40, true)).toBe(piece.length - 44);
    }
    expect(pieces.reduce((sum, p) => sum + p.length - 44, 0)).toBe(bytes.length - 44);
  });

  it("cuts in a pause near the end of a piece, not through speech", () => {
    const pieces = splitWav(wav(250, [[90, 91]]), RATE, 100);

    expect(secondsOf(pieces[0])).toBeGreaterThan(90);
    expect(secondsOf(pieces[0])).toBeLessThan(91);
  });

  it("reads a recording that starts at an offset of its buffer", () => {
    const bytes = wav(250);
    const shifted = new Uint8Array(bytes.length + 3);
    shifted.set(bytes, 3);

    expect(splitWav(shifted.subarray(3), RATE, 100).map(secondsOf)).toEqual([99.9, 99.9, 50.2]);
  });
});

describe("transcribeInPieces", () => {
  it("sends one piece as it is, with no other timeout", async () => {
    const calls = [];
    const text = await transcribeInPieces(["a"], async (piece, opts) => {
      calls.push([piece, opts]);
      return "text";
    });

    expect(text).toBe("text");
    expect(calls).toEqual([["a", {}]]);
  });

  it("joins the texts in the order of the pieces and leaves out silent pieces", async () => {
    const delays = { a: 20, b: 0, c: 5, d: 0 };
    const text = await transcribeInPieces(["a", "b", "c", "d"], async (piece) => {
      await new Promise((r) => setTimeout(r, delays[piece]));
      return piece === "b" ? "" : piece.toUpperCase();
    });

    expect(text).toBe("A C D");
  });

  it("sends at most the given number of pieces at the same time", async () => {
    let running = 0;
    let most = 0;
    await transcribeInPieces(["a", "b", "c", "d", "e"], async () => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      return "x";
    }, 2);

    expect(most).toBe(2);
  });

  it("tries a failed piece a second time", async () => {
    let calls = 0;
    const text = await transcribeInPieces(["a", "b"], async (piece) => {
      if (piece === "b" && calls++ === 0) throw new Error("once");
      return piece;
    });

    expect(text).toBe("a b");
  });

  it("fails when a piece fails twice, and sends no more pieces", async () => {
    const sent = [];
    const run = transcribeInPieces(["a", "b", "c"], async (piece) => {
      sent.push(piece);
      throw new Error(`no ${piece}`);
    }, 1);

    await expect(run).rejects.toThrow("no a");
    expect(sent).toEqual(["a", "a"]);
  });
});
