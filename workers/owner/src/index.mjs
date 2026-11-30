import { productionOwnerAccess } from "../../../staging/owner-push-access.mjs";
import { routeProductionDevices } from "../../../staging/owner-push-devices.mjs";
import { routeProductionPasswordInternal } from "../../../staging/owner-push-password.mjs";
import { OWNER_PANEL_FORM_MAX_BYTES } from "../../voice/src/owner-panel.mjs";
import { OwnerPushRegistry } from "../../voice/src/owner-push-registry.mjs";
import { ownerPushAsset } from "../../voice/src/owner-push-ui.mjs";
import {
  productionPushAvailable,
  routeProductionNotifications,
} from "./notification-routes.mjs";
import { routeConversationSummaries } from "./conversation-summaries.mjs";
import { routeOutboundApproval } from "./outbound-approval.mjs";

const noStore = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const callPage =
  /^\/owner\/calls\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const assets =
  /^\/owner\/(?:manifest\.webmanifest|app\.js|sw\.js|icon-(?:180|192|512)\.png)$/;
const counters = [
  ["awaitingApproval", "Richieste recenti da approvare"],
  ["dialing", "Avvii in corso"],
  ["inConversation", "Chiamate con risposta"],
  ["completed", "Chiamate terminate"],
  ["failed", "Tentativi falliti"],
];

function text(message, status) {
  return new Response(message, {
    status,
    headers: { ...noStore, "Content-Type": "text/plain; charset=utf-8" },
  });
}

async function overview(env) {
  const row = await env.DB.withSession("first-primary")
    .prepare(
      `
    SELECT
      COUNT(CASE WHEN status = 'pending_approval' AND unixepoch(created_at) >= unixepoch('now', '-15 minutes') THEN 1 END) AS awaitingApproval,
      COUNT(CASE WHEN status = 'dialing' AND answered_at IS NULL AND unixepoch(COALESCE(started_at, authorized_at, created_at)) >= unixepoch('now', '-10 minutes') THEN 1 END) AS dialing,
      COUNT(CASE WHEN status = 'dialing' AND answered_at IS NOT NULL AND unixepoch(answered_at) >= unixepoch('now', '-10 minutes') THEN 1 END) AS inConversation,
      COUNT(CASE WHEN status = 'completed' AND unixepoch(completed_at) >= unixepoch('now', '-24 hours') THEN 1 END) AS completed,
      COUNT(CASE WHEN status = 'failed' AND unixepoch(completed_at) >= unixepoch('now', '-24 hours') THEN 1 END) AS failed
    FROM outbound_requests
  `,
    )
    .first();
  return Object.fromEntries(
    counters.map(([key]) => {
      const value = row?.[key];
      if (!Number.isSafeInteger(value) || value < 0)
        throw new Error("Invalid monitor total");
      return [key, value];
    }),
  );
}

function portalPage(values, liveDecisions, pushAvailable) {
  const summary = values
    ? `<dl>${counters.map(([key, label]) => `<div><dt>${label}</dt><dd id="${key}">${values[key]}</dd></div>`).join("")}</dl>`
    : '<p id="unavailable">Dati temporaneamente non disponibili.</p>';
  const notice = liveDecisions
    ? "Le domande durante la chiamata arrivano nel pannello riservato della singola richiesta."
    : pushAvailable
      ? "Dal menu puoi attivare le notifiche e provare un avviso. Le risposte in diretta durante la chiamata sono in attesa del collaudo."
      : "Le risposte in diretta durante la chiamata e gli avvisi push sono in attesa del collaudo.";
  return new Response(
    `<!doctype html><html lang="it"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#0a5b52">
<link rel="manifest" href="/owner/manifest.webmanifest"><link rel="apple-touch-icon" href="/owner/icon-180.png">
<link rel="icon" href="/owner/icon-192.png"><title>Assistente telefonico</title>
<style>
:root{color-scheme:light;color:#192f2d;background:#f8f7f3;font:1rem/1.45 system-ui}
*{box-sizing:border-box}body{margin:0;padding:clamp(1rem,5vw,2rem)}main{max-width:34rem;margin:clamp(1rem,5vh,3rem) auto}
header{display:flex;align-items:center;justify-content:space-between;gap:1rem}
header p{display:flex;align-items:center;gap:.7rem;font-weight:700;color:#0a5b52;margin:0}
img{width:2.1rem;height:2.1rem;border-radius:.65rem}h1{font-size:clamp(2rem,8vw,3rem);line-height:1.12;margin:1.75rem 0 .8rem}
details{position:relative}summary{cursor:pointer;padding:.6rem;color:#0a5b52;font-weight:700}
nav{position:absolute;top:100%;right:0;padding:.4rem;min-width:13.5rem;background:white;border:1px solid #bec9c2;border-radius:.55rem}
nav a{display:block;padding:.65rem;color:#0a5b52}
dl{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.55rem}
dl div{padding:.65rem .8rem;border:1px solid #bec9c2;border-radius:.5rem;background:#fff}
dt{font-size:.88rem}dd{margin:0;font-size:1.6rem;font-weight:650;color:#0a5b52}p{margin:.75rem 0}
small{color:#465c57}:focus-visible{outline:3px solid #a85c1b;outline-offset:2px}
</style><script src="/owner/status.js" defer></script></head>
<body><main><header><p><img src="/owner/icon-192.png" alt="">Assistente telefonico</p>
<details><summary>Menu</summary><nav aria-label="Gestisci il pannello">
<a href="/owner/riepiloghi">Riepiloghi</a>
${pushAvailable ? '<a href="/owner/notifiche">Notifiche e test</a>' : ""}
<a href="/owner/sessioni">Sessioni del pannello</a>
<a href="/owner/dispositivi">Dispositivi per gli avvisi</a><a href="/owner/password">Cambia password</a>
</nav></details></header>
<h1>Stato delle chiamate</h1><p>${notice}</p>
<section aria-label="Riepilogo chiamate in uscita">${summary}</section>
<p><small>Le chiamate terminate e i tentativi falliti si riferiscono alle ultime 24 ore. Le richieste recenti sono quelle registrate negli ultimi 15 minuti.</small></p>
<p id="status" role="status"></p>
</main></body></html>`,
    {
      headers: {
        ...noStore,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; manifest-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      },
    },
  );
}

const statusScript = `"use strict";
let busy = false;
async function refresh() {
  if (busy || document.hidden) return;
  busy = true;
  const status = document.getElementById("status");
  try {
    const response = await fetch("/owner/status", { cache: "no-store", credentials: "same-origin" });
    if (!response.ok) {
      status.textContent = response.status === 401
        ? "Sessione scaduta. Riapri il pannello per accedere."
        : "Aggiornamento non disponibile. I valori mostrati sono gli ultimi ricevuti.";
      return;
    }
    if (document.getElementById("unavailable")) return location.reload();
    for (const [key, value] of Object.entries(await response.json())) {
      const counter = document.getElementById(key);
      if (counter && Number.isSafeInteger(value)) counter.textContent = value;
    }
    status.textContent = "";
  } catch {
    status.textContent = "Aggiornamento non disponibile. I valori mostrati sono gli ultimi ricevuti.";
  } finally {
    busy = false;
  }
}
setInterval(refresh, 20000);
document.addEventListener("visibilitychange", refresh);
`;

async function callDecision(request, url, env) {
  if (env.OWNER_LIVE_DECISIONS !== "true" || !env.OWNER_VOICE)
    return text("Pannello della singola chiamata in attesa del collaudo.", 503);
  if (!["GET", "POST"].includes(request.method))
    return text("Metodo non consentito.", 405);
  const headers = new Headers();
  let body;
  if (request.method === "POST") {
    const contentType = request.headers.get("Content-Type");
    if (
      request.headers.get("Origin") !== url.origin ||
      contentType?.split(";")[0] !== "application/x-www-form-urlencoded"
    )
      return text("Origine o formato non valido.", 403);
    const reader = request.body?.getReader();
    if (!reader) return text("Scelta mancante.", 400);
    const chunks = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > OWNER_PANEL_FORM_MAX_BYTES) {
        void reader.cancel();
        return text("Modulo troppo lungo.", 413);
      }
      chunks.push(value);
    }
    headers.set("Origin", url.origin);
    headers.set("Content-Type", contentType);
    body = Buffer.concat(chunks);
  }
  if (request.headers.has("X-Owner-Panel-State"))
    headers.set(
      "X-Owner-Panel-State",
      request.headers.get("X-Owner-Panel-State"),
    );
  try {
    const result = await env.OWNER_VOICE.fetch(
      new Request(url.origin + url.pathname, {
        method: request.method,
        headers,
        body,
        redirect: "manual",
      }),
    );
    const location = result.headers.get("Location");
    if (
      result.status >= 300 &&
      result.status < 400 &&
      (result.status !== 303 || ![url.pathname, "/owner/"].includes(location))
    )
      return text("Risposta della sessione non valida.", 502);
    const safeHeaders = new Headers(result.headers);
    safeHeaders.delete("Set-Cookie");
    safeHeaders.set("Cache-Control", "no-store");
    return new Response(result.body, {
      status: result.status,
      headers: safeHeaders,
    });
  } catch {
    return text("Sessione vocale non disponibile.", 503);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (
      url.protocol !== "https:" ||
      url.origin !== env.OWNER_PANEL_ORIGIN ||
      env.OWNER_PORTAL_MODE !== "production"
    )
      return text("Pagina non trovata.", 404);
    const path = url.pathname;
    if (path === "/owner" && request.method === "GET")
      return new Response(null, {
        status: 308,
        headers: { ...noStore, Location: "/owner/" },
      });
    if (request.method === "GET" && assets.test(path))
      return ownerPushAsset(path);
    if (request.method === "GET" && path === "/owner/status.js")
      return new Response(statusScript, {
        headers: {
          ...noStore,
          "Content-Type": "text/javascript; charset=utf-8",
        },
      });
    const access = await productionOwnerAccess(request, url, env);
    if (access instanceof Response) return access;
    const approval = await routeOutboundApproval(access, url, env);
    if (approval) return approval;
    const summaries = await routeConversationSummaries(access, url, env);
    if (summaries) return summaries;
    const notifications = await routeProductionNotifications(access, url, env);
    if (notifications) return notifications;
    const devices = await routeProductionDevices(access, env);
    if (devices) return devices;
    if (callPage.test(path)) return callDecision(access, url, env);
    if (path !== "/owner/" && path !== "/owner/status")
      return text("Pagina non trovata.", 404);
    if (request.method !== "GET") return text("Metodo non consentito.", 405);
    const values = await overview(env).catch(() => null);
    if (path === "/owner/status")
      return Response.json(values ?? {}, {
        status: values ? 200 : 503,
        headers: noStore,
      });
    return portalPage(
      values,
      env.OWNER_LIVE_DECISIONS === "true" && !!env.OWNER_VOICE,
      productionPushAvailable(env),
    );
  },
};

export class OwnerPortalRegistry extends OwnerPushRegistry {
  async fetch(request) {
    if (this.env.OWNER_PORTAL_MODE !== "production")
      return text("Pagina non trovata.", 404);
    const credential = await routeProductionPasswordInternal(
      request,
      this.storage,
      this.env,
    );
    if (credential) return credential;
    if (request.url === "https://owner-push.internal/subscription/devices")
      return this.manageDevices(request);
    return super.fetch(request);
  }
}
