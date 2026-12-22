import { expect, test } from "vitest";
import { formatMoney, parseMoney, roundMoney } from "./money.ts";

test.each(["0", "0.01", "10700", "-5.5", "9999999999999999.99"])("parses %s exactly", (value) => {
  expect(parseMoney(value).equals(value)).toBe(true);
});

test.each(["99.999", "1e3", "NaN", "Infinity", "", " 1", "1,000", "0x10", "10000000000000000"])(
  "refuses to parse %j",
  (value) => {
    expect(() => parseMoney(value)).toThrow("Invalid money");
  },
);

test("refuses a number, even from untyped input", () => {
  expect(() => parseMoney(0.1 as unknown as string)).toThrow("Invalid money");
});

test.each([
  ["0.125", "0.13"],
  ["0.135", "0.14"],
  ["0.124999", "0.12"],
  ["-0.125", "-0.13"],
])("rounds %s to %s", (value, expected) => {
  expect(formatMoney(roundMoney(parseMoney("1").times(value)))).toBe(expected);
});

test("G8: VAT 7% of 333.33 is 23.33", () => {
  expect(formatMoney(roundMoney(parseMoney("333.33").times("0.07")))).toBe("23.33");
});

test("multiplies the largest amount without losing digits", () => {
  expect(parseMoney("9999999999999999.99").times("99999.99").toFixed()).toBe("999999899999999999000.0001");
});

test("formats with two decimals and no negative zero", () => {
  expect(formatMoney(parseMoney("10700"))).toBe("10700.00");
  expect(formatMoney(parseMoney("0").negated())).toBe("0.00");
});

test("refuses to format an amount that was not rounded", () => {
  expect(() => formatMoney(parseMoney("333.33").times("0.07"))).toThrow("not rounded");
});
