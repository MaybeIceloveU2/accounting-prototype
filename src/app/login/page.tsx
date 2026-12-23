import { logInAction } from "../../web/actions.ts";
import type { Query } from "../../web/months.ts";

export default async function LoginPage({ searchParams }: { searchParams: Query }) {
  const { failed } = await searchParams;
  return (
    <main className="alone">
      <h1>ระบบบัญชีต้นแบบ</h1>
      <form action={logInAction} className="login">
        {failed && (
          <p className="alert" role="alert">ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง ถ้าผิดครบ 5 ครั้ง ต้องรอ 15 นาทีก่อนลองใหม่</p>
        )}
        <label>ชื่อผู้ใช้<input name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} required autoFocus /></label>
        <label>รหัสผ่าน<input name="password" type="password" autoComplete="current-password" required /></label>
        <button>เข้าสู่ระบบ</button>
      </form>
    </main>
  );
}
