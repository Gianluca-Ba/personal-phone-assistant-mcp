# Call Summary v2

The notification pipeline reads the linked conversation, extracts and checks the outcome, saves it in D1, and uses the same report for the private panel, MCP call details, and the notification email.

## Components and boundaries

- `workers/notifications/src/summary.mjs`: explicit Zod schemas, Italian extraction, evidence references, English translation of original spoken turns, source alignment, normalization, rendering and plain-text alternative.
- `workers/notifications/src/provider.mjs`: paginated, read-only Telnyx conversation lookup; Telnyx-hosted inference; validates delivery acknowledgements.
- `scripts/patch-phone-summary.mjs`: guarded patch of the existing phone Worker's notification sender/query and its notification scheduling. Does not change call control, signatures, outbound approval, voice, DTMF, inbound routing or Telnyx configuration.
- `apps-script/summary-v2.gs`: v2 email delivery appended to the existing Google Apps Script project, using its existing recipient and `WEBHOOK_SECRET` authentication. The request cannot override the recipient.
- `scripts/patch-apps-script-summary.mjs`: inserts the v2 dispatch **after** existing authentication. Legacy delivery remains available during rollout/rollback.
- `scripts/prepare-summary-release.mjs`: produces private deployment files from private production snapshots. No original phone source, owner address, resource credentials or full conversations are committed.

The pipeline uses the existing D1 columns. It saves the title and report body in `call_summaries.summary_it`, the task outcome in `outcome`, and an explicitly agreed follow-up in `action_required`. The update checks the active notification lease and the call association before sending the email. Retries reuse the saved report. The panel labels older reports without a validated outcome as historical and shows the 20 latest conversations by call time. This requires no schema migration or rewrite of already sent reports.

## Data and correctness

The schemas distinguish the technical call status from `successful`, `partially_successful`, `unresolved`, and `failed` task outcomes. A carrier `completed` result is never sufficient evidence of task success. Extraction uses the recorded conversation and, for outbound, the owner's task snapshot as context; that context is not evidence that a fact occurred or that the remote business identified itself.

Claims carry exact quotes and source IDs. A second inference pass checks each claim against its quoted context and the request. The published text is assembled from accepted statements. Recorded menus, greetings, caller proposals and assistant-generated turns alone cannot establish task success. On inbound calls a caller's request stays a request until there is evidence of its resolution. Inconclusive evidence produces an unresolved report, with an original excerpt when useful. A concrete, agreed next action is optional.

Translation is per source turn, with source IDs and original text attached by the backend. Results are reassembled in chronological order. Standard Japanese numbered-menu options are translated independently and rebound to their original digits in code. Supported system events are mapped explicitly. A turn that fails translation validation is marked and shown in its original language, so the report can still be delivered. Retrieved pages are bounded, and uncertain completeness is marked partial. Missing original turns produce `Full transcript unavailable`.

SQLite timestamps without a zone are interpreted as UTC. Email dates use `Asia/Tokyo`, with an authoritative `started_at` preferred and the first available conversation timestamp used when it is missing. Invalid dates and unknown durations are disclosed rather than guessed. Dynamic subjects contain the identified party and actual outcome; they do not reuse the old UTC-based date subject.

At each email attempt, the Worker dates the preparation separately from the call. A known call time at least 24 hours earlier adds `Riepilogo recuperato — DD/MM/YYYY` to the subject, using the call date in Tokyo. For outbound calls, the outbound request's start or answer time is preferred over the conversation import time. The HTML and plain text show both times. The call ID and email deduplication key remain stable across retries and subject changes.

Extraction currently uses `meta-llama/Llama-3.3-70B-Instruct` through Telnyx's chat-completions endpoint with JSON Schema output. Model selection is configurable as `SUMMARY_MODEL`. No new model vendor, API credential, or Telnyx assistant configuration is needed. Live API probes verified hosted-model availability and schema output; JSON-object mode alone produced inadequate summaries during preflight and is not used.

Evidence and structural validation **do not prove semantic truth**. ASR errors, ambiguous speaker identities, and translation errors can remain. In particular, malformed Japanese ASR is not silently repaired into a supposedly literal transcript. Minimal real Apple Kawasaki, Yodobashi Akiba and Bic Camera AKIBA excerpts dated 25 October 2026 are regression fixtures, explicitly labelled excerpts, with phone numbers, call IDs and personal identifiers omitted.

## Delivery, retries and uncertain outcomes

With `CALL_SUMMARY_FORMAT=v2`, the signed insight webhook saves the existing pending notification but does not run the long translation inside the 30-second post-response lifetime. The existing `*/10 * * * *` scheduled trigger processes one pending report per run. Scheduled execution has a longer lifetime; processing has an eight-minute deadline and the notification lease is ten minutes. This introduces up to ten minutes of normal notification delay, plus backlog/retries. Existing queue insertion and call correlation are unchanged.

D1's atomic claim prevents competing executions of the same summary row. Google Apps Script uses the **same SHA-256 call-ID deduplication key as v1**, so separate summary rows or redelivered events for one call do not resend mail, while distinct calls remain independent. V2 acknowledgements must include version 2 and the matching call ID; an old HTML sender cannot masquerade as v2. A failed v2 delivery never silently falls back to the legacy email.

MailApp has no provider idempotency key. To avoid duplicates across an uncertain crash, the script persists `sending_v2` before sending, then `yes` after success, under the script lock. If sending or acknowledgement is uncertain, automatic re-sending is blocked and the Worker records `SummaryDeliveryOutcomeUnknown`. This favors avoiding duplicates over guaranteed delivery. The operator must reconcile the exact call against Sent mail before manually changing that notification's property/status; never blindly clear the guard. This is not an exactly-once delivery guarantee.

The Worker sends the report only to the configured Apps Script origin and retrieves a redirected response with a new credential-free GET to the Google content origin. It requires an explicit sent or duplicate acknowledgement. An uncertain or permanently rejected delivery goes into manual review. Transient failures do so after twelve attempts. The private panel shows that state and retains any validated report already available.

## Deployment and rollback

For an existing v2 deployment, use `upgradePhoneSummary` from `scripts/patch-phone-summary.mjs` against the active Phone source snapshot. It updates the notification claim and sender and rejects unrecognized source. Confirm that the protected source and existing bindings still match before publishing. The current Apps Script v2 deployment already supports this payload. Restore the saved Worker version if delivery or health checks regress.

### Initial v2 rollout

1. Snapshot the currently deployed phone version/settings/schedules and Apps Script source/version privately. A latest-uploaded Worker artifact can differ from the deployed version; verify deployment IDs before selecting the source snapshot.
2. Run `node scripts/prepare-summary-release.mjs PHONE_SOURCE GAS_SOURCE PHONE_CONFIG PRIVATE_OUTPUT_DIR`, using the existing phone config with `keep_vars: true`.
3. Publish the Apps Script update as a **new version of the same deployment**, retaining the existing execution identity, recipient, access setting and secret property. Check its public GET capability `{ok:true,version:2,format:"call-summary-v2"}` and that an unauthenticated POST is rejected.
4. Verify the existing cron trigger. Run tests, type checks and dry-run bundling, then deploy **only `personal-phone-assistant`**, which already owns notifications. Set `CALL_SUMMARY_FORMAT=v2`; keep existing bindings/secrets. Do not deploy MCP/Auth/Voice for this feature.
5. Test with recorded data, a separate fixed test-notification ID, and an unmistakable `TEST — Call Summary v2` subject. A duplicate submission must not send a second email. No test call or production D1 test row is necessary.
6. Verify both text and HTML MIME parts and desktop/mobile layout. A mail-provider accepted/Sent copy is not by itself proof of delivery to the recipient inbox.

Rollback: restore the saved phone deployment version or set `CALL_SUMMARY_FORMAT` to legacy. Apps Script v2 retains the authenticated legacy handler, so it can remain deployed during rollback. If necessary, select its previous version (version 3 before this rollout) in the same deployment. Preserve deduplication properties, recipient, secrets, bindings, cron and all voice settings. Never replay already-delivered historical notifications to test rollback.

## Validation commands

`npm run typecheck`, `npm test`, `npm run test:phone-voice`, `npm run test:voice-edge`, `npm run build`, and a phone-specific Wrangler dry run using the private release config. CI runs the same repository checks on push. Tests cover successful/partial/unresolved/technical-failure outcomes, original Japanese translation, absent/partial transcripts, supported events, source/evidence validation, duplicate/concurrent notifications, uncertain MailApp outcomes, UTC/JST rollover, HTML safety, legacy acknowledgement rejection, and protected inbound/outbound boundaries.

## Production verification — 25 October 2026

Implementation commit: [`5b0a16a`](https://github.com/Gianluca-Ba/personal-phone-assistant-mcp/commit/5b0a16afd676b44dcf29beebac76f01fe68ed893). [CI run 40199749172](https://github.com/Gianluca-Ba/personal-phone-assistant-mcp/actions/runs/40199749172) passed. Local checks passed: 133 tests (including 23 summary tests), type checks, formatting, all dry-run builds, 24 legacy phone contract checks, 29 guarded outbound checks, and 11 workerd checks. The phone-specific release bundle also built successfully.

Only `personal-phone-assistant` was deployed, version `1e06f896-f130-49ed-b040-5283a418f5b1`; Apps Script was updated to version 4 of its existing deployment. MCP, Auth, Voice and Telnyx configurations were not deployed or changed. Live checks confirmed `CALL_SUMMARY_FORMAT=v2`, all existing bindings unchanged, the existing ten-minute cron retained, and `/health` reporting the database connected with zero unsent notifications. Version-preview URLs remain disabled; the release preparer now makes that explicit to prevent Wrangler's implicit preview enablement.

The Apps Script capability endpoint returned HTTP 200/version 2; an unauthenticated POST returned `unauthorized`. A recorded Apple Kawasaki conversation was fetched and processed through the production-model extraction/translation code without a new telephone call. Its report contained a 45-word Italian outcome, four recorded spoken turns translated into English plus one supported silence event, and no claimed operator answer or invented stock date. The email subject was `TEST — Call Summary v2 — Apple Kawasaki — Operatore non raggiunto`.

The manual Apps Script test sent one message to the pre-existing owner recipient and submitted the same test ID twice: the second was acknowledged as a duplicate. Both HTML and plain-text MIME parts were inspected. The message was then verified **in the recipient's Gmail inbox**, including its Italian summary and English transcript. Desktop rendering was inspected in Gmail. The same HTML was checked at 1280 px and 390 px; document width matched viewport width in both cases, with all five transcript entries retained and no horizontal overflow. The 390 px result is a browser responsive check, not certification of every native mobile mail application.

No real calls were initiated, no test rows were inserted in production D1, and no historical call notifications were replayed. The test ID is separate from the real call ID. Future insight-triggered v2 delivery uses the deployed cron; this verification did not manufacture a signed completion webhook or initiate a new call merely to exercise that trigger.

### Complete file list

| File                                              | Purpose                                                |
| ------------------------------------------------- | ------------------------------------------------------ |
| `workers/notifications/src/summary.mjs`           | Extraction, schemas, alignment, translation, rendering |
| `workers/notifications/src/provider.mjs`          | Provider lookup/inference and delivery contract        |
| `apps-script/summary-v2.gs`                       | Authenticated delivery integration and deduplication   |
| `scripts/patch-phone-summary.mjs`                 | Guarded notification-only phone patch                  |
| `scripts/patch-apps-script-summary.mjs`           | Preserve existing authentication and legacy fallback   |
| `scripts/prepare-summary-release.mjs`             | Private release generation and preview policy          |
| `tests/call-summary.test.ts`                      | 23 regression and delivery tests                       |
| `tests/fixtures/call-summary-real-excerpts.json`  | Minimal real, labelled transcript excerpts             |
| `tests/fixtures/phone-notifications.original.mjs` | Sanitized notification contract snapshot               |
| `tsconfig.notifications.json`                     | Notification JavaScript type checking                  |
| `package.json`                                    | Include notification type checks/build in CI           |
| `docs/call-summary-v2.md`                         | Architecture, deployment, verification and rollback    |
