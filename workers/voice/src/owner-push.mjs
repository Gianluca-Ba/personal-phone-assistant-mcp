import { ownerPanelEnabled } from "./owner-clarification.mjs";
import { ownerAuthorized } from "./owner-panel.mjs";
import { ownerPushAsset } from "./owner-push-ui.mjs";

const privateHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const empty = (status) =>
  new Response(null, { status, headers: privateHeaders });
const json = (value) => Response.json(value, { headers: privateHeaders });

export function appleDeviceKind(request) {
  const agent = request.headers.get("User-Agent") ?? "";
  if (/iPhone|iPod/.test(agent)) return "iphone";
  if (agent.includes("iPad")) return "ipad";
  if (agent.includes("Macintosh")) return "mac";
  return null;
}

export async function readSmallObject(request) {
  if (Number(request.headers.get("Content-Length")) > 4096) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 4096) {
      void reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    return body && typeof body === "object" && !Array.isArray(body)
      ? body
      : null;
  } catch {
    return null;
  }
}

export async function routeOwnerPush(request, env) {
  if (
    env.OWNER_PUSH_MODE !== "staging" ||
    !env.OWNER_PUSH_REGISTRY ||
    !ownerPanelEnabled(env)
  )
    return null;
  const url = new URL(request.url),
    path = url.pathname;
  if (url.protocol !== "https:" || url.origin !== env.OWNER_PANEL_ORIGIN)
    return empty(404);
  if (path === "/owner" && request.method === "GET")
    return new Response(null, {
      status: 308,
      headers: { ...privateHeaders, Location: "/owner/" },
    });
  if (!path.startsWith("/owner/") || path.startsWith("/owner/calls/"))
    return null;
  const assets = { monitor: env.OWNER_STAGE_MONITOR === "enabled" };
  // The manifest, icons and service worker are static. Every owner operation,
  // the landing page and every call panel require the existing owner session.
  if (path !== "/owner/" && !path.startsWith("/owner/push/"))
    return request.method === "GET" ? ownerPushAsset(path, assets) : empty(405);
  if (!ownerAuthorized(request, env))
    return new Response("Accedi come proprietario.", {
      status: 401,
      headers: {
        ...privateHeaders,
        "WWW-Authenticate":
          'Basic realm="Pannello proprietario staging", charset="UTF-8"',
      },
    });
  if (path === "/owner/")
    return request.method === "GET" ? ownerPushAsset(path, assets) : empty(405);
  if (path === "/owner/push/config") {
    if (request.method !== "GET") return empty(405);
    if (!/^[A-Za-z0-9_-]{87}$/.test(env.OWNER_PUSH_VAPID_PUBLIC_KEY ?? ""))
      return empty(503);
    return json({
      publicKey: env.OWNER_PUSH_VAPID_PUBLIC_KEY,
      simulated: env.OWNER_PUSH_TRANSPORT !== "apple-device-pilot",
      ...(env.OWNER_PUSH_DEMO === "synthetic"
        ? { demoUrl: "/owner/push/demo" }
        : {}),
    });
  }
  if (request.method !== "POST") return empty(405);
  if (
    request.headers.get("Origin") !== url.origin ||
    request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !==
      "application/json"
  )
    return empty(403);
  const body = await readSmallObject(request);
  if (!body) return empty(400);
  if (path === "/owner/push/demo" && env.OWNER_PUSH_DEMO === "synthetic") {
    const demoScenarios = new Map([
      ["follow_up", "two_questions"],
      ["booking_free", "booking_free"],
      ["booking_prepaid", "booking_prepaid"],
    ]);
    const scenario =
      env.OWNER_STAGE_MONITOR === "enabled" &&
      Object.keys(body).length === 1 &&
      demoScenarios.get(body.scenario);
    if (Object.keys(body).length && !scenario) return empty(400);
    const id = crypto.randomUUID();
    const call = env.VOICE_SESSIONS.get(env.VOICE_SESSIONS.idFromName(id));
    const result = await call.fetch("https://owner-push.internal/demo/" + id, {
      method: "POST",
      ...(scenario ? { headers: { "X-Stage-Scenario": scenario } } : {}),
    });
    return result.ok ? json({ panelUrl: "/owner/calls/" + id }) : empty(503);
  }
  const registry = env.OWNER_PUSH_REGISTRY.get(
    env.OWNER_PUSH_REGISTRY.idFromName("owner-push:primary"),
  );
  let route, method, data;
  if (
    path === "/owner/push/subscribe" &&
    Object.keys(body).length === 1 &&
    body.subscription
  ) {
    [route, method, data] = ["subscription", "PUT", body.subscription];
  } else if (
    (path === "/owner/push/unsubscribe" || path === "/owner/push/status") &&
    Object.keys(body).length === 1 &&
    typeof body.endpoint === "string"
  ) {
    [route, method, data] = path.endsWith("/status")
      ? ["subscription/status", "POST", body]
      : ["subscription", "DELETE", body];
  } else return empty(400);
  const headers = { "Content-Type": "application/json" };
  const kind = method === "PUT" ? appleDeviceKind(request) : null;
  if (kind) headers["X-Owner-Device-Kind"] = kind;
  const r = await registry.fetch("https://owner-push.internal/" + route, {
    method,
    headers,
    body: JSON.stringify(data),
  });
  if (!r.ok)
    return empty([400, 403, 409, 413, 429].includes(r.status) ? r.status : 503);
  if (route === "subscription/status")
    return json({ subscribed: (await r.json()).subscribed === true });
  return empty(204);
}
