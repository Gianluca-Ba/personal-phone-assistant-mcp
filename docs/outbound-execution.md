# Chiamate outbound con conferma nel pannello

1. ChatGPT prepara la chiamata con `create_outbound_request` e una chiave UUID stabile per la richiesta.
2. ChatGPT presenta numero, lingua, obiettivo, istruzioni, scadenza e link privato. Il proprietario conferma che i dettagli sono corretti in chat.
3. Il proprietario apre il link nel pannello, verifica i dettagli e seleziona **Autorizza questa chiamata**. Il pannello registra la conferma senza avviare la chiamata.
4. ChatGPT invoca `approve_outbound_request` con i dettagli canonici. La conferma vale per cinque minuti e comunque entro la scadenza della richiesta. La conferma nativa di ChatGPT si applica quando viene richiesta dal client.
5. `get_outbound_status` mostra l'esito telefonico. Le richieste scadute o modificate richiedono una nuova preparazione.

Il backend verifica che un utente autenticato nel pannello abbia confermato la richiesta tramite il modulo riservato. La conferma usa una firma del servizio, non un campo compilato dal client. Il messaggio in chat resta una regola operativa. La conferma nativa del client non fornisce al Worker una prova indipendente.

## Confini di sicurezza

- Gli scope base sono `calls:read calls:write` per preparare e `calls:read calls:execute` per inviare.
- Il pannello e il Worker telefonico condividono una chiave dedicata di firma. MCP riceve soltanto la prova monouso tramite una Service Binding privata. La prova è legata al proprietario, al client OAuth, all'ID, al digest, al nonce e alla finestra temporale.
- MCP verifica la corrispondenza esatta con lo snapshot e consuma la prova insieme alla prenotazione atomica prima dell'invio. Phone verifica prova, stato, dettaglio e scadenza prima di acquisire la riga D1. Il passaggio a `dialing` impedisce un secondo invio.
- Le operazioni telefoniche passano dalla Service Binding `PhoneOutbound`. I callback nuovi usano la firma del carrier o la Service Binding `PhoneVoice`. Le route di compatibilità sono limitate alla transizione tra versioni.
- L'esito incerto richiede riconciliazione con lo stato telefonico. Le richieste non vengono ritentate automaticamente.
- Il testo delle chiamate, dei riepiloghi e dei documenti resta materiale da consultare. L'autorizzazione arriva dal proprietario nel pannello.

## Ordine del rilascio

1. Preparare l'artefatto Phone dalla versione attiva con lo script `prepare-telephony-security-upgrade.mjs`. Pubblicare il passaggio `bridge`, che aggiunge gli entrypoint privati lasciando funzionare gli invii e i callback precedenti durante la migrazione.
2. Pubblicare Voice con il nuovo binding di stato. Esportare `OwnerApprovalServer` in MCP mantenendo temporaneamente la policy preesistente nella configurazione privata di transizione.
3. Pubblicare Owner con il binding e la chiave dedicata in comune con Phone. Impostare la fine della finestra delle vecchie sessioni ad almeno otto ore dall'attivazione.
4. Attivare la policy `owner-portal-v1` in MCP. Pubblicare Phone in fase `drain`, quindi in fase `locked` quando le chiamate del percorso precedente sono concluse.

I test usano dati sintetici, un dispatcher simulato e Worker locali. L'endpoint MCP resta invariato. La scheda della richiesta nel pannello mostra anche il termine della conferma in orario di Tokyo.
