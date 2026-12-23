import { vatReport } from "../../../report/tax.ts";
import { readAsUser } from "../../../web/access.ts";
import { chooseMonth, loadMonths, type Query } from "../../../web/months.ts";
import { NoPeriods, Report, TaxTable, Total } from "../../../web/report.tsx";

const TITLE = "ภาษีมูลค่าเพิ่ม";

export default async function VatPage({ searchParams }: { searchParams: Query }) {
  const asked = (await searchParams).month;
  return readAsUser(async (db) => {
    const known = await loadMonths(db);
    const month = chooseMonth(known, asked);
    if (!month) return <NoPeriods title={TITLE} />;
    const { output, input, payable } = await vatReport(db, `${month}-01`);
    return (
      <Report title={TITLE} months={known.months} fields={[{ name: "month", label: "เดือน", value: month }]}>
        <p className="note">ใช้ตรวจเทียบเท่านั้น ไม่ใช่แบบสำหรับยื่น</p>
        <TaxTable title="ภาษีขาย" side={output} />
        <TaxTable title="ภาษีซื้อ" side={input} />
        <table><tbody><Total label="ภาษีขายหักภาษีซื้อ" value={payable} grand /></tbody></table>
      </Report>
    );
  });
}
