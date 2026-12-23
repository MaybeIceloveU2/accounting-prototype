import { outstanding, type Outstanding } from "../../../documents.ts";
import { lastDayOf } from "../../../import/parse.ts";
import { parseMoney } from "../../../money.ts";
import { readAsUser } from "../../../web/access.ts";
import { chooseMonth, loadMonths, type Query } from "../../../web/months.ts";
import { Amount, Empty, NoPeriods, Report, Total } from "../../../web/report.tsx";

const TITLE = "ยอดค้างรับค้างจ่าย";

function Side({ title, documents }: { title: string; documents: Outstanding[] }) {
  const amounts = documents.map(({ amount }) => parseMoney(amount));
  return (
    <section>
      <h2>{title}</h2>
      <div className="scroll">
        <table>
          <thead><tr><th>เอกสาร</th><th>คู่ค้า</th><th className="amount">ยอดค้าง</th></tr></thead>
          <tbody>
            {documents.length === 0 && <Empty span={3} />}
            {documents.map(({ id, number, partner }, index) => (
              <tr key={String(id)}><td className="number">{number}</td><td>{partner}</td><Amount value={amounts[index]!} /></tr>
            ))}
          </tbody>
          <tbody><Total label={`รวม${title}`} value={amounts.reduce((sum, amount) => sum.plus(amount), parseMoney("0"))} grand /></tbody>
        </table>
      </div>
    </section>
  );
}

export default async function OutstandingPage({ searchParams }: { searchParams: Query }) {
  const asked = (await searchParams).month;
  return readAsUser(async (db) => {
    const known = await loadMonths(db);
    const month = chooseMonth(known, asked);
    if (!month) return <NoPeriods title={TITLE} />;
    const documents = await outstanding(db, lastDayOf(month));
    return (
      <Report title={TITLE} months={known.months} fields={[{ name: "month", label: "ณ สิ้นเดือน", value: month }]}>
        <Side title="ลูกหนี้" documents={documents.filter(({ kind }) => kind === "invoice")} />
        <Side title="เจ้าหนี้" documents={documents.filter(({ kind }) => kind === "expense")} />
      </Report>
    );
  });
}
