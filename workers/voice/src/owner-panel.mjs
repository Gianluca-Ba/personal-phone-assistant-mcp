import { ownerPanelEnabled } from "./owner-clarification.mjs";
import { sameSecret } from "./security.mjs";

const route = /^\/owner\/calls\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
function response(text, status, extra = {}) {
  return new Response(text, { status, headers: { ...headers, ...extra } });
}
function authorized(request, env) {
  const value = request.headers.get("Authorization") ?? "";
  if (!value.startsWith("Basic ") || value.length > 1024) return false;
  try {
    return sameSecret(atob(value.slice(6)), "owner:" + env.OWNER_PANEL_SECRET);
  } catch {
    return false;
  }
}
function callEnded(bridge) {
  return (
    bridge.ended ||
    bridge.failing ||
    bridge.voice?.readyState !== 1 ||
    bridge.context.terminal_at ||
    bridge.context.close_dispatched ||
    bridge.context.failure ||
    bridge.controller?.recipientTerminal
  );
}
export async function routeOwnerPanel(request, env, session = null) {
  const url = new URL(request.url);
  const match = route.exec(url.pathname);
  if (!match) return null;
  if (
    !ownerPanelEnabled(env) ||
    url.origin !== env.OWNER_PANEL_ORIGIN ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      ))
  )
    return response("Not found", 404);
  if (!authorized(request, env))
    return response("Accedi come proprietario.", 401, {
      "WWW-Authenticate":
        'Basic realm="Pannello proprietario staging", charset="UTF-8"',
    });
  if (!["GET", "POST"].includes(request.method))
    return response("Metodo non consentito", 405);
  if (
    request.method === "POST" &&
    (request.headers.get("Origin") !== url.origin ||
      request.headers.get("Content-Type")?.split(";")[0] !==
        "application/x-www-form-urlencoded")
  )
    return response("Origine o formato non valido", 403);
  if (!session)
    return env.VOICE_SESSIONS.get(
      env.VOICE_SESSIONS.idFromName(match[1]),
    ).fetch(request);
  const bridge = session.bridge;
  const gate = bridge.ownerClarification;
  if (!gate || bridge.context?.request_id !== match[1])
    return response("Chiamata non disponibile", 404);
  if (callEnded(bridge)) return response("Chiamata terminata", 410);
  gate.expire();
  if (request.method === "POST") {
    const reader = request.body?.getReader();
    if (!reader) return response("Scelta mancante", 400);
    const chunks = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 256) {
        void reader.cancel();
        return response("Modulo troppo lungo", 413);
      }
      chunks.push(part.value);
    }
    if (callEnded(bridge)) return response("Chiamata terminata", 410);
    const data = new URLSearchParams(Buffer.concat(chunks).toString());
    const status = gate.answer(match[1], data.get("nonce"), data.get("choice"));
    if (status !== 200)
      return response("Questa scelta non è più disponibile.", status);
    return response(null, 303, { Location: url.pathname });
  }
  const q = gate.question;
  const content = gate.pending
    ? `<p>${q.title}</p><p>Rispondi entro ${Math.max(0, Math.ceil((q.deadline - bridge.now()) / 1000))} secondi.</p>
    <form method="post"><input type="hidden" name="nonce" value="${q.nonce}"><button name="choice" value="clarify">${q.clarifyLabel}</button>
    <button name="choice" value="close">Concludi e lascia la questione aperta</button></form>`
    : `<p>${!q ? "In ascolto di una domanda…" : q.status === "expired" ? "Tempo scaduto. L’assistente concluderà la chiamata." : q.status === "provider_closed" ? "Il canale vocale ha chiuso la domanda. L’assistente concluderà la chiamata." : "Scelta registrata."}</p>`;
  return response(
    `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    ${!q ? '<meta http-equiv="refresh" content="3">' : ""}<title>Decisione sulla chiamata</title>
    <style>body{font:1rem/1.5 system-ui;margin:3rem auto;max-width:32rem;padding:0 1rem;color:#142936;background:#f8faf9}button{display:block;margin:1rem 0;padding:.7rem 1rem;font:inherit;cursor:pointer}code{overflow-wrap:anywhere}</style></head>
    <body><main><h1>Decisione sulla chiamata</h1><p>Richiesta <code>${match[1]}</code></p>${content}</main></body></html>`,
    200,
    { "Content-Type": "text/html; charset=utf-8" },
  );
}
