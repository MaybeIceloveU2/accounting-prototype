"use client";

import { unstable_rethrow } from "next/navigation";
import { useState, useTransition } from "react";
import { previewImportAction, saveImportAction } from "./actions.ts";
import type { ImportAnswer } from "./import.ts";

// The server refuses a request of more than 1 MB, and the rest of the form needs some of it.
const MOST_BYTES = 1_000_000;

const PROBLEMS = {
  file: "ไฟล์ว่างหรืออ่านไม่ได้ เลือกไฟล์ใหม่",
  preview: "ไฟล์นี้ยังไม่ได้ตรวจ หรือผลตรวจหมดอายุแล้ว กดตรวจไฟล์อีกครั้ง",
  size: "ไฟล์ใหญ่เกิน 1 MB แบ่งไฟล์ หรือนำเข้าด้วยคำสั่ง npm run import",
  // Importing twice does no harm, so checking again is always safe.
  unknown: "ไม่ได้รับคำตอบ จึงไม่รู้ว่าบันทึกแล้วหรือยัง กดตรวจไฟล์อีกครั้ง รายการที่บันทึกแล้วจะนับเป็นรายการเดิม",
};

type Result = Exclude<ImportAnswer, { problem: string }>;
type State = { problem: keyof typeof PROBLEMS } | { result: Result; upload: FormData };

function Outcome({ result, pending, onSave }: { result: Result; pending: boolean; onSave: () => void }) {
  const { committed, saved, skipped, newPartners = [], errors } = result;
  if (errors.length > 0) {
    return (
      <div className="alert" role="alert">
        <p>พบข้อผิดพลาด {errors.length} จุด ยังไม่ได้บันทึกอะไร แก้ในไฟล์แล้วเลือกไฟล์ใหม่อีกครั้ง</p>
        <ul>{errors.map(({ line, message }, index) => <li key={index}>บรรทัด {line}: <span lang="en">{message}</span></li>)}</ul>
      </div>
    );
  }
  return (
    <div className="outcome" role="status">
      <h2>{committed ? "บันทึกแล้ว" : "ผลตรวจ ยังไม่ได้บันทึก"}</h2>
      <dl>
        <dt>{committed ? "บันทึกใหม่" : "จะบันทึกใหม่"}</dt><dd>{saved} รายการ</dd>
        <dt>มีอยู่แล้ว ข้ามไป</dt><dd>{skipped} รายการ</dd>
        {newPartners.length > 0 && <><dt>คู่ค้าใหม่</dt><dd>{newPartners.join(", ")}</dd></>}
      </dl>
      {!committed && (saved > 0
        ? <><p>บันทึกแล้วลบหรือแก้ไม่ได้ ดูจำนวนให้ตรงกับไฟล์ก่อน</p><button disabled={pending} onClick={onSave}>บันทึก {saved} รายการ</button></>
        : <p>ไม่มีรายการใหม่ในไฟล์นี้</p>)}
    </div>
  );
}

export function ImportForm() {
  const [state, setState] = useState<State>();
  const [pending, startTransition] = useTransition();

  const run = (action: (form: FormData) => Promise<ImportAnswer>, upload: FormData) => startTransition(async () => {
    try {
      const answer = await action(upload);
      setState("problem" in answer ? answer : { result: answer, upload });
    } catch (error) {
      // Going to the login page also arrives as an error.
      unstable_rethrow(error);
      setState({ problem: "unknown" });
    }
  });

  const check = async (form: FormData) => {
    const file = form.get("file") as File;
    if (file.size > MOST_BYTES) return setState({ problem: "size" });
    try {
      // A copy, so what is saved is what was checked, even when the file on the disk changes.
      form.set("file", new File([await file.arrayBuffer()], file.name));
    } catch {
      return setState({ problem: "file" });
    }
    run(previewImportAction, form);
  };

  return (
    <>
      <form
        className="import"
        onSubmit={(event) => { event.preventDefault(); void check(new FormData(event.currentTarget)); }}
        onChange={() => setState(undefined)}
      >
        <fieldset disabled={pending}>
          <label>ชนิดไฟล์
            <select name="kind">
              <option value="documents">เอกสาร</option>
              <option value="journal">รายการบัญชีทั่วไป</option>
            </select>
          </label>
          <label>ไฟล์ CSV<input name="file" type="file" accept=".csv,text/csv" required /></label>
          <button>ตรวจไฟล์</button>
        </fieldset>
      </form>
      {pending && <p role="status">กำลังทำงาน อย่าปิดหน้านี้</p>}
      {!pending && state && ("problem" in state
        ? <p className="alert" role="alert">{PROBLEMS[state.problem]}</p>
        : <Outcome result={state.result} pending={pending} onSave={() => {
          const upload = new FormData();
          for (const [name, value] of state.upload) upload.set(name, value);
          upload.set("ticket", state.result.ticket ?? "");
          run(saveImportAction, upload);
        }} />)}
    </>
  );
}
