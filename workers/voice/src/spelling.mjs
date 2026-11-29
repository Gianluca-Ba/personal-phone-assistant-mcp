// Display a spelling aid inside the private model instructions. Appearance
// in a task never grants permission to disclose the address or its parts.
const kana =
  "エー ビー シー ディー イー エフ ジー エイチ アイ ジェー ケー エル エム エヌ オー ピー キュー アール エス ティー ユー ブイ ダブリュー エックス ワイ ゼット".split(
    " ",
  );
const punctuation = {
  ".": "ドット",
  "@": "アットマーク",
  "-": "ハイフン",
  _: "アンダースコア",
  "+": "プラス",
};
export function spellingGroups(task) {
  // Tokenize whole addresses first. Never offer a truncated or lower-cased
  // spelling for an address containing unsupported or significant characters.
  const candidates = [
    ...new Set(
      (
        task.match(
          /[^\s<>()\[\]{},;:"「」、。]+@[^\s<>()\[\]{},;:"「」、。]+/gu,
        ) ?? []
      ).map((x) => x.replace(/[.!?]+$/, "")),
    ),
  ];
  if (candidates.length !== 1) return [];
  const address = candidates[0];
  if (
    address.length > 96 ||
    !/^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(
      address,
    )
  )
    return [];
  return address
    .match(/[a-z0-9]{1,3}|[.@_+-]/g)
    .map(
      (group) =>
        punctuation[group] ??
        Array.from(group, (ch) => kana[ch.charCodeAt(0) - 97] ?? ch).join("・"),
    );
}
export const spellingInstructions = (groups) =>
  groups.length
    ? "\nPrivate spelling aid. Use only if the owner authorizes giving this address and the recipient agrees to take it. If they decline, stop. Speak a single group per turn, optionally followed by ここまでよろしいですか。 Wait for a reply before continuing. On correction repeat only the disputed group. Ask the recipient to read back the entire address at the end. Do not speak this list at once: " +
      JSON.stringify(groups) +
      "."
    : "";
export function inspectSpellingGroup(text, groups) {
  if (!groups.length) return null;
  if (/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(text.normalize("NFKC")))
    return "dictation_multiple_groups";
  const part = text
    .trim()
    .replace(/[。?？]$/, "")
    .replace(/[、,]?ここまでよろしいですか$/, "");
  if (groups.includes(part)) return "single_group";
  // A provider may concatenate groups despite the private instructions.
  // Handle only explicit spelling, never reinterpret ordinary speech as data.
  const symbols = part.split(/[・、,\s]+/);
  if (
    symbols.length > 1 &&
    symbols.every(
      (s) =>
        kana.includes(s) ||
        Object.values(punctuation).includes(s) ||
        /^[0-9]$/.test(s),
    )
  )
    return symbols.length > 3
      ? "dictation_multiple_groups"
      : "dictation_unmatched_group";
  return null;
}

// Classify only an explicit statement about email. An absent transcription
// or an acknowledgement cannot establish email acceptance or delivery.
export const declinesEmail = (text) =>
  /(?:メール|電子メール)(?:[をはでの\s]|での(?:送信|確認))*?(?:お?送りする|送る|お?送り|送信)(?:こと)?(?:が|は)?(?:できません|できない|できなくて)|メール(?:での|の)?(?:対応|送信)は(?:できません|できない)|(?:cannot|can’t|can't) (?:send|provide) (?:an? |the )?(?:e-?mail|confirmation by e-?mail)|non (?:possiamo|posso) inviare (?:una |un[’'])?(?:e-?mail|conferma via e-?mail)/i.test(
    text,
  ) && !/[「」『』“”"?？]/.test(text);

// Only committed human dialogue can open the spelling aid. A bare yes can
// refer to another question, including availability or a reservation.
export function requestsEmail(text) {
  const turn = text.normalize("NFKC").trim();
  if (
    /[「」『』“”"]|(?:できません|送れません|not |cannot|non posso|non possiamo)/i.test(
      turn,
    )
  )
    return false;
  return (
    /(?:^|[。.!！]\s*)(?:(?:はい|それでは)[、, ]*)?(?:(?:送付先の|お客様の)?メールアドレスを(?:教えて|お知らせ|お伝え)(?:ください|いただけますか)|(?:確認の)?メール(?:を|で)(?:お送りします|お送りできます))\s*[。.?？!！]?$/u.test(
      turn,
    ) ||
    /(?:^|[.!?]\s+)(?:please (?:give|tell) (?:me|us) your email address|what(?: is|'s) your email address|mi (?:dica|indichi) il suo indirizzo email)\s*[.?!]?$/i.test(
      turn,
    )
  );
}
export const forbidsEmailDisclosure = (task) =>
  /(?:do not|don't|never) (?:dictate|give|share|disclose)(?: the| my| any| an?)?(?: e-?mail| address)|non (?:comunicare|fornire|dettare)(?: (?:l.indirizzo|la|l.))?\s*e-?mail|メールアドレス(?:は|を)(?:伝えない|教えない|言わない|開示しない)/i.test(
    task,
  );
