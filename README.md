# ระบบบัญชีต้นแบบ

ระบบบัญชีคู่สำหรับบริษัท B2B ขนาดเล็กในไทย ใช้รันคู่กับโปรแกรมบัญชีเดิม ไม่ได้ใช้แทน
แผนงานอยู่ที่ [docs/PLAN.md](docs/PLAN.md) ตอนนี้มี ledger core (post, กลับรายการ, ปิดงวด, งบทดลอง) และเอกสารต้นทางที่ลงบัญชีเองพร้อมยอดคงค้าง ยังไม่มีหน้าจอ

## สิ่งที่ต้องมี

- Node.js 24.15.0 ขึ้นไป (เฉพาะรุ่น 24)
- Docker พร้อม Docker Compose เช่น OrbStack หรือ Docker Desktop และต้องเปิดโปรแกรมไว้

## เริ่มใช้งาน

รันจากโฟลเดอร์โปรเจกต์ตามลำดับ

```bash
npm ci
cp .env.example .env
docker compose up -d --wait
npm run db:migrate
npm run dev
```

แล้วเปิด <http://localhost:3000>

PostgreSQL ของโปรเจกต์ใช้พอร์ต `5433` เพื่อไม่ชนกับตัวที่อาจติดตั้งในเครื่องที่พอร์ต `5432`

## คำสั่ง

| คำสั่ง | ใช้ทำอะไร |
|---|---|
| `npm run dev` | เปิดแอปแบบ development |
| `npm run build` | สร้าง production build |
| `npm run lint` | ตรวจด้วย ESLint |
| `npm run typecheck` | ตรวจ type |
| `npm test` | รัน test กับ PostgreSQL จริง |
| `npm run db:generate` | สร้าง migration จาก `src/db/schema.ts` |
| `npm run db:migrate` | รัน migration ที่ยังไม่ได้รัน |
| `docker compose down` | ปิดฐานข้อมูล ข้อมูลยังอยู่ |

`npm test` จะลบและสร้างฐานข้อมูลใน `TEST_DATABASE_URL` ใหม่ทุกครั้ง
ชื่อฐานข้อมูลต้องลงท้ายด้วย `_test` ไม่อย่างนั้น test จะไม่รัน

## ข้อมูล

ใช้ข้อมูลสมมติเท่านั้น ห้าม commit ข้อมูลบริษัท ไฟล์ `.env` หรือ backup
รหัสผ่านใน `compose.yaml` และ `.env.example` ใช้สำหรับเครื่อง dev เท่านั้น
