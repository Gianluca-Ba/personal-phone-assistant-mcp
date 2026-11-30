import { afterEach, expect, it } from "vitest";
const { syntheticOwnerCall } = await import(
  new URL("../scripts/stage-owner-panel.mjs", import.meta.url).href
);
const origin = "https://voice-staging.example";
const stages: any[] = [];
async function setup() {
  const password = crypto.randomUUID(),
    stage = await syntheticOwnerCall(origin, password);
  stages.push(stage);
  const auth = { Authorization: "Basic " + btoa("owner:" + password) };
  const get = (url = stage.url, headers = auth) =>
    stage.serve(new Request(url, { headers }));
  const answer = (
    nonce: string,
    choice = "clarify",
    url = stage.url,
    from = origin,
    customText?: string,
  ) =>
    stage.serve(
      new Request(url, {
        method: "POST",
        headers: {
          ...auth,
          Origin: from,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          nonce,
          choice,
          ...(customText === undefined ? {} : { customText }),
        }),
      }),
    );
  return { stage, auth, get, answer };
}
afterEach(async () => {
  for (const s of stages.splice(0)) await s.fixture.cleanup();
});
it("routes a real Voice tool event to the authenticated per-call panel and returns exactly one bounded owner choice", async () => {
  const { stage, get, answer } = await setup(),
    other = await setup();
  const before = await get();
  expect(await before.text()).toContain("In ascolto");
  const waiting = stage.tool(
    undefined,
    { reason: "alternative_offered" },
    "question-1",
  );
  expect(stage.fixture.b.modelMustRemainSilent()).toBe(true);
  const pending = await get();
  const html = await pending.text();
  expect(html).toContain("un’alternativa");
  expect(html).not.toContain("synthetic service");
  const nonce = html.match(/name="nonce" value="([a-f0-9-]+)"/)![1];
  expect((await get(other.stage.url)).status).toBe(404);
  expect(
    (await answer(nonce, "clarify", stage.url, "https://unrelated.example"))
      .status,
  ).toBe(403);
  expect((await other.answer(nonce)).status).toBe(400);
  expect((await answer(nonce, "approve_payment")).status).toBe(400);
  await stage.tool("press_ivr_digit", { digits: "1" }, "other");
  expect(stage.fixture.b.voice.frames.at(-1).item.output).toContain(
    "OWNER_DECISION_UNAVAILABLE",
  );
  await stage.tool(undefined, { reason: "alternative_offered" }, "question-1");
  const [a, b] = await Promise.all([answer(nonce), answer(nonce)]);
  expect([a.status, b.status].sort()).toEqual([303, 409]);
  await waiting;
  const outputs = stage.fixture.b.voice.frames.filter(
    (f: any) =>
      f.item?.type === "function_call_output" &&
      f.item.call_id === "question-1",
  );
  expect(outputs).toHaveLength(1);
  expect(JSON.parse(outputs[0].item.output).instruction).toContain(
    "Do not accept",
  );
  expect(stage.fixture.b.modelMustRemainSilent()).toBe(true);
  await stage.fixture.b.onVoice({
    type: "response.tool_call.completed",
    tool_call: { id: "different-provider-call" },
    status: "success",
  });
  expect(stage.fixture.b.modelMustRemainSilent()).toBe(true);
  await stage.fixture.b.onVoice({
    type: "response.created",
    response: { id: "before-ack" },
  });
  await stage.fixture.b.onVoice({
    type: "response.tool_call.completed",
    tool_call: { id: "question-1" },
    status: "success",
  });
  expect(stage.fixture.b.modelMustRemainSilent()).toBe(false);
  expect(stage.fixture.b.responses.get("before-ack")?.suppressed).toBe(true);
  expect(
    stage.fixture.network.some((n: any) => n.url.endsWith("send_dtmf")),
  ).toBe(false);
});
it.each(["early_success", "failed_delivery", "missing_ack"])(
  "keeps the call silent and closes through the controller on %s",
  async (failure) => {
    const { stage, get, answer } = await setup();
    const task = stage.tool(
      undefined,
      { reason: "price_unclear" },
      "provider-question",
    );
    const nonce = (await (await get()).text()).match(
      /name="nonce" value="([a-f0-9-]+)"/,
    )![1];
    if (failure !== "early_success") {
      expect((await answer(nonce)).status).toBe(303);
      await task;
    }
    if (failure === "missing_ack") {
      stage.fixture.advance(5001);
      await stage.fixture.b.checkDialogue();
    } else {
      await stage.fixture.b.onVoice({
        type: "response.tool_call.completed",
        tool_call: { id: "provider-question" },
        status: failure === "early_success" ? "success" : "failed",
      });
    }
    await task;
    expect((await answer(nonce)).status).toBe(410);
    expect(stage.fixture.b.modelMustRemainSilent()).toBe(true);
    expect(stage.fixture.b.context.controlled_close_requested).toBe(true);
    expect(stage.fixture.b.controller.pending?.outcome).toBe(
      "unable_to_proceed",
    );
    if (failure === "early_success")
      expect(
        stage.fixture.b.voice.frames.some(
          (f: any) => f.item?.call_id === "provider-question",
        ),
      ).toBe(false);
  },
);
it("rejects reader impersonation, request body injection, disabled staging and credential reuse", async () => {
  const { stage, get, auth } = await setup();
  expect((await get(stage.url, { Authorization: "" })).status).toBe(401);
  const malformed = "Basic " + btoa("guest:" + stage.env.OWNER_PANEL_SECRET);
  expect((await get(stage.url, { Authorization: malformed })).status).toBe(401);
  await stage.tool(undefined, {
    reason: "price_unclear",
    details: "untrusted request",
  });
  expect(stage.fixture.b.ownerClarification.question).toBeUndefined();
  expect(
    (await get(stage.url.replace(origin, "https://unrelated.example"), auth))
      .status,
  ).toBe(404);
  stage.env.OWNER_CLARIFICATION_MODE = "off";
  expect((await get()).status).toBe(404);
  stage.env.OWNER_CLARIFICATION_MODE = "staging";
  stage.env.VOICE_CONTROL_API_SECRET = stage.env.OWNER_PANEL_SECRET;
  expect((await get()).status).toBe(404);
});
it.each(["timeout", "close", "hangup"])(
  "fails closed on %s and rejects late owner decisions",
  async (condition) => {
    const { stage, get, answer } = await setup();
    const wait = stage.tool();
    const nonce = (await (await get()).text()).match(
      /name="nonce" value="([a-f0-9-]+)"/,
    )![1];
    if (condition === "timeout") {
      stage.fixture.advance(30001);
      expect((await answer(nonce)).status).toBe(410);
    } else if (condition === "hangup") {
      await stage.fixture.cleanup();
      expect((await answer(nonce)).status).toBe(410);
    } else expect((await answer(nonce, "close")).status).toBe(303);
    await wait;
    if (condition !== "hangup") {
      expect(stage.fixture.b.context.controlled_close_requested).toBe(true);
      expect(stage.fixture.b.controller.pending.outcome).toBe(
        "unable_to_proceed",
      );
    }
  },
);
it("serves the simulated call over loopback HTTP, authenticates the browser form and resumes the staged tool", async () => {
  const { spawn } = await import("node:child_process");
  const password = crypto.randomUUID(),
    proc = spawn(process.execPath, ["scripts/stage-owner-panel.mjs"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, OWNER_PANEL_SECRET: password },
    });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new Error("Local panel did not start")),
        3000,
      );
      proc.on("exit", () => {
        clearTimeout(deadline);
        reject(new Error("Local panel exited"));
      });
      proc.stdout.on("data", (part) => {
        const match = String(part).match(
          /http:\/\/127\.0\.0\.1:\d+\/owner\/calls\/[a-f0-9-]{36}/,
        );
        if (match) {
          clearTimeout(deadline);
          resolve(match[0]);
        }
      });
    });
    const headers = { Authorization: "Basic " + btoa("owner:" + password) };
    expect((await fetch(url)).status).toBe(401);
    expect(await (await fetch(url, { headers })).text()).toContain(
      "In ascolto",
    );
    const page = await fetch(url, { headers });
    expect(page.headers.get("Referrer-Policy")).toBe("same-origin");
    const panel = await page.text();
    expect(panel).toContain("Il costo non è chiaro");
    const nonce = panel.match(/name="nonce" value="([a-f0-9-]+)"/)![1];
    const response = await fetch(url, {
      method: "POST",
      headers: { ...headers, Origin: new URL(url).origin },
      body: new URLSearchParams({ nonce, choice: "clarify" }),
      redirect: "manual",
    });
    expect(response.status).toBe(303);
    expect(await (await fetch(url, { headers })).text()).toContain(
      "Scelta registrata.",
    );
  } finally {
    proc.kill();
  }
});
it("accepts a custom question once and keeps its text out of HTTP responses", async () => {
  const { stage, get, answer } = await setup();
  const wait = stage.tool(undefined, { reason: "price_unclear" }, "custom-q");
  const panel = await (await get()).text();
  const nonce = panel.match(/name="nonce" value="([a-f0-9-]+)"/)![1];
  expect(panel).toContain('name="customText"');
  expect(panel).toContain('maxlength="240"');
  const customText =
    "Il costo include la tariffa base?\n日本語で答えられますか？";
  expect(
    (await answer(nonce, "custom", stage.url, "null", customText)).status,
  ).toBe(403);
  const invalid = await answer(
    nonce,
    "custom",
    stage.url,
    origin,
    "無".repeat(241),
  );
  expect(invalid.status).toBe(400);
  expect(await invalid.text()).not.toContain("無");
  expect(
    (await answer(nonce, "clarify", stage.url, origin, customText)).status,
  ).toBe(400);
  const [first, repeat] = await Promise.all([
    answer(nonce, "custom", stage.url, origin, customText),
    answer(nonce, "custom", stage.url, origin, customText),
  ]);
  expect([first.status, repeat.status].sort()).toEqual([303, 409]);
  expect(await repeat.text()).not.toContain(customText);
  await wait;
  const outputs = stage.fixture.b.voice.frames.filter(
    (f: any) =>
      f.item?.type === "function_call_output" && f.item.call_id === "custom-q",
  );
  expect(outputs).toHaveLength(1);
  expect(JSON.parse(outputs[0].item.output).question).toBe(
    "Il costo include la tariffa base? 日本語で答えられますか？",
  );
  expect(await (await get()).text()).not.toContain(customText);
});
it("rejects a pending answer as soon as the recipient closes the conversation", async () => {
  const { stage, get, answer } = await setup();
  const wait = stage.tool();
  const nonce = (await (await get()).text()).match(
    /name="nonce" value="([a-f0-9-]+)"/,
  )![1];
  stage.fixture.b.controller.recipientTerminal = { kind: "refused" };
  expect((await answer(nonce)).status).toBe(410);
  await stage.fixture.cleanup();
  await wait;
  expect(
    stage.fixture.b.voice.frames.some((f: any) =>
      f.item?.output?.includes("OWNER_REQUESTED_CLARIFICATION"),
    ),
  ).toBe(false);
});
