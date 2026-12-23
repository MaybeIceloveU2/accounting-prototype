import type { ReactNode } from "react";
import { currentUser } from "../../web/access.ts";
import { logOutAction } from "../../web/actions.ts";
import { Nav } from "../../web/nav.tsx";

/**
 * Shows who is logged in. It does not send anybody to the login page, because a layout does not protect
 * its pages, and it would hide from the tests that a page forgot to check.
 */
export default async function ReportsLayout({ children }: { children: ReactNode }) {
  const user = await currentUser();
  return (
    <div className="book">
      <aside>
        <p className="name">ระบบบัญชีต้นแบบ</p>
        <Nav canSave={user?.role === "editor"} />
        <form action={logOutAction} className="who">
          <p>{user?.username}<small>{user?.role === "editor" ? "บันทึกได้" : "ดูอย่างเดียว"}</small></p>
          <button>ออกจากระบบ</button>
        </form>
      </aside>
      <main>{children}</main>
    </div>
  );
}
