// Reads essay scores out of a ChatGPT / Claude / Gemini reply that the dosen
// pasted into Si-PANDU. AI replies rarely follow the requested format to the
// letter (markdown bold, tables, "Skor: 7" without "/10", the score on the
// next line, a summary at the end), so this accepts the common variations.

const NUM = '(\\d+(?:[.,]\\d+)?)'

export const toNumber = (v) => parseFloat(String(v).replace(',', '.'))

function clean(text) {
    return String(text || '')
        .replace(/\r/g, '')
        .replace(/[*_`~]/g, '')       // markdown bold / italics / code
        .replace(/^[ \t]*#+[ \t]*/gm, '') // markdown headings
        .replace(/\uff1a/g, ':')
        .replace(/[–—]/g, '-')
        .replace(/\u00a0/g, ' ')
}

// "| a | b |" -> ['a', 'b']
function cells(line) {
    const parts = line.split('|').map(c => c.trim())
    if (parts[0] === '') parts.shift()
    if (parts[parts.length - 1] === '') parts.pop()
    return parts
}
const isTableRule = (line) => /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line) && line.includes('-')
const firstNumber = (s) => {
    const m = new RegExp(NUM).exec(String(s || ''))
    return m ? toNumber(m[1]) : null
}

// Score inside the text that belongs to one question
function scoreInSection(section, headingLineRest) {
    const body = section.split(/\n\s*total\b/i)[0]
    // 1. "Skor: 7", "Nilai akhir = 7", "Skor 7/10"
    let m = new RegExp(`(?:skor|nilai|score|poin)\\s*(?:akhir|yang\\s+diberikan|diberikan)?\\s*[:=]?\\s*${NUM}`, 'i').exec(body)
    if (m) return toNumber(m[1])
    // 2. "Soal 1: 30/50", "S1 = 7", "Soal 1 - 7"
    m = new RegExp(`^[\\s:=.)-]*${NUM}`).exec(body)
    if (m) return toNumber(m[1])
    // 3. "Soal 1 (10 poin): 7" — last number after a colon on the heading line
    m = new RegExp(`[:=]\\s*${NUM}\\s*(?:\\/\\s*\\d+)?\\s*(?:poin)?\\s*$`, 'i').exec(headingLineRest || '')
    if (m) return toNumber(m[1])
    // 4. Any "7/10" or "7 dari 10"
    m = new RegExp(`${NUM}\\s*(?:\\/|dari|of)\\s*\\d+`, 'i').exec(body)
    if (m) return toNumber(m[1])
    return null
}

// Vertical table: | Soal | Skor | ... one row per question
function scoresFromTable(lines) {
    const found = new Map()
    let qCol = -1
    let sCol = -1
    for (const line of lines) {
        if (!line.includes('|') || isTableRule(line)) continue
        const c = cells(line)
        const header = c.findIndex(x => /^(?:no\.?|nomor|soal)$/i.test(x))
        const score = c.findIndex(x => /skor|nilai|score/i.test(x) && !/\d/.test(x))
        if (header >= 0 && score >= 0) { qCol = header; sCol = score; continue }
        if (qCol >= 0 && sCol >= 0) {
            const no = firstNumber(c[qCol])
            const val = firstNumber(c[sCol])
            if (no != null && val != null) found.set(Math.round(no), val)
            continue
        }
        // No header: "| Soal 1 | 7/10 | ..."
        const q = /^(?:soal|s|no\.?)\s*(\d+)$/i.exec(c[0] || '')
        if (q) {
            const frac = c.slice(1).map(x => new RegExp(`^${NUM}\\s*(?:\\/\\s*\\d+)?`).exec(x)).find(Boolean)
            if (frac) found.set(Number(q[1]), toNumber(frac[1]))
        }
    }
    return found
}

const HEADING = /^[ \t>•*-]*(?:\d+[.)][ \t]*)?(?:(?:soal|pertanyaan|nomor|no\.?)[ \t]*(?:essay|esai|uraian)?[ \t]*(?:no\.?|nomor)?[ \t]*(\d+)|s(\d+))(?![\d])/gim
const NUMBERED = /^[ \t>•*-]*(\d+)[.)][ \t]+/gm

// Scores per question number from a reply about ONE student.
// Returns Map<number, number> (raw values; the caller clamps to the max).
export function parseScoresByNumber(text, { essayCount } = {}) {
    const t = clean(text)
    const lines = t.split('\n')
    const found = scoresFromTable(lines)

    const sections = (re) => {
        const heads = []
        let m
        re.lastIndex = 0
        while ((m = re.exec(t))) heads.push({ no: Number(m[1] || m[2]), start: m.index, end: m.index + m[0].length })
        return heads
    }
    let heads = sections(HEADING)
    if (heads.length === 0) heads = sections(NUMBERED)
    heads.forEach((h, i) => {
        if (found.has(h.no)) return
        const section = t.slice(h.end, i + 1 < heads.length ? heads[i + 1].start : t.length)
        const lineRest = section.split('\n')[0]
        const v = scoreInSection(section, lineRest)
        if (v != null) found.set(h.no, v)
    })

    // Inline pairs anywhere: "Soal 1: 30, Soal 2: 45"
    const inline = new RegExp(`\\bs(?:oal)?\\s*(\\d+)\\s*[:=]\\s*(?:skor\\s*)?${NUM}`, 'gi')
    let m
    while ((m = inline.exec(t))) if (!found.has(Number(m[1]))) found.set(Number(m[1]), toNumber(m[2]))

    // A single essay: "Skor: 7/10" without any question number
    if (found.size === 0 && essayCount === 1) {
        const v = scoreInSection(t, '')
        if (v != null) found.set(1, v)
    }
    return found
}

// ---------------------------------------------------------------------------
// Whole class: lines like "M01 | S1=7 | S2=5 | Total=12", a markdown table
// "| M01 | 7 | 5 | 12 |", or a block per student ("M01" then "Soal 1: Skor 7").
//   expected: Map<codeNumber, number[]> — S-numbers each student got, used
//             for tables/lists without S labels
// Returns { scores: Map<codeNumber, Map<sNo, value>>, notes: Map<codeNumber, string>,
//           unknown: number[], remarks: string[] }  remarks = lines about
//           answers that look alike between students
const CODE = /^[\s|>•*#-]*(?:\d+[.)]\s*)?(?:kode|mahasiswa|mhs)?\s*m\s?-?(\d{1,4})(?![0-9a-z])/i

export function parseClassScores(text, { expected } = {}) {
    const lines = clean(text).split('\n')
    const scores = new Map()
    const notes = new Map()
    const unknown = new Set()
    const remarks = []
    let headerMap = null // column index -> S number
    let block = null     // { code, lines: [] }

    const known = (code) => !expected || expected.has(code)
    const assign = (code, map) => {
        if (!map || map.size === 0) return false
        if (!known(code)) { unknown.add(code); return true }
        if (scores.has(code)) return true // first complete line wins (notes come later)
        scores.set(code, map)
        return true
    }
    const closeBlock = () => {
        if (!block) return
        const map = parseScoresByNumber(block.lines.join('\n'))
        if (!assign(block.code, map) && block.lines.some(l => l.trim())) {
            const note = block.lines.map(l => l.trim()).filter(Boolean).join(' ')
            if (note && known(block.code) && !notes.has(block.code)) notes.set(block.code, note.slice(0, 400))
        }
        block = null
    }

    for (const raw of lines) {
        const line = raw.trimEnd()
        if (isTableRule(line)) continue
        // Table header with S columns: | Kode | S1 | S2 | Total |
        if (line.includes('|') && !CODE.test(line)) {
            const c = cells(line)
            const map = new Map()
            c.forEach((x, i) => {
                const m = /^(?:s|soal)\s*(\d+)\b/i.exec(x)
                if (m) map.set(i, Number(m[1]))
            })
            if (map.size) { closeBlock(); headerMap = map; continue }
        }

        const cm = CODE.exec(line)
        if (!cm) {
            if (/\bm\s?-?\d{1,4}\b/i.test(line) && /mirip|identik|sama persis|kerja\s*sama|plagia|salin/i.test(line)) {
                remarks.push(line.replace(/^[\s>•*-]+/, '').trim().slice(0, 300))
            } else if (block) block.lines.push(line)
            continue
        }
        closeBlock()
        const code = Number(cm[1])
        const rest = line.slice(cm.index + cm[0].length)

        // a. "S1=7 | S2=5"
        const pairs = new Map()
        const pairRe = new RegExp(`\\bs(?:oal)?\\s*(\\d+)\\s*[:=]\\s*(?:skor\\s*)?${NUM}`, 'gi')
        let m
        while ((m = pairRe.exec(rest))) pairs.set(Number(m[1]), toNumber(m[2]))
        if (assign(code, pairs)) continue

        const nos = expected?.get(code) || []
        // b./c. Table row
        if (line.includes('|')) {
            const c = cells(line)
            const codeIdx = c.findIndex(x => CODE.test(x))
            const map = new Map()
            if (headerMap) {
                headerMap.forEach((no, i) => {
                    const v = firstNumber(c[i])
                    if (v != null && c[i] !== '' && !/^[-–]$/.test(c[i])) map.set(no, v)
                })
            } else {
                const vals = c.slice(codeIdx + 1).map(x => new RegExp(`^${NUM}\\s*(?:\\/\\s*\\d+)?$`).exec(x)).filter(Boolean).map(x => toNumber(x[1]))
                if (nos.length && vals.length >= nos.length) nos.forEach((no, i) => map.set(no, vals[i]))
            }
            if (assign(code, map)) continue
        }

        const words = rest.replace(/total|jumlah/gi, '').replace(/[^a-z]/gi, '')
        // d. Only numbers: "M01: 7, 5 (total 12)"
        if (!words && nos.length) {
            const vals = (rest.match(/\d+(?:[.,]\d+)?/g) || []).map(toNumber)
            if (vals.length >= nos.length) {
                const map = new Map()
                nos.forEach((no, i) => map.set(no, vals[i]))
                if (assign(code, map)) continue
            }
        }
        // e. Heading of a block ("M01", "Mahasiswa M01:")
        if (!words || /^[\s:.)-]*(?:\(|$)/.test(rest)) {
            block = { code, lines: [] }
            continue
        }
        // f. A note: "M01: jawaban lengkap tetapi ..."
        if (known(code) && !notes.has(code)) {
            const note = rest.replace(/^[\s:.)|-]+/, '').trim()
            if (note) notes.set(code, note.slice(0, 400))
        } else if (!known(code)) unknown.add(code)
    }
    closeBlock()
    return { scores, notes, unknown: [...unknown], remarks }
}
