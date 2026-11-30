// Run against local workerd, or the installed synthetic-only HTTPS stage.
// Fails before enrollment if a device is already registered on the stage.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createECDH, createHmac, randomBytes, randomUUID } from "node:crypto";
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
async function question(body = {}) {
  const r = await post("/owner/push/demo", body);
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
async function checkMonitor() {
  const path = "/owner/monitor/";
  assert.equal((await get(path + "state", {})).status, 401);
  assert.equal((await get(path + "events", {})).status, 401);
  const subscription = await get(path + "events");
  assert.equal(subscription.status, 200);
  assert.match(subscription.headers.get("Content-Type"), /^text\/event-stream/);
  const stream = subscription.body
    .pipeThrough(new TextDecoderStream())
    .getReader();
  let buffer = "";
  async function event(test) {
    const timer = setTimeout(() => {
      void stream.cancel();
    }, 10000);
    try {
      for (;;) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary < 0) {
          const { done, value } = await stream.read();
          if (done) throw Error("Expected a live monitor event");
          buffer += value;
          continue;
        }
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const line = frame
          .split("\n")
          .find((line) => line.startsWith("data: "));
        if (line) {
          const state = JSON.parse(line.slice(6));
          if (test(state)) return state;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    await event((state) => state.panelUrl === null);
    const initial = await question({ scenario: "follow_up" });
    const first = await event((state) => state.kind === "question");
    assert.equal(first.panelUrl, initial.panelUrl);
    const firstPanel = await (await get(initial.panelUrl)).text();
    assert.match(firstPanel, /Finora nella chiamata/);
    assert.match(firstPanel, /Interlocutore/);
    assert.equal(
      (await answer(initial, "request_wait", "https://other.example.test"))
        .status,
      403,
    );
    const typing = await answer(initial, "typing");
    assert.equal(typing.status, 200);
    const extension = await typing.json();
    assert.ok(
      extension.remainingMs > 118000 && extension.remainingMs <= 120000,
    );
    assert.equal(extension.simulatedRecipientNotified, false);
    const extended = await event((state) => state.expiresAt > first.expiresAt);
    assert.equal(extended.panelUrl, initial.panelUrl);
    assert.equal(extended.openedAt, first.openedAt);
    assert.equal(extended.expiresAt, extension.expiresAt);
    const ask = await (await answer(initial, "request_wait")).json();
    assert.equal(ask.expiresAt, extension.expiresAt);
    assert.equal(ask.newNotice, true);
    assert.equal(ask.simulatedRecipientNotified, true);
    assert.match(ask.notice, /Gianluca sta verificando/);
    const again = await (await answer(initial, "request_wait")).json();
    assert.equal(again.expiresAt, extension.expiresAt);
    assert.equal(again.newNotice, false);
    assert.equal((await answer(initial, "clarify")).status, 303);
    assert.equal((await answer(initial, "clarify")).status, 409);
    const blank = await event((state) => state.panelUrl === null);
    assert.ok(blank.revision > extended.revision);
    const followUp = await event((state) => state.kind === "follow_up");
    assert.ok(followUp.revision > blank.revision);
    assert.notEqual(followUp.panelUrl, initial.panelUrl);
    const next = await get(followUp.panelUrl);
    assert.equal(next.status, 200);
    const followUpPanel = await next.text();
    assert.match(followUpPanel, /Finora nella chiamata/);
    assert.match(followUpPanel, /chiarimento/i);
    const nonce = followUpPanel.match(
      /name="nonce" value="([a-f0-9-]{36})"/,
    )?.[1];
    assert.ok(nonce);
    assert.notEqual(nonce, initial.nonce);
    assert.equal(
      (
        await answer(
          { panelUrl: followUp.panelUrl, nonce: initial.nonce },
          "close",
        )
      ).status,
      400,
    );
    assert.equal(
      (await answer({ panelUrl: followUp.panelUrl, nonce }, "close")).status,
      303,
    );
    await event((state) => state.panelUrl === null);
    assert.equal((await (await get(path + "state")).json()).panelUrl, null);
  } finally {
    await stream.cancel();
  }
  console.log(
    "Verified live monitor updates for a synthetic question, its follow-up and completion.",
  );
}
function answer(q, choice, from = origin, customText = "") {
  return send(origin + q.panelUrl, {
    method: "POST",
    redirect: "manual",
    headers: { ...auth(), Origin: from },
    body: new URLSearchParams({
      nonce: q.nonce,
      choice,
      ...(choice === "custom" ? { customText } : {}),
    }),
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
async function checkBrowserLogin() {
  const landing = await get("/owner/", {});
  assert.equal(landing.status, 303);
  assert.equal(
    landing.headers.get("Location"),
    "/owner/accesso?next=%2Fowner%2F",
  );
  assert.equal(landing.headers.get("WWW-Authenticate"), null);
  const login = await get(landing.headers.get("Location"), {});
  assert.equal(login.status, 200);
  assert.match(await login.text(), /Password di staging/);
  const submit = (password, next, from = origin) =>
    send(origin + "/owner/accesso", {
      method: "POST",
      redirect: "manual",
      headers: { Origin: from },
      body: new URLSearchParams({ username: "owner", password, next }),
    });
  assert.equal((await submit(randomUUID(), "/owner/")).status, 401);
  assert.equal(
    (await submit(secret, "/owner/", "https://other.example.test")).status,
    403,
  );
  const signedIn = await submit(secret, "https://other.example.test/");
  assert.equal(signedIn.status, 303);
  assert.equal(signedIn.headers.get("Location"), "/owner/");
  const setCookie = signedIn.headers.get("Set-Cookie");
  assert.match(setCookie, /^__Host-ppa-owner-stage=/);
  for (const attribute of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"])
    assert.ok(setCookie.split("; ").includes(attribute));
  const cookie = setCookie.split(";")[0];
  assert.equal((await get("/owner/", { Cookie: cookie })).status, 200);
  assert.equal(
    (await get("/owner/push/config", { Cookie: cookie })).status,
    200,
  );
  assert.equal(
    (await get("/owner/push/config", { Cookie: cookie + "; " + cookie }))
      .status,
    401,
  );
  const tampered = cookie.replace(
    /\.(\w)/,
    (_, letter) => "." + (letter === "x" ? "y" : "x"),
  );
  assert.equal(
    (await get("/owner/push/config", { Cookie: tampered })).status,
    401,
  );

  const expired = Math.floor(Date.now() / 1000) - 1 + "." + randomUUID();
  const mac = createHmac("sha256", secret)
    .update("ppa/staging/owner-session/v1\n" + origin + "\n" + expired)
    .digest("base64url");
  assert.equal(
    (
      await get("/owner/push/config", {
        Cookie: "__Host-ppa-owner-stage=" + expired + "." + mac,
      })
    ).status,
    401,
  );
}
async function test() {
  await prepare();
  await checkBrowserLogin();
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
  if (mode === "--local") await checkMonitor();
  const baseline = await diag();
  const devices = Array.from({ length: 2 }, () => {
    const recipient = createECDH("prime256v1");
    recipient.generateKeys();
    return {
      endpoint: "https://web.push.apple.com/fixture-" + randomUUID(),
      expirationTime: null,
      keys: {
        auth: randomBytes(16).toString("base64url"),
        p256dh: recipient.getPublicKey().toString("base64url"),
      },
    };
  });
  const [firstDevice, secondDevice] = devices;
  assert.equal(
    (
      await post(
        "/owner/push/subscribe",
        { subscription: firstDevice },
        "https://other.example.test",
      )
    ).status,
    403,
  );
  try {
    for (const subscription of devices)
      assert.equal(
        (await post("/owner/push/subscribe", { subscription })).status,
        204,
      );
    for (const { endpoint } of devices)
      assert.equal(
        (await (await post("/owner/push/status", { endpoint })).json())
          .subscribed,
        true,
      );
    const first = await question();
    await waitForCount(baseline.count + 2);
    assert.equal(
      (await answer(first, "clarify", "https://other.example.test")).status,
      403,
    );
    assert.equal((await answer(first, "custom")).status, 400);
    const customText = "税込みの合計金額はいくらですか？";
    assert.equal(
      (await answer(first, "custom", origin, customText)).status,
      303,
    );
    assert.equal((await answer(first, "clarify")).status, 409);
    const decided = await get(first.panelUrl);
    assert.equal(decided.status, 200);
    assert.ok(!(await decided.text()).includes(customText));
    assert.equal(
      (
        await post("/owner/push/unsubscribe", {
          endpoint: firstDevice.endpoint,
        })
      ).status,
      204,
    );
    assert.equal(
      (
        await (
          await post("/owner/push/status", { endpoint: firstDevice.endpoint })
        ).json()
      ).subscribed,
      false,
    );
    assert.equal(
      (
        await (
          await post("/owner/push/status", { endpoint: secondDevice.endpoint })
        ).json()
      ).subscribed,
      true,
    );
    const late = await question();
    await waitForCount(baseline.count + 3);
    console.log(
      "Verified two enrollments, isolated unsubscribe, encrypted delivery, custom decision and replay protection. Checking expiry.",
    );
    await delay(30500);
    assert.equal(
      (await answer(late, "custom", origin, customText)).status,
      410,
    );
    assert.equal(
      (
        await post("/owner/push/unsubscribe", {
          endpoint: secondDevice.endpoint,
        })
      ).status,
      204,
    );
    const final = await diag();
    assert.equal(final.count, baseline.count + 3);
    assert.equal(final.subscribed, false);
    console.log(
      JSON.stringify({
        mode,
        origin,
        simulatedDeliveries: 3,
        simulatedDevices: 2,
        ttl: 0,
        lateDecision: 410,
        subscriptionRemoved: true,
        realPush: 0,
        realCalls: 0,
      }),
    );
  } finally {
    const cleared = await Promise.all(
      devices.map(({ endpoint }) =>
        post("/owner/push/unsubscribe", { endpoint }),
      ),
    );
    for (const result of cleared) assert.equal(result.status, 204);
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
