import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const origin = "https://ppa-password-test.example.test";
const current = randomUUID();
const replacement = randomUUID();
const vapid = createECDH("prime256v1");
vapid.generateKeys();
const privateKey = Buffer.alloc(32);
const secret = vapid.getPrivateKey();
secret.copy(privateKey, privateKey.length - secret.length);
const name = "ppa-password-test";
const harness = createTestHarness({
  workers: [
    {
      config: {
        name,
        main: "staging/owner-push-worker.mjs",
        compatibility_date: "2026-10-01",
        compatibility_flags: ["nodejs_compat"],
        vars: {
          OWNER_PANEL_SECRET: current,
          OWNER_PANEL_ORIGIN: origin,
          OWNER_CLARIFICATION_MODE: "staging",
          OWNER_PUSH_MODE: "staging",
          OWNER_PUSH_TRANSPORT: "simulated",
          OWNER_PUSH_DEMO: "synthetic",
          OWNER_PUSH_VAPID_PUBLIC_KEY: vapid
            .getPublicKey()
            .toString("base64url"),
          OWNER_PUSH_VAPID_PRIVATE_KEY: privateKey.toString("base64url"),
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
            new_sqlite_classes: ["SyntheticPushCall", "SimulatedPushRegistry"],
          },
        ],
      },
    },
  ],
});
beforeAll(() => harness.listen());
afterAll(() => harness.close());

function get(path: string, headers: Record<string, string> = {}) {
  return harness.getWorker(name).fetch(origin + path, {
    headers,
    redirect: "manual",
  });
}

function form(
  path: string,
  fields: Record<string, string>,
  cookie?: string,
  from = origin,
) {
  return harness.getWorker(name).fetch(origin + path, {
    method: "POST",
    redirect: "manual",
    headers: {
      Origin: from,
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: new URLSearchParams(fields),
  });
}

function login(password: string) {
  return form("/owner/accesso", {
    username: "owner",
    next: "/owner/",
    password,
  });
}

function basic(password: string) {
  return {
    Authorization:
      "Basic " + Buffer.from("owner:" + password).toString("base64"),
  };
}

it("changes the owner password without exposing what was entered and revokes earlier sessions", async () => {
  const one = await login(current);
  const two = await login(current);
  expect(one.status).toBe(303);
  expect(two.status).toBe(303);
  const first = one.headers.get("Set-Cookie")!.split(";")[0];
  const second = two.headers.get("Set-Cookie")!.split(";")[0];
  const fields = {
    currentPassword: current,
    newPassword: replacement,
    confirmPassword: replacement,
  };
  expect((await get("/owner/password")).status).toBe(303);
  expect((await get("/owner/dispositivi")).status).toBe(303);
  expect((await get("/owner/monitor/state")).status).toBe(401);
  expect((await get("/owner/monitor/events")).status).toBe(401);
  const menu = await get("/owner/password", { Cookie: first });
  expect(await menu.text()).toContain("Cambia password");
  expect((await form("/owner/password", fields)).status).toBe(401);
  expect(
    (await form("/owner/password", fields, first, "https://other.example.test"))
      .status,
  ).toBe(403);
  expect(
    (
      await form(
        "/owner/password",
        { ...fields, confirmPassword: "different" },
        first,
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await form(
        "/owner/password",
        { ...fields, currentPassword: randomUUID() },
        first,
      )
    ).status,
  ).toBe(401);

  const stream = await get("/owner/monitor/events", { Cookie: second });
  expect(stream.status).toBe(200);
  expect(stream.headers.get("Content-Type")).toContain("text/event-stream");
  const events = stream.body!.getReader();
  const snapshot = await events.read();
  expect(new TextDecoder().decode(snapshot.value)).toContain("event: update");
  const attempts = await Promise.all([
    form("/owner/password", fields, first),
    form("/owner/password", fields, second),
  ]);
  const [change] = attempts.filter((r) => r.status === 200);
  expect(attempts.filter((r) => r.status === 200)).toHaveLength(1);
  expect([401, 409]).toContain(attempts.find((r) => r !== change)!.status);
  const confirmation = await change.text();
  expect(confirmation).toContain("Password aggiornata");
  expect(confirmation).not.toContain(current);
  expect(confirmation).not.toContain(replacement);
  expect((await events.read()).done).toBe(true);
  expect((await get("/owner/monitor/events", { Cookie: second })).status).toBe(
    401,
  );
  const refreshed = change.headers.get("Set-Cookie")!;
  expect(refreshed).toContain("Secure");
  expect(refreshed).toContain("HttpOnly");
  expect(refreshed).toContain("SameSite=Strict");
  expect(
    (await get("/owner/", { Cookie: refreshed.split(";")[0] })).status,
  ).toBe(200);
  expect((await get("/owner/", { Cookie: first })).status).toBe(303);
  expect((await get("/owner/push/config", { Cookie: second })).status).toBe(
    401,
  );
  expect((await get("/owner/push/config", basic(current))).status).toBe(401);
  expect((await get("/owner/push/config", basic(replacement))).status).toBe(
    200,
  );
  expect((await login(current)).status).toBe(401);
  expect((await login(replacement)).status).toBe(303);
});
