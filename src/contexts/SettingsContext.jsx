import { createContext, useContext, useState, useEffect } from 'react'
import { appSettingsService, isSupabaseConfigured } from '../services/supabaseService'
import { getCurrentAcademicYear } from '../utils/academicYear'
import { SEBService } from '../services/SEBService'

// Default settings
const DEFAULT_SETTINGS = {
    appName: 'POLTEKTRANS EXAM',
    appSubtitle: 'Sistem Ujian Online',
    logoUrl: '/logo.png',
    primaryColor: '#1e3a5f', // Navy blue
    secondaryColor: '#d4af37', // Gold
    institution: 'Politeknik Transportasi Sungai, Danau dan Penyeberangan Palembang',
    address: 'Jl. Residen Abdul Rozak, Palembang',
    phone: '(0711) 712345',
    email: 'info@poltektrans.ac.id',
    tahunAkademik: getCurrentAcademicYear(),
    // Kepala Bagian Administrasi Akademik dan Ketarunaan
    kepalaBaaName: '',
    kepalaBaaNip: ''
}

// Color presets
export const COLOR_PRESETS = [
    { name: 'Cyan (Default)', primary: '#0891b2', secondary: '#ca8a04' },
    { name: 'Blue', primary: '#2563eb', secondary: '#dc2626' },
    { name: 'Indigo', primary: '#4f46e5', secondary: '#ea580c' },
    { name: 'Purple', primary: '#7c3aed', secondary: '#059669' },
    { name: 'Emerald', primary: '#059669', secondary: '#7c3aed' },
    { name: 'Teal', primary: '#0d9488', secondary: '#b45309' },
    { name: 'Navy', primary: '#1e3a5f', secondary: '#d4af37' },
    { name: 'Maroon', primary: '#7f1d1d', secondary: '#1e3a5f' }
]

const SettingsContext = createContext(null)

export function useSettings() {
    return useContext(SettingsContext)
}

const SETTINGS_CACHE_KEY = 'cat_settings_cache'

export function SettingsProvider({ children }) {
    // Last settings seen are kept in the browser, so the logo, name and
    // colours show at once; the database copy replaces them a moment later
    const [settings, setSettings] = useState(() => {
        try {
            const cached = JSON.parse(localStorage.getItem(SETTINGS_CACHE_KEY) || 'null')
            return cached ? { ...DEFAULT_SETTINGS, ...cached } : DEFAULT_SETTINGS
        } catch {
            return DEFAULT_SETTINGS
        }
    })
    const [isLoaded, setIsLoaded] = useState(() => {
        try { return !!localStorage.getItem(SETTINGS_CACHE_KEY) } catch { return false }
    })
    const [isSaving, setIsSaving] = useState(false)

    // Load settings from Supabase on mount
    useEffect(() => {
        const loadSettings = async () => {
            try {
                if (isSupabaseConfigured()) {
                    const supabaseSettings = await appSettingsService.get('app_config')
                    if (supabaseSettings) {
                        setSettings({ ...DEFAULT_SETTINGS, ...supabaseSettings })
                        try { localStorage.setItem(SETTINGS_CACHE_KEY, JSON.stringify(supabaseSettings)) } catch { /* full or blocked */ }
                    }
                    // If null, use DEFAULT_SETTINGS (already set as initial state)
                }
            } catch (e) {
                console.error('Failed to load settings from Supabase:', e)
                // Use default settings on error
            }
            setIsLoaded(true)
        }

        loadSettings()
    }, [])

    // Keep the admin's Android exam browser keywords available to SEB checks
    useEffect(() => {
        SEBService.setExtraKeywords(settings?.examBrowserKeywords || '')
        SEBService.setExamBrowserCodeHash(settings?.examBrowserCodeHash || '')
    }, [settings?.examBrowserKeywords, settings?.examBrowserCodeHash])

    // Apply CSS custom properties when settings change
    useEffect(() => {
        if (isLoaded) {
            document.documentElement.style.setProperty('--color-primary', settings.primaryColor)
            document.documentElement.style.setProperty('--color-secondary', settings.secondaryColor)

            // Generate lighter/darker variants
            const primaryHSL = hexToHSL(settings.primaryColor)
            if (primaryHSL) {
                // Pale tint for light backgrounds (badges, summary panels,
                // selected rows). Must stay very light so dark text on top of
                // it stays readable — a +15% bump left dark brand colours
                // nearly mid-tone, hiding the text.
                document.documentElement.style.setProperty('--color-primary-light',
                    `hsl(${primaryHSL.h}, ${Math.min(primaryHSL.s, 45)}%, 94%)`)
                document.documentElement.style.setProperty('--color-primary-dark',
                    `hsl(${primaryHSL.h}, ${primaryHSL.s}%, ${Math.max(primaryHSL.l - 15, 5)}%)`)
                
                // Dark mode optimized variants
                document.documentElement.style.setProperty('--color-primary-dm',
                    `hsl(${primaryHSL.h}, ${primaryHSL.s}%, 72%)`)
                document.documentElement.style.setProperty('--color-primary-light-dm',
                    `hsl(${primaryHSL.h}, ${primaryHSL.s}%, 18%)`)
                document.documentElement.style.setProperty('--color-primary-dark-dm',
                    `hsl(${primaryHSL.h}, ${primaryHSL.s}%, 58%)`)
            }

            const secondaryHSL = hexToHSL(settings.secondaryColor)
            if (secondaryHSL) {
                document.documentElement.style.setProperty('--color-secondary-light',
                    `hsl(${secondaryHSL.h}, ${secondaryHSL.s}%, ${Math.min(secondaryHSL.l + 15, 95)}%)`)
                document.documentElement.style.setProperty('--color-secondary-dark',
                    `hsl(${secondaryHSL.h}, ${secondaryHSL.s}%, ${Math.max(secondaryHSL.l - 15, 5)}%)`)
                
                // Dark mode optimized variants
                document.documentElement.style.setProperty('--color-secondary-dm',
                    `hsl(${secondaryHSL.h}, ${secondaryHSL.s}%, 72%)`)
                document.documentElement.style.setProperty('--color-secondary-light-dm',
                    `hsl(${secondaryHSL.h}, ${secondaryHSL.s}%, 18%)`)
                document.documentElement.style.setProperty('--color-secondary-dark-dm',
                    `hsl(${secondaryHSL.h}, ${secondaryHSL.s}%, 58%)`)
            }
        }
    }, [settings, isLoaded])

    const updateSettings = async (newSettings) => {
        // Merge with current state
        const updated = { ...settings, ...newSettings }
        setSettings(updated)

        // Save to Supabase — always merge with LATEST DB data to prevent overwriting
        if (isSupabaseConfigured()) {
            setIsSaving(true)
            try {
                // Read the latest from DB first to avoid overwriting with stale state
                const latestFromDb = await appSettingsService.get('app_config')
                const merged = { ...DEFAULT_SETTINGS, ...latestFromDb, ...newSettings }
                await appSettingsService.set('app_config', merged)
                setSettings(merged) // Sync local state with what was actually saved
                try { localStorage.setItem(SETTINGS_CACHE_KEY, JSON.stringify(merged)) } catch { /* full or blocked */ }
                console.log('[Settings] Saved to Supabase (merged with DB)', Object.keys(newSettings))
            } catch (e) {
                console.error('Failed to save settings to Supabase:', e)
                setSettings(settings) // Revert on failure
                throw e
            } finally {
                setIsSaving(false)
            }
        }
    }

    const resetSettings = async () => {
        setSettings(DEFAULT_SETTINGS)

        // Reset in Supabase - save defaults instead of deleting
        if (isSupabaseConfigured()) {
            try {
                await appSettingsService.set('app_config', DEFAULT_SETTINGS)
            } catch (e) {
                console.error('Failed to reset settings in Supabase:', e)
            }
        }
    }

    const value = {
        settings,
        updateSettings,
        saveSettings: updateSettings, // Alias for updateSettings
        resetSettings,
        isLoaded,
        isSaving
    }

    return (
        <SettingsContext.Provider value={value}>
            {children}
        </SettingsContext.Provider>
    )
}

// Helper: Convert hex to HSL
function hexToHSL(hex) {
    const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex)
    if (!result) return null

    let r = parseInt(result[1], 16) / 255
    let g = parseInt(result[2], 16) / 255
    let b = parseInt(result[3], 16) / 255

    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    let h, s, l = (max + min) / 2

    if (max === min) {
        h = s = 0
    } else {
        const d = max - min
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
        switch (max) {
            case r: h = ((g - b) / d + (g < b ? 6 : 0)) / 6; break
            case g: h = ((b - r) / d + 2) / 6; break
            case b: h = ((r - g) / d + 4) / 6; break
        }
    }

    return { h: Math.round(h * 360), s: Math.round(s * 100), l: Math.round(l * 100) }
}

export default SettingsContext
