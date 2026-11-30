import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

const {
  claimSummaryNotification,
  normalizeCarrierStatus,
  reconcileOutbound,
  sendWithinApproval,
} = await import(
  new URL("../workers/phone/src/maintenance.mjs", import.meta.url).href
);

const databases: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  databases.push(sqlite);
  sqlite.exec(`
    CREATE TABLE outbound_requests (id TEXT PRIMARY KEY, telnyx_call_id TEXT, status TEXT,
      started_at TEXT, last_error TEXT, completed_at TEXT);
    CREATE TABLE call_summaries (id TEXT PRIMARY KEY, call_id TEXT, notification_status TEXT,
      notification_attempts INTEGER, notification_next_attempt_at TEXT, notification_last_error TEXT);
  `);
  const db = {
    prepare: (sql: string) => ({
      bind: (
        ...args: Parameters<ReturnType<DatabaseSync["prepare"]>["run"]>
      ) => ({
        first: async () => sqlite.prepare(sql).get(...args) ?? null,
        run: async () => ({
          meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) },
        }),
      }),
    }),
  };
  return {
    sqlite,
    db,
    env: {
      "phone-assistant-db": db,
      TELNYX_API_KEY: "synthetic",
      OUTBOUND_VOICE_APP_ID: "101",
      TELNYX_TEXML_APP_ID: "102",
    },
  };
}

const inactive = () =>
  Response.json({
    data: [],
    meta: { next: null, cursors: { after: null }, total_items: 0 },
  });

it("clears an old unknown result only after both outbound applications are idle", async () => {
  const { sqlite, env } = fixture();
  sqlite.exec(`INSERT INTO outbound_requests VALUES
    ('request', NULL, 'dialing', datetime('now','-11 minutes'), NULL, NULL)`);
  const carrier = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe("https://api.telnyx.com");
    expect(init.method).toBe("GET");
    return inactive();
  });
  expect(await reconcileOutbound(env, carrier)).toBe(true);
  expect(carrier.mock.calls.map(([url]) => url.pathname)).toEqual([
    "/v2/connections/101/active_calls",
    "/v2/connections/102/active_calls",
  ]);
  expect(
    sqlite.prepare("SELECT status,last_error FROM outbound_requests").get(),
  ).toMatchObject({
    status: "failed",
    last_error: "dispatch_outcome_unverified",
  });
  expect(await reconcileOutbound(env, carrier)).toBe(false);
});

it.each([
  () => new Response(null, { status: 503 }),
  () =>
    Response.json({
      data: [{ call_control_id: "active" }],
      meta: { next: null },
    }),
  () => Response.json({ data: [], meta: { next: "/page-two" } }),
  () => Response.json({ data: [] }),
])(
  "keeps admission closed whenever the active-carrier evidence is incomplete",
  async (response) => {
    const { sqlite, env } = fixture();
    sqlite.exec(`INSERT INTO outbound_requests VALUES
    ('request', NULL, 'dialing', datetime('now','-11 minutes'), NULL, NULL)`);
    const carrier = async (url: URL) =>
      url.pathname.includes("/101/") ? inactive() : response();
    expect(await reconcileOutbound(env, carrier)).toBe(false);
    expect(
      sqlite.prepare("SELECT status FROM outbound_requests").get(),
    ).toMatchObject({ status: "dialing" });
  },
);

it("keeps fresh or active calls and respects a terminal callback racing recovery", async () => {
  const { sqlite, env } = fixture();
  sqlite.exec(`INSERT INTO outbound_requests VALUES
    ('request', 'call-id', 'dialing', datetime('now','-1 minute'), NULL, NULL)`);
  const carrier = vi.fn(async () =>
    Response.json({
      data: { call_control_id: "call-id", is_alive: true },
    }),
  );
  expect(await reconcileOutbound(env, carrier)).toBe(false);
  expect(carrier).not.toHaveBeenCalled();
  sqlite.exec(
    "UPDATE outbound_requests SET started_at=datetime('now','-11 minutes')",
  );
  expect(await reconcileOutbound(env, carrier)).toBe(false);
  const terminal = async () => {
    sqlite.exec("UPDATE outbound_requests SET status='completed'");
    return Response.json({
      data: {
        call_control_id: "call-id",
        is_alive: false,
        end_time: new Date().toISOString(),
      },
    });
  };
  expect(await reconcileOutbound(env, terminal)).toBe(false);
  expect(
    sqlite.prepare("SELECT status FROM outbound_requests").get(),
  ).toMatchObject({ status: "completed" });
});

it("checks the deadline at dispatch and consumes no attempt at the exact boundary", async () => {
  vi.spyOn(Date, "now").mockReturnValue(4_000);
  const send = vi.fn(async () => "sent");
  const expire = () => "expired";
  expect(await sendWithinApproval(4_000, send, expire)).toBe("expired");
  expect(send).not.toHaveBeenCalled();
  expect(await sendWithinApproval(4_001, send, expire)).toBe("sent");
  expect(normalizeCarrierStatus("in-progress")).toBe("answered");
  expect(normalizeCarrierStatus("completed")).toBe("completed");
});

it("honors the last notification lease before moving it to review without another send", async () => {
  const { sqlite, db } = fixture();
  const row = { id: "report", call_id: "call" };
  sqlite.exec(
    "INSERT INTO call_summaries VALUES ('report','call','pending',11,NULL,NULL)",
  );
  const attempts = await Promise.all([
    claimSummaryNotification(db, row),
    claimSummaryNotification(db, row),
  ]);
  expect(attempts.filter(Boolean)).toHaveLength(1);
  expect(attempts.find(Boolean)).toMatchObject({ notification_attempts: 12 });
  expect(
    sqlite.prepare("SELECT notification_status FROM call_summaries").get(),
  ).toMatchObject({ notification_status: "sending" });
  sqlite.exec(
    "UPDATE call_summaries SET notification_next_attempt_at=datetime('now','-1 minute')",
  );
  expect(await claimSummaryNotification(db, row)).toBeNull();
  expect(
    sqlite
      .prepare(
        "SELECT notification_status,notification_attempts FROM call_summaries",
      )
      .get(),
  ).toMatchObject({ notification_status: "review", notification_attempts: 12 });
});
