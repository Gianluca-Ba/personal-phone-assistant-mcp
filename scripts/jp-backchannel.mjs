// Narrow listening-signal recognition, not authorization or task completion.
// Context belongs to the caller: the same はい after a question is an answer.
export const normalizeJapaneseTurn = (text) =>
  String(text ?? "")
    .normalize("NFKC")
    .replace(/\u200b/g, "")
    .trim();

export const isBackchannel = (text) =>
  /^(?:uh[- ]?huh|mm[- ]?hmm|capisco)[.,!\s]*$/i.test(
    normalizeJapaneseTurn(text),
  ) ||
  /^(?:あ[、,\s]+)?(?:(?:はい|はーい|ええ|ええー|うん|そうですね|なるほど)[。、,!！\s]*){1,3}$/.test(
    normalizeJapaneseTurn(text),
  );

// Only useful inside an already requested system farewell. A whole final
// courtesy is not a new task or consent. Unknown wording, questions, quotes
// and added details must go through the normal interruption path instead.
export const isClosingAcknowledgement = (text) => {
  const value = normalizeJapaneseTurn(text);
  return (
    value.length <= 160 &&
    /^(?:(?:はい|ええ|どうも|それでは|では|こちらこそ|恐れ入ります|恐縮です|承知しました|かしこまりました|ありがとうございます|ありがとうございました|お世話になりました|よろしくお願いします|よろしくお願いいたします|失礼します|失礼いたします|失礼致します|失礼いします|さようなら|さよなら|お電話ありがとうございました|(?:お申し込み|ご利用)(?:される際は|の際は|を)お待ちしております)[。、,!！\s]*)+$/.test(
      value,
    )
  );
};

// Starting a server farewell requires more than a courtesy or thanks alone.
// Check the full turn so a goodbye followed by a question cannot close it.
export const isRecipientFarewell = (text) =>
  isClosingAcknowledgement(text) &&
  /失礼(?:いた|致|い)?します|さよ(?:う)?なら|お電話ありがとうございました/.test(
    normalizeJapaneseTurn(text),
  );

// Explicit conversational cues only. These do not authorize any action.
const holdRequest =
  /(?:少々|少し|しばらく|ちょっと|そのまま|このまま|一旦)?(?:お待ち(?:ください|下さい|いただ|頂|願)|待って(?:ください|下さい|いただ|頂)|待ちください)|保留(?:に|で|と)/;
// Complete conversational requests. A quoted instruction, negation or an
// invitation to visit a waiting room must not start a telephone hold.
const spokenHold =
  /^(?:(?:please (?:hold(?: the line)?|wait)(?: (?:a moment|while (?:I|we) (?:check|transfer you)))?|one moment(?: please)?|let me check|(?:attenda|aspetti)(?: un (?:momento|attimo))?(?: in linea)?|un (?:momento|attimo)(?: che (?:controllo|verifico))?|resti in linea)(?:,? (?:please|per favore|grazie))?)[.,!\s]*$/i;
const holdNegation =
  /待(?:た|つ|って|ち)[^。！？]{0,30}(?:必要は(?:ありま|ございま)せん|必要(?:が|は)ない|不要|なくて(?:も|結構)|(?:いただか|頂か)なくて)/;
const holdReturn =
  /お待たせ(?:しました|いたしました|致しました)|お待ち(?:どうさま|どおさま)|確認(?:できました|が取れました)|もしもし|お電話ありがとうございます(?:[。.!！、,\s]|$)|(?:Apple|アップル)(?:Store|ストア)?[、,\s]*(?:川崎|カワサキ|kawasaki|銀座|ギンザ|ginza|丸の内|マルノウチ|marunouchi|渋谷|シブヤ|shibuya|表参道|オモテサンドウ|omotesando)(?:店|ストア)?(?:店舗案内)?(?:[、,\s]|の.{1,12})?(?:です|でございます)|thank you for (?:holding|waiting)|^grazie per (?:l[’']attesa|aver atteso)(?:[.,!\s]|$)/i;
// A direct first-person checking commitment commonly precedes a silent hold.
// Require the affirmative commitment at the end, never a question or a quote.
const verificationPause =
  /確認(?:いたします|致します|します|(?:を)?して(?:まいります|参ります|きます)|(?:を)?させて(?:いただきます|頂きます)|を取って(?:まいります|参ります))[。.!！\s]*$/;
export const isRoutingHold = (text) => {
  const value = normalizeJapaneseTurn(text);
  if (/[「」『』“”"?？]/.test(value)) return false;
  const declarations = [
    ...value.matchAll(
      /(?:おつなぎ|お繋ぎ|転送)(?:いたしております|しております|しています|いたします|します)(?:[。、.!！\s]|ので|$)/g,
    ),
  ];
  const latest = declarations.at(-1);
  if (!latest) return false;
  // A final STT turn can contain the old recording followed by the live staff
  // greeting. Honor cue order instead of keeping the historical hold forever.
  const after = value.slice(latest.index + latest[0].length);
  const returned = [...after.matchAll(new RegExp(holdReturn.source, "ig"))].at(
    -1,
  );
  if (returned) {
    const remaining = after.slice(returned.index + returned[0].length);
    if (!holdRequest.test(remaining) && !verificationPause.test(remaining))
      return false;
  }
  return true;
};
export const isHoldRequest = (text) => {
  const value = normalizeJapaneseTurn(text);
  if (/[「」『』“”"]/.test(value) || holdNegation.test(value)) return false;
  const implicit = verificationPause.test(value);
  // Announcements often contain a courtesy followed by a renewed hold cue.
  const lastSentence =
    value
      .split(/[.!?。！？]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .at(-1) ?? "";
  // Observed Nova finals can lose the last い or corrupt くださいませ.
  // The recognition-only audio probe also segmented 少々お待ち | ください
  // into separate final turns. Only the whole direct imperative is accepted;
  // the isolated suffix ください is never a hold on its own.
  const incompleteWait =
    /(?:お待ち|待って)くださ[。、.!！\s]*$|^(?:はい[、,\s]*)?(?:少々|少し|しばらく)[、,\s]*お待ち(?:くいませ|くだい(?:ませ)?)?[。、.!！\s]*$/.test(
      value,
    );
  return (
    holdRequest.test(value) ||
    spokenHold.test(lastSentence) ||
    implicit ||
    incompleteWait ||
    isRoutingHold(value)
  );
};
export const isHoldReturn = (text) => {
  const value = normalizeJapaneseTurn(text);
  return !/[「」『』“”"]/.test(value) && holdReturn.test(value);
};
const ongoingWaitApology =
  /^(?:(?:大変|長らく|長時間)[、,\s]*)?お待たせ(?:しております|しています|して(?:しまい)?(?:申し訳(?:ございません|ありません)|すみません))(?:[。.!！\s]*(?:大変)?申し訳(?:ございません|ありません))?[。.!！\s]*$/;
export const isHoldFiller = (text) =>
  ongoingWaitApology.test(normalizeJapaneseTurn(text)) ||
  /^(?:\[(?:music|hold music|silence|long silence|音楽|保留音|無音)\]|\((?:music|hold music|silence|long silence|音楽|保留音|無音)\)|音楽|保留音|無音)[。、.\s]*$/i.test(
    normalizeJapaneseTurn(text),
  );
