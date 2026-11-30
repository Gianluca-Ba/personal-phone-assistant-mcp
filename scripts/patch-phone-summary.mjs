// Surgical notification-only patch. Never commit the private phone snapshot.
import { createHash } from "node:crypto";

export function upgradePhoneSummary(source, modulePath) {
  const importPattern =
    /^import \{ prepareNotification, validateAcknowledgement \} from (?:"[^"\r\n]+"|'[^'\r\n]+');$/gm;
  if (
    [...source.matchAll(importPattern)].length !== 1 ||
    source.split("// CALL_SUMMARY_V2").length !== 2
  )
    throw new Error("Existing V2 notification source not recognized");
  const start = source.indexOf("async function sendOne(");
  const end = source.indexOf("async function getEligible(", start);
  if (start < 0 || end < 0)
    throw new Error("Notification source not recognized");
  const before = source
    .slice(0, start)
    .replace(
      importPattern,
      () =>
        `import { prepareNotification, validateAcknowledgement } from ${JSON.stringify(modulePath)};`,
    );
  const after = source.slice(end);
  let region = source.slice(start, end);
  const once = (from, to) => {
    if (region.split(from).length !== 2)
      throw new Error("Notification source changed");
    region = region.replace(from, () => to);
  };
  once(
    "    WHERE id=?\n      AND notification_status IN ('pending','sending')",
    "    WHERE id=? AND call_id=?\n      AND notification_status IN ('pending','sending')",
  );
  once(
    "  `).bind(row.id).run();\n\n  if (claim.meta?.changes !== 1) return 'skipped';",
    `    RETURNING notification_attempts, notification_next_attempt_at
  \`).bind(row.id, row.call_id).first();

  if (!claim) return 'skipped';`,
  );
  once(
    "await prepareNotification(env, row)",
    "await prepareNotification(env, { ...row, ...claim })",
  );
  const lease = `      WHERE id=? AND call_id=? AND notification_status='sending'
        AND notification_attempts=? AND notification_next_attempt_at=?`;
  once(
    `    await db.prepare(\`
      UPDATE call_summaries
      SET notification_status='sent',
          notification_next_attempt_at=NULL,
          notification_last_error=NULL
      WHERE id=?
    \`).bind(row.id).run();`,
    `    const sent = await db.prepare(\`
      UPDATE call_summaries
      SET notification_status='sent',
          notification_next_attempt_at=NULL,
          notification_last_error=NULL
${lease}
    \`).bind(row.id, row.call_id, claim.notification_attempts, claim.notification_next_attempt_at).run();
    if (sent.meta?.changes !== 1) return 'skipped';`,
  );
  once(
    `    const attemptRow = await db.prepare(\`
      SELECT notification_attempts AS n
      FROM call_summaries
      WHERE id=?
    \`).bind(row.id).first();

    const attempts = Number(attemptRow?.n || 1);`,
    "    const attempts = claim.notification_attempts;",
  );
  once(
    `    await db.prepare(\`
      UPDATE call_summaries
      SET notification_status='pending',
          notification_next_attempt_at=datetime('now', ?),
          notification_last_error=?
      WHERE id=?
    \`).bind(
      \`+\${minutes} minutes\`,
      name,
      row.id
    ).run();`,
    `    const scheduled = await db.prepare(\`
      UPDATE call_summaries
      SET notification_status='pending',
          notification_next_attempt_at=datetime('now', ?),
          notification_last_error=?
${lease}
    \`).bind(
      \`+\${minutes} minutes\`,
      name,
      row.id,
      row.call_id,
      attempts,
      claim.notification_next_attempt_at
    ).run();
    if (scheduled.meta?.changes !== 1) return 'skipped';`,
  );
  return { source: before + region + after };
}

export function patchPhoneSummary(source, modulePath) {
  if (source.includes("CALL_SUMMARY_V2"))
    throw new Error("Summary patch already applied");
  const start = source.indexOf("async function sendOne("),
    end = source.indexOf("async function getEligible(", start);
  if (start < 0 || end < 0)
    throw new Error("Notification source not recognized");
  let region = source.slice(start, end);
  const once = (a, b) => {
    if (region.split(a).length !== 2)
      throw new Error("Notification source changed");
    region = region.replace(a, b);
  };
  const payloadStart = region.indexOf("  // Existing Apps Script"),
    payloadEnd = region.indexOf("\n  try {", payloadStart);
  if (payloadStart < 0 || payloadEnd < 0)
    throw new Error("Legacy email composition not recognized");
  // Preserve the legacy sender while downstream v2 support is being verified.
  once(
    "notification_next_attempt_at=datetime('now','+5 minutes')",
    "notification_next_attempt_at=datetime('now','+10 minutes')",
  );
  once(
    "    const response = await fetch(endpoint.toString(), {",
    `    const v2 = env.CALL_SUMMARY_FORMAT === 'v2' ? await prepareNotification(env, row) : null; // CALL_SUMMARY_V2\n    const response = await fetch(endpoint.toString(), {`,
  );
  once(
    "      body: JSON.stringify({\n        token: env.NOTIFICATION_SECRET,",
    "      body: JSON.stringify({\n        ...(v2 || {}),\n        token: env.NOTIFICATION_SECRET,",
  );
  once(
    "        summary: emailSummary,",
    "        summary: v2 ? v2.text : emailSummary,",
  );
  once(
    "    if (result?.ok !== true) {",
    "    if (v2) validateAcknowledgement(result, row.call_id);\n    if (result?.ok !== true) {",
  );
  // Modules cannot change dial/DTMF/auth paths. Only sendOne and selected data change.
  const before = source.slice(0, start),
    after = source.slice(end);
  const sqlOld =
    "s.id, s.call_id, s.summary_it, c.created_at,\n      c.direction, o.id AS outbound_request_id,";
  const sqlNew =
    "s.id, s.call_id, s.summary_it, c.created_at, c.started_at, c.ended_at, c.status,\n      c.direction, o.id AS outbound_request_id,";
  if (after.split(sqlOld).length !== 2)
    throw new Error("Notification query changed");
  let output =
    `import { prepareNotification, validateAcknowledgement } from ${JSON.stringify(modulePath)};\n` +
    before +
    region +
    after.replace(sqlOld, sqlNew);
  // Extraction/translation can exceed the 30-second post-response lifetime.
  // Keep durable pending rows and let the EXISTING cron run them (15-minute
  // scheduled lifetime); do not change the webhook acknowledgement or voice.
  const background = "if (outcome.summaryPresent) {";
  if (output.split(background).length !== 2)
    throw new Error("Insight dispatch changed");
  output = output.replace(
    background,
    "if (outcome.summaryPresent && env.CALL_SUMMARY_FORMAT !== 'v2') {",
  );
  output = output.replace(
    "const rows = await getEligible(db, limit);",
    "const rows = await getEligible(db, env.CALL_SUMMARY_FORMAT === 'v2' ? 1 : limit);",
  );
  return {
    source: upgradePhoneSummary(output, modulePath).source,
    validation: {
      notification_only: true,
      original_sha256: createHash("sha256").update(source).digest("hex"),
      protected_prefix_sha256: createHash("sha256")
        .update(before)
        .digest("hex"),
      protected_suffix_sha256: createHash("sha256")
        .update(after.replace(sqlOld, sqlNew))
        .digest("hex"),
    },
  };
}
