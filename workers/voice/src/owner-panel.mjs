import {
  OWNER_CUSTOM_MAX_LENGTH,
  ownerPanelEnabled,
} from "./owner-clarification.mjs";
import { isBookingDecision } from "./owner-booking-decision.mjs";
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
const bookingTime = new Intl.DateTimeFormat("it-IT", {
  timeZone: "Asia/Tokyo",
  dateStyle: "long",
  timeStyle: "short",
});
const bookingPrice = new Intl.NumberFormat("it-IT", {
  style: "currency",
  currency: "JPY",
  currencyDisplay: "code",
});
const htmlEntities = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHTML(text) {
  return String(text).replace(
    /[&<>"']/g,
    (character) => htmlEntities[character],
  );
}

const speakerLabels = new Map([
  ["assistente", "Assistente"],
  ["interlocutore", "Interlocutore"],
  ["proprietario", "Tu"],
]);

function summaryText(value) {
  if (typeof value !== "string") return "";
  return value
    .slice(0, 1024)
    .replace(/[\p{C}\s]+/gu, " ")
    .trim()
    .slice(0, 240);
}

function callSummaryCard(summary, recorded) {
  if (!Array.isArray(summary?.exchanges)) return "";
  const goal = summaryText(summary.goal);
  const pending = recorded
    ? "La scelta è stata registrata. L’esito presso l’interlocutore resta da verificare."
    : summaryText(summary.pending);
  const exchanges = summary.exchanges.slice(0, 6).flatMap((exchange) => {
    const speaker = speakerLabels.get(exchange?.speaker);
    const text = summaryText(exchange?.summary);
    return speaker && text
      ? [`<li><strong>${speaker}</strong> ${escapeHTML(text)}</li>`]
      : [];
  });
  if (!goal || !exchanges.length) return "";
  return `<section class="call-summary" aria-labelledby="call-summary-title">
    <h2 id="call-summary-title">Finora nella chiamata</h2>
    <p><strong>Obiettivo</strong> ${escapeHTML(goal)}</p>
    <ol>${exchanges.join("")}</ol>
    ${pending ? `<p><strong>In sospeso</strong> ${escapeHTML(pending)}</p>` : ""}
  </section>`;
}

function bookingCard(question) {
  const offer = question.bookingOffer;
  if (!offer) return "";
  const paid = offer.payment === "checkout";
  const action = paid ? "request_checkout" : "accept_booking";
  const button = paid
    ? "Chiedi il canale di pagamento ufficiale"
    : "Accetta l’orario e chiedi conferma";
  return `<section class="booking-offer" aria-labelledby="offer-title">
    <h2 id="offer-title">Offerta di prenotazione simulata</h2>
    <dl>
      <dt>Esercente</dt><dd>${escapeHTML(offer.merchant)}</dd>
      <dt>Servizio</dt><dd>${escapeHTML(offer.service)}</dd>
      <dt>Orario</dt><dd><time datetime="${escapeHTML(offer.startsAt)}">${bookingTime.format(Date.parse(offer.startsAt))} JST</time></dd>
      <dt>Totale</dt><dd>${bookingPrice.format(offer.totalMinor)}</dd>
      <dt>Pagamento</dt><dd>${paid ? "Richiesto in anticipo." : "Nessun pagamento richiesto."}</dd>
    </dl>
    <p>${paid ? "L’assistente chiederà come pagare tramite il canale ufficiale. La prenotazione resta in sospeso." : "L’assistente chiederà di riservare questo orario alle condizioni mostrate e attenderà conferma."}</p>
    <form method="post">
      <input type="hidden" name="nonce" value="${question.nonce}">
      <input type="hidden" name="offerId" value="${escapeHTML(offer.id)}">
      <button name="choice" value="${action}">${button}</button>
    </form>
  </section>`;
}

function panelState(question) {
  if (question?.status !== "waiting") return question?.status ?? "idle";
  if (question.waitRequested) return "waiting-notified";
  return question.typingExtended ? "waiting-extended" : "waiting";
}

function timingMessage(question) {
  if (question.waitNotice)
    return "Avviso simulato. «" + question.waitNotice + "»";
  if (question.typingExtended) return "Tempo di scrittura esteso.";
  return "Il tempo si estende una volta appena inizi a scrivere.";
}

function pauseNotice(remainingMs) {
  const amount =
    remainingMs >= 90000
      ? "un paio di minuti"
      : remainingMs >= 45000
        ? "un minuto"
        : "ancora qualche istante";
  return "Gianluca sta verificando. Potrebbe attendere " + amount + "?";
}

function updateResponseWindow(bridge, callId, nonce, choice) {
  const gate = bridge.ownerClarification;
  const previouslyRequested = gate.question?.waitRequested === true;
  const status =
    choice === "request_wait"
      ? gate.requestWait(callId, nonce)
      : gate.extendForTyping(callId, nonce);
  if (status !== 200)
    return response("Non è possibile prolungare l’attesa.", status);
  const q = gate.question;
  const newNotice = !previouslyRequested && q.waitRequested === true;
  const remainingMs = Math.max(0, q.deadline - bridge.now());
  if (newNotice) q.waitNotice = pauseNotice(remainingMs);
  return Response.json(
    {
      remainingMs,
      expiresAt: q.deadline,
      deadlineLabel: tokyoTime.format(q.deadline) + " JST",
      typingExtended: q.typingExtended === true,
      waitRequested: q.waitRequested === true,
      newNotice,
      notice: q.waitNotice ?? null,
      message: timingMessage(q),
      state: panelState(q),
    },
    { headers },
  );
}

// Poll only the authenticated read surface. Preserve focus and the form while
// the same question is pending. A decision is always a native user-initiated POST.
const panelScript = `
const panel = document.getElementById("decision");
let expiredTimer, pollTimer, busy = false, finished = false;
const typingEnabled = panel.dataset.typingExtension === "enabled";
let extensionRequest, deferredSubmit, localExpiry = false;
const pendingState = (state) => state === "waiting" || state.startsWith("waiting-");
const timingForm = () => panel.querySelector("form[data-remaining-ms]");
const deadlineLabel = () => panel.querySelector("[data-owner-deadline]");
const waitButton = () => panel.querySelector("[data-owner-ask-wait]");
const extensionStatus = () => panel.querySelector("[data-owner-extension-status]");
const countdownLabel = () => panel.querySelector("[data-owner-countdown]");
function setLocallyExpired(expired) {
  localExpiry = expired;
  for (const button of panel.querySelectorAll("form button")) {
    if (expired && !button.disabled) {
      button.dataset.deadlineDisabled = "true";
      button.disabled = true;
    } else if (!expired && button.dataset.deadlineDisabled) {
      delete button.dataset.deadlineDisabled;
      button.disabled = false;
    }
  }
  updateWaitButton();
}
function updateWaitButton() {
  const button = waitButton();
  if (button) button.disabled = localExpiry ||
    deadlineLabel()?.dataset.waitRequested === "true" || Boolean(extensionRequest);
}
function scheduleExpiry(requestStart) {
  clearTimeout(expiredTimer);
  const form = timingForm();
  if (!form) return;
  const end = requestStart + Number(form.dataset.remainingMs);
  if (typingEnabled) {
    const tick = () => {
      const remaining = Math.max(0, end - performance.now());
      const countdown = countdownLabel();
      if (countdown) countdown.textContent = Math.ceil(remaining / 1000) + " s";
      if (remaining === 0) {
        setLocallyExpired(true);
        void poll();
        return;
      }
      setLocallyExpired(false);
      expiredTimer = setTimeout(tick, Math.max(16, remaining % 1000 || 1000));
    };
    tick();
    return;
  }
  expiredTimer = setTimeout(() => {
    panel.textContent = "La finestra di risposta si è chiusa.";
    poll();
  }, Math.max(0, end - performance.now()));
}
function applyWindow(update, requestStart) {
  const deadline = deadlineLabel();
  const form = timingForm();
  if (!deadline || !form || !Number.isFinite(update.remainingMs) ||
      !Number.isFinite(update.expiresAt) || update.expiresAt < Date.parse(deadline.dateTime))
    return;
  const alreadyAsked = deadline.dataset.waitRequested === "true";
  const alreadyExtended = deadline.dataset.typingExtended === "true";
  if ((alreadyAsked && !update.waitRequested) || (alreadyExtended && !update.typingExtended))
    return;
  deadline.dateTime = new Date(update.expiresAt).toISOString();
  deadline.textContent = update.deadlineLabel;
  deadline.dataset.typingExtended = String(update.typingExtended);
  deadline.dataset.waitRequested = String(update.waitRequested);
  form.dataset.remainingMs = String(update.remainingMs);
  const status = extensionStatus();
  if (status && update.message) status.textContent = update.message;
  panel.dataset.state = update.state;
  scheduleExpiry(requestStart);
}
function requestExtension(choice) {
  if (extensionRequest || !pendingState(panel.dataset.state)) return;
  const nonce = timingForm()?.querySelector("input[name=nonce]")?.value;
  if (!nonce) return;
  const started = performance.now();
  const status = extensionStatus();
  if (status && choice === "request_wait") status.textContent = "Richiesta di attesa in corso…";
  extensionRequest = (async () => {
    try {
      const response = await fetch(location.pathname, {
        method: "POST", cache: "no-store", credentials: "same-origin", redirect: "error",
        body: new URLSearchParams({nonce, choice}),
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) {
        if (status) status.textContent = "Non è stato possibile prolungare l’attesa.";
        if ([409, 410].includes(response.status)) void poll();
        return;
      }
      applyWindow(await response.json(), started);
    } catch {
      if (status) status.textContent = "Non è stato possibile prolungare l’attesa. Riprova ora.";
    }
  })().finally(() => {
    extensionRequest = null;
    updateWaitButton();
  });
  updateWaitButton();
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
      if (typingEnabled && pendingState(panel.dataset.state) && pendingState(state)) {
        const deadline = template.content.querySelector("[data-owner-deadline]");
        const form = template.content.querySelector("form[data-remaining-ms]");
        if (deadline && form) applyWindow({
          state,
          expiresAt: Date.parse(deadline.dateTime),
          deadlineLabel: deadline.textContent,
          remainingMs: Number(form.dataset.remainingMs),
          typingExtended: deadline.dataset.typingExtended === "true",
          waitRequested: deadline.dataset.waitRequested === "true",
          message: template.content.querySelector("[data-owner-extension-status]")?.textContent,
        }, start);
        return;
      }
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
if (typingEnabled) {
  panel.addEventListener("input", (event) => {
    if (event.target.matches("textarea[name=customText]") && event.target.value.trim() &&
        !localExpiry && deadlineLabel()?.dataset.typingExtended !== "true") requestExtension("typing");
  });
  panel.addEventListener("click", (event) => {
    if (event.target.closest("[data-owner-ask-wait]")) requestExtension("request_wait");
  });
  panel.addEventListener("submit", (event) => {
    if (!extensionRequest) return;
    event.preventDefault();
    if (deferredSubmit) return;
    const form = event.target, submitter = event.submitter;
    deferredSubmit = extensionRequest.then(() => {
      deferredSubmit = null;
      if (form.isConnected && !localExpiry) form.requestSubmit(submitter || undefined);
    });
  });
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
  const typing = monitor && env.OWNER_STAGE_TYPING === "enabled";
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
    const booking = isBookingDecision(choice);
    if (booking && !monitor) return response("Scelta non disponibile.", 400);
    const expectedFields =
      choice === "custom"
        ? ["nonce", "choice", "customText"]
        : booking
          ? ["nonce", "choice", "offerId"]
          : ["nonce", "choice"];
    if (
      data.size !== expectedFields.length ||
      expectedFields.some((key) => data.getAll(key).length !== 1)
    )
      return response("Il modulo della risposta non è valido.", 400);
    if (choice === "typing" || choice === "request_wait")
      return typing
        ? updateResponseWindow(bridge, match[1], data.get("nonce"), choice)
        : response("Scelta non disponibile.", 400);
    const status = gate.answer(
      match[1],
      data.get("nonce"),
      choice,
      data.get("customText"),
      data.get("offerId"),
    );
    if (choice === "custom" && status === 400)
      return response(
        `La risposta non è valida. Torna alla domanda e inserisci un chiarimento entro ${OWNER_CUSTOM_MAX_LENGTH} caratteri${gate.question?.bookingOffer ? " senza dati di pagamento" : ""}.`,
        400,
      );
    if (status !== 200)
      return response("Questa scelta non è più disponibile.", status);
    if (monitor) {
      gate.question.ownerAnswerAt = bridge.now();
      if (booking) gate.question.bookingChoice = choice;
    }
    return response(null, 303, { Location: url.pathname });
  }
  const q = gate.question;
  const state = receiptAt === undefined ? panelState(q) : "recorded";
  const previous = request.headers.get(stateHeader);
  if (previous === state) return response(null, 204);
  const returnDelay =
    receiptAt === undefined
      ? 0
      : Math.max(0, RETURN_HOME_MS - (bridge.now() - receiptAt));
  const remainingMs = q ? Math.max(0, q.deadline - bridge.now()) : 0;
  const summary =
    monitor && env.OWNER_PUSH_DEMO === "synthetic"
      ? callSummaryCard(bridge.context.owner_demo_summary, state === "recorded")
      : "";
  const content =
    state === "recorded"
      ? `<p class="receipt">Richiesta registrata</p>
    ${q.bookingChoice === "accept_booking" ? "<p>Accettazione dell’orario registrata. La conferma della prenotazione spetta all’esercente.</p>" : q.bookingChoice === "request_checkout" ? "<p>Richiesta del canale di pagamento registrata. La prenotazione resta in sospeso.</p>" : ""}
    <a class="home-link" href="/owner/">Torna alla home</a>
    <p>Ritorno alla home tra <span data-return-home-ms="${returnDelay}" aria-live="off">${Math.ceil(returnDelay / 1000)}</span> s.</p>
    ${summary}`
      : gate.pending
        ? `<p>${q.title}</p><p>Rispondi entro <time datetime="${new Date(q.deadline).toISOString()}"${typing ? ' data-owner-deadline data-typing-extended="' + (q.typingExtended === true) + '" data-wait-requested="' + (q.waitRequested === true) + '"' : ""}>${tokyoTime.format(q.deadline)} JST</time> (ora di Tokyo).${typing ? ' Restano <span data-owner-countdown aria-live="off">' + Math.ceil(remainingMs / 1000) + " s</span>." : ""}</p>
    ${typing ? '<p data-owner-extension-status role="status">' + escapeHTML(timingMessage(q)) + '</p><button type="button" data-owner-ask-wait' + (q.waitRequested ? " disabled" : "") + ">Chiedi un minuto di tempo</button>" : ""}
    ${summary}
    ${monitor ? bookingCard(q) : ""}
    <form method="post" data-remaining-ms="${remainingMs}"><input type="hidden" name="nonce" value="${q.nonce}"><button name="choice" value="clarify">${q.clarifyLabel}</button>
    <button name="choice" value="close">Concludi e lascia la questione aperta</button></form>
    <form method="post" class="custom">
      <input type="hidden" name="nonce" value="${q.nonce}"><input type="hidden" name="choice" value="custom">
      <label for="custom-answer">La tua domanda per l’interlocutore</label>
      <p id="custom-help">${monitor && q.bookingOffer ? "Puoi chiedere un chiarimento o proporre un altro orario." : "Chiedi un chiarimento sul compito già approvato."} Evita dati personali${monitor && q.bookingOffer ? " e dati di pagamento" : ""}. Massimo ${OWNER_CUSTOM_MAX_LENGTH} caratteri.</p>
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
    <style>body{font:1rem/1.5 system-ui;margin:3rem auto;max-width:32rem;padding:0 1rem;color:#142936;background:#f8faf9}button{display:block;margin:1rem 0;padding:.7rem 1rem;font:inherit;cursor:pointer}code{overflow-wrap:anywhere}.booking-offer,.call-summary{padding:.9rem 1rem;background:white;border:1px solid #acbabd;border-radius:.5rem}.booking-offer h2,.call-summary h2{margin:0 0 .7rem;font-size:1.15rem}.call-summary{margin:.9rem 0;overflow-wrap:anywhere}.call-summary p{margin:.5rem 0}.call-summary ol{margin:.5rem 0;padding-inline-start:1.2rem}.call-summary li+li{margin-top:.35rem}.booking-offer dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:.22rem .8rem}.booking-offer dt{font-weight:600}.booking-offer dd{margin:0;overflow-wrap:anywhere}.booking-offer button{background:#0a5b52;border:0;border-radius:.5rem;color:white;font-weight:600;margin-bottom:0}.custom{border-top:1px solid #acbabd;padding-top:1rem}.custom label{font-weight:600}.custom p{margin:.35rem 0 .6rem}.custom textarea{box-sizing:border-box;width:100%;padding:.6rem;font:inherit;resize:vertical}button:focus-visible,textarea:focus-visible,a:focus-visible{outline:2px solid #0a5b52;outline-offset:2px}.receipt{color:#0a5b52;font-size:1.25rem;font-weight:700}.home-link{display:inline-block;background:#0a5b52;color:white;padding:.7rem 1rem;border-radius:.5rem;margin-bottom:.35rem}</style>
    ${monitor ? '<script src="/owner/monitor.js" defer></script>' : ""}</head>
    <body><main><h1>Decisione sulla chiamata</h1>${env.OWNER_STAGE_FOLLOW_UP === "enabled" ? "<p>Domanda di follow-up</p>" : ""}<p>Richiesta <code>${match[1]}</code></p>
    <section id="decision" data-state="${state}"${monitor && q ? ' data-monitor-deadline="' + (q.initialDeadline ?? q.deadline) + '"' : ""}${typing ? ' data-typing-extension="enabled"' : ""} aria-live="polite">${content}</section>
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
