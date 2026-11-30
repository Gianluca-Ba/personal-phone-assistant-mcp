import { buildSummary, infer, renderSummary } from "./summary.mjs";
import { minimizeCallReport } from "./privacy.mjs";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const noTranscript = { messages: [], complete: false };
const unknownEvidence = { state: "unavailable" };
const taskOutcomes = new Set([
  "successful",
  "partially_successful",
  "unresolved",
  "failed",
]);
const recordedSummarySeparator = "\n\n";
const uniqueOutbound =
  "(SELECT CASE WHEN COUNT(*) = 1 THEN MIN(id) END FROM outbound_requests WHERE conversation_id = c.id)";
const maxTranscriptMessages = 160;
const maxTranscriptBytes = 64 * 1024;
const maxTranscriptTurnBytes = 6000;
const maxTranscriptPageBytes = 512 * 1024;
const maxSummaryInferences = 96;

function failure(name) {
  const error = new Error(name);
  error.name = name;
  return error;
}

async function boundedJson(response, limit, errorName) {
  const reader = response.body?.getReader();
  if (!reader) throw failure(errorName);
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => {});
        throw failure(errorName);
      }
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch {
    throw failure(errorName);
  } finally {
    reader.releaseLock();
  }
}

export async function sendSummaryEmail(env, payload, fetcher = fetch) {
  if (!env.APPS_SCRIPT_URL || !env.NOTIFICATION_SECRET)
    throw failure("ConfigurationMissing");
  let endpoint;
  try {
    endpoint = new URL(env.APPS_SCRIPT_URL.trim());
  } catch {
    throw failure("InvalidScriptEndpoint");
  }
  if (
    endpoint.origin !== "https://script.google.com" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    !/^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(endpoint.pathname)
  )
    throw failure("InvalidScriptEndpoint");

  const { call_id, created_at } = payload;
  const mail =
    payload.version === 2
      ? {
          version: 2,
          call_id,
          created_at,
          idempotency_key: payload.idempotency_key,
          subject: payload.subject,
          text: payload.text,
          html: payload.html,
        }
      : {
          call_id,
          created_at,
          summary: "È disponibile un nuovo riepilogo nel pannello privato.",
        };
  const signal = AbortSignal.timeout(12000);
  let response = await fetcher(endpoint.href, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...mail, token: env.NOTIFICATION_SECRET }),
    redirect: "manual",
    signal,
  });
  if ([301, 302, 303].includes(response.status)) {
    const location = response.headers.get("location");
    const target =
      location && URL.canParse(location, endpoint)
        ? new URL(location, endpoint)
        : null;
    void response.body?.cancel().catch(() => {});
    if (
      target?.origin !== "https://script.googleusercontent.com" ||
      target.username ||
      target.password ||
      target.pathname !== "/macros/echo" ||
      target.hash
    )
      throw failure("InvalidScriptRedirect");
    // Only retrieve the response produced by Apps Script. Never forward the
    // authenticated POST, including its secret or report, to a redirect.
    response = await fetcher(target.href, {
      method: "GET",
      redirect: "manual",
      signal,
    });
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status >= 300 && response.status < 400)
      throw failure("InvalidScriptRedirect");
    throw failure("EmailHTTPFailure");
  }
  return boundedJson(response, 32 * 1024, "SummaryDeliveryContractMismatch");
}

export async function fetchConversation(env, callId, fetcher = fetch) {
  if (!uuid.test(callId)) throw failure("InvalidConversationId");
  const messages = [];
  const encoder = new TextEncoder();
  let bytes = 0;
  let omitted = false;
  for (let page = 1; page <= 20; page++) {
    const url = `https://api.telnyx.com/v2/ai/conversations/${encodeURIComponent(callId)}/messages?page%5Bnumber%5D=${page}&page%5Bsize%5D=100`;
    const r = await fetcher(url, {
      headers: { authorization: `Bearer ${env.TELNYX_API_KEY}` },
      signal: AbortSignal.timeout(15000),
      redirect: "manual",
    });
    if (r.status === 404) return noTranscript;
    if (!r.ok) throw failure("TranscriptLookupHTTPFailure");
    const b = await boundedJson(
      r,
      maxTranscriptPageBytes,
      "TranscriptLookupFormatFailure",
    );
    if (!Array.isArray(b.data)) throw failure("TranscriptLookupFormatFailure");
    if (
      b.data.some(
        (message) =>
          message?.conversation_id != null &&
          message.conversation_id !== callId,
      )
    )
      throw failure("ConversationIdentityMismatch");
    for (const message of b.data) {
      // Keep whole utterances so partial quotes cannot masquerade as complete
      // evidence and label the transcript partial when material is omitted.
      const size =
        typeof message?.text === "string"
          ? encoder.encode(message.text).byteLength
          : 0;
      if (size > maxTranscriptTurnBytes) {
        omitted = true;
        continue;
      }
      if (
        messages.length >= maxTranscriptMessages ||
        bytes + size > maxTranscriptBytes
      )
        return { messages, complete: false };
      messages.push(message);
      bytes += size;
    }
    const total = b.meta?.total_pages;
    const validTotal =
      Number.isSafeInteger(total) &&
      (total > 0 || (total === 0 && page === 1 && !b.data.length));
    if (validTotal && page >= total) return { messages, complete: !omitted };
    // Without pagination metadata the provider's completeness is not provable.
    if (!validTotal && b.data.length < 100)
      return { messages, complete: false };
  }
  return { messages, complete: false };
}
async function loadClaimedSummary(db, selected) {
  if (
    !db ||
    !selected?.id ||
    !uuid.test(selected.call_id) ||
    !Number.isSafeInteger(selected.notification_attempts) ||
    selected.notification_attempts < 1 ||
    typeof selected.notification_next_attempt_at !== "string"
  )
    throw failure("NotificationIdentityMissing");
  const row = await db
    .prepare(
      `
      SELECT s.id, s.call_id, s.summary_it, s.outcome, s.action_required,
             s.notification_attempts, s.notification_next_attempt_at,
             c.created_at, c.started_at, c.ended_at, c.status, c.direction,
             COALESCE(unixepoch(c.ended_at), unixepoch(c.created_at))
               BETWEEN unixepoch('now','-30 minutes') AND unixepoch() AS recent_call,
             o.id AS outbound_request_id, o.status AS outbound_status, o.instructions,
             o.started_at AS outbound_started_at, o.answered_at AS outbound_answered_at,
             COALESCE(o.duration_seconds,
               CASE WHEN unixepoch(c.ended_at) >= unixepoch(c.started_at)
                    THEN unixepoch(c.ended_at) - unixepoch(c.started_at) END) AS duration_seconds
      FROM call_summaries s JOIN calls c ON c.id = s.call_id
      LEFT JOIN outbound_requests o ON c.direction = 'outbound' AND o.id = ${uniqueOutbound}
      WHERE s.id = ? AND s.call_id = ? AND s.notification_status = 'sending'
        AND s.notification_attempts = ? AND s.notification_next_attempt_at = ?
        AND s.notification_next_attempt_at > CURRENT_TIMESTAMP
      `,
    )
    .bind(
      selected.id,
      selected.call_id,
      selected.notification_attempts,
      selected.notification_next_attempt_at,
    )
    .first();
  if (!row || !["inbound", "outbound"].includes(row.direction))
    throw failure("SummaryLeaseLost");
  return row;
}

function readRecordedReport(row) {
  if (!taskOutcomes.has(row.outcome) || typeof row.summary_it !== "string")
    return null;
  const end = row.summary_it.indexOf(recordedSummarySeparator);
  if (end < 1) return null;
  const title = row.summary_it.slice(0, end);
  const body = row.summary_it.slice(end + recordedSummarySeparator.length);
  if (!body.trim() || title.length > 120 || body.length > 6000) return null;
  return {
    title_it: title,
    summary_it: body,
    task_outcome: row.outcome,
    next_action: row.action_required ?? null,
  };
}

async function readLinkedConversation(env, row, fetcher) {
  // The D1 call id is the provider conversation id. For outbound, the
  // approved task must also resolve uniquely to the same call in D1.
  if (row.direction === "outbound" && !row.outbound_request_id) return null;
  const data = await getConversationDetails(env, row.call_id, fetcher);
  if (
    !data ||
    (["inbound", "outbound"].includes(data.metadata?.direction) &&
      data.metadata.direction !== row.direction) ||
    (row.direction === "outbound" &&
      data.metadata?.outbound_request_id !== row.outbound_request_id) ||
    (row.direction === "inbound" && data.metadata?.outbound_request_id != null)
  )
    return null;
  return data;
}

/**
 * @param {{ fetcher?: typeof fetch, infer?: (system: string, input: any) => Promise<any> }} [options]
 */
export async function prepareNotification(env, selected, options = {}) {
  const deadline = Date.now() + 8 * 60 * 1000;
  const fetcher = options.fetcher ?? fetch;
  const db = env["phone-assistant-db"];
  const row = await loadClaimedSummary(db, selected);
  const persistedReport = readRecordedReport(row);
  const permitIndexRetry =
    !persistedReport &&
    row.notification_attempts === 1 &&
    row.recent_call === 1;
  let linked = null;
  try {
    linked = await readLinkedConversation(env, row, fetcher);
  } catch (error) {
    if (error?.name !== "ConversationNotIndexed") throw error;
    if (permitIndexRetry) throw failure("TranscriptIndexingPending");
  }
  let conversation = noTranscript;
  if (linked) {
    try {
      conversation = await fetchConversation(env, row.call_id, fetcher);
      if (!conversation.messages.length && permitIndexRetry)
        throw failure("TranscriptIndexingPending");
    } catch (error) {
      if (error?.name !== "ConversationIdentityMismatch") throw error;
    }
  }
  const voiceEvidence = linked
    ? readVoiceEvidence(linked, row)
    : unknownEvidence;
  let inferenceRequests = 0;
  const summary = await buildSummary(
    { ...row, summary_it: null },
    conversation.messages,
    {
      complete: conversation.complete,
      voiceEvidence,
      persistedReport,
      includeTranscript: false,
      infer: (system, input) => {
        if (Date.now() > deadline) throw failure("SummaryProcessingDeadline");
        if (inferenceRequests >= maxSummaryInferences)
          throw failure("SummaryInferenceBudgetExceeded");
        inferenceRequests++;
        return options.infer
          ? options.infer(system, input)
          : infer(env, system, input);
      },
    },
  );
  summary.title_it =
    minimizeCallReport(summary.title_it, 120) || "Esito della chiamata";
  summary.summary_it =
    minimizeCallReport(summary.summary_it, 3000) ||
    "Riepilogo non disponibile.";
  summary.next_action = minimizeCallReport(summary.next_action, 240) || null;
  const message = renderSummary(summary, {
    preparedAt: new Date().toISOString(),
  });
  await persistPreparedSummary(db, row, summary, Boolean(persistedReport));
  return message;
}
export async function persistPreparedSummary(
  db,
  row,
  summary,
  recorded = false,
) {
  // Update only the leased summary. The existing result fields record the
  // same report sent by email and preserve its meaning across retries.
  const canonical =
    summary.title_it + recordedSummarySeparator + summary.summary_it;
  const result = await db
    .prepare(
      `
    UPDATE call_summaries SET summary_it = ?, outcome = ?, action_required = ?
    WHERE id = ? AND call_id = ? AND summary_it IS ? AND outcome IS ? AND action_required IS ?
      AND notification_status = 'sending'
      AND notification_attempts = ? AND notification_next_attempt_at = ?
      AND notification_next_attempt_at > CURRENT_TIMESTAMP
      AND EXISTS (SELECT 1 FROM calls c WHERE c.id = ? AND c.direction = ?
        AND (c.direction <> 'outbound' OR ${uniqueOutbound} IS ?))
  `,
    )
    .bind(
      recorded ? row.summary_it : canonical,
      recorded ? row.outcome : summary.task_outcome,
      recorded ? row.action_required : summary.next_action,
      row.id,
      row.call_id,
      row.summary_it ?? null,
      row.outcome ?? null,
      row.action_required ?? null,
      row.notification_attempts,
      row.notification_next_attempt_at,
      row.call_id,
      row.direction,
      row.outbound_request_id ?? null,
    )
    .run();
  if (result.meta?.changes !== 1) throw failure("SummaryPersistenceConflict");
}
async function getConversationDetails(env, callId, fetcher) {
  if (!uuid.test(callId)) return null;
  const r = await fetcher(
    `https://api.telnyx.com/v2/ai/conversations/${encodeURIComponent(callId)}`,
    {
      headers: { authorization: `Bearer ${env.TELNYX_API_KEY}` },
      signal: AbortSignal.timeout(10000),
      redirect: "manual",
    },
  );
  if (r.status === 404) throw failure("ConversationNotIndexed");
  if (!r.ok) throw failure("TranscriptLookupHTTPFailure");
  const raw = await boundedJson(
    r,
    maxTranscriptPageBytes,
    "TranscriptLookupFormatFailure",
  );
  const data = raw?.data ?? raw;
  return data?.id === callId ? data : null;
}

function readVoiceEvidence(c, row) {
  const unknown = unknownEvidence;
  if (row.direction !== "outbound" || !row.outbound_request_id) return unknown;
  try {
    const m = c.metadata;
    if (
      c.id !== row.call_id ||
      m?.outbound_request_id !== row.outbound_request_id ||
      m.direction !== "outbound" ||
      m.voice_output_audit_final !== "true"
    )
      return unknown;
    const audit =
      typeof m.voice_output_audit === "string"
        ? JSON.parse(m.voice_output_audit)
        : m.voice_output_audit;
    const completedTaskSpeech =
      audit?.completed_task_speech === undefined
        ? 0
        : audit.completed_task_speech;
    if (
      !audit ||
      !Number.isSafeInteger(audit.released_pcm_bytes) ||
      audit.released_pcm_bytes < 0 ||
      !Number.isSafeInteger(audit.released_responses) ||
      audit.released_responses < 0 ||
      (audit.released_pcm_bytes === 0) !== (audit.released_responses === 0) ||
      !Number.isSafeInteger(completedTaskSpeech) ||
      completedTaskSpeech < 0
    )
      return unknown;
    if (audit.released_pcm_bytes > 0) return { state: "model_audio_released" };
    if (completedTaskSpeech > 0)
      return { state: "carrier_task_speech_completed" };
    return { state: "no_model_audio" };
  } catch {
    // Missing telemetry is uncertainty, never proof of transmission or silence.
    return unknown;
  }
}

export async function fetchVoiceEvidence(env, row, fetcher = fetch) {
  if (row.direction !== "outbound" || !row.outbound_request_id)
    return unknownEvidence;
  try {
    const data = await getConversationDetails(env, row.call_id, fetcher);
    return data ? readVoiceEvidence(data, row) : unknownEvidence;
  } catch {
    return unknownEvidence;
  }
}
export function validateAcknowledgement(result, callId) {
  if (result?.error === "delivery_outcome_unknown")
    throw failure("SummaryDeliveryOutcomeUnknown");
  if (result?.error === "invalid_v2_payload")
    throw failure("SummaryDeliveryPayloadRejected");
  if (
    result?.ok !== true ||
    result?.version !== 2 ||
    result?.call_id !== callId ||
    (result?.sent === true) === (result?.duplicate === true)
  )
    throw failure("SummaryDeliveryContractMismatch");
}
