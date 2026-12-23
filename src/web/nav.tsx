"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const REPORTS = [
  ["/trial-balance", "งบทดลอง"],
  ["/profit", "งบกำไรขาดทุน"],
  ["/balance", "งบแสดงฐานะการเงิน"],
  ["/outstanding", "ยอดค้างรับค้างจ่าย"],
  ["/vat", "ภาษีมูลค่าเพิ่ม"],
  ["/withholding", "ภาษีหัก ณ ที่จ่าย"],
] as const;
const IMPORT = ["/import", "นำเข้าไฟล์"] as const;

export function Nav({ canSave }: { canSave: boolean }) {
  const path = usePathname();
  return (
    <nav aria-label="เมนู">
      {[...REPORTS, ...(canSave ? [IMPORT] : [])].map(([href, name]) => (
        <Link key={href} href={href} aria-current={path === href ? "page" : undefined}>{name}</Link>
      ))}
    </nav>
  );
}
