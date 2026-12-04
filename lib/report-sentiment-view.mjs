/** Render the persisted Insight snapshot without consulting current Review data. */
export function reportSentimentSnapshotLabel(available, score) {
  if (available === false) return "Sentiment tidak tersedia";
  if (available !== true) return "Status sentiment belum diketahui";
  if (typeof score !== "number" || !Number.isFinite(score)) {
    return "Skor snapshot sentiment tidak tersedia";
  }
  return `Skor sentimen: ${score}`;
}

export function reportSentimentAvailabilityLabel(available) {
  if (available === true) return "Sentiment tersedia";
  if (available === false) return "Sentiment tidak tersedia";
  return "Status sentiment belum diketahui";
}
