// The panel reads these staged exchanges, never an unverified model summary.
const tokyoTime = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  hourCycle: "h23",
  hour: "numeric",
  minute: "numeric",
});

function recipient(summary) {
  return { speaker: "interlocutore", summary };
}

export function demoConversation(scenario, offer) {
  if (offer) {
    const parts = tokyoTime.formatToParts(new Date(offer.startsAt));
    const hours = Number(parts.find(({ type }) => type === "hour").value);
    const minutes = Number(parts.find(({ type }) => type === "minute").value);
    const slot = `${hours}時${minutes ? `${minutes}分` : ""}`;
    const price = new Intl.NumberFormat("it-IT", {
      useGrouping: "always",
    }).format(offer.totalMinor);
    const free = offer.payment === "none";
    return {
      summary: {
        goal: `Valutare una prenotazione di prova presso ${offer.merchant}.`,
        exchanges: [
          recipient(
            free
              ? "Lo studio ha proposto un orario disponibile e ha indicato che la prenotazione è gratuita."
              : `Lo studio ha proposto un orario disponibile al costo di ¥${price}, da pagare in anticipo.`,
          ),
        ],
        pending: free
          ? "Decisione del proprietario e conferma finale dello studio."
          : "Modalità ufficiale di pagamento e conferma finale dello studio.",
      },
      utterance: free
        ? `${slot}でしたら空いています。ご予約は無料です。`
        : `${slot}でしたら空いています。料金は${offer.totalMinor}円で、事前のお支払いが必要です。`,
    };
  }

  const followUp = scenario === "follow_up";
  const quoted = recipient(
    "L’interlocutore ha indicato un costo base di ¥2.000 e ha segnalato un possibile supplemento.",
  );
  return {
    summary: {
      goal: "Verificare il costo totale del servizio di prova.",
      exchanges: followUp
        ? [
            quoted,
            {
              speaker: "proprietario",
              summary: "Hai risposto alla prima richiesta.",
            },
            recipient(
              "L’interlocutore ha spiegato che il supplemento dipende dal servizio richiesto. Il totale è ancora da stabilire.",
            ),
          ]
        : [quoted],
      pending: followUp
        ? "A quali servizi si applica il supplemento, quanto costa e come ottenere il totale."
        : "Importo del supplemento e costo totale.",
    },
    utterance: followUp
      ? "追加料金はご利用内容によって変わります。今の段階では合計は分かりません。"
      : "基本料金は二千円です。ご利用内容によっては追加料金がかかります。",
  };
}
