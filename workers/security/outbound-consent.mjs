const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const digest = /^[0-9a-f]{64}$/;
const base64url = /^[A-Za-z0-9_-]{43}$/;
const validityMs = 5 * 60_000;
const clockSkewMs = 5_000;
const encoder = new TextEncoder();
const ownerApprovalPrefix = "/owner/approvazioni/";

export function outboundOwnerApprovalId(pathname) {
  if (!pathname?.startsWith(ownerApprovalPrefix)) return null;
  const id = pathname.slice(ownerApprovalPrefix.length);
  return uuid.test(id) ? id : null;
}

function decode(value) {
  return Uint8Array.from(
    atob(value.replaceAll("-", "+").replaceAll("_", "/") + "="),
    (char) => char.charCodeAt(0),
  );
}

function serialize(snapshot, approvedAt, now) {
  const approved = Date.parse(approvedAt);
  if (
    snapshot?.owner !== "owner" ||
    !uuid.test(snapshot.id) ||
    !uuid.test(snapshot.approval_nonce) ||
    !digest.test(snapshot.request_digest) ||
    typeof snapshot.clientId !== "string" ||
    !snapshot.clientId ||
    snapshot.clientId.length > 4096 ||
    !Number.isSafeInteger(snapshot.created_at) ||
    !Number.isSafeInteger(snapshot.expires_at) ||
    !Number.isFinite(approved) ||
    approvedAt !== new Date(approved).toISOString() ||
    approved + clockSkewMs < snapshot.created_at ||
    approved > now + clockSkewMs ||
    now - approved >= validityMs ||
    approved >= snapshot.expires_at ||
    now >= snapshot.expires_at
  )
    return null;
  return encoder.encode(
    JSON.stringify([
      "ppa/phone/outbound-owner-consent/v1",
      snapshot.id,
      snapshot.owner,
      snapshot.clientId,
      snapshot.request_digest,
      snapshot.approval_nonce,
      snapshot.created_at,
      snapshot.expires_at,
      approvedAt,
    ]),
  );
}

export function outboundOwnerProofConfigured(secret) {
  return typeof secret === "string" && base64url.test(secret);
}

async function key(secret) {
  return crypto.subtle.importKey(
    "raw",
    decode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function issueOutboundOwnerProof(
  secret,
  snapshot,
  now = Date.now(),
) {
  const approved_at = new Date(now).toISOString();
  const message = serialize(snapshot, approved_at, now);
  if (!outboundOwnerProofConfigured(secret) || !message)
    throw new Error("OWNER_APPROVAL_UNAVAILABLE");
  const signature = await crypto.subtle.sign(
    "HMAC",
    await key(secret),
    message,
  );
  return {
    approved_at,
    signature: btoa(String.fromCharCode(...new Uint8Array(signature)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, ""),
  };
}

export async function verifyOutboundOwnerProof(
  secret,
  snapshot,
  proof,
  now = Date.now(),
) {
  if (
    !outboundOwnerProofConfigured(secret) ||
    typeof proof?.signature !== "string" ||
    !base64url.test(proof.signature)
  )
    return false;
  const message = serialize(snapshot, proof.approved_at, now);
  return (
    !!message &&
    crypto.subtle.verify(
      "HMAC",
      await key(secret),
      decode(proof.signature),
      message,
    )
  );
}
