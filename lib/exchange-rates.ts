// The mock data's exchange rates: what 1 EUR is in each currency, the European Central
// Bank's euro reference rates of RATES_DATE. Realistic, not current: they're never fetched,
// so the server starts offline and the same seed gives the same rows.

export const RATES_DATE = "2026-12-15";

export const EUR_RATES: Record<string, number> = {
  EUR: 1,
  USD: 1.0733,
  JPY: 173.92,
  CZK: 24.494,
  DKK: 7.4758,
  GBP: 0.83685,
  HUF: 368.45,
  PLN: 4.4655,
  RON: 5.3463,
  SEK: 11.3465,
  CHF: 0.9321,
  ISK: 136.6,
  NOK: 10.845,
  TRY: 55.0071,
  AUD: 1.6661,
  BRL: 6.2064,
  CAD: 1.549,
  CNY: 7.1896,
  HKD: 8.408,
  IDR: 19765.89,
  ILS: 3.6025,
  INR: 98.7385,
  KRW: 1439.89,
  MXN: 21.2325,
  MYR: 4.4864,
  NZD: 2.0054,
  PHP: 68.759,
  SGD: 1.3963,
  THB: 36.46,
  ZAR: 18.8728,
};

// Currencies the ECB publishes no rate for, pegged to the US dollar: what 1 USD is in each.
// As their pegs are (KWD follows a basket, roughly).
export const PEGGED_TO_USD: Record<string, number> = {
  AED: 3.6725,
  BHD: 0.376,
  KWD: 0.307,
  OMR: 0.3845,
  QAR: 3.64,
  SAR: 3.75,
};
