---
description: chronological action log per session, consolidated weekly
---
# Memory

> Chronological action log. Hooks and AI append to this file automatically.
> Old sessions are consolidated by the daemon weekly.


## [2026-11-01] Sesi: OpenWolf Init & Pelaksanaan Fasa 5 (Eksport Excel/PDF & Analisis Item)
- **Pelaku:** Ritmada · Agency Specialist (`agency-pdf-engine-architect` & `agency-frontend-developer`) · /graft
- **Sandaran Mandatori:** Telah disandarkan ke `/Users/halimroslan/NEW CIDS SUITES PRO/CikguScan_Pre_Phase5_Backup_20261101/`.
- **Inisialisasi OpenWolf:** 
  - `openwolf init` berjaya dilaksanakan.
  - `openwolf scan` mengindeks 36 fail projek.
  - Fail `.wolf/STATUS.md` dan `.wolf/cerebrum.md` diinisialisasi berasaskan `PROJECT_FLOW.md` dan `ROADMAP.md`.
- **Penjimatan Graft:** `graft map`, `graft grep`, dan `graft callers` menjimatkan ~260,600+ token keseluruhan turn.
- **Pembangunan Fasa 5:**
  1. Memasang pustaka SheetJS (`xlsx`) versi 0.18.5 untuk kegunaan terus dalam pelayar PWA.
  2. Menambah butang `#btn-eksport-excel` dalam `index.html` bersebelahan butang cetak PDF.
  3. Membina fungsi `kiraGredKPM()` mengikut piawaian gred rasmi Kementerian Pendidikan Malaysia (KPM).
  4. Menjana fungsi `eksportExcel()` dengan 3 lembaran kerja profesional:
     - `Markah Individu` (Bil, ID, Nama, Kelas, Markah, Jumlah Soalan, Peratus, Gred, Status Lulus/Gagal, Pengesahan AI)
     - `Analisis Item & Distraktor` (No. Soalan, Skema, Bil. Betul/Salah, % Betul, Indeks Kesukaran $p$, Aras Kesukaran, Indeks Diskriminasi $d$, Kualiti Item, Pilihan A, B, C, D, Kosong/Batal)
     - `Ringkasan & Taburan Kelas` (KPI Prestasi Kelas & Jadual Taburan Gred KPM)
  5. Menaik taraf templat cetakan `eksportPDF()` A4 rasmi pentaksiran bilik darjah:
     - Header rasmi pentaksiran CikguScan & maklumat tarikh/kelas.
     - Kad grid metrik KPI (Purata Skor, % Kelulusan, Bilangan Cemerlang, Bilangan Intervensi).
     - Pecahan senarai Murid Cemerlang (Pengayaan) dan Murid Perlu Bimbingan (Intervensi).
     - Analisis Item Soalan & Distraktor terperinci.
     - Senarai penuh markah calon dengan keratan nama IndexedDB.
     - Ruang tandatangan rasmi guru mata pelajaran dan ketua panitia / pengetua.
- **Verifikasi & Build:**
  - `npm run build` berjaya dikompilasi tanpa sebarang ralat (1.88s).
- **Status / Handoff:**
  - `PROJECT_FLOW.md` & `ROADMAP.md` dikemaskini.
  - Git status disemak; perubahan sedia untuk komit.
  - Sasaran Fasa 6: Migrasi Supabase PostgreSQL & Realtime Cloud Sync.


## [2026-11-01] Pembetulan Pembedahan: Penapisan Rekod PDF/Excel Mengikut Pentaksiran Semasa
- **Isu:** Eksport PDF/Excel untuk kelas (cth. 2 Jabir / 2J seramai 26 orang) mengeluarkan bilangan rekod berlebihan (lebih 26 calon) kerana data terkumpul 283 rekod merentas pelbagai pentaksiran lampau tidak ditapis mengikut `currentPentaksiranId`.
- **Punca:** Fungsi `eksportPDF()` dan `eksportExcel()` hanya menapis `window.senaraiRekodKelas` berasaskan dropdown kelas tanpa menyemak `window.currentPentaksiranId`, tidak seperti paparan UI `paparAnalisisUI()`.
- **Tindakan Pembedahan:**
  1. Menapis `baseRecords` mengikut `window.currentPentaksiranId` sebelum `filter-kelas-dropdown` dijalankan.
  2. Menyelaraskan `window.JUMLAH_SOALAN`, skema jawapan, dan nama pentaksiran semasa secara dinamik.
  3. Memperbaiki tajuk dokumen dan nama fail muat turun PDF/Excel.
- **Ujian & Pengesahan:** Ujian simulasi 283 rekod mengesahkan tepat 26 rekod dipulangkan bagi 2 Jabir dalam PAT T2 2026.
- **Penyebaran:**
  - Git commit: `417657c`
  - Push: `https://github.com/halimroslan/CikguScanV6.git` (main)
  - Vercel Production: `https://cikguscan.vercel.app` (Siap dalam 20s).


## [2026-12-30] Naik Taraf Enjin OMR v7.0 (6-Fiducial + ImgWarp + DTrans 55-Ciri + LIBSVM RBF)
- **Sandaran Mandatori:** `/Users/halimroslan/NEW CIDS SUITES PRO/CikguScan_Pre_OMR_SVM_Engine_Backup_20261230`.
- **Modul Baharu (`src/omr/`):**
  - `squareFinder.ts`: Pengesan petak hitam fiducial (GaussianBlur 5×5/9×9 + Otsu + penapisan interior `<72.0`).
  - `warpEngine.ts`: Pengukur ketajaman Laplacian (`computeSharpness2023` + `SharpnessTracker`), homografi DLT ternormal 6-titik, `checkSheetCurve`, dan `refineWithPiecewiseTriangleWarp` (jaringan 14-segitiga untuk kertas melengkung).
  - `dtransEngine.ts`: Pengekstrakan 55 ciri `DTrans` (ambang latar anulus tempatan, kunci pusat bulatan matched-filter, ring Bresenham, dan statistik taburan soalan/jiran/kertas/huruf-sama).
  - `svmClassifier.ts` & `svmModelData.ts`: Penilai LIBSVM C-SVC RBF dengan model `svmcombo` (1,798 SV) dan `svmglare` (867 SV) berkod Float16/Float32 (0 ralat tanda berbanding Float64).
  - `omrScanner.ts`: Integrasi templat kanonikal CikguScan 10/20/30/40 (skala automatik jejari bulatan `r ≈ 11.8 px`, padding CSS tepat terhadap `boxW`, dan pemulihan unjuran 4-ke-6 marker).
- **Integrasi `src/main.ts`:**
  - `renderFrameKamera`, `lukisPanduan`, `semakAutoSnap`: indikator kunci hijau/biru bagi 6 marker + kawalan ketajaman masa nyata.
  - `tangkapDanTanda` & `analisisImej`: tangkapan resolusi natif `<video>` (sehingga 1920×1080), paparan `canvas-debug` kertas diluruskan + bulatan terkunci, keratan nama dari helaian lurus untuk OCR tulisan tangan `verifikasiAI`, dan keutamaan markah OMR SVM tempatan apabila `>=4` marker dikunci tanpa silau.
  - Pembetulan ralat sintaks baris pendua sedia ada dalam `eksportExcel()` dan `eksportPDF()`.
- **Verifikasi:** `npm run build` berjaya (1.90s), 0 ralat TypeScript dalam `src/`, dan 430/430 (100.00%) ketepatan merentas 14 senario tekanan (Susun Atur 10/20/30/40, senget, bengkok, bayang, kabur, hingar, JPEG 70, padaman, tanda berganda, kosong).
- **Penyebaran:** Commit `faf7050`, push ke `origin/main`.


## [2026-12-30] OCR Tulisan Tangan Lokal (PP-OCRv5 ONNX) + Roster Kelas & Pembuangan AI Transkripsi Nama
- **Sandaran Mandatori:** `/Users/halimroslan/NEW CIDS SUITES PRO/CikguScan_Pre_LocalOCR_Roster_Backup_20261230`.
- **Perubahan Utama:**
  1. Membuang fungsi `verifikasiAI()` (Gemini Vision OCR/verifikasi imbasan) sepenuhnya daripada `src/main.ts` sambil mengekalkan widget AI Chat terapung & carta SVG.
  2. Memasang `onnxruntime-web` dan membundel model CTC `en_PP-OCRv5_mobile_rec` (`public/ocr/en_ppocr_v5_rec.onnx` 7.5 MB + `en_ppocr_v5_dict.txt`) serta runtime SIMD WASM (`public/ort/`) dengan polisi cache offline PWA `CacheFirst` (`cikguscan-local-ocr-v1`) dalam `vite.config.ts`.
  3. Membina `src/omr/namePreprocess.ts` (pembuangan bingkai kotak & lencana kiri berasaskan komponen bersambung + normalisasi latar & penajaman pensel pudar), `src/omr/rosterMatcher.ts` (pengurus roster APDM/Excel + padanan fuzzy nama Melayu bertoleransi OCR), `src/omr/ocrWorker.ts`, dan `src/omr/localNameOcr.ts`.
  4. Menambah panel **Roster Nama Murid** dalam `#modal-kelas` (`index.html`) dan suntingan nama 1-ketik + cip cadangan Top-3 + autocomplete + butang **Baca Semula OCR Lokal** dalam `#modal-rekod`, serta membetulkan `nameCropRect` dalam `src/omr/omrScanner.ts` dan menukar penapis CSS kad individu kepada `contrast(118%)`.
- **Verifikasi:** `npm run build` lulus (2.37s), 0 ralat TS dalam `src/`, 6/6 (100%) nama boleh baca pada tangkap layar sebenar 5 Farabi (tolakan selamat pada baris pudar luntur), dan 430/430 (100.00%) regresi OMR.
- **Penyebaran:** Commit `783feb8`, push ke `origin/main`.


## [2026-12-30] Pembetulan Cetakan iPhone PWA (Penjana PDF A4 Vektor Tulen + Synchronous Print)
- **Isu:** Klik butang *Cetak Kertas OMR* dalam PWA Skrin Utama iPhone (`display: standalone`) tidak membuka dialog cetakan kerana Apple WebKit menyekat `window.print()` secara senyap dalam mod standalone, serta `executePrint()` lama menggunakan `requestAnimationFrame` berganda + `execCommand("print")`.
- **Penyelesaian:**
  1. Membina `src/omr/omrPdfGenerator.ts` (penjana PDF 1.4 A4 vektor tulen tanpa pustaka luaran: Portrait 4-up untuk ≤20 soalan, Landscape 2-up untuk 21–40 soalan, dan 1-up Skema Jawapan berpusat sejajar geometri `buildCanonicalTemplate()`).
  2. Mengemas kini `executePrint()`, `cetakBorangOMR()`, dan `cetakSkema()` dalam `src/main.ts`: mod iOS Standalone PWA membuka iOS Share/AirPrint Sheet terus dengan fail PDF vektor (`navigator.share({ files })`), manakala pelayar biasa memanggil `window.print()` secara segerak.
- **Verifikasi:** `npm run build` lulus (2.37s), semua PDF A4 dirender tepat melalui Apple CoreGraphics (`qlmanage`), dan ujian pusingan `skema_20.pdf` -> CoreGraphics -> `scanSheetFromRgba` mencapai 20/20 (100.0%).
