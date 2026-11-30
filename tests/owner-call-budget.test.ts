import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, expect, it } from "vitest";

const { syntheticOwnerCall } = await import(
  new URL("../scripts/owner-panel-fixture.mjs", import.meta.url).href
);
const origin = "https://owner-budget.example.test";
const questionId = "synthetic-price-question";
const fixtures: any[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.cleanup();
});

async function startAt(elapsedMs: number) {
  const password = crypto.randomUUID();
  const stage = await syntheticOwnerCall(origin, password);
  const f = stage.fixture;
  fixtures.push(f);
  const answeredAt = Date.parse(f.b.context.answered_at);
  f.advance(answeredAt + elapsedMs - f.now());
  const headers = { Authorization: "Basic " + btoa("owner:" + password) };
  const get = () => stage.serve(new Request(stage.url, { headers }));
  const answer = (nonce: string) =>
    stage.serve(
      new Request(stage.url, {
        method: "POST",
        headers: { ...headers, Origin: origin },
        body: new URLSearchParams({ nonce, choice: "clarify" }),
      }),
    );
  const ask = () =>
    stage.tool(undefined, { reason: "price_unclear" }, questionId);
  const choicesSent = () =>
    f.b.voice.frames.filter(
      (frame: any) =>
        frame.item?.type === "function_call_output" &&
        frame.item.call_id === questionId &&
        JSON.parse(frame.item.output).ok === true,
    );
  return { stage, f, headers, ask, get, answer, choicesSent };
}
function nonce(html: string) {
  const match = /name="nonce" value="([a-f0-9-]+)"/.exec(html);
  expect(match).not.toBeNull();
  return match![1];
}
function webhookSender(stage: any) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  stage.env.TELNYX_PUBLIC_KEY = publicKey
    .export({ type: "spki", format: "der" })
    .subarray(-32)
    .toString("base64");
  // The public Worker forwards the signed body to the DO using fetch(url, init).
  // Normalize both fetch signatures in the fixture's in-memory service binding.
  const get = stage.env.VOICE_SESSIONS.get;
  stage.env.VOICE_SESSIONS.get = (id: string) => ({
    fetch: (input: string | Request, init?: RequestInit) =>
      get(id).fetch(new Request(input, init)),
  });
  return (eventType: string, extra: Record<string, string> = {}) => {
    const f = stage.fixture;
    const context = f.b.context;
    const body = JSON.stringify({
      data: {
        id: crypto.randomUUID(),
        event_type: eventType,
        occurred_at: new Date(f.now()).toISOString(),
        payload: {
          connection_id: stage.env.VOICE_APP_ID,
          call_control_id: context.call_id,
          client_state: Buffer.from(
            JSON.stringify({
              request_id: context.request_id,
              nonce: context.nonce,
            }),
          ).toString("base64"),
          ...extra,
        },
      },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    return stage.serve(
      new Request(origin + "/webhooks/telnyx", {
        method: "POST",
        body,
        headers: {
          "telnyx-timestamp": ts,
          "telnyx-signature-ed25519": sign(
            null,
            Buffer.from(ts + "|" + body),
            privateKey,
          ).toString("base64"),
        },
      }),
    );
  };
}
async function expectGuardedClose(stage: any) {
  const f = stage.fixture;
  const actions = (action: string) =>
    f.network.filter((entry: any) => entry.url.endsWith("/actions/" + action));
  expect(f.b.context.controlled_close_requested).toBe(true);
  expect(f.b.controller.pending?.outcome).toBe("unable_to_proceed");
  await f.b.checkDialogue();
  await Promise.all(f.jobs.splice(0));
  expect(actions("speak")).toHaveLength(1);
  expect(actions("hangup")).toHaveLength(0);
  const webhook = webhookSender(stage);
  f.advance(1000);
  expect(
    (
      await webhook("call.speak.ended", {
        client_state: f.b.context.controlled_closing.state,
        status: "completed",
      })
    ).status,
  ).toBe(200);
  f.advance(300);
  await f.b.checkDialogue();
  await Promise.all(f.jobs.splice(0));
  expect(actions("hangup")).toHaveLength(1);
  expect(f.b.context.close_outcome).toBe("unable_to_proceed");
  expect(f.now() - Date.parse(f.b.context.answered_at)).toBeLessThan(300000);
}

it.each([250001, 270000, 285000])(
  "refuses a new owner wait at %i ms without a countdown and completes a guarded goodbye",
  async (elapsed) => {
    const { stage, ask, get, choicesSent } = await startAt(elapsed);
    const request = ask();
    const html = await (await get()).text();
    expect(html).not.toMatch(/Rispondi entro|name="nonce"|<form/);
    await request;
    expect(choicesSent()).toHaveLength(0);
    await expectGuardedClose(stage);
  },
);

it.each([249999, 250000])(
  "admits a complete decision window at %i ms, including a choice and receipt just before their deadlines",
  async (elapsed) => {
    const { stage, f, ask, get, answer, choicesSent } = await startAt(elapsed);
    const request = ask();
    const initial = await (await get()).text();
    expect(initial).toContain(
      `<time datetime="${new Date(f.now() + 30000).toISOString()}">`,
    );
    const token = nonce(initial);
    f.advance(29999);
    expect((await answer(token)).status).toBe(303);
    await request;
    expect(choicesSent()).toHaveLength(1);
    expect(JSON.parse(choicesSent()[0].item.output).instruction).toContain(
      "Do not agree",
    );
    f.advance(4999);
    await stage.acknowledgeToolOutput();
    expect(f.b.ownerClarification.question.status).toBe("clarify");
    expect((await answer(token)).status).toBe(409);
    expect(choicesSent()).toHaveLength(1);
  },
);

it.each([30000, 30001])(
  "expires the last admissible question after %i ms even before another periodic clock tick",
  async (duration) => {
    const { stage, f, ask, get, answer, choicesSent } = await startAt(250000);
    const request = ask();
    const token = nonce(await (await get()).text());
    f.advance(duration);
    expect((await answer(token)).status).toBe(410);
    await request;
    expect(choicesSent()).toHaveLength(0);
    expect(await (await get()).text()).not.toMatch(
      /Rispondi entro|name="nonce"/,
    );
    await expectGuardedClose(stage);
  },
);

it("falls back with no owner response at all, reserving time for the farewell and its playback receipt", async () => {
  const { stage, f, ask, get, choicesSent } = await startAt(250000);
  const request = ask();
  nonce(await (await get()).text());
  f.advance(30000);
  await f.b.checkDialogue();
  await request;
  expect(choicesSent()).toHaveLength(0);
  await expectGuardedClose(stage);
});

it("rejects a provider completion exactly five seconds after the owner chose, without needing a prior timer tick", async () => {
  const { stage, f, ask, get, answer, choicesSent } = await startAt(250000);
  const request = ask();
  const token = nonce(await (await get()).text());
  f.advance(29999);
  expect((await answer(token)).status).toBe(303);
  await request;
  f.advance(5000);
  await stage.acknowledgeToolOutput();
  await f.b.checkDialogue();
  expect(f.b.ownerClarification.question.status).not.toBe("clarify");
  expect(choicesSent()).toHaveLength(1);
  expect((await answer(token)).status).toBe(410);
  await expectGuardedClose(stage);
});

it.each(["waiting", "delivering"])(
  "seals a %s decision as soon as the validated carrier hangup is recognized, while Phone status is still being written",
  async (phase) => {
    const { stage, f, ask, get, answer, choicesSent } = await startAt(240000);
    const request = ask();
    const token = nonce(await (await get()).text());
    const webhook = webhookSender(stage);
    const wrongState = Buffer.from(
      JSON.stringify({
        request_id: f.b.context.request_id,
        nonce: crypto.randomUUID(),
      }),
    ).toString("base64");
    expect(
      (await webhook("call.hangup", { client_state: wrongState })).status,
    ).toBe(403);
    expect(nonce(await (await get()).text())).toBe(token);
    if (phase === "delivering") {
      expect((await answer(token)).status).toBe(303);
      await request;
    }
    const alreadySent = choicesSent().length;
    let callbackStarted!: () => void;
    let completeCallback!: () => void;
    const started = new Promise<void>((resolve) => {
      callbackStarted = resolve;
    });
    const release = new Promise<void>((resolve) => {
      completeCallback = resolve;
    });
    stage.env.PHONE_API.fetch = async () => {
      callbackStarted();
      await release;
      return Response.json({ received: true });
    };
    const closing = webhook("call.hangup", {
      hangup_cause: "normal_clearing",
      hangup_source: "callee",
    });
    try {
      await started;
      expect((await answer(token)).status).toBe(410);
      const response = await get();
      expect(response.status).toBe(410);
      expect(await response.text()).not.toContain("Rispondi entro");
      await stage.acknowledgeToolOutput();
      expect(f.b.ownerClarification.question.status).not.toBe("clarify");
    } finally {
      completeCallback();
      await closing;
    }
    await request;
    expect(choicesSent()).toHaveLength(alreadySent);
    expect(f.b.context.end_reason).toBe("remote_hangup");
    expect(
      f.network.filter((entry: any) => entry.url.endsWith("/actions/hangup")),
    ).toHaveLength(0);
  },
);

it("rejects a form whose authenticated upload begins while the call is live but finishes after the signed carrier hangup", async () => {
  const { stage, ask, get, headers, choicesSent } = await startAt(240000);
  const question = ask();
  const token = nonce(await (await get()).text());
  const webhook = webhookSender(stage);
  let reading!: () => void;
  let write!: () => void;
  const readStarted = new Promise<void>((resolve) => {
    reading = resolve;
  });
  const bodyReady = new Promise<void>((resolve) => {
    write = resolve;
  });
  // With no prefetch, pull signals that the HTTP handler has already passed
  // its initial live-call check and is reading the body.
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reading();
        await bodyReady;
        controller.enqueue(
          new TextEncoder().encode(
            new URLSearchParams({ nonce: token, choice: "clarify" }).toString(),
          ),
        );
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const upload = stage.serve(
    new Request(stage.url, {
      method: "POST",
      headers: {
        ...headers,
        Origin: origin,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
      duplex: "half",
    } as RequestInit),
  );
  try {
    await readStarted;
    expect(
      (
        await webhook("call.hangup", {
          hangup_source: "callee",
          hangup_cause: "normal_clearing",
        })
      ).status,
    ).toBe(200);
  } finally {
    write();
  }
  expect((await upload).status).toBe(410);
  await question;
  expect(choicesSent()).toHaveLength(0);
});

it.each(["unparseable", "future"])(
  "withholds the countdown when the answered timestamp is %s",
  async (kind) => {
    const { f, ask, get, choicesSent } = await startAt(0);
    f.b.context.answered_at =
      kind === "future" ? new Date(f.now() + 1).toISOString() : "invalid";
    const request = ask();
    expect(await (await get()).text()).not.toMatch(
      /Rispondi entro|name="nonce"|<form/,
    );
    await request;
    expect(f.b.context.controlled_close_requested).toBe(true);
    expect(f.b.controller.pending?.outcome).toBe("unable_to_proceed");
    expect(choicesSent()).toHaveLength(0);
  },
);
