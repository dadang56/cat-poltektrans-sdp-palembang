-- Rubrik penilaian soal essay (2026-11-29)
-- rubrik_penilaian: kriteria + skor yang dipakai dosen saat mengoreksi,
-- ditampilkan di halaman Koreksi dan ikut dikirim ke prompt "Tanya AI".
-- Tidak dikirim ke peserta (RPC exam_questions memilih kolom secara eksplisit).
ALTER TABLE public.soal ADD COLUMN IF NOT EXISTS rubrik_penilaian TEXT;
NOTIFY pgrst, 'reload schema';
