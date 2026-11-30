// Private single-owner Durable Object. Public authentication and same-origin
// checks happen in the staging panel. This object exposes no public route.
import {
  applePushEndpoint,
  createPushRequest,
  createVapidTicket,
  decodePushKey,
  validatePushSubscription,
} from "./owner-push-delivery.mjs";

const deviceKey = "device";
const attemptsKey = "recent-attempts";
const pilotKey = "apple-pilot-consumed";
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const reply = (status) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });
const state = (subscribed) =>
  Response.json({ subscribed }, { headers: { "Cache-Control": "no-store" } });
const aad = new TextEncoder().encode("owner-push:primary/device/v1");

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
    this.deviceEpoch = 0;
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
  async seal(device) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      await this.deviceCipher(),
      new TextEncoder().encode(JSON.stringify(device)),
    );
    return {
      revision: crypto.randomUUID(),
      iv: Buffer.from(iv).toString("base64url"),
      ciphertext: Buffer.from(cipher).toString("base64url"),
    };
  }
  async open(row) {
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: Buffer.from(row.iv, "base64url"),
        additionalData: aad,
      },
      await this.deviceCipher(),
      Buffer.from(row.ciphertext, "base64url"),
    );
    return JSON.parse(new TextDecoder().decode(plain));
  }
  async removeRevision(revision) {
    const removed = await this.storage.transaction(async (tx) => {
      if ((await tx.get(deviceKey))?.revision !== revision) return false;
      await tx.delete(deviceKey);
      return true;
    });
    if (removed) this.deviceEpoch++;
    return removed;
  }
  async lookup() {
    const row = await this.storage.get(deviceKey);
    if (!row) return null;
    const device = await this.open(row);
    if (device.expirationTime !== null && device.expirationTime <= this.now()) {
      await this.removeRevision(row.revision);
      return null;
    }
    return { device, revision: row.revision };
  }
  async store(device) {
    const sealed = await this.seal(device);
    await this.storage.put(deviceKey, sealed);
    this.deviceEpoch++;
  }
  async fetch(request) {
    const u = new URL(request.url),
      env = this.env;
    if (
      u.origin !== "https://owner-push.internal" ||
      u.search ||
      env.OWNER_CLARIFICATION_MODE !== "staging" ||
      env.OWNER_PUSH_MODE !== "staging"
    )
      return reply(404);
    const path = u.pathname;
    if (!["/subscription", "/subscription/status", "/notify"].includes(path))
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
      if (request.method === "PUT") {
        let device;
        try {
          device = await validatePushSubscription(input, this.now());
        } catch {
          return reply(400);
        }
        const old = await this.lookup();
        if (
          !old ||
          old.device.endpoint !== device.endpoint ||
          old.device.keys.auth !== device.keys.auth ||
          old.device.keys.p256dh !== device.keys.p256dh ||
          old.device.expirationTime !== device.expirationTime
        ) {
          await this.store(device);
        }
        return reply(204);
      }
      const endpoint =
        request.method === "GET" ? null : applePushEndpoint(input?.endpoint);
      if (request.method !== "GET" && !endpoint) return reply(400);
      const saved = await this.lookup();
      if (request.method === "DELETE") {
        if (saved && saved.device.endpoint === endpoint)
          await this.removeRevision(saved.revision);
        return reply(204);
      }
      return state(
        !!saved && (!endpoint || saved.device.endpoint === endpoint),
      );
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
    const saved = await this.lookup();
    if (!saved) return reply(204);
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

    // No dial, retry or fallback on errors. A repeated internal event cannot
    // cause a repeated notification when the provider's outcome is ambiguous.
    if (!this.ticket || this.ticket.renewAt <= now)
      this.ticket = await createVapidTicket(this.env, now);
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
    if (event.expiresAt <= this.now()) return reply(204);
    // Consume the one-shot *before* any real delivery. It remains spent on
    // any uncertain send, including after DO restarts.
    if (pilot) {
      const allowed = await this.storage.transaction(async (tx) => {
        if (await tx.get(pilotKey)) return false;
        await tx.put(pilotKey, key);
        return true;
      });
      if (!allowed) return reply(204);
    }
    let attempted = false;
    try {
      const epoch = this.deviceEpoch;
      if ((await this.storage.get(deviceKey))?.revision !== saved.revision)
        return reply(204);
      const live = await calls
        .get(calls.idFromName(event.requestId))
        .fetch("https://owner-push.internal/pending/" + event.requestId, {
          headers: { "X-Owner-Decision": event.decisionId },
          redirect: "manual",
          signal: AbortSignal.timeout(3000),
        });
      const dispatchAt = this.now();
      if (
        live.status !== 204 ||
        this.deviceEpoch !== epoch ||
        event.expiresAt <= dispatchAt ||
        (saved.device.expirationTime !== null &&
          saved.device.expirationTime <= dispatchAt)
      )
        return reply(204);
      attempted = true;
      const result = await transport.fetch(packet, {
        signal: AbortSignal.timeout(
          Math.max(1, Math.min(4000, event.expiresAt - dispatchAt)),
        ),
      });
      if (result.status === 404 || result.status === 410)
        await this.removeRevision(saved.revision);
      await result.body?.cancel();
      return reply(result.status === 201 ? 202 : 503);
    } finally {
      if (pilot && !attempted) {
        // Only this reservation can be released; no request reached the pilot.
        await this.storage.transaction(async (tx) => {
          if ((await tx.get(pilotKey)) === key) await tx.delete(pilotKey);
        });
      }
    }
  }
}
