# Notifiche iPhone per una domanda durante la chiamata

Il prototipo aggiunge Web Push al pannello autenticato della chiamata outbound. Il proprietario può scegliere se chiedere un chiarimento su un prezzo, un’alternativa o una risposta ambigua, oppure concludere lasciando aperta la questione. L’autorizzazione alla telefonata continua a seguire il flusso MCP. Le scelte non possono autorizzare acquisti o prenotazioni aggiuntive.

## Usare la web app

Il prototipo HTTPS è disponibile nel [pannello di staging](https://ppa-owner-push-staging.barsaglini-gianluca.workers.dev/owner/). Sul Mac del proprietario la password dedicata è nel file privato `~/.config/personal-phone-assistant/staging-push/owner-password`.

1. Aprire in Safari su iPhone con iOS 16.4 o successivo il pannello di staging. Se compare il modulo **Accedi al pannello**, inserire la password dedicata fornita localmente. Il proprietario è già selezionato. Il login di produzione e le credenziali Apple sono separati da questo accesso.
2. Dal menu Condividi scegliere **Aggiungi alla schermata Home**. Aprire la nuova icona. Il manifest usa `display: standalone`, un identificativo stabile e icone locali. L’app continua a funzionare come pannello anche senza il permesso notifiche.
3. Toccare **Attiva su questo dispositivo** e consentire l’operazione nella finestra di iOS. Ripetere l’operazione sugli altri dispositivi, fino a un massimo di cinque. Da **Menu → Dispositivi collegati** è possibile rimuovere anche un dispositivo a cui non si ha più accesso. La revoca riguarda gli avvisi del dispositivo selezionato. Il pannello accetta una sola risposta, anche in caso di invii contemporanei.
4. **Prova una domanda simulata** avvia un esempio sintetico. **Prova due domande successive** presenta anche una domanda di follow-up circa cinque secondi dopo che il primo chiarimento è stato registrato. La home e la pagina della richiesta seguono i nuovi arrivi in tempo reale mentre restano aperte. Se la connessione agli aggiornamenti cade, il browser controlla lo stato periodicamente.
5. Dopo l’invio, **Richiesta registrata** conferma che il pannello ha accettato la scelta. **Torna alla home** è disponibile subito e il conto alla rovescia riporta automaticamente alla home dopo 30 secondi. Una nuova domanda più recente ha la precedenza sul conto alla rovescia. Il trasporto del Worker continua a simulare gli invii verso i dispositivi.

### Rispondere mentre l’assistente attende

**Finora nella chiamata** riporta l’obiettivo, i passaggi rilevanti della conversazione simulata e il punto ancora aperto. Nella pagina successiva all’invio conserva il contesto e indica che la scelta registrata attende l’esito dell’interlocutore.

Quando inizi a scrivere nella domanda personalizzata, la demo estende una volta la finestra di risposta a due minuti dal primo carattere valido. Il pannello invia soltanto il segnale che stai scrivendo. La bozza resta nel browser fino all’invio. Il pulsante **Chiedi un minuto di tempo** usa la stessa finestra e consegna al destinatario simulato un messaggio in cui Gianluca chiede di attendere mentre verifica. Il tempo residuo e la richiesta di attesa valgono per tutti i dispositivi.

Da **Prova una prenotazione** puoi scegliere un’offerta senza pagamento o con pagamento anticipato. Il pannello mostra l’orario, il destinatario e il totale prima della decisione. Per una prenotazione senza pagamento puoi chiedere la conferma esatta o proporre un altro orario nella domanda personalizzata. Quando è richiesto un pagamento, la scelta chiede la modalità ufficiale al destinatario e lascia la prenotazione in sospeso. Il pagamento andrebbe inserito sul canale dell’esercente. Le prove usano offerte e destinatari simulati.

### Password di staging

Da **Menu → Cambia password** inserire la password attuale e due volte quella nuova. La nuova password vale per il pannello di staging. La sessione da cui è stato effettuato il cambio viene rinnovata e le sessioni precedenti devono accedere di nuovo. Dopo una modifica effettuata nel pannello, la copia iniziale sul Mac non rappresenta più la password corrente. Conservare la nuova password nel proprio gestore.

## Scadenza e schermata di blocco

La domanda viene pubblicata sul pannello prima del tentativo di notifica. Il tentativo avviene in background una sola volta. Il registro verifica di nuovo la domanda sulla sessione corretta prima della consegna. Un rifiuto, una scadenza, una revoca già osservata o la chiusura della chiamata impediscono l’invio. Il messaggio cifrato include soltanto un riferimento alla richiesta e una scadenza. Il testo visibile è «Pannello privato · Apri il pannello per verificare lo stato». La notifica non ha pulsanti di approvazione. Il tocco apre una pagina tramite GET; solo il proprietario autenticato può inviare una scelta dalla pagina, con verifica della domanda monouso e delle scadenze.

Il protocollo usa payload `aes128gcm`, VAPID ES256, urgenza alta e `TTL: 0` per evitare l’accodamento presso il servizio quando il dispositivo è indisponibile. La procedura conserva le scadenze anche se il push non parte o il telefono è in Focus. La presentazione o la permanenza sullo schermo di un avviso già consegnato è sotto il controllo di iOS. Safari richiede di mostrare immediatamente una notifica visibile a ogni evento push ricevuto. Una revoca retroattiva garantita degli avvisi già consegnati non è disponibile. Il server resta l’autorità sulla possibilità di rispondere. [WebKit, Web Push su iOS e Focus](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/) · [Apple, consegna e obbligo di visibilità](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers)

## Isolamento e verifica

Per ripetere la prova con dispositivi e chiamate simulati, dalla cartella del progetto eseguire i comandi seguenti. La verifica HTTPS usa solo l’installazione isolata registrata sul Mac e si ferma se trova già un’iscrizione. Il test browser richiede Playwright con Chromium e WebKit disponibili localmente. È possibile indicare l’installazione con `OWNER_PLAYWRIGHT`.

```sh
npx vitest run tests/owner-call-budget.test.ts tests/owner-push-{delivery,flow,ui}.test.ts
node scripts/verify-owner-push-staging.mjs --local
node tests/owner-push-login-browser.mjs --local
node tests/owner-push-browser.mjs
node tests/owner-panel-browser.mjs
node scripts/verify-owner-push-staging.mjs --https
```

La verifica ripetibile iscrive due dispositivi sintetici, attende un messaggio cifrato con TTL zero per ciascuno, revoca il primo e verifica che il secondo resti iscritto. Il form accetta la prima scelta personalizzata con 303, respinge una seconda scelta con 409, un tentativo da un’altra origine con 403 e una scelta dopo la scadenza con 410. La sonda cancella le iscrizioni che ha creato. I test browser locali coprono il tocco della notifica simulata e il percorso Home in WebKit con iPhone emulato.

Per controllare versione e binding dell’installazione eseguire `node scripts/deploy-owner-push-staging.mjs --status`. Per ritirare il prototipo eseguire `node scripts/deploy-owner-push-staging.mjs --remove`: lo script verifica prima l’identità del Worker dedicato e poi la rimozione dei suoi namespace. I file con le credenziali locali rimangono nel profilo del proprietario.

Le iscrizioni sono cifrate prima di essere scritte nel Durable Object di staging. La chiave di cifratura, la chiave di firma VAPID e la password del pannello sono separate. Le letture pubbliche servono manifest, service worker e icone. Home, configurazione, iscrizione, sostituzione e revoca richiedono la sessione del proprietario. I POST richiedono l’origine esatta. La consultazione della domanda e la sua scelta conservano le verifiche del pannello originale. Nessun token di approvazione è inserito in una notifica.

Il Worker di staging utilizza solo sessioni sintetiche e il trasporto simulato. L’adattatore opzionale `staging/apple-device-pilot.mjs` è destinato a una futura prova autorizzata: l’entrypoint pubblico risponde 404. Il solo entrypoint privato `AppleDevicePilot` accetta un pacchetto Web Push cifrato per l’host Apple previsto, con TTL nullo e senza redirect. Non è pubblicato o collegato allo staging simulato. Il registro richiede modalità pilota e binding privato espliciti per inviare a un dispositivo; la modalità simulata non può ripiegare sulla rete.

Per la singola prova fisica, concordare con Gianluca il momento e abilitare il binding pilota esclusivamente su una copia sintetica separata con osservabilità HTTP grezza disattivata. Registrare dalla Home l’unico iPhone del collaudo. Su una domanda sintetica verificare ricezione a schermo bloccato, testo generico e accesso autenticato al pannello corretto dopo il tocco. Il registro riserva un solo tentativo per il pilota. Tornare al trasporto simulato e revocare l’iscrizione di collaudo. Non occorrono chiamate telefoniche. La prova inbound dell’inoltro Rakuten su mancata risposta verso Telnyx è un collaudo distinto.
