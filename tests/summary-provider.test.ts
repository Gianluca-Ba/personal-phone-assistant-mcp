import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
const {
  fetchConversation,
  prepareNotification,
  sendSummaryEmail,
  validateAcknowledgement,
} = await import(
  new URL("../workers/notifications/src/provider.mjs", import.meta.url).href
);

const callId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";
const sentId = "33333333-3333-4333-8333-333333333333";
const legacy = "Vecchia sintesi: conferma una prenotazione mai verificata.";
const otherData = "Contenuto estraneo non presente nella chiamata.";

function notificationDb(direction: "inbound" | "outbound" = "outbound") {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE calls (id TEXT, direction TEXT, created_at TEXT,
      started_at TEXT, ended_at TEXT, status TEXT);
    CREATE TABLE outbound_requests (id TEXT, conversation_id TEXT, status TEXT,
      instructions TEXT, duration_seconds INTEGER, started_at TEXT, answered_at TEXT);
    CREATE TABLE call_summaries (id TEXT, call_id TEXT, summary_it TEXT, outcome TEXT,
      action_required TEXT, notification_status TEXT, notification_attempts INTEGER,
      notification_next_attempt_at TEXT);
  `);
  const addCall = db.prepare(
    "INSERT INTO calls VALUES (?, ?, CURRENT_TIMESTAMP, NULL, NULL, 'completed')",
  );
  addCall.run(callId, direction);
  addCall.run(sentId, "inbound");
  if (direction === "outbound") {
    db.prepare(
      "INSERT INTO outbound_requests VALUES ('request', ?, 'completed', 'Task only', 25, NULL, NULL)",
    ).run(callId);
  }
  db.prepare(
    "INSERT INTO call_summaries VALUES ('summary', ?, ?, NULL, NULL, 'sending', 4, datetime('now','+10 minutes'))",
  ).run(callId, legacy);
  db.prepare(
    "INSERT INTO call_summaries VALUES ('sent', ?, 'storico', NULL, NULL, 'sent', 1, NULL)",
  ).run(sentId);
  const env = {
    "phone-assistant-db": {
      prepare: (sql: string) => ({
        bind: (...parameters: any[]) => ({
          first: async () => db.prepare(sql).get(...parameters),
          run: async () => ({
            meta: {
              changes: Number(db.prepare(sql).run(...parameters).changes),
            },
          }),
        }),
      }),
    },
  };
  const saved = () =>
    db
      .prepare(
        "SELECT summary_it, outcome, action_required FROM call_summaries WHERE id = 'summary'",
      )
      .get()!;
  const claimed = (id = "summary") =>
    db
      .prepare(
        "SELECT id, call_id, notification_attempts, notification_next_attempt_at FROM call_summaries WHERE id = ?",
      )
      .get(id)!;
  return { db, env, saved, claimed };
}

function telnyxMock(
  opts: {
    direction?: "inbound" | "outbound";
    conversation?: string;
    request?: string;
    messageConversation?: string;
    recipient?: string;
  } = {},
) {
  const events: string[] = [];
  const direction = opts.direction ?? "outbound";
  const metadata =
    direction === "outbound"
      ? { direction, outbound_request_id: opts.request ?? "request" }
      : { direction };
  const fetcher: typeof fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    events.push(path);
    if (path.endsWith("/messages")) {
      return Response.json({
        data: [
          {
            id: "original",
            conversation_id: opts.messageConversation ?? callId,
            role: "user",
            text: opts.recipient ?? "Oggi il reparto è chiuso.",
          },
        ],
        meta: { total_pages: 1 },
      });
    }
    return Response.json({
      data: { id: opts.conversation ?? callId, metadata },
    });
  };
  return { events, fetcher };
}

const offlineInfer = async () => {
  throw new Error("offline");
};

describe("notification boundaries", () => {
  const env = {
    APPS_SCRIPT_URL: "https://script.google.com/macros/s/test/exec",
    NOTIFICATION_SECRET: "test-shared-secret",
  };

  it("uses the approved content host only to retrieve the acknowledgement", async () => {
    const requests: { url: string; init?: RequestInit }[] = [];
    const ack = await sendSummaryEmail(
      env,
      { token: "caller-supplied", call_id: callId, summary: "A report" },
      async (url: string, init?: RequestInit) => {
        requests.push({ url, init });
        if (requests.length === 1)
          return new Response(null, {
            status: 302,
            headers: {
              location: "https://script.googleusercontent.com/macros/echo?a=b",
            },
          });
        return Response.json({
          ok: true,
          version: 2,
          call_id: callId,
          sent: true,
        });
      },
    );
    expect(requests.map(({ init }) => init?.method)).toEqual(["POST", "GET"]);
    expect(requests[0].url).toBe(env.APPS_SCRIPT_URL);
    expect(JSON.parse(String(requests[0].init?.body)).token).toBe(
      env.NOTIFICATION_SECRET,
    );
    expect(JSON.parse(String(requests[0].init?.body)).summary).not.toBe(
      "A report",
    );
    expect(requests[1].init).toMatchObject({ redirect: "manual" });
    expect(requests[1].init?.body).toBeUndefined();
    expect(requests[1].init?.headers).toBeUndefined();
    expect(requests[1].init?.signal).toBe(requests[0].init?.signal);
    expect(() => validateAcknowledgement(ack, callId)).not.toThrow();
  });

  it("serializes only the v2 notification contract to the email service", async () => {
    const body = {
      version: 2,
      call_id: callId,
      idempotency_key: `call-summary-v2:${callId}`,
      subject: "Chiamata in uscita",
      text: "Esito del compito.",
      html: "<!doctype html><p>Esito del compito.</p>",
    };
    await sendSummaryEmail(
      env,
      {
        ...body,
        transcript: "raw words",
        summary: "old summary",
        to: "unapproved@example.test",
      },
      async (_url: string, init?: RequestInit) => {
        expect(JSON.parse(String(init?.body))).toEqual({
          ...body,
          token: env.NOTIFICATION_SECRET,
        });
        return Response.json({
          ok: true,
          version: 2,
          call_id: callId,
          sent: true,
        });
      },
    );
  });

  it.each([
    [302, "https://example.invalid/macros/echo", "InvalidScriptRedirect"],
    [
      307,
      "https://script.googleusercontent.com/macros/echo",
      "InvalidScriptRedirect",
    ],
  ])(
    "stops an unexpected redirect (%s) after one request",
    async (status, url, name) => {
      let calls = 0;
      await expect(
        sendSummaryEmail(env, { call_id: callId }, async () => {
          calls++;
          return new Response(null, { status, headers: { location: url } });
        }),
      ).rejects.toMatchObject({ name });
      expect(calls).toBe(1);
    },
  );

  it("marks transcripts partial when the received message budget is exceeded", async () => {
    const data = Array.from({ length: 161 }, (_, index) => ({
      id: String(index),
      role: "user",
      text: "A retained message.",
    }));
    const result = await fetchConversation(
      { TELNYX_API_KEY: "test" },
      callId,
      async () => Response.json({ data, meta: { total_pages: 1 } }),
    );
    expect(result.messages).toHaveLength(160);
    expect(result.complete).toBe(false);
  });
});

describe("shared notification and dashboard summary", () => {
  it("does not translate or mail original turns following an inference failure", async () => {
    const { db, env, claimed } = notificationDb();
    let inferences = 0;
    try {
      const { fetcher } = telnyxMock();
      const prepared = await prepareNotification(env, claimed(), {
        fetcher: async (url: string, init?: RequestInit) =>
          url.endsWith("/messages?page%5Bnumber%5D=1&page%5Bsize%5D=100")
            ? Response.json({
                data: Array.from({ length: 100 }, (_, index) => ({
                  id: String(index),
                  conversation_id: callId,
                  role: "user",
                  text: "A retained message.",
                })),
                meta: { total_pages: 1 },
              })
            : fetcher(url, init),
        infer: async () => {
          inferences++;
          throw new Error("Offline inference");
        },
      });
      expect(inferences).toBe(2);
      expect(prepared.text).not.toContain("A retained message.");
    } finally {
      db.close();
    }
  });

  it("uses the actual outbound call date when a report is imported later", async () => {
    const { db, env, claimed } = notificationDb();
    try {
      db.exec(`
        UPDATE outbound_requests SET started_at = '2020-01-01 15:05:00',
          answered_at = '2020-01-01 15:05:12' WHERE id = 'request';
      `);
      const { fetcher } = telnyxMock();
      const prepared = await prepareNotification(env, claimed(), {
        fetcher,
        infer: offlineInfer,
      });
      expect(prepared.created_at).toBe("2020-01-01T15:05:00.000Z");
      expect(prepared.subject).toMatch(
        /^Riepilogo recuperato — 02\/01\/2020 — /,
      );
      expect(prepared.text).toContain("Chiamata del 02/01/2020, 00:05 JST");
      expect(prepared.text).toContain("Preparato per l’invio il");
    } finally {
      db.close();
    }
  });

  for (const direction of ["inbound", "outbound"] as const) {
    it(`stores the ${direction} report before returning the versioned email, preserving sent history`, async () => {
      const { db, env, saved, claimed } = notificationDb(direction);
      try {
        const { fetcher } = telnyxMock({ direction });
        const prepared = await prepareNotification(
          env,
          { ...claimed(), summary_it: otherData },
          { fetcher, infer: offlineInfer },
        );
        const { summary_it, outcome, action_required } = saved();
        const [title, narrative] = String(summary_it).split("\n\n");
        expect(prepared.text).toContain(title);
        expect(prepared.text).toContain(narrative);
        expect(prepared.text).not.toContain(legacy);
        expect(prepared.text).not.toContain(otherData);
        expect(prepared.text).not.toContain("Oggi il reparto è chiuso.");
        expect(outcome).toBe("unresolved");
        expect(action_required).toBeNull();
        expect(
          db
            .prepare(
              "SELECT summary_it, outcome, notification_status FROM call_summaries WHERE id = 'sent'",
            )
            .get(),
        ).toEqual({
          summary_it: "storico",
          outcome: null,
          notification_status: "sent",
        });
        expect(() =>
          validateAcknowledgement(
            { ok: true, version: 2, call_id: callId, duplicate: true },
            callId,
          ),
        ).not.toThrow();
      } finally {
        db.close();
      }
    });
  }

  for (const input of [
    { conversation: otherId },
    { request: "wrong-request" },
    { direction: "inbound" as const },
    { messageConversation: otherId },
  ]) {
    it(`excludes a mismatched Telnyx ${Object.keys(input)[0]} from the report and email`, async () => {
      const { db, env, saved, claimed } = notificationDb();
      try {
        const { fetcher, events } = telnyxMock({
          ...input,
          recipient: otherData,
        });
        const prepared = await prepareNotification(env, claimed(), {
          fetcher,
          infer: offlineInfer,
        });
        expect(prepared.text).not.toContain(otherData);
        expect(prepared.text).not.toContain(legacy);
        expect(saved().outcome).toBe("unresolved");
        expect(events).toHaveLength("messageConversation" in input ? 2 : 1);
      } finally {
        db.close();
      }
    });
  }

  it("withholds provider lookup when D1 has ambiguous outbound correlation", async () => {
    const { db, env, saved, claimed } = notificationDb();
    try {
      db.prepare(
        "INSERT INTO outbound_requests VALUES ('other-request', ?, 'completed', NULL, NULL, NULL, NULL)",
      ).run(callId);
      const { fetcher, events } = telnyxMock();
      await prepareNotification(env, claimed(), {
        fetcher,
        infer: offlineInfer,
      });
      expect(events).toEqual([]);
      expect(saved().outcome).toBe("unresolved");
    } finally {
      db.close();
    }
  });

  it("does not change the canonical narrative across a notification retry", async () => {
    const { db, env, saved, claimed } = notificationDb();
    try {
      const initial = await prepareNotification(env, claimed(), {
        ...telnyxMock(),
        infer: offlineInfer,
      });
      const canonical = saved();
      db.exec(
        "UPDATE call_summaries SET notification_attempts = 5, notification_next_attempt_at = datetime('now','+9 minutes') WHERE id = 'summary'",
      );
      const retry = await prepareNotification(env, claimed(), {
        ...telnyxMock({ recipient: "Ora dice un'altra cosa." }),
        infer: offlineInfer,
      });
      const [, narrative] = String(canonical.summary_it).split("\n\n");
      expect(saved()).toEqual(canonical);
      expect(retry.subject).toBe(initial.subject);
      expect(retry.text).toContain(narrative);
    } finally {
      db.close();
    }
  });

  it("fails closed when another attempt changes the lease during provider lookup", async () => {
    const { db, env, saved, claimed } = notificationDb();
    try {
      const { fetcher } = telnyxMock();
      await expect(
        prepareNotification(env, claimed(), {
          async fetcher(url: Parameters<typeof fetch>[0]) {
            db.exec(
              "UPDATE call_summaries SET notification_attempts = 5 WHERE id = 'summary'",
            );
            return fetcher(url);
          },
          infer: offlineInfer,
        }),
      ).rejects.toThrow("SummaryPersistenceConflict");
      expect(saved().summary_it).toBe(legacy);
      await expect(
        prepareNotification(
          env,
          { ...claimed(), id: "sent", call_id: sentId },
          { fetcher },
        ),
      ).rejects.toThrow("SummaryLeaseLost");
    } finally {
      db.close();
    }
  });

  it("rejects a stale attempt before accessing Telnyx, even when a newer lease is active", async () => {
    const { db, env, claimed } = notificationDb();
    try {
      const outdated = claimed();
      db.exec(
        "UPDATE call_summaries SET notification_attempts = 5 WHERE id = 'summary'",
      );
      const { fetcher, events } = telnyxMock();
      await expect(
        prepareNotification(env, outdated, { fetcher }),
      ).rejects.toThrow("SummaryLeaseLost");
      expect(events).toEqual([]);
    } finally {
      db.close();
    }
  });

  it.each(["conversation", "messages", "empty"])(
    "allows one scheduled retry for a recent call still being indexed (%s)",
    async (missing) => {
      const { db, env, saved, claimed } = notificationDb();
      try {
        db.exec(
          "UPDATE call_summaries SET notification_attempts = 1 WHERE id = 'summary'",
        );
        const upstream = telnyxMock();
        const fetcher = async (url: Parameters<typeof fetch>[0]) => {
          const atMessages = new URL(String(url)).pathname.endsWith(
            "/messages",
          );
          if (missing === "empty" && atMessages)
            return Response.json({ data: [], meta: { total_pages: 0 } });
          if (
            (missing === "conversation" && !atMessages) ||
            (missing === "messages" && atMessages)
          )
            return new Response(null, { status: 404 });
          return upstream.fetcher(url);
        };
        await expect(
          prepareNotification(env, claimed(), {
            fetcher,
            infer: offlineInfer,
          }),
        ).rejects.toThrow("TranscriptIndexingPending");
        expect(saved().summary_it).toBe(legacy);
        db.exec(
          "UPDATE call_summaries SET notification_attempts = 2 WHERE id = 'summary'",
        );
        await prepareNotification(env, claimed(), {
          fetcher,
          infer: offlineInfer,
        });
        expect(saved().summary_it).not.toBe(legacy);
        expect(saved().outcome).toBe("unresolved");
      } finally {
        db.close();
      }
    },
  );
});
