# 🤖 AGENT DEPLOYMENT GUIDE — ODA Multi-Channel Finance Dashboard (VPS + aaPanel)

> **Tujuan Dokumen:** Panduan instruksi terstruktur untuk **AI Agent** maupun **Admin/DevOps** dalam melakukan instalasi, konfigurasi produksi, pengamanan (HTTPS & Firewall), backup otomatis, serta update aplikasi **ODA Multi-Channel Finance Dashboard** di **VPS Linux menggunakan aaPanel**.

---

## 1. Spesifikasi & Prasyarat Server

| Komponen | Kebutuhan Minimum / Rekomendasi |
|---|---|
| **OS VPS** | Ubuntu 22.04 / 24.04 LTS atau Debian 12 |
| **RAM / CPU** | Minimal 2 GB RAM, 1–2 vCPU |
| **Control Panel** | aaPanel (terpasang & dapat diakses) |
| **Runtime** | Node.js v22 LTS (via aaPanel Node Version Manager) atau Docker + Docker Compose |
| **Database** | PostgreSQL 15 / 16 (via aaPanel PostgreSQL Manager atau Docker) |
| **Web Server** | Nginx (Reverse Proxy + Let's Encrypt SSL) |
| **Domain** | 1 Domain / Subdomain (misal: `finance.domainanda.com`) sudah diarahkan (`A Record`) ke IP VPS |

### Variabel Input yang Wajib Disiapkan Sebelum Mulai
Agent **wajib** memastikan variabel berikut sudah tersedia sebelum mengeksekusi langkah instalasi:
- `APP_DOMAIN`: contoh `finance.domainanda.com`
- `APP_DIR`: contoh `/www/wwwroot/finance.domainanda.com`
- `APP_PORT`: `3000` (internal localhost)
- `PG_DB`: `oda_finance`
- `PG_USER`: `oda_admin`
- `PG_PASS`: *(password kuat acak, jangan gunakan default)*
- `JWT_SECRET`: *(string acak 64 karakter hex dari `openssl rand -hex 32`)*

---

## 2. Alur Instalasi di aaPanel (Opsi A — Native Node Project + PostgreSQL) *(Direkomendasikan)*

### Langkah 1 — Install Software di aaPanel App Store
Buka **aaPanel → App Store**, lalu pastikan 3 paket berikut terpasang:
1. **Nginx** (versi terbaru stabil)
2. **PostgreSQL Manager** (install PostgreSQL 15 atau 16)
3. **Node.js Version Manager** → install **Node.js v22 LTS** dan set sebagai *Default CLI Version*.

Verifikasi via terminal SSH VPS:
```bash
node -v   # Harus v22.x (atau >= v20.x)
npm -v
psql --version
```

---

### Langkah 2 — Buat Database PostgreSQL di aaPanel
1. Buka **aaPanel → Databases → PostgreSQL** (atau **App Store → PostgreSQL Manager → Setting**).
2. Klik **Add Database**:
   - **Database Name:** `oda_finance`
   - **Username:** `oda_admin`
   - **Password:** *(buat password kuat & simpan)*
   - **Access Permission:** `Localhost (127.0.0.1)` *(jangan dibuka ke publik `0.0.0.0`)*

---

### Langkah 3 — Siapkan Source Code di VPS
Masuk ke terminal SSH VPS:
```bash
mkdir -p /www/wwwroot/finance.domainanda.com
cd /www/wwwroot/finance.domainanda.com
```

- **Jika memakai Git (direkomendasikan agar mudah update):**
  ```bash
  git clone <URL_REPO_GIT_ANDA> .
  ```
- **Jika upload manual:**
  Upload seluruh file proyek (kecuali `node_modules/` dan `.env` lokal) melalui **aaPanel → Files** ke `/www/wwwroot/finance.domainanda.com`, lalu ekstrak.

---

### Langkah 4 — Buat File `.env` Produksi
Generate `JWT_SECRET` acak dan buat file `.env`:
```bash
cd /www/wwwroot/finance.domainanda.com
cp .env.example .env
openssl rand -hex 32
```

Edit file `.env` (via `nano .env` atau **aaPanel → Files**) dan pastikan konfigurasi inti berikut terisi benar:
```env
NODE_ENV=production
HOST=127.0.0.1
PORT=3000
TZ=Asia/Jakarta

# PostgreSQL Produksi (sesuaikan user, password, dan nama DB dari Langkah 2)
DATABASE_URL=postgresql://oda_admin:PASSWORD_KUAT_ANDA@127.0.0.1:5432/oda_finance
PGSSL=false

# Wajib ganti dengan hasil `openssl rand -hex 32`
JWT_SECRET=ISI_DENGAN_64_KARAKTER_ACAK_HEX

# Webhook n8n (Opsional — Non-Blocking)
N8N_WEBHOOK_ENABLED=true
N8N_WEBHOOK_FORM_URL=https://n8n-78f029.app2.flaz.my.id/webhook/tracking-purchase
N8N_WEBHOOK_META_URL=https://n8n-78f029.app2.flaz.my.id/webhook/meta

# Kredensial API lain (Meta, Telegram, Gemini, WAHA, Google Sheets)
# Bisa diisi di sini ATAU langsung dari UI Website: ⚙️ -> Koneksi & Kredensial
WAHA_SESSION=default
```

Kunci izin file `.env` agar hanya bisa dibaca oleh pemilik server:
```bash
chmod 600 /www/wwwroot/finance.domainanda.com/.env
```

---

### Langkah 5 — Install Dependensi & Jalankan Migrasi Database
```bash
cd /www/wwwroot/finance.domainanda.com
npm ci --omit=dev
node server/db/run-migrate.js
```
**Kriteria Sukses Langkah 5:**
- Output terminal menampilkan `[DB] Connected directly to PostgreSQL (127.0.0.1/oda_finance)` tanpa error.
- Seluruh 10 tabel PostgreSQL dan akun awal berhasil dibuat.

---

### Langkah 6 — Jalankan Aplikasi di aaPanel Node Project Manager
1. Buka **aaPanel → Website → Node Project → Add Node Project**.
2. Isi konfigurasi berikut:
   - **Project Directory:** `/www/wwwroot/finance.domainanda.com`
   - **Project Name:** `oda-finance`
   - **Start Option:** `Custom` → isi: `node server/server.js`
   - **Port:** `3000`
   - **Node Version:** `v22.x`
   - **Run User:** `www` *(pastikan `chown -R www:www /www/wwwroot/finance.domainanda.com` jika dijalankan sebagai `www`)*
   - **Auto Start (Boot):** ✅ Aktifkan
   - **Domain:** `finance.domainanda.com`
3. Klik **Submit / Confirm**, lalu pastikan status project berwarna **Hijau (Running)**.

> **Penting jika Run User = `www`:** jalankan perintah berikut agar aplikasi dapat menyimpan perubahan pengaturan `.env` dari menu **⚙️ Master & Pengaturan**:
> ```bash
> chown -R www:www /www/wwwroot/finance.domainanda.com
> chmod 600 /www/wwwroot/finance.domainanda.com/.env
> ```

---

### Langkah 7 — Konfigurasi Nginx Reverse Proxy & HTTPS (SSL)
1. Buka **aaPanel → Website → Node Project → `oda-finance` → Setting → SSL → Let's Encrypt**.
2. Centang domain `finance.domainanda.com`, klik **Apply**, lalu aktifkan **Force HTTPS**.
3. Buka tab **Config File** (Nginx) pada site tersebut dan pastikan blok `location /` menyertakan header proxy & batas upload file Excel/CSV:
```nginx
client_max_body_size 20M;

location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 120s;
}
```
4. Simpan dan klik **Reload Nginx**.

---

## 3. Alternatif Instalasi via Docker (Opsi B — aaPanel Docker Manager)

Jika memilih menggunakan `docker-compose.yml` bawaan proyek (sudah termasuk PostgreSQL 16 + App):
1. Install **Docker Manager** dari **aaPanel App Store**.
2. Siapkan folder proyek `/www/wwwroot/finance.domainanda.com` dan buat file `.env` (isi `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `JWT_SECRET`).
3. Jalankan dari terminal SSH:
   ```bash
   cd /www/wwwroot/finance.domainanda.com
   docker compose up -d --build
   ```
4. Buat Reverse Proxy website di **aaPanel → Website → PHP/Proxy Project → Add Site** untuk domain `finance.domainanda.com`, pasang **Let's Encrypt SSL + Force HTTPS**, lalu arahkan **Reverse Proxy** ke `http://127.0.0.1:3000`.

---

## 4. Verifikasi Pasca-Instalasi (Wajib Dijalankan Agent)

Jalankan pengecekan berikut dari SSH VPS:

```bash
# 1. Health check lokal (Harus HTTP 200 & "dbMode":"postgresql")
curl -s http://127.0.0.1:3000/health

# 2. Health check publik via HTTPS (Harus HTTP 200)
curl -s https://finance.domainanda.com/health

# 3. Pastikan endpoint /api/status terproteksi login (Harus HTTP 401)
curl -s -o /dev/null -w "%{http_code}\n" https://finance.domainanda.com/api/status
```

### Checklist Keamanan Wajib Setelah Login Pertama
1. Buka `https://finance.domainanda.com` dan login sebagai `owner` (password awal di `.env.example` / `migrate.js`).
2. Pastikan indikator status di pojok atas bertuliskan **`PostgreSQL · oda_finance`** (hijau).
3. Buka **⚙️ → 🔑 Ganti Password** dan **wajib ganti password semua akun default** (`owner`, `finance`, `advertiser`, `ndy`).
4. Buka **⚙️ → 🔌 Koneksi & Kredensial** untuk melengkapi:
   - **📗 Backup Google Sheets** (Spreadsheet ID + JSON Service Account, share sheet sebagai Editor)
   - **🔗 Webhook Keluar n8n**
   - **📘 Meta Marketing API**, **✈️ Telegram Bot OTP**, **✨ Google Gemini AI**, **💬 WA Gateway — WAHA**
5. Buka **aaPanel → Security (Firewall)**: pastikan hanya port `22` (SSH), `80`, `443`, dan port panel aaPanel yang terbuka. **Jangan membuka port `3000` atau `5432` ke publik.**

---

## 5. Backup Harian PostgreSQL via aaPanel Cron

1. Buka **aaPanel → Cron → Add Task**.
2. Pilih **Task Type:** `Shell Script`
3. **Name:** `Backup PostgreSQL ODA Finance`
4. **Execution Cycle:** `Every Day` pukul `02:30`
5. **Script Content:**

- **Untuk Opsi A (PostgreSQL Native aaPanel):**
  ```bash
  BACKUP_DIR="/www/backup/oda_finance_pg"
  mkdir -p "$BACKUP_DIR"
  PGPASSWORD="PASSWORD_KUAT_ANDA" pg_dump -h 127.0.0.1 -U oda_admin oda_finance | gzip > "$BACKUP_DIR/oda_finance_$(date +%F_%H%M).sql.gz"
  find "$BACKUP_DIR" -type f -name "*.sql.gz" -mtime +14 -delete
  ```
- **Untuk Opsi B (Docker Compose):**
  ```bash
  BACKUP_DIR="/www/backup/oda_finance_pg"
  mkdir -p "$BACKUP_DIR"
  docker exec oda-finance-db pg_dump -U oda_admin oda_finance | gzip > "$BACKUP_DIR/oda_finance_$(date +%F_%H%M).sql.gz"
  find "$BACKUP_DIR" -type f -name "*.sql.gz" -mtime +14 -delete
  ```

---

## 6. Prosedur Update UI / UX / Fitur Baru

> **Catatan:** Update kode aplikasi **tidak akan menghapus data PostgreSQL** maupun `.env` produksi.

### Jika memakai Opsi A (Node Project aaPanel)
```bash
cd /www/wwwroot/finance.domainanda.com
git pull
npm ci --omit=dev
```
Lalu klik **Restart** pada project `oda-finance` di **aaPanel → Website → Node Project**.

### Jika memakai Opsi B (Docker Compose)
```bash
cd /www/wwwroot/finance.domainanda.com
git pull
docker compose up -d --build app
```

Setelah restart selesai, minta pengguna menekan **`Ctrl + F5`** di browser agar aset CSS/JS terbaru langsung termuat.

---

## 7. Troubleshooting Cepat

| Gejala | Penyebab Umum | Solusi |
|---|---|---|
| Status atas bertuliskan `Mode Preview (In-Memory)` | `DATABASE_URL` salah atau PostgreSQL belum jalan | Cek `DATABASE_URL` di `.env`, pastikan service PostgreSQL running, lalu restart aplikasi. |
| Login berhasil tapi langsung logout saat refresh | Header `X-Forwarded-Proto` belum diteruskan Nginx | Pastikan `proxy_set_header X-Forwarded-Proto $scheme;` ada di konfigurasi Nginx & SSL aktif. |
| Upload Excel Marketplace gagal (`413 Payload Too Large`) | Limit body Nginx terlalu kecil | Tambahkan `client_max_body_size 20M;` di config Nginx aaPanel lalu reload. |
| Gagal simpan kredensial dari menu ⚙️ | File `.env` tidak bisa ditulis oleh user `www` | Jalankan `chown www:www .env && chmod 600 .env`. |
| Melihat log error aplikasi | — | Opsi A: **aaPanel → Node Project → Log** / Opsi B: `docker compose logs -f --tail=100 app`. |
