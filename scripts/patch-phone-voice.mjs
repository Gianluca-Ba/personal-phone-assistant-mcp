// Patches only the authorized outbound approval function in a private snapshot.
// Original source/credentials/owner data are never committed by this script.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
const hash = (s) => createHash("sha256").update(s).digest("hex");
// SHA-256 of the reviewed, isolated approver, not of private Worker source.
const approvedOriginals = new Set([
  "85d3345a0f721243884e3e52adff461c0d5c950af8034ac57f5c06a786930e17",
  "e0e9f7f7d9fe5fc9ba87b8c41a643ff59038477870dd064270e8d7786f16e0f4",
]);
const approvedSurroundings = new Set([
  "675dab7288020db3fae2c87e5c964181fb7c989ff5eb44c99a8200a1e6b30fba",
  "1b88bf62558a44fe028421d5f642c8b55eca8260697aac5f6c1f62ce9cd06850",
]);
const approvedV1 = new Set([
  "4efcba621d1b4f38c3eba064a18c9d53c9233b1b107facca2fa7dd4c5538a055",
  "2b225a69177e4d88a26a19c3e63a123aa0cd51c1ee0a9664cd4132a87e616673",
]);
const guardedBlock = `  // GUARDED_OUTBOUND_VOICE_V2 — inbound code and legacy languages unchanged.
  if (env.OUTBOUND_VOICE_MODE === "guarded_jp" && row.language === "ja") {
    let voiceStage = "configuration", voiceHttpStatus = null, controllerStage = null, registrationError = "voice_controller_unavailable";
    try {
      if (!env.VOICE_CONTROL || !env.VOICE_CONTROL_API_SECRET) throw new Error("Voice configuration missing");
      voiceStage = "registration";
      const registered = await env.VOICE_CONTROL.fetch("https://voice.internal/register", {
        method: "POST",
        headers: { Authorization: "Bearer " + env.VOICE_CONTROL_API_SECRET, "Content-Type": "application/json" },
        body: JSON.stringify({request_id: row.id, callback_token: callbackToken, destination: row.destination_number, from: env.TELNYX_OUTBOUND_FROM})
      });
      voiceHttpStatus = registered.status;
      const dispatch = await registered.json();
      controllerStage = ["request_validation","assistant_configuration","provider_connections","voice_session_ready","complete"].includes(dispatch.stage) ? dispatch.stage : null;
      if (registered.status === 503 && ["provider_insufficient_credit","credit_check_unavailable"].includes(dispatch.code)) registrationError = dispatch.code;
      if (!registered.ok) throw new Error("Voice controller unavailable");
      voiceStage = "contract_validation";
      if (dispatch.endpoint !== "https://api.telnyx.com/v2/calls" || dispatch.payload?.to !== row.destination_number || dispatch.payload?.from !== env.TELNYX_OUTBOUND_FROM || dispatch.payload?.command_id !== requestId || dispatch.payload?.time_limit_secs !== OUTBOUND_MAX_SECONDS || dispatch.payload?.connection_id !== env.OUTBOUND_VOICE_APP_ID || new URL(dispatch.payload?.stream_url).origin !== env.OUTBOUND_VOICE_ORIGIN.replace(/^https:/, "wss:")) throw new Error("Voice contract mismatch");
      endpoint = dispatch.endpoint;
      telnyxPayload = dispatch.payload;
    } catch {
      console.warn(JSON.stringify({event:"outbound_voice_registration_failed",stage:voiceStage,status:voiceHttpStatus,controller_stage:controllerStage}));
      const stopped = await db.prepare("UPDATE outbound_requests SET status = 'failed', last_error = ?, completed_at = CURRENT_TIMESTAMP WHERE id = ? AND callback_token = ? AND status = 'dialing' AND telnyx_call_id IS NULL AND answered_at IS NULL").bind(registrationError,requestId,callbackToken).run();
      if (stopped.meta?.changes !== 1) return reply({error:"Uncertain registration state"}, 503);
      // Only this branch runs strictly before issuing the provider POST.
      return reply({id:requestId, status:"not_dispatched", phase:"voice_preflight", code:registrationError}, 503);
    }
  }

`;
export function patchPhone(original) {
  const start = original.indexOf("async function approveOutboundRequest("),
    end = original.indexOf("async function handleOutboundStatus(", start);
  if (start < 0 || end < 0)
    throw new Error("Unexpected source; no patch applied");
  const old = original.slice(start, end);
  let region = old;
  function replaceOnce(a, b) {
    if (region.split(a).length !== 2)
      throw Error("Outbound source changed; no patch applied");
    region = region.replace(a, b);
  }
  if (region.includes("GUARDED_OUTBOUND_VOICE_")) {
    const begin = region.indexOf("  // GUARDED_OUTBOUND_VOICE_"),
      after = region.indexOf("  let response;", begin);
    const previous = region.slice(begin, after);
    if (
      begin < 0 ||
      after < 0 ||
      !approvedSurroundings.has(
        hash(region.slice(0, begin) + region.slice(after)),
      ) ||
      !(previous === guardedBlock || approvedV1.has(hash(previous)))
    )
      throw Error("Unknown guarded approver revision; no patch applied");
    replaceOnce(previous, guardedBlock);
  } else {
    if (!approvedOriginals.has(hash(region)))
      throw Error("Unreviewed original approver; no patch applied");
    replaceOnce("  const endpoint =", "  let endpoint =");
    replaceOnce("  const telnyxPayload = {", "  let telnyxPayload = {");
    replaceOnce("  let response;", guardedBlock + "  let response;");
    replaceOnce(
      "      : null;\n\n  await db.prepare(`\n    UPDATE outbound_requests\n    SET telnyx_call_id = ?",
      `      : (env.OUTBOUND_VOICE_MODE === "guarded_jp" && row.language === "ja" && typeof result.data?.call_control_id === "string" ? result.data.call_control_id : null);

  await db.prepare(\`\n    UPDATE outbound_requests\n    SET telnyx_call_id = ?`,
    );
    replaceOnce(
      "SET telnyx_call_id = ?",
      "SET telnyx_call_id = COALESCE(?, telnyx_call_id)",
    );
  }
  const source = original.slice(0, start) + region + original.slice(end);
  const originalGuard = old.split(/  (?:let|const) endpoint =/)[0];
  if (region.split("  let endpoint =")[0] !== originalGuard)
    throw Error("Protected approval checks changed; no patch applied");
  if (
    source.slice(0, start) !== original.slice(0, start) ||
    source.slice(source.indexOf("async function handleOutboundStatus(")) !==
      original.slice(end)
  )
    throw Error("Protected code changed");
  return {
    source,
    validation: {
      original_sha256: hash(original),
      patched_sha256: hash(source),
      protected_prefix_sha256: hash(original.slice(0, start)),
      protected_suffix_sha256: hash(original.slice(end)),
      inbound_byte_identical: true,
      authorization_guard_unchanged: true,
    },
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output)
    throw Error("Supply private original and output paths");
  const result = patchPhone(readFileSync(input, "utf8"));
  writeFileSync(output, result.source, { mode: 0o600 });
  console.log(JSON.stringify(result.validation));
}
