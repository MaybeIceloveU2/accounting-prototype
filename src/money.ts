import { Decimal } from "decimal.js";

// The default precision of 20 digits is too small to multiply a NUMERIC(18,2) by a rate exactly.
const MoneyDecimal = Decimal.clone({ precision: 40 });

const NUMERIC_18_2 = /^-?\d{1,16}(\.\d{1,2})?$/;

export function parseMoney(value: string): Decimal {
  if (typeof value !== "string" || !NUMERIC_18_2.test(value)) {
    throw new Error(`Invalid money: ${JSON.stringify(value)}`);
  }
  return new MoneyDecimal(value);
}

/** The only place where money is rounded: half up, away from zero. */
export function roundMoney(value: Decimal): Decimal {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

export function formatMoney(value: Decimal): string {
  if (value.decimalPlaces() > 2) throw new Error(`Money is not rounded: ${value.toFixed()}`);
  return value.toFixed(2);
}
