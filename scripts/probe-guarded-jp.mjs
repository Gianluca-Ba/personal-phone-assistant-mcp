// Opt-in: TELNYX_API_KEY, TELNYX_LAB_TTS_VOICE and macOS Kyoko/afconvert.
// node --env-file=.dev.vars.voice scripts/probe-guarded-jp.mjs [hosted model]
// Creates an unrouted disposable profile and uses the Japanese guarded bridge.
// The simulated phone actions have no network transport.
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardedTools } from "./jp-guarded-tools.mjs";

const model = process.argv[2] ?? "moonshotai/Kimi-K2.6";
if (!["moonshotai/Kimi-K2.6", "zai-org/GLM-5.3-Flash"].includes(model))
  throw Error(
    "Select a hosted model qualified for this guarded Japanese test.",
  );
const key = process.env.TELNYX_API_KEY;
const voice = process.env.TELNYX_LAB_TTS_VOICE;
if (!key || !voice)
  throw Error("Set TELNYX_API_KEY and TELNYX_LAB_TTS_VOICE locally.");
const name = "Disposable guarded Japanese bridge " + crypto.randomUUID();
const base = "https://api.telnyx.com/v2/ai/assistants";
const settings = {
  tools: guardedTools(),
  integrations: [],
  mcp_servers: [],
  dynamic_variables_webhook_url: null,
  post_conversation_settings: { enabled: false },
  insight_settings: { insight_group_id: null, use_insights_for_memory: false },
  delegation_settings: { enabled: false },
  telephony_settings: {
    default_texml_app_id: null,
    fallback_destination: null,
    supports_unauthenticated_web_calls: false,
    recording_settings: { enabled: false },
    time_limit_secs: 420,
  },
};
async function api(method, path, body) {
  return fetch(base + path, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(25000),
    headers: {
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
async function data(response) {
  if (!response.ok) throw Error("Profile API HTTP " + response.status);
  const body = await response.json();
  return body.data ?? body;
}
const created = await data(
  await api("POST", "", {
    ...settings,
    name,
    model,
    greeting: "",
    enabled_features: [],
    instructions: readFileSync(
      new URL("../voice/jp/guarded-outbound-prompt.txt", import.meta.url),
      "utf8",
    ),
    dynamic_variables: {
      outbound_mode: null,
      outbound_language: null,
      outbound_task: null,
      outbound_request_id: null,
    },
    transcription: {
      model: "deepgram/flux",
      language: "auto",
      settings: {
        eot_threshold: 0.8,
        eot_timeout_ms: 5000,
        eager_eot_threshold: 0.8,
      },
    },
    interruption_settings: {
      enable: false,
      start_speaking_plan: { wait_seconds: 0.1 },
    },
    voice_settings: { voice, expressive_mode: false },
  }),
);
if (!/^assistant-[a-f0-9-]{36}$/.test(created.id) || created.name !== name)
  throw Error("Unexpected disposable assistant identity");
const path = "/" + created.id;
let directory;
try {
  // Telnyx can apply account defaults on create. Clear them on this exact
  // disposable profile and read it back before opening any session.
  await data(
    await api("POST", path, {
      ...settings,
      promote_to_main: true,
      version_name: "Synthetic session without routing",
    }),
  );
  const a = await data(await api("GET", path));
  const tel = a.telephony_settings;
  const names = a.tools
    ?.map((t) => t.type === "client_side_tool" && t.client_side_tool?.name)
    .sort();
  const expectedNames = settings.tools
    .map((t) => t.client_side_tool.name)
    .sort();
  if (
    a.id !== created.id ||
    a.model !== model ||
    a.name !== name ||
    a.greeting !== "" ||
    JSON.stringify(names) !== JSON.stringify(expectedNames) ||
    a.voice_settings?.voice !== voice ||
    !a.version_id ||
    !tel ||
    tel.time_limit_secs !== 420 ||
    tel.recording_settings?.enabled ||
    tel.default_texml_app_id ||
    tel.fallback_destination ||
    tel.supports_unauthenticated_web_calls ||
    a.delegation_settings?.enabled ||
    a.insight_settings?.insight_group_id ||
    a.insight_settings?.use_insights_for_memory ||
    a.dynamic_variables_webhook_url ||
    a.post_conversation_settings?.enabled ||
    a.integrations?.length ||
    a.mcp_servers?.length ||
    a.external_llm?.base_url ||
    a.websocket_settings?.websocket_url
  )
    throw Error("Disposable profile failed isolation checks");
  directory = mkdtempSync(join(tmpdir(), "guarded-jp-"));
  const config = join(directory, "profile.json");
  writeFileSync(config, JSON.stringify(a), { mode: 0o600 });
  execFileSync(process.execPath, ["scripts/jp-voice-bridge-lab.mjs"], {
    stdio: "inherit",
    env: {
      ...process.env,
      JP_EXTERNAL_STT: "true",
      JP_CONTROLLED_FAREWELL: "true",
      JP_EPHEMERAL_PROFILE: config,
      JP_EPHEMERAL_OUTPUT: directory,
    },
  });
} finally {
  if (directory) rmSync(directory, { recursive: true, force: true });
  const deleted = await api("DELETE", path);
  const verify = await api("GET", path);
  if (!deleted.ok || verify.status !== 404)
    throw Error("Disposable assistant deletion not verified");
  console.log(JSON.stringify({ model, profileDeleted: true }));
}
