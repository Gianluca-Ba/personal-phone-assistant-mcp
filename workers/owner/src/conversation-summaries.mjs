import { minimizeCallReport } from "../../notifications/src/privacy.mjs";

const pagePath = "/owner/riepiloghi";
const dateFormat = new Intl.DateTimeFormat("it-IT", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Tokyo",
});
const outcomes = new Map([
  ["successful", "Richiesta risolta"],
  ["partially_successful", "Richiesta risolta in parte"],
  ["unresolved", "Richiesta ancora aperta"],
  ["failed", "Richiesta non riuscita"],
]);
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const escape = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

async function newestConversations(env) {
  const { results } = await env.DB.withSession("first-primary")
    .prepare(
      `
      WITH latest AS (
        SELECT c.id, c.direction,
          substr(CASE c.direction WHEN 'inbound' THEN c.caller_number
            WHEN 'outbound' THEN c.destination_number END, -4) AS number_tail,
          COALESCE(
            unixepoch(c.started_at),
            (SELECT COALESCE(unixepoch(o.answered_at), unixepoch(o.started_at))
              FROM outbound_requests o
              WHERE c.direction = 'outbound' AND o.conversation_id = c.id
              ORDER BY unixepoch(o.created_at) DESC, o.id DESC LIMIT 1),
            unixepoch(c.created_at)
          ) AS call_time
        FROM calls c
        ORDER BY call_time DESC, c.id DESC
        LIMIT 20
      )
      SELECT latest.*, s.summary_it, s.outcome, s.action_required, s.notification_status
      FROM latest
      LEFT JOIN call_summaries s ON s.call_id = latest.id
      ORDER BY latest.call_time DESC, latest.id DESC
      `,
    )
    .all();
  return results;
}

function conversation(row, open) {
  const direction =
    row.direction === "inbound"
      ? "In entrata"
      : row.direction === "outbound"
        ? "In uscita"
        : "Chiamata";
  const person = /^[0-9]{4}$/.test(row.number_tail ?? "")
    ? `•••• ${row.number_tail}`
    : null;
  const time = Number.isFinite(row.call_time)
    ? new Date(row.call_time * 1000)
    : null;
  const when =
    time && Number.isFinite(time.valueOf())
      ? `<time datetime="${time.toISOString()}">${escape(dateFormat.format(time))}</time>`
      : "Data non disponibile";
  const result = outcomes.get(row.outcome);
  const awaiting =
    !result && ["pending", "sending"].includes(row.notification_status);
  const review = row.notification_status === "review";
  const content =
    awaiting || (review && !result)
      ? null
      : minimizeCallReport(row.summary_it, 3000);
  const label = [
    result ||
      (awaiting ? "Riepilogo in verifica" : content ? "Riepilogo storico" : ""),
    review && "Da verificare manualmente",
  ]
    .filter(Boolean)
    .join(" · ");
  const action = result && minimizeCallReport(row.action_required, 240);
  const emptyText = review
    ? "Il riepilogo richiede una verifica manuale."
    : awaiting
      ? "Il riepilogo comparirà dopo la verifica."
      : "Riepilogo non disponibile.";
  return `<li><details${open ? " open" : ""}>
<summary><strong>${escape(person || direction)}</strong><span>${person ? direction + " · " : ""}${when}${label ? " · " + label : ""}</span></summary>
<p class="${content ? "summary-text" : "muted"}">${content ? escape(content) : emptyText}</p>
${action ? `<p class="summary-text"><strong>Prossima azione</strong> ${escape(action)}</p>` : ""}
</details></li>`;
}

function page(content, status = 200) {
  return new Response(
    `<!doctype html><html lang="it"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#0a5b52"><link rel="icon" href="/owner/icon-192.png">
<title>Riepiloghi delle conversazioni</title>
<style>
:root{color-scheme:light;color:#192f2d;background:#f8f7f3;font:1rem/1.55 system-ui}
*{box-sizing:border-box}body{margin:0;padding:clamp(1rem,5vw,2.5rem)}
main{max-width:39rem;margin:1.75rem auto}a{color:#0a5b52}
h1{font-size:clamp(2rem,8vw,3rem);line-height:1.1;margin:.75rem 0 1rem}
ol{list-style:none;padding:0;margin:1rem 0}
details{background:white;border:1px solid #bec9c2;border-radius:.65rem;margin:0 0 .65rem;overflow:hidden}
summary{cursor:pointer;padding:.85rem 1rem;overflow-wrap:anywhere}
summary::marker{color:#0a5b52}summary span{display:block;margin:.25rem 0 0;color:#465c57;font-size:.9rem}
.summary-text,.muted{margin:0;padding:.85rem 1rem;border-top:1px solid #dde7e2;overflow-wrap:anywhere}
.summary-text{white-space:pre-wrap}.muted{color:#465c57}
summary:focus-visible,a:focus-visible{outline:3px solid #a85c1b;outline-offset:-3px}
</style></head><body><main>
<a href="/owner/">Torna al pannello</a><h1>Riepiloghi delle conversazioni</h1>
${content}</main></body></html>`,
    { status, headers },
  );
}

// The production portal has already checked the owner session at this path.
export async function routeConversationSummaries(request, url, env) {
  if (url.pathname !== pagePath) return null;
  if (request.method !== "GET")
    return new Response(null, {
      status: 405,
      headers: { ...headers, Allow: "GET" },
    });
  try {
    const rows = await newestConversations(env);
    if (!rows.length) return page("<p>Non ci sono ancora conversazioni.</p>");
    return page(
      `<p>Ultime 20 conversazioni · ora di Tokyo</p><ol>${rows.map((row, index) => conversation(row, index === 0)).join("")}</ol>`,
    );
  } catch {
    return page(
      "<p>Riepiloghi temporaneamente non disponibili. Riprova tra poco.</p>",
      503,
    );
  }
}
