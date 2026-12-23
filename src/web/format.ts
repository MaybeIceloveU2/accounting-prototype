import type { Decimal } from "decimal.js";
import { formatMoney } from "../money.ts";

const thai = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("th-TH-u-ca-buddhist", { ...options, timeZone: "UTC" });
const monthFormat = thai({ month: "long", year: "numeric" });
const dateFormat = thai({ day: "numeric", month: "short", year: "numeric" });
const groups = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2 });

/** `month` is YYYY-MM. */
export const thaiMonth = (month: string) => monthFormat.format(new Date(`${month}-01`));
export const thaiDate = (date: string) => dateFormat.format(new Date(date));

/** Adds commas. Given text, Intl keeps every digit and never makes a floating point number. */
export const showMoney = (value: Decimal) => groups.format(formatMoney(value) as `${number}`);
