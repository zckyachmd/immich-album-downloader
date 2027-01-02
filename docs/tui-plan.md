# Rencana implementasi TUI Immich Album Downloader

## Catatan implementasi

Operasi koneksi, pratinjau, transfer, riwayat, dan verifikasi dijalankan dalam proses worker terpisah. Setiap worker memakai scope dan token pembatalan yang baru sehingga perpindahan profil serta resume setelah pembatalan tidak memakai ulang state global. Kunci sesi dikirim melalui IPC.

CA privat diterapkan per worker melalui `NODE_EXTRA_CA_CERTS`, dengan trust store sistem dan pemeriksaan hostname tetap aktif. Folder yang dipilih di TUI diteruskan sebagai tujuan eksplisit. `DEFAULT_OUTPUT` menjadi nilai awal setup jika tersedia. Ctrl+F membuka penjelajah folder dan Tab melengkapi path.

[Galeri 42 layar](tui-design.html) menjadi acuan visual rilis pertama. Target pengguna baru adalah sampai ke daftar album dalam satu menit setelah API key siap. Pengguna lama bisa langsung memilih album atau melanjutkan pekerjaan dari dashboard.

## 1. Fondasi terminal dan integrasi CLI

- Tambahkan perintah `tui` di `src/cli/program.ts`. Jalankan TUI tanpa argumen hanya saat stdin dan stdout berupa TTY dan CI tidak aktif. Pertahankan bantuan untuk pemanggilan tanpa argumen di luar kondisi tersebut. Tolak `tui` dengan mode JSON atau noninteraktif sebelum mengubah terminal.
- Muat modul `src/tui/` saat diperlukan. Mulai dengan prototipe dashboard menggunakan API terminal Node dan pembaruan per baris. Uji lebar Unicode, input tempel, resize, dan pemulihan terminal sebelum memilih dependensi tambahan.
- Pisahkan navigasi, tampilan, dan operasi asinkron. Satu layar memiliki fokus keyboard pada satu waktu. Batalkan permintaan yang sudah tidak relevan saat profil atau layar berubah.
- Gunakan layar alternatif selama sesi. Pulihkan mode input, kursor, dan layar saat keluar normal, terjadi kesalahan, atau menerima sinyal. Uji dengan pseudo-terminal dan proses CLI terkompilasi.

## 2. Setup dan profil

- Gunakan validasi URL, API key, direktori, koneksi dan penyimpanan dari wizard CLI. Ekstrak operasi bersama dari `src/cli/program.ts` agar kedua antarmuka memakai aturan yang sama.
- Deteksi bahasa terminal, gunakan Inggris sebagai fallback, dan simpan pilihan Inggris atau Indonesia terpisah dari kredensial. Siapkan terjemahan sejak layar pertama.
- Isi folder dengan default CLI. Dukung Tab untuk melengkapi path, penjelajah folder, dan konfirmasi pembuatan folder. Sarankan nama profil yang unik dan bisa diedit.
- Masker API key sejak input pertama. Setelah validasi, tampilkan status koneksi dan pilihan penyimpanan. Default hanya untuk sesi ini. Jelaskan bahwa penyimpanan lokal memakai file privat tanpa enkripsi. Pertahankan key di memori untuk langsung membuka album, lalu lepaskan saat keluar atau berganti profil.
- Sediakan tambah, edit, pilih, logout, dan hapus profil. Gunakan aturan `ProfileStore`, termasuk logout sebelum mengganti URL. Tampilkan pesan pemulihan sesuai kegagalan koneksi, izin, versi server, atau folder.

## 3. Dashboard dan pratinjau

- Gunakan daftar album dari klien Immich. Fokus dan pilihan mengikuti UUID. Tampilkan nama, jumlah aset, potongan UUID untuk duplikat, dan waktu pembaruan bila tersedia. Gunakan `I` untuk detail lengkap dan Enter untuk pratinjau.
- Gunakan Space untuk memilih, Ctrl+A untuk semua hasil filter, dan A untuk seluruh koleksi dengan konfirmasi. Tampilkan jumlah pilihan di luar filter. Pertahankan pilihan saat mencari dan cocokkan lagi dengan daftar terbaru sebelum membuat rencana.
- Tampilkan pekerjaan yang bisa dilanjutkan di atas daftar. Gunakan riwayat untuk memilih pekerjaan lain.
- Gunakan jalur dry-run untuk pratinjau tanpa penulisan media atau jurnal. Tampilkan tujuan, jumlah file baru, terverifikasi, konflik, dan ukuran bila tersedia. Konfirmasi sebelum menjalankan transfer. Periksa ulang kondisi lokal saat eksekusi.

## 4. Transfer, pemulihan, dan verifikasi

- Gunakan `executeDownload` dari `src/app.ts`. Tambahkan callback progres opsional di `src/lib/download.ts` dan jalur streaming. Pertahankan logger CLI sebagai default. Kirim jumlah file, status, dan byte per transfer melalui data terstruktur. Batasi frekuensi render dan selalu tampilkan hasil terakhir.
- Tampilkan progres keseluruhan berdasarkan file, kecepatan, dan estimasi jika tersedia. Tampilkan aktivitas terkini dengan L. Gunakan indikator tanpa persentase untuk file yang ukuran totalnya belum diketahui.
- Esc membuka konfirmasi. Ctrl+C meminta penghentian aman langsung melalui mekanisme pembatalan yang ada. Tunggu penyelesaian jurnal sebelum menampilkan ringkasan.
- Gunakan ID pekerjaan dan cakupan profil serta tujuan yang tepat untuk resume. Pertahankan pilihan asli. Tampilkan penyebab kegagalan, path konflik, dan tindakan pemulihan. Gunakan aturan transfer yang melindungi file lokal dari penimpaan.
- Gunakan pembacaan jurnal dan verifikasi lokal yang sudah ada. Tampilkan file cocok, hilang, berubah, dan konflik. Pemeliharaan jurnal tetap melalui CLI.

## 5. Pengaturan dan penyelesaian visual

- Gunakan nilai efektif dari konfigurasi runtime. Sediakan folder, transfer paralel, timeout, percobaan ulang, dan CA privat. Tampilkan cakupan perubahan sebelum menyimpan. Validasi dengan aturan CLI dan uji koneksi setelah perubahan CA.
- Gunakan tema terminal dengan aksen amber untuk fokus, tanda pilihan terpisah, dan pintasan kontekstual. Pada 80 × 24 gunakan dua panel. Di bawah lebar tersebut tampilkan satu panel bergantian. Pastikan mode tanpa warna tetap membedakan fokus dan pilihan.
- Cocokkan setiap layar dengan galeri. Uji terminal lokal, SSH, dan Docker interaktif. Periksa nama panjang, karakter lebar, resize, serta navigasi keyboard saat transfer aktif.

## Kriteria penerimaan

- Jalankan `npm run typecheck` dan `npm test` pada Node 24 dan 26. Uji juga paket terkompilasi dengan stdin atau stdout dialihkan, CI, JSON, dan perintah CLI lama.
- Uji setup baru, key hanya untuk sesi, profil tersimpan, serta perbaikan input setelah gagal. Pastikan key tidak muncul dalam output, log, atau riwayat input.
- Dengan server uji terisolasi, pilih beberapa album, periksa pratinjau, batalkan transfer, buka ulang TUI, lanjutkan pekerjaan, dan verifikasi file. Ulangi dengan konflik lokal dan pastikan isi file tetap sama.
- Ukur waktu setup mulai dari layar pertama hingga daftar album siap. Catat waktu respons server terpisah. Periksa semua layar dalam kedua bahasa, termasuk tampilan tanpa warna dan terminal 40 × 24.

## 6. Urutan pengerjaan dan batas perubahan

Setiap paket di bawah bisa ditinjau terpisah. Pertahankan jalur CLI lama selama pengembangan. Aktifkan perintah publik dan peluncuran otomatis pada paket terakhir, setelah alur utama lulus uji. Nama modul baru di bawah adalah usulan lokasi implementasi.

| Paket | Bergantung pada | Perubahan utama | Selesai ketika |
| --- | --- | --- | --- |
| 01 | — | Terminal, navigasi, tampilan contoh, terjemahan | Dashboard menerima input keyboard dan pulih setelah resize, keluar, atau error |
| 02 | 01 | Pembatalan per operasi dan keluaran terstruktur | Dua operasi berurutan bisa berjalan setelah operasi pertama dibatalkan |
| 03 | 02 | Setup, profil, folder, kredensial | Profil baru sampai ke daftar album dengan key sesi atau key tersimpan |
| 04 | 03 | Album, pencarian, pilihan, detail | Seluruh mode pilihan menghasilkan UUID yang tepat |
| 05 | 04 | Pratinjau lokal baca-saja | Jumlah file sesuai fixture, tanpa perubahan media atau jurnal |
| 06 | 05 | Transfer, progres, aktivitas, penghentian | Ringkasan sama dengan jurnal pada sukses, konflik, kegagalan, dan pembatalan |
| 07 | 06 | Riwayat, resume, verifikasi | Lanjutkan pekerjaan yang tepat setelah batal dalam sesi yang sama dan setelah restart |
| 08 | 03, 07 | Pengaturan, CA privat, diagnostik | Nilai efektif dipakai oleh semua permintaan dalam sesi |
| 09 | 01–08 | Integrasi Commander, dokumentasi, QA paket | Seluruh kriteria penerimaan terpenuhi pada build distribusi |

### 01 — Terminal dan navigasi

- Buat `src/tui/session.ts` sebagai pemilik sesi, `terminal.ts` untuk I/O, `navigation.ts` untuk transisi, `messages.ts` untuk terjemahan, dan `screens/` untuk layar. Mulai dengan data fixture dashboard. Gunakan satu fungsi render per layar yang menerima model tampilan dan dimensi, lalu menghasilkan baris teks bergaya. Pisahkan pengukuran teks dari kode ANSI.
- Gunakan `readline.emitKeypressEvents` untuk tombol dan mode raw pada stdin. Tangani bracketed paste sebagai satu input, termasuk saat pembatas terbagi antarchunk. Abaikan karakter kontrol dan baris baru dalam input satu baris. Batasi ukuran tempelan sebelum memprosesnya. Jangan kirim isi tempelan ke handler shortcut.
- Ukur grapheme dengan `Intl.Segmenter` dan lebar sel dengan pustaka yang menangani karakter lebar. Potong di batas grapheme. Uji emoji gabungan, aksen, CJK, nama album kosong, dan nama sangat panjang. Buang karakter kontrol terminal dan kontrol arah teks dari semua data eksternal sebelum render. Gunakan UUID asli untuk tindakan.
- Masuk layar alternatif setelah pemeriksaan TTY. Simpan mode raw awal. Gunakan `try/finally` untuk melepas listener, menghentikan timer, memulihkan mode input, mematikan bracketed paste, menampilkan kursor dan kembali ke layar normal. Cleanup harus aman dipanggil dua kali. Uji juga kegagalan di tengah inisialisasi.
- Render ulang baris yang berubah. Saat resize, hitung ulang viewport dan gambar penuh. Pertahankan item yang difokuskan dan posisi kursor input. Tangani backpressure stdout dengan menggabungkan pembaruan sampai drain. Hindari menulis karakter yang menyebabkan scroll di pojok kanan bawah.
- Pada 80 × 24, gunakan 2 baris header, 20 baris konten dan 2 baris pintasan. Dashboard memakai 48 kolom daftar dan 32 kolom detail. Pada 40–79 kolom, gunakan satu panel dan tombol I untuk detail. Pada tinggi di bawah 24, gulir konten dan prioritaskan tindakan utama. Di bawah 40 × 12, tampilkan petunjuk resize dan tombol keluar. Transfer yang sedang berjalan tetap berlangsung.
- Gunakan warna terminal default dan aksen amber bila tersedia. Dalam mode tanpa warna, gunakan penanda fokus eksplisit dan kotak pilihan. Gunakan teks sederhana bila glyph tidak tersedia. Tampilkan label dan pintasan dari katalog pesan yang sama dengan handler keyboard.
- Simpan bahasa dalam file preferensi khusus TUI di `resolveAppPaths().config`, dengan versi skema dan nilai `id` atau `en`. Gunakan helper file privat dan lock dari `src/config/privateFiles.ts`. Jika baca atau tulis gagal, gunakan pilihan sesi dan tampilkan pesan. Jangan simpan input, token, atau riwayat pencarian.

**Keputusan pustaka.** Uji prototipe terlebih dahulu dengan Node. Jika input tempel, lebar sel, atau pemulihan terminal gagal, evaluasi pustaka yang menangani masalah tersebut dan ulangi fixture yang sama. Catat keputusan dan hasil uji sebelum menerapkan pola ke semua layar. Jika menambah dependensi runtime, deklarasikan langsung di package.json dan perbarui lockfile.

### 02 — Operasi asinkron, log, dan pembatalan

- Satu sesi menjalankan maksimal satu operasi utama. Simpan ID operasi, jenis, fase, dan pembatalannya. Saat hasil tiba, cek ID dan profil aktif sebelum memperbarui layar. Tunggu cleanup operasi lama sebelum membuka jurnal atau menjalankan transfer baru.
- `src/lib/cancellation.ts` memiliki token global yang tetap batal setelah dipakai. Tambahkan pembuat token per operasi. Teruskan token opsional ke `executeDownload`, `runDownloader`, `downloadAlbum`, `transferAsset`, `verifyTransferProofs`, pembacaan jurnal dan transport Immich. Gunakan token lama sebagai default CLI. Pastikan request metadata, retry, stream, hashing dan lock memakai token yang sama. Jangan reset token global.
- Pisahkan registrasi sinyal CLI dari operasi TUI. TUI menangani Ctrl+C dalam raw mode, SIGINT dan SIGTERM melalui satu jalur. Pada transfer, pembatalan pertama meminta penghentian aman. Sinyal penghentian proses menunggu cleanup lalu keluar dengan kode yang sesuai. Hindari listener ganda saat beberapa pekerjaan dijalankan.
- Tambahkan mekanisme pengalihan log selama sesi di `src/lib/logger.ts`. Audit semua penulisan langsung ke stdout/stderr di jalur yang dipanggil. Redaksi dilakukan sebelum pesan masuk daftar aktivitas. Pulihkan pengaturan logger dalam finally. Hindari memanggil Commander dari layar atau membaca teks progres CLI.
- Uji pembatalan ketika menunggu metadata, retry, lock, dan stream. Pastikan listener dilepas, tidak ada callback lama yang mengubah layar, serta pekerjaan berikutnya bisa berjalan tanpa restart.

### 03 — Setup dan profil

1. Ekstrak validasi bersama dari `setupWizard` dan `login` di `src/cli/program.ts`. Gunakan `normalizeBaseUrl`, `validateApiKey`, `resolveOutputPath`, dan `checkHealthOrThrow`. Kembalikan daftar album yang sudah diperoleh saat validasi untuk menghindari request kedua. Gunakan versi terstruktur dari klien Immich untuk label server.
2. Tampilkan URL, key, folder default `./downloads` yang sudah di-resolve, dan nama profil. Sarankan nama dari hostname, sesuaikan dengan aturan ProfileStore, dan tangani benturan nama tanpa mengganti profil lama. Gunakan pemeriksaan HTTPS dan override HTTP lokal yang sama dengan CLI.
3. Folder picker hanya membaca direktori. Tampilkan path absolut sebelum membuat folder. Gunakan validasi keamanan jalur yang sama dengan transfer. Bila folder belum ada, minta persetujuan sebelum membuatnya. Tangani direktori tidak bisa dibaca, symlink yang ditolak, dan folder berubah setelah dipilih.
4. Validasi koneksi sebelum memanggil `ProfileStore.add`. Enter pada pilihan penyimpanan menyimpan profil dan membuka album. Jika gagal, pertahankan draft yang aman dan arahkan fokus ke field terkait. Jika pengguna kembali mengubah URL, hapus key sebelumnya dan batalkan hasil validasi lama.
5. Tambahkan jalur kredensial sesi internal pada `resolveRuntimeConfig`. Gunakan key yang divalidasi untuk profil yang tepat dan tetap jalankan `configureStateScope` dengan ID profil. Jangan memakai mode ephemeral untuk profil tanpa key tersimpan. Pertahankan pemeriksaan konflik sumber kredensial. Jika sumber environment aktif, tampilkan sumbernya dan hindari prompt yang akan diabaikan.
6. Simpan key hanya di konteks sesi privat, terpisah dari state layar. Field menampilkan masker tetap. Hapus referensi saat berganti profil, logout, batal setup, dan keluar. Jangan memasukkan key ke argv, environment, pesan error, snapshot, atau file preferensi.
7. Pada startup dengan profil aktif, gunakan kredensial yang tersedia. Jika tidak ada, tampilkan login. Bila koneksi gagal, sediakan coba lagi, ubah profil, atau ganti profil. Setelah profil dihapus, pilih profil lain atau kembali ke setup. Gunakan `ProfileStore.use/edit/logout/remove` untuk perubahan yang sama dengan CLI.

### 04 — Album dan pilihan

- Gunakan `getAlbums` atau hasil validasi sebelumnya. Simpan daftar berdasarkan UUID, teks pencarian, UUID fokus, posisi viewport, dan set UUID pilihan. Filter lokal mengikuti pencarian substring tanpa membedakan huruf besar kecil seperti CLI. Hitung duplikat dari keseluruhan daftar. Perpanjang potongan UUID bila masih ambigu.
- Space mengubah pilihan item fokus. Ctrl+A menambahkan semua hasil filter. A meminta konfirmasi seluruh koleksi. Simpan daftar UUID konkret saat pengguna mengonfirmasi agar album yang baru muncul tidak ikut terunduh. Enter hanya membuka pratinjau jika ada pilihan. I membuka detail. Esc keluar dari pencarian sebelum kembali ke layar sebelumnya.
- Saat refresh, pertahankan pilihan yang masih ada dan beri tahu pengguna jika ada album yang hilang. Jika profil berubah, kosongkan daftar dan pilihan. Jika tujuan berubah, batalkan pratinjau dan muat ulang riwayat untuk cakupan baru.
- Uji daftar kosong, filter kosong, judul duplikat, UUID mirip, 10.000 album, serta pemilihan lintas filter. Pastikan judul dan data detail selalu sesuai item fokus.

### 05 — Pratinjau yang sesuai dengan transfer

**Kesenjangan saat ini.** `src/core/downloader.ts` pada jalur dry-run hanya menghitung anggota album. `src/lib/download.ts` memeriksa file dan bukti lokal saat menjalankan transfer. TUI membutuhkan pemeriksaan baca-saja tambahan.

- Ekstrak pemilihan album dan enumerasi anggota lengkap dari `runDownloader`. Gunakan fungsi bersama `albumComponent`, `assetComponents`, `plannedOriginal` dan `expectedSize` untuk menyusun rencana dan menjalankan transfer. Jangan membuka pekerjaan durable saat pratinjau.
- Buat `src/core/preview.ts` yang menerima konfigurasi efektif dan UUID pilihan. Kembalikan jumlah album, jumlah file, ukuran yang diketahui, jumlah file tanpa ukuran, jumlah baru, terverifikasi, konflik dan rincian konflik. Tampilkan progres pemeriksaan jika banyak file perlu di-hash.
- Gunakan `withReadJournal` untuk membaca bukti yang sudah ada. Ekstrak pemeriksaan `TransferState.matches` menjadi fungsi bersama dengan kunci album, aset, path, identitas sumber, ukuran, dan SHA-256. Tanpa jurnal, file yang sudah ada diklasifikasikan sebagai konflik. Folder yang belum ada bisa dipratinjau tanpa membuatnya. Bedakan kondisi tidak ada dari akses ditolak.
- Gunakan `inspectExisting` setelah validasi path baca-saja. Pisahkan pemeriksaan direktori dari `prepareAlbumDirectory` yang membuat folder. Jika ada path tidak aman atau jurnal tidak dapat dibaca, hentikan pratinjau dengan alasan yang jelas. Jangan menandai file sebagai baru setelah kegagalan pemeriksaan.
- Pratinjau hanya berlaku untuk kombinasi profil, tujuan, UUID, dan opsi yang ditampilkan. Ulangi pratinjau ketika kombinasi berubah. Sebelum transfer, bandingkan daftar anggota dan identitas sumber dengan snapshot yang dikonfirmasi. Jika berubah, minta konfirmasi baru. Tetap jalankan pemeriksaan file aktual saat transfer.
- Uji fixture berisi file baru, file cocok, file berubah dengan ukuran sama, file asing, nama bertabrakan, ukuran tak diketahui, jurnal kosong, dan WAL aktif. Bandingkan isi media dan jurnal sebelum serta sesudah pratinjau. Pastikan CLI dry-run tetap memakai format hasil lama.

### 06 — Progres dan hasil transfer

Tambahkan observer opsional sebagai parameter internal, terpisah dari argumen CLI. Gunakan event berikut sebagai kontrak awal.

| Event | Data minimum | Waktu pengiriman |
| --- | --- | --- |
| job-start | jobId, planned, missing, albumCount | Setelah jurnal membuat pekerjaan |
| item-start | albumId, assetId, relativePath, expectedBytes | Saat worker mulai memproses item |
| item-bytes | albumId, assetId, attempt, bytes | Setelah penulisan chunk berhasil |
| item-retry | albumId, assetId, attempt, errorCode | Sebelum menunggu retry |
| item-end | albumId, assetId, status, errorCode | Setelah status akhir tercatat |
| job-end | jobId, status, counts | Setelah finalisasi jurnal dan pelepasan lock |

- Teruskan observer dari `src/app.ts` melalui `src/core/downloader.ts`, `src/lib/download.ts`, `src/lib/transfer.ts`, dan `src/lib/atomicTransfer.ts`. Pertahankan callback sinkron dan ringan. Kegagalan render tidak boleh mengubah hasil penulisan atau memicu retry transfer.
- Hitung progres lintas album dari total pekerjaan. Gabungkan event dengan kunci album dan aset. Jangan menghitung item dua kali ketika retry. Status konflik adalah kategori terpisah di UI, meskipun CLI memasukkannya dalam jumlah gagal. Tampilkan item terputus dan keanggotaan yang hilang secara eksplisit.
- Hitung kecepatan dari byte yang ditulis selama jendela 5 detik. Tampilkan ETA bila ukuran sisa diketahui dan kecepatan stabil. Reset progres file ketika percobaan berubah. Batasi render hingga 10 kali per detik, tetapi tampilkan hasil akhir segera. Simpan 200 aktivitas terakhir dalam memori.
- Esc membuka dialog dengan pilihan awal tetap mengunduh. Transfer berjalan saat dialog terbuka. Bila selesai sebelum konfirmasi, tampilkan hasil akhir. Ctrl+C langsung meminta pembatalan. Tampilkan status penghentian sampai operasi selesai. Blokir tindakan yang membuka pekerjaan lain selama cleanup.
- Uji dua album dengan beberapa worker, retry setelah sebagian byte ditulis, file tanpa ukuran, konflik, pembatalan, dan kegagalan jurnal. Cocokkan hasil layar dengan riwayat setelah lock dilepas.

### 07 — Riwayat, resume, dan verifikasi

- Gunakan `transferHistory(output, jobId, { limit: 20, offset })` untuk daftar dan detail. Sediakan navigasi halaman. Gunakan waktu mulai dan selesai yang tersedia. Tampilkan UUID album jika nama tidak tersedia. Jangan mengarang nama atau waktu aktivitas dari data yang tidak tercatat.
- Dashboard menampilkan pekerjaan terbaru yang masih bisa dilanjutkan. Cek `exactResumeSelection` sebelum menjalankan resume. Gunakan ID pekerjaan asli dan album dari hasil fungsi tersebut. Jika tidak ada item tersisa, tampilkan hasil selesai. Jika cakupan berubah, arahkan pengguna untuk memilih profil dan tujuan yang sesuai.
- Ekstrak alur resume dari Commander agar CLI dan TUI memakai fungsi yang sama. Hanya tawarkan perubahan concurrency, retry, dan timeout. Jangan mengirim force, filter baru, atau daftar album dari dashboard.
- Gunakan `verifyTransferProofs` untuk verifikasi lokal. Tambahkan observer opsional untuk progres tiap file. Tangani `JournalIntegrityError.report` sebagai hasil dengan masalah. Tampilkan jumlah cocok, hilang, berubah, tidak aman, konflik, dan item belum selesai. Bedakan laporan kosong dari hasil sukses. Tandai daftar masalah yang dipotong.
- Uji restart proses, resume dua kali, pekerjaan dari profil lain, jurnal belum tersedia, akses lokal tanpa jaringan, serta perubahan file setelah transfer. Pastikan hanya anggota yang belum selesai yang dijadwalkan ulang.

### 08 — Pengaturan dan CA privat

| Pengaturan | Default | Validasi dan cakupan |
| --- | --- | --- |
| Bahasa | Locale terminal, fallback Inggris | Preferensi TUI |
| Tujuan | Profil atau default efektif | Simpan lewat edit profil setelah konfirmasi |
| Transfer paralel | 5 | Bilangan bulat 1–50, sesi |
| Retry tambahan | 3 | Bilangan bulat 0–10, sesi |
| Timeout | 180 detik | 5–600 detik, konversi ke milidetik saat diterapkan |
| CA privat | Sistem | File PEM untuk sesi dan profil aktif |

- Gunakan nilai dari `resolveRuntimeConfig` dan tampilkan sumber override. Gunakan validator bersama untuk batas angka. Reset sesi menghapus override TUI sehingga nilai environment kembali berlaku. Jika environment menentukan folder, jelaskan nilai efektif sebelum menyimpan profil.
- `src/immich/transport.ts` memakai fetch. Tambahkan opsi transport internal untuk CA privat dengan dispatcher per konfigurasi, misalnya melalui dependensi langsung Undici yang kompatibel dengan Node 24/26. Pertahankan verifikasi hostname dan TLS. Gunakan rantai kepercayaan default ditambah CA yang dipilih. Jangan mengganti dispatcher global atau memodifikasi environment.
- Baca PEM dari file yang dipilih, validasi sertifikat dan uji koneksi sebelum penerapan. Sediakan akses ke pengaturan CA dari layar setup gagal. Gunakan konfigurasi yang sama untuk discovery, metadata, dan originals. Pastikan cache klien tidak menggunakan kembali transport dengan CA berbeda. Tutup dispatcher lama saat mengganti profil atau keluar.
- Uji server HTTPS lokal dengan CA uji, hostname salah, PEM rusak, sertifikat tidak dikenal, lalu kembali ke kepercayaan sistem. Uji perubahan timeout dan retry saat resume.

### 09 — Integrasi dan rilis

- Tambahkan `tui` pada daftar perintah eksplisit di `src/cli/program.ts`. Gunakan satu fungsi peluncuran untuk perintah eksplisit dan pemanggilan tanpa argumen. Teruskan profil dan opsi warna. Gunakan import dinamis agar perintah CLI biasa tidak menginisialisasi terminal.
- Uji build `dist/main.js` dan paket hasil `npm pack`. Pastikan file terjemahan dan dependensi runtime tersedia. Periksa mode Docker dengan dan tanpa TTY. Perbarui README, USAGE dan docs/COMMANDS.md dengan navigasi, cara membuka TUI, penyimpanan key, dan alternatif CLI.
- Jalankan `npm run typecheck`, `npm test`, dan uji TUI pada Node 24 dan 26. Gunakan test/node untuk integrasi terkompilasi dan suite sumber repo untuk unit. Tambahkan pengujian pseudo-terminal dengan driver yang mendukung resize, input raw, sinyal, dan pembacaan layar akhir. Jalankan fixture tanpa kredensial produksi.
- Uji regresi skrip dengan stdout dialihkan, stdin pipe, CI, --json, --non-interactive, --help, --version, dan opsi download lama. Bandingkan bentuk JSON, kode keluar dan tujuan stdout/stderr dengan baseline sebelum perubahan.

## 7. Transisi layar dan aturan keyboard

Sumber nomor layar adalah urutan galeri saat filter Semua aktif. Setiap rentang di bawah mencakup layar utama dan kondisi terkait.

| Layar | Masuk dari | Tindakan utama | Kembali atau gagal |
| --- | --- | --- | --- |
| 1–8 · Setup | Profil kosong, tambah, login | Pilih bahasa, isi form, validasi, simpan, buka album | Esc kembali ke form atau profil, kesalahan fokus ke field terkait |
| 9–15 · Album | Setup, profil aktif, hasil transfer | Pilih, cari, buka detail, pilih semua, pratinjau | Esc hapus filter atau tutup detail, refresh saat daftar kosong |
| 16–18 · Pratinjau | Enter pada pilihan album | Hitung rencana, lihat konflik, konfirmasi unduhan | Esc kembali dengan pilihan utuh |
| 19–22 · Transfer | Konfirmasi baru atau resume | L aktivitas, Esc dialog, Ctrl+C hentikan | Tunggu cleanup, tampilkan hasil |
| 23–27 · Hasil | Transfer selesai, batal, atau gagal | Resume, verifikasi, detail masalah | Kembali ke album atau riwayat |
| 28–30 · Riwayat | H atau dashboard tertunda | Detail, pilih pekerjaan, resume | Esc kembali ke asal |
| 31–33 · Verifikasi | V atau ringkasan | Periksa file, lihat masalah | Esc batalkan atau kembali ke asal |
| 34–37 · Profil | P atau login | Pilih, tambah, edit, hapus, logout | Esc kembali, pembatalan menjadi pilihan awal untuk penghapusan |
| 38–41 · Pengaturan | S, D, ?, atau koneksi gagal | Edit opsi, periksa koneksi, bantuan | Esc kembali ke layar asal |
| 42 · Terminal sempit | Resize atau startup | Navigasi satu panel | Lebar pulih, fokus tetap pada item yang sama |

**Prioritas input.** Dialog aktif menerima tombol terlebih dahulu. Saat mengetik, karakter biasa masuk ke field. Tab memindahkan fokus, kecuali saat melengkapi path. Tombol global hanya aktif di luar field dan dialog. Q keluar saat tidak ada operasi aktif. Pintasan yang tersedia mengikuti layar dan ditampilkan di footer atau bantuan. Untuk aksi yang mengubah profil atau memulai transfer, abaikan Enter berulang selama operasi berlangsung.

**Koreksi galeri saat implementasi.** Gunakan I untuk detail dan Enter untuk pratinjau. Perbaiki duplikasi nama pada contoh pencarian, sesuaikan izin API key dengan versi Immich yang terdeteksi, dan tampilkan nama file sesuai path aktual. Sesuaikan contoh waktu riwayat dengan data jurnal. Periksa seluruh layar dalam browser dan terminal, termasuk perbedaan bahasa dan mode tanpa warna.

## 8. Matriks uji penerimaan

| Skenario | Bukti lulus |
| --- | --- |
| Instalasi baru | Dari key siap hingga daftar album dalam 60 detik pada fixture lokal. Catat waktu pengguna dan waktu tunggu server secara terpisah |
| Key sesi | Album dan transfer berfungsi dalam sesi. Restart meminta key. File profil dan log tidak mengandung key |
| Key tersimpan | Restart membuka dashboard. Logout menghapus key. Profil dan media tetap tersedia |
| Pemilihan | Pilihan lintas filter sesuai UUID, termasuk judul duplikat. Pilihan tersembunyi terlihat di ringkasan |
| Pratinjau | Jumlah baru, dilewati, dan konflik sesuai fixture. Media dan jurnal sumber tidak berubah |
| Transfer | Progres konsisten pada dua album, retry, ukuran tak diketahui, dan konflik. File lokal yang sudah ada tetap identik |
| Resume | Pembatalan lewat Esc dan Ctrl+C bisa dilanjutkan dalam sesi yang sama. Restart juga bisa melanjutkan pekerjaan yang tepat |
| Verifikasi | File cocok, berubah, dan hilang terdeteksi tanpa koneksi jaringan. Laporan masalah tetap bisa dibuka |
| Terminal | Semua aksi utama bisa dijangkau pada 80 × 24 dan 40 × 24. Resize, tema terang, gelap, dan tanpa warna tetap terbaca |
| Pemulihan | Setelah keluar, error, atau SIGTERM, shell menerima input normal dan kursor terlihat. Tidak ada listener atau timer tersisa |
| Kompatibilitas | CLI lama lulus suite repo. Build distribusi berjalan di terminal lokal, SSH, dan Docker interaktif |

Catat hasil setiap skenario beserta versi Node, ukuran terminal, bahasa, dan build yang diuji. Tandai pengujian yang belum dijalankan secara eksplisit. Rilis pertama siap setelah semua skenario utama lulus dan tidak ada regresi CLI.
