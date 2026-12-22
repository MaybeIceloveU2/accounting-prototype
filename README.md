# ระบบบัญชีต้นแบบ

ระบบบัญชีคู่สำหรับบริษัท B2B ขนาดเล็กในไทย ใช้รันคู่กับโปรแกรมบัญชีเดิม ไม่ได้ใช้แทน
แผนงานอยู่ที่ [docs/PLAN.md](docs/PLAN.md) ตอนนี้มี ledger core (post, กลับรายการ, ปิดงวด, งบทดลอง) เอกสารต้นทางที่ลงบัญชีเองพร้อมยอดคงค้าง การนำเข้าจากไฟล์ CSV และการเทียบยอดกับโปรแกรมเดิม ยังไม่มีหน้าจอ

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
| `npm run import -- <คำสั่ง>` | นำเข้าไฟล์ CSV ดูหัวข้อถัดไป |
| `npm run reconcile -- <เดือน> <งบทดลอง> <บัญชีแยกประเภท>` | เทียบยอดกับโปรแกรมเดิม ดูหัวข้อเทียบยอด |
| `npm run db:generate` | สร้าง migration จาก `src/db/schema.ts` |
| `npm run db:migrate` | รัน migration ที่ยังไม่ได้รัน |
| `docker compose down` | ปิดฐานข้อมูล ข้อมูลยังอยู่ |

`npm test` จะลบและสร้างฐานข้อมูลใน `TEST_DATABASE_URL` ใหม่ทุกครั้ง
ชื่อฐานข้อมูลต้องลงท้ายด้วย `_test` ไม่อย่างนั้น test จะไม่รัน

## นำเข้าข้อมูล

ทุกคำสั่งเป็น preview บันทึกจริงเมื่อใส่ `--commit` เท่านั้น ถ้ามี error แม้แต่แถวเดียวจะไม่บันทึกอะไรเลย
รันตามลำดับนี้

```bash
npm run import -- accounts test/fixtures/accounts.csv --commit
npm run import -- opening 31/12/2568 test/fixtures/opening-balances.csv test/fixtures/opening-documents.csv --commit
npm run import -- year 2569 --commit
npm run import -- documents test/fixtures/documents.csv --commit
```

- ไฟล์ใน `test/fixtures` เป็นข้อมูลสมมติและเป็นตัวอย่างรูปแบบคอลัมน์
- วันที่ใช้ `วว/ดด/ปปปป` หรือ `ปปปป-ดด-วว` เป็น พ.ศ. หรือ ค.ศ. ก็ได้ ไฟล์เป็น UTF-8 หรือ Windows-874
- ใบรับเงิน ใบจ่ายเงิน หรือใบลดหนี้ที่ตัดหลายใบ ใช้หนึ่งแถวต่อหนึ่งใบที่ตัด
- `opening` ทำได้ครั้งเดียวก่อนมีรายการอื่น ยอดยกมาใส่ลูกหนี้และเจ้าหนี้ตามงบทดลองเดิม
  ส่วนเอกสารค้างใช้รหัสบัญชีที่มี role `opening_balance` และใส่ยอดค้างรวม VAT ในช่อง `amount`
- ยังไม่มีตัวแปลงจากไฟล์ของโปรแกรมบัญชีเดิม

## เทียบยอดกับโปรแกรมเดิม

ใช้ต่อจากคำสั่งนำเข้าข้างบนได้เลย

```bash
npm run reconcile -- 2569-01 test/fixtures/their-balances.csv test/fixtures/their-ledger.csv
```

- งบทดลองเป็นยอด ณ สิ้นเดือน บัญชีแยกประเภทต้องเริ่มจากวันแรกหลังยอดยกมา
- รายงานแสดงผลต่างทุกรายการ แยกตามเอกสาร และแยกส่วนที่ไม่มีเอกสารอธิบาย ไม่มีการปัดทิ้ง
- จับคู่ด้วยเลขเอกสาร ถ้าหลายเอกสารใช้เลขเดียวกัน ยอดจะถูกรวมกันและรายงานจะเตือน
- ยังเทียบข้ามปีบัญชีไม่ได้

บันทึกสาเหตุของผลต่าง โดยสาเหตุเป็น `our_error`, `their_error`, `timing` หรือ `method`

```text
npm run reconcile -- explain 2569-01 <งบทดลอง> <บัญชีแยกประเภท> INV-002 method "ปัดเศษต่อบรรทัด"
npm run reconcile -- explain 2569-01 <งบทดลอง> <บัญชีแยกประเภท> account:2100 their_error "พิมพ์ผิด"
```

สาเหตุแก้หรือลบไม่ได้ ให้บันทึกใหม่แทน ถ้ายอดต่างเปลี่ยน ต้องระบุสาเหตุใหม่

## ข้อมูล

ใช้ข้อมูลสมมติเท่านั้น ห้าม commit ข้อมูลบริษัท ไฟล์ `.env` หรือ backup
รหัสผ่านใน `compose.yaml` และ `.env.example` ใช้สำหรับเครื่อง dev เท่านั้น
