# Outbound speech recognition calibration

On 30 November 2026, the recognition WebSocket used by the Voice Worker accepted all 36 synthetic sessions. The test used one local macOS voice per language (Kyoko, Alice and Samantha), 8 kHz G.711 μ-law roundtrip, seeded white noise at 16 dB SNR on speech, 1.8 s quiet preroll and 3.2 s trailing silence. It sent synthetic PCM to Telnyx speech-to-text and processed the returned frames through the same turn parser and classifier as the Worker. No phone call, production assistant, real name, booking or contact address was involved.

Each row scores one run per language, 1 point per scenario. The six scenarios are a hold request, a return from hold, a correction following a 420 ms hesitation, background noise alone, a three-letter group spoken alone and the same group inside a short sentence. Spelling requires correctly recognized letters in a final turn. A successful WebSocket upgrade or a partial transcript earns no point.

| Recognition model | Japanese | Italian | English | Correct / 18 | Final delay, median (range) |
|---|---:|---:|---:|---:|---|
| nova-3 | 4 / 6 | 4 / 6 | 5 / 6 | 13 | 435 ms (308–558 ms, 11 samples with finals) |
| flux-multi | 2 / 6 | 1 / 6 | 5 / 6 | 8 | 1,254 ms (763–2,180 ms, 13 samples with finals) |

Delay is wall time from the final speech frame sent to the last final transcript event, including transport latency. The noise criterion was zero final utterances and both models met it in all three languages. Nova met the hold, return and correction criteria in all languages. Neither model supplied a matching final for the bare letters in any language. In a short sentence, the three letters were recovered only for English. This small corpus measures the tested acoustic fixtures and exact controller cues; it does not measure speaker-general accuracy, end-to-end conversational latency or actual delivery of a complete email.

The initial Japanese Nova test split a single hold instruction into two separate final turns. Adding the complete, clipped imperative as a hold trigger made the same audio enter hold before the second fragment. A separate Italian spelling trace contained nonempty interim frames but no committed final. The staging bridge now abandons a stale, purely tentative turn only after five seconds of unchanged text and continuous quiet carrier media during established dialogue. It will still accept a later final. This clears the stalled floor without promoting letters or silence to an answer.

Keep Nova as the recognition default for this route. The language-model comparison is separate. Requiring actual readback remains necessary for accurate contact details, even when the assistant delivers brief spelling groups. Japanese is the only enabled guarded PSTN language. The other languages were tested directly on the recognition endpoint and controller.

To reproduce on macOS with these TTS voices available, run from the project root with the existing local credential:

```sh
node --env-file=.dev.vars.voice scripts/calibrate-synthetic-stt.mjs
node --env-file=.dev.vars.voice scripts/calibrate-synthetic-stt.mjs --flux
```

The script prints only fixture labels, timing, frame counts and matched flags, then removes temporary synthetic audio. HTTP/recognition failures are reported separately from incorrect results. The rectified clipped hold, quiet-interim cleanup and typed audio-output tests run offline in `tests/spoken-turn-recovery.test.ts`.
