# Telnyx virtual voice qualification on 30 November 2026

The experiments used the authenticated Telnyx account's model catalog and newly created, unrouted assistants. Each assistant used a synthetic prompt, disabled recording and insight hooks, and exposed no tools, integrations or phone destinations. The benchmark verifies those properties on a fresh GET before connecting, and deletes the temporary assistant in a finally block. The existing outbound assistant supplied its TTS voice and OpenAI key reference through a read-only lookup. Production settings were unchanged.

## Input and measurement

The bridge uses a WebSocket at `/v2/ai/assistants/{id}/conversation`. It sends the outbound task in `session.update`. Its external recognizer passes a final user transcript via `conversation.item.create`. Telnyx rejected a separate `response.create` in a control experiment with `unsupported_event`. The benchmark reproduces the bridge path and runs a second input mode with synthetic speech sampled at 8 kHz. It sends a silence heartbeat for the transcript path and trailing PCM silence for raw speech.

A successful response requires audio bytes, a completed response and an output transcript matching the fixture. The intervals below run from the final local PCM chunk, or the text send, until the first received audio delta of the matching response. PCM results include the virtual assistant's own STT/endpointing. The transcript result excludes the bridge's external STT. The audio interval excludes physical playback, carrier transit and telephone quality. Audio models negotiated 16 or 24 kHz output even though the client requested 8 kHz.

## Results

Each time is milliseconds from one virtual trial per language, in IT / EN / JA order. The repeat-word fixture checks the requested word in the output transcript. It cannot measure accent, prosody or conversational quality.

| Chained assistant, outbound TTS voice | Correct words | Transcript input | Synthetic PCM input | Catalog languages                 |
| ------------------------------------- | ------------: | ---------------- | ------------------- | --------------------------------- |
| moonshotai/Kimi-K2.6                  |           6/6 | 572 / 450 / 449  | 2716 / 1820 / 1595  | Multilingual                      |
| google/gemma-4-31B-it                 |           6/6 | 459 / 460 / 534  | 1855 / 1835 / 1598  | Explicitly includes IT, EN and JA |
| zai-org/GLM-5.3-Flash                 |           6/6 | 379 / 415 / 447  | 2115 / 1748 / 1602  | EN                                |
| zai-org/GLM-5.2                       |           6/6 | 597 / 598 / 768  | 2239 / 2060 / 1815  | EN                                |

For a second synthetic task, the speaker changed a time from three o'clock to 4:15 and asked for only the final time. Output had to contain the updated value and omit the superseded value. All four chained models passed in all three languages via the bridge transcript. Kimi-K2.6 also passed all three raw-audio cases with 1526 / 1729 / 1601 ms to first output. The two multilingual candidates were separately checked for a delayed owner clarification on the virtual bridge.

Kimi-K2.6 is the staging candidate for the multilingual path. It met both task rubrics with all three languages and both input modes, handled a delayed tool result in the separate tool test, and is listed as multilingual. Gemma is an alternative with explicit support for all three languages. These fixtures do not rank general reasoning, call completion or subjective listening quality.

The native NVIDIA-NemotronLabs-VoiceChat-11B produced the correct English word with 43,520 audio bytes in both independent PCM trials (822 and 854 ms). Its catalog entry lists English alone. In the external-STT bridge path it explicitly returned `live_text_turn_unsupported`. The multilingual native `openai/gpt-live-1` negotiated 8 kHz input and 16 kHz output, then reported `conversation_ended` before the first input in EN, IT and JA.

The deployed chained model `openai/gpt-4.1` acknowledged synthetic bridge transcripts for IT, EN and JA. It also completed English PCM recognition. It produced no response or audio within the 18-second session deadline. Other sampled OpenAI chained models also gave no audio. A separate synthetic conversation through the same assistant REST chat endpoint returned HTTP 429, code `10011`, independently for gpt-4.1, gpt-5.6-sol and gpt-6-luna. The account's hosted alternatives simultaneously generated audio. These observations leave the source of the upstream limit and its role in historical incidents open.

## Reproduce

Use Node 22 and the repository's dependencies. Configure `TELNYX_API_KEY` locally. Set `VOICE_PROBE_REFERENCE_ASSISTANT_ID` to the outbound profile for the GET, or supply `TELNYX_LAB_KEY_REF` and `TELNYX_LAB_TTS_VOICE` from local configuration. A hosted model without BYOK only needs the reference voice. No credential is included in the output.

```sh
VOICE_PROBE_MODELS=moonshotai/Kimi-K2.6,google/gemma-4-31B-it \
VOICE_PROBE_LANGUAGES=it,en,ja VOICE_PROBE_INPUT=transcript \
node --env-file=.dev.vars.voice scripts/benchmark-realtime.mjs
```

Use `VOICE_PROBE_INPUT=audio` on macOS for generated PCM, or `assistant_chat` to run the separate text-only provider diagnostic with an isolated conversation. Set `VOICE_PROBE_SCENARIO=corrected_time` for the synthetic scheduling correction. One run per fixture establishes compatibility at the time of the observation. It leaves distribution tails, naturalness and full-length calls unmeasured.

## Temporary infrastructure

After the virtual runs, a paginated account inventory contained zero assistants with the benchmark's name prefix. Six TeXML applications were created in the initial laboratory window of 07:59–08:11 JST. Each Telnyx application name and destination referred to a matching assistant ID. Across 55 audit entries in the surrounding 07:47–08:11 window, each ID had an assistant creation and deletion event and a corresponding application creation. The events omitted the assistant names. Reads of each assistant and its version history returned 404, and the matching conversation lookup and project-local experiment records yielded no identifier connecting the specific assistant to our benchmark. At inspection each application had zero assigned phone numbers and zero assistant default bindings. The six unattributed applications were left in place. The final harness explicitly creates its disposable assistants with an empty feature list and verifies the absence of a TeXML binding before any virtual session.
