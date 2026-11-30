// Run against local workerd, or the installed synthetic-only HTTPS stage.
// Fails before enrollment if a device is already registered on the stage.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createTestHarness } from "wrangler";

const mode = process.argv[2];
if (!["--local", "--https"].includes(mode))
  throw Error("Use --local or --https for the simulated-only installation.");
const privateDir = join(
  homedir(),
  ".config/personal-phone-assistant/staging-push",
);
let harness, send, origin, secret;
async function prepare() {
  if (mode === "--https") {
    const saved = JSON.parse(
      readFileSync(join(privateDir, "installation.json"), "utf8"),
    );
    origin = saved.origin;
    assert.match(
      origin,
      /^https:\/\/ppa-owner-push-staging(?:-[a-f0-9]{8})?\.[a-z0-9-]+\.workers\.dev$/,
    );
    secret = readFileSync(join(privateDir, "owner-password"), "utf8").trim();
    send = (u, options) =>
      fetch(u, { ...options, signal: AbortSignal.timeout(10000) });
  } else {
    origin = "https://ppa-synthetic.example.test";
    secret = randomUUID();
    const key = createECDH("prime256v1");
    key.generateKeys();
    const scalar = Buffer.alloc(32),
      d = key.getPrivateKey();
    d.copy(scalar, 32 - d.length);
    harness = createTestHarness({
      workers: [
        {
          config: {
            name: "ppa-synthetic-probe",
            main: "staging/owner-push-worker.mjs",
            compatibility_date: "2026-10-01",
            compatibility_flags: ["nodejs_compat"],
            vars: {
              OWNER_PANEL_SECRET: secret,
              OWNER_PANEL_ORIGIN: origin,
              OWNER_PUSH_MODE: "staging",
              OWNER_CLARIFICATION_MODE: "staging",
              OWNER_PUSH_TRANSPORT: "simulated",
              OWNER_PUSH_DEMO: "synthetic",
              OWNER_PUSH_VAPID_PUBLIC_KEY: key
                .getPublicKey()
                .toString("base64url"),
              OWNER_PUSH_VAPID_PRIVATE_KEY: scalar.toString("base64url"),
              OWNER_PUSH_VAPID_SUBJECT: origin,
              OWNER_PUSH_STORAGE_KEY: randomBytes(32).toString("base64url"),
            },
            durable_objects: {
              bindings: [
                { name: "VOICE_SESSIONS", class_name: "SyntheticPushCall" },
                {
                  name: "OWNER_PUSH_REGISTRY",
                  class_name: "SimulatedPushRegistry",
                },
              ],
            },
            migrations: [
              {
                tag: "v1",
                new_sqlite_classes: [
                  "SyntheticPushCall",
                  "SimulatedPushRegistry",
                ],
              },
            ],
          },
        },
      ],
    });
    await harness.listen();
    const w = harness.getWorker("ppa-synthetic-probe");
    send = (u, options) => w.fetch(u, options);
  }
}
const auth = () => ({
  Authorization: "Basic " + Buffer.from("owner:" + secret).toString("base64"),
});
const get = (path, headers = auth()) =>
  send(origin + path, { headers, redirect: "manual" });
const post = (path, body, from = origin) =>
  send(origin + path, {
    method: "POST",
    redirect: "manual",
    headers: { ...auth(), Origin: from, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const diag = async () => {
  const r = await get("/owner/diagnostics/simulated");
  assert.equal(r.status, 200, "Owner diagnostics");
  return r.json();
};
async function question() {
  const r = await post("/owner/push/demo", {});
  assert.equal(r.status, 200, "Begin synthetic call");
  const { panelUrl } = await r.json();
  assert.match(panelUrl, /^\/owner\/calls\/[0-9a-f-]{36}$/);
  for (let i = 0; i < 8; i++) {
    const panel = await get(panelUrl);
    const text = await panel.text(),
      m = text.match(/name="nonce" value="([a-f0-9-]{36})"/);
    if (m) return { panelUrl, nonce: m[1] };
    await delay(180);
  }
  throw Error("No active synthetic decision appeared");
}
function answer(q, choice, from = origin) {
  return send(origin + q.panelUrl, {
    method: "POST",
    redirect: "manual",
    headers: { ...auth(), Origin: from },
    body: new URLSearchParams({ nonce: q.nonce, choice }),
  });
}
async function waitForCount(count) {
  for (let i = 0; i < 25; i++) {
    const n = await diag();
    if (n.count === count) {
      assert.ok(n.lastEncryptedBytes > 16);
      assert.equal(n.ttl, 0);
      return;
    }
    assert.ok(n.count < count, "Unexpected number of mock deliveries");
    await delay(200);
  }
  throw Error(
    "Expected one encrypted delivery in the local synthetic sink; registry result " +
      (await diag()).lastNotifyStatus,
  );
}
async function test() {
  await prepare();
  assert.equal((await get("/owner/", {})).status, 401);
  assert.equal((await get("/owner/diagnostics/simulated", {})).status, 401);
  assert.equal((await get("/webhooks/telnyx")).status, 404);
  assert.equal((await get("/pending/" + randomUUID())).status, 404);
  assert.equal((await get("/owner/calls/" + randomUUID())).status, 410);
  const config = await (await get("/owner/push/config")).json();
  assert.equal(config.simulated, true);
  assert.equal(config.demoUrl, "/owner/push/demo");
  const before = await diag();
  assert.equal(
    before.subscribed,
    false,
    "Stage already has a device; preserve it",
  );
  const recipient = createECDH("prime256v1");
  recipient.generateKeys();
  const endpoint = "https://web.push.apple.com/fixture-" + randomUUID();
  const subscription = {
    endpoint,
    expirationTime: null,
    keys: {
      auth: randomBytes(16).toString("base64url"),
      p256dh: recipient.getPublicKey().toString("base64url"),
    },
  };
  assert.equal(
    (
      await post(
        "/owner/push/subscribe",
        { subscription },
        "https://other.example.test",
      )
    ).status,
    403,
  );
  try {
    assert.equal(
      (await post("/owner/push/subscribe", { subscription })).status,
      204,
    );
    assert.deepEqual(
      await (await post("/owner/push/status", { endpoint })).json(),
      { subscribed: true },
    );
    const first = await question();
    await waitForCount(before.count + 1);
    assert.equal(
      (await answer(first, "clarify", "https://other.example.test")).status,
      403,
    );
    assert.equal((await answer(first, "clarify")).status, 303);
    assert.equal((await answer(first, "clarify")).status, 409);
    assert.equal(
      (await post("/owner/push/unsubscribe", { endpoint })).status,
      204,
    );
    assert.deepEqual(
      await (await post("/owner/push/status", { endpoint })).json(),
      { subscribed: false },
    );
    const late = await question();
    const now = await diag();
    assert.equal(now.count, before.count + 1);
    console.log(
      "Verified enrollment, one encrypted mock delivery, owner decision, replay protection and unsubscribe. Checking expiry.",
    );
    await delay(30500);
    assert.equal((await answer(late, "clarify")).status, 410);
    const final = await diag();
    assert.equal(final.count, before.count + 1);
    assert.equal(final.subscribed, false);
    console.log(
      JSON.stringify({
        mode,
        origin,
        simulatedDeliveries: 1,
        ttl: 0,
        lateDecision: 410,
        subscriptionRemoved: true,
        realPush: 0,
        realCalls: 0,
      }),
    );
  } finally {
    const cleared = await post("/owner/push/unsubscribe", { endpoint });
    assert.equal(cleared.status, 204);
  }
}
try {
  await test();
} catch (e) {
  console.error(
    "Staging probe failed",
    String(e.message).slice(0, 180),
    String(e.stack ?? "").match(/verify-owner-push-staging\.mjs:\d+/)?.[0] ??
      "",
  );
  process.exitCode = 1;
} finally {
  await harness?.close();
}
