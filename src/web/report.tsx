import type { Decimal } from "decimal.js";
import type { ReactNode } from "react";
import type { Section } from "../report/statements.ts";
import type { TaxSide } from "../report/tax.ts";
import { showMoney, thaiDate, thaiMonth } from "./format.ts";

type MonthField = { name: string; label: string; value: string };

/** The title of a report, the months to choose from, and its tables. */
export function Report({ title, months, fields, children }: {
  title: string; months: string[]; fields: MonthField[]; children: ReactNode;
}) {
  return (
    <>
      <header className="report-head">
        <h1>{title}</h1>
        <form className="months">
          {fields.map(({ name, label, value }) => (
            // The key makes the choice follow the address, for example after going back.
            <label key={`${name} ${value}`}>
              {label}
              <select name={name} defaultValue={value}>
                {months.map((month) => <option key={month} value={month}>{thaiMonth(month)}</option>)}
              </select>
            </label>
          ))}
          <button>แสดงรายงาน</button>
        </form>
      </header>
      {children}
    </>
  );
}

export const NoPeriods = ({ title }: { title: string }) => (
  <>
    <h1>{title}</h1>
    <p>ยังไม่มีงวดบัญชี เปิดปีด้วยคำสั่ง <code>npm run import -- year 2568 --commit</code></p>
  </>
);

export const Amount = ({ value }: { value: Decimal }) => (
  <td className={value.isNegative() && !value.isZero() ? "amount negative" : "amount"}>{showMoney(value)}</td>
);

export const Total = ({ label, value, span = 2, grand = false }: { label: string; value: Decimal; span?: number; grand?: boolean }) => (
  <tr className={grand ? "total grand" : "total"}><th scope="row" colSpan={span}>{label}</th><Amount value={value} /></tr>
);

export const Empty = ({ span }: { span: number }) => <tr><td colSpan={span} className="empty">ไม่มีรายการ</td></tr>;

/** One part of a financial statement, as rows of the table around it. */
export const SectionRows = ({ title, section }: { title: string; section: Section }) => (
  <tbody>
    <tr className="group"><th scope="rowgroup" colSpan={3}>{title}</th></tr>
    {section.lines.length === 0 && <Empty span={3} />}
    {section.lines.map(({ code, name, amount }) => (
      <tr key={code}><td className="code">{code}</td><td>{name}</td><Amount value={amount} /></tr>
    ))}
    <Total label={`รวม${title}`} value={section.total} />
  </tbody>
);

/** One side of a tax report. */
export function TaxTable({ title, side }: { title: string; side: TaxSide }) {
  return (
    <section>
      <h2>{title}</h2>
      <div className="scroll">
        <table>
          <thead>
            <tr><th>วันที่</th><th>เอกสาร</th><th>คู่ค้า</th><th className="amount">ฐานภาษี</th><th className="amount">ภาษี</th></tr>
          </thead>
          <tbody>
            {side.rows.length === 0 && <Empty span={5} />}
            {side.rows.map((row) => (
              <tr key={`${row.entryDate} ${row.number} ${row.partner} ${row.isVoid}`}>
                <td className="date">{thaiDate(row.entryDate)}</td>
                <td className="number">{row.number}{row.isVoid && <span className="void">ยกเลิก</span>}</td>
                <td>
                  {row.partner}
                  {row.rate && <small>{row.rate}</small>}
                  {row.warnings.map((warning) => <small key={warning} className="warning" lang="en">{warning}</small>)}
                </td>
                {row.base ? <Amount value={row.base} /> : <td className="amount">ไม่ทราบ</td>}
                <Amount value={row.tax} />
              </tr>
            ))}
          </tbody>
          <tbody>
            <tr className="total"><th scope="row" colSpan={3}>รวมจากเอกสาร</th><Amount value={side.base} /><Amount value={side.tax} /></tr>
            {side.others.map((entry) => (
              <tr key={entry.reference}>
                <td className="date">{thaiDate(entry.entryDate)}</td><td className="number">{entry.reference}</td>
                <td colSpan={2}>{entry.description}<small>ไม่ได้มาจากเอกสาร</small></td><Amount value={entry.amount} />
              </tr>
            ))}
            <Total label="ยอดที่บัญชีเปลี่ยน" value={side.ledger} span={4} />
            <Total label="ผลต่าง" value={side.difference} span={4} grand />
          </tbody>
        </table>
      </div>
      {!side.difference.isZero() && <p className="alert" role="alert">เอกสารอธิบายยอดในบัญชีได้ไม่ครบ ให้ตรวจรายการของบัญชีนี้</p>}
      {side.untaxed > 0 && <p className="note">เอกสารที่ไม่มีภาษีนี้ ไม่ได้แสดง {side.untaxed} ใบ</p>}
    </section>
  );
}
