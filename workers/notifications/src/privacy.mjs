const omitted = "[dato riservato omesso]";
const excerpt =
  /\s*(?:Estratto della risposta originale dell[’']interlocutore|Traduzione inglese dell[’']estratto)\s*:[\s\S]*$/iu;
const sensitiveLabel =
  /\b(?:password|passphrase|api[- _]?key|bearer|authorization token|access token|refresh token|codice (?:otp|pin|di sicurezza)|otp|cvv2?|cvc2?|numero (?:della )?carta|carta di credito|credit card number)\b|パスワード|暗証番号|認証コード|カード番号/iu;
const emailAddress = /[^\s<>(),;:\/]+@(?:[\p{L}\d-]+\.)+[\p{L}\d-]+/gu;
const website = /(?:https?:\/\/|www\.)[^\s<>"«»]+/giu;
const credential =
  /\b(?:sk-(?:proj-)?[a-z\d_-]{16,}|gh[pousr]_[a-z\d]{16,}|KEY\d{2}[a-z\d_-]{16,})\b/giu;
const numbers = /(?<![\w+])\+?\d(?:[\d ().\-]*\d)?(?!\w)/gu;

export function minimizeCallReport(value, limit) {
  if (typeof value !== "string") return "";
  const visible = value
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Cc}]/gu, (character) =>
      character === "\n" ? "\n" : " ",
    )
    .replace(excerpt, "")
    .split(/(?<=[.!?。！？])\s+|\n+/u)
    .map((part) => (sensitiveLabel.test(part) ? omitted : part))
    .join(" ")
    .replace(emailAddress, omitted)
    .replace(website, omitted)
    .replace(credential, omitted)
    .replace(numbers, (part) => {
      const digits = part.replace(/\D/g, "");
      const phone =
        /^[+0]/.test(part) && digits.length >= 9 && digits.length <= 15;
      return phone || digits.length >= 13 ? omitted : part;
    })
    .replace(/\s+/gu, " ")
    .trim();
  const characters = Array.from(visible);
  return characters.length > limit
    ? characters
        .slice(0, limit - 1)
        .join("")
        .trimEnd() + "…"
    : visible;
}
