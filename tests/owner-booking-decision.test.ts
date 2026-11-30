import { afterEach, expect, it, vi } from "vitest";

const { OwnerClarification, handleClarificationTool, clarificationTool } =
  await import(
    new URL("../workers/voice/src/owner-clarification.mjs", import.meta.url)
      .href
  );
const ASSIGNED_ID = "synthetic-owner-choice";
const REASON = { reason: "alternative_offered" };
const EPOCH = Date.parse("2026-10-21T15:00:00.000Z");

afterEach(() => vi.useRealTimers());

function offer(payment: "none" | "checkout" = "none") {
  return {
    id: crypto.randomUUID(),
    merchant: "Studio di prova",
    service: "Appuntamento",
    startsAt: new Date(EPOCH + 86400000).toISOString(),
    totalMinor: payment === "none" ? 0 : 3200,
    currency: "JPY",
    payment,
  };
}

function start(elapsed = 0, typing = false) {
  vi.useFakeTimers();
  vi.setSystemTime(EPOCH + elapsed);
  const gate = new OwnerClarification(Date.now);
  gate.typingEnabled = typing;
  return {
    gate,
    begin: (synthetic = false, args = REASON) =>
      gate.begin(ASSIGNED_ID, args, new Date(EPOCH).toISOString(), synthetic),
  };
}

it("approves exactly the displayed free booking once and rejects a changed source", async () => {
  const { gate, begin } = start();
  const source = offer();
  gate.bookingOffer = source;
  const result = begin(true);
  const q = gate.question;
  expect(q.bookingOffer).toEqual(source);
  expect(q.bookingOffer).not.toBe(source);
  expect(Object.isFrozen(q.bookingOffer)).toBe(true);
  const answer = (id = source.id) =>
    gate.answer(ASSIGNED_ID, q.nonce, "accept_booking", null, id);
  expect(answer(crypto.randomUUID())).toBe(400);
  source.startsAt = new Date(EPOCH + 90000000).toISOString();
  expect(answer()).toBe(400);
  source.startsAt = q.bookingOffer.startsAt;
  expect(answer()).toBe(200);
  expect(answer()).toBe(409);
  expect(await result).toMatchObject({
    status: "clarify",
    bookingOutput: {
      reason: "OWNER_APPROVED_SYNTHETIC_BOOKING",
      bookingOffer: q.bookingOffer,
    },
  });
});

it("offers a request for official checkout without accepting a paid commitment", async () => {
  const { gate } = start();
  const fixed = offer("checkout");
  gate.bookingOffer = fixed;
  const frames: any[] = [];
  const item = {
    name: clarificationTool.client_side_tool.name,
    call_id: "provider-tool-1",
  };
  const bridge = {
    context: {
      request_id: ASSIGNED_ID,
      answered_at: new Date(EPOCH).toISOString(),
    },
    env: { OWNER_PUSH_DEMO: "synthetic" },
    ownerClarification: gate,
    modelMustRemainSilent: () => false,
    suppressCurrentResponse: () => {},
    silence: { activity: () => {} },
    voice: {
      readyState: 1,
      send: (frame: string) => frames.push(JSON.parse(frame)),
    },
  };
  const work = handleClarificationTool(bridge, item, REASON);
  const q = gate.question;
  const answer = (choice: string, text: string | null = null) =>
    gate.answer(ASSIGNED_ID, q.nonce, choice, text, fixed.id);
  expect(answer("accept_booking")).toBe(400);
  expect(answer("custom", "Carta demo 4111 1111 1111 1111")).toBe(400);
  expect(answer("custom", "CVV: 123")).toBe(400);
  expect(answer("request_checkout")).toBe(200);
  await work;
  const payload = JSON.parse(frames[0].item.output);
  expect(payload).toMatchObject({
    reason: "OWNER_REQUESTED_SYNTHETIC_CHECKOUT",
    bookingOffer: fixed,
  });
  expect(payload.instruction).toContain("Leave the booking unresolved");
});

it("keeps booking choices unavailable outside a trusted synthetic fixture or after expiry", async () => {
  const ordinary = start();
  ordinary.gate.bookingOffer = offer();
  ordinary.begin();
  expect(ordinary.gate.question.bookingOffer).toBeUndefined();
  expect(
    ordinary.gate.answer(
      ASSIGNED_ID,
      ordinary.gate.question.nonce,
      "accept_booking",
      null,
      ordinary.gate.bookingOffer.id,
    ),
  ).toBe(400);
  ordinary.gate.finish("ended");

  const synthetic = start();
  synthetic.gate.bookingOffer = offer();
  const result = synthetic.begin(true);
  vi.setSystemTime(EPOCH + 30000);
  expect(
    synthetic.gate.answer(
      ASSIGNED_ID,
      synthetic.gate.question.nonce,
      "accept_booking",
      null,
      synthetic.gate.bookingOffer.id,
    ),
  ).toBe(410);
  expect(await result).toMatchObject({ status: "expired" });
});

it("extends once from the first keystroke and re-arms expiry even near the original cut-off", async () => {
  const { gate, begin } = start(0, true);
  const result = begin();
  const q = gate.question;
  await vi.advanceTimersByTimeAsync(29000);
  expect(gate.extendForTyping("different-call", q.nonce)).toBe(400);
  expect(gate.extendForTyping(ASSIGNED_ID, "different-nonce")).toBe(400);
  expect(gate.extendForTyping(ASSIGNED_ID, q.nonce)).toBe(200);
  expect(q.typingExtended).toBe(true);
  expect(q.waitRequested).toBe(false);
  expect(q.deadline).toBe(EPOCH + 149000);
  await vi.advanceTimersByTimeAsync(2000);
  expect(gate.pending).toBe(true);
  expect(gate.extendForTyping(ASSIGNED_ID, q.nonce)).toBe(200);
  expect(q.deadline).toBe(EPOCH + 149000);
  await vi.advanceTimersByTimeAsync(118000);
  expect(await result).toMatchObject({ status: "expired" });
  expect(gate.extendForTyping(ASSIGNED_ID, q.nonce)).toBe(410);
});

it("bounds a requested wait by call time, atomically records notice once, and rejects late notices", () => {
  const { gate, begin } = start(240000, true);
  begin();
  const q = gate.question;
  expect(gate.requestWait(ASSIGNED_ID, q.nonce)).toBe(200);
  expect(q.waitRequested).toBe(true);
  expect(q.deadline).toBe(EPOCH + 280000);
  vi.setSystemTime(EPOCH + 278000);
  expect(gate.requestWait(ASSIGNED_ID, q.nonce)).toBe(200);
  expect(q.deadline).toBe(EPOCH + 280000);
  expect(gate.answer(ASSIGNED_ID, q.nonce, "close", null)).toBe(200);
  expect(gate.requestWait(ASSIGNED_ID, q.nonce)).toBe(409);

  const late = start(240000, true);
  late.begin();
  const lateQuestion = late.gate.question;
  vi.setSystemTime(EPOCH + 266000);
  expect(late.gate.extendForTyping(ASSIGNED_ID, lateQuestion.nonce)).toBe(200);
  vi.setSystemTime(EPOCH + 278000);
  expect(late.gate.requestWait(ASSIGNED_ID, lateQuestion.nonce)).toBe(410);
  expect(lateQuestion.waitRequested).toBe(false);
  late.gate.finish("ended");
});

it("keeps the extension disabled outside the staging fixture", () => {
  const { gate, begin } = start();
  begin();
  const q = gate.question;
  expect(gate.extendForTyping(ASSIGNED_ID, q.nonce)).toBe(410);
  expect(gate.requestWait(ASSIGNED_ID, q.nonce)).toBe(410);
  expect(q.deadline).toBe(EPOCH + 30000);
  gate.finish("ended");
});
