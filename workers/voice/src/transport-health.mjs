// Free-form provider text must never enter logs or the status returned by MCP.
const failures = new Set([
  "attention_playback_unconfirmed",
  "background_error",
  "controller_failed",
  "farewell_playback_unconfirmed",
  "invalid_media_frame",
  "invalid_media_json",
  "ivr_transition_timeout",
  "ivr_watchdog_failed",
  "media_deadline",
  "media_disconnected",
  "media_event_failed",
  "media_input_gap",
  "media_input_backlog",
  "media_transport_error",
  "stt_connection_error",
  "stt_disconnected",
  "stt_error",
  "voice_connection_error",
  "voice_conversation_ended",
  "voice_disconnected",
  "voice_event_failed",
  "voice_startup_failed",
  "voice_rate_limited",
  "voice_session_expired",
  "voice_provider_error",
  "voice_invalid_frame",
]);
export function safeFailure(reason) {
  return failures.has(reason) ? reason : "voice_internal_error";
}
const mediaErrors = new Map([
  ["Input media gap", "media_input_gap"],
  ["Speech input backlog", "media_input_backlog"],
  ["Media transport error", "media_transport_error"],
]);
export function mediaFailure(error) {
  return mediaErrors.get(error?.message) ?? "media_event_failed";
}

// Only safe configuration GETs. A timeout on a dial or command never permits replay.
export async function readProvider(fetcher, url, apiKey) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetcher(url, {
        headers: { Authorization: "Bearer " + apiKey },
        redirect: "manual",
        signal: AbortSignal.timeout(3500),
      });
      if (attempt || ![502, 503, 504].includes(response.status))
        return response;
      await response.body?.cancel();
    } catch (error) {
      if (
        attempt ||
        !["TypeError", "TimeoutError", "AbortError"].includes(error?.name)
      )
        throw error;
    }
  }
}

export class PreflightError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export async function checkPrepaidCredit(fetcher, key) {
  const r = await readProvider(
    fetcher,
    "https://api.telnyx.com/v2/balance",
    key,
  );
  if (!r.ok) throw new PreflightError("credit_check_unavailable");
  const balance = (await r.json()).data?.available_credit;
  if (
    (typeof balance !== "string" && typeof balance !== "number") ||
    !/^-?\d+(?:\.\d+)?$/.test(String(balance)) ||
    !Number.isFinite(Number(balance))
  )
    throw new PreflightError("credit_check_unavailable");
  if (Number(balance) <= 0)
    throw new PreflightError("provider_insufficient_credit");
}
