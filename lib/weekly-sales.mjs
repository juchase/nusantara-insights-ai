/** Return the Monday date that starts the ISO week containing `value`. */
export function weekStartingMonday(value) {
  const dateText = String(value).slice(0, 10);
  const date = new Date(`${dateText}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime())) {
    throw new TypeError("Tanggal penjualan tidak valid.");
  }
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - daysSinceMonday);
  return date.toISOString().slice(0, 10);
}

/** Aggregate sales into ISO weeks, labeled by each period's Monday. */
export function aggregateWeeklySales(sales) {
  const totals = new Map();
  for (const sale of sales) {
    const monday = weekStartingMonday(sale.date);
    totals.set(monday, (totals.get(monday) ?? 0) + sale.quantity);
  }
  const weeks = [...totals.keys()].sort((a, b) => a.localeCompare(b));
  if (!weeks.length) return [];

  const period = new Date(`${weeks[0]}T00:00:00.000Z`);
  const lastPeriod = weeks[weeks.length - 1];
  const result = [];
  while (period.toISOString().slice(0, 10) <= lastPeriod) {
    const date = period.toISOString().slice(0, 10);
    result.push({ date, quantity: totals.get(date) ?? 0 });
    period.setUTCDate(period.getUTCDate() + 7);
  }
  return result;
}
