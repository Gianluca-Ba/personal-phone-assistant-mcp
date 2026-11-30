import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createHash } from "node:crypto";
const {
  buildSummary,
  renderSummary,
  sourceTurns,
  validateTranslation,
  validateExtraction,
  utc,
  jst,
} = await import(
  new URL("../workers/notifications/src/summary.mjs", import.meta.url).href
);
const { fetchConversation, sendSummaryEmail, validateAcknowledgement } =
  await import(
    new URL("../workers/notifications/src/provider.mjs", import.meta.url).href
  );
const { patchPhoneSummary } = await import(
  new URL("../scripts/patch-phone-summary.mjs", import.meta.url).href
);
const { hardenPhoneNotificationEgress } = await import(
  new URL("../scripts/patch-phone-notification-egress.mjs", import.meta.url)
    .href
);
const row = {
  call_id: "fixture-call-0001",
  direction: "outbound",
  status: "completed",
  created_at: "2026-10-25 08:26:48",
  duration_seconds: 299,
  summary_it: "Operatore non raggiunto. Nessuna informazione ottenuta.",
};
const messages = [
  {
    id: "a",
    role: "assistant",
    text: "予約なしで買えますか。",
    sent_at: "2026-10-25T08:26:49Z",
  },
  {
    id: "b",
    role: "user",
    text: "在庫がありません。入荷日は未定です。",
    sent_at: "2026-10-25T08:26:50Z",
  },
];
const sources = sourceTurns(messages);
const ev = [{ source_id: "b", quote: messages[1].text }];
const extracted = {
  counterpart: null,
  title_it: "Nessuna data di riassortimento",
  summary_it:
    "Il negozio non dispone del prodotto richiesto. Non è stata indicata una data di riassortimento. La domanda sulla disponibilità ha ricevuto risposta, ma non è possibile stabilire quando si potrà acquistare il prodotto senza prenotazione. Non sono stati presi impegni né effettuati ordini o prenotazioni.",
  task_outcome: "partially_successful",
  outcome_evidence: ev,
  confirmed_facts: [
    { text_it: "Prodotto esaurito.", evidence: ev },
    { text_it: "Prodotto esaurito", evidence: ev },
  ],
  next_action: null,
  uncertainties: [],
};
const translations = {
  turns: [
    {
      source_id: "a",
      original: messages[0].text,
      speaker: "AI Assistant",
      english: "Can I buy it without a reservation?",
    },
    {
      source_id: "b",
      original: messages[1].text,
      speaker: "Store Employee",
      english: "It is out of stock. The restock date is unknown.",
    },
  ],
};
const translateUnit = (input: any) => {
  const t = translations.turns.find((t) => t.source_id === input.source_id)!;
  return { speaker: t.speaker, english: t.english };
};
const acceptProposedClaims = (input: any) => ({
  supported_claim_ids: input.claims.map((claim: any) => claim.id),
  outcome_supported: true,
});
const infer = async (system: string, input: any) =>
  system.includes("Translate EVERY")
    ? translateUnit(input)
    : input.operation === "verify_claims"
      ? acceptProposedClaims(input)
      : structuredClone(extracted);
describe("Call Summary v2", () => {
  it("separates completed carrier from unsuccessful task", async () => {
    const s = await buildSummary(row, [], {});
    expect(s.task_outcome).toBe("unresolved");
    expect(s.technical_outcome).toBe("completed");
    expect(renderSummary(s).html).toContain("Non risolta");
  });
  it("extracts partial result, deduplicates facts and translates Japanese chronologically", async () => {
    const s = await buildSummary(row, [...messages].reverse(), {
      infer,
      complete: true,
    });
    expect(s.confirmed_facts).toHaveLength(1);
    expect(s.task_outcome).toBe("partially_successful");
    expect(s.transcript.turns[0].english).toBe(translations.turns[0].english);
    const e = renderSummary(s);
    expect(e.html).not.toContain(messages[0].text);
    expect(e.html).not.toContain("English Translation");
    expect(e.text).not.toContain(translations.turns[0].english);
    expect(e.text).toContain("Nessuna data");
    expect(e.subject).toBe("Chiamata in uscita");
  });
  it("allows actual successful answers with remote evidence", async () => {
    const s = await buildSummary(row, messages, {
      infer: async (system: string, input: any) =>
        system.includes("Translate EVERY")
          ? translateUnit(input)
          : input.operation === "verify_claims"
            ? acceptProposedClaims(input)
            : { ...extracted, task_outcome: "successful" },
      complete: true,
    });
    expect(s.task_outcome).toBe("successful");
  });
  it("keeps an observed answer distinct from a technical failure", async () => {
    const s = await buildSummary({ ...row, status: "failed" }, messages, {
      infer,
    });
    expect(s.technical_outcome).toBe("failed");
    expect(s.task_outcome).toBe("partially_successful");
    expect(s.summary_it).toContain(
      "Il sistema telefonico ha segnalato un errore",
    );
    const empty = await buildSummary({ ...row, status: "failed" }, [], {
      infer,
    });
    expect(empty.task_outcome).toBe("failed");
  });
  it("IVR/no employee never implies success from technical completion", () => {
    const x = validateExtraction(
      {
        ...extracted,
        task_outcome: "successful",
        outcome_evidence: [{ source_id: "a", quote: messages[0].text }],
      },
      sources,
    );
    expect(x.task_outcome).toBe("unresolved");
  });
  it("removes ungrounded facts, identities and next actions", () => {
    const forged = [{ source_id: "b", quote: "invented" }];
    const s = validateExtraction(
      {
        ...extracted,
        counterpart: { name: "Someone", evidence: forged },
        confirmed_facts: [{ text_it: "invented", evidence: forged }],
        next_action: { text_it: "Call tomorrow", evidence: forged },
      },
      sources,
    );
    expect(s.counterpart).toBeNull();
    expect(s.confirmed_facts).toEqual([]);
    expect(s.next_action).toBeNull();
  });
  it("rejects fabricated or omitted turns and unsupported system events", () => {
    expect(() => validateTranslation({ turns: [] }, sources)).toThrow();
    expect(() =>
      validateTranslation(
        {
          turns: translations.turns.map((t) => ({
            ...t,
            english: "[Transferred]",
          })),
        },
        sources,
      ),
    ).toThrow();
    expect(() =>
      validateTranslation(
        {
          turns: [
            ...translations.turns,
            { ...translations.turns[1], source_id: "new" },
          ],
        },
        sources,
      ),
    ).toThrow();
  });
  it("shows partial excerpts honestly", async () => {
    const s = await buildSummary(row, messages, { infer, complete: false });
    expect(s.transcript.availability).toBe("partial");
    expect(renderSummary(s).html).not.toContain(
      "Available conversation excerpts",
    );
  });
  it("normalizes SQLite UTC to JST, including day rollover", () => {
    expect(utc("2026-10-25 08:26:48")).toBe("2026-10-25T08:26:48.000Z");
    expect(jst("2026-10-25 08:26:48")).toContain("17:26");
    expect(jst("2026-10-25T18:30:00Z")).toContain("26/10/2026");
    expect(utc("no date")).toBeNull();
  });
  it("dates recovered subjects and both body formats in Tokyo time", async () => {
    const summary = await buildSummary(
      { ...row, started_at: "2026-11-23T16:00:00Z" },
      [],
      {},
    );
    const preparedAt = "2026-11-30T04:21:15Z";
    const p = renderSummary(summary, { preparedAt });
    expect(p.subject).toBe(
      "Riepilogo recuperato — 24/11/2026 — Chiamata in uscita",
    );
    for (const body of [p.html.replace(/<[^>]+>/g, " "), p.text]) {
      expect(body).toMatch(/Chiamata del[^\n]*24\/11\/2026[^\n]*01:00 JST/);
      expect(body).toMatch(
        /Preparato per l’invio il[^\n]*30\/11\/2026[^\n]*13:21 JST/,
      );
    }
    expect(p.created_at).toBe(summary.occurred_at);
    expect(renderSummary(summary, { preparedAt, test: true }).subject).toBe(
      `TEST — Call Summary v2 — ${p.subject}`,
    );
  });
  it("labels a summary when exactly 24 hours have elapsed and leaves unknown dates unlabelled", async () => {
    const summary = await buildSummary(
      { ...row, started_at: "2026-11-23T16:00:00Z" },
      [],
      {},
    );
    const ordinary = "Chiamata in uscita";
    expect(
      renderSummary(summary, { preparedAt: "2026-11-24T15:59:59.999Z" })
        .subject,
    ).toBe(ordinary);
    expect(
      renderSummary(summary, { preparedAt: "2026-11-24T16:00:00Z" }).subject,
    ).toBe(`Riepilogo recuperato — 24/11/2026 — ${ordinary}`);
    expect(
      renderSummary(
        { ...summary, occurred_at: null },
        { preparedAt: "2026-11-30T04:21:15Z" },
      ).subject,
    ).toBe(ordinary);
  });
  it("uses email tables, inline styles, no original instructions or active content", async () => {
    const s = await buildSummary(
      { ...row, instructions: "SECRET TASK" },
      messages,
      { infer },
    );
    s.summary_it = "<script>alert(1)</script><img src=x onerror=alert(2)>";
    const e = renderSummary(s, { test: true });
    expect(e.subject).toContain("TEST — Call Summary v2");
    expect(e.html).toContain('role="presentation"');
    expect(e.html).toContain("max-width:600px");
    expect(e.html).not.toContain("<script>");
    expect(e.html).toContain("&lt;script&gt;");
    expect(e.html).not.toContain("SECRET TASK");
    expect(e.html).not.toContain("Prossima azione");
    expect(e.html).not.toContain("<link");
  });
  it("keeps outcome details while excluding contact data, credentials, and legacy excerpts", async () => {
    const summary = await buildSummary(row, messages, {
      infer,
      complete: true,
    });
    const prepared = renderSummary({
      ...summary,
      counterpart: "Private Fixture Name",
      summary_it:
        "La fascia 14:00–15:00 costa 900 yen. Scrivere a owner@example.test o chiamare ＋８１ ８０ ００００ ０００１. Il codice OTP è 348671. Estratto della risposta originale dell’interlocutore: «Testo privato».",
      next_action: "Verificare l’orario da https://example.test/private-link.",
    });
    for (const output of [prepared.html, prepared.text]) {
      expect(output).toContain("La fascia 14:00–15:00 costa 900 yen.");
      expect(output).toContain("Verificare l’orario");
    }
    for (const output of [prepared.subject, prepared.text, prepared.html]) {
      expect(output).not.toMatch(
        /Private Fixture Name|owner@example\.test|０００１|0000 0001|348671|Testo privato|private-link/,
      );
    }
  });
  it("paginates without claiming incomplete data is complete", async () => {
    let count = 0;
    const f = async () => {
      count++;
      return Response.json({ data: messages, meta: { total_pages: 2 } });
    };
    const x = await fetchConversation(
      { TELNYX_API_KEY: "test" },
      "00000000-0000-4000-8000-000000000000",
      f,
    );
    expect(count).toBe(2);
    expect(x.complete).toBe(true);
    expect(
      (
        await fetchConversation(
          {},
          "00000000-0000-4000-8000-000000000000",
          async () => Response.json({ data: messages }),
        )
      ).complete,
    ).toBe(false);
  });
  it("rejects old delivery ack so legacy HTML cannot masquerade as v2", () => {
    expect(() => validateAcknowledgement({ ok: true }, "id")).toThrow();
    expect(() =>
      validateAcknowledgement({ ok: true, version: 2, call_id: "id" }, "id"),
    ).toThrow();
    expect(() =>
      validateAcknowledgement(
        { ok: true, version: 2, call_id: "id", sent: true },
        "id",
      ),
    ).not.toThrow();
  });
});

function gasHarness() {
  const props = new Map<string, string>(),
    sent: any[] = [];
  let locked = false,
    fail = false;
  const context = {
    RECIPIENT: "owner@example.test",
    APP_NAME: "Test",
    reply: (x: any) => x,
    PropertiesService: {},
    MailApp: {
      sendEmail: (x: any) => {
        sent.push(x);
        if (fail) throw Error("uncertain");
      },
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: "sha256" },
      Charset: { UTF_8: "utf8" },
      computeDigest: (_: any, id: string) => [
        ...createHash("sha256").update(id).digest(),
      ],
    },
    LockService: {
      getScriptLock: () => ({
        waitLock: () => {
          if (locked) throw Error("busy");
          locked = true;
        },
        hasLock: () => locked,
        releaseLock: () => {
          locked = false;
        },
      }),
    },
  };
  vm.createContext(context);
  vm.runInContext(readFileSync("apps-script/summary-v2.gs", "utf8"), context);
  return {
    props,
    sent,
    fail: () => {
      fail = true;
    },
    send: (d: any) =>
      (context as any).handleSummaryV2(d, {
        getProperty: (k: string) => props.get(k),
        setProperty: (k: string, v: string) => props.set(k, v),
      }),
  };
}
describe("Notification delivery deduplication", () => {
  it("sends once per call, permits distinct calls and preserves owner recipient", async () => {
    const g = gasHarness(),
      p = renderSummary(await buildSummary(row, [], {}));
    expect(g.send(p).sent).toBe(true);
    expect(g.send(p).duplicate).toBe(true);
    g.send({
      ...p,
      call_id: "fixture-call-0002",
      idempotency_key: "call-summary-v2:fixture-call-0002",
    });
    expect(g.sent).toHaveLength(2);
    expect(g.sent[0].to).toBe("owner@example.test");
  });
  it("never retries an uncertain MailApp result", async () => {
    const g = gasHarness(),
      p = renderSummary(await buildSummary(row, [], {}));
    g.fail();
    expect(g.send(p).ok).toBe(false);
    expect(g.send(p).error).toBe("delivery_outcome_unknown");
    expect(g.sent).toHaveLength(1);
  });
  it("sends one message when a retry changes the subject to the recovered format", async () => {
    const summary = await buildSummary(
      { ...row, started_at: "2026-11-24T04:11:00Z" },
      [],
      {},
    );
    const g = gasHarness();
    const recent = renderSummary(summary, {
      preparedAt: "2026-11-24T04:21:00Z",
    });
    const recovered = renderSummary(summary, {
      preparedAt: "2026-11-30T04:21:00Z",
    });
    expect(recovered.subject).not.toBe(recent.subject);
    expect(recovered.call_id).toBe(recent.call_id);
    expect(recovered.idempotency_key).toBe(recent.idempotency_key);
    expect(g.send(recent)).toMatchObject({ ok: true, sent: true });
    expect(g.send(recovered)).toMatchObject({ ok: true, duplicate: true });
    expect(g.sent).toHaveLength(1);
  });
  it("keeps a long recovered subject acceptable to Apps Script", async () => {
    const summary = await buildSummary(
      { ...row, started_at: "2026-11-24T04:11:00Z" },
      [],
      {},
    );
    const recovered = renderSummary(
      { ...summary, counterpart: "A".repeat(110), title_it: "B".repeat(120) },
      { preparedAt: "2026-11-30T04:21:00Z" },
    );
    expect(
      recovered.subject.startsWith("Riepilogo recuperato — 24/11/2026 — "),
    ).toBe(true);
    expect(recovered.subject.length).toBeLessThanOrEqual(240);
    expect(gasHarness().send(recovered)).toMatchObject({
      ok: true,
      sent: true,
    });
  });
  it("rejects hostile HTML and subject header injection", async () => {
    const g = gasHarness(),
      p = renderSummary(await buildSummary(row, [], {}));
    expect(g.send({ ...p, html: "<!doctype html><script>x</script>" }).ok).toBe(
      false,
    );
    expect(g.send({ ...p, subject: "x\nBcc: bad" }).ok).toBe(false);
    expect(g.sent).toHaveLength(0);
  });
});

describe("Notification-only integration boundary", () => {
  it("patches only report data, renderer and cron dispatch; leaves protected code byte-identical", () => {
    const fixture = readFileSync(
      "tests/fixtures/phone-notifications.original.mjs",
      "utf8",
    );
    const prefix = "// SIGNATURE AND INBOUND ROUTES UNCHANGED\n",
      suffix =
        '\nasync function approveOutboundRequest(){return "UNMODIFIED DTMF AND AUTH"}';
    const original = prefix + fixture + suffix;
    const p = patchPhoneSummary(original, "./provider.mjs");
    expect(p.source).toContain(prefix);
    expect(p.source.endsWith(suffix)).toBe(true);
    expect(p.source).toContain(
      "outcome.summaryPresent && env.CALL_SUMMARY_FORMAT !== 'v2'",
    );
    expect(p.source).toContain("validateAcknowledgement");
    expect(() => patchPhoneSummary(p.source, "./provider.mjs")).toThrow();
    expect(() => patchPhoneSummary("changed", "./provider.mjs")).toThrow();
  });
  it("retains inbound/outbound classification independently of language", async () => {
    for (const direction of ["inbound", "outbound"]) {
      const s = await buildSummary({ ...row, direction }, messages, { infer });
      expect(s.direction).toBe(direction);
      expect(s.transcript.turns).toHaveLength(2);
    }
  });
});

describe("Real minimal excerpts from 25 October (not reconstructed transcripts)", () => {
  const fixtures = JSON.parse(
    readFileSync("tests/fixtures/call-summary-real-excerpts.json", "utf8"),
  );
  for (const fixture of fixtures)
    it(fixture.case, async () => {
      const src = { id: "excerpt", role: "user", text: fixture.japanese };
      const s = await buildSummary(row, [src], {
        complete: false,
        infer: async (system: string, input: any) => {
          if (input.operation === "verify_claims")
            return acceptProposedClaims(input);
          if (system.includes("Translate EVERY")) {
            // Apple options are translated individually by the real pipeline.
            if (input.text !== fixture.japanese) {
              const options = sourceTurns([src])[0].menu_options;
              const i = options.findIndex((x: any) => x.text === input.text);
              return {
                speaker: "IVR",
                english: fixture.english.split("\n")[i + 1].split(" — ")[1],
              };
            }
            return { speaker: "Other Party", english: fixture.english };
          }
          return {
            ...extracted,
            task_outcome: fixture.expected_task,
            outcome_evidence: [
              { source_id: "excerpt", quote: fixture.japanese },
            ],
            confirmed_facts: [
              {
                text_it: "La data di riassortimento è sconosciuta.",
                evidence: [{ source_id: "excerpt", quote: fixture.japanese }],
              },
            ],
            next_action: null,
          };
        },
      });
      expect(s.task_outcome).toBe(fixture.expected_task);
      expect(s.transcript.availability).toBe("partial");
      expect(s.transcript.turns[0].english).toBe(fixture.english);
      expect(renderSummary(s).html).not.toContain(fixture.japanese);
    });
  it("includes supported system events, excludes system prompts", async () => {
    const s = await buildSummary(
      row,
      [
        { role: "system", text: "[long silence]" },
        { role: "system", text: "DO NOT INCLUDE PRIVATE INSTRUCTIONS" },
      ],
      { infer: async () => extracted },
    );
    expect(s.transcript.turns).toEqual([
      expect.objectContaining({
        speaker: "System Event",
        english: "[Silence]",
      }),
    ]);
  });
});

describe("Worker notification transaction", () => {
  async function sender() {
    const source = hardenPhoneNotificationEgress(
      patchPhoneSummary(
        readFileSync("tests/fixtures/phone-notifications.original.mjs", "utf8"),
        "./provider.mjs",
      ).source,
    ).replace(/^import[^\n]+\n/, "");
    const { DatabaseSync } = await import("node:sqlite");
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE call_summaries (id TEXT PRIMARY KEY, call_id TEXT, notification_status TEXT,
        notification_attempts INTEGER, notification_next_attempt_at TEXT, notification_last_error TEXT);
    `);
    const delivered: any[] = [];
    const ctx: any = {
      crypto,
      URL,
      console: { log() {}, error() {} },
      MAX_PER_RUN: 5,
      safeError: (e: Error) => e.name,
      prepareNotification: async (_: any, r: any) => ({
        ...renderSummary(await buildSummary(r, [], {})),
        text: "Clean report",
        html: "<!doctype html><p>Clean report</p>",
      }),
      validateAcknowledgement,
      sendSummaryEmail: (env: any, payload: any) =>
        sendSummaryEmail(env, payload, ctx.fetch),
      fetch: async (_: any, init: any) => {
        const data = JSON.parse(init.body);
        delivered.push(data);
        return Response.json({
          ok: true,
          version: 2,
          call_id: data.call_id,
          sent: true,
        });
      },
    };
    vm.createContext(ctx);
    vm.runInContext(source, ctx);
    const db = {
      prepare: (sql: string) => ({
        bind: (...args: any[]) => ({
          run: async () => ({
            meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) },
          }),
          first: async () => sqlite.prepare(sql).get(...args),
        }),
      }),
    };
    return {
      ctx,
      delivered,
      sqlite,
      send: (r: any) => {
        sqlite
          .prepare(
            "INSERT OR IGNORE INTO call_summaries VALUES (?, ?, 'pending', 0, NULL, NULL)",
          )
          .run(r.id, r.call_id);
        return ctx.sendOne(
          {
            CALL_SUMMARY_FORMAT: "v2",
            APPS_SCRIPT_URL: "https://script.google.com/macros/s/test/exec",
            NOTIFICATION_SECRET: "private-secret",
          },
          db,
          r,
        );
      },
    };
  }
  it("atomic claim permits exactly one concurrent delivery, without original instructions", async () => {
    const s = await sender();
    try {
      const r = {
        ...row,
        id: "summary-a",
        outbound_request_id: "request-a",
        instructions: "PRIVATE TASK",
        outbound_status: "completed",
      };
      expect(await Promise.all([s.send(r), s.send(r)])).toEqual([
        "sent",
        "skipped",
      ]);
      expect(s.delivered).toHaveLength(1);
      expect(s.delivered[0].text).toBe("Clean report");
      expect(s.delivered[0].summary).toBeUndefined();
      expect(JSON.stringify(s.delivered[0])).not.toContain("PRIVATE TASK");
    } finally {
      s.sqlite.close();
    }
  });
  it("does not fall back to legacy HTML after v2 contract failure", async () => {
    const s = await sender();
    try {
      s.ctx.fetch = async () => Response.json({ ok: true });
      expect(await s.send({ ...row, id: "summary-b" })).toBe("pending");
    } finally {
      s.sqlite.close();
    }
  });
  it("parks uncertain or repeatedly failing deliveries for manual review", async () => {
    const s = await sender();
    try {
      s.ctx.fetch = async () =>
        Response.json({ ok: false, error: "delivery_outcome_unknown" });
      const uncertain = { ...row, id: "uncertain" };
      expect(await s.send(uncertain)).toBe("review");
      expect(await s.send(uncertain)).toBe("skipped");
      s.sqlite
        .prepare(
          "INSERT INTO call_summaries VALUES (?, ?, 'pending', 11, NULL, NULL)",
        )
        .run("repeated", row.call_id);
      s.ctx.fetch = async () => new Response(null, { status: 503 });
      expect(await s.send({ ...row, id: "repeated" })).toBe("review");
      expect(
        s.sqlite
          .prepare(
            "SELECT notification_status, notification_next_attempt_at, notification_last_error FROM call_summaries ORDER BY id",
          )
          .all(),
      ).toEqual([
        {
          notification_status: "review",
          notification_next_attempt_at: null,
          notification_last_error: "EmailHTTPFailure",
        },
        {
          notification_status: "review",
          notification_next_attempt_at: null,
          notification_last_error: "SummaryDeliveryOutcomeUnknown",
        },
      ]);
    } finally {
      s.sqlite.close();
    }
  });
  it.each([true, false])(
    "an outdated sender cannot finalize or reset a newer lease (acknowledged=%s)",
    async (acknowledged) => {
      const s = await sender();
      try {
        s.ctx.fetch = async () => {
          s.sqlite.exec(
            "UPDATE call_summaries SET notification_attempts = 2, notification_next_attempt_at = datetime('now','+9 minutes')",
          );
          if (!acknowledged) throw new Error("simulated transport failure");
          return Response.json({
            ok: true,
            version: 2,
            call_id: row.call_id,
            sent: true,
          });
        };
        expect(await s.send({ ...row, id: "old-attempt" })).toBe("skipped");
        expect(
          s.sqlite
            .prepare(
              "SELECT notification_status, notification_attempts, notification_last_error FROM call_summaries",
            )
            .get(),
        ).toEqual({
          notification_status: "sending",
          notification_attempts: 2,
          notification_last_error: null,
        });
      } finally {
        s.sqlite.close();
      }
    },
  );
});

const { fetchVoiceEvidence } = await import(
  new URL("../workers/notifications/src/provider.mjs", import.meta.url).href
);
describe("L'ARTE false-confirmation regression", () => {
  const greeting = {
    id: "restaurant",
    role: "user",
    text: "お電話ありがとうございます、すらる手です。",
  };
  const proposal = {
    id: "model",
    role: "assistant",
    text: "2名で、10月29日木曜日の午後6時45分に予約をお願いできますか。",
  };
  const falseResult = () => ({
    ...structuredClone(extracted),
    title_it: "Appuntamento confermato",
    task_outcome: "successful",
    summary_it:
      "Il ristorante ha confermato la prenotazione per due persone il 29 ottobre 2026 alle 18:45 a nome Gianluca. La data, l'ora, il numero di ospiti e il nome sono stati ripetuti correttamente dal ristorante. La prenotazione è stata effettuata senza richiedere ulteriore approvazione.",
    outcome_evidence: [],
    confirmed_facts: [
      {
        text_it: "Prenotazione confermata",
        evidence: [{ source_id: "model", quote: proposal.text }],
      },
    ],
  });
  it.each(["absent", "assistant", "greeting"])(
    "removes the entire false result, not just the outcome badge: %s evidence",
    (kind) => {
      const raw = falseResult();
      if (kind === "assistant")
        raw.outcome_evidence = [
          { source_id: "model", quote: proposal.text },
        ] as any;
      if (kind === "greeting")
        raw.outcome_evidence = [
          { source_id: "restaurant", quote: greeting.text },
        ] as any;
      const x = validateExtraction(raw, sourceTurns([greeting, proposal]));
      expect(x.task_outcome).toBe("unresolved");
      expect(x.title_it).not.toBe("Appuntamento confermato");
      expect(x.summary_it).not.toContain("ha confermato");
      expect(x.confirmed_facts).toEqual([]);
      expect(x.next_action).toBeNull();
    },
  );
  it("uses final zero-output evidence even when inference would invent a confirmation", async () => {
    let extractions = 0;
    const s = await buildSummary(row, [greeting, proposal], {
      complete: true,
      voiceEvidence: { state: "no_model_audio" },
      infer: async (system: string) => {
        if (!system.includes("Translate EVERY")) {
          extractions++;
          return falseResult();
        }
        return { speaker: "Other Party", english: "Available source text." };
      },
    });
    expect(extractions).toBe(0);
    expect(s.task_outcome).toBe("unresolved");
    expect(s.title_it).toBe("Richiesta non trasmessa");
    expect(s.transcript.turns[1].delivery).toBe("not_transmitted");
    const email = renderSummary(s);
    expect(email.subject).not.toContain("confermato");
    expect(email.text).toContain("Richiesta non trasmessa");
    expect(email.text).not.toContain("Available source text.");
    expect(email.html).not.toContain("Available source text.");
  });
  it("uses recipient answers after separate carrier speech while labeling unplayed model turns", async () => {
    const s = await buildSummary(row, messages, {
      complete: true,
      voiceEvidence: { state: "carrier_task_speech_completed" },
      infer: async (system: string, input: any) => {
        if (
          !system.includes("Translate EVERY") &&
          input.operation !== "verify_claims"
        )
          expect(input.turns.map((t: any) => t.role)).toEqual(["user"]);
        return infer(system, input);
      },
    });
    expect(s.task_outcome).toBe("partially_successful");
    expect(s.confirmed_facts).toEqual(["Prodotto esaurito"]);
    expect(s.transcript.turns[0].delivery).toBe("not_transmitted");

    const unresolved = await buildSummary(row, [greeting, proposal], {
      complete: true,
      voiceEvidence: { state: "carrier_task_speech_completed" },
      infer: async (system: string) =>
        system.includes("Translate EVERY")
          ? { speaker: "Other Party", english: "Available source text." }
          : falseResult(),
    });
    expect(unresolved.task_outcome).toBe("unresolved");
    expect(unresolved.title_it).toBe("Esito della richiesta non verificato");
    expect(unresolved.confirmed_facts).toEqual([]);
  });
  it("does not resurrect a legacy false confirmation when no transcript exists", async () => {
    const s = await buildSummary(
      { ...row, summary_it: falseResult().summary_it },
      [],
    );
    expect(s.summary_it).not.toContain("ha confermato");
    expect(s.task_outcome).toBe("unresolved");
  });
  it("does not infer per-turn playback from aggregate nonzero audio or a missing audit", async () => {
    for (const state of ["model_audio_released", "unavailable"]) {
      const s = await buildSummary(row, messages, {
        infer,
        voiceEvidence: { state },
      });
      expect(s.transcript.turns[0].delivery).toBe("unverified");
    }
    const inbound = await buildSummary(
      { ...row, direction: "inbound" },
      messages,
      {
        infer,
        voiceEvidence: { state: "no_model_audio" },
      },
    );
    expect(inbound.transcript.turns[0].delivery).toBeUndefined();
    expect(inbound.task_outcome).toBe("partially_successful");
  });
  it("accepts substantive recipient booking evidence rather than a proposed time", () => {
    const answer = {
      id: "acceptance",
      role: "user",
      text: "10月29日18時45分、2名様、ジャンルカ様でご予約を承りました。",
    };
    const x = validateExtraction(
      {
        ...falseResult(),
        outcome_evidence: [{ source_id: answer.id, quote: answer.text }],
      },
      sourceTurns([proposal, answer]),
    );
    expect(x.task_outcome).toBe("successful");
  });
  it("requires the matching conversation, outbound request and final audit before concluding no output", async () => {
    const r = {
      ...row,
      call_id: "00000000-0000-4000-8000-000000000001",
      outbound_request_id: "request-123",
    };
    const original = {
      id: r.call_id,
      metadata: {
        direction: "outbound",
        outbound_request_id: r.outbound_request_id,
        voice_output_audit_final: "true",
        voice_output_audit: JSON.stringify({
          released_pcm_bytes: 0,
          released_responses: 0,
        }),
      },
    };
    const read = (data: any) =>
      fetchVoiceEvidence({}, r, async () => Response.json({ data }));
    expect(await read(original)).toEqual({ state: "no_model_audio" });
    const withCompletedTaskSpeech = (count: unknown) => ({
      ...original,
      metadata: {
        ...original.metadata,
        voice_output_audit: JSON.stringify({
          released_pcm_bytes: 0,
          released_responses: 0,
          completed_task_speech: count,
        }),
      },
    });
    expect(await read(withCompletedTaskSpeech(1))).toEqual({
      state: "carrier_task_speech_completed",
    });
    expect(await read(withCompletedTaskSpeech(0))).toEqual({
      state: "no_model_audio",
    });
    for (const invalid of [-1, 0.5, "1", null])
      expect(await read(withCompletedTaskSpeech(invalid))).toEqual({
        state: "unavailable",
      });
    for (const m of [
      { outbound_request_id: "other" },
      { voice_output_audit_final: "false" },
      { direction: "inbound" },
      { voice_output_audit: "bad JSON" },
      {
        voice_output_audit: JSON.stringify({
          released_pcm_bytes: 0,
          released_responses: 1,
        }),
      },
    ])
      expect(
        await read({ ...original, metadata: { ...original.metadata, ...m } }),
      ).toEqual({ state: "unavailable" });
    expect(await read({ ...original, id: "different" })).toEqual({
      state: "unavailable",
    });
    expect(
      await fetchVoiceEvidence({}, r, async () => {
        throw Error("offline");
      }),
    ).toEqual({ state: "unavailable" });
  });
});
