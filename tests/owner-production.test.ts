import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const workerName = "owner-production-test";
const origin = "https://owner-prod.example.test";
const password = randomBytes(32).toString("base64url");
const dbId = "00000000-0000-4000-8000-000000000867";
const callPath = "/owner/calls/" + randomUUID();
const vapid = createECDH("prime256v1");
const publicKey = vapid.generateKeys().toString("base64url");
const rawVapid = vapid.getPrivateKey();
const vapidScalar = Buffer.alloc(32);
rawVapid.copy(vapidScalar, vapidScalar.length - rawVapid.length);
const harness = createTestHarness({
  workers: [
    {
      config: {
        name: workerName,
        main: "workers/owner/src/index.mjs",
        compatibility_date: "2026-10-01",
        compatibility_flags: ["nodejs_compat"],
        vars: {
          OWNER_PORTAL_MODE: "production",
          OWNER_PANEL_ORIGIN: origin,
          OWNER_PANEL_SECRET: password,
          OWNER_PUSH_STORAGE_KEY: randomBytes(32).toString("base64url"),
          OWNER_LIVE_DECISIONS: "false",
          OWNER_PUSH_TEST_ENABLED: "true",
          OWNER_PUSH_VAPID_PUBLIC_KEY: publicKey,
          OWNER_PUSH_VAPID_PRIVATE_KEY: vapidScalar.toString("base64url"),
        },
        d1_databases: [
          {
            binding: "DB",
            database_name: "owner-production-db-fixture",
            database_id: dbId,
          },
        ],
        durable_objects: {
          bindings: [
            { name: "OWNER_PUSH_REGISTRY", class_name: "OwnerPortalRegistry" },
          ],
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["OwnerPortalRegistry"] },
        ],
      },
    },
  ],
});
const worker = harness.getWorker(workerName);

beforeAll(async () => {
  await harness.listen();
  const { DB } = (await worker.getEnv()) as { DB: D1Database };
  await DB.exec(
    "CREATE TABLE outbound_requests (id TEXT, status TEXT, instructions TEXT, destination_number TEXT, created_at TEXT, started_at TEXT, authorized_at TEXT, answered_at TEXT, completed_at TEXT)",
  );
  await DB.exec(
    [
      "INSERT INTO outbound_requests VALUES",
      "('private-id','pending_approval','private transcript','+81456789000',datetime('now'),NULL,NULL,NULL,NULL),",
      "('old-pending','pending_approval',NULL,NULL,datetime('now','-20 minutes'),NULL,NULL,NULL,NULL),",
      "('dialing','dialing',NULL,NULL,datetime('now'),datetime('now'),NULL,NULL,NULL),",
      "('answered','dialing',NULL,NULL,datetime('now'),datetime('now'),NULL,datetime('now'),NULL),",
      "('completed','completed',NULL,NULL,datetime('now'),NULL,NULL,NULL,datetime('now')),",
      "('failed','failed',NULL,NULL,datetime('now'),NULL,NULL,NULL,datetime('now')),",
      "('old-completed','completed',NULL,NULL,datetime('now','-2 days'),NULL,NULL,NULL,datetime('now','-2 days'));",
    ].join(" "),
  );
});
afterAll(() => harness.close());

function get(path: string, headers: Record<string, string> = {}) {
  return worker.fetch(origin + path, { headers, redirect: "manual" });
}

function post(
  path: string,
  fields: Record<string, string>,
  cookie = "",
  from = origin,
) {
  return worker.fetch(origin + path, {
    method: "POST",
    headers: { Origin: from, ...(cookie ? { Cookie: cookie } : {}) },
    body: new URLSearchParams(fields),
    redirect: "manual",
  });
}

async function signIn(credential: string, from = origin) {
  return post(
    "/owner/accesso",
    { username: "owner", password: credential, next: "/owner/" },
    "",
    from,
  );
}

function session(response: { headers: { get(name: string): string | null } }) {
  const cookie = response.headers.get("Set-Cookie")!;
  expect(cookie).toMatch(/^__Host-ppa-owner=/);
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("Secure");
  expect(cookie).toContain("SameSite=Strict");
  expect(cookie).not.toContain(password);
  return cookie.split(";")[0];
}

it("serves an installable manifest and protects the real outbound aggregate", async () => {
  const manifest = await get("/owner/manifest.webmanifest");
  expect(await manifest.json()).toMatchObject({
    start_url: "/owner/",
    display: "standalone",
    scope: "/owner/",
  });
  expect((await get("/owner/icon-180.png")).headers.get("Content-Type")).toBe(
    "image/png",
  );
  expect((await get("/owner/")).headers.get("Location")).toContain(
    "/owner/accesso",
  );
  expect((await get("/owner/status")).status).toBe(401);
  expect((await get(callPath)).status).toBe(303);
  expect((await get("/owner/")).headers.get("WWW-Authenticate")).toBeNull();
  expect(
    (await (await get("/owner/accesso")).text()).includes(
      "Password del pannello",
    ),
  ).toBe(true);
  expect(
    (await signIn(password, "https://cross-site.example.test")).status,
  ).toBe(403);
  expect((await signIn("wrong")).status).toBe(401);
  const basic = "Basic " + Buffer.from("owner:" + password).toString("base64");
  expect((await get("/owner/status", { Authorization: basic })).status).toBe(
    401,
  );

  const login = await signIn(password);
  expect(login.status).toBe(303);
  expect(login.headers.get("Location")).toBe("/owner/");
  const cookie = session(login);
  const forgedStageCookie = cookie.replace(
    "__Host-ppa-owner=",
    "__Host-ppa-owner-stage=",
  );
  expect(
    (await get("/owner/status", { Cookie: forgedStageCookie })).status,
  ).toBe(401);
  expect((await get("/owner/status", { Cookie: cookie + "x" })).status).toBe(
    401,
  );
  const headers = { Cookie: cookie };
  const home = await get("/owner/", headers);
  const homeHtml = await home.text();
  expect(home.headers.get("Cache-Control")).toBe("no-store");
  expect(homeHtml).toContain("Stato delle chiamate");
  expect(homeHtml).toContain("Notifiche e test");
  expect(homeHtml).toContain("chiamata sono in attesa del collaudo");
  expect(homeHtml).not.toContain("private");
  expect(homeHtml).not.toContain("+81456789000");
  const status = await get("/owner/status", headers);
  expect(status.status).toBe(200);
  expect(await status.json()).toEqual({
    awaitingApproval: 1,
    dialing: 1,
    inConversation: 1,
    completed: 1,
    failed: 1,
  });
  expect(await (await get("/owner/dispositivi", headers)).text()).toContain(
    "Nessun dispositivo collegato",
  );
  expect(
    (
      await post(
        "/owner/dispositivi",
        { deviceId: randomUUID() },
        cookie,
        "https://cross-site.example.test",
      )
    ).status,
  ).toBe(403);
  expect((await get(callPath, headers)).status).toBe(503);
  expect(
    (await post(callPath, { choice: "accept_booking" }, cookie)).status,
  ).toBe(503);
  expect((await post("/owner/push/demo", {}, cookie)).status).toBe(404);
  expect((await post("/owner/push/subscribe", {}, cookie)).status).toBe(403);
  expect((await get("/stage-password/state", headers)).status).toBe(404);
});

it("requires a session and same-origin owner gesture for device enrollment and directs test delivery only to a known device", async () => {
  expect((await get("/owner/notifiche")).headers.get("Location")).toContain(
    "next=%2Fowner%2Fnotifiche",
  );
  expect((await get("/owner/push/config")).status).toBe(401);
  const cookie = session(await signIn(password));
  const headers = { Cookie: cookie };
  const settings = await get("/owner/notifiche", headers);
  expect(settings.status).toBe(200);
  expect(await settings.text()).toContain("Invia notifica di prova");
  expect(await (await get("/owner/push/config", headers)).json()).toEqual({
    publicKey,
    simulated: false,
    testEnabled: true,
  });
  expect((await get("/owner/push/test", headers)).status).toBe(405);
  const jsonPost = (
    operation: string,
    data: Record<string, unknown>,
    from = origin,
  ) =>
    worker.fetch(origin + "/owner/push/" + operation, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: from,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (iPhone)",
      },
      body: JSON.stringify(data),
    });
  const endpoint = "https://web.push.apple.com/fixture-" + randomUUID();
  // An unregistered test target always fails before the external transport.
  expect((await jsonPost("test", { endpoint })).status).toBe(404);
  expect(
    (await jsonPost("test", { endpoint }, "https://other.example.test")).status,
  ).toBe(403);
  expect(
    (await jsonPost("test", { endpoint, message: "untrusted" })).status,
  ).toBe(400);

  const device = createECDH("prime256v1");
  const subscribed = await jsonPost("subscribe", {
    subscription: {
      endpoint,
      expirationTime: null,
      keys: {
        p256dh: device.generateKeys().toString("base64url"),
        auth: randomBytes(16).toString("base64url"),
      },
    },
  });
  expect(subscribed.status).toBe(204);
  expect(await (await jsonPost("status", { endpoint })).json()).toEqual({
    subscribed: true,
  });
  const devicePage = await (await get("/owner/dispositivi", headers)).text();
  expect(devicePage).toContain("iPhone");
  expect(devicePage).not.toContain(endpoint);
  expect((await jsonPost("unsubscribe", { endpoint })).status).toBe(204);
  expect(await (await jsonPost("status", { endpoint })).json()).toEqual({
    subscribed: false,
  });
});

it("rotates the production password and invalidates the existing owner session", async () => {
  const cookie = session(await signIn(password));
  const next = randomBytes(32).toString("base64url");
  const changed = await post(
    "/owner/password",
    {
      currentPassword: password,
      newPassword: next,
      confirmPassword: next,
    },
    cookie,
  );
  expect(changed.status).toBe(200);
  const revised = session(changed);
  expect((await get("/owner/status", { Cookie: cookie })).status).toBe(401);
  expect((await get("/owner/status", { Cookie: revised })).status).toBe(200);
  expect((await signIn(password)).status).toBe(401);
  expect((await signIn(next)).status).toBe(303);
});
