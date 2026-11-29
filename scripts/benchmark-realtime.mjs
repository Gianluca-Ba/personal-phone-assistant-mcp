// Opt-in virtual Telnyx sessions. Only creates temporary unrouted assistants and
// closes its own profiles. No calls, webhooks, external tools or PSTN endpoints.
import WebSocket from "ws";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const candidates = [
  "nvidia/NVIDIA-NemotronLabs-VoiceChat-11B",
  "meta-llama/Llama-3.3-70B-Instruct",
  "zai-org/GLM-5.3",
  "zai-org/GLM-5.3-Flash",
  "zai-org/GLM-5.2",
  "moonshotai/Kimi-K3.1-Pro",
  "moonshotai/Kimi-K2.6",
  "google/gemma-4-31B-it",
  "openai/gpt-live-1",
  "openai/gpt-realtime-2.1",
  "openai/gpt-4.1",
  "openai/gpt-5.6-sol",
  "openai/gpt-6-luna",
];
const repeatWord = [
  ["it", "Alice", "Può ripetere soltanto la parola azzurro?", /azzurr/i],
  ["en", "Samantha", "Please repeat only the word turquoise.", /turquoise/i],
  ["ja", "Kyoko", "青色とだけ言ってください。", /青|あお/],
];
// Each rubric accepts common written and spoken forms, and rejects an
// answer that merely echoes both the superseded and final time.
const correctedTime = [
  [
    "it",
    "Alice",
    "Prima avevo detto le tre. Mi correggo, le quattro e un quarto. Ripeta solo l'orario finale.",
    /^(?!.*(?:tre|03:00|3:00)).*(?:quattro e (?:un quarto|quindici)|(?:0?4|16)[:.]15)/iu,
  ],
  [
    "en",
    "Samantha",
    "I said three o'clock. Correction, a quarter past four. Please repeat only the final time.",
    /^(?!.*(?:three|03:00|3:00)).*(?:quarter past four|four fifteen|(?:0?4|16)[:.]15)/iu,
  ],
  [
    "ja",
    "Kyoko",
    "三時とお伝えしましたが、四時十五分に変更します。最後の時刻だけを言ってください。",
    /^(?!.*(?:三時|[3３]時|[3３]:00)).*(?:(?:四|[4４])時(?:十五|[1１][5５])分|[4４][:：][1１][5５])/u,
  ],
];
const scenario = process.env.VOICE_PROBE_SCENARIO ?? "repeat_word";
if (!["repeat_word", "corrected_time"].includes(scenario))
  throw Error("Unknown synthetic scenario");
const phrases = scenario === "repeat_word" ? repeatWord : correctedTime;
const headers = {
  Authorization: "Bearer " + process.env.TELNYX_API_KEY,
  "Content-Type": "application/json",
};
if (!process.env.TELNYX_API_KEY)
  throw Error("Local Telnyx API credential required");
const base = "https://api.telnyx.com/v2/ai/assistants";
// Usage: provide a local TELNYX_API_KEY, TELNYX_LAB_KEY_REF and
// TELNYX_LAB_TTS_VOICE, or a VOICE_PROBE_REFERENCE_ASSISTANT_ID for a read-only
// lookup of the reference and voice. VOICE_PROBE_MODELS / VOICE_PROBE_LANGUAGES
// accept comma-separated IDs. VOICE_PROBE_INPUT=audio requires macOS speech
// and afconvert; transcript + assistant_chat require only Node and ws.
const work = mkdtempSync(join(tmpdir(), "virtual-voice-"));
function clip(language, voice, text) {
  const source = join(work, language + ".aiff"),
    raw = join(work, language + ".wav");
  execFileSync("/usr/bin/say", ["-v", voice, "-o", source, text]);
  execFileSync("/usr/bin/afconvert", [
    "-f",
    "WAVE",
    "-d",
    "LEI16@8000",
    "-c",
    "1",
    source,
    raw,
  ]);
  const b = readFileSync(raw);
  for (let p = 12; p + 8 <= b.length;) {
    const n = b.readUInt32LE(p + 4);
    if (b.toString("ascii", p, p + 4) === "data")
      return b.subarray(p + 8, p + 8 + n);
    p += 8 + n + (n % 2);
  }
  throw Error("No PCM");
}
const inputMode = process.env.VOICE_PROBE_INPUT || "transcript";
if (!["transcript", "audio", "assistant_chat"].includes(inputMode))
  throw Error("Invalid input mode");
function api(url, method = "GET", payload, timeoutMs = 30000) {
  return fetch(url, {
    method,
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
}
const isolatedSettings = {
  tools: [],
  mcp_servers: [],
  integrations: [],
  dynamic_variables_webhook_url: null,
  post_conversation_settings: { enabled: false },
  delegation_settings: { enabled: false },
  insight_settings: { insight_group_id: null, use_insights_for_memory: false },
  telephony_settings: {
    default_texml_app_id: null,
    fallback_destination: null,
    recording_settings: { enabled: false },
    supports_unauthenticated_web_calls: false,
    time_limit_secs: 420,
  },
};
function isolationChecks(profile, expected) {
  return {
    unexpectedIdentity:
      profile.name !== expected.name ||
      profile.id !== expected.id ||
      profile.model !== expected.model,
    tools: !!profile.tools?.length,
    routed: !!profile.telephony_settings?.default_texml_app_id,
    fallback: !!profile.telephony_settings?.fallback_destination,
    publicCalls:
      !!profile.telephony_settings?.supports_unauthenticated_web_calls,
    recording: !!profile.telephony_settings?.recording_settings?.enabled,
    insights:
      !!profile.insight_settings?.insight_group_id ||
      !!profile.insight_settings?.use_insights_for_memory,
    webhook:
      !!profile.dynamic_variables_webhook_url ||
      !!profile.post_conversation_settings?.enabled,
    integrations:
      !!profile.integrations?.length ||
      !!profile.mcp_servers?.length ||
      !!profile.delegation_settings?.enabled,
  };
}
async function referenceVoice() {
  const referenceId = process.env.VOICE_PROBE_REFERENCE_ASSISTANT_ID;
  if (!referenceId)
    return {
      keyRef: process.env.TELNYX_LAB_KEY_REF,
      voice: process.env.TELNYX_LAB_TTS_VOICE,
    };
  if (!/^assistant-[a-f0-9-]{36}$/.test(referenceId))
    throw Error("Invalid reference assistant ID");
  const response = await api(base + "/" + referenceId);
  if (!response.ok)
    throw Error("Reference profile read failed HTTP " + response.status);
  const raw = await response.json();
  const profile = raw.data ?? raw;
  return {
    keyRef: profile.llm_api_key_ref,
    voice: profile.voice_settings?.voice,
  };
}
async function textControl(labUrl, prompt, expected) {
  const conversationsUrl = "https://api.telnyx.com/v2/ai/conversations";
  const label = "Synthetic virtual turn control " + crypto.randomUUID();
  const setup = await api(conversationsUrl, "POST", { name: label });
  if (!setup.ok)
    return {
      inputMode,
      result: "conversation_setup_error",
      httpStatus: setup.status,
    };
  const raw = await setup.json();
  const conversation = raw.data ?? raw;
  if (!/^[a-f0-9-]{36}$/.test(conversation.id) || conversation.name !== label)
    throw Error("Unexpected disposable text control");
  const start = performance.now();
  try {
    const response = await api(
      labUrl + "/chat",
      "POST",
      { conversation_id: conversation.id, content: prompt },
      25000,
    );
    const body = await response.json().catch(() => ({}));
    const content = (body.data ?? body).content;
    return {
      inputMode,
      httpStatus: response.status,
      elapsedMs: Math.round(performance.now() - start),
      matchesExpected: typeof content === "string" && expected.test(content),
      errorCodes: (body.errors || [])
        .map((e) => String(e.code))
        .filter((c) => /^[a-zA-Z0-9_]{1,60}$/.test(c)),
    };
  } catch (error) {
    return {
      inputMode,
      result:
        error.name === "TimeoutError" ? "deadline_exceeded" : "transport_error",
    };
  } finally {
    const removed = await api(
      conversationsUrl + "/" + conversation.id,
      "DELETE",
    );
    if (!removed.ok)
      throw Error("Synthetic text control cleanup failed: " + removed.status);
  }
}
const rate = 8000;
const dynamicTask =
  "Virtual test. Listen to the user's instructions and provide only the requested answer in their language.";
function run(id, pcm, expected, question, language) {
  return new Promise((resolve) => {
    const ws = new WebSocket(
      base.replace("https:", "wss:") +
        "/" +
        id +
        "/conversation?input_sample_rate=" +
        rate +
        "&output_sample_rate=" +
        rate,
      {
        headers: { Authorization: headers.Authorization },
        handshakeTimeout: 8000,
      },
    );
    const events = new Map(),
      responses = new Map();
    let pump,
      delayedInput,
      cleanupTimer,
      sent = false,
      inputEnd = null,
      inputAcknowledged = false,
      finished = false,
      negotiated;
    function send(frame) {
      ws.send(JSON.stringify(frame));
    }
    function finish(result, response, detail) {
      if (finished) return;
      finished = true;
      clearInterval(pump);
      clearTimeout(delayedInput);
      clearTimeout(deadline);
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000);
        cleanupTimer = setTimeout(() => ws.terminate(), 500);
      } else ws.terminate();
      resolve({
        result,
        detail,
        inputMode,
        inputSent: sent,
        inputAcknowledged,
        negotiated,
        firstAudioAfterInputMs:
          response?.first != null && inputEnd != null
            ? Math.round(response.first - inputEnd)
            : null,
        audioBytes: response?.bytes ?? 0,
        matchesExpected: !!response && expected.test(response.text),
        events: Object.fromEntries(events),
      });
    }
    const deadline = setTimeout(
      () => finish("timeout", [...responses.values()].at(-1)),
      18000,
    );
    ws.on("open", () =>
      send({
        type: "session.update",
        session: {
          assistant: {
            dynamic_variables: {
              outbound_mode: "true",
              outbound_language: language,
              outbound_task: dynamicTask,
              outbound_request_id: crypto.randomUUID(),
            },
          },
        },
      }),
    );
    ws.on("error", () => finish("transport_error"));
    ws.on("close", () => {
      clearTimeout(cleanupTimer);
      finish("closed");
    });
    ws.on("message", (raw) => {
      let f;
      try {
        f = JSON.parse(raw.toString());
      } catch {
        finish("invalid_frame");
        return;
      }
      if (typeof f.type !== "string" || !/^[a-z][a-z0-9._]{0,80}$/.test(f.type))
        return;
      events.set(f.type, (events.get(f.type) || 0) + 1);
      if (f.type === "session.created" && !delayedInput) {
        negotiated = {
          inRate: f.session?.audio?.input?.format?.rate,
          outRate: f.session?.audio?.output?.format?.rate,
        };
        if (negotiated.inRate !== rate) {
          finish("unexpected_input_rate");
          return;
        }
        // Match the bridge's external-STT path: speech arrives after a connected
        // session, as a user item. A low-rate silence heartbeat keeps it open.
        delayedInput = setTimeout(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          sent = true;
          if (inputMode === "transcript") {
            inputEnd = performance.now();
            send({
              type: "conversation.item.create",
              item: {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: question }],
              },
            });
            pump = setInterval(() => {
              if (ws.readyState === WebSocket.OPEN)
                send({
                  type: "input_audio_buffer.append",
                  audio: Buffer.alloc(1600).toString("base64"),
                });
            }, 5000);
          } else {
            let offset = 0;
            pump = setInterval(() => {
              if (ws.readyState !== WebSocket.OPEN) return;
              const chunk = Buffer.alloc(320);
              pcm.copy(
                chunk,
                0,
                Math.min(offset, pcm.length),
                Math.min(offset + chunk.length, pcm.length),
              );
              offset += chunk.length;
              send({
                type: "input_audio_buffer.append",
                audio: chunk.toString("base64"),
              });
              if (inputEnd === null && offset >= pcm.length)
                inputEnd = performance.now();
            }, 20);
          }
        }, 300);
      }
      if (
        sent &&
        ((f.type === "conversation.item.created" && f.item?.role === "user") ||
          f.type === "conversation.item.input_audio_transcription.completed")
      )
        inputAcknowledged = true;
      const rid = f.response_id ?? f.response?.id;
      if (f.type === "response.created" && sent && rid)
        responses.set(rid, { bytes: 0, text: "", first: null });
      const turn = responses.get(rid);
      if (turn && /audio\.delta$/.test(f.type) && typeof f.delta === "string") {
        turn.first ??= performance.now();
        turn.bytes += Buffer.from(f.delta, "base64").length;
      }
      if (turn && /audio_transcript\.delta$/.test(f.type))
        turn.text += f.delta || "";
      if (turn && /audio_transcript\.done$/.test(f.type) && f.transcript)
        turn.text = f.transcript;
      if (turn && f.type === "response.done") {
        const status = f.response.status;
        if (status !== "completed") finish("response_failed", turn);
        else if (turn.bytes && expected.test(turn.text))
          finish("completed", turn);
        else if (turn.bytes) finish("content_mismatch", turn);
        else finish("no_audio", turn);
      }
      if (f.type === "error") {
        const code = String(f.error?.code ?? "");
        const msg = String(f.error?.message ?? "");
        const detail = [
          ["billing", /quota|insufficient.*(credit|balance)|billing/i],
          ["credentials", /auth|key|unauthorized/i],
          ["model", /model/i],
          ["provider", /provider/i],
          ["inactivity", /inactiv|timeout/i],
        ].find(([, match]) => match.test(msg))?.[0];
        finish(
          /^[a-z_]{1,64}$/.test(code) ? code : "provider_error",
          undefined,
          detail,
        );
      }
    });
  });
}
try {
  const langs = phrases.filter(
    ([l]) =>
      !process.env.VOICE_PROBE_LANGUAGES ||
      process.env.VOICE_PROBE_LANGUAGES.split(",").includes(l),
  );
  const clips =
    inputMode === "audio" ? langs.map(([l, v, s]) => clip(l, v, s)) : [];
  const models = candidates.filter(
    (model) =>
      !process.env.VOICE_PROBE_MODELS ||
      process.env.VOICE_PROBE_MODELS.split(",").includes(model),
  );
  if (!langs.length || !models.length)
    throw Error("At least one supported language and model must be selected");
  const reference = await referenceVoice();
  if (models.some((model) => model.startsWith("openai/")) && !reference.keyRef)
    throw Error(
      "An OpenAI key reference from a local variable or read-only reference assistant is required",
    );
  if (
    models.some(
      (model) =>
        !model.startsWith("nvidia/") &&
        !model.includes("live") &&
        !model.includes("realtime"),
    ) &&
    !reference.voice
  )
    throw Error("A reference Telnyx TTS voice is required");
  for (const model of models) {
    const labName = "Isolated virtual turn benchmark " + crypto.randomUUID();
    const create = await api(base, "POST", {
      ...isolatedSettings,
      name: labName,
      model,
      ...(model.startsWith("openai/")
        ? { llm_api_key_ref: reference.keyRef }
        : {}),
      instructions:
        "You are a multilingual voice assistant for a synthetic test. Language: {{outbound_language}}. Task: {{outbound_task}}. Wait for user input.",
      dynamic_variables: {
        outbound_mode: null,
        outbound_language: null,
        outbound_task: null,
        outbound_request_id: null,
      },
      greeting: "",
      enabled_features: [],
      interruption_settings: {
        enable: false,
        start_speaking_plan: { wait_seconds: 0.1 },
      },
      ...(model.startsWith("nvidia/")
        ? {}
        : {
            voice_settings: {
              voice:
                model.includes("live") || model.includes("realtime")
                  ? "OpenAILive.marin"
                  : reference.voice,
              expressive_mode: false,
            },
          }),
      transcription: {
        model: "deepgram/flux",
        language: "auto",
        settings: {
          eot_threshold: 0.8,
          eot_timeout_ms: 5000,
          eager_eot_threshold: 0.8,
        },
      },
    });
    const body = await create.json();
    if (!create.ok) {
      console.log(
        JSON.stringify({
          model,
          createStatus: create.status,
          errorCodes: body.errors?.map((x) => String(x.code).slice(0, 12)),
        }),
      );
      continue;
    }
    let a = body.data ?? body;
    if (a.name !== labName || !/^assistant-[a-f0-9-]{36}$/.test(a.id))
      throw Error("Unexpected lab identifier");
    const id = a.id;
    const labUrl = base + "/" + id;
    try {
      // Some defaults appear even when explicitly null on initial creation.
      // Clear them on the exact disposable assistant and verify before opening
      // any session. A failed isolation check never reaches the transport.
      const sanitize = await api(labUrl, "POST", {
        ...isolatedSettings,
        promote_to_main: true,
        version_name: "Virtual benchmark without routing",
      });
      if (!sanitize.ok) {
        console.log(JSON.stringify({ model, sanitizeStatus: sanitize.status }));
        continue;
      }
      const verified = await api(labUrl);
      if (!verified.ok)
        throw Error("Cannot verify virtual assistant HTTP " + verified.status);
      const verifiedBody = await verified.json();
      a = verifiedBody.data ?? verifiedBody;
      const checks = isolationChecks(a, { name: labName, id, model });
      const failedChecks = Object.keys(checks).filter((key) => checks[key]);
      if (failedChecks.length) {
        console.log(
          JSON.stringify({ model, result: "isolation_failed", failedChecks }),
        );
        continue;
      }
      for (const [i, [language, , prompt, expected]] of langs.entries()) {
        if (model.startsWith("nvidia/") && language !== "en") {
          console.log(
            JSON.stringify({ model, language, result: "unsupported_language" }),
          );
          continue;
        }
        console.log(
          JSON.stringify({
            model,
            language,
            scenario,
            ...(inputMode === "assistant_chat"
              ? await textControl(labUrl, prompt, expected)
              : await run(a.id, clips[i], expected, prompt, language)),
          }),
        );
      }
    } finally {
      const r = await api(labUrl, "DELETE");
      if (!r.ok) throw Error("Temporary lab cleanup failed, id " + a.id);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
