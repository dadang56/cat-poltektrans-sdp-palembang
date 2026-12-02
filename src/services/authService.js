import { supabase, isSupabaseConfigured } from '../lib/supabase'
import { hashBypassPassword, isSebGateOn, isSebBrowser, grantBypass, SebRequiredError } from '../utils/sebGate'
import { examBrowserCodeReady } from './SEBService'

/**
 * Authentication Service for CAT Poltektrans
 * Optimized: DB-first login to reduce Supabase Auth load
 */

// LocalStorage keys for session persistence
const USER_PROFILE_KEY = 'cat_user'
const SESSION_TOKEN_KEY = 'cat_session_token'

// Roles allowed to be logged in from several devices/tabs at once. They get a
// fixed "multi_device_allowed" token so a new login never kicks out the old
// one. Only mahasiswa and pengawas stay single-session (exam integrity).
const MULTI_DEVICE_ROLES = ['admin_prodi', 'superadmin', 'admin', 'dosen']
const isMultiDeviceRole = (role) => MULTI_DEVICE_ROLES.includes(role)

/**
 * "Wajib SEB" gate: called after the password is verified and BEFORE a
 * session token is written, so a refused attempt from a normal browser never
 * logs the student out of their real SEB session on another device.
 * Reads the setting straight from the database (not the cached context).
 */
async function enforceSebGate(user, options = {}) {
    if (user?.role !== 'mahasiswa') return
    await examBrowserCodeReady()
    const { data } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', 'app_config')
        .maybeSingle()
    const config = data?.value || {}
    if (!isSebGateOn(config) || isSebBrowser(config)) return

    const bypass = (options.sebBypassPassword || '').trim()
    if (!bypass) {
        throw new SebRequiredError('SEB_REQUIRED',
            /android/i.test(navigator.userAgent)
                ? 'Akun mahasiswa hanya bisa login menggunakan exam browser kampus. Jika Anda sudah memakai exam browser, buka ujian lewat link/QR exam browser dari admin.'
                : 'Akun mahasiswa hanya bisa login menggunakan Safe Exam Browser (SEB).')
    }
    if (!config.sebBypassHash) {
        throw new SebRequiredError('SEB_BYPASS_NOT_SET',
            'Password uji coba belum diatur oleh admin. Buka akun ini lewat SEB.')
    }
    if (await hashBypassPassword(bypass) !== config.sebBypassHash) {
        throw new SebRequiredError('SEB_BYPASS_WRONG', 'Password uji coba admin salah.')
    }
    grantBypass(user.id)
}

/**
 * Generate unique session token
 */
function generateSessionToken() {
    return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}-${Math.random().toString(36).substr(2, 9)}`
}

// Profile columns read after login. The password column is never read here.
const PROFILE_COLUMNS = `
    id, nim_nip, nip, nama, email, role, status, auth_id,
    ttd_qr_enabled,
    prodi_id, kelas_id, matkul_ids, kelas_ids, prodi_ids,
    prodi:prodi_id(id, nama, kode),
    kelas:kelas_id(id, nama)
`

/**
 * After a password check passed: SEB gate, single-session token, cache.
 */
async function finishLogin(user, session, options) {
    if (user.status !== 'active') {
        if (session) await supabase.auth.signOut({ scope: 'local' }).catch(() => {})
        throw new Error('Akun tidak aktif. Hubungi administrator.')
    }

    try {
        await enforceSebGate(user, options)
    } catch (gateError) {
        // Drop only this browser's auth session; leave session_token alone
        if (session) await supabase.auth.signOut({ scope: 'local' }).catch(() => {})
        throw gateError
    }

    // Generate session token (skipped for multi-device roles)
    if (!isMultiDeviceRole(user.role)) {
        const sessionToken = generateSessionToken()
        await supabase
            .from('users')
            .update({ session_token: sessionToken })
            .eq('id', user.id)
        localStorage.setItem(SESSION_TOKEN_KEY, sessionToken)
    } else {
        // Fixed token for multi-device roles so validation always passes
        localStorage.setItem(SESSION_TOKEN_KEY, 'multi_device_allowed')
    }

    const formattedUser = formatUserProfile(user, session)
    localStorage.setItem(USER_PROFILE_KEY, JSON.stringify(formattedUser))
    return formattedUser
}

/**
 * Sign in with NIM/NIP (or username) and password.
 * 1. Ask the database for this account's Supabase Auth email (RPC
 *    login_email). The password never leaves Supabase Auth.
 * 2. Accounts not moved to Supabase Auth yet: old check, kept only until
 *    every account has been moved (see supabase/security/).
 */
export async function signInWithNimNip(nimNip, password, options = {}) {
    try {
        const identifier = (nimNip || '').trim()

        // === SUPABASE AUTH ===
        const { data: authEmail, error: rpcError } = await supabase
            .rpc('login_email', { p_identifier: identifier })
        if (rpcError && rpcError.code !== 'PGRST202') {
            // PGRST202 = function not installed yet -> fall through to legacy
            console.error('[AuthService] login_email error:', rpcError)
        }

        if (authEmail) {
            const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
                email: authEmail,
                password
            })
            if (authError || !authData?.session) {
                throw new Error('Password salah')
            }

            const { data: user, error: profileError } = await supabase
                .from('users')
                .select(PROFILE_COLUMNS)
                .eq('auth_id', authData.user.id)
                .maybeSingle()
            if (profileError || !user) {
                await supabase.auth.signOut({ scope: 'local' }).catch(() => {})
                throw new Error('Profil pengguna tidak ditemukan. Hubungi administrator.')
            }

            const formattedUser = await finishLogin(user, authData.session, options)
            return { data: formattedUser, error: null }
        }

        // === LEGACY (account not moved to Supabase Auth yet) ===
        const legacyColumns = `${PROFILE_COLUMNS}, password`
        let existingUser = null
        const { data: byNimNip } = await supabase
            .from('users')
            .select(legacyColumns)
            .ilike('nim_nip', identifier)
            .maybeSingle()
        existingUser = byNimNip
        if (!existingUser) {
            const { data: byUsername } = await supabase
                .from('users')
                .select(legacyColumns)
                .ilike('username', identifier)
                .maybeSingle()
            existingUser = byUsername
        }

        if (!existingUser) {
            throw new Error('NIM/NIP tidak ditemukan dalam sistem')
        }
        if (existingUser.auth_id) {
            // Moved to Supabase Auth but login_email gave nothing: inactive
            throw new Error('Akun tidak aktif. Hubungi administrator.')
        }
        if (!existingUser.password || password !== existingUser.password) {
            throw new Error('Password salah')
        }

        const { password: _pw, ...userWithoutPassword } = existingUser
        const formattedUser = await finishLogin(userWithoutPassword, null, options)
        return { data: formattedUser, error: null }
    } catch (error) {
        console.error('[AuthService] Sign in error:', error)
        return { data: null, error }
    }
}

/**
 * Sign up a new user (admin function)
 */
export async function signUpUser(nimNip, password, userData) {
    try {
        const email = `${nimNip.toLowerCase()}@cat.poltektrans.local`

        // Create auth user
        const { data: authData, error: authError } = await supabase.auth.admin.createUser({
            email,
            password,
            email_confirm: true
        })

        if (authError) throw authError

        // Create user profile
        const { data: profile, error: profileError } = await supabase
            .from('users')
            .insert({
                ...userData,
                nim_nip: nimNip,
                auth_id: authData.user.id
            })
            .select()
            .single()

        if (profileError) throw profileError

        return { data: profile, error: null }
    } catch (error) {
        console.error('[AuthService] Sign up error:', error)
        return { data: null, error }
    }
}

/**
 * Clear this browser's session only. Unlike signOut() it does NOT clear
 * session_token in the database, so the user's session on another device
 * (e.g. their SEB) stays valid.
 */
export async function signOutLocal() {
    localStorage.removeItem(USER_PROFILE_KEY)
    localStorage.removeItem(SESSION_TOKEN_KEY)
    try {
        await supabase.auth.signOut({ scope: 'local' })
    } catch { /* ignore */ }
}

/**
 * Sign out current user
 */
export async function signOut() {
    // Clear session token from database
    const localUser = localStorage.getItem(USER_PROFILE_KEY)
    if (localUser) {
        try {
            const user = JSON.parse(localUser)
            if (user?.id) {
                await supabase
                    .from('users')
                    .update({ session_token: null })
                    .eq('id', user.id)
            }
        } catch (e) {
            console.error('[AuthService] Error clearing session token:', e)
        }
    }

    // Clear localStorage
    localStorage.removeItem(USER_PROFILE_KEY)
    localStorage.removeItem(SESSION_TOKEN_KEY)

    try {
        const { error } = await supabase.auth.signOut()
        if (error) throw error
        return { error: null }
    } catch (error) {
        console.error('[AuthService] Sign out error:', error)
        return { error }
    }
}

/**
 * Get current session
 */
export async function getSession() {
    return await supabase.auth.getSession()
}

/**
 * Validate current session - check if session token still matches DB
 * OPTIMIZED: Uses lightweight select (only session_token column)
 */
export async function validateSession() {
    const localUser = localStorage.getItem(USER_PROFILE_KEY)
    const localToken = localStorage.getItem(SESSION_TOKEN_KEY)

    if (!localUser || !localToken) {
        return { valid: false, reason: 'no_session' }
    }

    // Skip validation for multi-device roles (see MULTI_DEVICE_ROLES)
    if (localToken === 'multi_device_allowed') {
        return { valid: true }
    }

    try {
        let userId = null
        if (localUser) {
            const user = JSON.parse(localUser)
            userId = user.id
        }

        if (!userId) {
            return { valid: false, reason: 'no_session' }
        }

        // Lightweight query - only fetch session_token column
        const { data, error } = await supabase
            .from('users')
            .select('session_token')
            .eq('id', userId)
            .single()

        if (error) {
            console.error('[AuthService] Session validation error:', error)
            return { valid: true } // Don't logout on network errors
        }

        // If database token doesn't match local token, session is invalid
        if (data.session_token !== localToken) {
            console.log('[AuthService] Session invalidated - logged in elsewhere')
            return { valid: false, reason: 'session_invalidated' }
        }

        return { valid: true }
    } catch (e) {
        console.error('[AuthService] Session validation error:', e)
        return { valid: true } // Don't logout on errors
    }
}

/**
 * Get current user profile - OPTIMIZED: uses localStorage cache first
 */
export async function getCurrentUser() {
    // A cached profile only counts while there is a Supabase Auth session.
    // Sessions from the old login (no Supabase session) must log in again:
    // the database no longer answers requests without one.
    const localUser = localStorage.getItem(USER_PROFILE_KEY)
    if (localUser) {
        const { data: { session: cachedSession } } = await supabase.auth.getSession()
        if (!cachedSession) {
            localStorage.removeItem(USER_PROFILE_KEY)
            localStorage.removeItem(SESSION_TOKEN_KEY)
            return null
        }
        try {
            return JSON.parse(localUser)
        } catch {
            localStorage.removeItem(USER_PROFILE_KEY)
        }
    }

    // Only check Supabase Auth session if no cached profile
    try {
        const { data: { session } } = await supabase.auth.getSession()
        if (!session) return null

        const { data: profile } = await supabase
            .from('users')
            .select(`
                id, nim_nip, nip, nama, email, role, status, auth_id,
                ttd_qr_enabled,
                prodi_id, kelas_id, matkul_ids, kelas_ids, prodi_ids,
                prodi:prodi_id(id, nama, kode),
                kelas:kelas_id(id, nama)
            `)
            .eq('auth_id', session.user.id)
            .single()

        if (profile) {
            const formattedUser = formatUserProfile(profile, session)
            // Cache the profile for future calls
            localStorage.setItem(USER_PROFILE_KEY, JSON.stringify(formattedUser))
            return formattedUser
        }
    } catch (e) {
        console.error('[AuthService] getCurrentUser error:', e)
    }

    return null
}

/**
 * Subscribe to auth state changes
 */
export function onAuthStateChange(callback) {
    // IMPORTANT: never call another supabase.auth.* method (getSession,
    // signInWithPassword, etc.) inside this callback. Supabase invokes it while
    // holding the auth lock, so an awaited auth call here DEADLOCKS the client:
    // the lock is never released and every later sign-in and token-bearing
    // request hangs forever (symptom: login stuck on "Memproses…" and the DB
    // status badge stuck on "Menghubungkan…" when returning to /login while a
    // session already exists). Read the cached profile from localStorage
    // synchronously instead — no supabase call, no deadlock.
    return supabase.auth.onAuthStateChange((event, session) => {
        let profile = null
        if (session) {
            try {
                const raw = localStorage.getItem(USER_PROFILE_KEY)
                profile = raw ? JSON.parse(raw) : null
            } catch {
                profile = null
            }
        }
        callback(event, session ? { ...session, profile } : session)
    })
}

/**
 * Merge fields into the cached user profile (localStorage 'cat_user') so a
 * profile edit survives a reload without re-fetching.
 */
export function patchCachedProfile(patch) {
    try {
        const raw = localStorage.getItem(USER_PROFILE_KEY)
        if (!raw) return
        const current = JSON.parse(raw)
        localStorage.setItem(USER_PROFILE_KEY, JSON.stringify({ ...current, ...patch }))
    } catch {
        /* storage blocked */
    }
}

/**
 * Update user password
 */
export async function updatePassword(newPassword) {
    // Goes through public.users so Supabase Auth and the superadmin password
    // vault are updated together (trigger b_users_password)
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return { data: null, error: new Error('Sesi berakhir, silakan login ulang') }
    const { error } = await supabase
        .from('users')
        .update({ password: newPassword })
        .eq('auth_id', session.user.id)
    return { data: error ? null : { user: session.user }, error }
}

// ============================================
// Helper Functions
// ============================================

function formatUserProfile(profile, session) {
    // Parse JSON fields for dosen (could be string or array)
    const parseJsonField = (field) => {
        if (!field) return []
        if (typeof field === 'string') {
            try {
                return JSON.parse(field)
            } catch {
                return []
            }
        }
        return Array.isArray(field) ? field : []
    }

    return {
        id: profile.id,
        authId: session?.user?.id,
        nimNip: profile.nim_nip,
        nim: profile.nim_nip, // alias for compatibility
        nim_nip: profile.nim_nip, // snake_case alias (used by print signatures)
        nip: profile.nip || '', // official NIP for signatures (separate from login nim_nip)
        ttd_qr_enabled: profile.ttd_qr_enabled ?? false, // QR e-signature on prints
        nama: profile.nama,
        name: profile.nama, // alias for compatibility
        email: profile.email,
        role: profile.role,
        status: profile.status,
        prodiId: profile.prodi_id,
        prodi_id: profile.prodi_id, // snake_case alias for consistency
        prodi: profile.prodi,
        kelasId: profile.kelas_id,
        kelas_id: profile.kelas_id, // snake_case alias for consistency
        kelas: profile.kelas,
        // Dosen-specific fields
        matkulIds: parseJsonField(profile.matkul_ids),
        kelasIds: parseJsonField(profile.kelas_ids),
        prodiIds: parseJsonField(profile.prodi_ids),
        matkul_ids: profile.matkul_ids, // Keep original for compatibility
        session: session
    }
}

async function checkLegacyUser(nimNip, password) {
    // Check if user exists in database without auth_id
    const { data: user } = await supabase
        .from('users')
        .select(`
            id, nim_nip, nip, nama, email, role, status, auth_id,
            ttd_qr_enabled,
            prodi_id, kelas_id, matkul_ids, kelas_ids, prodi_ids,
            prodi:prodi_id(id, nama, kode),
            kelas:kelas_id(id, nama)
        `)
        .eq('nim_nip', nimNip)
        .is('auth_id', null)
        .single()

    if (user) {
        return formatUserProfile(user, null)
    }
    return null
}

// Export for use in components
export default {
    signInWithNimNip,
    signUpUser,
    signOut,
    signOutLocal,
    getSession,
    getCurrentUser,
    onAuthStateChange,
    updatePassword,
    patchCachedProfile,
    validateSession,
    isSupabaseConfigured
}
