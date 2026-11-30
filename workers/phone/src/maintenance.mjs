const providerOrigin = "https://api.telnyx.com";
const recoveryAgeSeconds = 600;
const maxSummaryAttempts = 12;

async function carrierRead(path, apiKey, fetcher) {
  const response = await fetcher(new URL(path, providerOrigin), {
    method: "GET",
    headers: { authorization: "Bearer " + apiKey, accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(4500),
  });
  if (!response.ok) return null;
  return response.json();
}

function inactiveConnection(page) {
  return (
    Array.isArray(page?.data) &&
    page.data.length === 0 &&
    page.meta &&
    Object.hasOwn(page.meta, "next") &&
    (page.meta.next === null || page.meta.next === "") &&
    (page.meta.cursors?.after == null || page.meta.cursors.after === "") &&
    (page.meta.total_items == null || page.meta.total_items === 0)
  );
}

// Keep a confirmed carrier outcome distinct from the application outcome.
// An unobserved result must not lead to re-dispatch of the same request.
export async function reconcileOutbound(env, fetcher = fetch) {
  const db = env["phone-assistant-db"];
  if (!db || !env.TELNYX_API_KEY) return false;
  const row = await db
    .prepare(
      `
    SELECT id, telnyx_call_id FROM outbound_requests
    WHERE status = 'dialing'
      AND unixepoch(started_at) <= unixepoch('now') - ?
    ORDER BY started_at ASC LIMIT 1
  `,
    )
    .bind(recoveryAgeSeconds)
    .first();
  if (!row) return false;

  if (row.telnyx_call_id) {
    const result = await carrierRead(
      "/v2/calls/" + encodeURIComponent(row.telnyx_call_id),
      env.TELNYX_API_KEY,
      fetcher,
    );
    const call = result?.data;
    const endTime =
      typeof call?.end_time === "string" ? Date.parse(call.end_time) : NaN;
    if (
      call?.call_control_id === row.telnyx_call_id &&
      call.is_alive === false &&
      Number.isFinite(endTime) &&
      endTime <= Date.now()
    ) {
      return closeUnreconciledCall(db, row, "carrier_ended_outcome_unverified");
    }
    if (call?.is_alive === true) return false;
  }

  // Phone submits to these two application IDs only. A complete empty listing
  // of both, after the configured ring and call limits, releases admission for
  // other requests. It cannot establish whether this request ever rang.
  const connections = [
    ...new Set([env.OUTBOUND_VOICE_APP_ID, env.TELNYX_TEXML_APP_ID]),
  ];
  if (
    connections.some(
      (id) => typeof id !== "string" || !/^[0-9]{1,40}$/.test(id),
    )
  )
    return false;
  const pages = await Promise.all(
    connections.map((id) =>
      carrierRead(
        "/v2/connections/" + id + "/active_calls",
        env.TELNYX_API_KEY,
        fetcher,
      ),
    ),
  );
  if (!pages.every(inactiveConnection)) return false;
  return closeUnreconciledCall(db, row, "dispatch_outcome_unverified");
}

async function closeUnreconciledCall(db, row, reason) {
  const result = await db
    .prepare(
      `
    UPDATE outbound_requests
    SET status = 'failed', last_error = ?, completed_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'dialing' AND telnyx_call_id IS ?
      AND unixepoch(started_at) <= unixepoch('now') - ?
  `,
    )
    .bind(reason, row.id, row.telnyx_call_id, recoveryAgeSeconds)
    .run();
  return result.meta?.changes === 1;
}

export async function sendWithinApproval(windowEndsAt, send, expire) {
  if (windowEndsAt !== null && !(windowEndsAt > Date.now())) return expire();
  return send();
}

export function normalizeCarrierStatus(status) {
  const normalized = String(status || "").toLowerCase();
  return normalized === "in-progress" ? "answered" : normalized;
}

export async function claimSummaryNotification(db, row) {
  // Keep the in-flight lease intact. Once it expires an ambiguous final send
  // moves to review instead of claiming one more attempt.
  await db
    .prepare(
      `
    UPDATE call_summaries
    SET notification_status='review', notification_next_attempt_at=NULL,
        notification_last_error='NotificationAttemptLimit'
    WHERE id=? AND call_id=? AND notification_status IN ('pending','sending')
      AND COALESCE(notification_attempts,0)>=?
      AND (notification_next_attempt_at IS NULL OR notification_next_attempt_at<=CURRENT_TIMESTAMP)
  `,
    )
    .bind(row.id, row.call_id, maxSummaryAttempts)
    .run();
  return db
    .prepare(
      `
    UPDATE call_summaries
    SET notification_status='sending',
        notification_attempts=COALESCE(notification_attempts,0)+1,
        notification_next_attempt_at=datetime('now','+10 minutes')
    WHERE id=? AND call_id=? AND notification_status IN ('pending','sending')
      AND COALESCE(notification_attempts,0)<?
      AND (notification_next_attempt_at IS NULL OR notification_next_attempt_at<=CURRENT_TIMESTAMP)
    RETURNING notification_attempts, notification_next_attempt_at
  `,
    )
    .bind(row.id, row.call_id, maxSummaryAttempts)
    .first();
}
