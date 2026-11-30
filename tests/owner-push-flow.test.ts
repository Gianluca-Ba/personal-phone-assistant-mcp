import { afterEach, expect, it, vi } from "vitest";
const { syntheticOwnerCall } = await import(
  new URL("../scripts/owner-panel-fixture.mjs", import.meta.url).href
);
const owner = crypto.randomUUID(),
  origin = "https://panel-stage.example.test";
const auth = { Authorization: "Basic " + btoa("owner:" + owner) };
const stages: any[] = [];
afterEach(async () => {
  for (const stage of stages.splice(0)) await stage.fixture.cleanup();
});
async function fixture(fetcher: any) {
  const stage = await syntheticOwnerCall(origin, owner);
  stages.push(stage);
  const registry = {
    idFromName: (name: string) => name,
    get: (id: string) => {
      expect(id).toBe("owner-push:primary");
      return { fetch: fetcher };
    },
  };
  Object.assign(stage.env, {
    OWNER_PUSH_MODE: "staging",
    OWNER_PUSH_TRANSPORT: "simulated",
    OWNER_PUSH_VAPID_PUBLIC_KEY: "B".repeat(87),
    OWNER_PUSH_REGISTRY: registry,
  });
  return stage;
}
function get(stage: any, path: string, headers: Record<string, string> = auth) {
  return stage.serve(new Request(origin + path, { headers }));
}
function post(
  stage: any,
  path: string,
  data: unknown,
  source = origin,
  headers: Record<string, string> = auth,
) {
  return stage.serve(
    new Request(origin + path, {
      method: "POST",
      headers: {
        ...headers,
        Origin: source,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(data),
    }),
  );
}
it("keeps subscriptions behind the existing owner session and origin while serving an installable manifest", async () => {
  const registry = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe("https://owner-push.internal/subscription/status");
    expect(JSON.parse(String(init.body))).toEqual({ endpoint: "synthetic" });
    return Response.json({ subscribed: true });
  });
  const s = await fixture(registry);
  expect((await get(s, "/owner/", {})).status).toBe(401);
  expect((await get(s, "/owner/push/config", {})).status).toBe(401);
  expect((await get(s, "/owner/push/config")).status).toBe(200);
  expect(
    (await (await get(s, "/owner/manifest.webmanifest", {})).json()).display,
  ).toBe("standalone");
  expect(
    (await post(s, "/owner/push/status", { endpoint: "synthetic" }, origin, {}))
      .status,
  ).toBe(401);
  expect(
    (
      await post(
        s,
        "/owner/push/status",
        { endpoint: "synthetic" },
        "https://unrelated.example.test",
      )
    ).status,
  ).toBe(403);
  expect(
    await (
      await post(s, "/owner/push/status", { endpoint: "synthetic" })
    ).json(),
  ).toEqual({ subscribed: true });
  expect(registry).toHaveBeenCalledTimes(1);
  expect(
    (await get(s, "/pending/" + s.fixture.b.context.request_id, {})).status,
  ).toBe(404);
  s.env.OWNER_PUSH_MODE = "off";
  expect((await get(s, "/owner/push/config")).status).toBe(404);
});
it("the single admitted question has one optional dispatch, independent of a stalled delivery and unrelated to its approval nonce", async () => {
  let started!: (value: any) => void, release!: () => void;
  const notice = new Promise<any>((resolve) => {
    started = resolve;
  });
  const stall = new Promise<void>((resolve) => {
    release = resolve;
  });
  const s = await fixture(
    vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://owner-push.internal/notify");
      started(JSON.parse(String(init.body)));
      await stall;
      return new Response(null, { status: 503 });
    }),
  );
  try {
    const task = s.tool(undefined, { reason: "price_unclear" }, "unique-tool");
    const b = s.fixture.b,
      q = b.ownerClarification.question;
    const msg = await notice;
    expect(msg).toEqual({
      requestId: b.context.request_id,
      decisionId: q.pushId,
      expiresAt: q.deadline,
    });
    expect(msg.decisionId).not.toBe(q.nonce);
    const check = (decision: string) =>
      s.env.VOICE_SESSIONS.get(b.context.request_id).fetch(
        new Request(
          "https://owner-push.internal/pending/" + b.context.request_id,
          { headers: { "X-Owner-Decision": decision } },
        ),
      );
    expect((await check(msg.decisionId)).status).toBe(204);
    expect((await check(q.nonce)).status).toBe(410);
    await s.tool(undefined, { reason: "price_unclear" }, "unique-tool");
    expect(
      (
        await s.serve(
          new Request(s.url, {
            method: "POST",
            headers: { ...auth, Origin: origin },
            body: new URLSearchParams({ choice: "clarify", nonce: q.nonce }),
          }),
        )
      ).status,
    ).toBe(303);
    await task;
    await s.acknowledgeToolOutput();
    expect(q.status).toBe("clarify");
    expect((await check(msg.decisionId)).status).toBe(410);
  } finally {
    release();
  }
});
it("skips the push for a question refused by the remaining call budget", async () => {
  const send = vi.fn();
  const s = await fixture(send);
  s.fixture.advance(270000);
  await s.tool();
  expect(send).not.toHaveBeenCalled();
  expect(s.fixture.b.context.stop_reason).toBe(
    "owner_decision_time_insufficient",
  );
});
