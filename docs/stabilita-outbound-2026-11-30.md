# Stabilità dell’assistente telefonico · 30 novembre 2026

Le prove riguardano il percorso outbound giapponese. La verifica di italiano e inglese ha usato sessioni virtuali. Il branch di collaudo è `test/futomi-stability-staging-20261130`. I dati delle chiamate, le registrazioni e le credenziali sono esclusi dal repository.

## Cosa è successo a Futomi il 24 novembre

| Riscontro negli eventi Telnyx, nelle registrazioni a due canali e nell’audit locale | Spiegazione verificabile |
|---|---|
| Prima chiamata, circa 13 secondi dopo la risposta. È udibile il breve riscontro iniziale. Nessun audio della domanda è stato rilasciato dal controllore prima della chiusura remota. | Il testo generato dal modello non attesta la riproduzione della domanda. Anche un contatore di byte rilasciati, da solo, non attesta che il destinatario li abbia sentiti. |
| Chiamata delle 21:33 JST, circa 90 secondi. Quattro risposte rilasciate, sei bloccate. La richiesta di attesa era stata trascritta con una sillaba mancante. | Riprodotto in test il mancato ingresso nello stato di attesa. Un secondo test sul riconoscitore reale ha riprodotto una richiesta analoga divisa fra due trascrizioni finali. |
| Chiamata delle 21:55 JST, 231 secondi dopo la risposta. Cinque risposte rilasciate e diciannove bloccate. | Il limite di lunghezza ha fermato un turno troppo lungo. Nei test si mantiene quel limite e si scompone la dettatura autorizzata in gruppi brevi. |
| Chiamata delle 22:22 JST. Comando di avvio alle 22:22:07, risposta alle 22:22:17, saluto tecnico alle 22:27:08, chiusura alle 22:27:14. | Il fallback del controllore è documentato. L’assistente Telnyx verificato ha un limite di 300 s, la tratta PSTN un limite distinto di 300 s e il watchdog media di 330 s. La coincidenza temporale è compatibile con un limite di sessione. Il preciso errore Realtime di quell’istante non è conservato. |
| Nella successiva verifica, l’audio contiene la risposta del destinatario sulla conferma per email. Un turno generato con il recapito ha zero audio rilasciato. | Il riepilogo deve distinguere risposta udita, dato generato e dato comunicato. Una trascrizione incompleta non autorizza la dettatura automatica del recapito. |

Il 30 novembre l’API Telnyx ha risposto con credito disponibile positivo e ha consentito la lettura del profilo e le prove vocali virtuali. La disabilitazione precedente per saldo insufficiente era stata segnalata dal proprietario. Nei reperti esaminati manca un rifiuto di credito associato alle chiamate Futomi già risposte.

## Connessione e chiusura

Il Worker Voice tollera un pacchetto audio fuori ordine che arriva al limite del buffer, chiude il socket STT arrivato dopo la cancellazione del preavvio e rende disponibile il canale audio senza attendere l’aggiornamento facoltativo dei metadati Telnyx. La registrazione concorrente della stessa richiesta conserva la stessa identità. I soli tentativi automatici riguardano letture di configurazione temporaneamente non disponibili. Dial, comandi DTMF e chiusura conservano i controlli di idempotenza.

Un errore durante una sessione viene conservato come categoria riconosciuta, per esempio errore del trasporto media, disconnessione STT o scadenza Realtime segnalata dal provider. Un webhook firmato con causa `time_limit` viene distinto da una scadenza Realtime. Le metriche del controllore hanno nomi fissi, orario, motivo e durata; il contenuto della conversazione resta fuori dai log. La lettura applicativa `get_outbound_status` espone stato e ultimo errore della richiesta. Lo stato di importazione del riepilogo e l’esito commerciale hanno significati separati.

In staging sono configurabili `OUTBOUND_PREPAID_CREDIT_CHECK=true`, `OUTBOUND_EXPECTED_MODEL` e `OUTBOUND_REQUIRE_SESSION_HEADROOM=true`. Il primo controllo usa il credito effettivamente disponibile e distingue un saldo insufficiente da una verifica indisponibile. Il secondo controlla il modello del profilo già vincolato a una versione. Il terzo richiede alla copia dell’assistente almeno 390 s di margine complessivo di sessione, incluso il preavvio. Il limite telefonico resta 300 s. Da 285 s dopo la risposta il controllore può avviare il normale congedo se il turno è libero, la riproduzione è finita e nessuna risposta o attesa è pendente. Una conversazione ancora attiva può raggiungere il limite del carrier.

La dettatura suddivide il recapito autorizzato in gruppi di tre caratteri o in un simbolo. Ogni gruppo richiede un nuovo turno del destinatario. Il controllore blocca l’avvio della dettatura riconosciuta dopo un semplice saluto, dopo un rifiuto o davanti a una proibizione esplicita riconosciuta nelle istruzioni.

Il Phone emette una ricevuta di mancato invio solo prima del suo unico POST telefonico. MCP verifica stato e causa della stessa richiesta sulla D1 primaria. Un errore di rete dopo l’invio, una ricevuta incoerente e una risposta generica producono `OUTCOME_UNKNOWN_DO_NOT_RETRY`. In tutti questi casi il tentativo rimane consumato. Il percorso di aggiornamento del Phone verifica l’identità byte per byte delle sezioni inbound e autorizzazione prima di produrre il bundle.

## Autenticazione del plugin

Il 30 novembre il tool effettivamente installato ha chiesto di ricollegare l’account durante una lettura. Contemporaneamente discovery OAuth e metadata MCP hanno dato HTTP 200, il percorso MCP anonimo ha dato 401 con challenge e URL di metadata corretti, e il documento client CIMD pubblicato da ChatGPT conteneva il callback previsto. Il gestionale Telnyx ha risposto 200. Questi controlli individuano confini diversi. Manca una traccia di rinnovo autenticato dalla sessione Dotty che identifichi la causa storica.

È riproducibile la sostituzione del grant quando due collegamenti impiegano stessa identità client, risorsa e callback. La nuova pagina permette al proprietario di conservare esplicitamente le altre sessioni. Ciascuna sessione mantiene gli scope concessi e il proprio segnale di autorizzazione incrementale. Rimangono applicati consent, PKCE, rotazione e revoca. In staging i test DCR e CIMD coprono due sessioni, step-up, callback distinti e rinnovi indipendenti. La pagina ha superato login, errore, riprova da tastiera, perdita del cookie, ritorno al client e scambio del codice su HTTPS locale con Chromium e WebKit in formato iPhone. Le prove e le indicazioni per correlare un futuro errore sono nella [nota OAuth](oauth-session-staging.md).

[Anteprima del consenso sullo schermo di un iPhone](anteprima-consenso-iphone.png)

## Scelta vocale e interattività

Il profilo Telnyx vincolato alla versione distribuita usa `openai/gpt-4.1` e voce Telnyx. Il riconoscitore dell’assistente è `deepgram/flux`; il bridge usa il riconoscimento esterno `nova-3` per gli interventi del destinatario. Nel catalogo account sono comparsi trenta modelli complessivi. L’API Realtime diretta di OpenAI documenta `gpt-realtime-2.1`; il tentativo di creare la copia Telnyx con quell’ID ha ricevuto 422, codice 10027. Il checkout non dispone di una credenziale OpenAI API diretta configurata per il collaudo. [Scheda ufficiale del modello](https://developers.openai.com/api/docs/models/gpt-realtime-2.1)

Il confronto del 30 novembre ha individuato un problema attuale distinto dal saldo telefonico. In un clone che usava lo stesso riferimento provider di GPT-4.1, il WebSocket accettava l’input ma non produceva il primo audio entro 18 s. Il controllo alla chat dello stesso clone ha restituito HTTP 429, codice Telnyx `10011`. Lo stesso controllo su GPT-5.6 Sol e GPT-6 Luna ha restituito lo stesso codice. I modelli ospitati da Telnyx riuscivano nello stesso intervallo. L’origine del limite a monte e il suo eventuale legame con Futomi restano da accertare.

Il candidato scelto in staging è **`moonshotai/Kimi-K2.6`**, con voce Telnyx e STT esterno Nova-3. Ha superato 12/12 prove di parola e correzione d’orario, con voce sintetica e testo in italiano, inglese e giapponese. Nel test giapponese di ripetizione la prima porzione audio è arrivata in 449 ms dall’invio del testo o in 1,595 s dalla fine del PCM sintetico. Nel bridge giapponese completo la prima domanda ha superato la verifica vocale; nella ripetizione sono stati rilasciati 134.400 byte di PCM, con mark di riproduzione simulato. Nessun frame di risposta è passato durante l’attesa. Il riaggancio simulato è arrivato 293 ms dopo la fine del congedo. `google/gemma-4-31B-it` ha superato lo stesso confronto trilingue di base. Si tratta di compatibilità con il compito provato. La naturalezza percepita da un interlocutore reale e i percentili su chiamate prolungate restano da misurare. [Confronto dei modelli e tempi per lingua](realtime-model-benchmark-2026-11-30.md)

Su 36 sessioni di riconoscimento con audio sintetico in tre lingue, Nova ha superato 13/18 scenari con ritardo mediano della trascrizione finale di 435 ms. Flux ha superato 8/18 con 1.254 ms. Nova ha riconosciuto in tutti e nove i casi attesa, ritorno e correzione. Entrambi hanno avuto difficoltà con le lettere isolate. L’uscita dal turno provvisorio richiede almeno cinque secondi di quiete verificata sul flusso della chiamata. Le lettere provvisorie restano prive di valore di conferma. Il benchmark misura il tempo alla trascrizione, distinto dal tempo al primo audio dell’assistente. [Metodo e risultati per lingua](voice-stt-calibration-20261130.md)

Per i chiarimenti il proprietario tiene aperto il pannello autenticato della singola chiamata. Con lo stesso origin HTTPS configurato sulla copia MCP, il risultato di approvazione e la lettura autenticata della richiesta attiva forniscono il collegamento al pannello. Il link contiene solo l’ID della richiesta e richiede comunque il login dedicato. Il proprietario riceve una domanda circoscritta, può richiedere un chiarimento entro il compito approvato oppure concludere con la questione aperta. La scelta scade in 30 secondi. Il flusso HTTPS di Cloudflare ha superato le prove di isolamento, origine, risposte concorrenti, scadenza e passaggio della decisione alla sessione simulata. Sul WebSocket Telnyx il timeout predefinito del tool poteva terminare il turno prima della risposta del proprietario. Il timeout effettivo va configurato a 35.000 ms sul tool, così i 30 s del pannello rientrano nel tempo del provider. Con Kimi la risposta dopo 5 o 25 s ha completato 6/6 scambi virtuali in tre lingue, con domanda successiva coerente e nessuna risposta anticipata. Il Worker temporaneo del pannello e il suo namespace sono stati rimossi. [Uso, prova riproducibile e rollback del pannello](owner-clarification-staging.md)

## Prove del branch

Le suite di CI coprono typecheck, Vitest, build dry-run di Wrangler e audit npm. In aggiunta ai test unitari e d’integrazione, sono passati 67 controlli del contratto Phone, 11 verifiche edge e quattro campagne offline. Le campagne contano 1.000 scenari conversazionali, 1.440 combinazioni di temporizzazione, 420 risposte iniziali e 1.321 passaggi tra menu, attesa, operatore e chiusura. Nessuna di queste campagne utilizza la PSTN. Il test su WebKit riproduce formato e interazioni di un iPhone in emulazione. Un controllo di produzione con la sessione Dotty del proprietario e una misura di naturalezza da un ricevitore telefonico fisico restano distinti da queste prove.

## Finestra di rilascio e rollback

Dopo i test i profili temporanei identificati sono stati rimossi. Nella finestra dei test sono state individuate sei app TeXML senza numeri o assistenti associati. Gli eventi di audit non permettono di ricondurre ciascuna app con certezza a un nostro clone specifico. Sono state lasciate in sede. Nessun numero o instradamento è stato modificato.

Le versioni di produzione lette da Cloudflare il 30 novembre erano le seguenti.

| Worker | Versione attiva |
|---|---|
| personal-phone-assistant-auth | `46bb7692-8e9b-49eb-90c1-0061bfdc690d` |
| personal-phone-assistant-mcp | `b83c873c-6d1f-4c8b-8e20-5536f5be12e1` |
| personal-phone-assistant | `bc97ffb9-ae8c-47e9-943d-e31c55fe3c6d` |
| personal-phone-assistant-voice | `773113ea-5d6a-494a-b6c0-aa339bc32cb8` |

1. Concordare la finestra. Prima della promozione rileggere i deployment e acquisire snapshot del profilo outbound e del sorgente Phone attivo. Controllare le richieste in corso e lasciare terminare le sessioni. Se il Phone è cambiato, ripetere il controllo del patcher sullo snapshot aggiornato.
2. Separare il rilascio Auth. Conservare issuer, KV, dominio, credenziale proprietario, redirect registrati e versione token. Nel client controllare rinnovo, due sessioni e una lettura; evitare di promuovere i cambi vocali durante la diagnosi di quel consenso.
3. Qualificare il profilo vocale su una copia isolata con i tre tool protetti già necessari e, se si vuole abilitare il pannello, il relativo tool aggiuntivo. Richiedere primo audio intelligibile e conferma del tool sulla sessione virtuale. Per usare il controllo di durata predisporre prima la copia con il limite maggiore. Abilitare il pannello solo su un’origine autenticata dedicata. Non includere il suo segreto nelle variabili pubbliche.
4. Durante la finestra promuovere Voice, quindi il solo approvatore outbound del Phone ottenuto dallo snapshot verificato, quindi MCP. Verificare in lettura binding, versione modello e salute. Consegnare a Dotty le istruzioni per riprovare una lettura; una chiamata reale richiederà una nuova autorizzazione separata.
5. Per il rollback attendere la fine delle sessioni e ripristinare i Worker interessati alle versioni appena registrate, utilizzando `wrangler rollback <version-id> --name <worker>`. Per il profilo vocale ripristinare il precedente riferimento ID/versione nel Worker, quindi verificare discovery, una lettura autenticata e il preflight fuori dalla PSTN. Nessuna migrazione D1 o rotazione delle credenziali è prevista.
