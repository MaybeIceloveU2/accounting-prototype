import { withholdingReport } from "../../../report/tax.ts";
import { readAsUser } from "../../../web/access.ts";
import { chooseMonth, loadMonths, type Query } from "../../../web/months.ts";
import { NoPeriods, Report, TaxTable } from "../../../web/report.tsx";

const TITLE = "ภาษีหัก ณ ที่จ่าย";

export default async function WithholdingPage({ searchParams }: { searchParams: Query }) {
  const asked = (await searchParams).month;
  return readAsUser(async (db) => {
    const known = await loadMonths(db);
    const month = chooseMonth(known, asked);
    if (!month) return <NoPeriods title={TITLE} />;
    const { byCustomers, fromVendors } = await withholdingReport(db, `${month}-01`);
    return (
      <Report title={TITLE} months={known.months} fields={[{ name: "month", label: "เดือน", value: month }]}>
        <p className="note">ใช้ตรวจเทียบเท่านั้น ไม่ใช่แบบสำหรับยื่น</p>
        <TaxTable title="ลูกค้าหักเราไว้" side={byCustomers} />
        <TaxTable title="เราหักผู้ขายไว้" side={fromVendors} />
      </Report>
    );
  });
}
