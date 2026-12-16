const SENTIMENT_LABELS = ["positive", "neutral", "negative"];

export function isCanonicalSentiment(value) {
  return SENTIMENT_LABELS.includes(value);
}

export function summarizeSentiments(reviews) {
  const counts = { positive: 0, neutral: 0, negative: 0 };
  for (const review of reviews) {
    if (isCanonicalSentiment(review?.sentiment)) {
      counts[review.sentiment] += 1;
    }
  }

  const analyzedTotal = SENTIMENT_LABELS.reduce((sum, label) => sum + counts[label], 0);
  const percentages = Object.fromEntries(
    SENTIMENT_LABELS.map((label) => [
      label,
      analyzedTotal ? Math.round((counts[label] / analyzedTotal) * 100) : 0,
    ]),
  );

  return { counts, analyzedTotal, percentages };
}
