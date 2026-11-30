import { expect, it } from "vitest";

const { syntheticOwnerCall } = await import(
  new URL("../scripts/owner-panel-fixture.mjs", import.meta.url).href
);
const origin = "https://voice-staging.example";

it.each([
  {
    payment: "none",
    totalMinor: 0,
    action: "accept_booking",
    forbidden: "request_checkout",
    label: "Accetta l’orario e chiedi conferma",
    reason: "OWNER_APPROVED_SYNTHETIC_BOOKING",
    receipt: "Accettazione dell’orario registrata.",
  },
  {
    payment: "checkout",
    totalMinor: 3000,
    action: "request_checkout",
    forbidden: "accept_booking",
    label: "Chiedi il canale di pagamento ufficiale",
    reason: "OWNER_REQUESTED_SYNTHETIC_CHECKOUT",
    receipt: "La prenotazione resta in sospeso.",
  },
])(
  "renders and submits only booking actions available for $payment",
  async (scenario) => {
    const password = crypto.randomUUID();
    const stage = await syntheticOwnerCall(origin, password);
    const auth = { Authorization: "Basic " + btoa("owner:" + password) };
    const get = () => stage.serve(new Request(stage.url, { headers: auth }));
    const post = (body: Record<string, string>) =>
      stage.serve(
        new Request(stage.url, {
          method: "POST",
          headers: { ...auth, Origin: origin },
          body: new URLSearchParams(body),
        }),
      );
    const snapshot = {
      id: crypto.randomUUID(),
      merchant: 'Esercente <demo> & "amici"',
      service: "Prova d'orario",
      startsAt: new Date(stage.fixture.now() + 36e5).toISOString(),
      totalMinor: scenario.totalMinor,
      currency: "JPY",
      payment: scenario.payment,
    };
    stage.env.OWNER_STAGE_MONITOR = "enabled";
    stage.env.OWNER_PUSH_DEMO = "synthetic";
    const bridge = stage.fixture.b;
    bridge.ownerClarification.bookingOffer = Object.freeze(snapshot);
    const waiting = stage.tool(
      undefined,
      { reason: "alternative_offered" },
      "booking-panel",
    );
    try {
      const initial = await (await get()).text();
      expect(initial).toContain('aria-labelledby="offer-title"');
      expect(initial).toContain(
        "Esercente &lt;demo&gt; &amp; &quot;amici&quot;",
      );
      expect(initial).toContain("Prova d&#39;orario");
      expect(initial).toContain(`datetime="${snapshot.startsAt}"`);
      expect(initial).toMatch(/JST<\/time>/);
      expect(initial).toContain(
        new Intl.NumberFormat("it-IT", {
          currency: snapshot.currency,
          currencyDisplay: "code",
          style: "currency",
        }).format(snapshot.totalMinor),
      );
      expect(initial).toContain(scenario.label);
      expect(initial).toContain(`value="${scenario.action}"`);
      expect(initial).not.toContain(`value="${scenario.forbidden}"`);
      expect(initial).toContain('name="customText"');
      const nonce = /name="nonce" value="([a-f0-9-]+)"/.exec(initial)?.[1];
      expect(nonce).toBeTruthy();
      const selection = {
        nonce: nonce!,
        choice: scenario.action,
        offerId: snapshot.id,
      };
      expect(
        (await post({ ...selection, offerId: crypto.randomUUID() })).status,
      ).toBe(400);
      expect(
        (await post({ ...selection, choice: scenario.forbidden })).status,
      ).toBe(400);
      expect((await post({ ...selection, totalMinor: "0" })).status).toBe(400);
      expect((await post(selection)).status).toBe(303);
      await waiting;
      const frame = bridge.voice.frames.find(
        (row: { item?: { call_id: string } }) =>
          row.item?.call_id === "booking-panel",
      );
      expect(JSON.parse(frame.item.output)).toMatchObject({
        reason: scenario.reason,
        bookingOffer: snapshot,
      });
      const receipt = await (await get()).text();
      expect(receipt).toContain("Richiesta registrata");
      expect(receipt).toContain(scenario.receipt);
      expect(receipt).not.toContain("Prenotazione confermata");
      expect((await post(selection)).status).toBe(409);
    } finally {
      await stage.fixture.cleanup();
      await waiting;
    }
  },
);
