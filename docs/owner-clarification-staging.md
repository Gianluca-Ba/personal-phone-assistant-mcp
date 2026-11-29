# Una domanda durante una chiamata

Il proprietario apre il pannello della singola chiamata e lo tiene visibile. Il pannello si aggiorna ogni tre secondi in attesa di una domanda. L’assistente può chiedere una volta se chiarire un costo, un’alternativa o una risposta ambigua. Il pannello offre due scelte: chiedere all’interlocutore il chiarimento specifico oppure concludere lasciando aperta la questione. La scelta non può autorizzare acquisti, divulgare dati o estendere il compito. In assenza di risposta entro 30 secondi il controllore richiede la chiusura rispettando il turno di parola e le protezioni sull’attesa.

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
- Prima di una finestra pilota, verificare con una sessione virtuale di provider che il modello scelga lo strumento e accetti la risposta entro il proprio timeout. La prova locale certifica l’integrazione applicativa con il trasporto simulato. Non misura la consegna o il timeout del provider. Il pannello funziona quando l’utente lo ha aperto: nessuna notifica push è configurata nel plugin ChatGPT.
- Per il rollback, lasciare terminare le sessioni di staging, rimuovere `OWNER_CLARIFICATION_MODE` e ripristinare la versione del solo assistente di staging. Il routing di produzione non viene utilizzato nella prova.

## Prova HTTPS su Cloudflare

Con un solo account Wrangler già autorizzato, `node scripts/probe-owner-panel-edge.mjs --disposable` crea un Worker temporaneo con un namespace Durable Object dedicato. Il codice in `staging/owner-panel-worker.mjs` apre solo il pannello per tre chiamate artificiali. Il test genera password e ID effimeri, verifica i binding reali, esercita il form via HTTPS, verifica l'isolamento fra chiamate, il doppio invio, la scadenza e il risultato passato al gestore vocale sintetico. Al termine elimina il Worker e verifica l'assenza del suo namespace. Nessun binding a DB, KV, Worker telefonico o provider di produzione. Il prefisso casuale è `ppa-demo-`; in caso di interruzione esterna controllare il solo nome stampato dalla prova prima di rimuoverlo.

Il 30 novembre 2026 la prova HTTPS è passata su Cloudflare. Il controllo da un altro origin ha restituito 403; due POST concorrenti hanno ricevuto 303 e 409; la risposta oltre 30 secondi ha ricevuto 410. Dopo la verifica non rimangono endpoint da usare in produzione. La demo locale resta riproducibile.
