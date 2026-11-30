// All provider transports and call data in this module are synthetic.
import { createOfflineVoiceFixture } from "./offline-voice-fixture.mjs";
import { VoiceBridge } from "../workers/voice/src/bridge.mjs";
import worker, { VoiceSession } from "../workers/voice/src/index.mjs";
import { clarificationTool } from "../workers/voice/src/owner-clarification.mjs";

export async function syntheticOwnerCall(
  origin,
  secret,
  requestId = crypto.randomUUID(),
  { realtime = false, booking = null } = {},
) {
  const started = performance.now();
  const wallStart = realtime ? Date.now() : 0;
  class StagingBridge extends VoiceBridge {
    constructor(storage, env, deps) {
      // The live rehearsal must share an absolute expiry with the panel and
      // notification service. Manual fixtures keep their original fake date.
      const epochOffset = realtime ? wallStart - deps.now() : 0;
      super(
        storage,
        {
          ...env,
          OWNER_CLARIFICATION_MODE: "staging",
          OWNER_PANEL_ORIGIN: origin,
          OWNER_PANEL_SECRET: secret,
        },
        {
          ...deps,
          now: realtime
            ? () =>
                deps.now() +
                epochOffset +
                Math.floor(performance.now() - started)
            : deps.now,
        },
      );
    }
  }
  const fixture = await createOfflineVoiceFixture({
    Bridge: StagingBridge,
    requestId,
    destination: "+12025550106",
    instructions: booking
      ? "This is a simulation. Ask about the specific synthetic offer. The owner may authorize requesting a free reservation for that exact offer. If payment is required, ask for the official payment method and leave the reservation pending."
      : "Ask the price of a synthetic service. Do not book.",
  });
  const bridge = fixture.b,
    env = bridge.env;
  const session = new VoiceSession({ storage: bridge.storage }, env);
  session.bridge = bridge;
  env.VOICE_SESSIONS = {
    idFromName: (name) => name,
    get: (id) => ({
      fetch: (request) =>
        id === requestId
          ? session.fetch(request)
          : new Response(null, { status: 404 }),
    }),
  };
  await bridge.onWebhook({
    id: crypto.randomUUID(),
    event_type: "call.answered",
    occurred_at: new Date(bridge.now()).toISOString(),
    payload: {
      connection_id: env.VOICE_APP_ID,
      call_control_id: bridge.context.call_id,
      client_state: Buffer.from(
        JSON.stringify({ request_id: requestId, nonce: bridge.context.nonce }),
      ).toString("base64"),
    },
  });
  await fixture.recipient("もしもし、ご用件をどうぞ。");
  function tool(
    name = clarificationTool.client_side_tool.name,
    args = { reason: "price_unclear" },
    callId = crypto.randomUUID(),
  ) {
    return bridge.onVoice({
      type: "conversation.item.created",
      item: {
        type: "function_call",
        name,
        arguments: JSON.stringify(args),
        call_id: callId,
      },
    });
  }
  const recipient = { notices: [] };
  return {
    fixture: { ...fixture, now: bridge.now },
    env,
    tool,
    recipient,
    tellSimulatedRecipient(notice) {
      recipient.notices.push(notice);
    },
    async acknowledgeToolOutput() {
      const gate = bridge.ownerClarification;
      if (
        gate.question?.status === "delivering" &&
        bridge.voice.frames.some(
          (frame) =>
            frame.item?.type === "function_call_output" &&
            frame.item.call_id === gate.toolCallId,
        )
      )
        await bridge.onVoice({
          type: "response.tool_call.completed",
          tool_call: { id: gate.toolCallId },
          status: "success",
        });
    },
    url: origin + "/owner/calls/" + requestId,
    serve: (request) => worker.fetch(request, env),
  };
}
