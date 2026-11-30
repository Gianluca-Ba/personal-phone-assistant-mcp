import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

const { productionOwnerAccess } = await import(
  new URL("../staging/owner-push-access.mjs", import.meta.url).href
);
const { routeConversationSummaries } = await import(
  new URL("../workers/owner/src/conversation-summaries.mjs", import.meta.url)
    .href
);

const origin = "https://owner.example.test";
const bootstrap = "a".repeat(43);
const cookie = "__Host-ppa-owner";

function portal() {
  let revision: string | null = null;
  let stateChecks = 0;
  const env = {
    OWNER_PORTAL_MODE: "production",
    OWNER_PANEL_ORIGIN: origin,
    OWNER_PANEL_SECRET: bootstrap,
    OWNER_PUSH_STORAGE_KEY: "b".repeat(43),
    OWNER_SESSION_LEGACY_UNTIL: "",
    OWNER_PUSH_REGISTRY: {
      idFromName: () => "owner-auth",
      get: () => ({
        async fetch(url: string) {
          if (url.endsWith("/state")) stateChecks++;
          return Response.json({ revision });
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
      revision = randomUUID();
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
    expect(token).toMatch(/^v3\./);
    const parts = token.split(".");
    parts[4] = (parts[4][0] === "A" ? "B" : "A") + parts[4].slice(1);
    const rejected = await p.visit(parts.join("."));
    expect(rejected.status).toBe(303);
    expect(p.stateChecks()).toBe(0);
    expect(await p.visit(token)).toBeInstanceOf(Request);
    expect(p.stateChecks()).toBe(1);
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
    expect(p.stateChecks()).toBe(1);
    p.env.OWNER_SESSION_LEGACY_UNTIL = new Date(Date.now() - 1).toISOString();
    const retired = await p.visit(data + "." + mac);
    expect(retired.status).toBe(303);
    expect(p.stateChecks()).toBe(1);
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
                summary_it: "Verified summary",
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
});
