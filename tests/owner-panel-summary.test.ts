import { expect, it } from "vitest";

const { syntheticOwnerCall } = await import(
  new URL("../scripts/owner-panel-fixture.mjs", import.meta.url).href
);

it("shows a bounded, authenticated simulated call summary before and after the choice", async () => {
  const origin = "https://voice-staging.example";
  const password = crypto.randomUUID();
  const stage = await syntheticOwnerCall(origin, password);
  stage.env.OWNER_STAGE_MONITOR = "enabled";
  stage.env.OWNER_PUSH_DEMO = "synthetic";
  stage.fixture.b.context.owner_demo_summary = {
    goal: "Verificare la disponibilità di <Studio Esempio>.",
    exchanges: [
      { speaker: "assistente", summary: "Ha chiesto un orario." },
      { speaker: "interlocutore", summary: "Ha proposto le 14:30." },
      { speaker: "sconosciuto", summary: "Riga con fonte sconosciuta." },
      { speaker: "proprietario", summary: "Ha chiesto una risposta." },
      { speaker: "interlocutore", summary: "A".repeat(241) },
      { speaker: "assistente", summary: "Ha chiesto il totale." },
      { speaker: "interlocutore", summary: "Riga oltre il limite." },
    ],
    pending: "Attende una scelta del proprietario.",
  };
  const waiting = stage.tool();
  const auth = { Authorization: "Basic " + btoa("owner:" + password) };
  const get = (headers = auth) =>
    stage.serve(new Request(stage.url, { headers }));
  try {
    const guest = await get({ Authorization: "" });
    expect(guest.status).toBe(401);
    expect(await guest.text()).not.toContain("Studio Esempio");

    const pending = await (await get()).text();
    expect(pending).toContain('aria-labelledby="call-summary-title"');
    expect(pending).toContain("Finora nella chiamata");
    expect(pending).toContain(
      "Verificare la disponibilità di &lt;Studio Esempio&gt;.",
    );
    expect(pending).toContain(
      "<strong>Assistente</strong> Ha chiesto un orario.",
    );
    expect(pending).toContain(
      "<strong>Interlocutore</strong> Ha proposto le 14:30.",
    );
    expect(pending).toContain("<strong>Tu</strong> Ha chiesto una risposta.");
    expect(pending).toContain("Attende una scelta del proprietario.");
    expect(pending).not.toContain("Riga con fonte sconosciuta.");
    expect(pending).not.toContain("Riga oltre il limite.");
    expect(pending).not.toContain("A".repeat(241));
    expect(pending).toContain('name="customText"');

    stage.env.OWNER_PUSH_DEMO = "off";
    expect(await (await get()).text()).not.toContain("Finora nella chiamata");
    stage.env.OWNER_PUSH_DEMO = "synthetic";
    const nonce = /name="nonce" value="([a-f0-9-]+)"/.exec(pending)?.[1];
    expect(nonce).toBeTruthy();
    const decision = await stage.serve(
      new Request(stage.url, {
        method: "POST",
        headers: { ...auth, Origin: origin },
        body: new URLSearchParams({ nonce: nonce!, choice: "clarify" }),
      }),
    );
    expect(decision.status).toBe(303);
    await waiting;
    const receipt = await (await get()).text();
    expect(receipt).toContain("Richiesta registrata");
    expect(receipt).toContain("Finora nella chiamata");
    expect(receipt).toContain(
      "L’esito presso l’interlocutore resta da verificare.",
    );
    expect(receipt).not.toContain("Attende una scelta del proprietario.");
  } finally {
    await stage.fixture.cleanup();
    await waiting;
  }
});
