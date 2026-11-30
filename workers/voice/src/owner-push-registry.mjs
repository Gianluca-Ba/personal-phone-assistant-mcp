// Private single-owner Durable Object. Public authentication and same-origin
// checks happen in the owner panel. This object exposes no public route.
import {
  applePushEndpoint,
  createPushRequest,
  createTestPushRequest,
  createVapidTicket,
  decodePushKey,
  validatePushSubscription,
} from "./owner-push-delivery.mjs";

const deviceKey = "device";
const deviceLimit = 5;
const attemptsKey = "recent-attempts";
const pilotKey = "apple-pilot-consumed";
const manualAttemptsKey = "manual-test-attempts/v1";
const manualTicketKey = "manual-test-vapid/v1";
const manualCooldown = 30000;
const manualWindow = 60 * 60000;
const manualHourlyLimit = 8;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const knownKinds = Object.freeze(["iphone", "ipad", "mac"]);
const deviceId = (row) => row.id ?? row.revision;
const reply = (status) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });
const state = (subscribed) =>
  Response.json({ subscribed }, { headers: { "Cache-Control": "no-store" } });
const aad = new TextEncoder().encode("owner-push:primary/device/v1");
const ticketAad = new TextEncoder().encode(
  "owner-push:primary/manual-ticket/v1",
);

async function parseSmallJson(request) {
  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json")
    throw Error("Invalid input");
  const chunks = [],
    reader = request.body?.getReader();
  if (!reader) throw Error("Invalid input");
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.length;
    if (size > 4096) {
      await reader.cancel();
      throw Error("Oversize input");
    }
    chunks.push(part.value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export class OwnerPushRegistry {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.env = env;
    this.now = () => Date.now();
  }
  async deviceCipher() {
    const value = this.env.OWNER_PUSH_STORAGE_KEY;
    if (
      !value ||
      value === this.env.OWNER_PUSH_VAPID_PRIVATE_KEY ||
      value === this.env.OWNER_PANEL_SECRET
    )
      throw Error("Invalid storage configuration");
    return crypto.subtle.importKey(
      "raw",
      decodePushKey(value, 32),
      "AES-GCM",
      false,
      ["encrypt", "decrypt"],
    );
  }
  async seal(value, domain = aad) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: domain },
      await this.deviceCipher(),
      new TextEncoder().encode(JSON.stringify(value)),
    );
    return {
      revision: crypto.randomUUID(),
      iv: Buffer.from(iv).toString("base64url"),
      ciphertext: Buffer.from(cipher).toString("base64url"),
    };
  }
  async open(row, domain = aad) {
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: Buffer.from(row.iv, "base64url"),
        additionalData: domain,
      },
      await this.deviceCipher(),
      Buffer.from(row.ciphertext, "base64url"),
    );
    return JSON.parse(new TextDecoder().decode(plain));
  }
  async deviceRows(storage = this.storage) {
    // Earlier installations stored one sealed row under the same key.
    const saved = await storage.get(deviceKey);
    return Array.isArray(saved) ? saved : saved ? [saved] : [];
  }
  async devices() {
    const rows = await this.deviceRows();
    const devices = await Promise.all(
      rows.map(async (row) => ({ row, device: await this.open(row) })),
    );
    const now = this.now();
    return {
      rows,
      active: devices.filter(
        ({ device }) =>
          device.expirationTime === null || device.expirationTime > now,
      ),
    };
  }
  async removeMatchingDevice(matches) {
    await this.storage.transaction(async (tx) => {
      const rows = await this.deviceRows(tx);
      const kept = rows.filter((row) => !matches(row));
      if (kept.length === rows.length) return;
      if (kept.length) await tx.put(deviceKey, kept);
      else await tx.delete(deviceKey);
    });
  }
  async enroll(device, kind) {
    const sealed = await this.seal(device);
    // Decrypt outside the storage transaction. Check its exact snapshot before
    // writing so concurrent enrollment and revocation preserve the other rows.
    for (let attempt = 0; attempt <= deviceLimit + 2; attempt++) {
      const { rows, active } = await this.devices();
      const index = active.findIndex(
        (item) => item.device.endpoint === device.endpoint,
      );
      const old = active[index]?.device;
      const previous = active[index]?.row;
      if (
        old?.keys.auth === device.keys.auth &&
        old.keys.p256dh === device.keys.p256dh &&
        old.expirationTime === device.expirationTime &&
        (!kind || previous.kind)
      )
        return reply(204);
      if (!old && active.length >= deviceLimit) return reply(409);
      const next = active.map(({ row }) => row);
      const enrollment = {
        ...sealed,
        id: previous ? deviceId(previous) : sealed.revision,
        enrolledAt: previous ? (previous.enrolledAt ?? null) : this.now(),
        kind: previous?.kind ?? kind,
      };
      if (index >= 0) next[index] = enrollment;
      else next.push(enrollment);
      const enrolled = await this.storage.transaction(async (tx) => {
        const current = await this.deviceRows(tx);
        if (
          current.length !== rows.length ||
          current.some((row, i) => row.revision !== rows[i].revision)
        )
          return false;
        await tx.put(deviceKey, next);
        return true;
      });
      if (enrolled) return reply(204);
    }
    return reply(503);
  }
  async fetch(request) {
    const u = new URL(request.url),
      env = this.env;
    const production = env.OWNER_PORTAL_MODE === "production";
    const enabled = production
      ? env.OWNER_PUSH_TEST_ENABLED === "true"
      : env.OWNER_CLARIFICATION_MODE === "staging" &&
        env.OWNER_PUSH_MODE === "staging";
    if (u.origin !== "https://owner-push.internal" || u.search || !enabled)
      return reply(404);
    const path = u.pathname;
    if (!production && path === "/subscription/devices")
      return this.manageDevices(request);
    const action = production ? "/subscription/test" : "/notify";
    if (!["/subscription", "/subscription/status", action].includes(path))
      return reply(404);
    if (
      path === "/subscription"
        ? !["GET", "PUT", "DELETE"].includes(request.method)
        : request.method !== "POST"
    )
      return reply(405);
    let input;
    if (request.method !== "GET") {
      try {
        input = await parseSmallJson(request);
      } catch {
        return reply(400);
      }
    }
    try {
      if (path === "/notify") return await this.notify(input);
      if (path === "/subscription/test") {
        if (!input || Object.keys(input).length !== 1) return reply(400);
        const endpoint = applePushEndpoint(input.endpoint);
        return endpoint ? await this.sendManualTest(endpoint) : reply(400);
      }
      if (request.method === "PUT") {
        let device;
        try {
          device = await validatePushSubscription(input, this.now());
        } catch {
          return reply(400);
        }
        const deviceKind = request.headers.get("X-Owner-Device-Kind");
        return await this.enroll(
          device,
          knownKinds.includes(deviceKind) ? deviceKind : null,
        );
      }
      const endpoint =
        request.method === "GET" ? null : applePushEndpoint(input?.endpoint);
      if (request.method !== "GET" && !endpoint) return reply(400);
      const { active } = await this.devices();
      const saved =
        request.method === "GET"
          ? active[0]
          : active.find(({ device }) => device.endpoint === endpoint);
      if (request.method === "DELETE") {
        if (saved)
          await this.removeMatchingDevice(
            (row) => row.revision === saved.row.revision,
          );
        return reply(204);
      }
      return state(!!saved);
    } catch {
      return reply(503);
    }
  }

  async manualVapidTicket(now) {
    const publicKey = this.env.OWNER_PUSH_VAPID_PUBLIC_KEY;
    const stored = await this.storage.get(manualTicketKey);
    if (stored && stored.publicKey === publicKey) {
      const ticket = await this.open(stored, ticketAad);
      if (ticket.renewAt > now) return ticket;
    }
    const ticket = await createVapidTicket(
      {
        ...this.env,
        OWNER_PUSH_VAPID_SUBJECT: this.env.OWNER_PANEL_ORIGIN + "/owner/",
      },
      now,
    );
    const sealed = await this.seal(ticket, ticketAad);
    await this.storage.put(manualTicketKey, { ...sealed, publicKey });
    return ticket;
  }

  async sendManualTest(endpoint) {
    const { active } = await this.devices();
    const saved = active.find(({ device }) => device.endpoint === endpoint);
    if (!saved) return reply(404);

    // Charge the attempt under the owner's global limit. An uncertain push is
    // never retried, including when the caller repeats the request.
    const reservation = await this.storage.transaction(async (tx) => {
      const now = this.now();
      const rows = await this.deviceRows(tx);
      if (
        !rows.some((row) => row.revision === saved.row.revision) ||
        (saved.device.expirationTime !== null &&
          saved.device.expirationTime <= now)
      )
        return 404;
      const attempts = ((await tx.get(manualAttemptsKey)) ?? []).filter(
        (at) => at > now - manualWindow,
      );
      if (
        attempts.length >= manualHourlyLimit ||
        now - (attempts.at(-1) ?? -Infinity) < manualCooldown
      )
        return 429;
      await tx.put(manualAttemptsKey, [...attempts, now]);
      return 202;
    });
    if (reservation !== 202) return reply(reservation);

    const ticket = await this.manualVapidTicket(this.now());
    const packet = await createTestPushRequest(
      endpoint,
      saved.device,
      ticket.authorization,
    );
    const rows = await this.deviceRows();
    if (
      !rows.some((row) => row.revision === saved.row.revision) ||
      (saved.device.expirationTime !== null &&
        saved.device.expirationTime <= this.now())
    )
      return reply(404);
    const result = await fetch(packet, {
      signal: AbortSignal.timeout(3000),
      redirect: "manual",
    });
    await result.body?.cancel().catch(() => {});
    if (result.status === 404 || result.status === 410) {
      await this.removeMatchingDevice(
        (row) => row.revision === saved.row.revision,
      );
      return reply(410);
    }
    if (result.status === 429) return reply(429);
    return reply(result.status === 201 ? 202 : 503);
  }

  async manageDevices(request) {
    if (!["GET", "DELETE"].includes(request.method)) return reply(405);
    try {
      if (request.method === "GET") {
        const { active } = await this.devices();
        return Response.json(
          {
            devices: active.map(({ row }) => ({
              id: deviceId(row),
              kind: knownKinds.includes(row.kind) ? row.kind : null,
              enrolledAt: row.enrolledAt ?? null,
            })),
            limit: deviceLimit,
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      let input;
      try {
        input = await parseSmallJson(request);
      } catch {
        return reply(400);
      }
      if (
        !input ||
        Object.keys(input).length !== 1 ||
        typeof input.deviceId !== "string" ||
        !uuid.test(input.deviceId)
      )
        return reply(400);
      // The management ID survives a browser refreshing this subscription.
      await this.removeMatchingDevice(
        (row) => deviceId(row) === input.deviceId,
      );
      return reply(204);
    } catch {
      return reply(503);
    }
  }
  async notify(event) {
    const now = this.now();
    if (
      !event ||
      typeof event.requestId !== "string" ||
      typeof event.decisionId !== "string" ||
      !uuid.test(event.requestId) ||
      !uuid.test(event.decisionId) ||
      !Number.isSafeInteger(event.expiresAt) ||
      event.expiresAt > now + 30000
    )
      return reply(400);
    if (event.expiresAt <= now) return reply(204);
    const mode = this.env.OWNER_PUSH_TRANSPORT ?? "simulated";
    if (!["simulated", "apple-device-pilot"].includes(mode)) return reply(503);
    const pilot = mode === "apple-device-pilot";
    const transport = pilot
      ? this.env.OWNER_PUSH_APPLE_PILOT
      : this.env.OWNER_PUSH_SINK;
    const calls = this.env.VOICE_SESSIONS;
    if (!transport || !calls) return reply(503);
    const { active } = await this.devices();
    if (!active.length) return reply(204);
    // The one-shot pilot is exercised with a single, explicitly paired
    // device. With several enrolled devices it must not pick one implicitly.
    if (pilot && active.length !== 1) return reply(409);
    const key = Buffer.from(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(event.requestId + "/" + event.decisionId),
      ),
    ).toString("hex");
    const reserved = await this.storage.transaction(async (tx) => {
      const active = ((await tx.get(attemptsKey)) ?? []).filter(
        (a) => a.until > this.now(),
      );
      if (
        active.some((a) => a.key === key) ||
        active.length >= 32 ||
        event.expiresAt <= this.now()
      )
        return false;
      await tx.put(attemptsKey, [...active, { key, until: event.expiresAt }]);
      return true;
    });
    if (!reserved) return reply(204);

    // Reserving the event once covers the entire device snapshot. A replay
    // cannot deliver again on any endpoint, including after a partial failure.
    if (!this.ticket || this.ticket.renewAt <= now)
      this.ticket = await createVapidTicket(this.env, now);
    let delivered = false;
    let failed = false;
    for (const saved of active) {
      if (event.expiresAt <= this.now()) break;
      try {
        const status = await this.send(
          saved,
          event,
          calls,
          transport,
          pilot ? key : null,
        );
        delivered ||= status === 202;
        failed ||= status === 503;
      } catch {
        failed = true;
      }
    }
    return reply(delivered ? 202 : failed ? 503 : 204);
  }
  async send(saved, event, calls, transport, pilotReservation) {
    const pilot = !!pilotReservation;
    const target = pilot
      ? saved.device.endpoint
      : "https://web.push.apple.com/simulated";
    const packet = await createPushRequest(
      target,
      saved.device,
      this.ticket.authorization,
      event.requestId,
      event.expiresAt,
    );
    if (event.expiresAt <= this.now()) return 204;
    // Consume the one-shot *before* any real delivery. It remains spent on
    // any uncertain send, including after DO restarts.
    if (pilot) {
      const allowed = await this.storage.transaction(async (tx) => {
        if (await tx.get(pilotKey)) return false;
        await tx.put(pilotKey, pilotReservation);
        return true;
      });
      if (!allowed) return 204;
    }
    let attempted = false;
    try {
      const live = await calls
        .get(calls.idFromName(event.requestId))
        .fetch("https://owner-push.internal/pending/" + event.requestId, {
          headers: { "X-Owner-Decision": event.decisionId },
          redirect: "manual",
          signal: AbortSignal.timeout(3000),
        });
      if (live.status !== 204) return 204;
      const current = pilot
        ? (await this.devices()).active.map(({ row }) => row)
        : await this.deviceRows();
      if (
        (pilot && current.length !== 1) ||
        !current.some((row) => row.revision === saved.row.revision)
      )
        return 204;
      const dispatchAt = this.now();
      if (
        event.expiresAt <= dispatchAt ||
        (saved.device.expirationTime !== null &&
          saved.device.expirationTime <= dispatchAt)
      )
        return 204;
      attempted = true;
      const result = await transport.fetch(packet, {
        signal: AbortSignal.timeout(
          Math.max(1, Math.min(4000, event.expiresAt - dispatchAt)),
        ),
      });
      if (result.status === 404 || result.status === 410)
        await this.removeMatchingDevice(
          (row) => row.revision === saved.row.revision,
        );
      await result.body?.cancel();
      return result.status === 201 ? 202 : 503;
    } finally {
      if (pilot && !attempted) {
        // Only this reservation can be released; no request reached the pilot.
        await this.storage.transaction(async (tx) => {
          if ((await tx.get(pilotKey)) === pilotReservation)
            await tx.delete(pilotKey);
        });
      }
    }
  }
}
