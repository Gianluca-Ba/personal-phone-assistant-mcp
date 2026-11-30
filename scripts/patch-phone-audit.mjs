// Applies the follow-up to the already locked production source. The build
// verifies every unmodified module against the preceding deployed source map.
export function patchPhoneAudit(source) {
  if (
    !source.includes("export class PhoneOutbound") ||
    !source.includes('OUTBOUND_LEGACY_SERVICE_API !== "true"')
  )
    throw new Error("Phone must already use private telephony entrypoints");

  const replace = (before, after) => {
    if (source.split(before).length !== 2)
      throw new Error("Unexpected Phone audit patch point");
    source = source.replace(before, () => after);
  };

  const start = source.indexOf("  // Atomic claim to prevent concurrent sends");
  const end = source.indexOf("  if (!claim) return 'skipped';", start);
  if (start < 0 || end <= start)
    throw new Error("Notification lease not found");
  replace(
    source.slice(start, end),
    "  const claim = await claimSummaryNotification(db, row);\n\n",
  );
  const legacySummary = source.indexOf("  let emailSummary = row.summary_it;");
  const legacyEnd = source.indexOf("\n  try {", legacySummary);
  if (legacySummary < 0 || legacyEnd <= legacySummary)
    throw new Error("Legacy email formatter not found");
  replace(
    source.slice(legacySummary, legacyEnd),
    '  const emailSummary = "È disponibile un riepilogo nel pannello privato.";',
  );

  replace(
    '  const quota = phoneRateLimit(env);\n  if (quota === null) return reply({ error: "Outbound limit unavailable" }, 503);\n\n  // The compare-and-set',
    `  if (intent && (env.OUTBOUND_VOICE_MODE !== "guarded_jp" || row.language !== "ja"))
    return reply({ code: "OUTBOUND_LANGUAGE_UNAVAILABLE", error: "Guarded outbound currently requires Japanese" }, 422);
  const quota = phoneRateLimit(env);
  if (quota === null) return reply({ error: "Outbound limit unavailable" }, 503);

  // The compare-and-set`,
  );
  replace(
    `  try {
    response = await fetch(endpoint, {
      method: "POST",`,
    `  try {
    response = await sendWithinApproval(deadline, () => fetch(endpoint, {
      method: "POST",`,
  );
  replace(
    `      signal: AbortSignal.timeout(30000)
    });`,
    `      signal: AbortSignal.timeout(30000)
    }), () => null);`,
  );
  replace(
    `  if (!response.ok) {
    await db.prepare(\`
      UPDATE outbound_requests`,
    `  if (response === null) {
    await db.prepare("UPDATE outbound_requests SET status='failed', last_error='approval_expired_before_dispatch', completed_at=CURRENT_TIMESTAMP WHERE id=? AND status='dialing'")
      .bind(requestId).run();
    return reply({ id: requestId, status: "not_dispatched", phase: "approval_deadline", code: "approval_expired_before_dispatch" }, 410);
  }

  if (response.status >= 500 || response.status === 408 || response.status === 409 || response.status >= 300 && response.status < 400) {
    await db.prepare("UPDATE outbound_requests SET last_error=? WHERE id=? AND status='dialing'")
      .bind("telnyx_dispatch_unverified", requestId).run();
    return reply({ status: "dispatch_unknown", message: "Carrier status requires reconciliation" }, 202);
  }

  if (!response.ok) {
    await db.prepare(\`
      UPDATE outbound_requests`,
  );
  replace(
    '      return reply({error:"Guarded outbound voice unavailable"}, 503);',
    '      return reply({id:requestId,status:"not_dispatched",phase:"voice_preflight",code:"voice_controller_unavailable"}, 503);',
  );
  replace(
    `        completed_at = CURRENT_TIMESTAMP
      WHERE id = ?
    \`).bind(
      \`telnyx_http_\${response.status}\`,`,
    `        completed_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'dialing'
    \`).bind(
      \`telnyx_http_\${response.status}\`,`,
  );
  replace(
    `    SET last_error = ?
    WHERE id = ?
  \`).bind(
    errorCategory,`,
    `    SET last_error = ?
    WHERE id = ? AND status = 'dialing'
  \`).bind(
    errorCategory,`,
  );
  replace(
    `    status: String(fields?.CallStatus || fields?.CallStatusEvent ||
      fields?.CallStatusCallbackEvent || fields?.call_status || "").toLowerCase(),`,
    `    status: normalizeCarrierStatus(fields?.CallStatus || fields?.CallStatusEvent ||
      fields?.CallStatusCallbackEvent || fields?.call_status),`,
  );
  replace(
    `  // An outgoing call without a matching local authorization must never
  // be silently labeled inbound or emailed as another person's call.
  if (!outbound && from === String(env.TELNYX_OUTBOUND_FROM || '').trim()) {
    throw new Error('UnmatchedOutboundCall');
  }`,
    `  if (!outbound && inboundCallAttribution(metadata, callControlId, env).status !== 'matched') {
    throw new Error('UnverifiedInsightAttribution');
  }`,
  );
  replace(
    "import { handleInboundIntake, deliverInboundRequests }",
    "import { handleInboundIntake, deliverInboundRequests, inboundCallAttribution }",
  );
  replace(
    "    redirect: 'manual'\n  });\n  if (!response.ok) throw new Error('InsightLookupHTTPFailure');",
    "    redirect: 'manual',\n    signal: AbortSignal.timeout(4500)\n  });\n  if (!response.ok) throw new Error('InsightLookupHTTPFailure');",
  );
  replace(
    "  async scheduled(controller, env, ctx) {",
    `  async scheduled(controller, env, ctx) {
    ctx.waitUntil(reconcileOutbound(env).catch(() => console.error('OUTBOUND_RECONCILIATION_UNAVAILABLE')));`,
  );
  return (
    `import { claimSummaryNotification, normalizeCarrierStatus, reconcileOutbound, sendWithinApproval } from ${JSON.stringify(maintenancePath)};\n` +
    source
  );
}
import { fileURLToPath } from "node:url";

const maintenancePath = fileURLToPath(
  new URL("../workers/phone/src/maintenance.mjs", import.meta.url),
);
