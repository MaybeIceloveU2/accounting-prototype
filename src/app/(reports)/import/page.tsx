import { JOURNAL_COLUMNS } from "../../../import/journal.ts";
import { DOCUMENT_COLUMNS } from "../../../import/parse.ts";
import { requireUser } from "../../../web/access.ts";
import { ImportForm } from "../../../web/import-form.tsx";

const Columns = ({ title, columns }: { title: string; columns: { required: readonly string[]; optional: readonly string[] } }) => (
  <>
    <dt>{title}</dt>
    <dd>
      <code>{columns.required.join(", ")}</code>
      {columns.optional.length > 0 && <> เว้นได้: <code>{columns.optional.join(", ")}</code></>}
    </dd>
  </>
);

export default async function ImportPage() {
  const { role } = await requireUser();
  return (
    <>
      <h1>นำเข้าไฟล์</h1>
      {role === "editor" ? <ImportForm /> : <p>บัญชีของคุณดูได้อย่างเดียว ให้ผู้ดูแลเปลี่ยนสิทธิ์ด้วยคำสั่ง <code>npm run user -- role</code></p>}
      <details className="columns">
        <summary>คอลัมน์ที่ไฟล์ต้องมี</summary>
        <dl>
          <Columns title="เอกสาร" columns={DOCUMENT_COLUMNS} />
          <Columns title="รายการบัญชีทั่วไป" columns={JOURNAL_COLUMNS} />
        </dl>
      </details>
    </>
  );
}
