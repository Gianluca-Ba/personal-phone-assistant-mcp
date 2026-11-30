import { sha256 } from "./security.mjs";
export const CALL_LIMIT_SECONDS = 300;
export const FAREWELL_MARGIN_MS = 15000;
export const SOFT_CLOSE_AFTER_MS =
  CALL_LIMIT_SECONDS * 1000 - FAREWELL_MARGIN_MS;
export function dialPayload(context, env) {
  if (
    !/^\d+$/.test(env.VOICE_APP_ID ?? "") ||
    !env.VOICE_ORIGIN?.startsWith("https://")
  )
    throw new Error("Voice configuration unavailable");
  return {
    connection_id: env.VOICE_APP_ID,
    from: context.from,
    to: context.destination,
    command_id: context.request_id,
    timeout_secs: 30,
    time_limit_secs: CALL_LIMIT_SECONDS,
    record: "record-from-answer",
    record_channels: "dual",
    record_format: "mp3",
    record_track: "both",
    stream_url: context.stream_url,
    stream_track: "inbound_track",
    stream_codec: "PCMU",
    stream_bidirectional_mode: "rtp",
    stream_bidirectional_codec: "PCMU",
    stream_bidirectional_sampling_rate: 8000,
    stream_bidirectional_target_legs: "self",
    webhook_url: env.VOICE_ORIGIN + "/webhooks/telnyx",
    webhook_url_method: "POST",
    client_state: Buffer.from(
      JSON.stringify({ request_id: context.request_id, nonce: context.nonce }),
    ).toString("base64"),
  };
}
export function taskFingerprint(row) {
  return sha256(
    JSON.stringify({
      destination: row.destination_number,
      instructions: row.instructions,
      language: row.language ?? "auto",
      callback: row.callback_token,
    }),
  );
}
const carrierCauses = new Set([
  "call_rejected",
  "normal_clearing",
  "originator_cancel",
  "timeout",
  "time_limit",
  "user_busy",
  "not_found",
  "no_answer",
  "unspecified",
]);
export function carrierCause(payload) {
  return carrierCauses.has(payload.hangup_cause)
    ? payload.hangup_cause
    : "unspecified";
}
export function statusForEnd(payload, answered) {
  if (answered) return "completed";
  const cause = payload.hangup_cause ?? "";
  if (/busy/i.test(cause)) return "busy";
  if (/no_answer|timeout/i.test(cause)) return "no-answer";
  if (/cancel/i.test(cause)) return "canceled";
  return "failed";
}
