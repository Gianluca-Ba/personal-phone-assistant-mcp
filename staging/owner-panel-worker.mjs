// Disposable staging fixture. The only routable surface is the authenticated
// owner page for the configured synthetic IDs. No registration, media or dial.
import { DurableObject } from "cloudflare:workers";
import { routeOwnerPanel } from "../workers/voice/src/owner-panel.mjs";
import { syntheticOwnerCall } from "../scripts/owner-panel-fixture.mjs";
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (
      !env.STAGE_CALL_IDS.split(",").some((id) => path === "/owner/calls/" + id)
    )
      return new Response(null, { status: 404 });
    return (
      (await routeOwnerPanel(request, env)) ??
      new Response(null, { status: 404 })
    );
  },
};
export class SyntheticCall extends DurableObject {
  async fetch(request) {
    const id = new URL(request.url).pathname.slice("/owner/calls/".length);
    this.stage ??= syntheticOwnerCall(
      this.env.OWNER_PANEL_ORIGIN,
      this.env.OWNER_PANEL_SECRET,
      id,
    );
    const stage = await this.stage;
    const b = stage.fixture.b;
    b.now = () => Date.now();
    b.ownerClarification.now = b.now;
    const response = await stage.serve(request);
    if (!this.started && response.ok && request.method === "GET") {
      this.started = true;
      this.ctx.waitUntil(
        stage
          .tool()
          .then(() => stage.acknowledgeToolOutput())
          .then(() => {
            this.result =
              b.ownerClarification.question?.status ?? "unavailable";
            this.returnedToVoice = b.voice.frames.some(
              (f) => f.item?.type === "function_call_output",
            );
          }),
      );
    }
    const out = new Response(response.body, response);
    out.headers.set(
      "X-Synthetic-Call-Matched",
      String(id === b.context.request_id),
    );
    if (response.ok && this.result) {
      out.headers.set("X-Synthetic-Owner-Choice", this.result);
      out.headers.set("X-Synthetic-Tool-Output", String(this.returnedToVoice));
    }
    return out;
  }
}
