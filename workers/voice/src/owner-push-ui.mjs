import { ownerIcons } from "./owner-push-icons.mjs";
import { ownerMonitorScript } from "./owner-monitor-ui.mjs";

const base = "/owner/";
const manifest = {
  id: base,
  name: "Assistente telefonico",
  short_name: "Assistente",
  lang: "it",
  start_url: base,
  scope: base,
  display: "standalone",
  background_color: "#f8f7f3",
  theme_color: "#0a5b52",
  icons: [192, 512].map((size) => ({
    src: base + "icon-" + size + ".png",
    sizes: size + "x" + size,
    type: "image/png",
    purpose: "any maskable",
  })),
};
const menu = `<details class="panel-menu">
<summary>Menu</summary><nav aria-label="Gestione pannello">
<a href="/owner/dispositivi">Dispositivi collegati</a>
<a href="/owner/password">Cambia password</a>
</nav></details>`;

const page = (monitor, notificationSettings = false) => `<!doctype html>
<html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0a5b52"><link rel="manifest" crossorigin="use-credentials" href="/owner/manifest.webmanifest">
<link rel="apple-touch-icon" sizes="180x180" href="/owner/icon-180.png"><link rel="icon" href="/owner/icon-192.png">
<title>${notificationSettings ? "Notifiche" : "Avvisi personali"} · Assistente telefonico</title>
<style>
:root{font-family:"DM Sans",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#192f2d;background:#f8f7f3;color-scheme:light}
*{box-sizing:border-box}body{margin:0;padding:clamp(1.25rem,5vw,3rem);padding-top:max(env(safe-area-inset-top),clamp(1.25rem,5vw,3rem))}
main{max-width:34rem;margin:clamp(1rem,7vh,5rem) auto}.brand{display:flex;align-items:center;gap:.65rem;color:#0a5b52;font-weight:700;font-size:1rem}.brand img{width:2.1rem;height:2.1rem;border-radius:.65rem}
h1{font-size:clamp(2.25rem,7.6vw,3.5rem);line-height:1.06;letter-spacing:-.05em;margin:2.1rem 0 1rem}p{font-size:1rem;line-height:1.55;margin:0 0 1rem}
section{border-block:1px solid #cfd9d3;padding:1.4rem 0;margin:1.65rem 0}.label{font-weight:700;margin-bottom:.35rem}button{width:100%;font:inherit;font-weight:700;padding:1rem;border:0;border-radius:.65rem;background:#0a5b52;color:white;min-height:48px;cursor:pointer}button:disabled{opacity:.65}
button:focus-visible,a:focus-visible{outline:3px solid #b66423;outline-offset:3px}#demo{color:#07574e;background:transparent;border:1px solid #88a39b;margin:1rem 0;font-weight:600}[hidden]{display:none!important}
small{display:block;font-size:.9rem;line-height:1.55;color:#465c57;margin-top:1rem}
.panel-header{display:flex;align-items:center;justify-content:space-between;gap:.7rem}.panel-menu{position:relative}.panel-menu summary{cursor:pointer;padding:.55rem .65rem;color:#0a5b52;font-weight:700;white-space:nowrap}.panel-menu nav{position:absolute;z-index:1;right:0;min-width:max-content;background:white;border:1px solid #cfd9d3;border-radius:.55rem;padding:.4rem}.panel-menu a{display:block;color:#07574e;padding:.7rem}.panel-menu summary:focus-visible{outline:3px solid #b66423}.monitor-status{color:#465c57}
#follow-up-demo{color:#07574e;background:transparent;border:1px solid #88a39b;font-weight:600}
.booking-demo{margin-top:1rem}.booking-demo summary{cursor:pointer;color:#07574e;font-weight:700;padding:.55rem 0}.booking-demo button{margin-top:.65rem;color:#07574e;background:transparent;border:1px solid #88a39b}
.back-link{color:#07574e;font-weight:700}#test-notification{margin-top:1rem;color:#07574e;background:transparent;border:1px solid #88a39b}#test-status{margin:.8rem 0 0}
</style>
<script src="/owner/app.js" defer></script>${monitor ? '<script src="/owner/monitor.js" defer></script>' : ""}</head><body><main>
<header class="panel-header"><div class="brand"><img src="/owner/icon-192.png" alt="">Assistente telefonico</div>${monitor ? menu : ""}</header>${notificationSettings ? '<p><a class="back-link" href="/owner/">Torna al pannello</a></p><h1>Notifiche</h1>' : "<h1>Avvisi delle chiamate</h1>"}
 ${monitor ? '<p id="monitor-status" class="monitor-status" role="status">Verifica delle richieste in corso…</p>' : ""}
<p>${notificationSettings ? "Attiva gli avvisi su questo dispositivo e verifica la ricezione con una notifica di prova." : "Ricevi un avviso su questo dispositivo quando l’assistente ha bisogno di una tua scelta durante una telefonata."}</p>
<section aria-labelledby="device"><p class="label" id="device">Questo dispositivo</p>
<p id="state" aria-live="polite" role="status">Verifica delle notifiche in corso…</p><button type="button" id="action" hidden></button>
<p id="install" hidden>Su iPhone o iPad con iOS 16.4 o successivo, apri Condividi, scegli «Aggiungi alla schermata Home» e avvia Assistente dalla nuova icona.</p>
<noscript><p>Attiva JavaScript per gestire le notifiche di questo dispositivo.</p></noscript>
${notificationSettings ? '<button type="button" id="test-notification" hidden>Invia notifica di prova</button><p id="test-status" role="status" hidden></p>' : ""}</section>
${
  notificationSettings
    ? ""
    : `<small id="simulation" hidden>Ambiente di prova. Gli invii sono simulati sul server. Il dispositivo può chiedere il permesso di ricevere notifiche.</small>
<button type="button" id="demo" hidden>Prova una domanda simulata</button>
${monitor ? '<button type="button" id="follow-up-demo" hidden>Prova due domande successive</button>' : ""}
${monitor ? '<details id="booking-demo" class="booking-demo" hidden><summary>Prova una prenotazione</summary><button type="button" data-booking="booking_free">Senza pagamento</button><button type="button" data-booking="booking_prepaid">Con pagamento anticipato</button></details>' : ""}
<p id="demo-status" role="status" hidden></p>`
}</main></body></html>`;

// Served as first-party JavaScript so the authenticated page needs no inline script.
const app = String.raw`"use strict";
const state = document.getElementById("state");
const action = document.getElementById("action");
const install = document.getElementById("install");
let registration, subscription, serverKey, operation, testEnabled;
const testButton = document.getElementById("test-notification");
const testStatus = document.getElementById("test-status");
const demo = document.getElementById("demo");
const followUpDemo = document.getElementById("follow-up-demo");
const bookingDemo = document.getElementById("booking-demo");
const bookingButtons = document.querySelectorAll("[data-booking]");
const demoStatus = document.getElementById("demo-status");
const panelPath = /^\/owner\/calls\/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/;
function display(message, label, next) {
  state.textContent = message;
  operation = next;
  action.hidden = !label;
  action.disabled = false;
  action.textContent = label || "";
  if (testButton) testButton.hidden = true;
}
async function api(path, data) {
  const options = { credentials: "same-origin", redirect: "error", cache: "no-store" };
  if (data !== undefined)
    Object.assign(options, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
  const response = await fetch("/owner/push/" + path, options);
  if (!response.ok) {
    const error = Error("request");
    error.status = response.status;
    throw error;
  }
  return response;
}
function getKey(encoded) {
  if (typeof encoded !== "string" || !/^[A-Za-z0-9_-]{87}$/.test(encoded))
    throw Error("key");
  const bytes = Uint8Array.from(
    atob(encoded.replace(/-/g, "+").replace(/_/g, "/") + "="),
    (c) => c.charCodeAt(0),
  );
  if (bytes.length !== 65 || bytes[0] !== 4) throw Error("key");
  return bytes;
}
function localBlock() {
  return Notification.permission === "denied"
    ? "Le notifiche sono bloccate. Puoi riattivarle nelle impostazioni di notifica del dispositivo."
    : null;
}
function appleSubscription(sub) {
  try {
    return new URL(sub.endpoint).origin === "https://web.push.apple.com";
  } catch {
    return false;
  }
}
function unsupportedDevice() {
  display(
    "Il collaudo usa le notifiche di Apple. Su iPhone apri Assistente dalla schermata Home.",
  );
}
function active() {
  display("Avvisi attivi su questo dispositivo.", "Disattiva su questo dispositivo", disable);
  if (testButton) testButton.hidden = !testEnabled;
}
function inactive() {
  const blocked = localBlock();
  if (blocked) display(blocked, "Verifica di nuovo", init);
  else
    display(
      "Avvisi disattivati. Puoi attivarli anche su altri dispositivi.",
      "Attiva su questo dispositivo",
      enable,
    );
}
async function enable() {
  // The permission request must happen in this very button gesture on iOS.
  // Nothing asynchronous precedes subscribe when a subscription is needed.
  if (!subscription)
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: serverKey,
    });
  if (!appleSubscription(subscription)) {
    await subscription.unsubscribe();
    subscription = null;
    unsupportedDevice();
    return;
  }
  try {
    await api("subscribe", { subscription: subscription.toJSON() });
  } catch (error) {
    if (error.status !== 409) throw error;
    display(
      "Hai raggiunto il limite di dispositivi. Disattiva gli avvisi su uno dei dispositivi collegati e riprova.",
      "Riprova l’attivazione",
      enable,
    );
    return;
  }
  active();
}
async function disable() {
  if (testStatus) testStatus.hidden = true;
  if (subscription) {
    await api("unsubscribe", { endpoint: subscription.endpoint });
    if (!(await subscription.unsubscribe())) {
      subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        display(
          "Il server ha sospeso gli avvisi. Completa la disattivazione sul dispositivo.",
          "Completa disattivazione",
          disable,
        );
        return;
      }
    }
  }
  subscription = null;
  inactive();
}
async function init() {
  display("Verifica delle notifiche in corso…");
  install.hidden = true;
  if (demo) demo.hidden = true;
  if (followUpDemo) followUpDemo.hidden = true;
  if (bookingDemo) bookingDemo.hidden = true;
  try {
    const config = await (await api("config")).json();
    testEnabled = config.testEnabled === true;
    if (demo) {
      document.getElementById("simulation").hidden = config.simulated !== true;
      demo.hidden = config.demoUrl !== "/owner/push/demo";
      if (followUpDemo) followUpDemo.hidden = demo.hidden || config.simulated !== true;
      if (bookingDemo) bookingDemo.hidden = demo.hidden || config.simulated !== true;
      demo.textContent =
        config.simulated === false
          ? "Prova un avviso sul mio iPhone"
          : "Prova una domanda simulata";
    }
    const appleMobile =
      /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (
      appleMobile &&
      !(navigator.standalone === true || matchMedia("(display-mode: standalone)").matches)
    ) {
      display("Apri l’app dalla schermata Home per attivare gli avvisi.");
      install.hidden = false;
      return;
    }
    if (
      !window.isSecureContext ||
      !("serviceWorker" in navigator) ||
      !("PushManager" in window) ||
      !("Notification" in window)
    ) {
      display("Questo browser non supporta le notifiche web in questa modalità.");
      return;
    }
    serverKey = getKey(config.publicKey);
    await navigator.serviceWorker.register("/owner/sw.js", {
      scope: "/owner/",
      updateViaCache: "none",
    });
    registration = await navigator.serviceWorker.ready;
    if (registration.scope !== location.origin + "/owner/") throw Error("scope");
    subscription = await registration.pushManager.getSubscription();
    if (localBlock()) {
      inactive();
      return;
    }
    if (subscription && !appleSubscription(subscription)) {
      unsupportedDevice();
      return;
    }
    const previousKey = subscription?.options?.applicationServerKey;
    if (
      previousKey &&
      !serverKey.every((byte, index) => byte === new Uint8Array(previousKey)[index])
    ) {
      display(
        "Questo dispositivo ha una vecchia iscrizione. Rimuovila prima di riattivare gli avvisi.",
        "Rimuovi la vecchia iscrizione",
        disable,
      );
      return;
    }
    if (
      subscription &&
      (await (await api("status", { endpoint: subscription.endpoint })).json())
        .subscribed === true
    )
      active();
    else inactive();
  } catch (e) {
    failure(e);
  }
}
function failure(error) {
  if (error?.status === 401) {
    display("Accedi di nuovo per gestire gli avvisi.", "Riapri il pannello", () =>
      location.reload(),
    );
    return;
  }
  if (error?.name === "NotAllowedError") {
    inactive();
    return;
  }
  display("Impossibile verificare le impostazioni degli avvisi.", "Riprova", init);
}
action.addEventListener("click", async () => {
  if (!operation || action.disabled) return;
  const op = operation;
  action.disabled = true;
  try {
    await op();
  } catch (e) {
    failure(e);
  }
});
testButton?.addEventListener("click", async () => {
  if (!testEnabled || !subscription || testButton.hidden || testButton.disabled) return;
  testButton.disabled = action.disabled = true;
  testStatus.hidden = false;
  testStatus.textContent = "Invio della notifica di prova…";
  try {
    await api("test", { endpoint: subscription.endpoint });
    testStatus.textContent = "Il servizio push ha accettato la prova. Controlla il Centro Notifiche di questo dispositivo.";
  } catch (error) {
    if (error.status === 410) {
      testStatus.textContent = "L’iscrizione è scaduta. Riattiva gli avvisi e riprova.";
      if (await subscription.unsubscribe().catch(() => false)) {
        subscription = null;
        await init();
      } else {
        display(
          "Rimuovi l’iscrizione scaduta prima di riattivare gli avvisi.",
          "Rimuovi l’iscrizione scaduta",
          disable,
        );
      }
    } else if (error.status === 404) {
      testStatus.textContent = "Questo dispositivo non risulta più collegato. Verifica l’attivazione degli avvisi.";
      await init();
    } else if (error.status === 401) {
      testStatus.textContent = "Accedi di nuovo per inviare la prova.";
      failure(error);
    } else if (error.status === 429) {
      testStatus.textContent = "La prova è momentaneamente limitata. Attendi prima di riprovare.";
    } else {
      testStatus.textContent = "Impossibile confermare l’invio della prova.";
    }
  } finally {
    testButton.disabled = action.disabled = false;
  }
});
async function startDemo(button, payload) {
  if (button.disabled || button.hidden) return;
  demo.disabled = true;
  if (followUpDemo) followUpDemo.disabled = true;
  for (const booking of bookingButtons) booking.disabled = true;
  demoStatus.hidden = false;
  demoStatus.textContent = "Apertura della domanda…";
  try {
    const data = await (await api("demo", payload)).json();
    if (typeof data.panelUrl !== "string" || !panelPath.test(data.panelUrl))
      throw Error("panel");
    if (typeof window.ownerMonitorOpen === "function")
      window.ownerMonitorOpen(data.panelUrl);
    else location.assign(data.panelUrl);
  } catch (error) {
    demoStatus.textContent =
      error?.status === 401
        ? "L’accesso è scaduto. Ricarica il pannello, accedi e riprova."
        : error?.status === 403
          ? "Il pannello ha rifiutato la richiesta. Ricarica questa pagina e riprova."
          : "Impossibile aprire la prova. Puoi riprovare.";
  } finally {
    demo.disabled = false;
    if (followUpDemo) followUpDemo.disabled = false;
    for (const booking of bookingButtons) booking.disabled = false;
  }
}
demo?.addEventListener("click", () => startDemo(demo, {}));
followUpDemo?.addEventListener("click", () =>
  startDemo(followUpDemo, { scenario: "follow_up" }),
);
for (const booking of bookingButtons)
  booking.addEventListener("click", () =>
    startDemo(booking, { scenario: booking.dataset.booking }),
  );
void init();`;

const serviceWorker = String.raw`"use strict";
function canonical(data) {
  if (data?.type === "owner-test") return { type: "owner-test" };
  if (
    data?.type !== "owner-clarification" ||
    typeof data.requestId !== "string" ||
    !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(data.requestId) ||
    !Number.isSafeInteger(data.deadline) ||
    data.deadline <= 0
  )
    return null;
  return {
    type: "owner-clarification",
    requestId: data.requestId,
    deadline: data.deadline,
  };
}
self.addEventListener("push", (event) => {
  let data = null;
  try {
    data = canonical(event.data?.json());
  } catch {}
  // Safari requires a user-visible notification for every received push.
  // Only the authenticated page can establish whether a choice remains open.
  event.waitUntil(
    self.registration.showNotification(data?.type === "owner-test" ? "Assistente telefonico" : "Pannello privato", {
      body: data?.type === "owner-test" ? "Notifica di prova." : "Apri il pannello per verificare lo stato.",
      icon: "/owner/icon-192.png",
      data,
    }),
  );
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const call = canonical(event.notification.data);
  // Opening the canonical authenticated page rechecks the authoritative clock, including after late OS delivery.
  const path = call?.type === "owner-test" ? "/owner/notifiche" : call ? "/owner/calls/" + call.requestId : "/owner/";
  event.waitUntil(self.clients.openWindow(new URL(path, self.location.origin).href));
});`;

export function ownerPushAsset(
  pathname,
  { monitor = false, notificationSettings = false } = {},
) {
  const privacy = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; manifest-src 'self'; worker-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  };
  function respond(body, type, extra = {}) {
    return new Response(body, {
      headers: { ...privacy, "Content-Type": type, ...extra },
    });
  }
  if (pathname === "/owner/")
    return respond(page(monitor), "text/html; charset=utf-8");
  if (pathname === "/owner/notifiche" && notificationSettings)
    return respond(page(false, true), "text/html; charset=utf-8");
  if (pathname === "/owner/monitor.js" && monitor)
    return respond(ownerMonitorScript, "text/javascript; charset=utf-8");
  if (pathname === "/owner/manifest.webmanifest")
    return respond(
      JSON.stringify(manifest),
      "application/manifest+json; charset=utf-8",
    );
  if (pathname === "/owner/app.js")
    return respond(app, "text/javascript; charset=utf-8");
  if (pathname === "/owner/sw.js")
    return respond(serviceWorker, "text/javascript; charset=utf-8", {
      "Service-Worker-Allowed": "/owner/",
    });
  const size = /^\/owner\/icon-(180|192|512)\.png$/.exec(pathname)?.[1];
  if (size)
    return respond(Buffer.from(ownerIcons.get(size), "base64"), "image/png");
  return null;
}
