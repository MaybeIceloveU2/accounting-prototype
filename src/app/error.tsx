"use client";

export default function ErrorPage() {
  return (
    <main className="alone">
      <h1>เปิดหน้านี้ไม่ได้</h1>
      <p>ตรวจว่า Docker และฐานข้อมูลเปิดอยู่ แล้วโหลดหน้านี้ใหม่ รายละเอียดอยู่ในหน้าต่างที่รัน <code>npm start</code></p>
    </main>
  );
}
