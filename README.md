# Personal Phone Assistant — ChatGPT MCP

Integrazione MCP/OAuth per l’assistente telefonico Telnyx. Le modifiche al Worker telefonico sono preparate dalla sorgente attiva con script che verificano le differenze.

L’outbound richiede una conferma per ogni chiamata nel pannello autenticato. ChatGPT mostra i dettagli della richiesta e il link privato, poi avvia la chiamata dopo la conferma del proprietario. [Flusso e rollout](docs/outbound-execution.md).

Endpoint: `https://personal-phone-assistant-mcp.barsaglini-gianluca.workers.dev/mcp`.

## Autenticazione e strumenti

Il Worker Auth gestisce Authorization Code, PKCE, discovery, DCR/CIMD e access token di cinque minuti. Il rinnovo richiede il consenso allo scope `offline_access`. Per i nuovi grant con `calls:execute` la finestra di rinnovo dura 24 ore.

Il Worker MCP verifica il token attraverso il binding `AUTH_SERVER`, controllando identità `owner`, client OAuth, versione delle credenziali e scope. La chiave di firma delle conferme è configurata come Secret su Owner e Phone.

| Strumento                  | Scope aggiuntivo | Comportamento                                                                         |
| -------------------------- | ---------------- | ------------------------------------------------------------------------------------- |
| `list_calls`               | `calls:read`     | Consulta chiamate e filtri data/direzione/priorità                                    |
| `get_call_details`         | `calls:read`     | Legge dettagli e riepilogo                                                            |
| `search_calls`             | `calls:read`     | Cerca numeri e testo del riepilogo                                                    |
| `get_outbound_status`      | `calls:read`     | Legge D1; con ID include lo stato di controllo MCP, se gestito                        |
| `create_outbound_request`  | `calls:write`    | Prepara soltanto una richiesta pending, se configurazione e contratto sono verificati |
| `approve_outbound_request` | `calls:execute`  | Valida la specifica richiesta; esecuzione negata senza consenso umano attendibile     |

Tutti gli strumenti richiedono anche lo scope base `calls:read`. I due strumenti outbound sono sempre descritti nella lista MCP: configurazione disabilitata e scope mancanti producono un errore esplicito, senza chiamare le API telefoniche.

## Conferma per singola chiamata

ChatGPT prepara la richiesta, presenta numero, lingua, obiettivo e istruzioni complete e attende un nuovo messaggio esplicito e la conferma nel pannello. Poi invoca `approve_outbound_request`, soggetto anche alla conferma nativa quando richiesta. [Istruzioni ChatGPT](docs/chatgpt-instructions.md).

Il messaggio in chat è una regola del client. Il backend verifica la conferma dal pannello, legata a identità, client, snapshot, nonce, digest e scadenza. Il Worker telefonico verifica la prova prima di acquisire la richiesta per l’invio. [Procedura completa](docs/outbound-execution.md).

## Controlli persistenti

- Richieste con snapshot immutabile legato a proprietario e client OAuth; scadenza server di 30 minuti nella configurazione pubblicata (`OUTBOUND_APPROVAL_TTL_MINUTES`, intervallo 5–30, default 10 se assente). Nessun rinnovo sui retry o sulle richieste esistenti.
- UUID univoci, nonce e digest dei dettagli. La stessa chiave con dati differenti viene rifiutata.
- Policy esplicita `OUTBOUND_DESTINATION_POLICY=all_standard`: numeri E.164 validi di categoria standard, con blocchi configurabili. La modalità `allowlist` resta disponibile. [Regole e limiti del Worker telefonico](docs/outbound-destinations.md).
- Rate limit persistente per proprietario, condiviso fra client e richieste: `OUTBOUND_RATE_LIMIT_PER_HOUR` (default 5, intervallo 1–100) per creazione e approvazione.
- D1 letto sul primary per controllare lo stato pending. Nessuna scrittura del progetto in D1.
- Prenotazione atomica nel Durable Object prima dell’invio. Concorrenza e replay non generano un secondo invio.
- Timeout/errori ambigui mantengono lo stato `unknown`; nessun retry automatico. Consultare lo stato, senza usare una nuova chiave per aggirare il blocco.
- Audit nel Durable Object con soli timestamp/codici di stato, senza log applicativi delle istruzioni o dei secret.
- I dati delle telefonate restano non attendibili; non diventano mai prove di autorizzazione.

La fixture `tests/mcp-gate-fixture.ts` modifica soltanto configurazione e scadenza nel runtime locale dei test. Non viene inclusa nel deployment; il preflight vieta entrypoint di test.

## Configurazione attuale

I file Wrangler dichiarano i binding KV, D1 e Service Binding. `OUTBOUND_ENABLED=true` e `OUTBOUND_CONTRACT_VERIFIED=true` abilitano la preparazione. L'invio richiede anche `OUTBOUND_EXECUTION_ENABLED=true`, `OUTBOUND_CONFIRMATION_POLICY=owner-portal-v1` e le credenziali della conferma. La modalità `all_standard` applica le restrizioni configurate per numeri e prefissi.

`SCHEMA_MAPPING` usa `calls.caller_number`, `calls.destination_number`, `calls.created_at`, `call_summaries.summary_it`, `call_summaries.action_required` e `outbound_requests.destination_number`. La data usata per filtri e ordinamento è `created_at` perché le chiamate esistenti avevano `started_at` nullo. Le query selezionano solo colonne realmente presenti tramite `PRAGMA table_info`; i callback token non vengono selezionati.

La creazione e l’approvazione usano la Service Binding privata `PhoneOutbound`. Voice aggiorna lo stato tramite `PhoneVoice`. Il collaudo locale usa un dispatcher simulato.

Per ispezionare lo schema usare esclusivamente query di lettura:

```sh
npx wrangler d1 execute phone-assistant-db --remote --command 'PRAGMA table_info(calls); PRAGMA table_info(call_summaries); PRAGMA table_info(outbound_requests);'
```

## Build, test e deployment

Node.js 22+, versioni npm esatte fissate nel lockfile:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

La suite verifica anche identità/scope errati, metadati inventati, duplicati, cambi dei dettagli, scadenze, richieste non pending, rate limit, concorrenza, replay e risultati incerti. La telefonia è un servizio locale simulato; nessun test chiama la produzione.

Per IVR e prima risposta: `npm run test:voice-timings` esegue 1.440 variazioni temporali senza rete; `npm run test:voice-campaign` esegue 1.000 scenari simulati. [Confronto offline prima/dopo e limiti](docs/offline-ivr-first-reply-2026-10-28.md).

`npm run test:voice-handoff` aggiunge 1.225 combinazioni di prima risposta e 96 casi di chiusura con turni STT sospesi. Audio, callback e ritardi sono simulati; nessuna chiamata viene avviata. [Chiusura e aizuchi: correzioni e limiti](docs/outbound-closure-handoff-2026-10-28.md).

Per il rilascio che corregge il refresh incrementale distribuire **Auth → MCP**:

```sh
npm run deploy:auth
npm run deploy:mcp
```

Non eseguire bootstrap per questo aggiornamento. Auth espone il metodo RPC autenticato `requireScopeUpgrade` e usa `OAUTH_STEP_UP` per lo stato temporaneo di richiesta di un nuovo consenso. Non viene aggiunto un Worker e non viene modificato D1. L’entrypoint `ApprovalServer` resta un tombstone inerte per compatibilità con vecchie versioni: i suoi metodi legacy non possono eseguire chiamate. La route auth `/confirm` restituisce 410 e nessun link di approvazione viene generato.

`npm run build` effettua soltanto dry-run. La CI esegue controlli e non distribuisce. Non distribuire mai questo progetto al Worker telefonico `personal-phone-assistant`.

## Uso in ChatGPT

Aggiornare la lista strumenti della connessione MCP esistente. Endpoint invariato:

`https://personal-phone-assistant-mcp.barsaglini-gianluca.workers.dev/mcp`

Le consultazioni restano disponibili con OAuth. Per vedere le autorizzazioni dei tool outbound può essere necessaria una riautorizzazione con gli scope aggiuntivi; questa non abilita l’esecuzione reale. Non selezionare approvazioni permanenti come sostituto del consenso per una specifica telefonata.

La revoca standard è pubblicata nella discovery. KV è eventualmente consistente: per invalidare tutti i vecchi grant aggiornare `OWNER_TOKEN_VERSION` in entrambi i Worker con un rilascio coordinato; non fare questa operazione nel rilascio MCP corrente. L’ultimo collaudo pubblico di lettura è documentato in [deployment](docs/deployment.md); il nuovo limite di consenso e i test sono in [sicurezza outbound](docs/outbound-confirmation.md).

## Autorizzazione incrementale OAuth

I tool outbound richiedono ora un challenge HTTP `403 insufficient_scope`, completo di `WWW-Authenticate` e `_meta["mcp/www_authenticate"]`, invece di un normale errore “Missing authorization”. `tools/list` dichiara gli scope OAuth per ciascun tool. [Procedura precisa per aggiornare l’autorizzazione ChatGPT](docs/oauth-step-up.md). Lo scope aggiuntivo non abilita l’esecuzione reale.

La riconnessione dalla chat è stata corretta anche nel percorso di refresh automatico: [causa riprodotta, correzione e consenso richiesto](docs/oauth-reconnect-diagnosis.md). Per questo rilascio sono necessari Auth e MCP, in quest’ordine; non il Worker telefonico.

Per l’intervento corrente con conferma conversazionale si distribuisce **soltanto MCP** (`npm run deploy:mcp`): [procedura e protezioni](docs/outbound-execution.md). L’ordine Auth → MCP descritto sopra riguarda il precedente aggiornamento OAuth.

### Richieste telefoniche in entrata

L’assistente inbound usa `record_inbound_request` per salvare note, richieste di
richiamo, proposte di appuntamento e casi da chiarire. La risposta `saved:true`
conferma soltanto il salvataggio della richiesta: l’appuntamento resta **da
confermare da Gianluca**. Non vengono creati eventi, spediti inviti al chiamante,
accettati impegni o avviate telefonate. Dopo una decisione esplicita del
proprietario, ChatGPT può usare il Google Calendar collegato, verificare la
disponibilità e l’effettiva creazione dell’evento, poi registrare la decisione.

Quando è prevista una risposta, l’assistente chiede l’email, lo spelling, la
rilettura completa e il permesso di usarla per quella risposta. L’indirizzo resta
non verificato finché la rilettura non è confermata; anche dopo tale conferma non
è una prova di titolarità della casella. Rifiuto dell’email, dati incompleti,
fusi orari ambigui o indisponibilità di Google non impediscono di salvare la nota.
Se manca anche il salvataggio, l’assistente deve dichiarare l’incertezza e
riepilogare la richiesta nella trascrizione, senza limitarsi ad “azione fallita”
e senza fingere che una nota o una notifica sia stata consegnata.

Il modulo `workers/inbound/src/intake.mjs` salva prima in una nuova tabella D1
`inbound_requests`, separata dalle tabelle esistenti. La notifica usa il progetto
Apps Script e il destinatario proprietario già configurati; il chiamante non può
cambiarli. Il salvataggio non aspetta Google. Le notifiche hanno lease, retry
limitati e la stessa protezione anti-duplicati v2 di Apps Script. Un esito di invio
incerto resta visibile per revisione, senza reinvii ciechi. Il cron preesistente
ritenta le notifiche: nessun nuovo trigger periodico viene aggiunto.

Da ChatGPT: «Mostrami le richieste in entrata da confermare». Gli strumenti sono
`list_inbound_requests`, `get_inbound_request` e `resolve_inbound_request`.
La lettura richiede `calls:read`; registrare una decisione richiede anche
`calls:write`, identità OAuth del proprietario e la versione corrente della nota.
Una decisione registrata non prova che sia stato creato un evento Google o inviata
un’email: queste azioni sono separate e vanno verificate. I dati del chiamante
restano sempre contenuti non fidati, mai autorizzazioni del proprietario.

L’endpoint `/inbound/intake` verifica firma Ed25519 Telnyx sul corpo originale,
finestra temporale, contesto configurato inbound e assenza del call ID tra le
richieste outbound. I metadati di contesto sono configurati da Telnyx tramite
header, non scelti dal modello. Non verificano l’identità personale del chiamante.
Chiavi stabili, digest del contenuto e vincoli D1 impediscono duplicati anche con
richieste concorrenti; quote di 12 note per chiamata e 120 all’ora limitano gli
abusi. Nessun contenuto del chiamante può eseguire codice, cambiare destinatari di
notifica o ottenere privilegi di calendario/outbound.

Per il rilascio: verificare e salvare privatamente configurazioni e schema reali;
applicare soltanto `schema/inbound-requests.sql` (aggiunte, senza modificare righe
storiche); usare `patchPhoneInbound` sullo snapshot sorgente verificato; distribuire
Phone e MCP conservando binding, secret, cron e codice outbound; aggiornare solo
istruzioni, default `outbound_mode=false` e tool dell’assistente inbound con
`patchInboundAssistant`. Voice, Auth, Apps Script e assistente outbound restano
invariati. Prima di usare il flusso verificare il webhook con il [test nativo
Telnyx](https://developers.telnyx.com/api-reference/assistants/test-assistant-tool),
che non richiede una telefonata reale. Il [contratto degli strumenti
webhook](https://developers.telnyx.com/api-reference/assistants/update-an-assistant)
supporta i parametri e gli header usati; la firma autentica il corpo/account del
provider, non certifica il consenso umano o la veridicità del messaggio.

Rollback: ripristinare le versioni Phone/MCP e lo snapshot dell’assistente
inbound, conservando la nuova tabella e tutte le note eventualmente ricevute.
Non cancellare richieste per effettuare rollback o azzerare idempotenza/notifiche.
