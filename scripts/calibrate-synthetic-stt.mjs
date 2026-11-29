// macOS: node --env-file=.dev.vars.voice scripts/calibrate-synthetic-stt.mjs
// Fixed synthetic text, recognition-only WebSockets. No call or assistant API.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import {
  SttTurns,
  classifyRecipientTurn,
} from "../workers/voice/src/turns.mjs";
import { MuLawEncoder, decodeMuLaw } from "../workers/voice/src/audio.mjs";

if (!process.env.TELNYX_API_KEY)
  throw Error("Set the local recognition credential");
const model = process.argv.includes("--flux") ? "flux-multi" : "nova-3";
const work = mkdtempSync(join(tmpdir(), "ppa-synthetic-stt-"));
const fixtures = {
  ja: {
    voice: "Kyoko",
    hold: "少々お待ちください。",
    back: "お待たせしました。",
    filler: "えっと",
    correction: "違います。金曜日です。",
    details: /金曜/,
    spelling: "エー、ビー、シー。",
    contextual: "最初の三文字は、エー、ビー、シーです。",
    letters: /abc|エー?ビー?シー?/i,
  },
  it: {
    voice: "Alice",
    hold: "Attenda un momento.",
    back: "Grazie per l'attesa.",
    filler: "Ehm",
    correction: "Scusi, volevo dire venerdì.",
    details: /venerd/i,
    spelling: "A, bi, ci.",
    contextual: "Le prime tre lettere sono A, bi, ci.",
    letters: /abc|abici/i,
  },
  en: {
    voice: "Samantha",
    hold: "Please hold the line.",
    back: "Thank you for waiting.",
    filler: "Um",
    correction: "Excuse me, I meant Friday.",
    details: /friday/i,
    spelling: "A, B, C.",
    contextual: "The first three letters are A, B, C.",
    letters: /abc|aybeesee/i,
  },
};
function clip(language, suffix, words) {
  const voice = fixtures[language].voice;
  const base = join(work, language + suffix);
  execFileSync(
    "/usr/bin/say",
    ["-v", voice, "-r", "168", "-o", base + ".aiff", words],
    { stdio: "ignore" },
  );
  execFileSync(
    "/usr/bin/afconvert",
    [
      "-f",
      "WAVE",
      "-d",
      "LEI16@8000",
      "-c",
      "1",
      base + ".aiff",
      base + ".wav",
    ],
    { stdio: "ignore" },
  );
  const wave = readFileSync(base + ".wav");
  for (let pos = 12; pos + 8 <= wave.length;) {
    const size = wave.readUInt32LE(pos + 4);
    if (wave.toString("ascii", pos, pos + 4) === "data") {
      const data = wave.subarray(pos + 8, pos + 8 + size);
      let first = 0,
        last = data.length;
      while (first < last && Math.abs(data.readInt16LE(first)) < 65) first += 2;
      while (last > first && Math.abs(data.readInt16LE(last - 2)) < 65)
        last -= 2;
      if (last === first) throw Error("Synthetic voice silent or missing");
      return data.subarray(first, last);
    }
    pos += 8 + size + (size % 2);
  }
  throw Error("Missing PCM");
}
const silence = (ms) => Buffer.alloc(ms * 16);
function telephoneAudio(speech, pureNoise) {
  const data = Buffer.from(speech);
  let energy = 0,
    seed = 73;
  for (let p = 0; p < data.length; p += 2) energy += data.readInt16LE(p) ** 2;
  // Deterministic uniform noise at 16 dB SNR; noise-only test is ~58 RMS.
  const amplitude = pureNoise
    ? 100
    : Math.sqrt((2 * energy) / data.length) * Math.sqrt(3) * 10 ** (-16 / 20);
  for (let p = 0; p < data.length; p += 2) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const mixed = data.readInt16LE(p) + ((seed / 2 ** 32) * 2 - 1) * amplitude;
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(mixed))), p);
  }
  const encoder = new MuLawEncoder(8000);
  return decodeMuLaw(
    Buffer.concat([...encoder.append(data), ...encoder.drain(true)]),
  );
}
function observe(language, scenario, input) {
  const query = new URLSearchParams({
    transcription_engine: "Deepgram",
    model,
    language,
    input_format: "linear16",
    sample_rate: "8000",
    interim_results: "true",
  });
  if (model === "flux-multi") {
    query.set("eot_threshold", "0.8");
    query.set("eot_timeout_ms", "2000");
  }
  const endpoint =
    "wss://api.telnyx.com/v2/speech-to-text/transcription?" + query;
  return new Promise((resolve) => {
    const ws = new WebSocket(endpoint, {
      headers: { Authorization: "Bearer " + process.env.TELNYX_API_KEY },
      handshakeTimeout: 7000,
      maxPayload: 1 << 18,
    });
    let pump,
      done = false,
      offset = 0,
      speechEndTime;
    const observations = [];
    let textFrames = 0;
    const recognizer = new SttTurns({
      onStart() {},
      onInterim() {},
      onFinal(t) {
        observations.push({ t, at: performance.now() });
      },
    });
    function finish(status) {
      if (done) return;
      done = true;
      clearInterval(pump);
      clearTimeout(timeout);
      ws.terminate();
      const words = observations.map((x) => x.t).join(" ");
      const turns = observations.map((x) => classifyRecipientTurn(x.t));
      const sample = fixtures[language];
      const match =
        scenario === "noise"
          ? !observations.length
          : scenario === "hold"
            ? turns.some((t) => t.kind === "hold_request")
            : scenario === "return"
              ? turns.some((t) => t.kind === "hold_return")
              : scenario === "hesitation_correction"
                ? sample.details.test(words) && turns.some((t) => t.interrupt)
                : sample.letters.test(
                    words.normalize("NFKC").replace(/[\s、,.。・!?-]/g, ""),
                  );
      resolve({
        language,
        scenario,
        status,
        finals: observations.length,
        textFrames,
        matched: status === "ok" ? match : null,
        lastFinalFromSpeechEndMs:
          speechEndTime && observations.length
            ? Math.round(observations.at(-1).at - speechEndTime)
            : null,
      });
    }
    const timeout = setTimeout(() => finish("timeout"), 16500);
    ws.on("error", () => finish("transport_error"));
    ws.on("unexpected-response", (request, response) => {
      response.resume();
      request.destroy();
      finish("http_" + response.statusCode);
    });
    ws.on("close", () => finish("closed"));
    ws.on("message", (b) => {
      try {
        const frame = JSON.parse(b.toString());
        if (frame.errors || frame.type === "error")
          return finish("recognition_error");
        if (typeof frame.transcript === "string" && frame.transcript.trim())
          textFrames++;
        recognizer.accept(frame);
      } catch {
        finish("malformed_response");
      }
    });
    ws.on("open", () => {
      const tail = 3200 * 16;
      pump = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (offset >= input.length + tail) {
          finish("ok");
          return;
        }
        const packet = Buffer.alloc(320);
        if (offset < input.length)
          input.copy(packet, 0, offset, Math.min(input.length, offset + 320));
        ws.send(packet);
        offset += 320;
        if (!speechEndTime && offset >= input.length)
          speechEndTime = performance.now();
      }, 20);
    });
  });
}
function render(language) {
  const f = fixtures[language];
  const contextual = [
    "spelling_in_sentence",
    clip(language, "context", f.contextual),
  ];
  if (process.argv.includes("--context-only")) return [contextual];
  return [
    ["hold", clip(language, "hold", f.hold)],
    ["return", clip(language, "back", f.back)],
    [
      "hesitation_correction",
      Buffer.concat([
        clip(language, "filler", f.filler),
        silence(420),
        clip(language, "correction", f.correction),
      ]),
    ],
    ["spelling", clip(language, "letters", f.spelling)],
    ["noise", silence(1100)],
    contextual,
  ];
}
async function run({ language, inputs }) {
  const result = [];
  for (const [scenario, speech] of inputs) {
    const measured = await observe(
      language,
      scenario,
      // Start with a quiet line as in an established call. Do not mix WS
      // initialization clipping into the steady-state turn measurement.
      Buffer.concat([
        silence(1800),
        telephoneAudio(speech, scenario === "noise"),
      ]),
    );
    console.log(JSON.stringify(measured));
    result.push(measured);
    if (measured.status !== "ok") break;
  }
  return result;
}
try {
  // Pre-render all TTS before opening sockets. The OS renderer is synchronous.
  const batches = Object.keys(fixtures).map((language) => ({
    language,
    inputs: render(language),
  }));
  const results = (await Promise.all(batches.map(run))).flat();
  console.log(
    JSON.stringify({
      model,
      phoneCalls: 0,
      recognized: results.filter((r) => r.matched).length,
      tested: results.length,
      totalPlanned: batches.reduce(
        (total, batch) => total + batch.inputs.length,
        0,
      ),
      successfulSessions: results.filter((r) => r.status === "ok").length,
    }),
  );
  if (results.some((r) => r.status !== "ok")) process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
