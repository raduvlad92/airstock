import type { Database } from '@airstock/db';

// Euro reference rates of the European Central Bank (ADR 0040): profit adds up sales in several
// currencies (Amazon.pl in złoty, Amazon.se in kronor, Amazon.co.uk in pounds) and the cost of
// stock in the shop's currency, so amounts are converted at the rate of the order's day. The ECB
// publishes the rates on working days around 16:00 CET; free, no key.

export const ECB_DAILY_URL = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml';
export const ECB_90_DAYS_URL = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml';

export interface ExchangeRate {
  currency: string;
  /** YYYY-MM-DD */
  onDate: string;
  /** What one euro buys. */
  perEur: string;
}

/** The rates in an ECB reference-rate XML document (daily or history). */
export function parseEcbRates(xml: string): ExchangeRate[] {
  const out: ExchangeRate[] = [];
  const days = xml.split(/<Cube\s+time=/).slice(1);
  for (const day of days) {
    const date = /^["'](\d{4}-\d{2}-\d{2})["']/.exec(day)?.[1];
    if (!date) continue;
    for (const m of day.matchAll(/<Cube\s+currency=["']([A-Z]{3})["']\s+rate=["']([0-9.]+)["']/g)) {
      const rate = Number(m[2]);
      if (Number.isFinite(rate) && rate > 0) {
        out.push({ currency: m[1]!, onDate: date, perEur: m[2]! });
      }
    }
  }
  return out;
}

/**
 * The newest ECB rate day to expect at `now`: today after 16:00 UTC on a weekday (the ECB
 * publishes around 16:00 CET), else the weekday before.
 */
export function expectedRateDate(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (now.getUTCHours() < 16) d.setUTCDate(d.getUTCDate() - 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Reads the ECB rates when newer ones are due (the last 90 days when none are stored yet or
 * they are old, else today's) and stores them. Returns how many were stored, or null when none
 * were due.
 */
export async function refreshExchangeRates(
  db: Database,
  { doFetch = fetch, now = new Date() }: { doFetch?: typeof fetch; now?: Date } = {},
): Promise<number | null> {
  const [latest] = await db.transaction({ shopId: null, userId: null, readOnly: true }, (tx) =>
    tx.query<{ on_date: string | null }>(
      `select max(on_date)::text as on_date from exchange_rates`,
    ),
  );
  if (latest?.on_date && latest.on_date >= expectedRateDate(now)) return null;
  const stale =
    !latest?.on_date ||
    now.getTime() - new Date(`${latest.on_date}T00:00:00Z`).getTime() > 5 * 24 * 60 * 60 * 1000;
  const res = await doFetch(stale ? ECB_90_DAYS_URL : ECB_DAILY_URL, {
    headers: { accept: 'application/xml' },
  });
  if (!res.ok) throw new Error(`The ECB rates returned ${res.status}.`);
  const rates = parseEcbRates(await res.text());
  if (rates.length === 0) return 0;
  const [saved] = await db.transaction({ shopId: null, userId: null }, (tx) =>
    tx.query<{ n: number }>('select save_exchange_rates($1::jsonb) as n', [
      JSON.stringify(
        rates.map((r) => ({ currency: r.currency, on_date: r.onDate, per_eur: r.perEur })),
      ),
    ]),
  );
  return saved?.n ?? 0;
}
