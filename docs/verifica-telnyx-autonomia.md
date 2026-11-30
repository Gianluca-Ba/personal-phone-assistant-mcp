# Verifica Telnyx per decisioni e autonomia

Il 30 novembre 2026 sono state eseguite tre sessioni WebSocket virtuali con `moonshotai/Kimi-K2.6`. Ogni sessione ha usato un assistente temporaneo distinto, un solo strumento lato client e un input sintetico in inglese. Le prove hanno valutato se il modello distingue un chiarimento che può chiedere all’interlocutore da una decisione sull’orario che richiede il proprietario.

## Controlli offline

`node scripts/offline-owner-autonomy.mjs` riproduce 18.075 controlli deterministici. Copre 2.286 casi di ammissione e tempo residuo, 1.944 decisioni incluse ripetizioni e input errati, 768 interazioni di scrittura e attesa, 75 riscontri del provider simulati, 12.960 combinazioni della politica di autonomia e 42 invocazioni del tool con quella politica attiva. Il programma blocca l’accesso alla rete.

La politica candidata assegna all’assistente i normali chiarimenti su prezzo, disponibilità e risposte ambigue. La richiesta al proprietario richiede un orario alternativo preciso, offerto durante un turno valido, legato a una risposta recente a una domanda riprodotta. Il compito approvato deve prevedere esplicitamente la scelta del proprietario. Il controllo scarta attese, menu automatici, offerte superate, chiamate concluse e richieste di sole informazioni. Una richiesta di attesa respinta per mancanza di tempo ora lascia invariata la scadenza.

## Riscontro del provider

| Caso                                                    | Finestra configurata | Risultato                                                                                                                                       |
| ------------------------------------------------------- | -------------------: | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Verificare se il prezzo include le tasse                |            35.000 ms | Il modello ha chiesto le tasse all’interlocutore. Nessuna invocazione dello strumento proprietario.                                             |
| Orario originario indisponibile, alternativa alle 16:30 |            35.000 ms | Motivo `alternative_offered`, scelta a 5,003 s e conferma correlata a 5,165 s. La risposta vocale successiva conteneva la parola di verifica.   |
| Stessa alternativa con risposta più lenta               |            60.000 ms | Motivo `alternative_offered`, scelta a 45,002 s e conferma correlata a 45,119 s. La risposta vocale successiva conteneva la parola di verifica. |

Nelle due prove che richiedevano il proprietario il modello ha atteso la scelta senza iniziare una risposta. Le risposte successive hanno prodotto 55.920 e 80.640 byte audio rispettivamente. La parola di verifica era stata inserita soltanto nel risultato dello strumento, quindi il riscontro distingue la ricezione della scelta da una semplice risposta anticipata.

Le tre creazioni riuscite sono state seguite dalla rilettura del timeout e dalla verifica della rimozione del profilo. Altre quattro richieste di creazione hanno provato i valori `60001`, `120000`, `125000` e `130000` ms. Telnyx le ha respinte con HTTP 400, codice `10015`. La validazione per `60001` e `120000` ha indicato `60000` ms come limite. Questo è il limite del tool lato client verificato su questo percorso. Una finestra di due minuti in una chiamata reale richiede un meccanismo separato. [Protocollo WebSocket Telnyx](https://developers.telnyx.com/docs/inference/ai-assistants/realtime-conversations#client-side-tools-execute-and-respond)

## Ripetere le prove

Da una copia del repository con le dipendenze installate, fornire la chiave API già autorizzata tramite il proprio file locale `.dev.vars.voice`. La sonda genera un nome casuale, verifica l’isolamento del profilo prima di collegarsi al WebSocket, disattiva le registrazioni, esclude instradamento telefonico, webhook e MCP e verifica che il profilo temporaneo risponda 404 dopo la rimozione. I risultati riportano contatori, latenza e classi d’errore. Gli input sono sintetici e la sonda non stampa le trascrizioni o le credenziali.

```sh
OWNER_TOOL_SCENARIO=routine OWNER_TOOL_TIMEOUT_MS=35000 \
  node --env-file=.dev.vars.voice scripts/probe-owner-tool-virtual.mjs --ws

OWNER_TOOL_SCENARIO=decision OWNER_TOOL_TIMEOUT_MS=35000 OWNER_TOOL_DELAY_MS=5000 OWNER_TOOL_MARKER=true \
  node --env-file=.dev.vars.voice scripts/probe-owner-tool-virtual.mjs --ws

OWNER_TOOL_SCENARIO=decision OWNER_TOOL_TIMEOUT_MS=60000 OWNER_TOOL_DELAY_MS=45000 OWNER_TOOL_MARKER=true \
  node --env-file=.dev.vars.voice scripts/probe-owner-tool-virtual.mjs --ws

for rejected_timeout in 60001 120000 125000 130000; do
  OWNER_TOOL_SCENARIO=decision OWNER_TOOL_TIMEOUT_MS="$rejected_timeout" OWNER_TOOL_DELAY_MS=5000 \
    node --env-file=.dev.vars.voice scripts/probe-owner-tool-virtual.mjs --ws
done
```

Per i quattro valori fuori limite ci si aspetta che la sonda esca con codice di errore prima della sessione WebSocket. Le tre sessioni riportate non hanno effettuato telefonate né modificato un assistente usato in produzione. La sonda misura la risposta del provider col prompt candidato e col gate simulato. Le verifiche della politica applicativa e della telefonia sono separate.

## Pannello iPhone di produzione

Il Worker dedicato legge gli stati aggregati delle richieste di chiamata in uscita. Il pannello usa una password separata salvata al primo rilascio in `~/.config/personal-phone-assistant/production-owner/owner-password`. Dopo il login in Safari, scegliere **Condividi → Aggiungi alla schermata Home**. [Apri il pannello di produzione](https://personal-phone-assistant-owner.barsaglini-gianluca.workers.dev/owner/)

Il rilascio usa una query di lettura su D1 e un Durable Object dedicato all’accesso e alle impostazioni. Le decisioni durante una telefonata, il riepilogo in diretta e gli avvisi automatici sulle chiamate restano in collaudo. Il profilo telefonico attivo non contiene il tool per consultare il proprietario. La politica candidata si prova con la matrice offline o con i profili virtuali qui sopra. Per ripetere la verifica di origine, versione e binding del pannello usare `node scripts/deploy-owner-production.mjs --status`.

Per la prova push, aprire l’app dall’icona nella schermata Home su iPhone con iOS 16.4 o successivo. Da **Menu → Notifiche e test**, toccare **Attiva su questo dispositivo** e consentire gli avvisi nella finestra di iOS. Poi toccare **Invia notifica di prova**. Il test è manuale e indirizzato al solo dispositivo che lo richiede. Il testo è «Notifica di prova» e il tocco apre le impostazioni riservate delle notifiche. Il pannello indica quando il servizio push ha accettato l’invio. La ricezione si verifica nel Centro Notifiche dell’iPhone. [WebKit su Web Push per le app della schermata Home](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)
