// Offline contract verification. The candidate's carrier fetch is replaced
// before its module is loaded and the two bindings only target local Workers.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { createTestHarness } from "wrangler";
import { issueOutboundOwnerProof } from "../workers/security/outbound-consent.mjs";

const privateRoot = resolve(".wrangler");
const input = resolve(process.argv[2] ?? ".");
assert(
  input.startsWith(privateRoot + sep),
  "Supply the private Phone candidate entry",
);
const source = readFileSync(input, "utf8");
const audit = source.includes("reconcileOutbound(env)");
assert(
  source.includes("PHONE_PRIVATE_OUTBOUND_V1"),
  "Phone security patch is missing",
);
mkdirSync(privateRoot, { recursive: true });
const root = mkdtempSync(join(privateRoot, "phone-security-test-"));
const phoneEntry = join(root, "phone.mjs");
const callerEntry = join(root, "caller.mjs");
const carrierId = "offline-carrier-call";
const date = "2026-10-24";
const testNumber = "+12025550101";
const voiceConnection = "456789";
const voiceOrigin = "https://voice.invalid";
const proofSecret = randomBytes(32).toString("base64url");
const keys = await crypto.subtle.generateKey("Ed25519", true, [
  "sign",
  "verify",
]);
const telnyxPublicKey = Buffer.from(
  await crypto.subtle.exportKey("raw", keys.publicKey),
).toString("base64");
const phoneName = "offline-phone-boundary";
const callerName = "offline-phone-caller";
writeFileSync(
  phoneEntry,
  `
const fetch = async (url, settings) => {
  const target = new URL(url);
  const payload = JSON.parse(settings.body);
  if (target.origin !== "https://api.telnyx.com" || settings?.method !== "POST" ||
      (payload.To ?? payload.to) !== ${JSON.stringify(testNumber)})
    throw new Error("External access disabled");
  if (${audit}) {
    if (target.pathname !== "/v2/calls" || payload.connection_id !== ${JSON.stringify(voiceConnection)})
      throw new Error("Guarded Voice transport required");
    return Response.json({ data: { call_control_id: ${JSON.stringify(carrierId)} } });
  }
  const callback = new URL(payload.StatusCallback);
  if (!/^\\/webhooks\\/outbound-status\\/[a-f0-9-]{36}$/.test(callback.pathname))
    throw new Error("Outbound callback must be token-free");
  return Response.json({ call_sid: ${JSON.stringify(carrierId)} });
};
` + source,
  { mode: 0o600 },
);
writeFileSync(
  callerEntry,
  `
export default { async fetch(request, env) {
  const path = new URL(request.url).pathname;
  const input = await request.json();
  if (path === "/register") return Response.json({
    stage: "complete", endpoint: "https://api.telnyx.com/v2/calls",
    payload: {
      connection_id: ${JSON.stringify(voiceConnection)}, command_id: input.request_id,
      to: input.destination, from: input.from, time_limit_secs: 300,
      stream_url: "wss://voice.invalid/stream",
    },
  });
  const result = path === "/create" ? await env.OUTBOUND.createOutbound(input)
    : path === "/approve" ? await env.OUTBOUND.approveOutbound(input)
    : await env.STATUS.updateOutboundStatus(input);
  return Response.json(result.body, { status: result.status });
} };
`,
  { mode: 0o600 },
);
const harness = createTestHarness({
  workers: [
    {
      config: {
        name: phoneName,
        main: phoneEntry,
        compatibility_date: date,
        d1_databases: [
          {
            binding: "phone-assistant-db",
            database_name: "offline-security",
            database_id: "00000000-0000-0000-0000-000000000001",
          },
        ],
        vars: {
          OUTBOUND_LEGACY_SERVICE_API: "false",
          OUTBOUND_LEGACY_STATUS_API: "false",
          OUTBOUND_API_SECRET: "ignored-local-secret-creation-only",
          OUTBOUND_APPROVAL_SECRET: "ignored-local-secret-approval-only",
          OUTBOUND_OWNER_PROOF_SECRET: proofSecret,
          TELNYX_API_KEY: "offline",
          TELNYX_TEXML_APP_ID: "123456",
          TELNYX_OUTBOUND_FROM: testNumber,
          TELNYX_ASSISTANT_ID: "offline",
          TELNYX_PUBLIC_KEY: telnyxPublicKey,
          ...(audit
            ? {
                OUTBOUND_VOICE_MODE: "guarded_jp",
                OUTBOUND_VOICE_APP_ID: voiceConnection,
                OUTBOUND_VOICE_ORIGIN: voiceOrigin,
                VOICE_CONTROL_API_SECRET: "offline-fixture",
              }
            : {}),
        },
        services: audit
          ? [{ binding: "VOICE_CONTROL", service: callerName }]
          : [],
      },
    },
    {
      config: {
        name: callerName,
        main: callerEntry,
        compatibility_date: date,
        services: [
          {
            binding: "OUTBOUND",
            service: phoneName,
            entrypoint: "PhoneOutbound",
          },
          { binding: "STATUS", service: phoneName, entrypoint: "PhoneVoice" },
        ],
      },
    },
  ],
});
try {
  await harness.listen();
  const phone = harness.getWorker(phoneName);
  const caller = harness.getWorker(callerName);
  const db = (await phone.getEnv())["phone-assistant-db"];
  await db.exec(
    "CREATE TABLE outbound_requests (id TEXT PRIMARY KEY,destination_number TEXT NOT NULL,instructions TEXT NOT NULL,language TEXT,status TEXT NOT NULL,authorized_at TEXT,telnyx_call_id TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP,started_at TEXT,last_error TEXT,completed_at TEXT,duration_seconds INTEGER,answered_at TEXT,callback_token TEXT,conversation_id TEXT)",
  );
  const fixture = {
    destination_number: testNumber,
    language: audit ? "ja" : "en",
    instructions: "Offline approval contract fixture.",
  };
  const call = (path, body) =>
    caller.fetch("https://caller.invalid" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const row = (id) =>
    db.prepare("SELECT * FROM outbound_requests WHERE id = ?").bind(id).first();
  const create = async (details = fixture) => {
    const response = await call("/create", details);
    assert.equal(response.status, 201);
    return (await response.json()).id;
  };
  const snapshot = (id, details = fixture) => {
    const now = Date.now();
    const canonical = {
      id,
      destination: details.destination_number,
      language: details.language,
      instructions: details.instructions,
      owner: "owner",
      clientId: "https://private-client.invalid",
      created_at: now,
      expires_at: now + 30 * 60_000,
      approval_nonce: crypto.randomUUID(),
    };
    return {
      ...canonical,
      request_digest: createHash("sha256")
        .update(JSON.stringify(canonical))
        .digest("hex"),
    };
  };
  const locked = await phone.fetch("https://phone.invalid/outbound/requests", {
    method: "POST",
    headers: { Authorization: "Bearer ignored-local-secret-creation-only" },
    body: JSON.stringify(fixture),
  });
  assert.equal(locked.status, 404);
  const current = await create();
  const intent = snapshot(current);
  assert.equal((await call("/approve", intent)).status, 403);
  assert.equal((await row(current)).status, "pending_approval");
  const proof = await issueOutboundOwnerProof(proofSecret, intent);
  assert.equal((await call("/approve", { ...intent, proof })).status, 202);
  assert.equal((await row(current)).telnyx_call_id, carrierId);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const raw = new URLSearchParams({
    CallSid: carrierId,
    CallStatus: audit ? "in-progress" : "answered",
  }).toString();
  const signature = Buffer.from(
    await crypto.subtle.sign(
      "Ed25519",
      keys.privateKey,
      new TextEncoder().encode(timestamp + "|" + raw),
    ),
  ).toString("base64");
  const answered = await phone.fetch(
    "https://phone.invalid/webhooks/outbound-status/" + current,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "telnyx-timestamp": timestamp,
        "telnyx-signature-ed25519": signature,
      },
      body: raw,
    },
  );
  assert.equal(answered.status, 200);
  assert((await row(current)).answered_at);
  const ended = await call("/status", {
    request_id: current,
    call_id: carrierId,
    status: "completed",
    duration: 7,
    callback_token: (await row(current)).callback_token,
  });
  assert.equal(ended.status, 200);
  assert.equal((await row(current)).status, "completed");
  assert.equal((await row(current)).duration_seconds, 7);
  assert.equal((await call("/approve", { ...intent, proof })).status, 409);
  const past = await create();
  await db
    .prepare(
      "UPDATE outbound_requests SET created_at = datetime('now', '-31 minutes') WHERE id = ?",
    )
    .bind(past)
    .run();
  const expired = snapshot(past);
  const recentProof = await issueOutboundOwnerProof(proofSecret, expired);
  assert.equal(
    (await call("/approve", { ...expired, proof: recentProof })).status,
    410,
  );
  assert.equal((await row(past)).status, "pending_approval");
  if (audit) {
    const legacy = { ...fixture, language: "en" };
    const id = await create(legacy);
    const blocked = snapshot(id, legacy);
    const proof = await issueOutboundOwnerProof(proofSecret, blocked);
    const response = await call("/approve", { ...blocked, proof });
    assert.equal(response.status, 422);
    assert.equal((await response.json()).code, "OUTBOUND_LANGUAGE_UNAVAILABLE");
    assert.equal((await row(id)).status, "pending_approval");
  } else {
    await create();
  }
  await create();
  await create();
  assert.equal((await call("/create", fixture)).status, 429);
  console.log(
    JSON.stringify({
      private_rpc: true,
      owner_approval: true,
      expired_rows_denied: true,
      signed_carrier_and_private_voice: true,
      public_legacy_closed: true,
      real_calls: 0,
    }),
  );
} finally {
  await harness.close();
  rmSync(root, { recursive: true, force: true });
}
