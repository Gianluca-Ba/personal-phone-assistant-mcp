// Staging owner choices can narrow an approved task but never grant more authority.
const questions = Object.freeze({
  price_unclear: [
    "Il costo non è chiaro.",
    "Chiedi il totale senza accettare il prezzo",
    "Ask the recipient for the total price. Do not agree to any price or fee.",
  ],
  alternative_offered: [
    "È stata proposta un’alternativa.",
    "Chiedi dettagli senza accettare l’alternativa",
    "Ask what the offered alternative involves. Do not accept it.",
  ],
  answer_unclear: [
    "La risposta dell’interlocutore è ambigua.",
    "Chiedi di chiarire la risposta",
    "Ask the recipient to clarify their last answer.",
  ],
});
export const clarificationTool = {
  type: "client_side_tool",
  // Telnyx persists this on the outer tool. Its default expires while the
  // owner is reading the panel. Leave time to deliver the choice at 30 s.
  timeout_ms: 35000,
  client_side_tool: {
    name: "ask_owner_for_clarification",
    description:
      "Ask the signed-in owner whether to clarify an ambiguity within the approved task or finish unresolved. Use once, silently; wait for the result. Do not include personal data or transcript.",
    parameters: {
      type: "object",
      properties: { reason: { type: "string", enum: Object.keys(questions) } },
      required: ["reason"],
      additionalProperties: false,
    },
  },
};
export const clarificationInstructions =
  "If a price, proposed alternative, or answer is genuinely unclear, silently call ask_owner_for_clarification once with its reason. Wait for the owner's choice. Never change the approved task, accept a new obligation or invent consent.";
export function ownerPanelEnabled(env) {
  const secret = env.OWNER_PANEL_SECRET;
  return (
    env.OWNER_CLARIFICATION_MODE === "staging" &&
    typeof env.OWNER_PANEL_ORIGIN === "string" &&
    typeof secret === "string" &&
    secret.length >= 32 &&
    ![
      env.VOICE_CONTROL_API_SECRET,
      env.TELNYX_API_KEY,
      env.OWNER_LOGIN_SECRET,
    ].includes(secret)
  );
}

export class OwnerClarification {
  constructor(now) {
    this.now = now;
    this.toolCallId = null;
    this.outputSent = false;
  }
  get pending() {
    return this.question?.status === "waiting";
  }
  get stopping() {
    return ["close", "expired", "provider_closed"].includes(
      this.question?.status,
    );
  }
  get locked() {
    return (
      this.pending || this.stopping || this.question?.status === "delivering"
    );
  }
  get stopReason() {
    if (this.question?.status === "provider_closed")
      return "owner_tool_unavailable";
    if (this.question?.status === "expired") return "owner_decision_expired";
    return "owner_requested_close";
  }
  providerCompleted(frame) {
    if (!this.question || frame.tool_call?.id !== this.toolCallId) return;
    if (this.pending) {
      // Telnyx can emit "success" even when its own wait timed out. No
      // owner decision has been sent yet, so this completion is unusable.
      this.finish("provider_closed");
    } else if (this.question.status === "delivering") {
      this.question.status =
        this.outputSent && frame.status === "success"
          ? "clarify"
          : "provider_closed";
    }
  }
  expire() {
    if (this.pending && this.now() >= this.question.deadline)
      this.finish("expired");
    if (
      this.question?.status === "delivering" &&
      this.now() >= this.question.ackDeadline
    )
      this.question.status = "provider_closed";
  }
  begin(callId, args) {
    if (
      this.question ||
      !args ||
      typeof args.reason !== "string" ||
      Object.keys(args).length !== 1 ||
      !Object.hasOwn(questions, args.reason)
    )
      return null;
    const [title, clarifyLabel, instruction] = questions[args.reason];
    this.question = {
      callId,
      nonce: crypto.randomUUID(),
      deadline: this.now() + 30000,
      status: "waiting",
      title,
      clarifyLabel,
      instruction,
    };
    return new Promise((resolve) => {
      this.resume = resolve;
      this.timer = setTimeout(() => this.finish("expired"), 30000);
    });
  }
  finish(status) {
    if (!this.pending) return;
    this.question.status = status === "clarify" ? "delivering" : status;
    if (status === "clarify") this.question.ackDeadline = this.now() + 5000;
    clearTimeout(this.timer);
    this.resume(status);
    this.resume = null;
  }
  answer(callId, nonce, choice) {
    this.expire();
    const q = this.question;
    if (
      !q ||
      q.callId !== callId ||
      q.nonce !== nonce ||
      !["clarify", "close"].includes(choice)
    )
      return 400;
    if (!this.pending)
      return ["expired", "provider_closed"].includes(q.status) ? 410 : 409;
    this.finish(choice);
    return 200;
  }
}
export async function handleClarificationTool(bridge, item, args) {
  const gate = bridge.ownerClarification;
  const isQuestion = item.name === clarificationTool.client_side_tool.name;
  if (!gate || (!isQuestion && !gate.locked)) return false;

  // The same function call can be replayed by the provider. Only its original
  // waiter may produce a response; later commands cannot supersede the owner.
  if (gate.toolCallId === item.call_id) return true;
  let output = { ok: false, reason: "OWNER_DECISION_UNAVAILABLE" };
  if (
    isQuestion &&
    bridge.context?.answered_at &&
    !bridge.context?.failure &&
    !bridge.modelMustRemainSilent() &&
    !bridge.ended &&
    !bridge.failing &&
    !bridge.controller?.closing &&
    bridge.context?.request_id
  ) {
    const result = gate.begin(bridge.context.request_id, args);
    if (result) {
      gate.toolCallId = item.call_id;
      bridge.suppressCurrentResponse("owner_clarification");
      const decision = await result;
      if (
        bridge.ended ||
        bridge.failing ||
        decision === "ended" ||
        bridge.context.terminal_at ||
        bridge.context.close_dispatched ||
        bridge.controller?.recipientTerminal
      )
        return true;
      if (decision === "clarify") {
        bridge.silence.activity();
        output = {
          ok: true,
          reason: "OWNER_REQUESTED_CLARIFICATION",
          instruction: gate.question.instruction,
        };
      } else {
        bridge.requestControlledStop(gate.stopReason);
        if (decision === "provider_closed") return true;
      }
    }
  }
  if (bridge.voice?.readyState === 1) {
    if (output.ok) {
      if (gate.question.status !== "delivering") return true;
      gate.outputSent = true;
    }
    bridge.voice.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: item.call_id,
          output: JSON.stringify(output),
        },
      }),
    );
  }
  return true;
}
