export type WeeklySalesPoint = { date: string; quantity: number };

export function weekStartingMonday(value: string): string;
export function aggregateWeeklySales(sales: readonly WeeklySalesPoint[]): WeeklySalesPoint[];
