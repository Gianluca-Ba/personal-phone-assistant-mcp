const offerId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

function validLabel(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 120 &&
    value.trim() === value &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)
  );
}

// This is a trusted, synthetic fixture. Provider arguments never carry offers.
export function snapshotBookingOffer(offer, now) {
  if (
    !offer ||
    typeof offer.id !== "string" ||
    !offerId.test(offer.id) ||
    !validLabel(offer.merchant) ||
    !validLabel(offer.service) ||
    typeof offer.startsAt !== "string" ||
    offer.currency !== "JPY" ||
    !Number.isSafeInteger(offer.totalMinor) ||
    !(offer.payment === "none"
      ? offer.totalMinor === 0
      : offer.payment === "checkout" && offer.totalMinor > 0)
  )
    return null;
  const timestamp = Date.parse(offer.startsAt);
  if (!Number.isFinite(timestamp) || timestamp <= now) return null;
  const startsAt = new Date(timestamp).toISOString();
  const { id, merchant, service, totalMinor, currency, payment } = offer;
  return Object.freeze({
    id,
    merchant,
    service,
    startsAt,
    totalMinor,
    currency,
    payment,
  });
}

const bookingActions = Object.freeze({
  accept_booking: {
    payment: "none",
    reason: "OWNER_APPROVED_SYNTHETIC_BOOKING",
    instruction:
      "In this simulation, ask to book only the exact offered service and time, free of charge. Leave the booking unresolved unless the simulated recipient explicitly confirms the same terms. If any term changes, ask for clarification. Do not provide payment or personal data.",
  },
  request_checkout: {
    payment: "checkout",
    reason: "OWNER_REQUESTED_SYNTHETIC_CHECKOUT",
    instruction:
      "In this simulation, ask whether the merchant can offer an official secure checkout for those terms. Leave the booking unresolved. Do not accept a charge or commitment, disclose payment data, invent a link, or claim checkout or booking was completed.",
  },
});

export function isBookingDecision(choice) {
  return Object.hasOwn(bookingActions, choice);
}

// Recognize common card formats as a guardrail for this demo's custom field.
export function looksLikePaymentData(text) {
  const normalized = text.normalize("NFKC");
  if (
    /\b(?:cvv2?|cvc2?|cid|pin|security code|codice di sicurezza)\s*(?:is|è|=|:)?\s*\d{3,8}\b/iu.test(
      normalized,
    )
  )
    return true;
  const candidates = normalized.matchAll(
    /(?<!\d)\d(?:[\p{Zs}.-]*\d){12,18}(?!\d)/gu,
  );
  for (const [candidate] of candidates) {
    const digits = candidate.replace(/\D/g, "");
    if (/^(\d)\1*$/.test(digits)) continue;
    let checksum = 0;
    for (let i = digits.length - 1; i >= 0; i--) {
      let digit = Number(digits[i]);
      if ((digits.length - i) % 2 === 0) {
        digit *= 2;
        if (digit > 9) digit -= 9;
      }
      checksum += digit;
    }
    if (checksum % 10 === 0) return true;
  }
  return false;
}

export function bookingDecision(choice, displayed, current, id, now) {
  const action = bookingActions[choice];
  const offer = snapshotBookingOffer(current, now);
  if (
    !action ||
    !displayed ||
    id !== displayed.id ||
    action.payment !== displayed.payment ||
    !offer ||
    Object.keys(displayed).some((field) => offer[field] !== displayed[field])
  )
    return null;
  return {
    ok: true,
    reason: action.reason,
    instruction: action.instruction,
    bookingOffer: displayed,
  };
}
