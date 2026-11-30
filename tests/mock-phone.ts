// Local test fixture only. No test ever contacts the production phone Worker.
import { WorkerEntrypoint } from "cloudflare:workers";
type MockEnv = {
  DB: D1Database;
  LEGACY?: { describeTicket: Function; confirmTicket: Function };
};
const mockPhone = {
  async fetch(request: Request, env: MockEnv) {
    const u = new URL(request.url);
    if (u.pathname === "/__legacy") {
      const errors: string[] = [];
      for (const name of ["describeTicket", "confirmTicket"] as const) {
        try {
          await env.LEGACY![name]("old-request", "old-ticket");
        } catch (e) {
          errors.push(e instanceof Error ? e.message : "UNKNOWN");
        }
      }
      return Response.json({ errors });
    }
    if (u.pathname === "/__stats")
      return Response.json(
        await env.DB.prepare(
          "SELECT operation,COUNT(*) AS count FROM mock_events GROUP BY operation",
        ).all(),
      );
    if (u.pathname === "/outbound/requests") {
      if (request.headers.get("Authorization") !== "Bearer test-create")
        return new Response("Forbidden", { status: 401 });
      const b = (await request.json()) as {
        destination_number: string;
        language: string;
        instructions: string;
      };
      const id = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO mock_events VALUES (?)")
        .bind("create")
        .run();
      await env.DB.prepare(
        "INSERT INTO outbound_requests (id,destination_number,instructions,language,status,created_at) VALUES (?,?,?,?,?,?)",
      )
        .bind(
          id,
          b.destination_number,
          b.instructions,
          b.language,
          "pending_approval",
          new Date().toISOString(),
        )
        .run();
      if (b.instructions.includes("SIMULATE_CREATE_UNKNOWN"))
        return new Response("Unknown", { status: 503 });
      return Response.json({ id, status: "pending_approval" });
    }
    if (u.pathname.endsWith("/approve")) {
      if (request.headers.get("Authorization") !== "Bearer test-approve")
        return new Response("Forbidden", { status: 401 });
      const id = u.pathname.split("/")[3];
      await env.DB.prepare("INSERT INTO mock_events VALUES (?)")
        .bind("approve")
        .run();
      const row = await env.DB.prepare(
        "SELECT instructions,destination_number FROM outbound_requests WHERE id=?",
      )
        .bind(id)
        .first<{ instructions: string; destination_number: string }>();
      if (row?.instructions.includes("MOCK_PREFLIGHT_")) {
        let requestId = id,
          code = "provider_insufficient_credit";
        const reason = row.instructions.split("MOCK_PREFLIGHT_")[1];
        if (reason === "wrong_id") requestId = crypto.randomUUID();
        if (reason === "unexpected_code") code = "untrusted diagnostic";
        if (
          reason === "credit_check_unavailable" ||
          reason === "voice_controller_unavailable"
        )
          code = reason;
        if (reason !== "mismatched_row")
          await env.DB.prepare(
            "UPDATE outbound_requests SET status='failed', last_error=?, completed_at=CURRENT_TIMESTAMP WHERE id=?",
          )
            .bind(code, id)
            .run();
        return Response.json(
          {
            id: requestId,
            status: "not_dispatched",
            phase: "voice_preflight",
            code,
          },
          { status: 503 },
        );
      }
      if (row?.instructions.includes("SIMULATE_UNKNOWN"))
        return new Response("Unknown", { status: 503 });
      await env.DB.prepare(
        "UPDATE outbound_requests SET status='dialing' WHERE id=? AND status='pending_approval'",
      )
        .bind(id)
        .run();
      if (row?.instructions.includes("SIMULATE_DISPATCH_UNKNOWN")) {
        await env.DB.prepare(
          "UPDATE outbound_requests SET last_error='fetch_failed' WHERE id=?",
        )
          .bind(id)
          .run();
        return Response.json({ status: "dispatch_unknown" }, { status: 202 });
      }
      return Response.json(
        { id, status: "dialing", destination_number: row?.destination_number },
        { status: 202 },
      );
    }
    return new Response("Not found", { status: 404 });
  },
};
export default mockPhone;

export class PhoneOutbound extends WorkerEntrypoint<MockEnv> {
  async createOutbound(input: {
    destination_number: string;
    language: string;
    instructions: string;
  }) {
    const response = await mockPhone.fetch(
      new Request("https://test.invalid/outbound/requests", {
        method: "POST",
        headers: { Authorization: "Bearer test-create" },
        body: JSON.stringify(input),
      }),
      this.env,
    );
    return {
      status: response.status,
      body: response.ok ? await response.json() : null,
    };
  }

  async approveOutbound({
    id,
    proof,
  }: {
    id: string;
    proof?: { signature: string };
  }) {
    if (!proof || !/^[A-Za-z0-9_-]{43}$/.test(proof.signature))
      return { status: 403, body: null };
    const row = await this.env.DB.prepare(
      "SELECT instructions FROM outbound_requests WHERE id=?",
    )
      .bind(id)
      .first<{ instructions: string }>();
    if (row?.instructions.includes("MOCK_REJECT_GUARDED_LANGUAGE"))
      return { status: 422, body: { code: "OUTBOUND_LANGUAGE_UNAVAILABLE" } };
    if (row?.instructions.includes("MOCK_EXPIRED_PRE_DISPATCH")) {
      const code = "approval_expired_before_dispatch";
      await this.env.DB.prepare(
        "UPDATE outbound_requests SET status='failed', last_error=?, completed_at=CURRENT_TIMESTAMP WHERE id=?",
      )
        .bind(code, id)
        .run();
      return {
        status: 410,
        body: {
          id,
          status: "not_dispatched",
          phase: "approval_deadline",
          code,
        },
      };
    }
    const response = await mockPhone.fetch(
      new Request("https://test.invalid/outbound/requests/" + id + "/approve", {
        method: "POST",
        headers: { Authorization: "Bearer test-approve" },
      }),
      this.env,
    );
    return {
      status: response.status,
      body: response.ok ? await response.json() : null,
    };
  }
}
