const FRESH_ANSWER_MS = 30000;
const OFFER_ANSWER_WINDOW_MS = 1000;
const monthLengths = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const askAboutAlternative =
  /^(?:chiedi la mia conferma prima di accettare un orario alternativo|ask me before accepting an alternative appointment time|別の日時を承諾する前に私に確認してください)[.!。]?$/iu;

export const ownerAutonomyInstructions =
  "Handle routine questions yourself within the original task. Ask the recipient directly about price, availability or unclear wording and use the owner's stated preferences. When the approved task explicitly requires confirmation for a concrete new appointment offered by the recipient, silently call ask_owner_for_clarification once with reason alternative_offered and wait for its result. If no decision is available, leave that option open and report it. Never infer authorization to book, pay, or disclose data.";

export const continueWithoutOwner = Object.freeze({
  ok: false,
  reason: "CONTINUE_WITHIN_APPROVED_TASK",
  instruction:
    "Ask one short question of the recipient if a relevant detail is unclear. Continue only where the approved task permits it. Report an unresolved choice without accepting it or asking the owner again for this detail.",
});

function completeSlot(slot) {
  if (
    !slot ||
    ![slot.month, slot.day, slot.hour, slot.minute].every(Number.isInteger)
  )
    return false;
  return (
    slot.month >= 1 &&
    slot.month <= 12 &&
    slot.day >= 1 &&
    slot.day <= monthLengths[slot.month - 1] &&
    slot.hour >= 0 &&
    slot.hour <= 23 &&
    slot.minute >= 0 &&
    slot.minute <= 59
  );
}

export function ownerDecisionNeeded(bridge, reason) {
  const context = bridge.context;
  const controller = bridge.controller;
  if (
    reason !== "alternative_offered" ||
    !context?.dialogue_candidate_observed ||
    typeof context.instructions !== "string" ||
    !context.instructions
      .split("\n")
      .some((line) => askAboutAlternative.test(line.trim())) ||
    !completeSlot(context.appointment_offer) ||
    context.failure ||
    context.terminal_at ||
    context.close_dispatched ||
    context.ivr_progress?.state === "awaiting_transition" ||
    bridge.ended ||
    bridge.failing ||
    bridge.streamingStopped ||
    !controller ||
    controller.hold ||
    controller.holdExpired ||
    controller.menu?.isIvr ||
    controller.recipientTerminal ||
    controller.closing ||
    controller.speaking
  )
    return false;
  const now = bridge.now();
  const answer = context.latest_played_task_request?.recipient_answer_at;
  const offer = context.appointment_offer_at;
  return (
    Number.isFinite(now) &&
    Number.isFinite(answer) &&
    answer > 0 &&
    Number.isFinite(offer) &&
    offer > 0 &&
    answer <= now &&
    offer <= now &&
    now - answer <= FRESH_ANSWER_MS &&
    now - offer <= FRESH_ANSWER_MS &&
    Math.abs(offer - answer) <= OFFER_ANSWER_WINDOW_MS
  );
}
