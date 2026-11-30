import { fileURLToPath } from "node:url";

const helper = fileURLToPath(
  new URL("../workers/phone/src/security.mjs", import.meta.url),
);
const ownerProof = fileURLToPath(
  new URL("../workers/security/outbound-consent.mjs", import.meta.url),
);

const privateInterfaces = `
// PHONE_PRIVATE_OUTBOUND_V1. Named Worker entrypoints are not HTTP routes.
async function rpcReply(operation) {
  try {
    const response = await operation();
    return { status: response.status, body: await response.json() };
  } catch {
    return { status: 503, body: { error: "Outbound processing failed" } };
  }
}

export class PhoneOutbound extends WorkerEntrypoint {
  async createOutbound(input) {
    const db = this.env["phone-assistant-db"];
    if (!db) return { status: 503, body: { error: "Database unavailable" } };
    if (!input || !["destination_number", "language", "instructions"].every(
      (key) => typeof input[key] === "string"
    )) return { status: 422, body: { error: "Invalid outbound request" } };
    const { destination_number, language, instructions } = input;
    const request = new Request("https://phone.internal/outbound/requests", {
      method: "POST",
      body: JSON.stringify({ destination_number, language, instructions })
    });
    return rpcReply(() => createOutboundRequest(request, this.env, db, true));
  }

  async approveOutbound(intent) {
    const db = this.env["phone-assistant-db"];
    if (!db) return { status: 503, body: { error: "Database unavailable" } };
    if (!(await matchesPhoneApproval(intent)) ||
        !(await verifyOutboundOwnerProof(this.env.OUTBOUND_OWNER_PROOF_SECRET, intent, intent.proof)))
      return { status: 403, body: { error: "Valid owner confirmation required" } };
    return rpcReply(() => approveOutboundRequest(null, this.env, db, intent.id, intent));
  }
}

export class PhoneVoice extends WorkerEntrypoint {
  async updateOutboundStatus(input) {
    const db = this.env["phone-assistant-db"];
    if (!db) return { status: 503, body: { error: "Database unavailable" } };
    if (!input || !isPhoneUuid(input.callback_token))
      return { status: 401, body: { error: "Unauthorized" } };
    return updatePhoneStatus(db, input.request_id, {
      callId: input.call_id,
      status: input.status,
      duration: input.duration
    }, input.callback_token);
  }
}

async function handleSignedCarrierStatus(request, env, db, requestId) {
  if (request.method !== "POST")
    return reply({ error: "Method not allowed" }, 405);
  let raw;
  try {
    raw = await readPhoneBody(request, 8192);
  } catch (error) {
    return reply({ error: "Invalid callback body" }, error instanceof RangeError ? 413 : 400);
  }
  if (!(await verifyTelnyx(request, raw, env.TELNYX_PUBLIC_KEY)))
    return reply({ error: "Invalid signature" }, 401);
  let fields;
  try {
    fields = request.headers.get("content-type")?.includes("application/json")
      ? JSON.parse(raw)
      : Object.fromEntries(new URLSearchParams(raw));
  } catch {
    return reply({ error: "Invalid callback" }, 400);
  }
  const result = await updatePhoneStatus(db, requestId, {
    callId: fields?.CallSid || fields?.call_sid,
    status: String(fields?.CallStatus || fields?.CallStatusEvent ||
      fields?.CallStatusCallbackEvent || fields?.call_status || "").toLowerCase(),
    duration: fields?.CallDuration
  });
  return reply(result.body, result.status);
}

`;

export function patchPhoneSecurity(original, paths = {}) {
  if (original.includes("PHONE_PRIVATE_OUTBOUND_V1"))
    throw new Error("Phone security entrypoints already applied");
  function once(source, from, to) {
    if (source.split(from).length !== 2)
      throw new Error("Unrecognized Phone security patch point");
    return source.replace(from, to);
  }
  let source = original;
  const patch = (from, to) => {
    source = once(source, from, to);
  };

  patch(
    "async function createOutboundRequest(request, env, db) {",
    "async function createOutboundRequest(request, env, db, privateService = false) {",
  );
  patch(
    "    !outboundAuthorized(\n      request,\n      env.OUTBOUND_API_SECRET",
    "    !privateService && !outboundAuthorized(\n      request,\n      env.OUTBOUND_API_SECRET",
  );
  patch(
    `    const raw = await request.text();

    if (encoder.encode(raw).length > 8192) {
      return reply({ error: "Request too large" }, 413);
    }

    body = JSON.parse(raw);
  } catch {
    return reply({ error: "Invalid JSON" }, 400);
  }`,
    `    body = JSON.parse(await readPhoneBody(request, 8192));
  } catch (error) {
    return reply(
      { error: error instanceof RangeError ? "Request too large" : "Invalid JSON" },
      error instanceof RangeError ? 413 : 400
    );
  }`,
  );
  patch(
    "  const id = crypto.randomUUID();\n\n  await db.prepare(`\n    INSERT INTO outbound_requests",
    '  const id = crypto.randomUUID();\n  const quota = phoneRateLimit(env);\n  if (quota === null) return reply({ error: "Outbound limit unavailable" }, 503);\n\n  const inserted = await db.prepare(`\n    INSERT INTO outbound_requests',
  );
  patch(
    `    VALUES (?, ?, ?, ?, 'pending_approval')
  \`).bind(
    id,
    number,
    instructions.trim(),
    language
  ).run();`,
    `    SELECT ?, ?, ?, ?, 'pending_approval'
    WHERE (
      SELECT COUNT(*) FROM outbound_requests
      WHERE created_at >= datetime('now', '-1 hour')
    ) < ?
  \`).bind(
    id,
    number,
    instructions.trim(),
    language,
    quota
  ).run();
  if (inserted.meta?.changes !== 1)
    return reply({ error: "Outbound creation quota reached" }, 429);`,
  );
  patch(
    "  db,\n  requestId\n) {\n  if (\n    !outboundAuthorized(",
    "  db,\n  requestId,\n  intent = null\n) {\n  if (\n    !intent && !outboundAuthorized(",
  );
  patch(
    `  // Atomically claim this request.
  // Only one outbound request can be dialing.`,
    `  if (!phoneApprovalUnexpired(row.created_at))
    return reply({ error: "Approval expired" }, 410);
  const deadline = intent
    ? Math.min(intent.expires_at, Date.parse(intent.proof.approved_at) + 5 * 60_000)
    : null;
  if (intent && (deadline <= Date.now() ||
      intent.destination !== row.destination_number ||
      intent.language !== row.language ||
      intent.instructions !== row.instructions))
    return reply({ error: "Approval no longer matches the request" }, 409);
  const quota = phoneRateLimit(env);
  if (quota === null) return reply({ error: "Outbound limit unavailable" }, 503);

  // The compare-and-set enforces the maximum age, quota and immutable fields
  // on the same write that admits the single outbound dispatch.`,
  );
  patch(
    `    WHERE id = ?
      AND status = 'pending_approval'
      AND NOT EXISTS (`,
    `    WHERE id = ?
      AND status = 'pending_approval'
      AND destination_number = ? AND language = ? AND instructions = ?
      AND unixepoch(created_at) > unixepoch('now', '-30 minutes')
      AND unixepoch(created_at) <= unixepoch('now')
      AND (? IS NULL OR CAST(unixepoch('subsec') * 1000 AS INTEGER) < ?)
      AND (
        SELECT COUNT(*) FROM outbound_requests
        WHERE authorized_at >= datetime('now', '-1 hour')
      ) < ?
      AND NOT EXISTS (`,
  );
  patch(
    "  `).bind(requestId, requestId).run();",
    "  `).bind(requestId, row.destination_number, row.language, row.instructions,\n    deadline, deadline, quota, requestId).run();",
  );
  patch(
    "/webhooks/outbound-status/\${requestId}/\${callbackToken}`;",
    '/webhooks/outbound-status/\${requestId}` +\n    (!intent && env.OUTBOUND_LEGACY_STATUS_API === "true" ? `/\${callbackToken}` : "");',
  );
  patch(
    '      body: JSON.stringify(telnyxPayload),\n      redirect: "manual"',
    '      body: JSON.stringify(telnyxPayload),\n      redirect: "manual",\n      signal: AbortSignal.timeout(30000)',
  );
  patch(
    '  const raw = await request.text();\n\n  if (raw.length > 8192) {\n    return reply({ error: "Payload too large" }, 413);\n  }',
    '  let raw;\n  try { raw = await readPhoneBody(request, 8192); }\n  catch (error) {\n    return reply({ error: "Invalid callback body" }, error instanceof RangeError ? 413 : 400);\n  }',
  );
  patch(
    "    if (outboundStatusMatch) {\n      if (!db)",
    '    if (outboundStatusMatch) {\n      if (env.OUTBOUND_LEGACY_STATUS_API !== "true") return reply({ error: "Not found" }, 404);\n      if (!db)',
  );
  patch(
    "    const outboundStatusMatch = url.pathname.match(",
    "    const signedStatus = url.pathname.match(/^\\/webhooks\\/outbound-status\\/([a-f0-9-]{36})$/);\n" +
      '    if (signedStatus) {\n      if (!db) return reply({ error: "Database unavailable" }, 503);\n' +
      "      return handleSignedCarrierStatus(request, env, db, signedStatus[1]);\n    }\n\n" +
      "    const outboundStatusMatch = url.pathname.match(",
  );
  for (const point of [
    '    if (url.pathname === "/outbound/requests") {',
    "    if (approvalMatch) {",
    '      request.method === "GET"\n    ) {\n      if (!outboundAuthorized(request, env.OUTBOUND_APPROVAL_SECRET)) {',
  ]) {
    const protection =
      '      if (env.OUTBOUND_LEGACY_SERVICE_API !== "true") return reply({ error: "Not found" }, 404);';
    if (point.endsWith("SECRET)) {"))
      patch(
        point,
        point.replace(
          "      if (!outboundAuthorized",
          protection + "\n      if (!outboundAuthorized",
        ),
      );
    else patch(point, point + "\n" + protection);
  }
  patch(
    `        const c = await db.prepare(
          'SELECT COUNT(*) AS total FROM calls'
        ).first();

        const p = await db.prepare(\`
          SELECT COUNT(*) AS total
          FROM call_summaries
          WHERE notification_status!='sent'
        \`).first();

        return reply({
          status: 'ok',
          database: 'connected',
          calls: c?.total ?? 0,
          unsent: p?.total ?? 0
        });`,
    `        await db.prepare('SELECT 1 AS reachable').first();
        return reply({ status: 'ok', database: 'connected' });`,
  );
  patch(
    `      body = await request.text();
    } catch {
      return reply({
        error: 'Body read error'
      }, 400);
    }

    if (encoder.encode(body).length > MAX_BYTES) {
      return reply({
        error: 'Payload too large'
      }, 413);
    }`,
    `      body = await readPhoneBody(request, MAX_BYTES);
    } catch (error) {
      return reply({
        error: error instanceof RangeError ? 'Payload too large' : 'Body read error'
      }, error instanceof RangeError ? 413 : 400);
    }`,
  );
  patch(
    "export default {\n  async fetch(request, env, ctx)",
    privateInterfaces + "export default {\n  async fetch(request, env, ctx)",
  );

  return (
    'import { WorkerEntrypoint } from "cloudflare:workers";\n' +
    "import { readPhoneBody, phoneRateLimit, isPhoneUuid, matchesPhoneApproval, phoneApprovalUnexpired, updatePhoneStatus } from " +
    JSON.stringify(paths.helper ?? helper) +
    ";\n" +
    "import { verifyOutboundOwnerProof } from " +
    JSON.stringify(paths.ownerProof ?? ownerProof) +
    ";\n" +
    source
  );
}
