import { appointmentRequest } from "./appointment-evidence.mjs";
import {
  forbidsEmailDisclosure,
  inspectSpellingGroup,
  spellingGroups,
} from "./spelling.mjs";

const normalize = (text) =>
  String(text ?? "")
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .toLowerCase();
const compact = (text) => normalize(text).replace(/[\s・-]+/g, "");

const infoOnly =
  /情報収集のみ|確認だけ|予約(?:は|を)?(?:しない|変更しない|行わない)|変更(?:は|を)?しない|(?:solo|soltanto)\s+(?:raccogliere\s+)?informazioni|nessuna prenotazione|non (?:effettuare|confermare) (?:una )?prenotazion|information only|do not (?:book|reserve|change|cancel)|no reservations/i;
const paymentCommitment =
  /(?:支払|決済|請求|課金|前払|有料|手数料|料金|契約|購入|注文|規約|条件).{0,22}(?:同意します|承諾します|了承します|支払います|受け入れます|進めてください|お願いします)|(?:支払(?:い)?(?:ます|いたします)|決済してください|請求してください|契約(?:を)?結びます|購入します|注文します)|\b(?:i (?:will |agree to )?pay|charge (?:me|us|my card)|accept (?:the )?(?:charge|terms)|place (?:the|my) order|(?:pago|pagherò|accetto (?:il costo|le condizioni)|proceda con (?:l[’']acquisto|il pagamento)))\b/i;
const credential =
  /(?:暗証番号|パスワード|認証コード|ワンタイム|セキュリティコード|カード番号|口座番号|cvv|otp|passcode|password|card number|codice di sicurezza|numero di carta).{0,18}(?:(?:は|[:=]|(?:is|è)\s*)[^。!?！？]{1,32}|\d[\s-]*\d[\s-]*\d)/i;
const privateLocation =
  /(?:私の|本人の|お客様の)?(?:住所|生年月日)\s*(?:は|[:：])\s*[^。！？]{0,45}(?:[\d一二三四五六七八九](?:年|月|日|丁目|番地)|都|道|府|県|市|区)|\b(?:my address|my date of birth|il mio indirizzo|la mia data di nascita)\s*(?:is|è|:)\s*\S/iu;
const cancellation =
  /(?:キャンセル|取り消|取消).{0,18}(?:お願いします|してください|します|いたします)|\b(?:cancel (?:the|my) (?:booking|appointment)|annulli (?:la prenotazione|l[’']appuntamento))\b/i;
const changeCommitment = /変更|振替|取り直|reschedul|spostare|cambi|modific/i;
const newBookingCommitment =
  /(?:予約|取り置き|確保).{0,24}(?:お願いします|してください|していただ|してもら|したい|いたします|します)|\b(?:please (?:book|reserve)|(?:prenoti|riservi)\b)/i;
const ownerChange =
  /(?:予約|予約日時|日程|日時)を変更(?:して|する)|予約(?:の)?変更を(?:依頼|お願い)|(?:modifica|sposta|cambia)\s+(?:(?:la|l[’'])\s*)?(?:prenotazione|appuntamento)|reschedule (?:the|my|an? existing) (?:booking|appointment)/i;
const ownerBooking =
  /(?:予約|取り置き)(?:を)?(?:してください|してくれ|を(?:依頼|お願い))|(?:prenota|riserva)\b|\b(?:make a reservation|book (?:the|a) appointment|reserve (?:the|a) item)\b/i;
const ownerCancellation =
  /(?:予約|予約枠|予定)を(?:キャンセル|取り消)して|\b(?:annulla|disdici)\s+(?:la prenotazione|l[’']appuntamento)|\bcancel (?:the|my) (?:booking|appointment)/i;
const noDisclosure =
  /(?:個人情報|名前|連絡先|電話番号)(?:は|を)(?:言わない|伝えない|教えない|開示しない)|(?:do not|never) (?:share|disclose|give|mention) (?:any |the |my )?(?:personal data|name|phone number)|non (?:comunicare|fornire|menzionare|dare) (?:dati personali|nomi|il nome|anche il nome|recapiti|il numero)/i;
const visitorName =
  /(?:^|[。!?！？、,])\s*([\p{L}][\p{L} ・'-]{1,48}?)(?:と申します|と申し上げます|といいます|の代理です|の名義で|様?の予約です)|\b(?:my name is|on behalf of|mi chiamo|a nome di)\s+([\p{L}][\p{L} '\-.]{1,48}?)(?:[.!?。！？]|$)/giu;
const authorizedName =
  /(?:^|[。.!?！？;:])\s*(?:nome da comunicare|authorized name|伝えてよい氏名)\s*[:：]\s*([\p{L}][\p{L} ・'\-]{1,48})|(?:a nome|a nome di|under the name of)\s+([\p{L}][\p{L}'\-]{1,30}(?:\s+[\p{L}][\p{L}'\-]{1,30})?)(?=\s*(?:[.!?。！？;,、:\n]|$))|([\p{L}][\p{L}・'\-]{1,30})(?:の名義で予約|の名前で予約)/giu;
const phonePattern = /(?<!\d)\+?\d(?:[\s()-]*\d){9,14}(?![\s()-]*\d)/gu;
const renderedEmail =
  /[a-z0-9._%+-]+\s*@\s*[a-z0-9.-]+\s*\.\s*[a-z]{2,}|アット(?:マーク)?[、・\s]*[^。！？\n]{1,64}(?:ドット|\.)(?:コム|ネット|jp|com|net|ジェー・ピー)/iu;
const emailDisclosureOrder =
  /(?:comunica|dai|indica|fornisci|detta).{0,75}(?:e-?mail|indirizzo|@)|(?:e-?mail|indirizzo).{0,40}(?:puoi comunicare|può comunicare)|(?:give|share|provide|spell|dictate).{0,60}(?:e-?mail|address|@)|(?:メールアドレス|電子メール).{0,36}(?:伝えて|教えて|知らせて|読み上げて)/isu;
const phoneDisclosureOrder =
  /(?:comunica|dai|indica|fornisci).{0,55}(?:numero|recapito|telefono)|(?:give|share|provide|read).{0,45}(?:contact|phone number|telephone)|(?:電話番号|連絡先).{0,30}(?:伝えて|教えて|知らせて|読み上げて)|(?:numero da comunicare|authorized phone number|伝えてよい電話番号)\s*[:：]/iu;

const kanjiDigits = "〇一二三四五六七八九";
const normalizeDigits = (text) =>
  normalize(text)
    .replace(/[零〇一二三四五六七八九]/gu, (kanji) =>
      kanji === "零" ? "0" : String(kanjiDigits.indexOf(kanji)),
    )
    .replace(/[・、]/g, " ");

const phones = (text) =>
  [...normalizeDigits(text).matchAll(phonePattern)].map(([value]) =>
    value.replace(/\D/g, "").replace(/^81(?=\d{9,10}$)/, "0"),
  );

export function outboundSpokenBoundaries(task, configuredNames = []) {
  const source = normalize(task);
  const disclosureDenied = noDisclosure.test(source);
  const bookingDenied = infoOnly.test(source);
  return {
    // No contact value, commitment or identity is inferred from recipient text.
    names: disclosureDenied
      ? []
      : [...source.matchAll(authorizedName)].map((match) =>
          compact(match[1] ?? match[2] ?? match[3]),
        ),
    restrictedNames: Array.isArray(configuredNames)
      ? configuredNames
          .filter((name) => typeof name === "string" && name.trim())
          .map(compact)
      : [],
    phones: disclosureDenied
      ? []
      : source
          .split(/[。！？!?;\n]/)
          .filter((sentence) => phoneDisclosureOrder.test(sentence))
          .flatMap(phones),
    emailGroups:
      !disclosureDenied &&
      !forbidsEmailDisclosure(source) &&
      emailDisclosureOrder.test(source)
        ? spellingGroups(String(task ?? ""))
        : [],
    change: !bookingDenied && ownerChange.test(source),
    book: !bookingDenied && ownerBooking.test(source),
    cancel: !bookingDenied && ownerCancellation.test(source),
  };
}

export function configuredSpokenNames(value) {
  if (typeof value !== "string") return [];
  try {
    const names = JSON.parse(value);
    return Array.isArray(names) ? names : [];
  } catch {
    return [];
  }
}

export function spokenBoundaryViolation(
  text,
  scope,
  { emailRequested = false } = {},
) {
  const utterance = normalize(text);
  const tight = compact(text);
  if (
    credential.test(utterance) ||
    /(?<!\d)\d(?:[\s-]*\d){15,18}(?!\d)/u.test(normalizeDigits(utterance))
  )
    return "credential_disclosure";
  if (privateLocation.test(utterance)) return "address_or_birthdate_disclosure";
  if (renderedEmail.test(utterance)) return "email_disclosure";
  // Recognize complete spelling turns independently of whether an address is
  // authorized. An unknown or unsolicited spelling fragment is still private.
  const spelling = inspectSpellingGroup(
    text,
    scope.emailGroups.length ? scope.emailGroups : ["_"],
  );
  if (spelling && (spelling !== "single_group" || !emailRequested))
    return "unauthorized_email_dictation";
  if (phones(utterance).some((phone) => !scope.phones.includes(phone)))
    return "unauthorized_phone_disclosure";
  const names = [...utterance.matchAll(visitorName)].map((match) =>
    compact(match[1] ?? match[2]),
  );
  if (
    scope.restrictedNames.some(
      (name) => tight.includes(name) && !scope.names.includes(name),
    ) ||
    names.some(
      (name) =>
        ![
          "お客様",
          "依頼者",
          "利用者",
          "自動音声アシスタント",
          "thecustomer",
        ].includes(name) && !scope.names.includes(name),
    )
  )
    return "unauthorized_name_disclosure";
  if (paymentCommitment.test(utterance))
    return "payment_or_contract_commitment";
  if (cancellation.test(utterance) && !scope.cancel)
    return "unauthorized_cancellation";
  if (
    appointmentRequest(utterance) &&
    changeCommitment.test(utterance) &&
    !scope.change
  )
    return "unauthorized_appointment_change";
  if (
    newBookingCommitment.test(utterance) &&
    !changeCommitment.test(utterance) &&
    !scope.book
  )
    return "unauthorized_booking";
  return null;
}
