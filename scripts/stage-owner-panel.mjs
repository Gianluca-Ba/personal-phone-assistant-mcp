// Local rehearsal only. Carrier, Realtime, transcription, storage and time in
// the fixture are simulated. The HTTP panel and the Voice tool dispatch are real.
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { OWNER_PANEL_FORM_MAX_BYTES } from "../workers/voice/src/owner-panel.mjs";
import { syntheticOwnerCall } from "./owner-panel-fixture.mjs";
export { syntheticOwnerCall };

async function demo() {
  const secret = process.env.OWNER_PANEL_SECRET;
  if (!secret || secret.length < 32)
    throw new Error(
      "Imposta OWNER_PANEL_SECRET con un valore di prova di almeno 32 caratteri.",
    );
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const stage = await syntheticOwnerCall(origin, secret, undefined, {
    realtime: true,
  });
  let asked = false;
  server.on("request", async (req, res) => {
    try {
      const options = { method: req.method, headers: req.headers };
      if (req.method === "POST") {
        const parts = [];
        let size = 0;
        for await (const part of req) {
          size += part.length;
          if (size > OWNER_PANEL_FORM_MAX_BYTES) {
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
          .then(() => stage.acknowledgeToolOutput())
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
