export { readBoundedBody as readPhoneBody } from "../../security/read-bounded-body.mjs";

const approvalWindowMs = 30 * 60 * 1000;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/;
const statuses = new Set([
  "initiated",
  "ringing",
  "answered",
  "completed",
  "no-answer",
  "busy",
  "canceled",
  "failed",
]);

export function phoneRateLimit(env) {
  const limit = Number(env.OUTBOUND_RATE_LIMIT_PER_HOUR ?? "5");
  return Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : null;
}

export function isPhoneUuid(value) {
  return typeof value === "string" && uuid.test(value);
}

function sameString(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i++)
    mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return mismatch === 0;
}

export async function matchesPhoneApproval(snapshot, now = Date.now()) {
  if (
    !snapshot ||
    !isPhoneUuid(snapshot.id) ||
    !isPhoneUuid(snapshot.approval_nonce) ||
    typeof snapshot.request_digest !== "string" ||
    !/^[a-f\d]{64}$/.test(snapshot.request_digest) ||
    typeof snapshot.destination !== "string" ||
    typeof snapshot.instructions !== "string" ||
    snapshot.instructions.length > 3000 ||
    !["auto", "ja", "it", "en", "pt"].includes(snapshot.language) ||
    snapshot.owner !== "owner" ||
    typeof snapshot.clientId !== "string" ||
    !snapshot.clientId ||
    snapshot.clientId.length > 2048 ||
    !Number.isSafeInteger(snapshot.created_at) ||
    !Number.isSafeInteger(snapshot.expires_at) ||
    snapshot.created_at > now ||
    snapshot.expires_at <= now ||
    snapshot.expires_at - snapshot.created_at > approvalWindowMs
  )
    return false;
  const canonical = JSON.stringify({
    id: snapshot.id,
    destination: snapshot.destination,
    language: snapshot.language,
    instructions: snapshot.instructions,
    owner: snapshot.owner,
    clientId: snapshot.clientId,
    created_at: snapshot.created_at,
    expires_at: snapshot.expires_at,
    approval_nonce: snapshot.approval_nonce,
  });
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  );
  const digest = Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return sameString(digest, snapshot.request_digest);
}

export function phoneApprovalUnexpired(createdAt, now = Date.now()) {
  if (
    typeof createdAt !== "string" ||
    !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d{1,3})?Z?$/.test(createdAt)
  )
    return false;
  const utc = createdAt.replace(" ", "T");
  const ms = Date.parse(utc.endsWith("Z") ? utc : utc + "Z");
  return Number.isFinite(ms) && ms <= now && now - ms < approvalWindowMs;
}

function callIdValid(value) {
  return typeof value === "string" && /^[\x21-\x7e]{1,256}$/.test(value);
}

function callDuration(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 3600
    ? Math.floor(number)
    : null;
}

// Only called after the carrier signature or private Voice entrypoint was
// checked. Bind status to the established provider ID in the write itself.
export async function updatePhoneStatus(db, requestId, fields, callbackToken) {
  if (
    !isPhoneUuid(requestId) ||
    !fields ||
    !callIdValid(fields.callId) ||
    !statuses.has(fields.status)
  )
    return { status: 422, body: { error: "Invalid callback" } };
  const row = await db
    .prepare(
      "SELECT status, callback_token, telnyx_call_id FROM outbound_requests WHERE id = ?",
    )
    .bind(requestId)
    .first();
  if (
    !row ||
    (callbackToken !== undefined &&
      (!isPhoneUuid(callbackToken) ||
        !sameString(row.callback_token, callbackToken)))
  )
    return { status: 401, body: { error: "Unauthorized" } };
  if (!row.telnyx_call_id || row.telnyx_call_id !== fields.callId)
    return { status: 409, body: { error: "Call ID mismatch" } };
  if (fields.status === "answered") {
    await db
      .prepare(
        "UPDATE outbound_requests SET answered_at = COALESCE(answered_at, CURRENT_TIMESTAMP) WHERE id = ? AND telnyx_call_id = ? AND status = 'dialing'",
      )
      .bind(requestId, fields.callId)
      .run();
  } else if (fields.status !== "initiated" && fields.status !== "ringing") {
    const completed = fields.status === "completed";
    await db
      .prepare(
        "UPDATE outbound_requests SET status = ?, completed_at = CURRENT_TIMESTAMP, duration_seconds = ?, last_error = ? WHERE id = ? AND telnyx_call_id = ? AND status = 'dialing'",
      )
      .bind(
        completed ? "completed" : "failed",
        callDuration(fields.duration),
        completed ? null : fields.status,
        requestId,
        fields.callId,
      )
      .run();
  }
  return { status: 200, body: { received: true } };
}
