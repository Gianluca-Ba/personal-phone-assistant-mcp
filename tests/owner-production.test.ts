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
    "CREATE TABLE outbound_requests (id TEXT, status TEXT, instructions TEXT, destination_number TEXT, created_at TEXT, started_at TEXT, authorized_at TEXT, answered_at TEXT, completed_at TEXT, conversation_id TEXT)",
  );
  await DB.exec(
    [
      "INSERT INTO outbound_requests (id, status, instructions, destination_number, created_at, started_at, authorized_at, answered_at, completed_at) VALUES",
      "('private-id','pending_approval','private transcript','+81456789000',datetime('now'),NULL,NULL,NULL,NULL),",
      "('old-pending','pending_approval',NULL,NULL,datetime('now','-20 minutes'),NULL,NULL,NULL,NULL),",
      "('dialing','dialing',NULL,NULL,datetime('now'),datetime('now'),NULL,NULL,NULL),",
      "('answered','dialing',NULL,NULL,datetime('now'),datetime('now'),NULL,datetime('now'),NULL),",
      "('completed','completed',NULL,NULL,datetime('now'),NULL,NULL,NULL,datetime('now')),",
      "('failed','failed',NULL,NULL,datetime('now'),NULL,NULL,NULL,datetime('now')),",
      "('old-completed','completed',NULL,NULL,datetime('now','-2 days'),NULL,NULL,NULL,datetime('now','-2 days'));",
    ].join(" "),
  );
  await DB.exec(
    "CREATE TABLE calls (id TEXT PRIMARY KEY, direction TEXT, caller_name TEXT, caller_number TEXT, destination_number TEXT, started_at TEXT, created_at TEXT)",
  );
  await DB.exec(
    "CREATE TABLE call_summaries (id TEXT PRIMARY KEY, call_id TEXT UNIQUE, summary_it TEXT, outcome TEXT, action_required TEXT, notification_status TEXT)",
  );
  for (let i = 0; i < 23; i++) {
    const id = "conversation-" + i;
    const minutes = "-" + i + " minutes";
    await DB.prepare(
      "INSERT INTO calls VALUES (?, 'inbound', ?, '+81000000001', NULL, NULL, datetime('now', ?))",
    )
      .bind(
        id,
        i === 0 ? "<img src=x onerror=alert(1)>" : "Persona " + i,
        minutes,
      )
      .run();
    if (i !== 3)
      await DB.prepare(
        "INSERT INTO call_summaries (id, call_id, summary_it) VALUES (?, ?, ?)",
      )
        .bind(
          "summary-" + i,
          id,
          i === 0 ? "<script>hostile()</script>" : "Contenuto " + i,
        )
        .run();
  }
  await DB.exec(
    [
      "INSERT INTO calls VALUES ('delayed-import', 'outbound', NULL, NULL, '+81000000002', NULL, datetime('now','+1 day'));",
      "INSERT INTO outbound_requests (id, status, created_at, answered_at, completed_at, conversation_id) VALUES ('delayed-voice','completed',datetime('now','-3 days'),datetime('now','-3 days'),datetime('now','-3 days'),'delayed-import');",
    ].join(" "),
  );
  await DB.exec(
    "UPDATE call_summaries SET outcome = 'unresolved', action_required = 'Verificare il costo.' WHERE id = 'summary-1'; UPDATE call_summaries SET notification_status = 'pending' WHERE id = 'summary-2';",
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
  expect(homeHtml).toContain('href="/owner/riepiloghi"');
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

it("shows at most 20 private summaries in call-time order and escapes their text", async () => {
  const path = "/owner/riepiloghi";
  expect((await get(path)).headers.get("Location")).toContain(
    "next=%2Fowner%2Friepiloghi",
  );
  const cookie = session(await signIn(password));
  const response = await get(path, { Cookie: cookie });
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  const body = await response.text();
  expect(body.match(/<li><details/g)).toHaveLength(20);
  expect(body).toContain("&lt;script&gt;hostile()&lt;/script&gt;");
  expect(body).not.toContain("onerror=alert(1)");
  expect(body).toContain("•••• 0001");
  expect(body).not.toContain("+81000000001");
  expect(body).not.toContain("<script>");
  expect(body).toContain("Riepilogo non disponibile.");
  expect(body).toContain("Riepilogo storico");
  expect(body).toContain("Riepilogo in verifica");
  expect(body).toContain("Il riepilogo comparirà dopo la verifica.");
  expect(body).not.toContain("Contenuto 2<");
  expect(body).toContain("Richiesta ancora aperta");
  expect(body).toContain("Verificare il costo.");
  expect(body).toContain("Contenuto 19");
  expect(body).not.toContain("Contenuto 20");
  expect(body).not.toContain("+81000000002");
  expect(body.indexOf("Contenuto 1<")).toBeLessThan(
    body.indexOf("Riepilogo in verifica"),
  );
  expect((await post(path, {}, cookie)).status).toBe(405);
});

it("revokes only the selected browser session and supports logout on the current browser", async () => {
  const phone = session(await signIn(password));
  const desktop = session(await signIn(password));
  const phoneId = phone.split(".")[2];
  const desktopId = desktop.split(".")[2];
  const path = "/owner/sessioni";
  expect((await get(path)).headers.get("Location")).toContain("/owner/accesso");
  const list = await (await get(path, { Cookie: desktop })).text();
  expect(list).toContain(`value="${phoneId}"`);
  expect(list).toContain("Questa sessione");
  expect(list).not.toContain(phone);
  expect(
    (
      await post(
        path,
        { sessionId: phoneId },
        desktop,
        "https://elsewhere.example.test",
      )
    ).status,
  ).toBe(403);
  expect((await get("/owner/status", { Cookie: phone })).status).toBe(200);
  const revoked = await post(path, { sessionId: phoneId }, desktop);
  expect(revoked.headers.get("Location")).toBe(path + "?revocata=1");
  expect((await get("/owner/status", { Cookie: phone })).status).toBe(401);
  expect((await get("/owner/status", { Cookie: desktop })).status).toBe(200);
  expect(await (await get(path, { Cookie: desktop })).text()).not.toContain(
    phoneId,
  );
  const loggedOut = await post(path, { sessionId: desktopId }, desktop);
  expect(loggedOut.headers.get("Set-Cookie")).toContain("Max-Age=0");
  expect((await get("/owner/status", { Cookie: desktop })).status).toBe(401);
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
