// Only a pending question in the isolated owner panel can schedule a notification.
export function ownerPushPending(bridge, requestId, decisionId) {
  const gate = bridge.ownerClarification;
  gate?.expire();
  return !!(
    gate?.pending &&
    !gate.ended &&
    !bridge.ended &&
    !bridge.failing &&
    !bridge.streamingStopped &&
    bridge.voice?.readyState === 1 &&
    !bridge.controller?.recipientTerminal &&
    !bridge.context?.failure &&
    !bridge.context?.terminal_at &&
    !bridge.context?.close_dispatched &&
    bridge.context?.request_id === requestId &&
    typeof decisionId === "string" &&
    decisionId === gate.question.pushId
  );
}

export function queueOwnerPush(bridge) {
  const env = bridge.env;
  if (
    env?.OWNER_CLARIFICATION_MODE !== "staging" ||
    env.OWNER_PUSH_MODE !== "staging" ||
    !env.OWNER_PUSH_REGISTRY ||
    !bridge.ownerClarification?.pending
  )
    return;
  const question = bridge.ownerClarification.question;
  const requestId = bridge.context.request_id;
  // Separate from both the owner form nonce and the provider tool call ID.
  const decisionId = (question.pushId = crypto.randomUUID());
  bridge.background(
    Promise.resolve()
      .then(async () => {
        if (!ownerPushPending(bridge, requestId, decisionId)) return;
        const registry = env.OWNER_PUSH_REGISTRY.get(
          env.OWNER_PUSH_REGISTRY.idFromName("owner-push:primary"),
        );
        const r = await registry.fetch("https://owner-push.internal/notify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            requestId,
            decisionId,
            expiresAt: question.deadline,
          }),
          signal: AbortSignal.timeout(3500),
        });
        await r.body?.cancel();
      })
      .catch(() => {}),
  );
}
