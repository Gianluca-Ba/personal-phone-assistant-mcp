import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

const { productionOwnerAccess } = await import(
  new URL("../staging/owner-push-access.mjs", import.meta.url).href
);
const { routeProductionPasswordInternal } = await import(
  new URL("../staging/owner-push-password.mjs", import.meta.url).href
);
const { routeConversationSummaries } = await import(
  new URL("../workers/owner/src/conversation-summaries.mjs", import.meta.url)
    .href
);

const origin = "https://owner.example.test";
const bootstrap = "a".repeat(43);
const cookie = "__Host-ppa-owner";

function portal() {
  let stateChecks = 0;
  const rows = new Map();
  const storage = {
    get: async (key: string) => structuredClone(rows.get(key)),
    put: async (key: string, value: unknown) =>
      rows.set(key, structuredClone(value)),
    delete: async (key: string) => rows.delete(key),
    transaction: (operation: (tx: unknown) => unknown) => operation(storage),
  };
  const env = {
    OWNER_PORTAL_MODE: "production",
    OWNER_PANEL_ORIGIN: origin,
    OWNER_PANEL_SECRET: bootstrap,
    OWNER_PUSH_STORAGE_KEY: "b".repeat(43),
    OWNER_SESSION_LEGACY_UNTIL: "",
    OWNER_PUSH_REGISTRY: {
      idFromName: () => "owner-auth",
      get: () => ({
        async fetch(url: string, init?: RequestInit) {
          if (url.endsWith("/state") || url.endsWith("/web-session"))
            stateChecks++;
          return routeProductionPasswordInternal(
            new Request(url, init),
            storage,
            env,
          );
        },
      }),
    },
  };
  const visit = (session: string) =>
    productionOwnerAccess(
      new Request(origin + "/owner/", {
        headers: { cookie: cookie + "=" + session },
      }),
      new URL(origin + "/owner/"),
      env,
    );
  return {
    env,
    visit,
    stateChecks: () => stateChecks,
    rotate: () => {
      env.OWNER_PANEL_SECRET = "c".repeat(43);
      rows.clear();
    },
    async login() {
      const response = await productionOwnerAccess(
        new Request(origin + "/owner/accesso", {
          method: "POST",
          headers: { Origin: origin },
          body: new URLSearchParams({
            username: "owner",
            password: bootstrap,
            next: "/owner/",
          }),
        }),
        new URL(origin + "/owner/accesso"),
        env,
      );
      const match = response.headers
        .get("Set-Cookie")
        ?.match(/^([^=]+=)([^;]+)/);
      expect(match?.[1]).toBe(cookie + "=");
      return match![2];
    },
  };
}

describe("owner session admission", () => {
  it("rejects invalid signatures at the edge and still checks revision for valid sessions", async () => {
    const p = portal();
    const token = await p.login();
    expect(token).toMatch(/^v4\./);
    const before = p.stateChecks();
    const parts = token.split(".");
    parts[4] = (parts[4][0] === "A" ? "B" : "A") + parts[4].slice(1);
    const rejected = await p.visit(parts.join("."));
    expect(rejected.status).toBe(303);
    expect(p.stateChecks()).toBe(before);
    expect(await p.visit(token)).toBeInstanceOf(Request);
    expect(p.stateChecks()).toBe(before + 1);
    p.rotate();
    const revoked = await p.visit(token);
    expect(revoked.status).toBe(303);
  });

  it("allows an existing legacy session during overlap and retires it at the configured cutoff", async () => {
    const p = portal();
    const data = `${Math.floor(Date.now() / 1000) + 60}.${randomUUID()}`;
    const mac = createHmac("sha256", bootstrap)
      .update(`ppa/production/owner-session/v1\n${origin}\n${data}`)
      .digest("base64url");
    expect(await p.visit(data + "." + mac)).toBeInstanceOf(Request);
    expect(p.stateChecks()).toBe(2);
    p.env.OWNER_SESSION_LEGACY_UNTIL = new Date(Date.now() - 1).toISOString();
    const retired = await p.visit(data + "." + mac);
    expect(retired.status).toBe(303);
    expect(p.stateChecks()).toBe(2);
  });

  it("discovers an existing v3 cookie on demand and stops its use immediately after revocation", async () => {
    const p = portal();
    const id = randomUUID();
    const data = `${Math.floor(Date.now() / 1000) + 60}.${id}.bootstrap`;
    const mac = createHmac("sha256", p.env.OWNER_PUSH_STORAGE_KEY)
      .update(`ppa/production/owner-session/v3\n${origin}\n${data}`)
      .digest("base64url");
    const second = await p.login();
    const migrated = `v3.${data}.${mac}`;
    expect(await p.visit(migrated)).toBeInstanceOf(Request);
    const url = new URL(origin + "/owner/sessioni");
    const page = await productionOwnerAccess(
      new Request(url, {
        headers: { cookie: `${cookie}=${second}` },
      }),
      url,
      p.env,
    );
    expect(await page.text()).toContain(`value="${id}"`);
    const revoked = await productionOwnerAccess(
      new Request(url, {
        method: "POST",
        headers: { Origin: origin, cookie: `${cookie}=${second}` },
        body: new URLSearchParams({ sessionId: id }),
      }),
      url,
      p.env,
    );
    expect(revoked.status).toBe(303);
    expect((await p.visit(migrated)).status).toBe(303);
    expect(await p.visit(second)).toBeInstanceOf(Request);
  });
});

it("displays manual delivery review without revealing an unvalidated summary", async () => {
  const url = new URL(origin + "/owner/riepiloghi");
  const response = await routeConversationSummaries(new Request(url), url, {
    DB: {
      withSession: () => ({
        prepare: () => ({
          all: async () => ({
            results: [
              {
                direction: "inbound",
                notification_status: "review",
                summary_it: "unvalidated placeholder",
                outcome: null,
              },
              {
                direction: "inbound",
                notification_status: "review",
                summary_it:
                  "Verified summary. Chiamare +81 80 0000 0001 o usare owner@example.test.",
                number_tail: "0001",
                action_required: "Controllare il costo. Password: test-secret.",
                outcome: "successful",
              },
            ],
          }),
        }),
      }),
    },
  });
  const html = await response.text();
  expect(html.match(/Da verificare manualmente/g)).toHaveLength(2);
  expect(html).not.toContain("unvalidated placeholder");
  expect(html).toContain("Verified summary");
  expect(html).toContain("•••• 0001");
  expect(html).toContain("Controllare il costo.");
  expect(html).not.toMatch(/test-secret|owner@example\.test|\+81 80 0000 0001/);
});
