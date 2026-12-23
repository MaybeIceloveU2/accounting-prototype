import { lastDayOf } from "../../../import/parse.ts";
import { incomeStatement } from "../../../report/statements.ts";
import { readAsUser } from "../../../web/access.ts";
import { chooseMonth, loadMonths, type Query } from "../../../web/months.ts";
import { NoPeriods, Report, SectionRows, Total } from "../../../web/report.tsx";

const TITLE = "งบกำไรขาดทุน";

export default async function ProfitPage({ searchParams }: { searchParams: Query }) {
  const asked = await searchParams;
  return readAsUser(async (db) => {
    const known = await loadMonths(db);
    const to = chooseMonth(known, asked.to);
    if (!to) return <NoPeriods title={TITLE} />;
    // By default the year so far. The first year can start later than January.
    const from = asked.from === undefined
      ? known.months.findLast((month) => month.slice(0, 4) === to.slice(0, 4))!
      : chooseMonth(known, asked.from)!;
    const statement = from <= to ? await incomeStatement(db, `${from}-01`, lastDayOf(to)) : undefined;
    return (
      <Report title={TITLE} months={known.months} fields={[
        { name: "from", label: "ตั้งแต่เดือน", value: from }, { name: "to", label: "ถึงเดือน", value: to },
      ]}>
        {statement ? (
          <div className="scroll">
            <table>
              <SectionRows title="รายได้" section={statement.revenue} />
              <SectionRows title="ค่าใช้จ่าย" section={statement.expense} />
              <tbody><Total label={statement.profit.isNegative() ? "ขาดทุนสุทธิ" : "กำไรสุทธิ"} value={statement.profit} grand /></tbody>
            </table>
          </div>
        ) : <p className="alert" role="alert">เดือนสุดท้ายอยู่ก่อนเดือนแรก เลือกเดือนใหม่แล้วกดแสดงรายงาน</p>}
      </Report>
    );
  });
}
