import { expect, it } from "vitest";

const { syntheticOwnerCall } = await import(
  new URL("../scripts/owner-panel-fixture.mjs", import.meta.url).href
);
const origin = "https://voice-staging.example";

async function pending(enabled = true) {
  const password = crypto.randomUUID();
  const stage = await syntheticOwnerCall(origin, password);
  stage.env.OWNER_STAGE_MONITOR = "enabled";
  if (enabled) stage.env.OWNER_STAGE_TYPING = "enabled";
  const gate = stage.fixture.b.ownerClarification;
  gate.typingEnabled = enabled;
  const decision = stage.tool();
  const auth = { Authorization: "Basic " + btoa("owner:" + password) };
  const get = (previous?: string) =>
    stage.serve(
      new Request(stage.url, {
        headers: {
          ...auth,
          ...(previous ? { "X-Owner-Panel-State": previous } : {}),
        },
      }),
    );
  const post = (
    choice: string,
    {
      originHeader = origin,
      nonce = gate.question.nonce,
      customText,
    }: { originHeader?: string; nonce?: string; customText?: string } = {},
  ) =>
    stage.serve(
      new Request(stage.url, {
        method: "POST",
        headers: { ...auth, Origin: originHeader },
        body: new URLSearchParams({
          nonce,
          choice,
          ...(customText ? { customText } : {}),
        }),
      }),
    );
  return { stage, gate, get, post, decision };
}

it("exposes one authenticated typing extension and preserves a pending question beyond the original deadline", async () => {
  const { stage, gate, get, post, decision } = await pending();
  try {
    const first = await get();
    expect(first.headers.get("X-Owner-Panel-State")).toBe("waiting");
    expect(await first.text()).toContain("Chiedi un minuto di tempo");
    const initialDeadline = gate.question.deadline;
    stage.fixture.advance(28_000);
    expect(
      (await post("typing", { originHeader: "https://unrelated.example" }))
        .status,
    ).toBe(403);
    expect((await post("typing", { nonce: crypto.randomUUID() })).status).toBe(
      400,
    );
    expect((await post("typing", { customText: "Bozza privata" })).status).toBe(
      400,
    );
    const extension = await post("typing");
    expect(extension.status).toBe(200);
    const update = await extension.json();
    expect(update).toMatchObject({
      remainingMs: 120_000,
      expiresAt: stage.fixture.now() + 120_000,
      typingExtended: true,
      waitRequested: false,
      newNotice: false,
      notice: null,
    });
    expect(gate.question.ownerAnswerAt).toBeUndefined();
    const extended = await get("waiting");
    expect(extended.headers.get("X-Owner-Panel-State")).toBe(
      "waiting-extended",
    );
    expect(await extended.text()).toContain("Tempo di scrittura esteso.");
    expect((await get("waiting-extended")).status).toBe(204);
    stage.fixture.advance(27_000);
    expect(stage.fixture.now()).toBeGreaterThan(initialDeadline);
    const repeat = await (await post("typing")).json();
    expect(repeat.expiresAt).toBe(update.expiresAt);
    expect(
      (await post("custom", { customText: "Qual è il totale?" })).status,
    ).toBe(303);
    await decision;
    expect((await post("typing")).status).toBe(409);
  } finally {
    await stage.fixture.cleanup();
  }
});

it("produces one simulated wait notice while keeping the shorter existing window", async () => {
  const { stage, gate, get, post } = await pending();
  try {
    const typed = await (await post("typing")).json();
    stage.fixture.advance(72_000);
    const response = await post("request_wait");
    expect(response.status).toBe(200);
    const notice = "Gianluca sta verificando. Potrebbe attendere un minuto?";
    expect(await response.json()).toMatchObject({
      expiresAt: typed.expiresAt,
      remainingMs: 48_000,
      typingExtended: true,
      waitRequested: true,
      newNotice: true,
      notice,
    });
    expect(gate.pending).toBe(true);
    const refreshed = await get("waiting-extended");
    expect(refreshed.headers.get("X-Owner-Panel-State")).toBe(
      "waiting-notified",
    );
    expect(await refreshed.text()).toContain(
      "Avviso simulato. «" + notice + "»",
    );
    expect(await (await post("request_wait")).json()).toMatchObject({
      newNotice: false,
      notice,
    });
    stage.fixture.advance(48_000);
    expect((await post("typing")).status).toBe(410);
    expect((await post("request_wait")).status).toBe(410);
  } finally {
    await stage.fixture.cleanup();
  }
});

it("keeps ordinary panels at the original deadline and without a wait action", async () => {
  const { stage, get, post } = await pending(false);
  try {
    expect(await (await get()).text()).not.toContain(
      "Chiedi un minuto di tempo",
    );
    expect((await post("typing")).status).toBe(400);
    expect((await post("request_wait")).status).toBe(400);
  } finally {
    await stage.fixture.cleanup();
  }
});
