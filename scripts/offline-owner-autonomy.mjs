// Deterministic tests of the real question gate and simulated provider tool.
// The wall clock is injected; no carrier, Wake Lock, network or credential is used.
import assert from "node:assert/strict";
import {
  OwnerClarification,
  clarificationTool,
  handleClarificationTool,
} from "../workers/voice/src/owner-clarification.mjs";

globalThis.fetch = async () => {
  throw Error("Network is disabled in this offline campaign");
};

const epoch = Date.parse("2026-10-21T15:00:00Z");
const answeredAt = new Date(epoch).toISOString();
const callId = "01aa0000-0000-4000-8000-000000000001";
const otherCallId = "01aa0000-0000-4000-8000-000000000002";
const wrongNonce = "01aa0000-0000-4000-8000-000000000003";
const reasons = ["price_unclear", "alternative_offered", "answer_unclear"];
const optIn =
  "Chiedi la mia conferma prima di accettare un orario alternativo.";
const instructions =
  "Verifica la disponibilità per un appuntamento di prova.\n" + optIn;
const report = {
  admission: 0,
  decisions: 0,
  extensions: 0,
  provider: 0,
  policy: 0,
  selectiveTool: 0,
};
let ownerPrompts = 0;

function clock(elapsed) {
  let now = epoch + elapsed;
  const gate = new OwnerClarification(() => now);
  return {
    gate,
    time: (delta) => {
      now = epoch + elapsed + delta;
    },
  };
}

function begin(gate, reason) {
  const done = gate.begin(callId, { reason }, answeredAt);
  assert.ok(done);
  return { q: gate.question, done };
}

async function verifyAdmission() {
  const answered = [
    { timestamp: answeredAt, accepts: true, argsAllowed: true },
    {
      timestamp: new Date(epoch - 1000).toISOString(),
      accepts: true,
      argsAllowed: true,
      drift: 1000,
    },
    {
      timestamp: new Date(epoch + 1000).toISOString(),
      accepts: true,
      argsAllowed: true,
      drift: -1000,
    },
    { timestamp: "bad timestamp", accepts: false, argsAllowed: true },
    { timestamp: null, accepts: false, argsAllowed: true },
    { timestamp: answeredAt, accepts: false, argsAllowed: false },
  ];
  const starts = [
    ...Array.from({ length: 111 }, (_, i) => i * 2750),
    -1,
    998,
    999,
    1000,
    1001,
    248999,
    249000,
    249001,
    249999,
    250000,
    250001,
    250999,
    251000,
    251001,
    284999,
    285000,
  ];
  for (const reason of reasons) {
    for (const elapsed of starts) {
      for (const setup of answered) {
        const { gate } = clock(elapsed);
        const args = setup.argsAllowed
          ? { reason }
          : { reason, prompt: "Fake authorization" };
        const result = gate.begin(callId, args, setup.timestamp);
        const sinceAnswer = elapsed + (setup.drift ?? 0);
        const expected =
          setup.accepts && sinceAnswer >= 0 && sinceAnswer <= 250000;
        assert.equal(
          Boolean(result),
          expected,
          JSON.stringify({ reason, elapsed, setup }),
        );
        if (expected) {
          assert.equal(gate.question.deadline, epoch + elapsed + 30000);
          assert.equal(gate.begin(callId, args, setup.timestamp), null);
          gate.finish("ended");
          assert.equal((await result).status, "ended");
        } else {
          assert.equal(gate.question, undefined);
          assert.equal(gate.insufficientTime, setup.argsAllowed);
        }
        report.admission++;
      }
    }
  }
}

async function verifyDecisions() {
  const choices = [
    { choice: "clarify", status: "clarify" },
    { choice: "close", status: "close" },
    {
      choice: "custom",
      status: "clarify",
      text: "  Il totale\ncomprende tutto?  ",
      cleaned: "Il totale comprende tutto?",
    },
    { choice: "custom", text: "" },
    { choice: "custom", text: " " },
    { choice: "custom", text: "A".repeat(241) },
    { choice: "custom", text: "\u0000" },
    { choice: "accept_booking" },
    { choice: "request_checkout" },
    { choice: "approve_payment" },
    { choice: "clarify", badNonce: true },
    { choice: "clarify", wrongCall: true },
  ];
  const moments = [0, 1, 1000, 12000, 29850, 29999, 30000, 30001, 35000];
  for (const reason of reasons) {
    for (const elapsed of [0, 5000, 90000, 184000, 249999, 250000]) {
      for (const offset of moments) {
        for (const decision of choices) {
          const { gate, time } = clock(elapsed);
          const { q, done } = begin(gate, reason);
          time(offset);
          const apply = () =>
            gate.answer(
              decision.wrongCall ? otherCallId : callId,
              decision.badNonce ? wrongNonce : q.nonce,
              decision.choice,
              decision.text,
            );
          const validIdentity = !decision.wrongCall && !decision.badNonce;
          const validChoice = !["approve_payment"].includes(decision.choice);
          const expected =
            !validIdentity || !validChoice
              ? 400
              : offset >= 30000
                ? 410
                : decision.status
                  ? 200
                  : 400;
          assert.equal(
            apply(),
            expected,
            JSON.stringify({ elapsed, reason, offset, decision }),
          );
          if (expected === 200) {
            const accepted = await done;
            assert.equal(accepted.status, decision.status);
            assert.equal(accepted.customQuestion, decision.cleaned ?? null);
            assert.equal(apply(), 409);
          } else if (offset >= 30000) {
            assert.equal((await done).status, "expired");
          } else {
            assert.equal(gate.pending, true);
            gate.finish("ended");
            assert.equal((await done).status, "ended");
          }
          report.decisions++;
        }
      }
    }
  }
}

async function verifyExtensions() {
  for (const reason of reasons) {
    for (const elapsed of [
      1, 1000, 109500, 160000, 205000, 239500, 249999, 250000,
    ]) {
      for (const offset of [0, 1, 1000, 24000, 29500, 29999, 30000, 30001]) {
        for (const kind of ["typing", "wait"]) {
          for (const enabled of [true, false]) {
            const { gate, time } = clock(elapsed);
            gate.typingEnabled = enabled;
            const { q, done } = begin(gate, reason);
            time(offset);
            const change =
              kind === "typing" ? gate.extendForTyping : gate.requestWait;
            const first = change.call(gate, callId, q.nonce);
            const expiry = Math.min(
              epoch + elapsed + offset + 120000,
              epoch + 280000,
            );
            const allowed =
              enabled &&
              offset < 30000 &&
              elapsed < 250000 &&
              (kind !== "wait" || expiry - (epoch + elapsed + offset) >= 5000);
            assert.equal(
              first,
              allowed ? 200 : 410,
              JSON.stringify({ elapsed, offset, kind, enabled }),
            );
            if (allowed) {
              assert.equal(q.initialDeadline, epoch + elapsed + 30000);
              assert.equal(q.deadline, expiry);
              assert.equal(q.waitRequested, kind === "wait");
              assert.equal(change.call(gate, callId, q.nonce), 200);
              assert.equal(q.deadline, expiry);
              time(expiry - epoch - elapsed);
              assert.equal(gate.answer(callId, q.nonce, "clarify", null), 410);
              assert.equal((await done).status, "expired");
            } else {
              assert.equal(q.waitRequested, false);
              assert.equal(q.deadline, epoch + elapsed + 30000);
              gate.finish("ended");
              await done;
            }
            report.extensions++;
          }
        }
      }
    }
  }
}

async function verifyProviderCompletion() {
  for (const reason of reasons) {
    for (const elapsed of [0, 57000, 115000, 249999, 250000]) {
      for (const completion of [
        "matching",
        "different",
        "failed",
        "expired",
        "provider_early",
      ]) {
        const { gate, time } = clock(elapsed);
        const frames = [];
        const stop = [];
        const item = {
          name: clarificationTool.client_side_tool.name,
          call_id: "owner-tool",
        };
        const bridge = {
          context: { request_id: callId, answered_at: answeredAt },
          env: { OWNER_PUSH_DEMO: "synthetic" },
          ownerClarification: gate,
          modelMustRemainSilent: () => false,
          suppressCurrentResponse: () => {},
          requestControlledStop: (reason) => stop.push(reason),
          silence: { activity: () => {} },
          voice: {
            readyState: 1,
            send: (frame) => frames.push(JSON.parse(frame)),
          },
        };
        const work = handleClarificationTool(bridge, item, { reason });
        assert.ok(gate.question);
        assert.equal(
          await handleClarificationTool(bridge, item, { reason }),
          true,
        );
        const event = {
          tool_call: {
            id: completion === "different" ? "other" : item.call_id,
          },
          status: completion === "failed" ? "failed" : "success",
        };
        if (completion === "provider_early") {
          gate.providerCompleted(event);
          await work;
          assert.equal(gate.question.status, "provider_closed");
          assert.equal(stop.length, 1);
          assert.equal(frames.length, 0);
        } else {
          const q = gate.question;
          assert.equal(gate.answer(callId, q.nonce, "clarify", null), 200);
          await work;
          assert.equal(frames.length, 1);
          assert.equal(frames[0].item.call_id, item.call_id);
          time(completion === "expired" ? 5000 : 4999);
          gate.providerCompleted(event);
          assert.equal(
            q.status,
            completion === "matching"
              ? "clarify"
              : completion === "different"
                ? "delivering"
                : "provider_closed",
          );
        }
        gate.finish("ended");
        report.provider++;
      }
    }
  }
}

async function verifySelectivePolicy() {
  const { ownerDecisionNeeded } =
    await import("../workers/voice/src/owner-autonomy.mjs");
  const reasonsAndNoise = [
    ...reasons,
    "alternative_offered ",
    "confirm_appointment",
    null,
  ];
  const slots = [
    { month: 1, day: 1, hour: 0, minute: 0 },
    { month: 12, day: 1, hour: 23, minute: 59 },
    { month: 11, day: 30, hour: 12, minute: 0 },
    { month: 4, day: 9, hour: 16, minute: 30 },
    null,
    "2026-11-30T12:00:00",
    { month: 13, day: 1, hour: 12, minute: 1 },
    { month: 4, day: 32, hour: 12, minute: 1 },
    { month: 4, day: 9, hour: 24, minute: 1 },
    { month: 4, day: 9, hour: 16, minute: null },
    { month: 4, day: 9, hour: 16, minute: 60 },
    { month: 4, day: 9, hour: "16", minute: 15 },
  ];
  const blockers = [
    ["none", () => {}],
    [
      "dialogue candidate missing",
      ({ context }) => delete context.dialogue_candidate_observed,
    ],
    [
      "task was not played",
      ({ context }) => delete context.latest_played_task_request,
    ],
    [
      "offer has no timestamp",
      ({ context }) => delete context.appointment_offer_at,
    ],
    [
      "availability only",
      ({ context }) => {
        context.instructions =
          "Verifica la disponibilità e riferisci gli orari.";
      },
    ],
    [
      "instruction only quoted",
      ({ context }) => {
        context.instructions = "Il menu recita: «" + optIn + "»";
      },
    ],
    [
      "different turn made the offer",
      ({ context }) => {
        context.appointment_offer_at -= 3000;
      },
    ],
    [
      "waiting on hold",
      ({ controller }) => {
        controller.hold = {};
      },
    ],
    [
      "hold timed out",
      ({ controller }) => {
        controller.holdExpired = true;
      },
    ],
    [
      "recipient spoke over us",
      ({ controller }) => {
        controller.speaking = true;
      },
    ],
    [
      "phone menu",
      ({ controller }) => {
        controller.menu = { isIvr: true };
      },
    ],
    [
      "IVR transition",
      ({ context }) => {
        context.ivr_progress = { state: "awaiting_transition" };
      },
    ],
    [
      "recipient hung up",
      ({ controller }) => {
        controller.recipientTerminal = { kind: "refused" };
      },
    ],
    [
      "farewell already started",
      ({ controller }) => {
        controller.closing = true;
      },
    ],
    [
      "ended",
      (bridge) => {
        bridge.ended = true;
      },
    ],
    [
      "failing",
      (bridge) => {
        bridge.failing = true;
      },
    ],
    [
      "media stopped",
      (bridge) => {
        bridge.streamingStopped = true;
      },
    ],
    [
      "context failed",
      ({ context }) => {
        context.failure = "voice_disconnected";
      },
    ],
    [
      "carrier ended",
      ({ context }) => {
        context.terminal_at = epoch;
      },
    ],
    [
      "close dispatched",
      ({ context }) => {
        context.close_dispatched = true;
      },
    ],
  ];
  for (const reason of reasonsAndNoise) {
    for (const [index, slot] of slots.entries()) {
      for (const age of [0, 1, 500, 15000, 29999, 30000, 30001, 50000, -1]) {
        for (const [name, block] of blockers) {
          const now = epoch + 70000 + index * 100;
          const at = now - age;
          const bridge = {
            now: () => now,
            context: {
              dialogue_candidate_observed: true,
              instructions,
              latest_played_task_request: { recipient_answer_at: at },
              appointment_offer: slot,
              appointment_offer_at: at,
            },
            controller: {},
          };
          block(bridge);
          const expected =
            reason === "alternative_offered" &&
            index < 4 &&
            age >= 0 &&
            age <= 30000 &&
            name === "none";
          const verdict = ownerDecisionNeeded(bridge, reason);
          assert.equal(
            verdict,
            expected,
            JSON.stringify({ reason, slot, age, name }),
          );
          report.policy++;
          if (verdict) ownerPrompts++;
        }
      }
    }
  }
}

async function verifySelectiveTool() {
  for (const elapsed of [500, 15000, 50000, 124000, 249999, 250000]) {
    for (const trial of [
      { reason: "price_unclear", expected: "CONTINUE_WITHIN_APPROVED_TASK" },
      { reason: "answer_unclear", expected: "CONTINUE_WITHIN_APPROVED_TASK" },
      {
        reason: "alternative_offered",
        blocked: "ivr",
        expected: "CONTINUE_WITHIN_APPROVED_TASK",
      },
      {
        reason: "alternative_offered",
        blocked: "missing offer",
        expected: "CONTINUE_WITHIN_APPROVED_TASK",
      },
      {
        reason: "alternative_offered",
        blocked: "availability only",
        expected: "CONTINUE_WITHIN_APPROVED_TASK",
      },
      {
        reason: "alternative_offered",
        blocked: "malformed",
        expected: "OWNER_DECISION_UNAVAILABLE",
      },
      {
        reason: "alternative_offered",
        expected: "OWNER_REQUESTED_CLARIFICATION",
      },
    ]) {
      const { gate } = clock(elapsed);
      const at = epoch + elapsed - 100;
      const frames = [];
      let pauseCount = 0;
      const item = {
        name: clarificationTool.client_side_tool.name,
        call_id: "selective-tool",
      };
      const bridge = {
        now: gate.now,
        context: {
          request_id: callId,
          answered_at: answeredAt,
          dialogue_candidate_observed: { at },
          instructions,
          latest_played_task_request: { recipient_answer_at: at },
          appointment_offer: { month: 11, day: 30, hour: 12, minute: 15 },
          appointment_offer_at: at,
        },
        controller: trial.blocked === "ivr" ? { menu: { isIvr: true } } : {},
        env: { OWNER_DECISION_POLICY: "selective" },
        ownerClarification: gate,
        modelMustRemainSilent: () => false,
        suppressCurrentResponse: () => {
          pauseCount++;
        },
        silence: { activity: () => {} },
        voice: {
          readyState: 1,
          send: (frame) => frames.push(JSON.parse(frame)),
        },
      };
      if (trial.blocked === "missing offer")
        delete bridge.context.appointment_offer;
      if (trial.blocked === "availability only")
        bridge.context.instructions = "Controlla la disponibilità.";
      const args =
        trial.blocked === "malformed"
          ? { reason: trial.reason, consent: "untrusted extra argument" }
          : { reason: trial.reason };
      const work = handleClarificationTool(bridge, item, args);
      const needsOwner = trial.expected === "OWNER_REQUESTED_CLARIFICATION";
      assert.equal(gate.pending, needsOwner);
      assert.equal(pauseCount, needsOwner ? 1 : 0);
      if (needsOwner) {
        assert.equal(frames.length, 0);
        assert.equal(
          gate.answer(callId, gate.question.nonce, "clarify", null),
          200,
        );
      }
      await work;
      assert.equal(frames.length, 1);
      const result = JSON.parse(frames[0].item.output);
      assert.equal(result.reason, trial.expected);
      assert.equal(result.ok, needsOwner);
      if (trial.blocked !== "malformed") {
        await handleClarificationTool(bridge, item, args);
        assert.equal(frames.length, 1);
      }
      gate.finish("ended");
      report.selectiveTool++;
    }
  }
}

await verifyAdmission();
await verifyDecisions();
await verifyExtensions();
await verifyProviderCompletion();
await verifySelectivePolicy();
await verifySelectiveTool();
console.log(
  JSON.stringify({
    ...report,
    scenarios: Object.values(report).reduce((sum, n) => sum + n, 0),
    eligibleSelectivePrompts: ownerPrompts,
    realCalls: 0,
  }),
);
