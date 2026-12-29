# Handoff — Runner Checklist (proyek duplikat, rencana backend Neon)

Dokumen ini adalah catatan serah terima dari proyek lama (`repo/`, GitHub `NDC-Cache-SPX/Runner`) ke proyek baru ini. Proyek ini adalah duplikat penuh per 28 Desember 2026; backend masih Google Apps Script (GAS) dan Google Sheets. Rencana berikutnya: ganti backend ke PostgreSQL serverless (Neon) agar lebih cepat.

## 1. Yang sudah dikerjakan di proyek lama

Semua ada di `index.html` dan `README.md` yang disalin ke folder ini:

- Tampilan GitHub Pages satu halaman (`index.html`, CSS dan JS inline). Warna hijau `#0a9d5d` dan aksen biru PIC `#274d8f`.
- Login dua peran:
  - Runner: OPS ID + Nama, dicocokkan ke tab `Petugas`. Hanya melihat task di area stagingnya (nama staging sama dengan atau berawalan area runner) dan tugas dari PIC untuk dirinya.
  - PIC: password dari Script Properties `PIC_PASSWORD` (tidak pernah dikirim ke halaman).
- Sesi login di `sessionStorage` browser, berlaku 6 jam. Semua aksi backend wajib sesi sah; hanya PIC yang boleh impor CSV, bagi tugas, dan kelola runner.
- Impor CSV (maksimum 2 MB): hanya baris dengan `Binded Order Quantity` > 5. Duplikat `Cache Order Task` dalam satu file diabaikan (baris pertama dipakai). Aturan H-1 berlaku untuk data CSV terbaru; `ManualOrders` selalu ikut dan menimpa baris CSV dengan ID sama.
- Checklist centang per task dengan nama pengecek (`Diperiksa Oleh`), timestamp WIB, dan filter status checklist.
- Kategori dari `Task Remark`: `Reguler`, `Paket Tipis`, `Bulky`, `Liquid`, `MESIN`, `KACA`, `AL QUR'AN`; typo satu huruf ditoleransi hanya untuk kata target 5 huruf atau lebih.
- Tab hero per peran:
  - PIC: `Tugas PIC` (default), `Daftar task`, `Ringkasan area`, `Riwayat tugas`.
  - Runner: `Area saya`, `Tugas Saya`, `Ringkasan area`.
- `Tugas PIC`:
  - Klik huruf A/B/C membuka checklist semua staging berawalan huruf itu (tanpa paging). Ada `Centang semua`, `Kosongkan`, pilih runner, `Batas waktu` opsional, lalu `Bagikan task staging tercentang`.
  - Mode `Semua` + pencarian: daftar staging dibatasi 5 per halaman, tombol `Hal X / Y`.
  - `Input runner`: tambah, ubah, hapus runner di tab `Petugas` (aksi `savePetugas`, `deletePetugas`).
  - Tombol `Bagi tugas` per staging: daftar task terbuka (maksimum 500), `Bagikan semua`, `Bagi rata`, `Bagi per operator`, atau `Beri tugas yang dicentang`.
  - Task selesai tidak bisa dibagikan. Membagi ulang task yang sama memperbarui baris `Penugasan` yang ada dan mencatat baris baru di `RiwayatTugas`.
- Filter staging area, filter Binded, fokus area, chip area favorit, salin tautan `?staging=NAMA`, ringkasan shift, beban per staging area, alert task baru (bunyikan bila Binded >= 30), auto-refresh 60 detik.
- Tab lama diganti nama menjadi `Arsip_*` dan tidak dibaca aplikasi.
- `README.md` di folder ini masih menjelaskan backend GAS dan perlu diperbarui setelah backend Neon selesai.

## 2. Arsitektur saat ini (GAS)

- Live frontend: https://ndc-cache-spx.github.io/Runner/
- Repo lama: `NDC-Cache-SPX/Runner`, branch `main`. File di proyek ini adalah salinan dari commit live terakhir (`00b412d`).
- Backend: Apps Script Web App (`repo/Code.gs`), URL `/exec`:
  `https://script.google.com/macros/s/AKfycby_KHKN4Kwvulh-3H1hghGzEILzq_Q3t6iR5se0DJYCo1N-Z2i5uK7BFhUt89iYA07n/exec`
- Spreadsheet ID: `1pI-D9tlHCqPSKDn8gEeavnUCjJ06tD0RZsQpCfIuc7k` ("Runner Checklist").
- Akses Web App tetap `Anyone`; jangan ubah akses selama backend lama masih dipakai.

### Transport yang dipakai frontend sekarang

Frontend GAS tidak memakai `fetch` JSON. Alurnya:

1. `GET /exec?action=bootstrap&requestId=...` dimuat di iframe tersembunyi `#backendFrame`. Backend menjawab HTML berisi `postMessage` (`{app:"cache-order-task", requestId, payload:{ok:true, kind:"bootstrap", csrfToken}}`).
2. Aksi lain dikirim lewat form POST tersembunyi ke iframe yang sama, field: `action`, `requestId`, `csrfToken`, `sessionToken`, `payload` (JSON string). Balasan juga lewat `postMessage`.
3. `csrfToken` berlaku 10 menit dan diperbarui setiap balasan.
4. Semua respons berbentuk `{ok:true, data:...}` atau `{ok:false, error, code?}`; `code:"AUTH"` membuat frontend kembali ke layar login.
5. Nama fungsi yang terikat ke GAS di `index.html`: `configuredBackend()` (validasi URL `script.google.com/macros/s/.../exec`), `googleAppsScriptOrigin()`, `frameUrl()`, `bootstrap()`, `postFormNow()`, `postForm()`, listener `window.addEventListener('message', ...)`.

### Daftar aksi backend (kontrak yang harus dijaga)

| Aksi | Peran | Fungsi GAS | Data |
| --- | --- | --- | --- |
| `bootstrap` (GET) | publik | `doGet` | membuat `csrfToken` |
| `loginRunner` | publik | `loginRunner_` | `{opsId, name}` → `{token, user}` |
| `loginPic` | publik | `loginPic_` | `{password}` → `{token, user}` |
| `getDashboard` | semua sesi | `getDashboardData_` | filter + paging + statistik + `petugas`, `history`, `lastImport`, dll. |
| `setChecklist` | semua sesi | `setChecklist_` | `{taskId, checked, checkerName}` |
| `importCsv` | PIC | `importCsv_` | `{filename, content}`; ganti seluruh isi `CacheOrders` |
| `getStagingTasks` | PIC | `getStagingTasks_` | `{stagingArea}` → task terbuka (maks. 500) |
| `assignTasks` | PIC | `assignTasks_` | `{stagingArea, mode, deadline, groups:[{runnerName, runnerOpsId, ids}]}` |
| `savePetugas` | PIC | `savePetugas_` | `{opsId, name, area, pic, originalOpsId}` |
| `deletePetugas` | PIC | `deletePetugas_` | `{opsId}` |

Bentuk lengkap data `getDashboard` bisa dibaca di `Code.gs` (`getDashboardData_`, mulai baris 196) dan di `index.html` (`renderDashboard`, mulai baris 928).

### Tabel (tab spreadsheet)

- `CacheOrders`: `Cache Order Task`, `Total Order Quantity`, `Binded Order Quantity`, `RTS Order Quantity`, `Staging Area Name`, `Operator`, `Create Time`, `Complete Time`, `Status`, `Task Remark`.
- `ManualOrders`: kolom sama dengan `CacheOrders`; menimpa baris CSV dengan ID sama.
- `Checklist`: `Cache Order Task`, `Paket Tipis Checked`, `Updated At (WIB)`, `Diperiksa Oleh`.
- `ImportLog`: `Imported At (WIB)`, `Filename`, `Rows Imported`, `H-1 Filter Applied`, `H-1 Date`.
- `Petugas`: `OPS ID`, `Nama`, `Staging Area`, `PIC` (beberapa PIC dipisah koma/titik koma/garis miring).
- `Penugasan`: `Cache Order Task`, `OPS ID`, `Ditugaskan Ke`, `Batas Waktu`, `Ditugaskan Oleh`, `Ditugaskan Pada (WIB)`.
- `RiwayatTugas`: `Waktu (WIB)`, `Oleh`, `Staging Area`, `Runner`, `Jumlah Task`, `Mode`, `Batas Waktu`, `Task IDs`, `OPS ID`.

Semua waktu ditulis sebagai teks `yyyy-MM-dd HH:mm:ss` WIB. Operator dibersihkan dari awalan `[...] `. `ManualOrders` tidak boleh punya ID duplikat.

### Catatan operasional

- `savePetugas`/`deletePetugas` ditambahkan di `Code.gs` pada review sebelumnya. Belum dikonfirmasi apakah user sudah menyalin `Code.gs` terbaru ke Apps Script, menjalankan `setupBackend()`, dan deploy New version. Fitur checklist huruf memakai aksi lama (`getStagingTasks` + `assignTasks`) sehingga tidak butuh deploy baru.
- Password PIC diatur lewat `setupBackend()` atau `setPicPassword('...')` di editor Apps Script.

## 3. Rencana: backend Neon (PostgreSQL) + API serverless

Tujuan: respons lebih cepat dan tidak bergantung pada antrean `LockService`, `CacheService` (batas 100 KB), serta pembacaan seluruh sheet.

### Arsitektur target yang disarankan

- Database: Neon Postgres (satu project, satu database).
- API: fungsi serverless (misalnya Vercel Functions atau Cloudflare Workers) yang menjadi pengganti `Code.gs`. Frontend GitHub Pages tetap statis dan memanggil API lewat `fetch` JSON.
- Frontend: `index.html` di proyek ini; ganti lapisan transport GAS (`iframe`/`postMessage`) dengan `fetch` ke API baru, tetapi pertahankan bentuk data agar fungsi render tidak banyak berubah.
- Jangan menaruh kredensial database di frontend. Frontend hanya memanggil API; API memegang `DATABASE_URL`.

### Rancangan tabel Postgres (usulan awal)

- `orders`: `id text primary key` (Cache Order Task), `total int`, `binded int`, `rts int`, `staging_area text`, `operator text`, `create_time text`, `complete_time text`, `status text`, `task_remark text`, `source text` (`csv`/`manual`), `imported_at text`.
  - Alternatif: dua tabel terpisah (`cache_orders`, `manual_orders`) agar mirip spreadsheet; tetapi satu tabel dengan `source` lebih mudah di-query dan di-index. Aturan "manual menimpa csv" cukup diterapkan saat impor.
  - Index: `lower(staging_area)`, `status`, `(imported_at)`.
- `checklist`: `task_id text primary key references orders(id)`, `checked boolean`, `updated_at text`, `checked_by text`.
- `import_log`: `id serial primary key`, `imported_at text`, `filename text`, `rows_imported int`, `h1_applied boolean`, `h1_date text`.
- `petugas`: `ops_id text primary key`, `name text`, `area text`, `pic text` (atau array), `created_at`, `updated_at`.
- `assignments`: `task_id text primary key references orders(id)`, `ops_id text`, `runner_name text`, `deadline text`, `assigned_by text`, `assigned_at text`.
  - Index: `ops_id`.
- `history`: `id bigserial primary key`, `time text`, `by_name text`, `staging_area text`, `runner_name text`, `task_count int`, `mode text`, `deadline text`, `task_ids text[]` (atau `text`), `ops_id text`.
- `sessions` (bila sesi disimpan di database): `token text primary key`, `user jsonb`, `expires_at timestamptz`. Alternatif lebih praktis: token acak yang ditandatangani (HMAC) tanpa tabel sesi, atau paket cookie httpOnly. Keputusan diserahkan saat implementasi.

Gunakan `DATABASE_URL` (connection string Neon, pooled) sebagai environment variable API. Siapkan juga `PIC_PASSWORD` dan origin yang diizinkan (`https://ndc-cache-spx.github.io`) di environment API.

### Pemetaan aksi ke endpoint

Buat endpoint dengan perilaku yang sama seperti tabel aksi di bagian 2 (nama dan bentuk respons dipertahankan), misalnya `POST /api/{action}` atau satu endpoint `POST /api` dengan field `action`. Untuk sementara `csrfToken` bisa dipertahankan atau diganti perlindungan CORS + token sesi. Yang penting frontend cukup diubah di satu lapisan klien API.

Aturan bisnis yang wajib disalin dari `Code.gs`:

- Impor CSV: validasi ukuran (2 MB), `Binded > 5`, duplikat ID diabaikan, aturan H-1 (`shouldApplyH1_`), transaksi ganti data `source='csv'` tanpa menghapus centang, `ManualOrders`, dan log impor.
- `getDashboard`: filter (search, kategori, status, staging, checklist, Binded, `assignedToMe`), paging 100, statistik, daftar staging + pengecek + `assignedTo`, beban runner, riwayat 30 terbaru, `lastImport`.
- Otorisasi: runner hanya area stagingnya (`staging = area` atau berawalan `area`, huruf besar) atau task yang ditugaskan ke OPS ID-nya; runner tidak boleh impor/bagi tugas/kelola petugas.
- Centang: PIC memakai nama pengecek dari payload; runner selalu memakai nama sesi. Task harus ada di data dan boleh diakses runner.
- Pembagian tugas: hanya task terbuka di staging yang dipilih, satu `Penugasan` per task (upsert), satu baris riwayat per grup runner. Deadline `JJ:MM` atau kosong.
- Kategori dan normalisasi waktu mengikuti fungsi di `Code.gs` (`classifyCategories_`, `normalizeWibTimestampText_`, dll.).

### Migrasi data dari Google Sheets

1. Ekspor 7 tab ke CSV/JSON (bisa lewat Apps Script sementara atau menu File → Download).
2. Impor ke Postgres dengan skrip sekali jalan; jaga ID task persis sama.
3. Bandingkan jumlah baris dan beberapa agregat (jumlah task per staging, jumlah centang, jumlah penugasan) antara GAS dan Neon.
4. Jalankan halaman dengan backend Neon di samping backend GAS; setelah cocok, arahkan frontend live ke Neon. GAS lama tetap ada sebagai cadangan sampai yakin.

### Langkah berikutnya

1. Tentukan platform API (Vercel Functions direkomendasikan karena repo sudah terhubung ke GitHub dan frontend statis) dan buat database Neon.
2. Tulis skema SQL + skrip seed/migrasi.
3. Tulis API dengan kontrak aksi yang sama.
4. Ubah lapisan transport di `index.html` dari iframe GAS ke `fetch` JSON.
5. Uji dengan data asli, lalu perbarui `README.md` dan deploy.

## 4. Status repo ini

- Folder ini adalah proyek terpisah (repo git sendiri, belum punya remote) dan tidak mengubah proyek lama.
- URL live dan repo GitHub lama belum diubah.
- Backend Neon sudah dibuat (lihat bagian 5): skema SQL, skrip migrasi, API Vercel Functions, dan transport frontend `fetch` JSON.
- Frontend default memakai `backendMode: 'neon'`; backend GAS lama tetap tersedia lewat `backendMode: 'gas'`.

## 5. Backend Neon (sudah dibuat)

### Isi file baru

- `db/schema.sql`: tabel `orders`, `checklist`, `import_log`, `petugas`, `assignments`, `history`, `sessions` + index.
- `lib/`: `app.js` (dispatcher aksi), `actions.js` (semua aksi), `dashboard.js` (getDashboard, port dari `getDashboardData_`), `store.js`, `auth.js` (sesi di tabel `sessions`, CSRF HMAC), `csv.js`, `categories.js`, `time.js`, `db.js`, `config.js`.
- `api/index.js`: handler `POST /api` (body `{action, payload, csrfToken, sessionToken}`); `GET /api?action=bootstrap` juga didukung. Bisa dipakai sebagai Vercel Function atau dibungkus server Node biasa.
- `server.js`: server HTTP Node standar (`node:http`) tanpa Vercel. Meneruskan semua path ke handler `api/index.js`; port dari `PORT` (default 3000).
- `scripts/apply-schema.mjs`: menjalankan `db/schema.sql`.
- `scripts/migrate-from-sheets.mjs`: impor CSV per tab spreadsheet ke Postgres (mengganti semua isi tabel).
- `.env.example`: daftar environment variable.

Kontrak aksi sama dengan `Code.gs`: `bootstrap`, `loginRunner`, `loginPic`, `getDashboard`, `setChecklist`, `importCsv`, `getStagingTasks`, `assignTasks`, `savePetugas`, `deletePetugas`. Respons tetap `{ok:true,data}` atau `{ok:false,error,code?}` dengan `csrfToken` baru di tiap balasan.

### Setup

1. Buat project Neon, ambil connection string pooled (`postgresql://...-pooler...`).
2. Isi environment variable di Vercel (Project Settings → Environment Variables), dan di `.env` untuk lokal: `DATABASE_URL`, `PIC_PASSWORD`, `SESSION_SECRET` (nilai acak panjang), `ALLOWED_ORIGINS` (default `https://ndc-cache-spx.github.io,http://localhost:3000,http://127.0.0.1:3000`).
3. Terapkan skema: `DATABASE_URL=... npm run db:schema`.
4. Ekspor 7 tab spreadsheet ke CSV (`File → Download → Comma-separated values`) dengan nama: `CacheOrders.csv`, `ManualOrders.csv`, `Checklist.csv`, `ImportLog.csv`, `Petugas.csv`, `Penugasan.csv`, `RiwayatTugas.csv` di folder `sheets-export/`.
5. Uji tanpa database: `npm run db:migrate:check`; lalu terapkan: `DATABASE_URL=... npm run db:migrate`.
6. Jalankan API di hosting pilihan Anda. Frontend tetap di GitHub Pages.
   - **Hosting Node biasa** (Railway, Render, VPS, cPanel Node, dll.): unggah seluruh isi folder ini, set environment variable `DATABASE_URL`, `PIC_PASSWORD`, `SESSION_SECRET`, `ALLOWED_ORIGINS`, lalu jalankan `npm install --omit=dev` dan `npm start` (menjalankan `node server.js`). Hosting memberi port lewat `PORT`; server mendengar di `0.0.0.0`. URL API menjadi `https://domain-anda/api` atau `https://domain-anda/` (semua path dilayani).
   - **Lokal**: isi `.env` (salin dari `.env.example`), lalu `npm run start:env`.
   - **Vercel Functions**: lihat bagian "Deploy API ke Vercel" di bawah; `api/index.js` sudah berbentuk `handler(req, res)`.
7. Setelah URL API tersedia, isi `APP_CONFIG.backendUrl` di `index.html` dengan URL HTTPS penuh (mis. `https://api-anda.example/api`). Frontend GitHub Pages tidak memakai jalur relatif `/api`. Pastikan `https://ndc-cache-spx.github.io` ada di `ALLOWED_ORIGINS`.
8. Cadangan: ubah `APP_CONFIG.backendMode` menjadi `'gas'` untuk kembali memakai backend Apps Script lama.

### Deploy API ke Vercel (langsung dari source)

- Project Vercel: `runner-neon-api`, team `ndc-cache` (pemilik akun sarifudin.suhri@spxexpress.com).
- URL produksi: `https://runner-neon-api-ndc-cache.vercel.app/api` (alias `https://runner-neon-api.vercel.app/api`).
- Deploy memakai source asli di folder ini: `api/index.js` dan `lib/*.js`. Tidak ada loader env atau kode terkompresi di environment variable.
- `.vercelignore` membatasi file yang diunggah ke `api/`, `lib/`, `package.json`, dan `package-lock.json`. Jangan ganti dengan pola whitelist `*` + `!` karena Vercel tetap melewatkan isi folder `lib/`.
- Environment variable project hanya empat: `DATABASE_URL`, `PIC_PASSWORD`, `SESSION_SECRET`, `ALLOWED_ORIGINS` (semua untuk Production dan Preview). Env `RN_API_1..8` sudah dihapus.
- Token Vercel disimpan sebagai project secret `VERCEL_TOKEN` di Freebuff; jangan tulis token di file atau chat.
- Langkah deploy dari folder `runner-neon/`:

  ```bash
  npx --yes vercel@latest link --yes --project runner-neon-api --scope ndc-cache --token "$VERCEL_TOKEN"
  npx --yes vercel@latest deploy --prod --yes --token "$VERCEL_TOKEN"
  ```

- Setelah deploy, uji di URL produksi: `GET /api?action=bootstrap` harus `ok:true` dengan `csrfToken`, lalu `POST /api` dengan `action: "loginPic"` harus `ok:true` dan `role: "pic"`. Bila env var diubah, deploy ulang agar nilai baru dipakai.
- Catatan: `vercel link` membuat `.env.local` (sudah diabaikan git). Jangan di-commit.

### Menguji API di server Node lokal

1. Isi `.env` di folder ini: `DATABASE_URL`, `PIC_PASSWORD`, `SESSION_SECRET`, `ALLOWED_ORIGINS`.
2. Jalankan `npm run start:env` (atau `PORT=8080 node --env-file=.env server.js`). Server mencetak `API Runner Checklist berjalan di http://0.0.0.0:3000/api`.
3. Uji dari terminal lain:

   ```bash
   # 1) bootstrap: ambil csrfToken
   curl -s "http://localhost:3000/api?action=bootstrap"

   # 2) login PIC (ganti PASSWORD_PIC dengan isi PIC_PASSWORD; pakai csrfToken dari langkah 1)
   curl -s -X POST http://localhost:3000/api \
     -H 'Content-Type: application/json' \
     -H 'Origin: http://localhost:3000' \
     -d '{"action":"loginPic","payload":{"password":"PASSWORD_PIC"},"csrfToken":"<csrf>"}'

   # 3) getDashboard (pakai token dari langkah 2 dan csrfToken baru dari balasannya)
   curl -s -X POST http://localhost:3000/api \
     -H 'Content-Type: application/json' \
     -d '{"action":"getDashboard","payload":{"pageSize":5},"csrfToken":"<csrf>","sessionToken":"<token>"}'
   ```

4. Login dari halaman `index.html`: biarkan API di port 3000, jalankan server statis di port lain (mis. `python3 -m http.server 5500`), arahkan `APP_CONFIG.backendUrl` di salinan lokal `index.html` ke `http://localhost:3000/api`, lalu buka `http://localhost:5500`. Pastikan `http://localhost:5500` ada di `ALLOWED_ORIGINS` selama uji lokal.
5. Jika diuji lewat `curl` tanpa header `Origin`, CORS tidak berpengaruh. Header `Origin` hanya perlu untuk panggilan dari browser.
6. Sesi uji yang dibuat saat mencoba login bisa dihapus dengan `delete from sessions;` di Neon jika perlu.

### Catatan migrasi data

- Ekspor CSV harus memakai nilai yang tampil apa adanya. Timestamp di GAS disimpan sebagai teks `yyyy-MM-dd HH:mm:ss`, jadi ikut terbawa saat ekspor.
- ID task dipertahankan persis. Duplikat ID di `CacheOrders` diambil baris pertama (dicatat di ringkasan); duplikat di `ManualOrders` membuat migrasi gagal.
- `sessions` ikut dikosongkan, jadi semua pengguna perlu login ulang setelah migrasi.
- Setelah migrasi, bandingkan jumlah baris dan angka di dashboard antara GAS dan Neon sebelum mengarahkan pengguna.
