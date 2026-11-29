import { beforeAll, afterAll, expect, it } from "vitest";
import { createTestHarness } from "wrangler";
import { login } from "./support";
import type * as AuthModule from "../workers/auth/src/index";

const secret = "synthetic-browser-consent-owner-32-characters";
const name = "oauth-cimd-session-fixture";
const harness = createTestHarness({
  workers: [
    {
      config: {
        name,
        main: "tests/fixtures/oauth-cimd-client.ts",
        compatibility_date: "2026-10-01",
        compatibility_flags: ["global_fetch_strictly_public"],
        vars: { OWNER_LOGIN_SECRET: secret, OWNER_TOKEN_VERSION: "1" },
        kv_namespaces: [{ binding: "OAUTH_KV", id: "synthetic-consent" }],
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
  ],
});
const auth = harness.getWorker<Cloudflare.Env, typeof AuthModule>(name);
const clientId = "https://client.example/oauth/metadata.json";
const issuer =
  "https://personal-phone-assistant-auth.barsaglini-gianluca.workers.dev";
const resource =
  "https://personal-phone-assistant-mcp.barsaglini-gianluca.workers.dev/mcp";
const scope = "calls:read offline_access";
const renew = (refreshToken: string) =>
  auth.fetch(issuer + "/oauth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
      resource,
    }),
  });

beforeAll(() => harness.listen(), 60000);
afterAll(() => harness.close());

it("maintains independent consent and revocation for two opt-in sessions with one CIMD client and redirect", async () => {
  const a = await login(auth, scope, secret, clientId);
  const b = await login(auth, scope, secret, clientId, undefined, {
    keepSessions: true,
  });
  expect(typeof a.access_token).toBe("string");
  expect(typeof b.access_token).toBe("string");
  const api = await auth.getExport();
  await api.requireScopeUpgrade(resource, a.access_token, [
    "calls:read",
    "calls:write",
  ]);
  const unaffected = await renew(b.refresh_token);
  expect(unaffected.status).toBe(200);
  const current = (await unaffected.json()) as {
    scope: string;
    refresh_token: string;
  };
  expect(current.scope).toBe(scope);
  const stepUp = await renew(a.refresh_token);
  expect(await stepUp.json()).toMatchObject({
    error: "invalid_grant",
    error_description:
      "Fresh owner authorization is required for additional scopes",
  });
  // Leaving the option unchecked retains the provider's ordinary replacement policy.
  const otherRedirect = await login(auth, scope, secret, clientId, undefined, {
    redirectUri: "https://client.example/other/callback",
  });
  const replacement = await login(auth, scope, secret, clientId);
  const old = await renew(current.refresh_token);
  expect(await old.json()).toMatchObject({
    error: "invalid_grant",
    error_description: "Grant not found",
  });
  expect((await renew(replacement.refresh_token)).status).toBe(200);
  expect((await renew(otherRedirect.refresh_token)).status).toBe(200);
});
