import type { Decimal } from "decimal.js";
import type { Line } from "./ledger";

export type DocumentKind = "invoice" | "credit_note" | "expense" | "receipt" | "payment";

export type ControlRole =
  | "receivable"
  | "payable"
  | "output_vat"
  | "input_vat"
  | "withheld_by_customers"
  | "withheld_from_vendors";

/** The account that plays each role. */
export type Controls = Partial<Record<ControlRole, number>>;

export type PostingDocument = {
  kind: DocumentKind;
  /** Revenue, returns or expense account, or the bank account of a receipt or payment. */
  accountId: number;
  /** Before VAT. For a receipt or payment: the amount settled, including tax withheld. */
  amount: Decimal;
  vat: Decimal;
  withheld: Decimal;
};

type Side = "debit" | "credit";

/** Turns a document into journal lines. It does no rounding and knows no tax rate. */
export function postingLines({ kind, accountId, amount, vat, withheld }: PostingDocument, controls: Controls): Line[] {
  const total = amount.plus(vat);
  const cash = amount.minus(withheld);

  const rules: Record<DocumentKind, [Side, ControlRole | number, Decimal][]> = {
    invoice: [
      ["debit", "receivable", total],
      ["credit", accountId, amount],
      ["credit", "output_vat", vat],
    ],
    credit_note: [
      ["debit", accountId, amount],
      ["debit", "output_vat", vat],
      ["credit", "receivable", total],
    ],
    expense: [
      ["debit", accountId, amount],
      ["debit", "input_vat", vat],
      ["credit", "payable", total],
    ],
    receipt: [
      ["debit", accountId, cash],
      ["debit", "withheld_by_customers", withheld],
      ["credit", "receivable", amount],
    ],
    payment: [
      ["debit", "payable", amount],
      ["credit", accountId, cash],
      ["credit", "withheld_from_vendors", withheld],
    ],
  };

  return rules[kind]
    .filter(([, , value]) => !value.isZero())
    .map(([side, account, value]) => {
      const id = typeof account === "number" ? account : controls[account];
      if (id === undefined) throw new Error(`No account has the role ${account}`);
      return side === "debit" ? { accountId: id, debit: value } : { accountId: id, credit: value };
    });
}
