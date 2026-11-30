import {
  OWNER_CUSTOM_MAX_LENGTH,
  ownerPanelEnabled,
} from "./owner-clarification.mjs";
import { sameSecret } from "./security.mjs";

export const OWNER_PANEL_FORM_MAX_BYTES = 4096;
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
export function ownerAuthorized(request, env) {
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
    bridge.ownerClarification?.ended ||
    bridge.ended ||
    bridge.failing ||
    bridge.voice?.readyState !== 1 ||
    bridge.context.terminal_at ||
    bridge.context.close_dispatched ||
    bridge.context.failure ||
    bridge.controller?.recipientTerminal
  );
}
const stateHeader = "X-Owner-Panel-State";
const RETURN_HOME_MS = 30000;
const tokyoTime = new Intl.DateTimeFormat("it-IT", {
  timeZone: "Asia/Tokyo",
  dateStyle: "short",
  timeStyle: "medium",
});
// Poll only the authenticated read surface. Preserve focus and the form while
// the same question is pending. A decision is always a native user-initiated POST.
const panelScript = `
const panel = document.getElementById("decision");
let expiredTimer, pollTimer, busy = false, finished = false;
function scheduleExpiry(requestStart) {
  clearTimeout(expiredTimer);
  const form = panel.querySelector("form");
  if (!form) return;
  const remaining = Number(form.dataset.remainingMs) - (performance.now() - requestStart);
  expiredTimer = setTimeout(() => {
    panel.textContent = "La finestra di risposta si è chiusa.";
    poll();
  }, Math.max(0, remaining));
}
async function poll() {
  if (busy || finished || panel.dataset.state === "recorded") return;
  clearTimeout(pollTimer);
  busy = true;
  const start = performance.now();
  try {
    const res = await fetch(location.pathname, {
      method: "GET", cache: "no-store", credentials: "same-origin", redirect: "error",
      headers: {"X-Owner-Panel-State": panel.dataset.state},
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 204) return;
    if ([401, 403, 404, 410].includes(res.status)) {
      finished = true;
      clearTimeout(expiredTimer);
      panel.textContent = "Questa scelta non è più disponibile.";
      const message = await res.text();
      if (message) panel.textContent = message;
      return;
    }
    const state = res.headers.get("X-Owner-Panel-State");
    if (res.ok && state && panel.dataset.state !== state) {
      const template = document.createElement("template");
      template.innerHTML = await res.text();
      panel.replaceChildren(template.content);
      panel.dataset.state = state;
      scheduleExpiry(start);
      window.dispatchEvent(new Event("owner-panel-change"));
    }
  } catch {} finally {
    busy = false;
    if (!finished) pollTimer = setTimeout(poll, 2000);
  }
}
const navigation = performance.getEntriesByType("navigation")[0];
scheduleExpiry(navigation?.requestStart || performance.now());
pollTimer = setTimeout(poll, 1000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
`;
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
  if (!ownerAuthorized(request, env))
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
  const monitor = env.OWNER_STAGE_MONITOR === "enabled";
  const receiptAt = monitor ? gate.question?.ownerAnswerAt : undefined;
  if (
    callEnded(bridge) &&
    (request.method === "POST" || receiptAt === undefined)
  )
    return response("Chiamata terminata", 410);
  if (gate.insufficientTime)
    return response(
      "Il tempo rimasto è insufficiente. L’assistente concluderà la chiamata lasciando aperta la questione.",
      410,
    );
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
      if (size > OWNER_PANEL_FORM_MAX_BYTES) {
        void reader.cancel();
        return response("Modulo troppo lungo", 413);
      }
      chunks.push(part.value);
    }
    if (callEnded(bridge)) return response("Chiamata terminata", 410);
    const data = new URLSearchParams(Buffer.concat(chunks).toString());
    const choice = data.get("choice");
    const expectedFields =
      choice === "custom"
        ? ["nonce", "choice", "customText"]
        : ["nonce", "choice"];
    if (
      data.size !== expectedFields.length ||
      expectedFields.some((key) => data.getAll(key).length !== 1)
    )
      return response("Il modulo della risposta non è valido.", 400);
    const status = gate.answer(
      match[1],
      data.get("nonce"),
      choice,
      data.get("customText"),
    );
    if (choice === "custom" && status === 400)
      return response(
        `La risposta non è valida. Torna alla domanda e inserisci un chiarimento entro ${OWNER_CUSTOM_MAX_LENGTH} caratteri.`,
        400,
      );
    if (status !== 200)
      return response("Questa scelta non è più disponibile.", status);
    if (monitor) gate.question.ownerAnswerAt = bridge.now();
    return response(null, 303, { Location: url.pathname });
  }
  const q = gate.question;
  const state = receiptAt === undefined ? (q?.status ?? "idle") : "recorded";
  const previous = request.headers.get(stateHeader);
  if (previous === state) return response(null, 204);
  const returnDelay =
    receiptAt === undefined
      ? 0
      : Math.max(0, RETURN_HOME_MS - (bridge.now() - receiptAt));
  const content =
    state === "recorded"
      ? `<p class="receipt">Richiesta registrata</p>
    <a class="home-link" href="/owner/">Torna alla home</a>
    <p>Ritorno alla home tra <span data-return-home-ms="${returnDelay}" aria-live="off">${Math.ceil(returnDelay / 1000)}</span> s.</p>`
      : gate.pending
        ? `<p>${q.title}</p><p>Rispondi entro <time datetime="${new Date(q.deadline).toISOString()}">${tokyoTime.format(q.deadline)} JST</time> (ora di Tokyo).</p>
    <form method="post" data-remaining-ms="${Math.max(0, q.deadline - bridge.now())}"><input type="hidden" name="nonce" value="${q.nonce}"><button name="choice" value="clarify">${q.clarifyLabel}</button>
    <button name="choice" value="close">Concludi e lascia la questione aperta</button></form>
    <form method="post" class="custom">
      <input type="hidden" name="nonce" value="${q.nonce}"><input type="hidden" name="choice" value="custom">
      <label for="custom-answer">La tua domanda per l’interlocutore</label>
      <p id="custom-help">Chiedi un chiarimento sul compito già approvato. Evita dati personali. Massimo ${OWNER_CUSTOM_MAX_LENGTH} caratteri.</p>
      <textarea id="custom-answer" name="customText" rows="3" maxlength="${OWNER_CUSTOM_MAX_LENGTH}" required autocomplete="off" aria-describedby="custom-help"></textarea>
      <button type="submit">Invia la tua domanda</button>
    </form>`
        : `<p>${!q ? "In ascolto di una domanda…" : state === "delivering" ? "Scelta inviata. In attesa della conferma del servizio vocale." : state === "expired" ? "Tempo scaduto. L’assistente concluderà la chiamata." : state === "provider_closed" ? "Il canale vocale ha chiuso la domanda. L’assistente concluderà la chiamata." : "Scelta registrata."}</p>`;
  const htmlHeaders = {
    "Content-Type": "text/html; charset=utf-8",
    [stateHeader]: state,
  };
  if (previous !== null) return response(content, 200, htmlHeaders);
  const nonce = crypto.randomUUID();
  return response(
    `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Decisione sulla chiamata</title>
    <style>body{font:1rem/1.5 system-ui;margin:3rem auto;max-width:32rem;padding:0 1rem;color:#142936;background:#f8faf9}button{display:block;margin:1rem 0;padding:.7rem 1rem;font:inherit;cursor:pointer}code{overflow-wrap:anywhere}.custom{border-top:1px solid #acbabd;padding-top:1rem}.custom label{font-weight:600}.custom p{margin:.35rem 0 .6rem}.custom textarea{box-sizing:border-box;width:100%;padding:.6rem;font:inherit;resize:vertical}button:focus-visible,textarea:focus-visible,a:focus-visible{outline:2px solid #0a5b52;outline-offset:2px}.receipt{color:#0a5b52;font-size:1.25rem;font-weight:700}.home-link{display:inline-block;background:#0a5b52;color:white;padding:.7rem 1rem;border-radius:.5rem;margin-bottom:.35rem}</style>
    ${monitor ? '<script src="/owner/monitor.js" defer></script>' : ""}</head>
    <body><main><h1>Decisione sulla chiamata</h1>${env.OWNER_STAGE_FOLLOW_UP === "enabled" ? "<p>Domanda di follow-up</p>" : ""}<p>Richiesta <code>${match[1]}</code></p>
    <section id="decision" data-state="${state}"${monitor && q ? ' data-monitor-deadline="' + q.deadline + '"' : ""} aria-live="polite">${content}</section>
    <noscript><p><a href="${url.pathname}">Aggiorna lo stato della chiamata</a></p></noscript>
    </main><script nonce="${nonce}">${panelScript}</script></body></html>`,
    200,
    {
      ...htmlHeaders,
      // Same-origin navigational POSTs must carry the actual Origin in browsers.
      "Referrer-Policy": "same-origin",
      "Content-Security-Policy":
        headers["Content-Security-Policy"] +
        "; connect-src 'self'; script-src 'nonce-" +
        nonce +
        "'" +
        (monitor ? " 'self'" : ""),
    },
  );
}
