// Limit the security patch to the reviewed notification sender. The verified
// production entry remains a private build input.
export function hardenPhoneNotificationEgress(source) {
  const prepareImport =
    /^import \{ prepareNotification, validateAcknowledgement \} from (["'][^"\r\n']+["']);$/gm;
  const imports = [...source.matchAll(prepareImport)];
  if (imports.length !== 1 || !source.includes("// CALL_SUMMARY_V2"))
    throw new Error("Notification import or version not recognized");

  const start = source.indexOf("async function sendOne(");
  const end = source.indexOf("async function getEligible(", start);
  if (start < 0 || end < 0)
    throw new Error("Notification sender not recognized");
  const prefix = source
    .slice(0, start)
    .replace(
      prepareImport,
      "import { prepareNotification, sendSummaryEmail, validateAcknowledgement } from $1;",
    );
  let sender = source.slice(start, end);
  function replace(from, to) {
    if (sender.split(from).length !== 2)
      throw new Error("Notification sender changed");
    sender = sender.replace(from, to);
  }
  replace(
    `
    const endpoint = new URL(env.APPS_SCRIPT_URL.trim());

    if (
      endpoint.protocol !== 'https:' ||
      endpoint.hostname !== 'script.google.com' ||
      !endpoint.pathname.startsWith('/macros/s/') ||
      !endpoint.pathname.endsWith('/exec')
    ) {
      throw new Error('InvalidScriptEndpoint');
    }
`,
    "",
  );
  replace(
    `    const response = await fetch(endpoint.toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        ...(v2 || {}),
        token: env.NOTIFICATION_SECRET,
        call_id: row.call_id,
        summary: v2 ? v2.text : emailSummary,
        created_at: row.created_at
      }),
      redirect: 'follow'
    });

    if (!response.ok) {
      throw new Error('EmailHTTPFailure');
    }

    const result = await response.json();`,
    `    const result = await sendSummaryEmail(env, {
      ...(v2 || {}),
      call_id: row.call_id,
      summary: v2 ? v2.text : emailSummary,
      created_at: row.created_at
    });`,
  );
  replace(
    "    const attempts = claim.notification_attempts;",
    `    const attempts = claim.notification_attempts;
    const review = attempts >= 12 || [
      'SummaryDeliveryOutcomeUnknown',
      'SummaryDeliveryPayloadRejected',
      'InvalidScriptEndpoint',
      'InvalidScriptRedirect'
    ].includes(name);`,
  );
  replace(
    `      SET notification_status='pending',
          notification_next_attempt_at=datetime('now', ?),
          notification_last_error=?`,
    `      SET notification_status=?,
          notification_next_attempt_at=CASE WHEN ? THEN NULL ELSE datetime('now', ?) END,
          notification_last_error=?`,
  );
  replace(
    "      `+${minutes} minutes`,",
    "      review ? 'review' : 'pending',\n      review ? 1 : 0,\n      `+${minutes} minutes`,",
  );
  replace(
    "'NOTIFICATION_RETRY_SCHEDULED',",
    "review ? 'NOTIFICATION_REVIEW_REQUIRED' : 'NOTIFICATION_RETRY_SCHEDULED',",
  );
  replace("delay_minutes: minutes", "delay_minutes: review ? null : minutes");
  replace("return 'pending';", "return review ? 'review' : 'pending';");
  return prefix + sender + source.slice(end);
}
