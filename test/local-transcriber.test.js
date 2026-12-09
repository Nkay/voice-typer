import { describe, it, expect } from "vitest";
import { transcribe } from "../src/shared/local-transcriber.js";

const server = { url: "http://127.0.0.1:40123", apiKey: "k3y" };
const json = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });

describe("local transcriber", () => {
  it("posts the WAV with the API key and returns the text", async () => {
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push({ url, opts });
      return json({ text: " Hallo Welt. " });
    };
    const text = await transcribe(new Uint8Array(46), { server, language: "de", fetchImpl });

    expect(text).toBe("Hallo Welt.");
    expect(calls[0].url).toBe("http://127.0.0.1:40123/inference");
    expect(calls[0].opts.headers).toEqual({ Authorization: "Bearer k3y" });
    expect(calls[0].opts.body.get("language")).toBe("de");
    expect(calls[0].opts.body.get("file")).toBeInstanceOf(Blob);
  });

  it("asks for automatic language detection by default", async () => {
    let body;
    const fetchImpl = async (_url, opts) => {
      body = opts.body;
      return json({ text: "Hi." });
    };
    await transcribe(new Uint8Array(46), { server, fetchImpl });
    expect(body.get("language")).toBe("auto");
  });

  it("fails on an answer without text", async () => {
    const fetchImpl = async () => json({ segments: [] });
    await expect(transcribe(new Uint8Array(46), { server, fetchImpl })).rejects.toMatchObject({ code: "BAD_RESPONSE" });
  });

  it("fails without a running server", async () => {
    await expect(transcribe(new Uint8Array(46), {})).rejects.toMatchObject({ code: "NOT_READY" });
  });

  it("fails on an HTTP error and on a network error", async () => {
    await expect(transcribe(new Uint8Array(46), { server, fetchImpl: async () => json({}, 500) })).rejects.toMatchObject({
      code: "HTTP",
    });
    const down = async () => {
      throw new Error("ECONNREFUSED");
    };
    await expect(transcribe(new Uint8Array(46), { server, fetchImpl: down })).rejects.toMatchObject({ code: "NETWORK" });
  });
});
