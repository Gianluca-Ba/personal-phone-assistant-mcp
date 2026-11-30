import { describe, expect, it } from "vitest";
const { buildSummary, renderSummary, sourceTurns } = await import(
  new URL("../workers/notifications/src/summary.mjs", import.meta.url).href
);

const row = {
  call_id: "conversation-current",
  direction: "outbound",
  status: "completed",
  instructions: "Chiedi le condizioni di ritiro della base di una sedia.",
};
const reply = {
  id: "reply",
  conversation_id: row.call_id,
  role: "user",
  text: "事務椅子の脚部は収集できます。手数料は900円です。",
};
const evidence = [{ source_id: reply.id, quote: reply.text }];
const draft = {
  counterpart: { name: "Negozio Sbagliato", evidence },
  title_it: "Raccolta senza smontaggio confermata",
  summary_it:
    "L'operatore ha confermato la raccolta senza smontaggio e fissato un appuntamento per domani per 90 euro.",
  task_outcome: "successful",
  outcome_evidence: evidence,
  confirmed_facts: [
    { text_it: "La raccolta della base della sedia costa 900 yen.", evidence },
    { text_it: "Il pistone può rimanere montato.", evidence },
  ],
  next_action: { text_it: "Il ritiro è fissato per domani.", evidence },
  uncertainties: [],
};

describe("Evidence-reviewed call summaries", () => {
  it("preserves Japanese prices and time ranges spoken in separate turns without using questions as answers", async () => {
    const messages = [
      { ...reply, id: "price", text: "一時間二千二百円でございます。" },
      {
        ...reply,
        id: "time",
        text: "十四時から十五時のお時間になっております。",
      },
      { ...reply, id: "question", text: "十三時から十四時ですか？" },
    ];
    const facts = [
      "La tariffa è di 2.200 yen per un’ora.",
      "Fascia indicata 14:00–15:00.",
      "Fascia indicata 13:00–14:00.",
    ].map((text_it, index) => ({
      text_it,
      evidence: [
        { source_id: messages[index].id, quote: messages[index].text },
      ],
    }));
    const result = await buildSummary(row, messages, {
      infer: async (_system: string, input: any) => {
        if (input.operation === "translate_turn")
          return { speaker: "Other Party", english: input.text };
        if (input.operation === "verify_claims") {
          expect(input.claims.map((claim: any) => claim.id)).toEqual([
            "title",
            "fact-0",
            "fact-1",
          ]);
          return {
            supported_claim_ids: ["title", "fact-0", "fact-1"],
            outcome_supported: true,
          };
        }
        return {
          ...draft,
          counterpart: null,
          title_it: "Tariffa e orario",
          summary_it: "Tariffa e orario indicati.",
          outcome_evidence: facts[0].evidence,
          confirmed_facts: facts,
          next_action: null,
        };
      },
    });
    expect(result.confirmed_facts).toEqual(
      facts.slice(0, 2).map((fact) => fact.text_it),
    );
  });

  it("keeps real fee details and rejects unrelated reservations, instructions and names for every email format", async () => {
    const result = await buildSummary(
      row,
      [
        reply,
        {
          id: "other",
          conversation_id: "conversation-other",
          role: "user",
          text: "La prenotazione in hotel è confermata.",
        },
      ],
      {
        complete: true,
        infer: async (_system: string, input: any) => {
          if (input.operation === "translate_turn")
            return {
              speaker: "Store Employee",
              english: "We can collect the chair base. The fee is 900 yen.",
            };
          if (input.operation === "verify_claims") {
            expect(input.claims).toContainEqual({
              id: "fact-0",
              statement: draft.confirmed_facts[0].text_it,
              evidence: [
                {
                  turn_index: 0,
                  role: "user",
                  quote: reply.text,
                  source_context: reply.text,
                },
              ],
            });
            return {
              supported_claim_ids: ["fact-0"],
              outcome_supported: false,
            };
          }
          expect(input.turns.map((turn: any) => turn.source_id)).toEqual([
            reply.id,
          ]);
          return draft;
        },
      },
    );
    expect(result.summary_it).toBe(draft.confirmed_facts[0].text_it);
    expect(result.task_outcome).toBe("unresolved");
    expect(result.title_it).toBe("Esito della richiesta non verificato");
    expect(result.counterpart).toBeNull();
    expect(result.next_action).toBeNull();
    expect(result.transcript.turns[0].speaker).toBe("Other Party");
    const { subject, html, text } = renderSummary(result);
    for (const value of [subject, html, text]) {
      expect(value).not.toMatch(
        /hotel|90 euro|Negozio Sbagliato|fissato|smontaggio/,
      );
    }
    for (const value of [html, text]) expect(value).toContain("900 yen");
  });

  it.each([
    {
      desc: "two booked windows with a request for email that has no clear reply",
      later: "十四時から十五時と十二時から十三時のご予約を承っております。",
      reviewed: ["title", "fact-0", "fact-1", "fact-2", "next"],
      expected: [
        "La fascia 14:00–15:00 è confermata.",
        "La fascia 12:00–13:00 è confermata.",
      ],
      emailQuestion: true,
    },
    {
      desc: "one booked window with an explicit date conflict on the other",
      later:
        "十二時から十三時は一月三十日のご予約です。十一月三十日は確定していません。",
      reviewed: ["fact-0", "next"],
      expected: ["La fascia 14:00–15:00 è confermata."],
      emailQuestion: false,
    },
  ])(
    "preserves supported times for $desc",
    async ({ later, reviewed, expected, emailQuestion }) => {
      const conversation = [
        {
          id: "q-first",
          role: "assistant",
          text: "十一月三十日の十二時から十三時のご予約ですか。",
        },
        { id: "ack", role: "user", text: "かしこまりました。" },
        {
          id: "q-second",
          role: "assistant",
          text: "同日の十四時から十五時はいかがですか。",
        },
        {
          id: "confirmed",
          role: "user",
          text: "十四時から十五時のご予約を承っております。",
        },
        {
          id: "check",
          role: "assistant",
          text: "十二時から十三時も同日か確認してください。",
        },
        { id: "correction", role: "user", text: later },
        ...(emailQuestion
          ? [
              {
                id: "q-mail",
                role: "assistant",
                text: "確認メールをお送りいただけますか。",
              },
              {
                id: "mail-echo",
                role: "user",
                text: "メールを送ってほしいみたいな、すみません。手数料は900円です。",
              },
            ]
          : []),
      ];
      const second = [{ source_id: "confirmed", quote: conversation[3].text }];
      const misleadingReport = {
        ...draft,
        counterpart: null,
        title_it: "Entrambe le prenotazioni confermate",
        summary_it: "Entrambe le prenotazioni e l’invio email sono confermati.",
        outcome_evidence: second,
        confirmed_facts: [
          { text_it: "La fascia 14:00–15:00 è confermata.", evidence: second },
          { text_it: "La fascia 12:00–13:00 è confermata.", evidence: second },
          ...(emailQuestion
            ? [
                {
                  text_it: "La conferma è stata inviata via email.",
                  evidence: [
                    { source_id: "mail-echo", quote: conversation[7].text },
                  ],
                },
              ]
            : []),
        ],
        next_action: {
          text_it: "Il centro invierà la conferma via email.",
          evidence: second,
        },
      };
      const result = await buildSummary(
        {
          ...row,
          instructions:
            "Verifica entrambe le vasche del 30 novembre: 12–13 e 14–15, una persona per vasca. Chiedi conferma via email se possibile.",
        },
        conversation,
        {
          infer: async (_system: string, input: any) => {
            if (input.operation === "translate_turn")
              return { speaker: "Other Party", english: input.text };
            if (input.operation === "verify_claims") {
              expect(input.chronological_context_complete).toBe(true);
              expect(input.chronological_context).toEqual(
                conversation.map((turn, index) => ({
                  turn_index: index,
                  role: turn.role,
                  text: turn.text,
                })),
              );
              expect(
                input.claims.find(({ id }: { id: string }) => id === "fact-1")
                  .evidence[0].turn_index,
              ).toBe(3);
              return {
                supported_claim_ids: reviewed,
                outcome_supported: emailQuestion,
              };
            }
            return misleadingReport;
          },
        },
      );
      expect(result.task_outcome).toBe("partially_successful");
      expect(result.confirmed_facts).toEqual(expected);
      expect(result.summary_it).toContain(
        emailQuestion
          ? "non documenta una conferma esplicita sull’invio"
          : "non documenta una domanda o una risposta",
      );
      expect(result.summary_it).not.toContain("Entrambe");
      expect(result.next_action).toBeNull();
    },
  );

  it("reuses a short approved report even when the first translation refuses alignment", async () => {
    const recorded = {
      title_it: "Costo del ritiro",
      summary_it: "Il ritiro costa 900 yen.",
      task_outcome: "partially_successful",
      next_action: null,
    };
    const operations: string[] = [];
    const result = await buildSummary(row, [reply], {
      complete: true,
      persistedReport: recorded,
      infer: async (_system: string, input: any) => {
        operations.push(input.operation);
        return { speaker: "Store Employee", english: "The fee is 1,900 yen." };
      },
    });
    expect(operations).toEqual(["translate_turn", "translate_turn"]);
    expect(result).toMatchObject(recorded);
    expect(result.transcript.availability).toBe("partial");
    for (const value of Object.values(renderSummary(result)).filter(
      (value) => typeof value === "string" && value.length > 100,
    )) {
      expect(value).not.toContain("Original text; translation unavailable");
      expect(value).not.toContain(reply.text);
      expect(value).not.toContain("1,900");
    }
  });

  it.each([
    "Chiedi conferma della tariffa; non chiedere recapiti o conferme via email.",
    "Chiedi conferma della tariffa e consulta il recapito email indicato in rubrica.",
  ])(
    "does not require an unrelated or forbidden email for %s",
    async (instructions) => {
      const result = await buildSummary({ ...row, instructions }, [reply], {
        infer: async (_system: string, input: any) => {
          if (input.operation === "translate_turn")
            return { speaker: "Other Party", english: "The fee is 900 yen." };
          if (input.operation === "verify_claims")
            return {
              supported_claim_ids: ["title", "fact-0"],
              outcome_supported: true,
            };
          return {
            ...draft,
            title_it: "Tariffa comunicata",
            confirmed_facts: [draft.confirmed_facts[0]],
            next_action: null,
          };
        },
      });
      expect(result.task_outcome).toBe("successful");
      expect(result.summary_it).not.toContain("email");
    },
  );

  it("retains a marked original excerpt if extraction fails", async () => {
    const result = await buildSummary(
      {
        ...row,
        summary_it: "Riportato come riuscito in un riepilogo precedente.",
      },
      [reply],
      {
        infer: async () => {
          throw new Error("fixture inference unavailable");
        },
      },
    );
    expect(result.task_outcome).toBe("unresolved");
    expect(result.summary_it).toContain(reply.text);
    expect(result.summary_it).not.toContain("riepilogo precedente");
    expect(result.confirmed_facts).toEqual([]);
  });

  it("uses an already validated translation as a labeled excerpt when claims could not be confirmed", async () => {
    let translations = 0;
    const result = await buildSummary(row, [reply], {
      infer: async (_system: string, input: any) => {
        if (input.operation === "translate_turn") {
          translations++;
          return {
            speaker: "Other Party",
            english: "We can collect the chair base. The fee is 900 yen.",
          };
        }
        if (input.operation === "verify_claims")
          return { supported_claim_ids: [], outcome_supported: false };
        return draft;
      },
    });
    expect(translations).toBe(1);
    expect(result.task_outcome).toBe("unresolved");
    expect(result.confirmed_facts).toEqual([]);
    expect(result.summary_it).toContain("Traduzione inglese dell’estratto");
    expect(result.summary_it).toContain("The fee is 900 yen.");
  });

  it("rejects an extraction that turns an explicitly unconfirmed booking into a confirmed one", async () => {
    const negative = {
      ...reply,
      text: "The booking is not confirmed. Please call again.",
    };
    const result = await buildSummary(row, [negative], {
      infer: async (_system: string, input: any) => {
        if (input.operation === "translate_turn")
          return { speaker: "Receptionist", english: negative.text };
        if (input.operation === "verify_claims")
          throw new Error("Negative booking must already have been excluded");
        const refs = [
          { source_id: negative.id, quote: "The booking is not confirmed." },
        ];
        return {
          ...draft,
          title_it: "Prenotazione confermata",
          summary_it: "Prenotazione confermata.",
          outcome_evidence: refs,
          confirmed_facts: [
            { text_it: "Prenotazione confermata.", evidence: refs },
          ],
        };
      },
    });
    expect(result.task_outcome).toBe("unresolved");
    expect(result.summary_it).not.toContain("Prenotazione confermata.");
    expect(result.confirmed_facts).toEqual([]);
  });

  it("reports a provisional time even though the reservation is unconfirmed", async () => {
    const response = {
      ...reply,
      text: "午後2時なら空きがありますが、予約はまだ確定していません。",
    };
    const refs = [{ source_id: response.id, quote: response.text }];
    const result = await buildSummary(
      { ...row, instructions: "Chiedi un orario e prenota se confermato." },
      [response],
      {
        infer: async (_system: string, input: any) => {
          if (input.operation === "translate_turn")
            return {
              speaker: "Other Party",
              english:
                "There is availability at 2 p.m., but the booking is not confirmed yet.",
            };
          if (input.operation === "verify_claims")
            return {
              supported_claim_ids: ["title", "fact-0", "uncertain-0"],
              outcome_supported: true,
            };
          return {
            ...draft,
            counterpart: null,
            title_it: "Disponibilità alle 14:00, prenotazione non confermata",
            summary_it:
              "C’è uno slot alle 14:00. La prenotazione non è ancora confermata.",
            task_outcome: "partially_successful",
            outcome_evidence: refs,
            confirmed_facts: [
              { text_it: "È disponibile uno slot alle 14:00.", evidence: refs },
            ],
            uncertainties: [
              {
                text_it: "La prenotazione resta da confermare.",
                evidence: refs,
              },
            ],
            next_action: null,
          };
        },
      },
    );
    expect(result.task_outcome).toBe("partially_successful");
    expect(result.summary_it).toContain("14:00");
    expect(result.summary_it).toContain("resta da confermare");
  });

  it("keeps IVR context when final media evidence shows the question was never transmitted", async () => {
    const result = await buildSummary(
      row,
      [
        { ...reply, text: "その他のご質問は5を押してください。" },
        { id: "model", role: "assistant", text: "Generato, ma non trasmesso." },
      ],
      { voiceEvidence: { state: "no_model_audio" } },
    );
    expect(result.title_it).toBe("Richiesta non trasmessa");
    expect(result.summary_it).toContain("menu telefonico");
    expect(result.summary_it).not.toContain("Generato");
  });

  it("reports the transfer barrier instead of treating a hold as an answer", async () => {
    const recording = {
      ...reply,
      text: "ただいまおつなぎします。そのまましばらくお待ちください。",
    };
    const refs = [{ source_id: recording.id, quote: recording.text }];
    let reviews = 0;
    const result = await buildSummary(row, [recording], {
      infer: async (_system: string, input: any) => {
        if (input.operation === "translate_turn")
          return {
            speaker: "Other Party",
            english: "We are connecting you. Please hold.",
          };
        if (input.operation === "verify_claims") reviews++;
        return {
          ...draft,
          counterpart: null,
          task_outcome: "unresolved",
          outcome_evidence: refs,
          confirmed_facts: [],
          uncertainties: [
            {
              text_it: "Non è stata confermata la disponibilità.",
              evidence: refs,
            },
          ],
          next_action: null,
        };
      },
    });
    expect(reviews).toBe(0);
    expect(result.summary_it).toContain("attesa o un trasferimento");
  });

  it("uses only finalized, unique turns with matching conversation identity", () => {
    const bad = { ...reply, id: "duplicate", text: "Stored first version" };
    expect(
      sourceTurns(
        [
          { ...reply, id: "early", is_partial: true },
          bad,
          { ...bad, text: "Conflicting second version" },
          reply,
          reply,
          { ...reply, id: "wrong-call", conversation_id: "conversation-other" },
        ],
        row.call_id,
      ).map((turn: any) => turn.source_id),
    ).toEqual([reply.id]);
  });
});
