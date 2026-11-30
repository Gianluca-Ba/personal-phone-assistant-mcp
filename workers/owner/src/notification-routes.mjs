import {
  appleDeviceKind,
  readSmallObject,
} from "../../voice/src/owner-push.mjs";
import { ownerPushAsset } from "../../voice/src/owner-push-ui.mjs";

const noStore = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
const empty = (status) => new Response(null, { status, headers: noStore });
const root = "/owner/push/";
const operations = new Map([
  [
    "subscribe",
    { path: "/subscription", method: "PUT", field: "subscription" },
  ],
  [
    "status",
    { path: "/subscription/status", method: "POST", field: "endpoint" },
  ],
  [
    "unsubscribe",
    { path: "/subscription", method: "DELETE", field: "endpoint" },
  ],
  ["test", { path: "/subscription/test", method: "POST", field: "endpoint" }],
]);

export function productionPushAvailable(env) {
  return (
    env.OWNER_PORTAL_MODE === "production" &&
    env.OWNER_PUSH_TEST_ENABLED === "true" &&
    !!env.OWNER_PUSH_REGISTRY &&
    /^[A-Za-z0-9_-]{87}$/.test(env.OWNER_PUSH_VAPID_PUBLIC_KEY ?? "") &&
    /^[A-Za-z0-9_-]{43}$/.test(env.OWNER_PUSH_VAPID_PRIVATE_KEY ?? "")
  );
}

// All relevant paths pass productionOwnerAccess before reaching this router.
export async function routeProductionNotifications(request, url, env) {
  const isSettings = url.pathname === "/owner/notifiche";
  const operation = url.pathname.startsWith(root)
    ? url.pathname.slice(root.length)
    : "";
  if (!isSettings && operation !== "config" && !operations.has(operation))
    return null;
  if (!productionPushAvailable(env)) return empty(503);
  if (isSettings)
    return request.method === "GET"
      ? ownerPushAsset(url.pathname, { notificationSettings: true })
      : empty(405);
  if (operation === "config")
    return request.method === "GET"
      ? Response.json(
          {
            publicKey: env.OWNER_PUSH_VAPID_PUBLIC_KEY,
            simulated: false,
            testEnabled: true,
          },
          { headers: noStore },
        )
      : empty(405);
  if (request.method !== "POST") return empty(405);
  if (
    request.headers.get("Origin") !== url.origin ||
    request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !==
      "application/json"
  )
    return empty(403);
  const input = await readSmallObject(request);
  const { path, method, field } = operations.get(operation);
  if (
    !input ||
    Object.keys(input).length !== 1 ||
    !Object.hasOwn(input, field) ||
    (field === "endpoint"
      ? typeof input.endpoint !== "string"
      : !input.subscription ||
        typeof input.subscription !== "object" ||
        Array.isArray(input.subscription))
  )
    return empty(400);
  const headers = new Headers({ "Content-Type": "application/json" });
  const kind = operation === "subscribe" ? appleDeviceKind(request) : null;
  if (kind) headers.set("X-Owner-Device-Kind", kind);
  const ns = env.OWNER_PUSH_REGISTRY;
  try {
    return await ns
      .get(ns.idFromName("owner-push:primary"))
      .fetch("https://owner-push.internal" + path, {
        method,
        headers,
        body: JSON.stringify(
          field === "subscription" ? input.subscription : input,
        ),
      });
  } catch {
    return empty(503);
  }
}
