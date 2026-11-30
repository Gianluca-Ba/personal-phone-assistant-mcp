import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestHarness } from "wrangler";
import type * as AuthModule from "../workers/auth/src/index";
import type * as LegacyModule from "./fixtures/oauth-legacy-grants";
import { login } from "./support";

const issuer =
  "https://personal-phone-assistant-auth.barsaglini-gianluca.workers.dev";
const resource =
  "https://personal-phone-assistant-mcp.barsaglini-gianluca.workers.dev/mcp";
const secret = "synthetic-offline-consent-owner-32-characters";
const authName = "oauth-security-test";
const legacyName = "oauth-legacy-grants-test";
const kv = [{ binding: "OAUTH_KV", id: "synthetic-oauth-security" }];
const harness = createTestHarness({
  workers: [
    {
      config: {
        name: authName,
        main: "workers/auth/src/index.ts",
        compatibility_date: "2026-10-01",
        vars: { OWNER_LOGIN_SECRET: secret, OWNER_TOKEN_VERSION: "1" },
        kv_namespaces: kv,
        ratelimits: [
          {
            name: "LOGIN_LIMITER",
            namespace_id: "1001",
            simple: { limit: 5, period: 60 },
          },
        ],
        durable_objects: {
          bindings: [{ name: "OAUTH_STEP_UP", class_name: "OAuthStepUpState" }],
        },
        migrations: [{ tag: "v1", new_sqlite_classes: ["OAuthStepUpState"] }],
      },
    },
    {
      config: {
        name: legacyName,
        main: "tests/fixtures/oauth-legacy-grants.ts",
        compatibility_date: "2026-10-01",
        kv_namespaces: kv,
      },
    },
  ],
});
const auth = harness.getWorker<Cloudflare.Env, typeof AuthModule>(authName);
const legacy = harness.getWorker<Cloudflare.Env, typeof LegacyModule>(
  legacyName,
);
const renew = (token: { clientId: string; refresh_token: string }) =>
  auth.fetch(issuer + "/oauth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: token.refresh_token,
      client_id: token.clientId,
      resource,
    }),
  });

beforeAll(() => harness.listen(), 60000);
afterAll(() => harness.close());

it.each(["calls:read", "calls:read calls:execute"])(
  "issues access only for %s without offline consent",
  async (scope) => {
    const tokens = await login(auth, scope, secret);
    expect(tokens.scope).toBe(scope);
    expect(typeof tokens.access_token).toBe("string");
    expect(tokens.refresh_token).toBeUndefined();
    expect(tokens.expires_in).toBe(300);
  },
);

it("preserves short access unless a refresh-capable client's owner opts in", async () => {
  const unchecked = await login(
    auth,
    "calls:read",
    secret,
    undefined,
    undefined,
    { renewableClient: true },
  );
  expect(unchecked.scope).toBe("calls:read");
  expect(unchecked.refresh_token).toBeUndefined();
  const unsupported = await login(
    auth,
    "calls:read",
    secret,
    undefined,
    undefined,
    { allowOffline: true },
  );
  expect(unsupported.scope).toBe("calls:read");
  expect(unsupported.refresh_token).toBeUndefined();
});

it.each([
  ["calls:read offline_access", 30 * 24 * 60 * 60],
  ["calls:read calls:execute offline_access", 24 * 60 * 60],
] as const)("limits the refresh lifetime for %s", async (scope, lifetime) => {
  const tokens = await login(auth, scope, secret);
  expect(typeof tokens.refresh_token).toBe("string");
  const { OAUTH_KV } = (await auth.getEnv()) as { OAUTH_KV: KVNamespace };
  const grants = await OAUTH_KV.list({ prefix: "grant:owner:" });
  const records = await Promise.all(
    grants.keys.map((key) =>
      OAUTH_KV.get<{ clientId: string; createdAt: number; expiresAt: number }>(
        key.name,
        "json",
      ),
    ),
  );
  const grant = records.find((record) => record?.clientId === tokens.clientId);
  expect(grant).toBeTruthy();
  expect(grant!.expiresAt - grant!.createdAt).toBeGreaterThanOrEqual(lifetime);
  expect(grant!.expiresAt - grant!.createdAt).toBeLessThanOrEqual(lifetime + 2);
  expect((await renew(tokens)).status).toBe(200);
});

it("rejects an old refresh lacking offline consent while preserving a sibling grant", async () => {
  const fixture = await legacy.getExport();
  const denied = await fixture.issue(["calls:read", "calls:execute"]);
  const allowed = await fixture.issue(
    ["calls:read", "offline_access"],
    denied.clientId,
  );
  const response = await renew(denied);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: "invalid_grant",
    error_description: "Offline access was not authorized. Reconnect the app.",
  });
  expect((await renew(allowed)).status).toBe(200);
  const api = await auth.getExport();
  expect(await api.validateToken(resource, denied.access_token)).toBeNull();
});

it("isolates step-up between retained legacy grants of the same client", async () => {
  const fixture = await legacy.getExport();
  const a = await fixture.issue(["calls:read", "offline_access"]);
  const b = await fixture.issue(["calls:read", "offline_access"], a.clientId);
  const api = await auth.getExport();
  await api.requireScopeUpgrade(resource, a.access_token, [
    "calls:read",
    "calls:execute",
  ]);
  expect((await renew(b)).status).toBe(200);
  const response = await renew(a);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: "invalid_grant" });
});

it("limits the consent body streamed without a declared length", async () => {
  const encoder = new TextEncoder();
  const request = {
    method: "POST",
    headers: {
      Origin: issuer,
      "CF-Connecting-IP": "192.0.2.239",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("secret="));
        controller.enqueue(encoder.encode("a".repeat(4096)));
        controller.close();
      },
    }),
    duplex: "half" as const,
  };
  const response = await auth.fetch(issuer + "/authorize", request);
  expect(response.status).toBe(413);
});

it("applies a separate registration budget and returns a retry hint", async () => {
  const register = () =>
    auth.fetch(issuer + "/oauth/register", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "192.0.2.240",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        redirect_uris: ["https://client.example/callback"],
        token_endpoint_auth_method: "none",
      }),
    });
  for (let i = 0; i < 5; i++) expect((await register()).status).toBe(201);
  const denied = await register();
  expect(denied.status).toBe(429);
  expect(denied.headers.get("Retry-After")).toBe("60");
  const loginAttempt = await auth.fetch(issuer + "/authorize", {
    method: "POST",
    headers: { Origin: issuer, "CF-Connecting-IP": "192.0.2.240" },
    body: new URLSearchParams({ secret: "wrong" }),
  });
  expect(loginAttempt.status).toBe(403);
});
