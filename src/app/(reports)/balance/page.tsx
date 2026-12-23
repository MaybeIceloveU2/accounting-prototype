import { lastDayOf } from "../../../import/parse.ts";
import { balanceSheet } from "../../../report/statements.ts";
import { readAsUser } from "../../../web/access.ts";
import { chooseMonth, loadMonths, type Query } from "../../../web/months.ts";
import { NoPeriods, Report, SectionRows, Total } from "../../../web/report.tsx";

const TITLE = "งบแสดงฐานะการเงิน";

export default async function BalancePage({ searchParams }: { searchParams: Query }) {
  const asked = (await searchParams).month;
  return readAsUser(async (db) => {
    const known = await loadMonths(db);
    const month = chooseMonth(known, asked);
    if (!month) return <NoPeriods title={TITLE} />;
    const sheet = await balanceSheet(db, lastDayOf(month));
    return (
      <Report title={TITLE} months={known.months} fields={[{ name: "month", label: "ณ สิ้นเดือน", value: month }]}>
        <div className="scroll">
          <table>
            <SectionRows title="สินทรัพย์" section={sheet.assets} />
            <SectionRows title="หนี้สิน" section={sheet.liabilities} />
            <SectionRows title="ส่วนของเจ้าของ" section={sheet.equity} />
            <tbody>
              <Total label="กำไรที่ยังไม่ปิดเข้ากำไรสะสม" value={sheet.openProfit} />
              <Total label="รวมหนี้สินและส่วนของเจ้าของ" value={sheet.totalLiabilitiesAndEquity} grand />
              <Total label="ผลต่าง" value={sheet.difference} />
            </tbody>
          </table>
        </div>
        {!sheet.difference.isZero() && <p className="alert" role="alert">สินทรัพย์ไม่เท่ากับหนี้สินและส่วนของเจ้าของ อย่าใช้งบนี้จนกว่าจะหาสาเหตุได้</p>}
      </Report>
    );
  });
}
