import { ownerAuthorized } from "../workers/voice/src/owner-panel.mjs";

const path = "/owner/dispositivi";
const home = "/owner/";
const deviceRecord = "https://owner-push.internal/subscription/devices";
const deviceId = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/;
const types = new Map([
  ["iphone", "iPhone"],
  ["ipad", "iPad"],
  ["mac", "Safari su Mac o iPad"],
]);
const dates = new Intl.DateTimeFormat("it-IT", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Tokyo",
});
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

function devicePage(content, status = 200) {
  return new Response(
    `<!doctype html><html lang="it"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#0a5b52"><title>Dispositivi collegati · Assistente telefonico</title>
<style>
:root{color-scheme:light;color:#192f2d;background:#f8f7f3;font:1rem/1.5 system-ui}
body{margin:0;padding:clamp(1rem,5vw,2.5rem)}main{max-width:33rem;margin:3rem auto}
h1{font-size:clamp(2rem,7vw,2.7rem);line-height:1.1;margin:1.1rem 0}
p{margin:.5rem 0 1rem}a{color:#0a5b52}
ul{padding:0;list-style:none}li{border-top:1px solid #b7c8c2;padding:1rem 0;display:flex;align-items:center;justify-content:space-between;gap:1rem}
li small{display:block;margin-top:.25rem}
button{border:1px solid #a03735;background:transparent;color:#8a2b29;border-radius:.5rem;padding:.65rem .85rem;min-height:44px;font:inherit;font-weight:600;cursor:pointer}
:focus-visible{outline:3px solid #a85c1b;outline-offset:2px}
</style></head><body><main><a href="${home}">Torna alla home</a>
<h1>Dispositivi collegati</h1>${content}</main></body></html>`,
    {
      status,
      headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
    },
  );
}

function renderDevices({ devices, limit }, removed, production, pushEnabled) {
  const outcome = removed ? '<p role="status">Dispositivo rimosso.</p>' : "";
  const rows = devices
    .filter((device) => deviceId.test(device?.id ?? ""))
    .map(({ id, kind, enrolledAt }) => {
      const name = `${types.get(kind) ?? "Dispositivo Apple"} · ${id.slice(0, 8).toUpperCase()}`;
      const when =
        Number.isSafeInteger(enrolledAt) &&
        enrolledAt > 0 &&
        enrolledAt <= Date.now()
          ? `<small>Collegato il ${dates.format(enrolledAt)} (Tokyo)</small>`
          : "";
      return `<li><div><strong>${name}</strong>${when}</div>
<form method="post" action="${path}"><input type="hidden" name="deviceId" value="${id}">
<button type="submit" aria-label="Rimuovi ${name}">Rimuovi</button></form></li>`;
    });
  return devicePage(
    outcome +
      (rows.length
        ? `<p>${rows.length} di ${Number(limit)} dispositivi collegati. La rimozione interrompe gli avvisi su quel dispositivo.</p><ul>${rows.join("")}</ul>`
        : pushEnabled
          ? '<p>Nessun dispositivo collegato. Apri <a href="/owner/notifiche">Notifiche e test</a> dal dispositivo che vuoi collegare.</p>'
          : production
            ? "<p>Nessun dispositivo collegato. Gli avvisi push sono in attesa del collaudo.</p>"
            : "<p>Nessun dispositivo collegato. Attiva gli avvisi dalla home sul dispositivo che vuoi collegare.</p>") +
      (production
        ? '<p>Per revocare l’accesso a un browser apri <a href="/owner/sessioni">Sessioni del pannello</a>.</p>'
        : ""),
  );
}

async function readDeviceId(request) {
  // A valid URL-encoded body is always one field with a 36-character UUID.
  const reader = request.body?.getReader();
  if (!reader) return null;
  let size = 0;
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 256) {
      void reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new URLSearchParams(Buffer.concat(chunks).toString());
  const id = body.get("deviceId");
  return body.size === 1 && deviceId.test(id ?? "") ? id : null;
}

export async function routeStageDevices(request, env) {
  if (
    env.OWNER_CLARIFICATION_MODE !== "staging" ||
    env.OWNER_PUSH_MODE !== "staging"
  )
    return null;
  return routeDevices(request, env, false);
}

// The production portal authenticates the request before invoking this route.
export async function routeProductionDevices(request, env) {
  if (env.OWNER_PORTAL_MODE !== "production") return null;
  return routeDevices(request, env, true);
}

async function routeDevices(request, env, production) {
  const url = new URL(request.url);
  if (url.pathname !== path) return null;
  if (
    url.origin !== env.OWNER_PANEL_ORIGIN ||
    url.protocol !== "https:" ||
    !env.OWNER_PUSH_REGISTRY
  )
    return new Response(null, { status: 404, headers });
  if (!production && !ownerAuthorized(request, env))
    return devicePage("<p>Accedi per gestire i dispositivi.</p>", 401);
  if (!["GET", "POST"].includes(request.method))
    return new Response(null, {
      status: 405,
      headers: { ...headers, Allow: "GET, POST" },
    });
  const registry = env.OWNER_PUSH_REGISTRY.get(
    env.OWNER_PUSH_REGISTRY.idFromName("owner-push:primary"),
  );
  try {
    if (request.method === "GET") {
      const result = await registry.fetch(deviceRecord);
      if (!result.ok) throw Error("Registry unavailable");
      return renderDevices(
        await result.json(),
        url.searchParams.get("removed") === "1",
        production,
        production && env.OWNER_PUSH_TEST_ENABLED === "true",
      );
    }
    if (
      request.headers.get("Origin") !== url.origin ||
      request.headers.get("Content-Type")?.split(";")[0] !==
        "application/x-www-form-urlencoded"
    )
      return devicePage("<p>Origine o formato non valido.</p>", 403);
    const id = await readDeviceId(request);
    if (!id) return devicePage("<p>Dispositivo non valido.</p>", 400);
    const result = await registry.fetch(deviceRecord, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: id }),
    });
    if (result.status !== 204) throw Error("Registry unavailable");
    return new Response(null, {
      status: 303,
      headers: { ...headers, Location: path + "?removed=1" },
    });
  } catch {
    return devicePage(
      "<p>Gestione dei dispositivi non disponibile. Riprova.</p>",
      503,
    );
  }
}
