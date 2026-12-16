# ODA Multi-Channel Profit & Finance Dashboard — Panduan Setup

Aplikasi web full-stack **Node.js (`Express` + `pg`)** yang terkoneksi **langsung ke PostgreSQL (tanpa n8n)** serta memiliki **Live Backup 1-Arah ke Google Sheets + Tab `audit_logs`** melalui **Google Service Account API**.

---

## 1. Menjalankan di Komputer Lokal (Windows)

1. Salin file `.env.example` menjadi `.env`, lalu isi kredensial Anda:
   - **PostgreSQL**: Isi `DATABASE_URL` (atau `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `PGSSL`).
   - **Google Sheets Backup**: Isi `GOOGLE_SHEET_ID`, `GOOGLE_SERVICE_ACCOUNT_EMAIL`, dan `GOOGLE_PRIVATE_KEY` (atau `GOOGLE_SERVICE_ACCOUNT_KEY_FILE=./service-account.json`).
   - **Meta Ads / Telegram / Gemini**: Isi `META_ACCESS_TOKEN`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, dan `GEMINI_API_KEY`.
2. Jalankan server:
   ```powershell
   npm.cmd start
   ```
3. Buka browser di **`http://localhost:3000`**.

> **Catatan**: Jika `.env` belum diisi `DATABASE_URL`, server otomatis berjalan dalam **Mode Preview In-Memory** agar Anda bisa mencoba seluruh fitur dahulu, atau menghubungkan PostgreSQL langsung dari menu **Master & Pengaturan → PostgreSQL & Google Sheets**.

---

## 2. Akun Login Default (Wajib Ganti Password Setelah Login)

| Username | Role | Password Default | Hak Akses |
| :--- | :--- | :--- | :--- |
| `owner` | **Owner** | `oda_owner_2026` | Semua menu (Profit per Channel, Finance, Meta Ads, Koneksi, User, Audit Log) |
| `finance` | **Finance** | `oda_finance_2026` | Profit per Channel, Finance Workspace (Settlement, Verifikasi TF, RTS, OPEX), Master HPP, Audit Log |
| `advertiser` | **Advertiser** | `oda_ads_2026` | Live Meta Ads, Mapping Campaign → Channel, Input Biaya Iklan (Google/Shopee/TikTok) |
| `ndy` | **CS / Admin** | `oda_cs_2026` | Operasional Order (Closing WA, Batch MP, Kirim WA, Return) — *HPP & Profit disembunyikan* |

---

## 3. Setup Backup Google Sheets (5 Menit, Tanpa n8n)

1. Buat **1 file Google Sheets kosong** baru di Google Drive Anda, lalu salin ID-nya dari URL:
   `https://docs.google.com/spreadsheets/d/`**`ID_SPREADSHEET_ANDA`**`/edit`
2. Buka **Google Cloud Console** → aktifkan **Google Sheets API** → buat **Service Account** → buat & unduh file kunci **JSON**.
3. Klik tombol **Share** pada Google Sheets kosong Anda, lalu tambahkan email Service Account (`...@...iam.gserviceaccount.com`) sebagai **Editor**.
4. Masukkan `GOOGLE_SHEET_ID` dan isi JSON Service Account tersebut di `.env` (atau di halaman **Master & Pengaturan → PostgreSQL & Google Sheets**).
5. Server otomatis membuatkan **7 tab** (`orders_master`, `ad_spends`, `returns_rts`, `opex_ledger`, `products_sku`, `pnl_summary_backup`, dan `audit_logs`) beserta header kolomnya. Setiap aksi **Tambah, Edit, atau Hapus** di website akan langsung memperbarui baris yang sama di Google Sheets berdasarkan UUID `id`.

---

## 4. Deploy ke VPS / Docker / Panel Flaz

Proyek sudah dilengkapi `Dockerfile`:
```bash
docker build -t oda-finance-dashboard .
docker run -d --name oda-finance -p 3000:3000 --env-file .env oda-finance-dashboard
```
Atau cukup `git push` / upload folder proyek ke panel VPS Anda, isi Environment Variables sesuai `.env.example`, lalu jalankan `node server/server.js`.
