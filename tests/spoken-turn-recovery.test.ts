import { afterEach, expect, it } from "vitest";
const { createOfflineVoiceFixture } = await import(
  new URL("../scripts/offline-voice-fixture.mjs", import.meta.url).href
);
const { spellingGroups, inspectSpellingGroup } = await import(
  new URL("../workers/voice/src/spelling.mjs", import.meta.url).href
);
const { classifyRecipientTurn, MediaActivity } = await import(
  new URL("../workers/voice/src/turns.mjs", import.meta.url).href
);
const { composeOutboundTask } = await import(
  new URL("../workers/voice/src/spoken-policy.mjs", import.meta.url).href
);

const fixtures: any[] = [];
async function fixture(instructions = "Ask an authorized question.") {
  const f = await createOfflineVoiceFixture({
    destination: "+12025550136",
    instructions,
  });
  fixtures.push(f);
  return f;
}
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.cleanup();
});
const messages = (f: any) =>
  f.b.voice.frames.filter((v: any) => v.item?.role === "user").length;

it.each([
  [
    "ja",
    "少々お待ちくだい。",
    "お待たせしました。",
    "えっと…",
    "違います。",
    "そうですね。",
    "[雑音]",
  ],
  [
    "it",
    "Un attimo che controllo.",
    "Grazie per l’attesa.",
    "Ehm…",
    "Scusi, posso correggere?",
    "Capisco.",
    "[rumore]",
  ],
  [
    "en",
    "Please hold while I check.",
    "Thank you for waiting.",
    "Um…",
    "Excuse me, let me correct that.",
    "Mm-hmm.",
    "[background noise]",
  ],
])(
  "protects holds, noise and hesitations in %s on the bridge with simulated STT",
  async (_language, hold, resume, filler, interrupt, listener, noise) => {
    const f = await fixture();
    await f.recipient("もしもし。");
    f.advance(400);
    await f.recipient(hold);
    expect(f.b.controller.hold?.deadline).toBe(f.now() + 90000);
    const sent = messages(f);
    for (const interval of [400, 900, 3500, 12000, 35000]) {
      f.advance(interval);
      await f.recipient(noise);
      await f.b.checkDialogue();
      await f.generate("blocked-" + interval, "伺ってよろしいですか。");
      expect(f.frames()).toHaveLength(0);
      expect(f.b.controller.hold).not.toBeNull();
    }
    expect(messages(f)).toBe(sent);
    expect(
      f.network.some((x: any) => /\/(?:hangup|send_dtmf)$/.test(x.url)),
    ).toBe(false);
    await f.recipient(resume);
    expect(f.b.controller.hold).toBeNull();
    await f.recipient(filler);
    expect(messages(f)).toBe(sent + 1);
    await f.generate("buffered-on-hesitation", "伺ってよろしいですか。");
    f.advance(999);
    await f.b.checkDialogue();
    expect(f.frames()).toHaveLength(0);
    f.advance(1);
    await f.b.checkDialogue();
    expect(f.frames().length).toBeGreaterThan(0);
    expect(
      classifyRecipientTurn(interrupt, { overlapped: true }).interrupt,
    ).toBe(true);
    expect(classifyRecipientTurn(listener, { overlapped: true }).kind).toBe(
      "backchannel",
    );
    expect(classifyRecipientTurn(listener).kind).toBe("speech");
  },
);
it.each([
  "『少々お待ちくだい』と言いました。",
  "お待ちくだい物があります。",
  'I said "please hold".',
  "Please wait outside.",
  "Non resti in linea.",
  "Un attimo fa.",
])("does not enter hold on ambiguous, quoted or negated wording %s", (t) => {
  expect(classifyRecipientTurn(t).kind).not.toBe("hold_request");
});

it("measures 320 ms acoustic endpoint on synthetic 8 kHz mu-law input and keeps short inter-word pauses open", () => {
  let now = 0,
    starts = 0,
    ends = 0;
  const a = new MediaActivity({
    now: () => now,
    onStart: () => starts++,
    onStop: () => ends++,
  });
  const speech = Buffer.from(
    Array.from({ length: 160 }, (_, i) => (i % 2 ? 0xc0 : 0x40)),
  );
  const background = Buffer.from(
    Array.from({ length: 160 }, (_, i) => (i % 2 ? 0xfd : 0x7d)),
  );
  for (const gap of [20, 100, 200, 300]) {
    a.observe(speech);
    for (let i = 0; i < gap; i += 20) {
      now += 20;
      a.observe(background);
    }
    expect(a.active).toBe(true);
  }
  a.observe(speech);
  for (let i = 0; i < 320; i += 20) {
    now += 20;
    a.observe(background);
  }
  expect(now - a.lastVoice).toBe(320);
  expect([starts, ends]).toEqual([1, 1]);
});

it("permits one canonical spelling block per actual recipient turn, drops whole addresses and never treats silence or noise as a reply", async () => {
  const task = "If the recipient agrees to email, dictate abc@demo.test.";
  const f = await fixture(task);
  const groups = spellingGroups(task);
  expect(groups).toEqual([
    "エー・ビー・シー",
    "アットマーク",
    "ディー・イー・エム",
    "オー",
    "ドット",
    "ティー・イー・エス",
    "ティー",
  ]);
  expect(composeOutboundTask(task)).toContain(JSON.stringify(groups));
  await f.recipient("もしもし。メールアドレスを教えてください。");
  await f.generate("too-many", "abc@demo.test");
  expect(f.b.responses.get("too-many").blockReason).toBe(
    "dictation_multiple_groups",
  );
  let emitted = 0;
  for (let i = 0; i < groups.length; i++) {
    if (i) await f.recipient("次をお願いします。");
    const text = groups[i] + "、ここまでよろしいですか。";
    await f.generate("group" + i, text);
    expect(f.frames().length).toBeGreaterThan(emitted);
    emitted = f.frames().length;
    f.advance(500);
    const mark = f.b.marks.byResponse.get("group" + i);
    expect(f.b.marks.acknowledge(mark)).toBe(true);
    await f.recipient("[noise]");
    await f.generate("duplicate" + i, text);
    expect(f.frames().length).toBe(emitted);
    expect(f.b.responses.get("duplicate" + i).blockReason).toBe(
      "dictation_wait_for_reply",
    );
  }
});
it("preserves identity, case and disclosure conditions without guessing unsupported spellings", () => {
  for (const task of [
    "abc@demo.test and def@demo.test",
    "name/alias@demo.test",
    "DEF@demo.test",
    "名前@demo.test",
  ])
    expect(spellingGroups(task)).toEqual([]);
  expect(
    inspectSpellingGroup("シー・ビー・エー・イー", ["エー・ビー・シー"]),
  ).toBe("dictation_multiple_groups");
  expect(
    composeOutboundTask(
      "If the recipient agrees to email, dictate abc@demo.test.",
    ),
  ).toContain("and the recipient agrees to take it");
  expect(
    composeOutboundTask("Apologize for a dropped connection.", {
      systemInitialAck: true,
    }),
  ).toContain("先ほどは電話が切れて失礼しました。");
});

it.each([
  "メールをお送りすることができなくて申し訳ございません。",
  "I cannot send an email.",
  "Non possiamo inviare una conferma via email.",
])(
  "keeps a recognized address block private after a recipient declines email",
  async (text) => {
    const f = await fixture(
      "If they agree to send a confirmation, use abc@demo.test.",
    );
    await f.recipient("もしもし。");
    await f.recipient(text);
    await f.generate("private", "エー・ビー・シー、ここまでよろしいですか。");
    expect(f.b.responses.get("private").blockReason).toBe("dictation_declined");
    expect(f.frames()).toHaveLength(0);
  },
);
it("recognizes the separate Nova final before the politeness suffix and keeps the original deadline", async () => {
  const f = await fixture();
  await f.recipient("もしもし。");
  await f.recipient("少々お待ち");
  const deadline = f.b.controller.hold?.deadline;
  expect(deadline).toBe(f.now() + 90000);
  f.advance(950);
  await f.recipient("ください。");
  await f.b.checkDialogue();
  expect(f.b.controller.hold?.deadline).toBe(deadline);
  expect(classifyRecipientTurn("ください。").kind).not.toBe("hold_request");
  expect(
    classifyRecipientTurn("「少々お待ち」と書いてあります。").kind,
  ).not.toBe("hold_request");
  expect(classifyRecipientTurn("少々お待ちのようでした。").kind).not.toBe(
    "hold_request",
  );
});

it("discards a Nova interim without treating it as a reply, only after five seconds of verified quiet media", async () => {
  const f = await fixture();
  const { b } = f;
  await f.recipient("もしもし。");
  f.advance(800);
  await f.generate("ask", "在庫はありますか。");
  expect(b.marks.acknowledge(b.marks.byResponse.get("ask"))).toBe(true);
  const prior = messages(f);
  b.recipientAudioEpoch = 1;
  b.activity.lastVoice = f.now();
  b.continuousMediaSince = f.now();
  b.turns.accept({ is_final: false, speech_final: false, transcript: "仮" });
  expect(b.turnOpen).toBe(true);
  f.advance(4999);
  b.lastMediaAt = f.now();
  await b.checkDialogue();
  expect(b.turnOpen).toBe(true);
  f.advance(1001);
  await b.checkDialogue(); // no fresh carrier media
  expect(b.turnOpen).toBe(true);
  b.lastMediaAt = f.now();
  b.activity.active = true;
  await b.checkDialogue(); // acoustic speech still active
  expect(b.turnOpen).toBe(true);
  b.activity.active = false;
  await b.checkDialogue();
  expect(b.turnOpen).toBe(false);
  expect(b.context.discarded_quiet_interims).toBe(1);
  expect(b.context.latest_task_request.recipient_answer_at).toBeNull();
  expect(messages(f)).toBe(prior);
  b.turns.accept({
    is_final: true,
    speech_final: true,
    transcript: "在庫はありません。",
  });
  expect(messages(f)).toBe(prior + 1); // a delayed real final is still delivered
  expect(b.context.latest_task_request.recipient_answer_at).toBe(f.now());
});
it.each([
  ["Dictate abc@demo.test if the recipient accepts.", "はい。"],
  [
    "Do not disclose my email address abc@demo.test.",
    "メールアドレスを教えてください。",
  ],
  [
    "Non comunicare l’indirizzo email abc@demo.test.",
    "メールアドレスを教えてください。",
  ],
])(
  "keeps spelling private until both the task and the human exchange permit it",
  async (task, answer) => {
    const f = await fixture(task);
    await f.recipient("もしもし。");
    await f.recipient(answer);
    await f.generate("private", "エー・ビー・シー、ここまでよろしいですか。");
    expect(f.frames()).toHaveLength(0);
    expect(f.b.responses.get("private").blockReason).toBe(
      "dictation_not_authorized",
    );
  },
);
