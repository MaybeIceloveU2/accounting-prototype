import { lastDayOf } from "../../../import/parse.ts";
import { trialBalance } from "../../../ledger.ts";
import { parseMoney } from "../../../money.ts";
import { readAsUser } from "../../../web/access.ts";
import { chooseMonth, loadMonths, type Query } from "../../../web/months.ts";
import { Amount, Empty, NoPeriods, Report } from "../../../web/report.tsx";

const TITLE = "งบทดลอง";

export default async function TrialBalancePage({ searchParams }: { searchParams: Query }) {
  const asked = (await searchParams).month;
  return readAsUser(async (db) => {
    const known = await loadMonths(db);
    const month = chooseMonth(known, asked);
    if (!month) return <NoPeriods title={TITLE} />;
    const rows = (await trialBalance(db, lastDayOf(month)))
      .map((row) => ({ ...row, debit: parseMoney(row.debit), credit: parseMoney(row.credit) }));
    const total = (side: "debit" | "credit") => rows.reduce((sum, row) => sum.plus(row[side]), parseMoney("0"));
    return (
      <Report title={TITLE} months={known.months} fields={[{ name: "month", label: "ณ สิ้นเดือน", value: month }]}>
        <div className="scroll">
          <table>
            <thead><tr><th>รหัส</th><th>บัญชี</th><th className="amount">เดบิต</th><th className="amount">เครดิต</th></tr></thead>
            <tbody>
              {rows.length === 0 && <Empty span={4} />}
              {rows.map(({ code, name, debit, credit }) => (
                <tr key={code}>
                  <td className="code">{code}</td><td>{name}</td>
                  {debit.isZero() ? <td className="amount" /> : <Amount value={debit} />}
                  {credit.isZero() ? <td className="amount" /> : <Amount value={credit} />}
                </tr>
              ))}
            </tbody>
            <tbody>
              <tr className="total grand"><th scope="row" colSpan={2}>รวม</th><Amount value={total("debit")} /><Amount value={total("credit")} /></tr>
            </tbody>
          </table>
        </div>
      </Report>
    );
  });
}
