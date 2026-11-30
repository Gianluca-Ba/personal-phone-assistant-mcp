// Synthetic staging only. No dial, media, Telnyx, production bindings or APNs.
import { DurableObject } from "cloudflare:workers";
import { syntheticOwnerCall } from "../scripts/owner-panel-fixture.mjs";
import {
  routeOwnerPanel,
  ownerAuthorized,
} from "../workers/voice/src/owner-panel.mjs";
import { routeOwnerPush } from "../workers/voice/src/owner-push.mjs";
import { ownerPushPending } from "../workers/voice/src/owner-push-dispatch.mjs";
import { OwnerPushRegistry } from "../workers/voice/src/owner-push-registry.mjs";
import { stageMissingPage, stageOwnerAccess } from "./owner-push-access.mjs";
import {
  routeStageMonitor,
  StageMonitor,
  updateStageMonitor,
} from "./owner-push-monitor.mjs";
import { routeStageDevices } from "./owner-push-devices.mjs";
import { routeStagePasswordInternal } from "./owner-push-password.mjs";
import { demoConversation } from "./owner-demo-conversation.mjs";

const internal = "https://owner-push.internal";
const receipt = "/simulated-receipt";
const uuid = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
const internalCall = new RegExp("^/(demo|pending)/(" + uuid + ")$");
const panelCall = new RegExp("^/owner/calls/(" + uuid + ")$");
const response = (status) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });

function demoBooking(scenario) {
  if (!["booking_free", "booking_prepaid"].includes(scenario)) return null;
  const tokyoTomorrow = new Date(Date.now() + 33 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  const free = scenario === "booking_free";
  return Object.freeze({
    id: crypto.randomUUID(),
    merchant: "Studio Esempio",
    service: "Prenotazione di prova",
    startsAt: new Date(tokyoTomorrow + "T14:30:00+09:00").toISOString(),
    totalMinor: free ? 0 : 3000,
    currency: "JPY",
    payment: free ? "none" : "checkout",
  });
}

function stageMode(env) {
  if (
    env.OWNER_PUSH_DEMO !== "synthetic" ||
    env.OWNER_CLARIFICATION_MODE !== "staging" ||
    env.OWNER_PUSH_MODE !== "staging"
  )
    return null;
  if (
    env.OWNER_PUSH_TRANSPORT === "simulated" &&
    !env.OWNER_PUSH_APPLE_PILOT &&
    !env.OWNER_PUSH_DEVICE_PILOT_ARMED
  )
    return "simulated";
  if (
    env.OWNER_PUSH_TRANSPORT === "apple-device-pilot" &&
    env.OWNER_PUSH_DEVICE_PILOT_ARMED === "one-synthetic-test" &&
    env.OWNER_PUSH_APPLE_PILOT?.fetch
  )
    return "apple-device-pilot";
  return null;
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!stageMode(env) || url.origin !== env.OWNER_PANEL_ORIGIN)
      return response(404);
    env = { ...env, OWNER_STAGE_MONITOR: "enabled" };
    const access = await stageOwnerAccess(request, url, env);
    if (access instanceof Response) return access;
    request = access;
    if (url.pathname === "/owner/diagnostics/simulated") {
      if (!ownerAuthorized(request, env)) return response(401);
      if (request.method !== "GET") return response(405);
      const ns = env.OWNER_PUSH_REGISTRY;
      return ns
        .get(ns.idFromName("owner-push:primary"))
        .fetch(internal + receipt);
    }
    return (
      (await routeStageDevices(request, env)) ??
      (await routeStageMonitor(request, env)) ??
      (await routeOwnerPush(request, env)) ??
      (await routeOwnerPanel(request, env)) ??
      stageMissingPage()
    );
  },
};

export class SimulatedPushRegistry extends OwnerPushRegistry {
  constructor(ctx, env) {
    // The default install has no egress binding. Arming a future pilot requires
    // both an explicit independent switch and the dedicated one-shot adapter.
    super(ctx, {
      ...env,
      OWNER_PUSH_TRANSPORT: stageMode(env) ?? "disabled",
      OWNER_PUSH_APPLE_PILOT:
        stageMode(env) === "apple-device-pilot"
          ? env.OWNER_PUSH_APPLE_PILOT
          : undefined,
      OWNER_PUSH_SINK: {
        async fetch(packet) {
          if (
            packet.url !== "https://web.push.apple.com/simulated" ||
            packet.method !== "POST" ||
            packet.headers.get("Content-Encoding") !== "aes128gcm" ||
            packet.headers.get("TTL") !== "0"
          )
            return response(400);
          const bytes = (await packet.arrayBuffer()).byteLength;
          if (bytes <= 16 || bytes > 4096) return response(400);
          await ctx.storage.transaction(async (tx) => {
            const previous = await tx.get("demo-delivery");
            await tx.put("demo-delivery", {
              count: (previous?.count ?? 0) + 1,
              lastEncryptedBytes: bytes,
              ttl: 0,
            });
          });
          return response(201);
        },
      },
    });
    this.monitor = new StageMonitor(ctx.storage);
  }
  async fetch(request) {
    if (stageMode(this.env)) {
      const password = await routeStagePasswordInternal(
        request,
        this.storage,
        this.env,
      );
      if (password) return password;
      const event = await this.monitor.handle(request);
      if (event) return event;
    }
    if (request.url === internal + receipt && request.method === "GET") {
      const device = await super.fetch(new Request(internal + "/subscription"));
      if (!device.ok) return response(503);
      const { subscribed } = await device.json();
      const stats = await this.storage.get("demo-delivery");
      return Response.json(
        {
          subscribed,
          count: stats?.count ?? 0,
          lastEncryptedBytes: stats?.lastEncryptedBytes ?? null,
          ttl: stats?.ttl ?? null,
          lastNotifyStatus:
            (await this.storage.get("demo-notify-status")) ?? null,
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    const result = await super.fetch(request);
    if (request.url === internal + "/notify" && request.method === "POST")
      await this.storage.put("demo-notify-status", result.status);
    return result;
  }
}

export class SyntheticPushCall extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    const match =
      url.origin === internal ? internalCall.exec(url.pathname) : null;
    if (match) {
      const [, operation, id] = match;
      if (!this.ctx.id.equals(this.env.VOICE_SESSIONS.idFromName(id)))
        return response(404);
      if (operation === "demo" && request.method === "POST") {
        const scenario = request.headers.get("X-Stage-Scenario");
        if (
          scenario !== null &&
          ![
            "two_questions",
            "follow_up",
            "booking_free",
            "booking_prepaid",
          ].includes(scenario)
        )
          return response(400);
        // The tombstone survives hibernation. No read or repeated POST may open
        // a second question for a synthetic call that has already existed.
        const created = await this.ctx.storage.transaction(async (tx) => {
          if (await tx.get("created")) return false;
          await tx.put("created", true);
          return true;
        });
        if (!created) return response(409);
        const booking = demoBooking(scenario);
        const stage = await syntheticOwnerCall(
          this.env.OWNER_PANEL_ORIGIN,
          this.env.OWNER_PANEL_SECRET,
          id,
          { realtime: true, booking },
        );
        const conversation = demoConversation(scenario, booking);
        await stage.fixture.recipient(conversation.utterance);
        stage.fixture.b.context.owner_demo_summary = conversation.summary;
        this.stage = stage;
        Object.assign(stage.fixture.b.env, {
          OWNER_PUSH_MODE: "staging",
          OWNER_PUSH_DEMO: "synthetic",
          OWNER_PUSH_REGISTRY: this.env.OWNER_PUSH_REGISTRY,
          OWNER_STAGE_MONITOR: "enabled",
          OWNER_STAGE_TYPING: "enabled",
          OWNER_STAGE_FOLLOW_UP:
            scenario === "follow_up" ? "enabled" : undefined,
        });
        const gate = stage.fixture.b.ownerClarification;
        gate.typingEnabled = true;
        if (booking) gate.bookingOffer = booking;
        this.scenario = scenario;
        this.work = stage
          .tool(undefined, {
            reason: booking
              ? "alternative_offered"
              : scenario === "follow_up"
                ? "answer_unclear"
                : "price_unclear",
          })
          .then(() => stage.acknowledgeToolOutput());
        const question = stage.fixture.b.ownerClarification.question;
        this.publication = question
          ? updateStageMonitor(this.env, "publish", {
              id,
              openedAt: question.initialDeadline - 30000,
              expiresAt: question.deadline,
              kind: scenario === "follow_up" ? "follow_up" : "question",
            }).catch(() => {})
          : Promise.resolve();
        this.ctx.waitUntil(
          Promise.allSettled([this.work, this.publication]).then(() =>
            this.finishMonitor(id),
          ),
        );
        return response(204);
      }
      if (operation === "pending" && request.method === "GET") {
        return response(
          this.stage &&
            ownerPushPending(
              this.stage.fixture.b,
              id,
              request.headers.get("X-Owner-Decision"),
            )
            ? 204
            : 410,
        );
      }
      return response(405);
    }
    const panel = panelCall.exec(url.pathname);
    if (url.origin !== this.env.OWNER_PANEL_ORIGIN || !panel)
      return response(404);
    if (!this.stage || this.stage.fixture.b.context.request_id !== panel[1])
      return request.headers.has("X-Owner-Panel-State")
        ? new Response("Prova terminata.", {
            status: 410,
            headers: { "Cache-Control": "no-store" },
          })
        : stageMissingPage(410);
    const question = this.stage.fixture.b.ownerClarification.question;
    const deadlineBefore = question?.deadline;
    const result = await this.stage.serve(request);
    if (
      request.method === "POST" &&
      result.status === 200 &&
      result.headers.get("Content-Type")?.startsWith("application/json")
    ) {
      const extension = await result.json();
      if (extension.newNotice && this.stage.recipient.notices.length === 0) {
        this.stage.tellSimulatedRecipient(extension.notice);
      }
      if (question?.deadline > deadlineBefore) {
        await this.publication;
        await updateStageMonitor(this.env, "extend", {
          id: panel[1],
          expiresAt: question.deadline,
        }).catch(() => {});
      }
      return Response.json(
        {
          ...extension,
          simulatedRecipientNotified: this.stage.recipient.notices.length === 1,
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (request.method === "POST" && result.status === 303) {
      await this.finishMonitor(panel[1]);
      if (this.scenario === "two_questions") {
        this.ctx.waitUntil(
          this.work.then(() => this.openFollowUp()).catch(() => {}),
        );
      }
    }
    return result;
  }

  async finishMonitor(id) {
    await this.publication;
    await updateStageMonitor(this.env, "finish", { id }).catch(() => {});
  }

  async openFollowUp() {
    if (this.stage.fixture.b.ownerClarification.question?.status !== "clarify")
      return;
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const id = crypto.randomUUID();
    const calls = this.env.VOICE_SESSIONS;
    await calls.get(calls.idFromName(id)).fetch(internal + "/demo/" + id, {
      method: "POST",
      headers: { "X-Stage-Scenario": "follow_up" },
    });
  }
}
