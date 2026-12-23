import { expect, test } from "vitest";
import { parseMoney } from "../src/money";
import { showMoney, thaiDate, thaiMonth } from "../src/web/format";

test.each([
  ["9999999999999999.99", "9,999,999,999,999,999.99"], ["-1234.5", "-1,234.50"], ["0", "0.00"], ["999", "999.00"],
])("shows %s as %s", (value, shown) => expect(showMoney(parseMoney(value))).toBe(shown));

test("does not show a minus before zero", () => expect(showMoney(parseMoney("0").times(-1))).toBe("0.00"));

test("shows Thai months and dates", () => {
  expect(thaiMonth("2025-01")).toBe("มกราคม 2568");
  expect(thaiDate("2025-01-31")).toBe("31 ม.ค. 2568");
});
