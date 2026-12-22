import type { ControlRole, PostingDocument } from "../src/posting";
import { parseMoney } from "../src/money";

// Synthetic chart of accounts. Codes are made up; names follow docs/GOLDEN_CASES.md.
export const CHART = [
  { code: "1000", name: "ธนาคาร", type: "asset" },
  { code: "1100", name: "ลูกหนี้", type: "asset", role: "receivable" },
  { code: "1200", name: "ภาษีซื้อ", type: "asset", role: "input_vat" },
  { code: "1300", name: "ภาษีถูกหัก ณ ที่จ่าย", type: "asset", role: "withheld_by_customers" },
  { code: "2000", name: "เจ้าหนี้", type: "liability", role: "payable" },
  { code: "2100", name: "ภาษีขาย", type: "liability", role: "output_vat" },
  { code: "2200", name: "ภาษีหัก ณ ที่จ่ายค้างนำส่ง", type: "liability", role: "withheld_from_vendors" },
  { code: "4000", name: "รายได้", type: "revenue" },
  { code: "4100", name: "รับคืน/ส่วนลด", type: "revenue" },
  { code: "5000", name: "ค่าใช้จ่าย", type: "expense" },
] as const satisfies readonly { code: string; name: string; type: string; role?: ControlRole }[];

export type AccountName = (typeof CHART)[number]["name"];

type GoldenLine = [account: AccountName, debit: string, credit: string];
type GoldenDocument = Pick<PostingDocument, "kind" | "amount" | "vat" | "withheld"> & { account: AccountName };

const doc = (
  kind: PostingDocument["kind"], account: AccountName, amount: string, { vat = "0", withheld = "0" } = {},
): GoldenDocument => ({ kind, account, amount: parseMoney(amount), vat: parseMoney(vat), withheld: parseMoney(withheld) });

/** The documents of docs/GOLDEN_CASES.md and the lines they must produce. G7 is a reversal. */
export const GOLDEN = {
  G1: {
    document: doc("invoice", "รายได้", "10000", { vat: "700" }),
    lines: [["ลูกหนี้", "10700.00", "0.00"], ["รายได้", "0.00", "10000.00"], ["ภาษีขาย", "0.00", "700.00"]],
  },
  G2: {
    document: doc("receipt", "ธนาคาร", "10700"),
    lines: [["ธนาคาร", "10700.00", "0.00"], ["ลูกหนี้", "0.00", "10700.00"]],
  },
  G3: {
    document: doc("receipt", "ธนาคาร", "5000"),
    lines: [["ธนาคาร", "5000.00", "0.00"], ["ลูกหนี้", "0.00", "5000.00"]],
  },
  G4: {
    document: doc("credit_note", "รับคืน/ส่วนลด", "1000", { vat: "70" }),
    lines: [["รับคืน/ส่วนลด", "1000.00", "0.00"], ["ภาษีขาย", "70.00", "0.00"], ["ลูกหนี้", "0.00", "1070.00"]],
  },
  G5: {
    document: doc("expense", "ค่าใช้จ่าย", "2000", { vat: "140" }),
    lines: [["ค่าใช้จ่าย", "2000.00", "0.00"], ["ภาษีซื้อ", "140.00", "0.00"], ["เจ้าหนี้", "0.00", "2140.00"]],
  },
  G6: {
    document: doc("receipt", "ธนาคาร", "10700", { withheld: "300" }),
    lines: [
      ["ธนาคาร", "10400.00", "0.00"], ["ภาษีถูกหัก ณ ที่จ่าย", "300.00", "0.00"], ["ลูกหนี้", "0.00", "10700.00"],
    ],
  },
  G8: {
    document: doc("invoice", "รายได้", "333.33", { vat: "23.33" }),
    lines: [["ลูกหนี้", "356.66", "0.00"], ["รายได้", "0.00", "333.33"], ["ภาษีขาย", "0.00", "23.33"]],
  },
  G9: {
    document: doc("payment", "ธนาคาร", "2140"),
    lines: [["เจ้าหนี้", "2140.00", "0.00"], ["ธนาคาร", "0.00", "2140.00"]],
  },
  G10: {
    document: doc("payment", "ธนาคาร", "10700", { withheld: "300" }),
    lines: [
      ["เจ้าหนี้", "10700.00", "0.00"], ["ธนาคาร", "0.00", "10400.00"],
      ["ภาษีหัก ณ ที่จ่ายค้างนำส่ง", "0.00", "300.00"],
    ],
  },
} satisfies Record<string, { document: GoldenDocument; lines: GoldenLine[] }>;
