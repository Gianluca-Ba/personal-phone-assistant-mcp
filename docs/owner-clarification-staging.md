# Una domanda durante una chiamata

Il proprietario apre il pannello della singola chiamata. L’assistente può chiedere una volta se chiarire un costo, un’alternativa o una risposta ambigua. Nel pannello il proprietario può usare il chiarimento proposto, scrivere una domanda personalizzata di massimo 240 caratteri o concludere lasciando aperta la questione. Il server accetta la prima scelta valida tra tutti i dispositivi. Il testo personalizzato è inviato al servizio vocale come domanda proposta e resta soggetto al compito già autorizzato. In assenza di risposta entro 30 secondi il controllore richiede la chiusura rispettando il turno di parola e le protezioni sull’attesa.

Su iPhone il prototipo HTTPS può anche aprire il pannello della singola domanda da un avviso. [Web app e notifiche di staging](notifiche-owner-staging.md)

## Prova locale

Dalla cartella del progetto, in zsh, scegli una password di prova dedicata di almeno 32 caratteri.

```sh
read -rs 'OWNER_PANEL_SECRET?Password di prova: '
export OWNER_PANEL_SECRET
node scripts/stage-owner-panel.mjs
```

Apri l’indirizzo localhost stampato dal programma e accedi con utente `owner` e la password di prova. All’apertura, un interlocutore e un modello simulati generano un dubbio sul prezzo. Scegli un’opzione entro 30 secondi e controlla l’esito nel terminale. Ctrl-C chiude il server. `unset OWNER_PANEL_SECRET` rimuove la variabile dalla shell.

`npx vitest run tests/owner-clarification.test.ts` verifica anche richieste concorrenti, chiamata già terminata, input estranei, identità errata, accessi da un’altra origine e scadenza. Il test HTTP usa il browser form effettivo attraverso il router del Worker e il gestore della sessione, con storage locale e trasporto simulato. Il programma non richiede credenziali di provider.

## Collegamento a uno staging isolato

- Provisionare una copia separata del Worker Voice e dei relativi binding. Impostare soltanto sulla copia `OWNER_CLARIFICATION_MODE=staging`, l’origine HTTPS esatta in `OWNER_PANEL_ORIGIN` e una credenziale casuale dedicata di almeno 32 caratteri in `OWNER_PANEL_SECRET`. La credenziale identifica l’unico proprietario di questa istanza. Tenere i segreti, i namespace Durable Object e l’assistente Telnyx separati dalla produzione.
- Aggiungere lo schema esportato come `clarificationTool` da `workers/voice/src/owner-clarification.mjs` agli strumenti client della copia dell’assistente. Aggiornare anche il suo elenco di strumenti ammessi e includere la corrispondente `clarificationInstructions`. Puntare le variabili di staging all’ID/versione di questa copia. Il bridge aggiunge le istruzioni al task quando la modalità è attiva.
- Aprire `/owner/calls/<request_id>` sull’origine di staging con l’ID della richiesta autorizzata. Il pannello identifica la chiamata tramite il namespace della sessione e interroga solo quella sessione. Il motivo è un valore da elenco chiuso. Nomi, numeri, trascrizioni e testo libero non transitano nel pannello.
- La domanda è effimera, appartiene alla sessione vocale attiva e ha un identificatore monouso. Nessuna risposta viene conservata per successive chiamate. La perdita della sessione elimina la domanda e il normale percorso di chiusura per perdita del trasporto rimane attivo.
- Prima di una finestra pilota, verificare sul profilo destinato allo staging il timeout del tool e la consegna della scelta sul suo WebSocket. I risultati misurati sui profili temporanei sono riportati sotto. Il pannello funziona quando l’utente lo ha aperto: nessuna notifica push è configurata nel plugin ChatGPT.
- Per il rollback, lasciare terminare le sessioni di staging, rimuovere `OWNER_CLARIFICATION_MODE` e ripristinare la versione del solo assistente di staging. Il routing di produzione non viene utilizzato nella prova.

## Prova HTTPS su Cloudflare

Con un solo account Wrangler già autorizzato, `node scripts/probe-owner-panel-edge.mjs --disposable` crea un Worker temporaneo con un namespace Durable Object dedicato. Il codice in `staging/owner-panel-worker.mjs` apre solo il pannello per tre chiamate artificiali. Il test genera password e ID effimeri, verifica i binding reali, esercita il form via HTTPS, verifica l'isolamento fra chiamate, il doppio invio, la scadenza e il risultato passato al gestore vocale sintetico. Al termine elimina il Worker e verifica l'assenza del suo namespace. Nessun binding a DB, KV, Worker telefonico o provider di produzione. Il prefisso casuale è `ppa-demo-`; in caso di interruzione esterna controllare il solo nome stampato dalla prova prima di rimuoverlo.

Il 30 novembre 2026 la prova HTTPS è passata su Cloudflare. Il controllo da un altro origin ha restituito 403; due POST concorrenti hanno ricevuto 303 e 409; la risposta oltre 30 secondi ha ricevuto 410. Dopo la verifica non rimangono endpoint da usare in produzione. La demo locale resta riproducibile.

## Verifica del tool sul WebSocket Telnyx

Il 30 novembre 2026 il percorso `ask_owner_for_clarification` è stato provato con assistenti temporanei, voce attiva, registrazione disattivata e nessun routing telefonico. Il ricevente sintetico comunicava un prezzo ambiguo. Il processo ha scelto «chiedi il totale» attraverso il gestore di decisione del Worker dopo 5 o 25 secondi. Le risposte audio sono state contate in memoria e la domanda verificata nella trascrizione di uscita. Il form HTTPS è stato esercitato separatamente nella prova Cloudflare descritta sopra. Queste misure riguardano la sessione virtuale.

| Modello Telnyx          | Ingresso                                | Lingua     | Scelte consegnate con domanda successiva |
| ----------------------- | --------------------------------------- | ---------- | ---------------------------------------- |
| `moonshotai/Kimi-K2.6`  | Testo come nello STT esterno del bridge | EN, IT, JA | 6/6, ciascuna lingua a 5 e 25 s          |
| `google/gemma-4-31B-it` | Testo                                   | EN         | 2/2 a 5 e 25 s                           |
| `zai-org/GLM-5.2`       | Testo                                   | EN         | 2/2 a 5 e 25 s, con parola di controllo  |
| `zai-org/GLM-5.3-Flash` | Audio PCM16 sintetico, 8 kHz            | EN         | 2/2 a 5 e 25 s, con parola di controllo  |

In queste dodici sessioni il provider ha emesso una sola invocazione corretta, la conferma del tool ID dopo l'invio della scelta e una domanda vocale sul totale. Nessuna risposta del modello è iniziata durante l'attesa. Nelle quattro prove GLM il modello ha anche pronunciato una parola casuale presente esclusivamente nel risultato del tool. Con Kimi in giapponese la risposta successiva alla scelta conteneva 114.480 byte di audio nel test a 5 s e 117.600 byte nel test a 25 s. La metrica linguistica è il riscontro di una domanda sul prezzo nella lingua richiesta. La naturalezza percepita non è stata valutata da un ascoltatore umano.

**Scadenza del provider.** Con il timeout predefinito e 25 s di attesa, due sessioni GLM hanno riportato il tool completato e iniziato a rispondere prima che potesse arrivare la scelta. Anche lo stato `success` può comparire in questo caso. L'API ha conservato `timeout_ms: 35000` sulla definizione esterna del tool. Il preflight di staging ne verifica il valore prima del collegamento, lasciando 30 s all'utente. Il bridge accetta la ripresa dopo il completamento correlato alla scelta già inviata. Un completamento anticipato, fallito oppure un ack che manca per 5 s bloccano la ripresa e richiedono il congedo controllato con esito irrisolto. [Protocollo WebSocket](https://developers.telnyx.com/docs/inference/ai-assistants/realtime-conversations) · [Tool lato client](https://developers.telnyx.com/docs/inference/ai-assistants/client-side-tools)

GPT-4.1 ha trascritto l'ingresso audio inglese senza emettere una risposta o una chiamata al tool nei 19 s di osservazione. GPT-Live 1 con la propria voce e delega Telnyx esplicita ha restituito `conversation_ended` prima dell'input nel laboratorio. Queste osservazioni non identificano la causa a monte.

Per ripetere una coppia 5/25 s con il modello hosted Kimi e senza copiare alcun parametro dalla produzione, usa la chiave locale già autorizzata. Ogni esecuzione crea e rimuove il proprio profilo. La verifica usa il testo sintetico in inglese, italiano o giapponese; su macOS è disponibile anche l'ingresso audio tramite `OWNER_TOOL_INPUT=pcm`. La parola di controllo opzionale è esclusiva della sonda.

```sh
OWNER_TOOL_LANGUAGE=ja node --env-file=.dev.vars.voice scripts/probe-owner-tool-virtual.mjs --ws
OWNER_TOOL_LANGUAGE=en OWNER_TOOL_MARKER=true node --env-file=.dev.vars.voice scripts/probe-owner-tool-virtual.mjs --ws
```

## Disponibilità della domanda negli ultimi secondi

Il controllore calcola il tempo trascorso dal timestamp di risposta autenticato del carrier. Il limite telefonico è 300 s. La domanda richiede 30 s per la scelta, fino a 5 s per la ricevuta del provider e un margine ordinario di 15 s per il congedo. L’ultimo inizio ammissibile è quindi a 250,000 s inclusi. Da 250,001 s il pannello non offre la scelta. Una richiesta di chiarimento in quel momento avvia la chiusura controllata con esito irrisolto. Il saluto conserva le protezioni di turno e di riproduzione; un riaggancio anticipato del destinatario può sempre interrompere la linea.

Il POST del proprietario deve precedere la propria scadenza e la ricevuta deve precedere la fine della propria finestra di 5 s, anche tra due controlli periodici. Un riaggancio autenticato della tratta o la perdita del canale media chiudono la domanda anche mentre il callback applicativo è in corso. La risposta tardiva non produce un’istruzione al modello.

Per riprodurre i confini e le corse in concorrenza senza una telefonata, eseguire `npx vitest run tests/owner-call-budget.test.ts tests/owner-clarification.test.ts`. Il collaudo outbound con una domanda al proprietario è distinto dalla futura verifica inbound dell’inoltro Rakuten su mancata risposta verso Telnyx. L’attivazione dell’inoltro è riferita dal proprietario; il transito di una chiamata inbound non è stato provato in questo intervento.
