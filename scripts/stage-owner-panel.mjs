// Local rehearsal only. Carrier, Realtime, transcription, storage and time in
// the fixture are simulated. The HTTP panel and the Voice tool dispatch are real.
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createOfflineVoiceFixture } from "./offline-voice-fixture.mjs";
import { VoiceBridge } from "../workers/voice/src/bridge.mjs";
import worker, { VoiceSession } from "../workers/voice/src/index.mjs";
import { clarificationTool } from "../workers/voice/src/owner-clarification.mjs";

export async function syntheticOwnerCall(origin, secret) {
  class StagingBridge extends VoiceBridge {
    constructor(storage, env, deps) {
      super(
        storage,
        {
          ...env,
          OWNER_CLARIFICATION_MODE: "staging",
          OWNER_PANEL_ORIGIN: origin,
          OWNER_PANEL_SECRET: secret,
        },
        deps,
      );
    }
  }
  const fixture = await createOfflineVoiceFixture({
    Bridge: StagingBridge,
    destination: "+12025550106",
    instructions: "Ask the price of a synthetic service. Do not book.",
  });
  const bridge = fixture.b,
    env = bridge.env;
  const requestId = bridge.context.request_id;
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
    occurred_at: new Date(fixture.now()).toISOString(),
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
  return {
    fixture,
    env,
    tool,
    url: origin + "/owner/calls/" + requestId,
    serve: (request) => worker.fetch(request, env),
  };
}

async function demo() {
  const secret = process.env.OWNER_PANEL_SECRET;
  if (!secret || secret.length < 32)
    throw new Error(
      "Imposta OWNER_PANEL_SECRET con un valore di prova di almeno 32 caratteri.",
    );
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const stage = await syntheticOwnerCall(origin, secret);
  stage.fixture.b.ownerClarification.now = () => Date.now();
  stage.fixture.b.now = () => Date.now();
  let asked = false;
  server.on("request", async (req, res) => {
    try {
      const options = { method: req.method, headers: req.headers };
      if (req.method === "POST") {
        const parts = [];
        let size = 0;
        for await (const part of req) {
          size += part.length;
          if (size > 256) {
            res.writeHead(413).end();
            return;
          }
          parts.push(part);
        }
        options.body = Buffer.concat(parts);
      }
      const request = new Request(origin + req.url, options);
      const out = await stage.serve(request);
      // Show the simulated incoming question on first authenticated view.
      if (
        request.url === stage.url &&
        request.method === "GET" &&
        out.status === 200 &&
        !asked
      ) {
        asked = true;
        void stage
          .tool()
          .then(() =>
            console.log(
              "Risultato della prova:",
              stage.fixture.b.ownerClarification.question?.status,
            ),
          );
      }
      res.writeHead(out.status, Object.fromEntries(out.headers));
      res.end(await out.text());
    } catch {
      res.writeHead(500).end("Errore nella simulazione.");
    }
  });
  console.log(
    "Apri il pannello in un browser:",
    stage.url,
    "\nUtente: owner. Password: valore locale di OWNER_PANEL_SECRET.",
  );
  process.once("SIGINT", () => {
    void stage.fixture.cleanup();
    server.close();
  });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  await demo();
