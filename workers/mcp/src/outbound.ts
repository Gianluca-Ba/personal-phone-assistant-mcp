import { destinationAllowed, type DestinationEnv } from "./destinations";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
const number = z.string().regex(/^\+[1-9]\d{1,14}$/);
const language = z.enum(["auto", "ja", "it", "en", "pt"]);
const canonicalInstructions = (input: { goal: string; instructions: string }) =>
  `Goal: ${input.goal}\n\n${input.instructions}`;
const creationBody = (input: {
  destination: string;
  language: string;
  goal: string;
  instructions: string;
}) => ({
  destination_number: input.destination,
  language: input.language,
  instructions: canonicalInstructions(input),
});
export const createInput = z
  .object({
    request_key: z.string().uuid(),
    destination: number,
    language,
    goal: z.string().trim().min(1).max(1000),
    instructions: z.string().trim().min(1).max(3000),
  })
  .strict()
  .refine((v) => canonicalInstructions(v).length <= 3000, {
    message:
      "Combined goal and instructions exceed the upstream 3000-character limit",
    path: ["instructions"],
  })
  .refine(
    (v) =>
      new TextEncoder().encode(JSON.stringify(creationBody(v))).byteLength <=
      8192,
    {
      message: "Upstream request body exceeds 8192 bytes",
      path: ["instructions"],
    },
  );
export const approveInput = z
  .object({
    id: z.string().uuid(),
    destination: number,
    language,
    instructions: z.string().min(1).max(10020),
    request_digest: z.string().regex(/^[a-f0-9]{64}$/),
    approval_nonce: z.string().uuid(),
  })
  .strict();
export interface Principal {
  userId: string;
  clientId: string;
  tokenVersion: string;
  scope: string[];
}
export interface OutboundEnv extends DestinationEnv {
  DB: D1Database;
  PHONE_API: Fetcher;
  PHONE_OUTBOUND?: {
    createOutbound(input: ReturnType<typeof creationBody>): Promise<PhoneReply>;
    approveOutbound(
      input: Omit<Snapshot, "state" | "attempted_at"> & { proof: OwnerProof },
    ): Promise<PhoneReply>;
  };
  OUTBOUND_GATE: DurableObjectNamespace<OutboundGate>;
  OWNER_TOKEN_VERSION: string;
  OUTBOUND_ENABLED?: string;
  OUTBOUND_EXECUTION_ENABLED?: string;
  OUTBOUND_CONFIRMATION_POLICY?: string;
  OUTBOUND_REQUIRE_GUARDED_JP?: string;
  OUTBOUND_CONTRACT_VERIFIED?: string;
  OWNER_CLARIFICATION_MODE?: string;
  OWNER_PANEL_ORIGIN?: string;
  OUTBOUND_API_SECRET?: string;
  OUTBOUND_APPROVAL_SECRET?: string;
  OUTBOUND_RATE_LIMIT_PER_HOUR?: string;
  OUTBOUND_APPROVAL_TTL_MINUTES?: string;
}
export type Snapshot = z.infer<typeof approveInput> & {
  owner: string;
  clientId: string;
  created_at: number;
  expires_at: number;
  state: string;
  attempted_at?: number;
};
type SnapshotReceipt = Omit<
  Snapshot,
  "destination" | "instructions" | "request_digest" | "approval_nonce"
>;
type StoredSnapshot = Snapshot | SnapshotReceipt;
type CreationRecord = {
  fingerprint: string;
  resultId?: string;
  result?: Snapshot; // Legacy records retained full details and a plaintext fingerprint.
};
function hasApprovalDetails(snapshot: StoredSnapshot): snapshot is Snapshot {
  return "instructions" in snapshot;
}
function retainedSnapshot(
  snapshot: StoredSnapshot,
  now: number,
): StoredSnapshot {
  if (snapshot.expires_at > now || !hasApprovalDetails(snapshot))
    return snapshot;
  const {
    id,
    owner,
    clientId,
    language,
    created_at,
    expires_at,
    state,
    attempted_at,
  } = snapshot;
  return {
    id,
    owner,
    clientId,
    language,
    created_at,
    expires_at,
    state,
    attempted_at,
  };
}
const ownerProofSchema = z
  .object({
    approved_at: z.string().datetime({ precision: 3 }),
    signature: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  .strict();
export type OwnerProof = z.infer<typeof ownerProofSchema>;
type PhoneReply = { status: number; body: unknown };
const production =
  "https://personal-phone-assistant.barsaglini-gianluca.workers.dev";
const ownerOrigin =
  "https://personal-phone-assistant-owner.barsaglini-gianluca.workers.dev";
const proofLifetimeMs = 5 * 60_000;
export const enabled = (env: OutboundEnv) =>
  env.OUTBOUND_ENABLED === "true" && env.OUTBOUND_CONTRACT_VERIFIED === "true";
export const usesOwnerApproval = (env: OutboundEnv) =>
  env.OUTBOUND_CONFIRMATION_POLICY === "owner-portal-v1";
export const requiresGuardedJapanese = (env: OutboundEnv) =>
  env.OUTBOUND_REQUIRE_GUARDED_JP === "true";
export const outboundExecutionAvailable = (env: OutboundEnv) =>
  enabled(env) &&
  env.OUTBOUND_EXECUTION_ENABLED === "true" &&
  (usesOwnerApproval(env)
    ? !!env.PHONE_OUTBOUND
    : env.OUTBOUND_CONFIRMATION_POLICY === "conversation-policy-v1" &&
      !!env.OUTBOUND_APPROVAL_SECRET &&
      env.OUTBOUND_APPROVAL_SECRET !== env.OUTBOUND_API_SECRET);
export const ownerApprovalUrl = (id: string) =>
  ownerOrigin + "/owner/approvazioni/" + id;
const responseOk = (status: number) => status >= 200 && status < 300;
function currentOwnerProof(
  proof: OwnerProof | undefined,
  snapshot: SnapshotReceipt,
) {
  const at = proof ? Date.parse(proof.approved_at) : NaN;
  const now = Date.now();
  return (
    !!proof &&
    at >= snapshot.created_at &&
    at <= now + 5_000 &&
    now - at < proofLifetimeMs &&
    at < snapshot.expires_at &&
    now < snapshot.expires_at
  );
}
function fail(code: string): never {
  throw new Error(code);
}
async function sha256(value: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
function approvalTtl(env: OutboundEnv): number {
  const value = env.OUTBOUND_APPROVAL_TTL_MINUTES ?? "10";
  if (!/^[0-9]+$/.test(value)) fail("INVALID_APPROVAL_TTL");
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 30)
    fail("INVALID_APPROVAL_TTL");
  return minutes * 60000;
}
const preflightRejection = z
  .object({
    id: z.string().uuid(),
    status: z.literal("not_dispatched"),
    phase: z.enum(["voice_preflight", "approval_deadline"]),
    code: z.enum([
      "provider_insufficient_credit",
      "credit_check_unavailable",
      "voice_controller_unavailable",
      "approval_expired_before_dispatch",
    ]),
  })
  .strict()
  .refine(
    ({ phase, code }) =>
      (phase === "approval_deadline") ===
      (code === "approval_expired_before_dispatch"),
  );
export class OutboundGate extends DurableObject<OutboundEnv> {
  private async loadSnapshot() {
    return this.ctx.storage.transaction(async (storage) => {
      const snapshot = await storage.get<StoredSnapshot>("snapshot");
      if (!snapshot) return undefined;
      const now = Date.now();
      const retained = retainedSnapshot(snapshot, now);
      if (retained !== snapshot) await storage.put("snapshot", retained);
      const proof = await storage.get<OwnerProof>("ownerApproval");
      const validProof = currentOwnerProof(proof, snapshot);
      if (proof && !validProof) await storage.delete("ownerApproval");
      if (snapshot.expires_at > now) {
        const cleanupAt =
          validProof && proof
            ? Math.min(
                snapshot.expires_at,
                Date.parse(proof.approved_at) + proofLifetimeMs,
              )
            : snapshot.expires_at;
        if ((await storage.getAlarm()) !== cleanupAt)
          await storage.setAlarm(cleanupAt);
      } else if (await storage.getAlarm()) {
        await storage.deleteAlarm();
      }
      return retained;
    });
  }

  async alarm() {
    await this.loadSnapshot();
  }

  private authorize(p: Principal, scope: string) {
    if (
      !p ||
      p.userId !== "owner" ||
      !p.clientId ||
      p.tokenVersion !== this.env.OWNER_TOKEN_VERSION ||
      !p.scope?.includes(scope)
    )
      fail("NOT_AUTHORIZED");
  }
  private allowed(destination: string) {
    return destinationAllowed(destination, this.env);
  }

  private configured() {
    if (!enabled(this.env)) fail("OUTBOUND_DISABLED");
  }
  private checkLanguage(value: Snapshot["language"]) {
    if (requiresGuardedJapanese(this.env) && value !== "ja")
      fail("OUTBOUND_LANGUAGE_UNAVAILABLE");
  }
  private async audit(code: string) {
    await this.ctx.storage.transaction(async (s) => {
      const log = (await s.get<{ at: number; code: string }[]>("audit")) ?? [];
      await s.put("audit", [...log.slice(-49), { at: Date.now(), code }]);
    });
  }
  async rateLimit(p: Principal, operation: "create" | "approve") {
    this.authorize(p, operation === "create" ? "calls:write" : "calls:execute");
    const limit = Number(this.env.OUTBOUND_RATE_LIMIT_PER_HOUR ?? "5");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      fail("INVALID_RATE_LIMIT");
    await this.ctx.storage.transaction(async (s) => {
      const hour = Math.floor(Date.now() / 3600000),
        key = `rate:${operation}`;
      const old = await s.get<{ hour: number; count: number }>(key);
      const count = old?.hour === hour ? old.count : 0;
      if (count >= limit) fail("RATE_LIMITED");
      await s.put(key, { hour, count: count + 1 });
    });
  }
  private quota(p: Principal, operation: "create" | "approve") {
    return this.env.OUTBOUND_GATE.get(
      this.env.OUTBOUND_GATE.idFromName(`quota:${p.userId}`),
    ).rateLimit(p, operation);
  }
  async create(raw: z.infer<typeof createInput>, p: Principal) {
    const input = createInput.parse(raw);
    this.authorize(p, "calls:write");
    this.configured();
    this.checkLanguage(input.language);
    // Validate before creating an upstream row. Existing snapshots are never
    // renewed, even if the configuration changes after their creation.
    approvalTtl(this.env);
    const privateRoute = usesOwnerApproval(this.env);
    if (
      !(privateRoute
        ? this.env.PHONE_OUTBOUND
        : this.env.OUTBOUND_API_SECRET) ||
      !this.allowed(input.destination)
    )
      fail("DESTINATION_OR_CREDENTIAL_DENIED");
    const identity = JSON.stringify({
      input,
      owner: p.userId,
      clientId: p.clientId,
    });
    const fingerprint = await sha256(identity);
    // Requests denied by the shared quota must not persist a per-key record.
    // Serialize quota admission for this key so concurrent retries use one slot.
    const admission = await this.ctx.blockConcurrencyWhile(async () => {
      const previous = await this.ctx.storage.get<CreationRecord>("creation");
      if (previous) return { previous };
      try {
        await this.quota(p, "create");
      } catch (error) {
        return { error };
      }
      await this.ctx.storage.put("creation", { fingerprint });
      return { previous: null };
    });
    if ("error" in admission) throw admission.error;
    const old = admission.previous;
    if (old) {
      const legacyFingerprint = !/^[a-f0-9]{64}$/.test(old.fingerprint);
      const storedFingerprint = legacyFingerprint
        ? await sha256(old.fingerprint)
        : old.fingerprint;
      const resultId = old.resultId ?? old.result?.id;
      if (legacyFingerprint || old.result)
        await this.ctx.storage.put("creation", {
          fingerprint: storedFingerprint,
          resultId,
        });
      if (storedFingerprint !== fingerprint) fail("IDEMPOTENCY_CONFLICT");
      if (resultId)
        return this.env.OUTBOUND_GATE.get(
          this.env.OUTBOUND_GATE.idFromName(`approval:${resultId}`),
        ).creationResult(resultId, p);
      fail("CREATION_OUTCOME_UNKNOWN");
    }
    try {
      const instructions = canonicalInstructions(input);
      const body = creationBody(input);
      const response = privateRoute
        ? await this.env.PHONE_OUTBOUND!.createOutbound(body)
        : await this.legacyPhoneRequest(
            "/outbound/requests",
            this.env.OUTBOUND_API_SECRET!,
            body,
          );
      if ([400, 401, 413, 422].includes(response.status)) {
        // Verified upstream rejects these before INSERT. The same key can be
        // retried after fixing credentials/input; ambiguous outcomes stay locked.
        await this.ctx.storage.delete("creation");
        fail(
          response.status === 401
            ? "CREATION_CREDENTIAL_REJECTED"
            : "CREATION_INPUT_REJECTED",
        );
      }
      if (!responseOk(response.status)) fail("CREATION_OUTCOME_UNKNOWN");
      const payload = z
        .object({
          id: z.string().uuid(),
          status: z.literal("pending_approval"),
        })
        .parse(response.body);
      const result = await this.env.OUTBOUND_GATE.get(
        this.env.OUTBOUND_GATE.idFromName(`approval:${payload.id}`),
      ).register(
        {
          id: payload.id,
          destination: input.destination,
          language: input.language,
          instructions,
        },
        p,
      );
      await this.ctx.storage.put("creation", {
        fingerprint,
        resultId: result.id,
      });
      await this.audit("CREATED_PENDING_APPROVAL");
      return result;
    } catch (e) {
      await this.audit("CREATION_FAILED_OR_UNKNOWN");
      throw e;
    }
  }
  async creationResult(id: string, p: Principal): Promise<Snapshot> {
    this.authorize(p, "calls:write");
    const snapshot = await this.loadSnapshot();
    if (!snapshot || snapshot.id !== id) fail("CREATION_OUTCOME_UNKNOWN");
    if (snapshot.owner !== p.userId || snapshot.clientId !== p.clientId)
      fail("REQUEST_OWNER_MISMATCH");
    if (!hasApprovalDetails(snapshot)) fail("APPROVAL_EXPIRED");
    return snapshot;
  }
  async register(
    input: Pick<Snapshot, "id" | "destination" | "language" | "instructions">,
    p: Principal,
  ) {
    this.authorize(p, "calls:write");
    this.configured();
    this.checkLanguage(input.language);
    z.object({
      id: z.string().uuid(),
      destination: number,
      language,
      instructions: z.string().min(1).max(10020),
    })
      .strict()
      .parse(input);
    const row = await this.pending(input.id);
    if (
      row.destination !== input.destination ||
      row.language !== input.language ||
      row.instructions !== input.instructions
    )
      fail("UPSTREAM_REQUEST_MISMATCH");
    const stored = await this.loadSnapshot();
    if (stored) {
      if (!hasApprovalDetails(stored)) fail("APPROVAL_EXPIRED");
      if (
        stored.owner !== p.userId ||
        stored.clientId !== p.clientId ||
        stored.destination !== input.destination ||
        stored.language !== input.language ||
        stored.instructions !== input.instructions
      )
        fail("REQUEST_ALREADY_BOUND");
      return stored;
    }
    const created_at = Date.now(),
      expires_at = created_at + approvalTtl(this.env),
      approval_nonce = crypto.randomUUID();
    const canonical = JSON.stringify({
      id: input.id,
      destination: input.destination,
      language: input.language,
      instructions: input.instructions,
      owner: p.userId,
      clientId: p.clientId,
      created_at,
      expires_at,
      approval_nonce,
    });
    const request_digest = await sha256(canonical);
    const snapshot: Snapshot = {
      ...input,
      owner: p.userId,
      clientId: p.clientId,
      created_at,
      expires_at,
      approval_nonce,
      request_digest,
      state: "pending_approval",
    };
    return this.ctx.storage.transaction(async (s) => {
      if (await s.get("snapshot")) fail("REQUEST_ALREADY_BOUND");
      await s.put("snapshot", snapshot);
      await s.put("audit", [{ at: Date.now(), code: "REQUEST_BOUND" }]);
      await s.setAlarm(snapshot.expires_at);
      return snapshot;
    });
  }
  private async pending(id: string) {
    const row = await this.env.DB.withSession("first-primary")
      .prepare(
        "SELECT id,destination_number AS destination,instructions,language,status FROM outbound_requests WHERE id=?",
      )
      .bind(id)
      .first<{
        id: string;
        destination: string;
        instructions: string;
        language: string;
        status: string;
      }>();
    if (!row || row.status !== "pending_approval") fail("NOT_PENDING_APPROVAL");
    if (!this.allowed(row!.destination)) fail("DESTINATION_NOT_ALLOWED");
    return row!;
  }
  private async legacyPhoneRequest(
    path: string,
    secret: string,
    body?: ReturnType<typeof creationBody>,
  ): Promise<PhoneReply> {
    const response = await this.env.PHONE_API.fetch(production + path, {
      method: "POST",
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${secret}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(body ? 15000 : 45000),
    });
    // Some rejects are deliberately plain text; only successful responses and
    // provider preflight receipts need a JSON body.
    const payload =
      responseOk(response.status) || (response.status === 503 && !body)
        ? await response.json()
        : null;
    return { status: response.status, body: payload };
  }
  async describeOwnerApproval(id: string) {
    if (!usesOwnerApproval(this.env) || !outboundExecutionAvailable(this.env))
      return null;
    const snapshot = await this.loadSnapshot();
    if (
      !snapshot ||
      !hasApprovalDetails(snapshot) ||
      (requiresGuardedJapanese(this.env) && snapshot.language !== "ja") ||
      snapshot.id !== id ||
      snapshot.state !== "pending_approval" ||
      snapshot.expires_at <= Date.now()
    )
      return null;
    const row = await this.pending(id);
    if (
      row.destination !== snapshot.destination ||
      row.language !== snapshot.language ||
      row.instructions !== snapshot.instructions
    )
      return null;
    return snapshot;
  }
  async recordOwnerApproval(id: string, digest: string, raw: OwnerProof) {
    const parsed = ownerProofSchema.safeParse(raw);
    if (!parsed.success || !(await this.describeOwnerApproval(id)))
      return false;
    const proof = parsed.data;
    return this.ctx.storage.transaction(async (storage) => {
      const snapshot = await storage.get<StoredSnapshot>("snapshot");
      if (
        !snapshot ||
        !hasApprovalDetails(snapshot) ||
        snapshot.id !== id ||
        snapshot.request_digest !== digest ||
        snapshot.state !== "pending_approval" ||
        !currentOwnerProof(proof, snapshot) ||
        (await storage.get("execution"))
      )
        return false;
      await storage.put("ownerApproval", proof);
      await storage.setAlarm(
        Math.min(
          snapshot.expires_at,
          Date.parse(proof.approved_at) + proofLifetimeMs,
        ),
      );
      return true;
    });
  }
  async approve(raw: z.infer<typeof approveInput>, p: Principal) {
    const input = approveInput.parse(raw);
    this.authorize(p, "calls:execute");
    if (this.env.OUTBOUND_EXECUTION_ENABLED !== "true")
      fail("OUTBOUND_APPROVAL_DISABLED");
    this.configured();
    const privateRoute = usesOwnerApproval(this.env);
    if (
      !privateRoute &&
      this.env.OUTBOUND_CONFIRMATION_POLICY !== "conversation-policy-v1"
    )
      fail("INVALID_CONFIRMATION_POLICY");
    if (privateRoute && !this.env.PHONE_OUTBOUND)
      fail("PRIVATE_OUTBOUND_BINDING_REQUIRED");
    const snapshot = await this.loadSnapshot();
    if (!snapshot) fail("REQUEST_NOT_BOUND");
    const s = snapshot!;
    if (s.owner !== p.userId || s.clientId !== p.clientId)
      fail("REQUEST_OWNER_MISMATCH");
    if (!hasApprovalDetails(s) || s.expires_at <= Date.now())
      fail("APPROVAL_EXPIRED");
    this.checkLanguage(s.language);
    if (
      s.state !== "pending_approval" ||
      (await this.ctx.storage.get("execution"))
    )
      fail("ALREADY_SUBMITTED_OR_UNKNOWN");
    for (const key of [
      "id",
      "destination",
      "language",
      "instructions",
      "request_digest",
      "approval_nonce",
    ] as const)
      if (input[key] !== s[key]) fail("APPROVAL_REQUEST_MISMATCH");
    const row = await this.pending(s.id);
    if (
      row.destination !== s.destination ||
      row.language !== s.language ||
      row.instructions !== s.instructions
    )
      fail("REQUEST_CHANGED");
    if (!privateRoute && !outboundExecutionAvailable(this.env))
      fail("SEPARATE_APPROVAL_CREDENTIAL_REQUIRED");
    if (
      privateRoute &&
      !currentOwnerProof(
        await this.ctx.storage.get<OwnerProof>("ownerApproval"),
        s,
      )
    )
      fail("OWNER_CONFIRMATION_REQUIRED");
    await this.quota(p, "approve");
    const proof = await this.ctx.storage.transaction(async (storage) => {
      const current = await storage.get<StoredSnapshot>("snapshot");
      if (
        !current ||
        current.state !== "pending_approval" ||
        (await storage.get("execution"))
      )
        fail("ALREADY_SUBMITTED_OR_UNKNOWN");
      if (!hasApprovalDetails(current) || current.expires_at <= Date.now())
        fail("APPROVAL_EXPIRED");
      const ownerProof = privateRoute
        ? await storage.get<OwnerProof>("ownerApproval")
        : undefined;
      if (privateRoute && !currentOwnerProof(ownerProof, current))
        fail("OWNER_CONFIRMATION_REQUIRED");
      await storage.put("execution", { id: s.id, state: "submitting" });
      await storage.put("snapshot", {
        ...current,
        state: "submitting",
        attempted_at: Date.now(),
      });
      if (privateRoute) {
        await storage.delete("ownerApproval");
        await storage.setAlarm(current.expires_at);
      }
      return ownerProof;
    });
    await this.audit("SUBMITTING");
    let preflightReason: string | undefined;
    try {
      const response = privateRoute
        ? await this.env.PHONE_OUTBOUND!.approveOutbound({
            ...input,
            owner: s.owner,
            clientId: s.clientId,
            created_at: s.created_at,
            expires_at: s.expires_at,
            proof: proof!,
          })
        : await this.legacyPhoneRequest(
            `/outbound/requests/${s.id}/approve`,
            this.env.OUTBOUND_APPROVAL_SECRET!,
          );
      // The trusted Phone service binding emits this receipt only before its
      // single provider POST. Independently corroborate its exact primary row.
      if (
        privateRoute &&
        response.status === 422 &&
        z
          .object({ code: z.literal("OUTBOUND_LANGUAGE_UNAVAILABLE") })
          .safeParse(response.body).success
      ) {
        preflightReason = "outbound_language_unavailable";
      } else if (
        response.status === 503 ||
        (privateRoute && response.status === 410)
      ) {
        const refusal = preflightRejection.parse(response.body);
        if (
          (response.status === 410) !==
          (refusal.phase === "approval_deadline")
        )
          throw new Error("preflight phase mismatch");
        if (refusal.id !== s.id) throw new Error("preflight receipt mismatch");
        const evidence = await this.env.DB.withSession("first-primary")
          .prepare(
            "SELECT id FROM outbound_requests WHERE id=? AND status='failed' AND last_error=? AND completed_at IS NOT NULL AND telnyx_call_id IS NULL AND answered_at IS NULL",
          )
          .bind(s.id, refusal.code)
          .first();
        if (!evidence) throw new Error("preflight state mismatch");
        preflightReason = refusal.code;
      } else {
        if (!responseOk(response.status)) throw new Error("upstream");
        const accepted = z
          .object({
            id: z.string().uuid(),
            status: z.literal("dialing"),
            destination_number: number,
          })
          .parse(response.body);
        if (
          accepted.id !== s.id ||
          accepted.destination_number !== s.destination
        )
          throw new Error("upstream mismatch");
      }
      const state = preflightReason ? "not_dispatched" : "submitted";
      await this.ctx.storage.transaction(async (storage) => {
        await storage.put("execution", { id: s.id, state });
        await storage.put(
          "snapshot",
          retainedSnapshot(
            {
              ...s,
              state,
              attempted_at: Date.now(),
            },
            Date.now(),
          ),
        );
      });
      await this.audit(
        preflightReason ? "PREFLIGHT_NOT_DISPATCHED" : "SUBMITTED",
      );
    } catch {
      await this.ctx.storage.transaction(async (storage) => {
        await storage.put("execution", { id: s.id, state: "unknown" });
        await storage.put(
          "snapshot",
          retainedSnapshot(
            {
              ...s,
              state: "unknown",
              attempted_at: Date.now(),
            },
            Date.now(),
          ),
        );
      });
      await this.audit("OUTCOME_UNKNOWN");
      fail("APPROVAL_OUTCOME_UNKNOWN_DO_NOT_RETRY");
    }
    if (preflightReason === "outbound_language_unavailable")
      fail("OUTBOUND_LANGUAGE_UNAVAILABLE");
    if (preflightReason)
      fail("APPROVAL_NOT_DISPATCHED_" + preflightReason.toUpperCase());
    return {
      id: s.id,
      state: "submitted",
      ...this.ownerPanel(s),
      message:
        "Approval submitted. Read get_outbound_status for the actual call outcome.",
    };
  }
  private ownerPanel(s: SnapshotReceipt) {
    const origin = this.env.OWNER_PANEL_ORIGIN;
    if (
      s.language !== "ja" ||
      this.env.OWNER_CLARIFICATION_MODE !== "staging" ||
      !origin
    )
      return {};
    const url = URL.parse(origin);
    if (!url || url.protocol !== "https:" || url.origin !== origin) return {};
    return { owner_clarification_panel: origin + "/owner/calls/" + s.id };
  }
  async status(p: Principal) {
    this.authorize(p, "calls:read");
    const s = await this.loadSnapshot();
    if (!s) return { state: "unmanaged" };
    if (s.owner !== p.userId || s.clientId !== p.clientId)
      fail("REQUEST_OWNER_MISMATCH");
    const row = await this.env.DB.withSession("first-primary")
      .prepare(
        "SELECT status,telnyx_call_id,answered_at,completed_at,duration_seconds,last_error FROM outbound_requests WHERE id=?",
      )
      .bind(s.id)
      .first<{
        status: string;
        telnyx_call_id: string | null;
        answered_at: string | null;
        completed_at: string | null;
        duration_seconds: number | null;
        last_error: string | null;
      }>();
    const terminal = row?.status === "completed" || row?.status === "failed";
    const state = terminal
      ? row.status
      : row?.status === "dialing"
        ? row.telnyx_call_id || row.answered_at
          ? "calling"
          : row.last_error || s.state === "unknown"
            ? "unknown"
            : "submitted"
        : s.state === "pending_approval" && s.expires_at <= Date.now()
          ? "expired"
          : s.state;
    const unsupportedPendingLanguage =
      state === "pending_approval" &&
      requiresGuardedJapanese(this.env) &&
      s.language !== "ja";
    return {
      id: s.id,
      state,
      ...(state === "pending_approval" &&
      !unsupportedPendingLanguage &&
      usesOwnerApproval(this.env)
        ? {
            owner_approval_url: ownerApprovalUrl(s.id),
            owner_confirmation_recorded: currentOwnerProof(
              await this.ctx.storage.get<OwnerProof>("ownerApproval"),
              s,
            ),
          }
        : {}),
      ...(state === "calling" || state === "submitted"
        ? this.ownerPanel(s)
        : {}),
      control_state: s.state,
      phone_state: row?.status ?? "missing",
      answered_at: row?.answered_at ?? null,
      completed_at: row?.completed_at ?? null,
      duration_seconds: row?.duration_seconds ?? null,
      last_error: row?.last_error ?? null,
      ...(row?.last_error === "carrier_ended_outcome_unverified"
        ? {
            outcome_note:
              "The carrier ended the call. The task outcome was not verified.",
          }
        : row?.last_error === "dispatch_outcome_unverified"
          ? {
              outcome_note:
                "Call dispatch could not be verified. Do not retry this request.",
            }
          : unsupportedPendingLanguage
            ? {
                outcome_note:
                  "This request cannot be dispatched. Outbound currently supports Japanese (ja) only.",
              }
            : {}),
      created_at: s.created_at,
      expires_at: s.expires_at,
      attempted_at: s.attempted_at,
      audit: (await this.ctx.storage.get("audit")) ?? [],
    };
  }
}
