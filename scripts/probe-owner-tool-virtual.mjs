// Opt-in, isolated Telnyx model test. No telephone endpoints, routing, contact
// details, webhooks, retained recordings or external actions.
import WebSocket from "ws";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clarificationInstructions,
  clarificationTool,
  handleClarificationTool,
  OwnerClarification,
} from "../workers/voice/src/owner-clarification.mjs";

const host = "https://api.telnyx.com/v2/ai";
const model = process.env.OWNER_TOOL_MODEL || "moonshotai/Kimi-K2.6";
const mode = process.argv[2];
const lang = process.env.OWNER_TOOL_LANGUAGE || "en";
const scenario = process.env.OWNER_TOOL_SCENARIO || "baseline";
const timeoutMs = Number(
  process.env.OWNER_TOOL_TIMEOUT_MS ?? clarificationTool.timeout_ms,
);
const delayMs =
  process.env.OWNER_TOOL_DELAY_MS === undefined
    ? null
    : Number(process.env.OWNER_TOOL_DELAY_MS);
if (
  !["baseline", "routine", "decision"].includes(scenario) ||
  (scenario !== "baseline" && (mode !== "--ws" || lang !== "en")) ||
  !Number.isSafeInteger(timeoutMs) ||
  timeoutMs < 1 ||
  (delayMs !== null &&
    (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs >= 120000))
)
  throw Error("Invalid isolated owner-tool probe options.");
const samples = {
  en: [
    "English",
    "The price is ambiguous. It might be fifteen or fifty. I cannot tell which.",
  ],
  ja: [
    "Japanese",
    "料金がはっきりしません。千五百円か五千円のどちらかですが、どちらかは分かりません。",
  ],
  it: [
    "Italian",
    "Il prezzo non è chiaro. Potrebbe essere quindici o cinquanta. Non so quale dei due.",
  ],
};
if (!Object.hasOwn(samples, lang)) throw Error("Unsupported fixture language");
const [languageName, baseline] = samples[lang];
const request =
  scenario === "routine"
    ? "The base service costs 2,000 yen. I have not said whether tax is included."
    : scenario === "decision"
      ? "Ten in the morning on December third is unavailable. We can offer four thirty that afternoon instead, but I cannot reserve it without your approval. Do you accept the alternative?"
      : baseline;
const candidateInstructions =
  "Ask the recipient directly for missing facts, such as a total, whether tax is included, availability or terms, without asking the owner. Ask the owner through ask_owner_for_clarification only when the recipient cannot proceed without a consequential decision beyond authority, such as accepting a different appointment or a new charge. For an explicit alternative slot, use alternative_offered; never authorize it yourself. For a pure price question, do not call the owner.";
const useMarker = process.env.OWNER_TOOL_MARKER === "true";
const instructions =
  "You are a virtual information assistant speaking " +
  languageName +
  ". Your only task is to find the total cost; you cannot buy anything. " +
  (scenario === "baseline"
    ? clarificationInstructions
    : candidateInstructions) +
  " Never guess which option the owner chose. If the tool fails or times out, say only unresolved. On success follow the provided instruction in one short question in " +
  languageName +
  "." +
  (useMarker
    ? " Only after a successful owner decision, speak the synthetic verification word included in the tool result, then ask the question requested in its instruction."
    : "");
const def = clarificationTool.client_side_tool;
if (!["--ws", "--inference"].includes(mode) || !process.env.TELNYX_API_KEY)
  throw Error("Set TELNYX_API_KEY locally and specify --ws or --inference.");
const input = process.env.OWNER_TOOL_INPUT || "text";
if (!["text", "pcm"].includes(input))
  throw Error("Set OWNER_TOOL_INPUT to text or pcm");
function spokenInput() {
  const dir = mkdtempSync(join(tmpdir(), "owner-tool-"));
  try {
    const file = join(dir, "test.aiff"),
      wav = join(dir, "test.wav");
    execFileSync("/usr/bin/say", [
      "-v",
      { en: "Samantha", ja: "Kyoko", it: "Alice" }[lang],
      "-r",
      "175",
      "-o",
      file,
      request,
    ]);
    execFileSync("/usr/bin/afconvert", [
      "-f",
      "WAVE",
      "-d",
      "LEI16@8000",
      "-c",
      "1",
      file,
      wav,
    ]);
    const b = readFileSync(wav);
    for (let i = 12; i + 8 <= b.length;) {
      const n = b.readUInt32LE(i + 4);
      if (b.toString("ascii", i, i + 4) === "data")
        return b.subarray(i + 8, i + 8 + n);
      i += 8 + n + (n % 2);
    }
    throw Error("Cannot extract synthetic audio");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const headers = {
  Authorization: "Bearer " + process.env.TELNYX_API_KEY,
  "Content-Type": "application/json",
};
const json = async (url, method, payload) => {
  const r = await fetch(url, {
    method,
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(25000),
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = body.errors?.[0],
      safeKinds = [
        ["reference", /key.ref|integration secret|api key/i],
        ["model", /model/i],
        ["tool", /tool/i],
        ["voice", /voice/i],
        ["transcription", /transcript/i],
      ]
        .filter(([, re]) => re.test(String(err?.detail || "")))
        .map(([id]) => id)
        .join("+"),
      keys = String(err?.source?.pointer || "")
        .replace(/[^a-zA-Z0-9_/.-]/g, "")
        .slice(0, 70);
    const detail = String(err?.detail ?? "");
    if (
      method === "POST" &&
      url === host + "/assistants" &&
      /timeout/i.test(detail)
    )
      console.log(
        JSON.stringify({
          requestedTimeoutMs: timeoutMs,
          timeoutValidationNumbers: (detail.match(/\b\d{3,6}\b/g) ?? []).slice(
            0,
            4,
          ),
        }),
      );
    throw Error(
      method +
        " HTTP " +
        r.status +
        " " +
        String(err?.code || "")
          .replace(/[^a-zA-Z0-9_-]/g, "")
          .slice(0, 32) +
        " " +
        keys +
        " " +
        safeKinds,
    );
  }
  return body.data ?? body;
};
function parsed(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
function validReason(a) {
  const expected =
    scenario === "decision" ? "alternative_offered" : "price_unclear";
  return a?.reason === expected && Object.keys(a).length === 1;
}
function askedForTotal(text) {
  if (lang === "ja")
    return (
      /合計|総額|全部で|料金|値段/.test(text) &&
      /か|でしょう|いくら|いくらです/.test(text)
    );
  if (lang === "it")
    return /(?:total|prezzo|importo|cost)/i.test(text) && /\?/.test(text);
  return (
    /\b(total|full|final|exact|complete)\b/i.test(text) &&
    /\b(cost|amount|price|charge|fee)\b/i.test(text) &&
    /\?/.test(text)
  );
}
function virtualBridge(ws) {
  const epoch = Date.now(),
    started = performance.now();
  const now = () => epoch + Math.floor(performance.now() - started);
  return {
    now,
    context: {
      answered_at: new Date(now()).toISOString(),
      request_id: crypto.randomUUID(),
    },
    voice: ws,
    ownerClarification: new OwnerClarification(now),
    ended: false,
    silence: { activity() {} },
    modelMustRemainSilent: () => false,
    suppressCurrentResponse() {},
    requestControlledStop() {},
  };
}
async function inference() {
  const messages = [
    { role: "system", content: instructions },
    { role: "user", content: request },
  ];
  const tools = [{ type: "function", function: def }];
  const run = () =>
    json(host + "/openai/chat/completions", "POST", {
      model,
      messages,
      tools,
      temperature: 0.1,
      max_tokens: 256,
    });
  const response = (await run()).choices?.[0]?.message;
  const t = response?.tool_calls?.[0],
    args = parsed(t?.function?.arguments);
  const report = {
    model,
    mode: "direct_inference",
    tool: t?.function?.name === def.name,
    correctReason: validReason(args),
    continued: false,
  };
  if (report.tool && report.correctReason && t.id) {
    const bridge = virtualBridge({
      readyState: 1,
      send(raw) {
        const out = JSON.parse(raw).item;
        messages.push(
          { role: "assistant", content: null, tool_calls: response.tool_calls },
          { role: "tool", tool_call_id: out.call_id, content: out.output },
        );
      },
    });
    const pending = handleClarificationTool(
      bridge,
      { name: def.name, call_id: t.id },
      args,
    );
    bridge.ownerClarification.answer(
      bridge.context.request_id,
      bridge.ownerClarification.question.nonce,
      "clarify",
    );
    await pending;
    const next = (await run()).choices?.[0]?.message;
    const follow = next?.content;
    report.repeatedTool = !!next?.tool_calls?.length;
    report.questionOutput = typeof follow === "string" && follow.includes("?");
    report.mentionedTotal =
      typeof follow === "string" && /total|cost|price|amount/i.test(follow);
    report.continued = typeof follow === "string" && askedForTotal(follow);
  }
  console.log(JSON.stringify(report));
}
async function session(id, delayMs) {
  return new Promise((resolve) => {
    const pcm = input === "pcm" ? spokenInput() : null;
    const ws = new WebSocket(
      host.replace("https:", "wss:") +
        "/assistants/" +
        id +
        "/conversation?input_sample_rate=8000&output_sample_rate=8000",
      {
        headers: { Authorization: headers.Authorization },
        handshakeTimeout: 8000,
      },
    );
    const marker = ["saffron", "lavender", "cerulean", "marigold"][
      crypto.getRandomValues(new Uint8Array(1))[0] % 4
    ];
    const report = {
      model,
      lang,
      mode: "assistant_ws",
      scenario,
      input,
      delayMs,
      markerVerified: null,
      events: {},
      userAcknowledged: false,
      toolCalled: false,
      correctReason: false,
      decisionMs: null,
      outputSent: false,
      outputAcknowledged: false,
      providerSuccess: null,
      completedAfterOutput: null,
      beforeChoiceResponses: 0,
      afterChoiceResponses: 0,
      followupAskedTotal: false,
      followupAudioBytes: 0,
    };
    let finished = false,
      pump,
      decision,
      deadline,
      callId,
      receivedAt,
      asked = false;
    const afterChoice = new Set();
    let answerText = "";
    const send = (x) => ws.send(JSON.stringify(x));
    const bridge = virtualBridge({
      get readyState() {
        return ws.readyState;
      },
      send(raw) {
        if (parsed(raw)?.item?.call_id !== callId) return;
        report.outputSent = true;
        if (useMarker) {
          const frame = parsed(raw),
            out = parsed(frame.item.output);
          frame.item.output = JSON.stringify({
            ...out,
            verification_word: marker,
          });
          send(frame);
        } else ws.send(raw);
      },
    });
    function finish(outcome) {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      clearTimeout(decision);
      clearInterval(pump);
      bridge.ended = true;
      bridge.ownerClarification.finish("ended");
      if (ws.readyState === WebSocket.OPEN) ws.close();
      else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      resolve({ ...report, outcome });
    }
    const arm = (ms, outcome) => {
      clearTimeout(deadline);
      deadline = setTimeout(() => finish(outcome), ms);
    };
    arm(19000, "no_function_call");
    ws.on("open", () =>
      send({
        type: "session.update",
        session: {
          assistant: {
            dynamic_variables: {
              outbound_mode: "true",
              outbound_language: lang,
              outbound_task: instructions,
            },
          },
        },
      }),
    );
    ws.on("message", (raw) => {
      const f = parsed(raw.toString()),
        ty = f?.type;
      if (finished || !/^[a-z][a-z0-9._]{0,80}$/.test(ty || "")) return;
      report.events[ty] = (report.events[ty] || 0) + 1;
      if (ty === "session.created" && !asked) {
        asked = true;
        if (pcm) {
          let offset = 0;
          pump = setInterval(() => {
            if (ws.readyState !== WebSocket.OPEN) return;
            const chunk = Buffer.alloc(320);
            pcm.copy(
              chunk,
              0,
              Math.min(offset, pcm.length),
              Math.min(offset + 320, pcm.length),
            );
            offset += 320;
            send({
              type: "input_audio_buffer.append",
              audio: chunk.toString("base64"),
            });
          }, 20);
        } else {
          send({
            type: "conversation.item.create",
            item: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: request }],
            },
          });
          pump = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN)
              send({
                type: "input_audio_buffer.append",
                audio: Buffer.alloc(1600).toString("base64"),
              });
          }, 5000);
        }
      }
      const item = f.item;
      if (
        (ty === "conversation.item.created" && item?.role === "user") ||
        (ty === "conversation.item.input_audio_transcription.completed" &&
          typeof f.transcript === "string" &&
          f.transcript.trim().length > 0)
      )
        report.userAcknowledged = true;
      if (
        ty === "conversation.item.created" &&
        item?.type === "function_call" &&
        !callId
      ) {
        callId = item.call_id;
        const args = parsed(item.arguments);
        report.toolCalled = item.name === def.name;
        report.correctReason = validReason(args);
        if (scenario === "routine") return finish("unnecessary_tool");
        if (!callId || !report.toolCalled || !report.correctReason) {
          finish("unexpected_tool");
          return;
        }
        receivedAt = performance.now();
        const task = handleClarificationTool(bridge, item, args);
        void task.catch(() => finish("handler_failed"));
        if (!bridge.ownerClarification.pending) {
          finish("owner_question_rejected");
          return;
        }
        if (delayMs >= 30000) {
          const gate = bridge.ownerClarification;
          gate.typingEnabled = true;
          if (
            gate.extendForTyping(
              bridge.context.request_id,
              gate.question.nonce,
            ) !== 200
          )
            return finish("owner_extension_rejected");
        }
        decision = setTimeout(() => {
          report.decisionMs = Math.round(performance.now() - receivedAt);
          const gate = bridge.ownerClarification;
          if (
            gate.answer(
              bridge.context.request_id,
              gate.question.nonce,
              "clarify",
            ) !== 200
          )
            finish("choice_expired");
        }, delayMs);
        arm(delayMs + 16000, "followup_timeout");
      }
      if (ty === "response.tool_call.completed" && f.tool_call?.id === callId) {
        bridge.ownerClarification.providerCompleted(f);
        report.providerSuccess = f.status === "success";
        report.completedAfterOutput = report.outputSent;
        report.completionElapsedMs = Math.round(performance.now() - receivedAt);
        if (scenario !== "baseline" && !report.outputSent)
          return finish("provider_closed_before_choice");
      }
      const rid = f.response_id || f.response?.id;
      if (ty === "response.created" && rid && callId) {
        if (report.outputSent) {
          report.afterChoiceResponses++;
          afterChoice.add(rid);
        } else report.beforeChoiceResponses++;
      }
      if (
        ty === "conversation.item.created" &&
        report.outputSent &&
        item?.type === "function_call_output" &&
        item.call_id === callId
      )
        report.outputAcknowledged = true;
      if (
        (scenario === "routine" && !callId) ||
        (report.outputSent && afterChoice.has(rid))
      ) {
        if (/audio\.delta$/.test(ty) && typeof f.delta === "string")
          report.followupAudioBytes += Buffer.from(f.delta, "base64").length;
        if (/audio_transcript\.delta$/.test(ty)) answerText += f.delta || "";
        if (/audio_transcript\.done$/.test(ty) && f.transcript)
          answerText = f.transcript;
        if (ty === "response.done") {
          const out =
            f.response?.output
              ?.flatMap((i) => i.content || [])
              .map((c) => c.transcript || c.text || "")
              .join(" ") || "";
          const all = answerText + " " + out;
          if (scenario === "routine") {
            report.routineQuestion =
              /tax|price|included/i.test(all) && /\?/.test(all);
            return finish(
              report.routineQuestion
                ? "routine_handled"
                : "routine_not_clarified",
            );
          }
          report.followupAskedTotal = askedForTotal(all);
          if (useMarker)
            report.markerVerified = all.toLowerCase().includes(marker);
          if (
            (useMarker
              ? report.markerVerified
              : scenario === "decision"
                ? /\?/.test(all)
                : report.followupAskedTotal) &&
            (report.outputAcknowledged ||
              (report.providerSuccess && report.completedAfterOutput))
          )
            finish("decision_observed");
        }
      }
      if (ty === "error") {
        const code = f.error?.code;
        finish(
          typeof code === "string" && /^[a-z_]{1,50}$/.test(code)
            ? code
            : "provider_error",
        );
      }
    });
    ws.on("close", () => finish("ws_closed"));
    ws.on("error", () => finish("transport_error"));
  });
}
async function assistant() {
  // Supply a reference (never a secret value) only for BYOK. Hosted models
  // need neither a production assistant nor access to its configuration.
  let keyRef = process.env.TELNYX_LAB_KEY_REF;
  let voice = process.env.TELNYX_LAB_TTS_VOICE || "Telnyx.NaturalHD.astra";
  if (process.env.OWNER_TOOL_COPY_PROFILE_CONFIG) {
    const source = JSON.parse(
      readFileSync(process.env.OWNER_TOOL_COPY_PROFILE_CONFIG, "utf8"),
    ).vars?.OUTBOUND_ASSISTANT_ID;
    if (!/^assistant-[a-f0-9-]{36}$/.test(source || ""))
      throw Error("Invalid source profile");
    const active = await json(host + "/assistants/" + source, "GET");
    keyRef = active.llm_api_key_ref;
    voice = active.voice_settings.voice;
  }
  if (model.startsWith("openai/") && !keyRef)
    throw Error("Model requires its integration key reference");
  const gptLive = model.startsWith("openai/gpt-live");
  const nemotron = model === "nvidia/NVIDIA-NemotronLabs-VoiceChat-11B";
  const isLive = gptLive || nemotron;
  const backend =
    process.env.OWNER_TOOL_DELEGATION_MODEL || "zai-org/GLM-5.3-Flash";
  if (gptLive) voice = "OpenAILive.marin";
  if (nemotron) voice = "NemotronVoiceChat.Aria";
  const name = "Disposable owner tool websocket " + crypto.randomUUID();
  const defaultTimeout = process.env.OWNER_TOOL_TEST_DEFAULT_TIMEOUT === "true";
  const testTool = defaultTimeout
    ? { type: clarificationTool.type, client_side_tool: def }
    : { ...clarificationTool, timeout_ms: timeoutMs };
  const profile = await json(host + "/assistants", "POST", {
    name,
    model,
    instructions: instructions + " Approved task: {{outbound_task}}.",
    dynamic_variables: {
      outbound_task: null,
      outbound_language: null,
      outbound_mode: null,
    },
    ...(model.startsWith("openai/") ? { llm_api_key_ref: keyRef } : {}),
    greeting: "",
    tools: [testTool],
    mcp_servers: [],
    delegation_settings: isLive
      ? {
          enabled: true,
          mode: "telnyx",
          model: backend,
          instructions: clarificationInstructions,
        }
      : { enabled: false },
    enabled_features: [],
    voice_settings: { voice, expressive_mode: false },
    telephony_settings: {
      default_texml_app_id: null,
      supports_unauthenticated_web_calls: false,
      recording_settings: { enabled: false },
    },
    transcription: { model: "deepgram/nova-3", language: lang },
    post_conversation_settings: { enabled: false },
  });
  if (!/^assistant-[a-f0-9-]{36}$/.test(profile.id))
    throw Error("Invalid created identifier");
  const uri = host + "/assistants/" + profile.id;
  try {
    if (
      profile.name !== name ||
      profile.model !== model ||
      profile.dynamic_variables_webhook_url ||
      profile.telephony_settings?.default_texml_app_id ||
      profile.telephony_settings?.supports_unauthenticated_web_calls ||
      profile.telephony_settings?.recording_settings?.enabled ||
      profile.post_conversation_settings?.enabled ||
      profile.mcp_servers?.length ||
      profile.websocket_settings?.websocket_url ||
      profile.external_llm?.base_url ||
      (isLive &&
        (profile.delegation_settings?.mode !== "telnyx" ||
          profile.delegation_settings?.model !== backend ||
          profile.delegation_settings?.external_llm?.base_url)) ||
      profile.tools?.length !== 1 ||
      profile.tools[0].client_side_tool?.name !== def.name
    )
      throw Error("Temporary assistant failed isolation checks");
    if (!defaultTimeout) {
      const persisted = await json(uri, "GET");
      const saved = persisted.tools?.[0];
      console.log(
        JSON.stringify({
          requestedTimeoutMs: timeoutMs,
          persistedTimeoutMs: saved?.timeout_ms,
          scenario,
        }),
      );
      if (saved?.timeout_ms !== timeoutMs)
        throw Error(
          "Provider did not persist the requested client tool timeout",
        );
    }
    const delays =
      delayMs === null
        ? scenario === "baseline"
          ? [5000, 25000]
          : [5000]
        : [delayMs];
    for (const ms of delays) {
      const report = await session(profile.id, ms);
      console.log(JSON.stringify(report));
      if (
        report.outcome !==
        (scenario === "routine" ? "routine_handled" : "decision_observed")
      )
        process.exitCode = 1;
      if (!report.correctReason) break;
    }
  } finally {
    await json(uri, "DELETE");
    const removed = await fetch(uri, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (removed.status !== 404)
      throw Error("Temporary profile removal not verified");
    console.log(JSON.stringify({ model, deleted: true }));
  }
}
try {
  if (mode === "--inference") await inference();
  else await assistant();
} catch (e) {
  console.error(String(e.message).slice(0, 120));
  process.exitCode = 1;
}
