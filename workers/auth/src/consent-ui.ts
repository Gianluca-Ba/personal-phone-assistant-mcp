import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );

const permissions: Record<string, string> = {
  "calls:read": "Consultare chiamate e riepiloghi",
  "calls:write": "Preparare richieste e gestire le note",
  "calls:execute": "Avviare una chiamata dopo la tua conferma specifica",
  offline_access: "Mantenere il collegamento tra una sessione e l’altra",
};

const mark =
  '<svg aria-hidden="true" width="34" height="34" viewBox="0 0 36 36" fill="none"><rect width="36" height="36" rx="10" fill="currentColor"/><path d="M8 17v3m5-8v13m5-18v22m5-17v13m5-8v3" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/></svg>';

function shell(title: string, main: string, interactive = false) {
  return `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Personal Phone Assistant</title><link rel="stylesheet" referrerpolicy="no-referrer" href="/consent/appearance.css">${interactive ? '<script defer referrerpolicy="no-referrer" src="/consent/interaction.js"></script>' : ""}</head><body><main><header>${mark}<span>Personal Phone Assistant</span></header>${main}</main></body></html>`;
}

export function consentDocument(
  client: ConsentDescription,
  scope: string[],
  handle: string,
  offerOfflineAccess: boolean,
) {
  const items = scope
    .map(
      (s) => `<li><span>${permissions[s]}</span><code>${escape(s)}</code></li>`,
    )
    .join("");
  return shell(
    "Collega il tuo assistente",
    `<h1>Collega il tuo<br>assistente telefonico</h1><p class="intro">Controlla l’app e i permessi prima di autorizzare l’accesso.</p>
<section aria-labelledby="app-title"><h2 id="app-title">App richiedente</h2><dl><div><dt>Applicazione</dt><dd>${escape(client.clientName)}</dd></div><div><dt>Ritorno a</dt><dd>${escape(client.redirectHost)}</dd></div></dl><p class="note">${client.clientDomain ? "Dominio verificato: " + escape(client.clientDomain) : "Il nome dell’applicazione è dichiarato dal client."}${client.redirectIsLoopback ? " Il collegamento torna a un’app sul dispositivo." : ""}</p></section>
<section aria-labelledby="permissions-title"><h2 id="permissions-title">Permessi richiesti</h2><ul>${items}</ul></section>
<form method="post" id="consent-form"><input type="hidden" name="nonce" value="${escape(handle)}"><label for="owner-secret">Segreto proprietario</label><input id="owner-secret" name="secret" type="password" required maxlength="256" autocomplete="current-password" spellcheck="false">
${offerOfflineAccess ? '<label class="sessions"><input type="checkbox" name="allow_offline" value="yes"><span>Mantieni collegata questa sessione.<small>Consenti all’app di rinnovare l’accesso con gli stessi permessi. Se lasci la casella vuota, questo accesso scade dopo cinque minuti.</small></span></label>' : ""}
<label class="sessions"><input type="checkbox" name="keep_sessions" value="yes"><span>Mantieni le altre sessioni di questa app.<small>Le sessioni mantenute conservano i loro permessi. Se lasci la casella vuota, questo accesso le sostituirà.</small></span></label>
<p id="problem" class="problem" role="alert" tabindex="-1" hidden></p><button type="submit" id="allow">Autorizza accesso</button><button type="button" id="retry" hidden>Riprova l’accesso</button></form>
<p id="status" role="status" aria-live="polite" tabindex="-1"></p>`,
    true,
  );
}

export function errorDocument(message: string, canRetry = false) {
  return shell(
    "Accesso da ripetere",
    `<h1>Accesso da ripetere</h1><p class="intro" role="alert">${escape(message)}</p>${canRetry ? '<a class="primary" href="">Riprova l’accesso</a>' : "<p>Riapri il collegamento dall’app che stavi autorizzando.</p>"}`,
  );
}

export const consentCss = `
:root {
  color-scheme: light;
  --paper: #faf9f6;
  --ink: #1c2d30;
  --accent: #12645a;
  --line: #cbd6d1;
  font:
    100%/1.5 -apple-system,
    BlinkMacSystemFont,
    "Segoe UI",
    sans-serif;
  color: var(--ink);
  background: #eaf0ed;
}
* {
  box-sizing: border-box;
}
body {
  margin: 0;
  padding: clamp(16px, 4vw, 52px);
  min-height: 100vh;
}
main {
  max-width: 39rem;
  margin: auto;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 20px;
  padding: clamp(20px, 5vw, 44px);
  box-shadow: 0 12px 45px #20372b0c;
}
header {
  display: flex;
  align-items: center;
  gap: 12px;
  font-weight: 660;
  color: var(--accent);
}
h1 {
  font-size: clamp(2rem, 6vw, 2.8rem);
  line-height: 1.04;
  letter-spacing: -0.045em;
  font-weight: 650;
  margin: 30px 0 12px;
}
.intro {
  color: #425650;
  margin: 0 0 22px;
}
h2 {
  font-size: 1rem;
  margin: 0 0 10px;
}
section {
  border-top: 1px solid var(--line);
  padding: 16px 0 0;
  margin: 18px 0;
}
dl,
ul {
  margin: 0;
  padding: 0;
}
dl div,
li {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  align-items: baseline;
  flex-wrap: wrap;
  margin: 5px 0;
}
dt,
.note,
small {
  color: #475b55;
}
dd {
  overflow-wrap: anywhere;
  margin: 0;
  font-weight: 600;
}
.note,
small {
  font-size: 0.86rem;
}
.note {
  margin: 7px 0;
}
li {
  list-style: none;
  margin: 6px 0;
}
code {
  background: #e7eeea;
  color: #24483f;
  border-radius: 4px;
  padding: 0.06rem 0.38rem;
  font-size: 0.8rem;
}
form {
  margin-top: 20px;
}
label {
  display: block;
  font-weight: 630;
}
input[type="password"] {
  appearance: none;
  border: 1px solid #80928b;
  border-radius: 7px;
  background: white;
  width: 100%;
  font: inherit;
  padding: 10px;
  margin: 6px 0 10px;
}
input[type="checkbox"] {
  accent-color: var(--accent);
  width: 1.1rem;
  height: 1.1rem;
  flex: none;
  margin: 0.2rem 0;
}
.sessions {
  display: flex;
  gap: 0.65rem;
  font-weight: 450;
  font-size: 0.92rem;
}
.sessions small {
  display: block;
}
:focus-visible {
  outline: 3px solid #086ac0;
  outline-offset: 3px;
}
button,
.primary {
  display: inline-block;
  font: inherit;
  font-weight: 650;
  border: 0;
  border-radius: 8px;
  background: var(--accent);
  color: #fff;
  padding: 12px 18px;
  margin-top: 18px;
  cursor: pointer;
  text-align: center;
  text-decoration: none;
}
button {
  width: 100%;
}
button:hover,
.primary:hover {
  background: #104d46;
}
button:disabled {
  opacity: 0.75;
  cursor: wait;
}
#status:not(:empty) {
  background: #e6f2eb;
  padding: 12px;
  border-radius: 8px;
}
#status:empty {
  margin: 0;
}
.problem {
  color: #892c25;
  background: #fcebe6;
  padding: 10px;
  border-radius: 7px;
}
[hidden] {
  display: none !important;
}
@media (max-width: 460px) {
  body {
    padding: 10px;
  }
  main {
    padding: 20px 18px;
    border-radius: 14px;
  }
  h1 {
    margin: 20px 0 10px;
  }
  li {
    row-gap: 2px;
  }
  dd,
  li span {
    max-width: 100%;
  }
}
`;

// Native HTML submission retains the protocol redirect for clients without JS.
// Enhanced submissions keep the PKCE callback URL only in memory until navigation.
export const consentJs = `
const form = document.getElementById("consent-form");
const allow = document.getElementById("allow");
const statusText = document.getElementById("status");
const problem = document.getElementById("problem");
const retry = document.getElementById("retry");
const password = document.getElementById("owner-secret");
retry.addEventListener("click", () => location.reload());
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (allow.disabled) return;
  problem.hidden = true;
  allow.disabled = true;
  form.setAttribute("aria-busy", "true");
  statusText.textContent = "Verifica dell’accesso in corso…";
  const body = new URLSearchParams(new FormData(form));
  password.value = "";
  try {
    const response = await fetch("/authorize", {
      method: "POST",
      body,
      headers: { Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json();
    if (!response.ok) {
      statusText.textContent = "";
      problem.textContent =
        data.message || "Riapri il collegamento dall’app per riprovare.";
      problem.hidden = false;
      if (data.retryPassword) {
        allow.disabled = false;
        password.focus();
      } else {
        allow.hidden = true;
        retry.hidden = false;
        retry.focus();
      }
      return;
    }
    if (!data.redirectTo) throw Error();
    form.hidden = true;
    statusText.textContent = "Accesso autorizzato. Ritorno all’app in corso…";
    statusText.focus();
    setTimeout(() => location.replace(data.redirectTo), 750);
  } catch {
    statusText.textContent = "";
    problem.textContent =
      "La connessione si è interrotta. Riapri l’accesso per verificare la sessione.";
    problem.hidden = false;
    allow.hidden = true;
    retry.hidden = false;
    retry.focus();
  } finally {
    form.removeAttribute("aria-busy");
  }
});
`;
