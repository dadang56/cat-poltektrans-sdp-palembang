import { useState, useEffect, useMemo } from 'react'
import { X, Sparkles, ExternalLink, Copy, ClipboardPaste, Save, ChevronDown, ChevronRight, AlertTriangle, CheckCircle, Users } from 'lucide-react'
import { AI_CHATS, buildClassGradingPrompt, studentCode, openAiChat, copyText } from '../../utils/aiGradingPrompt'
import { parseClassScores } from '../../utils/aiScoreParser'
import { soalService } from '../../services/supabaseService'
import { toast, errorMessage } from '../../components/Toast'
import { useConfirm } from '../../components/ConfirmDialog'

// Koreksi sekelas dengan AI:
// 1. one prompt with every essay answer of the class (students as M01, M02,
//    ... — no name or NIM), optionally split into batches;
// 2. the dosen pastes the AI reply(s); scores land in an editable table;
// 3. "Simpan" writes every ticked student at once.

const isEssay = (t) => t === 'essay' || t === 'uraian'
const BATCH_OPTIONS = [0, 5, 10, 15, 20, 30]

function SectionTitle({ n, title, note }) {
    return (
        <div className="ks-step-title">
            <span className="ks-step-no">{n}</span>
            <div>
                <strong>{title}</strong>
                {note && <small>{note}</small>}
            </div>
        </div>
    )
}

export default function KoreksiSekelasModal({ isOpen, onClose, exam, questions, onSaveAll, onRubricSaved }) {
    const { ask } = useConfirm()
    const [includeGraded, setIncludeGraded] = useState(false)
    const [withReasons, setWithReasons] = useState(true)
    const [batchSize, setBatchSize] = useState(null) // null = automatic
    const [rubrics, setRubrics] = useState({})       // soalId -> text being edited
    const [openRubric, setOpenRubric] = useState(null)
    const [savingRubric, setSavingRubric] = useState(null)
    const [showPrompt, setShowPrompt] = useState(null)
    const [pasteText, setPasteText] = useState('')
    const [parsed, setParsed] = useState(null)       // parseClassScores result
    const [grid, setGrid] = useState({})             // studentId -> { [no]: string }
    const [flags, setFlags] = useState({})           // studentId -> { [no]: 'ai'|'old'|'cut'|'edit' }
    const [selected, setSelected] = useState(() => new Set())
    const [rowState, setRowState] = useState({})     // studentId -> 'saved' | 'failed'
    const [saving, setSaving] = useState(null)       // { done, total }

    // Start fresh for another exam
    useEffect(() => {
        setPasteText(''); setParsed(null); setGrid({}); setFlags({}); setSelected(new Set()); setRowState({})
        setShowPrompt(null); setOpenRubric(null); setBatchSize(null)
    }, [exam?.id])

    const soalById = useMemo(() => {
        const m = new Map()
        ;(questions || []).forEach(q => m.set(String(q.id), q))
        return m
    }, [questions])

    // Essay questions of this exam, numbered S1, S2, ... in the order they
    // were made (variants of a cluster get their own number)
    const essayQs = useMemo(() => {
        const seen = new Map()
        ;(exam?.students || []).forEach(st => (st.answers || []).forEach(a => {
            if (!isEssay(a.type)) return
            const id = String(a.questionId)
            const prev = seen.get(id)
            seen.set(id, Math.max(prev || 0, Number(a.maxPoints) || 0))
        }))
        const order = (id) => {
            const s = soalById.get(id)
            return s?.created_at ? new Date(s.created_at).getTime() : Number.MAX_SAFE_INTEGER
        }
        return [...seen.keys()]
            .sort((a, b) => order(a) - order(b))
            .map((id, i) => {
                const s = soalById.get(id)
                return {
                    no: i + 1,
                    id,
                    soal: s,
                    maxPoints: seen.get(id) || s?.bobot || 10,
                    question: s?.pertanyaan || s?.text || '',
                    answerGuide: s?.pedoman_jawaban || '',
                    hasImage: !!(s?.gambar || s?.image)
                }
            })
    }, [exam, soalById])
    const noById = useMemo(() => new Map(essayQs.map(q => [q.id, q.no])), [essayQs])
    const qByNo = useMemo(() => new Map(essayQs.map(q => [q.no, q])), [essayQs])

    // Students with essay answers, sorted by NIM, coded M01, M02, ...
    // Codes do not depend on the options, so a reply always maps back.
    const roster = useMemo(() => {
        const list = (exam?.students || [])
            .filter(st => st.hasilStatus !== 'in_progress' && (st.answers || []).some(a => isEssay(a.type)))
            .sort((a, b) => String(a.nim).localeCompare(String(b.nim), 'id', { numeric: true }) || String(a.studentName).localeCompare(String(b.studentName)))
        return list.map((st, i) => {
            const answersByNo = {}
            const nos = []
            ;(st.answers || []).forEach(a => {
                if (!isEssay(a.type)) return
                const no = noById.get(String(a.questionId))
                if (!no || no in answersByNo) return
                answersByNo[no] = typeof a.answer === 'string' ? a.answer : String(a.answer ?? '')
                nos.push(no)
            })
            nos.sort((x, y) => x - y)
            return { student: st, codeNo: i + 1, code: studentCode(i + 1, list.length), nos, answersByNo, graded: st.totalScore !== null }
        })
    }, [exam, noById])

    const promptRoster = roster.filter(r => includeGraded || !r.graded)
    const effectiveBatch = batchSize ?? (promptRoster.length > 15 ? 10 : 0)
    const batches = []
    const batchLen = effectiveBatch || promptRoster.length || 1
    for (let i = 0; i < promptRoster.length; i += batchLen) batches.push(promptRoster.slice(i, i + batchLen))

    const rubricOf = (q) => (q.id in rubrics ? rubrics[q.id] : (q.soal?.rubrik_penilaian || ''))

    const promptFor = (batch, index) => buildClassGradingPrompt({
        questions: essayQs.map(q => ({ ...q, rubric: rubricOf(q) })),
        students: batch.map(r => ({ code: r.code, answers: r.answersByNo })),
        matkul: exam?.matkul && exam.matkul !== 'N/A' ? exam.matkul : '',
        withReasons,
        batch: batches.length > 1 ? { index: index + 1, count: batches.length } : null
    })

    const askAi = async (chat, batch, index) => {
        const prompt = promptFor(batch, index)
        const { prefilled, copied } = await openAiChat(chat.id, prompt)
        const part = batches.length > 1 ? ` bagian ${index + 1}` : ''
        if (prefilled) toast.info(`${chat.label} dibuka dengan prompt${part}.${copied ? ' Prompt juga disalin.' : ''}`)
        else if (copied) toast.info(`${chat.label} dibuka. Prompt${part} sudah disalin: tempel (Ctrl+V) di kolom chat lalu kirim.`)
        else {
            setShowPrompt(index)
            toast.warning(`${chat.label} dibuka, tetapi prompt gagal disalin otomatis. Salin dari kotak prompt.`)
        }
    }

    const copyPrompt = async (batch, index) => {
        if (await copyText(promptFor(batch, index))) toast.success(`Prompt${batches.length > 1 ? ` bagian ${index + 1}` : ''} disalin.`)
        else { setShowPrompt(index); toast.warning('Gagal menyalin otomatis. Salin manual dari kotak prompt.') }
    }

    const saveRubric = async (q) => {
        const text = String(rubricOf(q) || '').trim()
        setSavingRubric(q.id)
        try {
            await soalService.update(q.id, { rubrik_penilaian: text || null })
            onRubricSaved?.(q.id, text)
            setRubrics(r => { const n = { ...r }; delete n[q.id]; return n })
            toast.success(`Rubrik S${q.no} tersimpan ke soal.`)
        } catch (err) {
            const msg = errorMessage(err)
            if (/rubrik_penilaian/.test(String(err?.message || msg))) {
                toast.warning('Kolom rubrik belum ada di database (jalankan MIGRATION_RUBRIK_PENILAIAN.sql). Rubrik tetap dipakai di prompt selama jendela ini terbuka.')
            } else toast.error('Gagal menyimpan rubrik: ' + msg)
        } finally {
            setSavingRubric(null)
        }
    }

    // ---- Paste & read ----
    const readScores = (text) => {
        const expected = new Map(roster.map(r => [r.codeNo, r.nos]))
        const result = parseClassScores(text, { expected })
        if (result.scores.size === 0) {
            setParsed(result)
            toast.warning('Tidak ada baris skor yang terbaca. Pastikan balasan AI berisi baris seperti "M01 | S1=7 | S2=5".')
            return
        }
        const nextGrid = { ...grid }
        const nextFlags = { ...flags }
        const nextSel = new Set(selected)
        let rows = 0
        roster.forEach(r => {
            const got = result.scores.get(r.codeNo)
            if (!got) return
            const id = r.student.id
            const g = { ...(nextGrid[id] || {}) }
            const f = { ...(nextFlags[id] || {}) }
            r.nos.forEach(no => {
                const max = Number(qByNo.get(no)?.maxPoints) || 0
                if (got.has(no)) {
                    const raw = got.get(no)
                    const v = Math.max(0, Math.min(Math.round(raw), max))
                    g[no] = String(v)
                    f[no] = Math.round(raw) > max ? 'cut' : 'ai'
                } else if (g[no] === undefined) {
                    const old = (r.student.answers || []).find(a => noById.get(String(a.questionId)) === no)?.earnedPoints
                    g[no] = old === null || old === undefined ? '' : String(old)
                    f[no] = old === null || old === undefined ? 'missing' : 'old'
                }
            })
            nextGrid[id] = g
            nextFlags[id] = f
            const complete = r.nos.every(no => g[no] !== '' && g[no] !== undefined)
            if (complete) nextSel.add(id); else nextSel.delete(id)
            rows++
        })
        setGrid(nextGrid)
        setFlags(nextFlags)
        setSelected(nextSel)
        setParsed(prev => prev ? {
            scores: new Map([...prev.scores, ...result.scores]),
            notes: new Map([...prev.notes, ...result.notes]),
            unknown: [...new Set([...prev.unknown, ...result.unknown])],
            remarks: [...new Set([...prev.remarks, ...result.remarks])]
        } : result)
        toast.success(`Nilai ${rows} mahasiswa terbaca dari hasil AI. Periksa tabel, lalu simpan.`)
    }

    const pasteFromClipboard = async () => {
        try {
            const text = await navigator.clipboard.readText()
            if (!text?.trim()) { toast.info('Clipboard kosong. Salin dulu balasan AI, atau tempel manual di kotak.'); return }
            const joined = pasteText.trim() ? `${pasteText.trim()}\n\n${text}` : text
            setPasteText(joined)
            readScores(text)
        } catch {
            toast.info('Browser tidak mengizinkan membaca clipboard. Tempel manual (Ctrl+V) di kotak, lalu tekan "Baca nilai".')
        }
    }

    const setCell = (id, no, value) => {
        // Tick the row as soon as all its scores are filled in
        const r = roster.find(x => x.student.id === id)
        const row = { ...(grid[id] || {}), [no]: value }
        const ready = r && r.nos.every(n => {
            const v = row[n]
            const max = Number(qByNo.get(n)?.maxPoints) || 0
            return v !== undefined && v !== '' && Number(v) >= 0 && Number(v) <= max
        })
        setSelected(s => {
            if (ready === s.has(id)) return s
            const n = new Set(s)
            ready ? n.add(id) : n.delete(id)
            return n
        })
        setGrid(g => ({ ...g, [id]: { ...(g[id] || {}), [no]: value } }))
        setFlags(f => ({ ...f, [id]: { ...(f[id] || {}), [no]: 'edit' } }))
        setRowState(s => { if (!s[id]) return s; const n = { ...s }; delete n[id]; return n })
    }

    const rowInfo = (r) => {
        const g = grid[r.student.id] || {}
        let total = 0
        let max = 0
        let complete = true
        let invalid = false
        r.nos.forEach(no => {
            const qmax = Number(qByNo.get(no)?.maxPoints) || 0
            max += qmax
            const v = g[no]
            if (v === undefined || v === '') { complete = false; return }
            const n = Number(v)
            if (Number.isNaN(n) || n < 0 || n > qmax) invalid = true
            else total += n
        })
        return { total, max, complete, invalid, touched: r.student.id in grid }
    }

    const shownRows = roster.filter(r => r.student.id in grid)
    const savable = shownRows.filter(r => selected.has(r.student.id) && rowInfo(r).complete && !rowInfo(r).invalid)

    const toggleRow = (id) => setSelected(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })
    const toggleAll = () => {
        const ok = shownRows.filter(r => rowInfo(r).complete && !rowInfo(r).invalid).map(r => r.student.id)
        setSelected(s => (ok.every(id => s.has(id)) ? new Set() : new Set(ok)))
    }

    const saveAll = async () => {
        if (savable.length === 0 || saving) return
        const overwrite = savable.filter(r => r.graded).length
        const ok = await ask({
            title: 'Simpan Nilai Sekelas',
            message: `Nilai essay ${savable.length} mahasiswa akan disimpan.${overwrite ? ` ${overwrite} di antaranya sudah pernah dikoreksi dan nilainya akan diganti.` : ''} Nilai pilihan ganda tidak berubah.`,
            confirmText: `Simpan ${savable.length} Nilai`
        })
        if (!ok) return
        const updates = savable.map(r => {
            const g = grid[r.student.id]
            const answers = (r.student.answers || []).map(a => {
                if (!isEssay(a.type)) return a
                const no = noById.get(String(a.questionId))
                if (!no || g[no] === undefined || g[no] === '') return a
                return { ...a, earnedPoints: Number(g[no]) }
            })
            const totalScore = answers.reduce((sum, a) => sum + (a.earnedPoints || 0), 0)
            return { ...r.student, answers, totalScore }
        })
        setSaving({ done: 0, total: updates.length })
        try {
            const { saved, failed } = await onSaveAll(updates, (done, total) => setSaving({ done, total }))
            const failedIds = new Set(failed.map(f => f.student.id))
            setRowState(s => {
                const n = { ...s }
                updates.forEach(u => { n[u.id] = failedIds.has(u.id) ? 'failed' : 'saved' })
                return n
            })
            setSelected(new Set(failed.map(f => f.student.id)))
            if (failed.length) toast.warning(`${saved} nilai tersimpan, ${failed.length} gagal (baris merah). Coba simpan lagi. ${errorMessage(failed[0].error)}`)
            else toast.success(`${saved} nilai mahasiswa tersimpan.`)
        } finally {
            setSaving(null)
        }
    }

    if (!isOpen || !exam) return null

    const gradedCount = roster.filter(r => r.graded).length
    const notes = parsed?.notes || new Map()

    return (
        <div className="modal-overlay" onClick={saving ? undefined : onClose}>
            <div className="modal modal-lg ks-modal" onClick={e => e.stopPropagation()}>
                <div className="modal-header">
                    <div>
                        <h3><Sparkles size={18} /> Koreksi Sekelas dengan AI</h3>
                        <p className="modal-subtitle">{exam.name}</p>
                    </div>
                    <button className="btn btn-icon btn-ghost" onClick={onClose} disabled={!!saving}>
                        <X size={20} />
                    </button>
                </div>

                <div className="modal-body ks-body">
                    {roster.length === 0 || essayQs.length === 0 ? (
                        <div className="ks-empty">
                            <Users size={36} />
                            <p>Tidak ada jawaban essay yang bisa dikoreksi di ujian ini.</p>
                        </div>
                    ) : (
                        <>
                            {/* ---------- 1. Rubrik ---------- */}
                            <section className="ks-section">
                                <SectionTitle n={1} title={`Soal essay & rubrik (${essayQs.length} soal)`} note="Rubrik ikut dikirim ke AI. Boleh diubah di sini; simpan ke soal agar dipakai lagi." />
                                <div className="ks-q-list">
                                    {essayQs.map(q => {
                                        const open = openRubric === q.id
                                        const rubric = rubricOf(q)
                                        const dirty = q.id in rubrics && rubrics[q.id] !== (q.soal?.rubrik_penilaian || '')
                                        return (
                                            <div key={q.id} className="ks-q">
                                                <button type="button" className="ks-q-head" onClick={() => setOpenRubric(open ? null : q.id)}>
                                                    {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                                                    <span className="ks-q-no">S{q.no}</span>
                                                    <span className="ks-q-text">{q.question || '(teks soal tidak tersedia)'}</span>
                                                    <span className="ks-q-max">{q.maxPoints} poin</span>
                                                    <span className={`ks-chip ${rubric.trim() ? 'is-on' : ''}`}>{rubric.trim() ? 'Ada rubrik' : 'Tanpa rubrik'}</span>
                                                </button>
                                                {open && (
                                                    <div className="ks-q-body">
                                                        {q.answerGuide && (
                                                            <div className="ks-guide"><strong>Pedoman jawaban</strong><p>{q.answerGuide}</p></div>
                                                        )}
                                                        <label className="form-label">Rubrik penilaian</label>
                                                        <textarea
                                                            className="form-input"
                                                            rows={5}
                                                            value={rubric}
                                                            onChange={e => setRubrics(r => ({ ...r, [q.id]: e.target.value }))}
                                                            placeholder={`Kriteria dan skornya (total ${q.maxPoints} poin), satu per baris. Contoh:\n- Menyebut 3 faktor utama: ${Math.round(q.maxPoints * 0.4)} poin\n- Menjelaskan pengaruh tiap faktor: ${Math.round(q.maxPoints * 0.4)} poin\n- Langkah pengendalian: ${q.maxPoints - 2 * Math.round(q.maxPoints * 0.4)} poin`}
                                                        />
                                                        <div className="ks-row">
                                                            <button type="button" className="btn btn-outline btn-sm" disabled={!dirty || savingRubric === q.id} onClick={() => saveRubric(q)}>
                                                                <Save size={13} /> {savingRubric === q.id ? 'Menyimpan…' : 'Simpan rubrik ke soal'}
                                                            </button>
                                                            {dirty && <small className="ks-muted">Belum disimpan ke soal, tetapi sudah dipakai di prompt.</small>}
                                                        </div>
                                                    </div>
                                                )}
                                            </div>
                                        )
                                    })}
                                </div>
                            </section>

                            {/* ---------- 2. Prompt ---------- */}
                            <section className="ks-section">
                                <SectionTitle n={2} title="Kirim ke AI" note="Nama & NIM tidak ikut; mahasiswa diberi kode M01, M02, … Nilai akhir tetap keputusan dosen." />
                                <div className="ks-options">
                                    <label className="ks-check">
                                        <input type="checkbox" checked={includeGraded} onChange={e => setIncludeGraded(e.target.checked)} />
                                        <span>Ikutkan yang sudah dikoreksi ({gradedCount})</span>
                                    </label>
                                    <label className="ks-check">
                                        <input type="checkbox" checked={withReasons} onChange={e => setWithReasons(e.target.checked)} />
                                        <span>Minta alasan singkat per mahasiswa</span>
                                    </label>
                                    <label className="ks-check">
                                        <span>Per prompt:</span>
                                        <select className="form-input ks-select" value={effectiveBatch} onChange={e => setBatchSize(Number(e.target.value))}>
                                            {BATCH_OPTIONS.map(n => <option key={n} value={n}>{n === 0 ? 'Semua sekaligus' : `${n} mahasiswa`}</option>)}
                                        </select>
                                    </label>
                                </div>
                                {promptRoster.length === 0 ? (
                                    <p className="ks-muted">Semua mahasiswa sudah dikoreksi. Centang "Ikutkan yang sudah dikoreksi" untuk menilai ulang.</p>
                                ) : (
                                    <div className="ks-batches">
                                        {batches.map((batch, i) => {
                                            const len = promptFor(batch, i).length
                                            return (
                                                <div key={i} className="ks-batch">
                                                    <div className="ks-batch-head">
                                                        <strong>{batches.length > 1 ? `Bagian ${i + 1}` : 'Satu kelas'}</strong>
                                                        <span>{batch[0].code}–{batch[batch.length - 1].code} · {batch.length} mahasiswa · {Math.round(len / 1000)} rb karakter</span>
                                                    </div>
                                                    <div className="ks-row">
                                                        {AI_CHATS.map(chat => (
                                                            <button key={chat.id} type="button" className={`btn btn-outline btn-sm ai-chat-btn ai-chat-${chat.id}`} onClick={() => askAi(chat, batch, i)}>
                                                                {chat.label} <ExternalLink size={12} />
                                                            </button>
                                                        ))}
                                                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => copyPrompt(batch, i)}>
                                                            <Copy size={13} /> Salin prompt
                                                        </button>
                                                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowPrompt(showPrompt === i ? null : i)}>
                                                            {showPrompt === i ? 'Tutup' : 'Lihat'}
                                                        </button>
                                                    </div>
                                                    {showPrompt === i && (
                                                        <textarea className="form-input ks-prompt" readOnly rows={12} value={promptFor(batch, i)} onFocus={e => e.target.select()} />
                                                    )}
                                                </div>
                                            )
                                        })}
                                        {batches.some((b, i) => promptFor(b, i).length > 60000) && (
                                            <p className="ks-warn"><AlertTriangle size={14} /> Prompt cukup panjang. Kalau AI memotong jawabannya, pilih jumlah mahasiswa per prompt yang lebih kecil.</p>
                                        )}
                                    </div>
                                )}
                            </section>

                            {/* ---------- 3. Tempel ---------- */}
                            <section className="ks-section">
                                <SectionTitle n={3} title="Tempel hasil AI" note="Salin seluruh balasan AI. Kalau ada beberapa bagian, tempel satu per satu; nilainya digabung." />
                                <div className="ks-row">
                                    <button type="button" className="btn btn-primary btn-sm" onClick={pasteFromClipboard}>
                                        <ClipboardPaste size={14} /> Tempel dari clipboard
                                    </button>
                                    <button type="button" className="btn btn-ghost btn-sm" disabled={!pasteText.trim()} onClick={() => readScores(pasteText)}>
                                        Baca nilai dari kotak
                                    </button>
                                    {pasteText && (
                                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setPasteText(''); setParsed(null); setGrid({}); setFlags({}); setSelected(new Set()); setRowState({}) }}>
                                            Kosongkan
                                        </button>
                                    )}
                                </div>
                                <textarea
                                    className="form-input ks-prompt"
                                    rows={5}
                                    value={pasteText}
                                    onChange={e => setPasteText(e.target.value)}
                                    placeholder={'Tempel balasan AI di sini, contoh:\nM01 | S1=7 | S2=5 | Total=12\nM02 | S1=10 | S2=8 | Total=18'}
                                />
                                {parsed?.unknown?.length > 0 && (
                                    <p className="ks-warn"><AlertTriangle size={14} /> Kode tidak dikenal diabaikan: {parsed.unknown.map(n => studentCode(n, roster.length)).join(', ')}</p>
                                )}
                                {parsed?.remarks?.length > 0 && (
                                    <div className="ks-remarks">
                                        <strong><AlertTriangle size={14} /> Catatan AI tentang kemiripan jawaban</strong>
                                        {parsed.remarks.map((t, i) => <p key={i}>{t}</p>)}
                                    </div>
                                )}
                            </section>

                            {/* ---------- 4. Tabel ---------- */}
                            {shownRows.length > 0 && (
                                <section className="ks-section">
                                    <SectionTitle n={4} title="Periksa & simpan" note="Angka bisa diubah langsung. Ungu = dari AI, oranye = dipotong ke maksimum, merah = belum ada nilai." />
                                    <div className="ks-table-wrap">
                                        <table className="table ks-table">
                                            <thead>
                                                <tr>
                                                    <th><input type="checkbox" aria-label="Pilih semua" onChange={toggleAll} checked={shownRows.length > 0 && savable.length === shownRows.filter(r => rowInfo(r).complete && !rowInfo(r).invalid).length && savable.length > 0} /></th>
                                                    <th>Kode</th>
                                                    <th>Nama</th>
                                                    {essayQs.map(q => <th key={q.no} className="ks-num" title={q.question}>S{q.no}<small>/{q.maxPoints}</small></th>)}
                                                    <th className="ks-num">Total</th>
                                                    <th>Keterangan</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {shownRows.map(r => {
                                                    const id = r.student.id
                                                    const info = rowInfo(r)
                                                    const state = rowState[id]
                                                    return (
                                                        <tr key={id} className={state === 'saved' ? 'ks-saved' : state === 'failed' ? 'ks-failed' : ''}>
                                                            <td>
                                                                <input type="checkbox" checked={selected.has(id)} disabled={!info.complete || info.invalid} onChange={() => toggleRow(id)} aria-label={`Pilih ${r.code}`} />
                                                            </td>
                                                            <td className="ks-code">{r.code}</td>
                                                            <td>
                                                                <div className="ks-name">{r.student.studentName}</div>
                                                                <small className="ks-muted">{r.student.nim}</small>
                                                            </td>
                                                            {essayQs.map(q => {
                                                                if (!r.nos.includes(q.no)) return <td key={q.no} className="ks-num ks-muted">–</td>
                                                                const v = grid[id]?.[q.no] ?? ''
                                                                const f = flags[id]?.[q.no]
                                                                const bad = v !== '' && (Number.isNaN(Number(v)) || Number(v) < 0 || Number(v) > q.maxPoints)
                                                                return (
                                                                    <td key={q.no} className="ks-num">
                                                                        <input
                                                                            type="number"
                                                                            inputMode="numeric"
                                                                            className={`ks-cell is-${bad ? 'bad' : v === '' ? 'missing' : f || 'ai'}`}
                                                                            min={0}
                                                                            max={q.maxPoints}
                                                                            value={v}
                                                                            onChange={e => setCell(id, q.no, e.target.value)}
                                                                            title={f === 'cut' ? `AI memberi lebih dari ${q.maxPoints}, dipotong` : f === 'old' ? 'Nilai lama (AI tidak memberi skor)' : ''}
                                                                        />
                                                                    </td>
                                                                )
                                                            })}
                                                            <td className="ks-num"><strong>{info.complete ? info.total : '–'}</strong><small>/{info.max}</small></td>
                                                            <td className="ks-note">
                                                                {state === 'saved' && <span className="ks-tag ok"><CheckCircle size={12} /> Tersimpan</span>}
                                                                {state === 'failed' && <span className="ks-tag bad">Gagal simpan</span>}
                                                                {!state && r.graded && <span className="ks-tag">Ganti nilai lama ({r.student.totalScore})</span>}
                                                                {!info.complete && <span className="ks-tag bad">Belum lengkap</span>}
                                                                {notes.get(r.codeNo) && <span className="ks-ai-note">{notes.get(r.codeNo)}</span>}
                                                            </td>
                                                        </tr>
                                                    )
                                                })}
                                            </tbody>
                                        </table>
                                    </div>
                                    {roster.length > shownRows.length && (
                                        <p className="ks-muted">{roster.length - shownRows.length} mahasiswa belum ada nilainya di hasil AI yang ditempel.</p>
                                    )}
                                </section>
                            )}
                        </>
                    )}
                </div>

                <div className="modal-footer">
                    <div className="ks-footer-info">
                        {saving ? `Menyimpan ${saving.done}/${saving.total}…` : shownRows.length ? `${savable.length} dari ${shownRows.length} siap disimpan` : `${roster.length} mahasiswa · ${essayQs.length} soal essay`}
                    </div>
                    <div className="modal-actions">
                        <button className="btn btn-ghost" onClick={onClose} disabled={!!saving}>Tutup</button>
                        <button className="btn btn-primary" onClick={saveAll} disabled={savable.length === 0 || !!saving}>
                            <Save size={16} /> {saving ? 'Menyimpan…' : `Simpan ${savable.length || ''} Nilai`}
                        </button>
                    </div>
                </div>
            </div>

            <style>{`
                .ks-modal {
                    width: min(1200px, 96vw) !important;
                    max-width: none !important;
                    max-height: calc(100vh - 32px);
                    display: flex;
                    flex-direction: column;
                }
                .ks-modal .modal-header h3 { display: flex; align-items: center; gap: 0.4rem; margin: 0; }
                .ks-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; max-height: calc(100vh - 200px); display: flex; flex-direction: column; gap: 1rem; }
                .ks-section { border: 1px solid var(--border-color); border-radius: 16px; padding: 0.85rem 1rem; display: flex; flex-direction: column; gap: 0.6rem; }
                .ks-step-title { display: flex; gap: 0.6rem; align-items: flex-start; }
                .ks-step-title small { display: block; color: var(--text-muted); font-size: 0.75rem; margin-top: 2px; }
                .ks-step-no { flex: 0 0 auto; width: 24px; height: 24px; border-radius: 50%; background: #7c3aed; color: #fff; font-size: 0.75rem; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; }
                .ks-q-list { display: flex; flex-direction: column; gap: 0.4rem; }
                .ks-q { border: 1px solid var(--border-color); border-radius: 12px; overflow: hidden; }
                .ks-q-head { width: 100%; display: flex; align-items: center; gap: 0.5rem; padding: 0.55rem 0.7rem; background: var(--bg-tertiary, #f8fafc); border: 0; cursor: pointer; text-align: left; font: inherit; color: inherit; }
                .ks-q-no { font-weight: 700; color: #7c3aed; }
                .ks-q-text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.85rem; }
                .ks-q-max { font-size: 0.75rem; color: var(--text-muted); white-space: nowrap; }
                .ks-chip { font-size: 0.7rem; padding: 2px 8px; border-radius: 999px; background: var(--gray-100, #f1f5f9); color: var(--text-muted); white-space: nowrap; }
                .ks-chip.is-on { background: rgba(139, 92, 246, 0.12); color: #7c3aed; font-weight: 600; }
                .ks-q-body { padding: 0.7rem; display: flex; flex-direction: column; gap: 0.5rem; }
                .ks-guide { border: 1px dashed var(--border-color); border-radius: 10px; padding: 0.5rem 0.7rem; font-size: 0.82rem; color: var(--text-secondary); }
                .ks-guide p { margin: 2px 0 0; white-space: pre-wrap; }
                .ks-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem; }
                .ks-options { display: flex; flex-wrap: wrap; gap: 0.5rem 1.2rem; }
                .ks-check { display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.85rem; }
                .ks-select { width: auto !important; padding: 4px 8px !important; height: auto !important; }
                .ks-batches { display: flex; flex-direction: column; gap: 0.5rem; }
                .ks-batch { border-radius: 12px; padding: 0.6rem 0.7rem; background: linear-gradient(135deg, rgba(139, 92, 246, 0.06), rgba(59, 130, 246, 0.06)); border: 1px solid rgba(139, 92, 246, 0.2); display: flex; flex-direction: column; gap: 0.45rem; }
                .ks-batch-head { display: flex; flex-wrap: wrap; gap: 0.3rem 0.8rem; align-items: baseline; font-size: 0.85rem; }
                .ks-batch-head span { color: var(--text-muted); font-size: 0.78rem; }
                .ks-prompt { width: 100%; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.75rem !important; line-height: 1.45; border-radius: 12px !important; }
                .ks-muted { color: var(--text-muted); font-size: 0.78rem; margin: 0; }
                .ks-warn { display: flex; align-items: center; gap: 0.35rem; color: #b45309; font-size: 0.8rem; margin: 0; }
                .ks-remarks { border-radius: 10px; background: rgba(245, 158, 11, 0.08); border: 1px solid rgba(245, 158, 11, 0.3); padding: 0.5rem 0.7rem; font-size: 0.8rem; }
                .ks-remarks strong { display: flex; align-items: center; gap: 0.3rem; color: #b45309; }
                .ks-remarks p { margin: 4px 0 0; }
                .ks-table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
                .ks-table { min-width: 640px; }
                .ks-table th, .ks-table td { padding: 6px 8px !important; vertical-align: middle; }
                .ks-table th small, .ks-num small { color: var(--text-muted); font-weight: 400; margin-left: 1px; }
                .ks-num { text-align: center; white-space: nowrap; }
                .ks-code { font-weight: 700; color: #7c3aed; white-space: nowrap; }
                .ks-name { font-weight: 600; font-size: 0.85rem; }
                .ks-cell { width: 58px; padding: 5px 4px; text-align: center; font-weight: 700; border-radius: 8px; border: 1.5px solid var(--border-color); background: #fff; font-size: 0.9rem; }
                .ks-cell.is-ai { border-color: rgba(139, 92, 246, 0.55); background: rgba(139, 92, 246, 0.07); }
                .ks-cell.is-cut { border-color: #f59e0b; background: rgba(245, 158, 11, 0.1); }
                .ks-cell.is-old { border-color: var(--border-color); color: var(--text-secondary); }
                .ks-cell.is-edit { border-color: #2563eb; }
                .ks-cell.is-missing, .ks-cell.is-bad { border-color: #ef4444; background: rgba(239, 68, 68, 0.06); }
                .ks-note { min-width: 180px; font-size: 0.78rem; }
                .ks-tag { display: inline-flex; align-items: center; gap: 3px; margin: 0 4px 2px 0; padding: 1px 7px; border-radius: 999px; background: var(--gray-100, #f1f5f9); color: var(--text-secondary); font-size: 0.7rem; font-weight: 600; }
                .ks-tag.ok { background: var(--success-100, #dcfce7); color: var(--success-700, #15803d); }
                .ks-tag.bad { background: var(--error-100, #fee2e2); color: var(--error-700, #b91c1c); }
                .ks-ai-note { display: block; color: var(--text-secondary); line-height: 1.35; }
                .ks-saved { background: rgba(34, 197, 94, 0.05); }
                .ks-failed { background: rgba(239, 68, 68, 0.06); }
                .ks-empty { text-align: center; padding: 2rem; color: var(--text-muted); }
                .ks-footer-info { font-size: 0.85rem; color: var(--text-secondary); }
                @media (max-width: 640px) {
                    .ks-modal { width: 100vw !important; height: 100dvh; max-height: 100dvh; border-radius: 0 !important; }
                    .ks-body { max-height: none; }
                    .ks-section { padding: 0.7rem; }
                    .ks-modal .modal-footer { flex-wrap: wrap; gap: 0.5rem; }
                    .ks-modal .modal-actions { width: 100%; display: flex; gap: 0.4rem; }
                    .ks-modal .modal-actions .btn { flex: 1 1 0; justify-content: center; }
                }
            `}</style>
        </div>
    )
}
