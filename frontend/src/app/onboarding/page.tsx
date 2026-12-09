'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import Link from 'next/link'
import { CircleCheck, File, FileSpreadsheet, FileText, FlaskConical, LoaderCircle, Paperclip } from 'lucide-react'
import { supabase } from '@/lib/supabase'
import MicButton from '@/app/components/MicButton'
import { trackEvent, trackOaiEvent, identifyUser, getFirstTouch } from '@/lib/analytics'
import { resolvePendingTrialConversion, trackTrialSignupConversion } from '@/lib/adsConversion'
import { PLANS, type PlanId } from '@/lib/plans'
import { TrialCardStep, trialEndDate, type CardResult } from './TrialCardStep'
import NotificationPreferences from '@/components/NotificationPreferences'
import BusinessVerification from '@/components/BusinessVerification'
import { authedFetch } from '@/lib/api'
import FinalSetup, { type SetupState } from '@/components/FinalSetup'
import CalendarConnect from '@/components/CalendarConnect'
import PasswordField from '@/components/PasswordField'

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

/**
 * The id for THIS signup attempt, stable across the card step, a remount and a
 * retry. The card step binds a Stripe Customer to it and the provisioner claims
 * or resumes a tenant by it, so both must see the same value -- a fresh one at
 * either point creates a second Customer or a second tenant.
 */
function getOnboardingKey(): string {
  try {
    const existing = sessionStorage.getItem('ol_onboarding_key')
    if (existing) return existing
    const minted = crypto.randomUUID()
    sessionStorage.setItem('ol_onboarding_key', minted)
    return minted
  } catch {
    // Private mode or storage disabled. Signup still works; it simply cannot
    // resume, and the card step will mint its own Customer for this attempt.
    return crypto.randomUUID()
  }
}


const INDUSTRIES = [
  { value: 'realtor',    label: 'Realtor / Real Estate' },
  { value: 'clinic',     label: 'Medical Clinic' },
  { value: 'dental',     label: 'Dental / Physiotherapy' },
  { value: 'legal',      label: 'Law Firm / Legal Services' },
  { value: 'plumber',    label: 'Plumbing & HVAC' },
  { value: 'builder',    label: 'Builder / Contractor' },
  { value: 'restaurant', label: 'Restaurant / Café' },
  { value: 'beauty',     label: 'Hair & Beauty Salon' },
  { value: 'fashion_apparel', label: 'Fashion & Apparel' },
  { value: 'automotive', label: 'Automotive — Dealership, Repair & Body' },
  { value: 'insurance',  label: 'Insurance — Broker / Agency' },
  { value: 'public_office', label: 'Government & Public Office' },
  { value: 'courier',    label: 'Courier & Delivery' },
  { value: 'custom',     label: 'Other (describe your business)' },
]

const INDUSTRY_LABEL: Record<string, string> = Object.fromEntries(
  INDUSTRIES.map(i => [i.value, i.label]),
)

// Industry-specific document upload hint
const DOC_HINT: Record<string, string> = {
  restaurant: 'Upload your menu and any set-menu or catering sheets.',
  dental:     'Upload your treatment price list and new-patient info.',
  clinic:     'Upload your services list, pricing, and patient FAQs.',
  realtor:    'Upload listing guides, buyer/seller info, and fee schedules.',
  legal:      'Upload your service descriptions and fee information.',
  plumber:    'Upload your service catalogue and call-out price list.',
  builder:    'Upload project brochures and service information.',
  beauty:     'Upload your service menu and price list.',
  parliament: 'Upload casework guidance and constituency information.',
  custom:     'Upload brochures, price lists, menus, FAQs, or policy documents.',
}

const AGENT_NAMES = ['Alex', 'Emma', 'Sophia', 'Mia', 'Sam']

const PROVISION_STEPS = [
  'Creating your phone line...',
  'Training your AI...',
  'Going live...',
  'Processing your documents...',
]

const ANALYZE_STAGES = [
  'Website found',
  'Business identified',
  'Services extracted',
  'FAQs discovered',
  'Knowledge base prepared',
  'AI receptionist configured',
]

interface Country {
  code: string
  name: string
  dial: string
  flag: string
}

// Only countries the backend will actually accept. GB, AU and NZ all require
// supporting documents at the carrier, and the pipeline that carries a regulated
// tenant to a live number is Ireland's — so the backend refuses them
// (country_access.NOT_SERVABLE) rather than buy a British business an Irish
// number. Offering them here would send people to a guaranteed 503.
// Restore a country here in the same change that makes it servable.
const COUNTRIES: Country[] = [
  { code: 'CA', name: 'Canada',         dial: '+1',   flag: '🇨🇦' },
  { code: 'US', name: 'United States',  dial: '+1',   flag: '🇺🇸' },
  { code: 'IE', name: 'Ireland',        dial: '+353', flag: '🇮🇪' },
]

// The owner's IANA zone, sent with signup so the business isn't stored on the
// America/Toronto default. The backend checks it against the chosen country.
function browserTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || '' } catch { return '' }
}

function detectCountry(): string {
  try {
    // Timezone is the reliable geographic signal. Device language must NOT take
    // precedence — many Canadian (and other) devices are set to "en-US", which
    // would otherwise mis-detect them as the US.
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''
    if (/Toronto|Montreal|Vancouver|Edmonton|Winnipeg|Halifax|Regina|St_Johns|Moncton/.test(tz)) return 'CA'
    if (/Dublin/.test(tz)) return 'IE'
    if (tz.startsWith('America/')) return 'US'
    // Fall back to the device-language region only if timezone was inconclusive.
    const lang = navigator.language ?? ''
    if (lang.includes('-')) {
      const cc = lang.split('-').pop()?.toUpperCase() ?? ''
      if (COUNTRIES.some(c => c.code === cc)) return cc
    }
  } catch {}
  return 'CA'
}

function fileIcon(name: string) {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  const Icon = ['xlsx', 'xls'].includes(ext) ? FileSpreadsheet
    : ['pdf', 'docx', 'doc'].includes(ext) ? FileText : File
  return <Icon size={16} strokeWidth={1.7} aria-hidden="true" />
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

interface ProvisionResult {
  tenant_id: string
  phone_number: string
  assistant_id: string
  status: string
  dashboard_url: string
  // W9I-B. The backend now reports where onboarding actually got to, because a
  // country whose regulator must be satisfied first finishes signup WITHOUT a
  // phone number — a real account, not a failure. Switch on this, never on the
  // absence of phone_number.
  onboarding_state?: 'provisioning' | 'regulatory_required' | 'active'
  next_step?: string
  // Which trial is running on the live line, if any. Drives the Google Ads
  // conversion; see lib/adsConversion.
  trial_activation?: 'card' | 'fallback'
  // Present only when the trial subscription was created. Absent if Stripe was
  // unavailable, in which case the tenant is live on the card-free fallback trial.
  trial?: { plan: string; status: string; trial_ends_at: string | null }
}

interface Detection {
  business_name: string
  industry: string
  industry_confidence: number
  business_subtype?: string
  business_description?: string
  country: string
  services: string[]
  service_areas: string[]
  faqs: { q: string; a: string }[]
  policies: string[]
  faq_count: number
  suggested_instructions: string
  business_brief: string
  scrape_ok: boolean
  knowledge_chars: number
  analysis_token: string
  website_url: string
}

type Stage = 'url' | 'analyzing' | 'customize' | 'review' | 'plan' | 'payment' | 'provisioning' | 'calendar' | 'notifications' | 'verification' | 'finalsetup' | 'done'

const LogoMark = () => (
  <svg width="28" height="28" viewBox="0 0 28 28" fill="none" style={{ color: 'var(--text)', flexShrink: 0 }}>
    <path d="M 15.9,3.2 A 11,11 0 0,1 15.9,24.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
    <path d="M 12.1,24.8 A 11,11 0 0,1 12.1,3.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
    <line x1="10.5" y1="12.5" x2="10.5" y2="16.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
    <line x1="14"   y1="9.5"  x2="14"   y2="18.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
    <line x1="17.5" y1="11.5" x2="17.5" y2="17"   stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
  </svg>
)

const Check = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
    <polyline points="20 6 9 17 4 12" />
  </svg>
)

export default function OnboardingPage() {
  const [stage, setStage] = useState<Stage>('url')
  const [setup, setSetup] = useState<SetupState | null>(null)
  /** The stage the RESUME effect dropped us on, or null if we arrived normally.
   *  Only used to offer a way out of it — never to decide where to go. */
  const [resumedStage, setResumedStage] = useState<Stage | null>(null)
  const [finalError, setFinalError] = useState('')
  const [declining, setDeclining] = useState(false)
  const [declineError, setDeclineError] = useState('')
  // Minted once per signup attempt and reused by both the card step and the
  // provisioner. useState's initialiser runs exactly once, so a re-render cannot
  // mint a second key and quietly create a second Stripe Customer.
  const [onboardingKeyForCard] = useState(getOnboardingKey)
  const [path, setPath]   = useState<'website' | 'manual'>('website')
  const [form, setForm] = useState({
    website_url:          '',
    email:                '',
    business_name:        '',
    industry:             'custom',
    country:              'CA',
    extra_instructions:   '',
    agent_name:           'Alex',
    voice_gender:         'female',
    business_description: '',
    password:             '',
  })
  const [detected, setDetected]     = useState<Detection | null>(null)
  const [analysisToken, setToken]   = useState('')
  // Default to the recommended plan so the plan step is a confirmation, not a
  // decision from scratch.
  const [plan, setPlan]             = useState<PlanId>(PLANS.find(p => p.popular)?.id ?? 'pro')
  const [customAgent, setCustomAgent] = useState(false)
  const [files, setFiles]           = useState<File[]>([])
  const [dragOver, setDragOver]     = useState(false)
  const [stepIndex, setStepIndex]   = useState(0)
  const [analyzeIndex, setAnalyzeIndex] = useState(0)
  const [result, setResult]         = useState<ProvisionResult | null>(null)
  const [error, setError]           = useState<string | null>(null)
  // Part of the payment stage's key. A provision can fail before the exit animation
  // ends, and AnimatePresence would then revive the same card form, still "working"
  // and holding a used SetupIntent. A new key always mounts a fresh one.
  const [paymentAttempt, setPaymentAttempt] = useState(0)
  const fileInputRef                = useRef<HTMLInputElement>(null)

  useEffect(() => {
    // Country relies on client-only navigator/Intl, so it must be detected
    // after mount (SSR renders the default 'CA' to avoid a hydration mismatch).
    const cc = detectCountry()
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setForm(f => ({ ...f, country: cc }))
  }, [])

  useEffect(() => {
    const ft = getFirstTouch()
    trackEvent('signup_started', ft)
    trackEvent('onboarding_started', ft)
  }, [])

  // Provisioning step animation
  useEffect(() => {
    if (stage !== 'provisioning') return
    const total = files.length > 0 ? PROVISION_STEPS.length : PROVISION_STEPS.length - 1
    const interval = setInterval(() => {
      setStepIndex(i => Math.min(i + 1, total - 1))
    }, 12000)
    return () => clearInterval(interval)
  }, [stage, files.length])

  // Analysis checklist animation — advances while the request is in flight,
  // holding the final stage until the real response resolves. (index is reset
  // to 0 in runAnalysis() before the stage switches, so no setState here.)
  useEffect(() => {
    if (stage !== 'analyzing') return
    const interval = setInterval(() => {
      setAnalyzeIndex(i => Math.min(i + 1, ANALYZE_STAGES.length - 2))
    }, 1100)
    return () => clearInterval(interval)
  }, [stage])

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target
    setForm(f => ({ ...f, [name]: value }))
  }

  const appendField = (name: 'business_description' | 'extra_instructions', t: string) => {
    setForm(f => {
      const prev = (f[name] || '').trim()
      return { ...f, [name]: (prev ? prev + ' ' : '') + t }
    })
  }

  const addFiles = useCallback((incoming: FileList | null) => {
    if (!incoming) return
    const allowed = ['pdf', 'docx', 'doc', 'xlsx', 'xls', 'txt', 'md', 'csv']
    const newFiles = Array.from(incoming).filter(f => {
      const ext = f.name.split('.').pop()?.toLowerCase() ?? ''
      return allowed.includes(ext)
    })
    setFiles(prev => {
      const existing = new Set(prev.map(f => f.name))
      const unique = newFiles.filter(f => !existing.has(f.name))
      return [...prev, ...unique].slice(0, 10)
    })
  }, [])

  const removeFile = (name: string) =>
    setFiles(prev => prev.filter(f => f.name !== name))

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    addFiles(e.dataTransfer.files)
  }

  // ── Step 1 → analysis ──
  const runAnalysis = async () => {
    setError(null)
    setAnalyzeIndex(0)
    setStage('analyzing')
    trackEvent('website_analysis_started', { has_url: !!form.website_url })
    const t0 = Date.now()

    try {
      const res = await fetch(`${API}/onboarding/analyze-website`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ website_url: form.website_url, email: form.email }),
      })
      if (!res.ok) throw new Error(`Analysis failed (${res.status})`)
      const d: Detection = await res.json()
      setDetected(d)
      setToken(d.analysis_token || '')

      // Prefill the customize step from detection (keep any user-typed name)
      setForm(f => ({
        ...f,
        business_name:      f.business_name || d.business_name || '',
        // Only pre-select the industry when the classifier is confident; otherwise
        // fall back to 'custom' (prompts the user to describe/pick) rather than
        // asserting a wrong vertical.
        industry:           d.industry && (d.industry_confidence ?? 0) >= 0.6 ? d.industry : 'custom',
        country:            d.country && COUNTRIES.some(c => c.code === d.country) ? d.country : f.country,
        extra_instructions: f.extra_instructions || d.suggested_instructions || '',
        // AI-drafted from the crawl; the tenant can edit, replace, or record over it.
        business_description: f.business_description || d.business_description || '',
      }))
      trackEvent('website_analysis_succeeded', {
        industry_detected: d.industry,
        services_count: (d.services || []).length,
        faq_count: d.faq_count,
        scrape_ok: d.scrape_ok,
        duration_ms: Date.now() - t0,
      })
      setAnalyzeIndex(ANALYZE_STAGES.length - 1)
      setTimeout(() => setStage('customize'), 650)
    } catch {
      // Soft-fail: let the user fill in details manually
      trackEvent('website_analysis_failed', { duration_ms: Date.now() - t0 })
      setDetected(null)
      setStage('customize')
    }
  }

  const skipWebsite = () => {
    trackEvent('website_analysis_skipped', {})
    setDetected(null)
    setStage('customize')
  }

  // ── Final provision ──
  // Called once the card is confirmed. The card itself is not charged — provision
  // creates a trialing subscription from it only after the phone line is live.
  const handleProvision = async (card: CardResult) => {
    setError(null)
    setStepIndex(0)
    setStage('provisioning')

    trackEvent('provision_started', { industry: form.industry, has_website: !!form.website_url, plan })
    if (form.extra_instructions.trim()) {
      trackEvent('instructions_added', { length: form.extra_instructions.trim().length })
    }

    const body: Record<string, unknown> = {
      business_name: form.business_name,
      industry:      form.industry,
      country:       form.country,
      timezone:      browserTimeZone(),
      agent_name:    form.agent_name || 'Alex',
      voice_gender:  form.voice_gender || 'female',
      email:         form.email,
      password:      form.password,
      plan,
      card_setup_token:  card.cardSetupToken,
      payment_method_id: card.paymentMethodId,
      address:           card.address,
      billing_name:      card.billingName,
    }
    if (detected?.business_subtype) body.business_subtype = detected.business_subtype
    if (form.website_url)           body.website_url          = detected?.website_url || form.website_url
    if (form.extra_instructions)    body.extra_instructions   = form.extra_instructions
    if (form.business_description)  body.business_description  = form.business_description
    if (analysisToken)              body.analysis_token       = analysisToken

    // One opaque key per signup ATTEMPT, kept in sessionStorage so a refresh or a
    // second click resumes the same onboarding instead of creating another tenant.
    // The tenant is now created before any provider work, so this is what replaces
    // the accidental protection the old ordering gave us. Shared with the card
    // step, which binds one Stripe Customer to this same key (W9I-H.0.2).
    const onboardingKey = getOnboardingKey()
    body.onboarding_key = onboardingKey

    try {
      const res = await fetch(`${API}/onboarding/provision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.detail ?? `Request failed (${res.status})`)
      }
      const provisioned: ProvisionResult = await res.json()

      // Right after the server confirms the trial, ahead of sign-in and document
      // upload: either can fail or be abandoned, and the trial has started anyway.
      trackTrialSignupConversion(provisioned)

      if (form.email && form.password) {
        const { data: signInData } = await supabase.auth.signInWithPassword({ email: form.email, password: form.password })
        if (signInData?.user) {
          identifyUser(signInData.user.id, {
            email: form.email,
            tenant_id: provisioned.tenant_id,
            business_name: form.business_name,
            industry: form.industry,
            ...getFirstTouch(),
          })
        }
      }

      if (files.length > 0) {
        setStepIndex(PROVISION_STEPS.length - 1)
        try {
          const fd = new FormData()
          files.forEach(f => fd.append('files', f))
          await fetch(`${API}/knowledge/upload/${provisioned.tenant_id}`, { method: 'POST', body: fd })
          trackEvent('knowledge_base_uploaded', { file_count: files.length, source: 'onboarding' })
        } catch {}
      }

      trackEvent('onboarding_completed', { tenant_id: provisioned.tenant_id, ...getFirstTouch() })
      trackEvent('provisioning_completed', { tenant_id: provisioned.tenant_id, path })
      trackEvent('activation_screen_viewed', { tenant_id: provisioned.tenant_id })
      if (provisioned.trial?.trial_ends_at) {
        trackEvent('trial_started', { tenant_id: provisioned.tenant_id, plan })
        // OpenAI/ChatGPT Ads conversion. This is the campaign's configured
        // conversion (trial_started); it fires only when a real trial
        // subscription was created, at the true trial-start moment. event_id =
        // tenant id so it de-duplicates with the backend Conversions API event
        // for the same signup (services/openai_ads.py).
        trackOaiEvent(
          'trial_started',
          { type: 'plan_enrollment', plan_id: plan },
          { event_id: String(provisioned.tenant_id) },
        )
      }
      setResult(provisioned)
      // Remember the tenant so a refresh can resume from durable server state
      // rather than dropping the customer back at the start of the wizard.
      try { localStorage.setItem('ol_onboarding_tenant', String(provisioned.tenant_id)) } catch {}
      // Where a fresh tenant belongs is the same question resume asks, so ask it
      // the same way instead of re-deriving it from onboarding_state. Telling a
      // regulated customer "your account is ready" here was premature -- they
      // have no number and cannot get one until a regulator is satisfied -- and
      // the unregulated branch skipped the calendar step outright.
      await advance(String(provisioned.tenant_id), 'calendar')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.')
      // Back to the card step. It re-runs setup-card on mount, so the retry gets a
      // fresh SetupIntent rather than reusing one that may already be consumed.
      setPaymentAttempt(n => n + 1)
      setStage('payment')
    }
  }


  // ── RESUME FROM DURABLE SERVER STATE ───────────────────────────────────
  // Setup spans account creation, payment, a regulatory review that takes days,
  // an OAuth round trip and phone provisioning. Its position cannot live in
  // React state a refresh discards -- and it must not be re-derived here from
  // scattered fields, because two derivations drift and the browser's is the
  // one that lies. /onboarding/setup-state returns the stage; this obeys it.
  // localStorage carries the tenant ID only: a pointer, never a decision.
  const STAGE_FOR = useCallback((next: string): Stage => (({
    verification: 'verification', calendar: 'calendar',
    notifications: 'notifications', final_setup: 'finalsetup', ready: 'done',
  } as Record<string, Stage>)[next] ?? 'done'), [])

  /** Record an explicitly declined step, then go where the SERVER says.
   *  Until this existed, "Skip for now" and "I'll decide later" lived only in
   *  React state, so a refresh asked again forever. */
  const declineStep = useCallback(async (tid: string, step: 'booking' | 'notifications') => {
    const res = await authedFetch(`${API}/onboarding/decline-step/${tid}/${step}`,
                                  { method: 'POST' })
    if (!res.ok) throw new Error(String(res.status))
    const st: SetupState = await res.json()
    setSetup(st)
    setStage(STAGE_FOR(st.next_stage))
  }, [STAGE_FOR])

  /** Leave a resumed setup and begin a fresh one.
   *
   *  A FULL RELOAD, not a state reset, and deliberately so. The card step's
   *  onboarding key is captured once per mount (useState(getOnboardingKey)), so
   *  resetting in place would carry THIS attempt's key into the next one — and
   *  that key is what binds a Stripe Customer and claims a tenant. Reloading
   *  past a cleared sessionStorage is the only way to guarantee the new attempt
   *  gets its own.
   *
   *  It forgets a pointer in this browser and nothing else. The tenant, its
   *  subscription and any filing in progress are untouched and still reachable
   *  from the dashboard, which is why the copy must never say "cancel". */
  function startNewSetup() {
    try { localStorage.removeItem('ol_onboarding_tenant') } catch {}
    try { sessionStorage.removeItem('ol_onboarding_key') } catch {}
    trackEvent('onboarding_new_setup_chosen', { from_stage: stage })
    window.location.href = '/onboarding?new=1'
  }

  const syncSetupState = useCallback(async (tid: string) => {
    const res = await authedFetch(`${API}/onboarding/setup-state/${tid}`)
    if (!res.ok) return null
    const st = await res.json()
    setSetup(st)
    resolvePendingTrialConversion(tid, !!st.trial?.started)
    return st
  }, [])

  /** A step finished — ask the server where this tenant belongs now, and go.
   *
   *  Every completed step routes through this rather than naming its own
   *  successor. Two derivations of "what comes next" drift, and the browser's
   *  is the one that lies: the wizard used to send an unregulated signup
   *  straight from provisioning to notifications, skipping the calendar step
   *  that /onboarding/setup-state would bounce them back to on the next
   *  refresh. With this, the ORDER lives in exactly one place — the resolver —
   *  and moving a step is a change there and nowhere else.
   *
   *  `fallback` applies only when the server cannot be reached at all. */
  const advance = useCallback(async (tid: string, fallback: Stage) => {
    try {
      const st = await syncSetupState(tid)
      setStage(st ? STAGE_FOR(st.next_stage) : fallback)
    } catch { setStage(fallback) }
  }, [syncSetupState, STAGE_FOR])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      // An explicit "start a new setup" outranks the pointer. Honour it before
      // reading anything, then drop the marker from the URL so the attempt the
      // customer is about to make can still resume on its own refresh.
      let startingNew = false
      try { startingNew = new URLSearchParams(window.location.search).has('new') } catch {}
      if (startingNew) {
        try { localStorage.removeItem('ol_onboarding_tenant') } catch {}
        try { window.history.replaceState(null, '', '/onboarding') } catch {}
        return
      }
      let tid = ''
      try { tid = localStorage.getItem('ol_onboarding_tenant') || '' } catch { return }
      if (!tid) return
      try {
        const { data } = await supabase.auth.getSession()
        if (!data?.session) return            // not signed in: nothing to resume
        const st = await syncSetupState(tid)
        if (cancelled || !st) return
        // Only the tenant id matters for resume; the rest of the screen reads
        // from `setup`, which the server just gave us.
        setResult(prev => prev ?? ({ tenant_id: tid } as ProvisionResult))
        setStage(STAGE_FOR(st.next_stage))
        setResumedStage(STAGE_FOR(st.next_stage))
        if (st.phone?.permanent) {
          try { localStorage.removeItem('ol_onboarding_tenant') } catch {}
        }
      } catch { /* resume is best-effort; the wizard still works from the top */ }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const provisionTotal = files.length > 0 ? PROVISION_STEPS.length : PROVISION_STEPS.length - 1
  const provisionPct = stage === 'provisioning' ? ((stepIndex + 1) / provisionTotal) * 100 : 0
  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)

  // Verification joins the wide stages: it carries a three-step progress row,
  // six labelled fields and a review table, none of which read well in the
  // 480px column the short stages use.
  const cardWide = stage === 'customize' || stage === 'review' || stage === 'plan'
    || stage === 'payment' || stage === 'verification'

  return (
    <div className="ob-page" id="onboarding">
      <motion.div
        className="ob-card"
        initial={{ opacity: 0, y: 24 }} animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.6, ease: [0.4, 0, 0.2, 1] }}
        style={{ maxWidth: cardWide ? 540 : 480 }}
      >
        <div className="ob-logo">
          <LogoMark />
          <span style={{ fontSize: 14, fontWeight: 400, letterSpacing: '0.04em', color: 'var(--text)' }}>open lines</span>
        </div>

        {/* A resume with no way out is a trap: every visit to /onboarding landed
            a customer back on the stage they left, and the pointer that put them
            there is only cleared once a permanent number exists — which for a
            regulated country is days away. Resume stays; it just says so now,
            and offers the door. */}
        {resumedStage !== null && stage === resumedStage
          && stage !== 'finalsetup' && stage !== 'done' && (
          <div className="ob-resume">
            <p className="ob-resume-lead">Picking up where you left off.</p>
            <p className="ob-resume-copy">
              You already have a setup in progress, so we&rsquo;ve brought you back to it.
            </p>
            <button type="button" className="ob-resume-btn" onClick={startNewSetup}>
              Start a new setup instead
            </button>
            <p className="ob-resume-note">
              Your current setup stays safe — you can finish it any time from your dashboard.
            </p>
          </div>
        )}

        <AnimatePresence mode="wait">

          {/* ───────── STAGE: URL ───────── */}
          {stage === 'url' && (
            <motion.div key="url" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              {/* Free-trial badge */}
              <div style={{
                display: 'inline-flex', alignItems: 'center', gap: 7, marginBottom: 14,
                padding: '5px 12px', borderRadius: 999,
                background: 'rgba(34,197,94,0.10)', border: '1px solid rgba(34,197,94,0.30)',
              }}>
                <span style={{ width: 7, height: 7, borderRadius: '50%', background: '#22c55e', display: 'inline-block' }} />
                <span style={{ fontSize: 12, fontWeight: 700, color: '#15803d', letterSpacing: '0.01em' }}>7-Day Free Trial</span>
              </div>

              <div className="ob-title" style={{ fontFamily: 'var(--font-syne), sans-serif' }}>
                Your AI receptionist, live in minutes
              </div>
              <div className="ob-sub">
                Your AI answers every call from day one — set it up in under 10 minutes.
                Free for 7 days, cancel anytime before you&rsquo;re charged.
              </div>

              {/* Path chooser */}
              <div className="form-group">
                <label className="form-label">How would you like to get started?</label>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  {([['website', 'I have a website'], ['manual', "I don't have a website"]] as const).map(([p, label]) => {
                    const active = path === p
                    return (
                      <button type="button" key={p}
                        onClick={() => {
                          setPath(p)
                          trackEvent(p === 'website' ? 'website_path_selected' : 'manual_path_selected', {})
                        }}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 9, padding: '13px 14px',
                          borderRadius: 12, cursor: 'pointer', textAlign: 'left',
                          border: `1.5px solid ${active ? 'var(--text)' : 'var(--border)'}`,
                          background: active ? 'var(--text)' : 'transparent',
                          color: active ? 'var(--bg, #fff)' : 'var(--text)',
                          fontSize: 13.5, fontWeight: active ? 600 : 400, transition: 'all 0.15s',
                        }}>
                        <span style={{ display: 'inline-flex', opacity: active ? 1 : 0.35 }}><Check /></span>
                        {label}
                      </button>
                    )
                  })}
                </div>
              </div>

              {path === 'website' ? (
                <>
                  <div className="form-group">
                    <label className="form-label">Business Website URL</label>
                    <input className="form-input" name="website_url" value={form.website_url}
                      onChange={handleChange} placeholder="https://yourbusiness.com" type="url" autoFocus />
                    <div style={{
                      marginTop: 12, padding: '12px 14px', borderRadius: 10,
                      background: 'var(--surface-2, rgba(127,127,127,0.06))', border: '1px solid var(--border)',
                    }}>
                      <div style={{ fontSize: 12, color: 'var(--text-3)', marginBottom: 8, fontWeight: 600 }}>We&rsquo;ll automatically:</div>
                      {['Learn your services', 'Extract FAQs', 'Build your AI knowledge base', 'Configure your receptionist'].map(t => (
                        <div key={t} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-2, var(--text))', marginBottom: 4 }}>
                          <span style={{ color: '#22c55e', display: 'inline-flex' }}><Check /></span>{t}
                        </div>
                      ))}
                    </div>
                  </div>
                  <button type="button" className="btn-submit" disabled={!form.website_url}
                    onClick={() => {
                      trackEvent('analyze_clicked', {})
                      trackEvent('onboarding_step_completed', { step_number: 1, step_name: 'website_url' })
                      runAnalysis()
                    }}>
                    Analyze My Website →
                  </button>
                </>
              ) : (
                <>
                  <div style={{
                    margin: '4px 0 18px', padding: '16px', borderRadius: 12,
                    background: 'var(--surface-2, rgba(127,127,127,0.06))', border: '1px solid var(--border)',
                  }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)', marginBottom: 6 }}>No website? No problem.</div>
                    <div style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.6 }}>
                      You can still create your AI receptionist. We&rsquo;ll guide you through a quick setup in under 10 minutes.
                    </div>
                  </div>
                  <button type="button" className="btn-submit"
                    onClick={() => {
                      trackEvent('onboarding_step_completed', { step_number: 1, step_name: 'manual_start' })
                      skipWebsite()
                    }}>
                    Start Setup →
                  </button>
                </>
              )}

              <div style={{ textAlign: 'center', marginTop: 12, fontSize: 12, color: 'var(--text-3)' }}>
                7-day free trial · Cancel anytime · Live in minutes
              </div>
            </motion.div>
          )}

          {/* ───────── STAGE: ANALYZING ───────── */}
          {stage === 'analyzing' && (
            <motion.div key="analyzing" className="progress-wrap"
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              <div style={{ fontSize: 28, marginBottom: 16 }}>
                <motion.span animate={{ rotate: 360 }}
                  transition={{ duration: 1.2, repeat: Infinity, ease: 'linear' }}
                  style={{ display: 'inline-flex' }}><LoaderCircle size={16} strokeWidth={2} aria-hidden="true" /></motion.span>
              </div>
              <div className="ob-title" style={{ fontFamily: 'var(--font-syne), sans-serif', fontSize: 20, marginBottom: 20 }}>
                Training your AI receptionist…
              </div>
              <div style={{ textAlign: 'left', maxWidth: 280, margin: '0 auto' }}>
                {ANALYZE_STAGES.map((s, i) => {
                  const done = i <= analyzeIndex
                  return (
                    <div key={s} style={{
                      display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0',
                      opacity: done ? 1 : 0.35, transition: 'opacity 0.3s', fontSize: 14,
                    }}>
                      <span style={{
                        width: 20, height: 20, borderRadius: '50%', flexShrink: 0,
                        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                        background: done ? '#22c55e' : 'var(--border)', color: '#fff',
                      }}>
                        {done ? <Check /> : ''}
                      </span>
                      {s}
                    </div>
                  )
                })}
              </div>
            </motion.div>
          )}

          {/* ───────── STAGE: CUSTOMIZE ───────── */}
          {stage === 'customize' && (
            <motion.div key="customize" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              <div className="ob-title" style={{ fontFamily: 'var(--font-syne), sans-serif' }}>
                Train your AI receptionist
              </div>
              <div className="ob-sub">
                {detected?.scrape_ok
                  ? `We analysed your website${detected.business_name ? ` and recognised ${detected.business_name}` : ''}. Review and fine-tune below.`
                  : 'Tell us a little about your business so your AI is set up correctly.'}
              </div>

              {detected?.scrape_ok && (detected.services.length > 0 || (detected.service_areas?.length ?? 0) > 0) && (
                <div style={{
                  margin: '0 0 18px', padding: '14px', borderRadius: 10,
                  background: 'rgba(34,197,94,0.08)', border: '1px solid rgba(34,197,94,0.25)',
                }}>
                  <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text)', marginBottom: 10 }}>
                    Here&rsquo;s what we learned about your business
                  </div>

                  {detected.services.length > 0 && (
                    <div style={{ marginBottom: 10 }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', marginBottom: 5 }}>Services</div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {detected.services.map(s => (
                          <span key={s} style={{ fontSize: 12, padding: '4px 10px', borderRadius: 999, background: 'var(--surface-2, rgba(127,127,127,0.08))', border: '1px solid var(--border)' }}>{s}</span>
                        ))}
                      </div>
                    </div>
                  )}

                  {(detected.service_areas?.length ?? 0) > 0 && (
                    <div style={{ marginBottom: 10 }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-3)', marginBottom: 5 }}>Service areas</div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {detected.service_areas.map(a => (
                          <span key={a} style={{ fontSize: 12, padding: '4px 10px', borderRadius: 999, background: 'var(--surface-2, rgba(127,127,127,0.08))', border: '1px solid var(--border)' }}>{a}</span>
                        ))}
                      </div>
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: 16, fontSize: 12, color: 'var(--text-2)' }}>
                    {(detected.faqs?.length ?? 0) > 0 && <span>✓ {detected.faqs.length} FAQs captured</span>}
                    {(detected.policies?.length ?? 0) > 0 && <span>✓ {detected.policies.length} policies found</span>}
                  </div>
                </div>
              )}

              <div className="form-group">
                <label className="form-label">Business Name *</label>
                <input className="form-input" name="business_name" value={form.business_name}
                  onChange={handleChange} placeholder="e.g. Riverside Medical Clinic" required />
              </div>

              <div className="form-group">
                <label className="form-label">Industry *</label>
                <select className="form-input" name="industry" value={form.industry} onChange={handleChange}>
                  {INDUSTRIES.map(i => <option key={i.value} value={i.value}>{i.label}</option>)}
                </select>
                {detected?.scrape_ok && (
                  <div style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 5 }}>
                    {(detected.industry_confidence ?? 0) >= 0.6
                      ? 'Auto-detected — change if it’s not quite right.'
                      : 'We couldn’t confidently detect your industry — please pick the closest match.'}
                  </div>
                )}
              </div>

              {form.industry === 'custom' && (
                <div className="form-group">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                    <label className="form-label">Describe Your Business *</label>
                    <MicButton size={30} onResult={t => appendField('business_description', t)} />
                  </div>
                  <textarea className="form-input" name="business_description" value={form.business_description}
                    onChange={handleChange} rows={3}
                    placeholder="e.g. We are a family-run pet grooming salon offering baths, haircuts, and nail trims."
                    style={{ resize: 'vertical', lineHeight: 1.6 }} required />
                </div>
              )}

              <div className="form-group">
                <label className="form-label">Country *</label>
                <select className="form-input" name="country" value={form.country} onChange={handleChange}>
                  {COUNTRIES.map(c => <option key={c.code} value={c.code}>{c.flag} {c.name}</option>)}
                </select>
                <div style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 5 }}>
                  A local phone number will be provisioned in this country.
                </div>
              </div>

              {/* Agent name chips */}
              <div className="form-group">
                <label className="form-label">AI Receptionist Name</label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {AGENT_NAMES.map(n => {
                    const active = !customAgent && form.agent_name === n
                    return (
                      <button type="button" key={n}
                        onClick={() => { setCustomAgent(false); setForm(f => ({ ...f, agent_name: n })) }}
                        style={{
                          padding: '8px 16px', borderRadius: 999, fontSize: 13, cursor: 'pointer',
                          border: `1px solid ${active ? 'var(--text)' : 'var(--border)'}`,
                          background: active ? 'var(--text)' : 'transparent',
                          color: active ? 'var(--bg, #fff)' : 'var(--text)',
                          fontWeight: active ? 600 : 400, transition: 'all 0.15s',
                        }}>{n}</button>
                    )
                  })}
                  <button type="button"
                    onClick={() => { setCustomAgent(true); setForm(f => ({ ...f, agent_name: '' })) }}
                    style={{
                      padding: '8px 16px', borderRadius: 999, fontSize: 13, cursor: 'pointer',
                      border: `1px solid ${customAgent ? 'var(--text)' : 'var(--border)'}`,
                      background: customAgent ? 'var(--text)' : 'transparent',
                      color: customAgent ? 'var(--bg, #fff)' : 'var(--text)',
                      fontWeight: customAgent ? 600 : 400, transition: 'all 0.15s',
                    }}>Custom</button>
                </div>
                {customAgent && (
                  <>
                    <input className="form-input" name="agent_name" value={form.agent_name}
                      onChange={handleChange} placeholder="Enter a name" style={{ marginTop: 10 }} autoFocus />
                    {/* Gender can't be inferred from a custom name — let them pick the voice. */}
                    <div style={{ fontSize: 11, color: 'var(--text-3)', margin: '12px 0 6px', textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 600 }}>
                      Voice
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      {[['female', 'Female'], ['male', 'Male']].map(([val, label]) => {
                        const on = form.voice_gender === val
                        return (
                          <button type="button" key={val}
                            onClick={() => setForm(f => ({ ...f, voice_gender: val }))}
                            style={{
                              padding: '8px 16px', borderRadius: 999, fontSize: 13, cursor: 'pointer',
                              border: `1px solid ${on ? 'var(--text)' : 'var(--border)'}`,
                              background: on ? 'var(--text)' : 'transparent',
                              color: on ? 'var(--bg, #fff)' : 'var(--text)',
                              fontWeight: on ? 600 : 400, transition: 'all 0.15s',
                            }}>{label}</button>
                        )
                      })}
                    </div>
                  </>
                )}
              </div>

              {/* Documents */}
              <div className="form-group">
                <label className="form-label">
                  Documents{' '}
                  <span style={{ color: 'var(--text-3)', fontWeight: 300, textTransform: 'none', letterSpacing: 0 }}>
                    (optional — up to 10 files, 10 MB each)
                  </span>
                </label>
                <div style={{ fontSize: 12, color: 'var(--text-3)', marginBottom: 8 }}>
                  {DOC_HINT[form.industry] || DOC_HINT.custom}
                </div>
                <div
                  className={`upload-zone${dragOver ? ' drag-over' : ''}`}
                  onDragOver={e => { e.preventDefault(); setDragOver(true) }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={handleDrop}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <div className="upload-zone-icon"><Paperclip size={22} strokeWidth={1.6} aria-hidden="true" /></div>
                  <div className="upload-zone-text">Drop files here or click to browse</div>
                  <div className="upload-zone-hint">PDF · Word · Excel · Images · Text — scanned files OK</div>
                </div>
                <input ref={fileInputRef} type="file" multiple
                  accept=".pdf,.docx,.doc,.xlsx,.xls,.txt,.md,.csv,.png,.jpg,.jpeg,.webp"
                  style={{ display: 'none' }} onChange={e => addFiles(e.target.files)} />
                {files.length > 0 && (
                  <div className="file-list">
                    {files.map(f => (
                      <div key={f.name} className="file-item">
                        <span className="file-icon">{fileIcon(f.name)}</span>
                        <span className="file-name">{f.name}</span>
                        <span className="file-size">{formatBytes(f.size)}</span>
                        <button type="button" className="file-remove" onClick={() => removeFile(f.name)}>×</button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Behavioral instructions (prefilled) — how the AI acts, separate from the facts above */}
              <div className="form-group">
                <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text)', margin: '4px 0 8px' }}>
                  Here&rsquo;s how your AI receptionist will behave
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <label className="form-label">
                    AI Instructions{' '}
                    <span style={{ color: 'var(--text-3)', fontWeight: 300, textTransform: 'none', letterSpacing: 0 }}>
                      {detected?.suggested_instructions ? '(suggested — edit freely)' : '(optional)'}
                    </span>
                  </label>
                  <MicButton size={30} onResult={t => appendField('extra_instructions', t)} />
                </div>
                <textarea className="form-input" name="extra_instructions" value={form.extra_instructions}
                  onChange={handleChange} rows={4}
                  placeholder={'e.g. Always collect caller name and phone number.\nOffer appointment booking whenever appropriate.'}
                  style={{ resize: 'vertical', lineHeight: 1.6 }} />
              </div>

              {/* Call summary notifications */}
              <div className="form-group">
                <label className="form-label">Call Summaries</label>
                <div style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.6 }}>
                  After every call we&rsquo;ll email you a summary — caller name, intent, urgency, and the
                  suggested next step — to <strong>{form.email || 'your account email'}</strong>. Your customers
                  also get an instant SMS confirmation when they book. You can change this anytime in Settings.
                </div>
              </div>

              <div style={{ display: 'flex', gap: 10, marginTop: 8 }}>
                <button type="button" className="btn-ghost" onClick={() => setStage('url')}
                  style={{ flex: '0 0 auto', padding: '13px 20px' }}>← Back</button>
                <button type="button" className="btn-submit" style={{ flex: 1, margin: 0 }}
                  disabled={!form.business_name || (form.industry === 'custom' && !form.business_description.trim())}
                  onClick={() => {
                    trackEvent('onboarding_step_completed', { step_number: 2, step_name: 'customize', industry: form.industry })
                    trackEvent('account_creation_started', { path })
                    setStage('review')
                  }}>
                  Continue →
                </button>
              </div>
            </motion.div>
          )}

          {/* ───────── STAGE: REVIEW ───────── */}
          {stage === 'review' && (
            <motion.div key="review" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              <div className="ob-title" style={{ fontFamily: 'var(--font-syne), sans-serif' }}>
                Create your account
              </div>
              <div className="ob-sub">One last look, then pick the plan your free trial runs on.</div>

              <div style={{
                borderRadius: 12, border: '1px solid var(--border)', overflow: 'hidden', marginBottom: 18,
              }}>
                {[
                  ['Business', form.business_name],
                  ['Industry', INDUSTRY_LABEL[form.industry] || form.industry],
                  ['Website', form.website_url || '—'],
                  ['AI receptionist', form.agent_name || 'Alex'],
                  // NOT "Emailed to <address>": nothing is chosen yet. The
                  // customer picks their channels later, and the account email
                  // is only offered there as a suggestion.
                  ['Call summaries', 'Choose during setup'],
                  ['Detected services', detected?.services?.length ? `${detected.services.length} found` : '—'],
                  ['Knowledge base', (detected?.knowledge_chars || files.length) ? 'Ready' : 'Will use defaults'],
                ].map(([k, v], idx, arr) => (
                  <div key={k} style={{
                    display: 'flex', justifyContent: 'space-between', gap: 12, padding: '11px 14px',
                    borderBottom: idx < arr.length - 1 ? '1px solid var(--border)' : 'none', fontSize: 13,
                  }}>
                    <span style={{ color: 'var(--text-3)' }}>{k}</span>
                    <span style={{ fontWeight: 500, textAlign: 'right', wordBreak: 'break-word' }}>{v}</span>
                  </div>
                ))}
              </div>

              <form onSubmit={e => {
                e.preventDefault()
                trackEvent('onboarding_step_completed', { step_number: 3, step_name: 'account' })
                setStage('plan')
              }}>
                <div className="form-group">
                  <label className="form-label">Business Email *</label>
                  <input className="form-input" name="email" type="email" value={form.email}
                    onChange={handleChange} placeholder="you@business.com" required autoFocus />
                  <div style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 5 }}>
                    Your dashboard login email.
                  </div>
                </div>

                <div className="form-group">
                  <label className="form-label" htmlFor="ol-password">Create a Password *</label>
                  <PasswordField
                    id="ol-password" name="password" value={form.password}
                    onChange={v => handleChange({ target: { name: 'password', value: v } } as React.ChangeEvent<HTMLInputElement>)}
                    placeholder="Min. 8 characters" autoComplete="new-password"
                    required minLength={8} />
                </div>

                {/* Trust row. No longer claims "no credit card" — a card IS collected
                    two steps later, and promising otherwise here would be a bait. */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 16px', margin: '4px 0 16px' }}>
                  {['7-day free trial', 'Cancel anytime before you’re charged', 'Business number included'].map(t => (
                    <span key={t} style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: 'var(--text-3)' }}>
                      <span style={{ color: '#22c55e', display: 'inline-flex' }}><Check /></span>{t}
                    </span>
                  ))}
                </div>

                <div style={{ display: 'flex', gap: 10 }}>
                  <button type="button" className="btn-ghost" onClick={() => setStage('customize')}
                    style={{ flex: '0 0 auto', padding: '13px 20px' }}>← Back</button>
                  <button type="submit" className="btn-submit" style={{ flex: 1, margin: 0 }}
                    disabled={!emailValid || form.password.length < 8}>
                    Continue →
                  </button>
                </div>
                {error && <div className="error-msg">{error}</div>}
              </form>
            </motion.div>
          )}

          {/* ───────── STAGE: PLAN ───────── */}
          {stage === 'plan' && (
            <motion.div key="plan" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              <div className="ob-title" style={{ fontFamily: 'var(--font-syne), sans-serif' }}>
                Choose your plan
              </div>
              <div className="ob-sub">Pick the plan your free trial runs on.</div>

              {/* The prices below are the loudest thing on this step, and they read as
                  "you are about to pay $199". This has to shout louder than they do:
                  the number that matters right now is zero. */}
              <div style={{
                display: 'flex', alignItems: 'flex-start', gap: 13,
                margin: '0 0 20px', padding: '16px 18px', borderRadius: 14,
                background: 'rgba(52,199,89,0.10)', border: '1.5px solid rgba(52,199,89,0.35)',
              }}>
                <span style={{
                  width: 26, height: 26, borderRadius: '50%', flexShrink: 0, marginTop: 2,
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  background: '#22c55e', color: '#fff',
                }}><Check /></span>
                <div>
                  <div style={{
                    fontSize: 19, fontWeight: 700, color: 'var(--text)', letterSpacing: '-0.01em',
                    marginBottom: 4, fontFamily: 'var(--font-syne), sans-serif',
                  }}>
                    $0 due today
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.6 }}>
                    Use your full plan free for 7 days. Your first payment isn&rsquo;t until{' '}
                    <strong style={{ color: 'var(--text)' }}>{trialEndDate()}</strong> — switch plans or
                    cancel anytime before then and you won&rsquo;t be charged at all.
                  </div>
                </div>
              </div>

              <div style={{ display: 'grid', gap: 10, marginBottom: 18 }}>
                {PLANS.map(p => {
                  const active = plan === p.id
                  return (
                    <button type="button" key={p.id}
                      onClick={() => { setPlan(p.id); trackEvent('plan_selected', { plan: p.id }) }}
                      style={{
                        textAlign: 'left', padding: '15px 16px', borderRadius: 14, cursor: 'pointer',
                        border: `1.5px solid ${active ? 'var(--text)' : 'var(--border-2)'}`,
                        background: active ? 'var(--bg-3)' : 'transparent',
                        transition: 'all 0.15s',
                      }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10 }}>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span style={{
                            width: 16, height: 16, borderRadius: '50%', flexShrink: 0,
                            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                            border: `1.5px solid ${active ? 'var(--text)' : 'var(--border-2)'}`,
                            background: active ? 'var(--text)' : 'transparent',
                            color: 'var(--bg-2)',
                          }}>
                            {active && <Check />}
                          </span>
                          <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--text)' }}>{p.name}</span>
                          {p.popular && (
                            <span style={{
                              fontSize: 10, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase',
                              padding: '3px 7px', borderRadius: 999,
                              background: 'rgba(52,199,89,0.12)', color: 'var(--accent-text)',
                            }}>Recommended</span>
                          )}
                        </span>
                        {/* "after trial" carries real weight here — without it the
                            price reads as what you're paying at this moment. */}
                        <span style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--text)' }}>
                            ${p.price}<span style={{ fontSize: 11, fontWeight: 500, color: 'var(--text-3)' }}>/mo</span>
                          </span>
                          <span style={{ display: 'block', fontSize: 10.5, color: 'var(--text-3)', marginTop: 1 }}>
                            after trial
                          </span>
                        </span>
                      </div>
                      <div style={{ fontSize: 12.5, color: 'var(--text-2)', marginTop: 6, paddingLeft: 24 }}>
                        {p.minutes} minutes included · {p.note}
                      </div>
                    </button>
                  )
                })}
              </div>

              <div style={{ fontSize: 11.5, color: 'var(--text-3)', marginBottom: 16, lineHeight: 1.6 }}>
                Billed monthly. You can move to annual billing (2 months free) from your
                dashboard once your trial converts.
              </div>

              <div style={{ display: 'flex', gap: 10 }}>
                <button type="button" className="btn-ghost" onClick={() => setStage('review')}
                  style={{ flex: '0 0 auto', padding: '13px 20px' }}>← Back</button>
                <button type="button" className="btn-submit" style={{ flex: 1, margin: 0 }}
                  onClick={() => {
                    trackEvent('onboarding_step_completed', { step_number: 4, step_name: 'plan', plan })
                    setStage('payment')
                  }}>
                  Continue →
                </button>
              </div>
            </motion.div>
          )}

          {/* ───────── STAGE: PAYMENT ───────── */}
          {stage === 'payment' && (
            <motion.div key={`payment-${paymentAttempt}`} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              <div className="ob-title" style={{ fontFamily: 'var(--font-syne), sans-serif' }}>
                Start your free trial
              </div>
              <div className="ob-sub">
                We&rsquo;ll create your AI receptionist and phone number next — this takes about a minute.
              </div>

              {error && <div className="error-msg" style={{ textAlign: 'left', marginBottom: 14 }}>{error}</div>}

              <TrialCardStep
                plan={plan}
                email={form.email}
                businessName={form.business_name}
                onboardingKey={onboardingKeyForCard}
                country={form.country}
                onComplete={handleProvision}
                onBack={() => setStage('plan')}
              />
            </motion.div>
          )}

          {/* ───────── STAGE: PROVISIONING ───────── */}
          {stage === 'provisioning' && (
            <motion.div key="provisioning" className="progress-wrap"
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              <div style={{ fontSize: 32, marginBottom: 20 }}>
                <motion.span animate={{ rotate: 360 }}
                  transition={{ duration: 1.2, repeat: Infinity, ease: 'linear' }}
                  style={{ display: 'inline-flex' }}><LoaderCircle size={16} strokeWidth={2} aria-hidden="true" /></motion.span>
              </div>
              <div className="progress-step">
                <AnimatePresence mode="wait">
                  <motion.span key={stepIndex}
                    initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.3 }}>
                    {PROVISION_STEPS[stepIndex]}
                  </motion.span>
                </AnimatePresence>
              </div>
              <div className="progress-track">
                <motion.div className="progress-bar" style={{ width: `${provisionPct}%` }} />
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 14 }}>
                This takes about 60 seconds — hang tight.
              </div>
            </motion.div>
          )}

          {/* ───────── STAGE: DONE / ACTIVATION ───────── */}
          {/* W9I-B. A country whose regulator must be satisfied before a local
              number can exist finishes signup with a real, working account and no
              number. That is not a failure, and it must not look like one — today
              this same path shows the customer a raw Twilio "AddressSid was empty"
              error after a sub-account has already been created. The compliance
              form itself arrives in W9I-C; nothing about the requirements is
              hardcoded here, because Twilio's Regulation API is the only source of
              truth for what Ireland asks. */}
          {stage === 'verification' && result && (
            <motion.div key="verification" className="np-step"
              initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.35 }}>
              <h2 className="np-title">Verify your business</h2>
              <p className="np-sub">
                Irish phone numbers require a short business verification before
                they can be activated. We submit these details securely to our
                telecoms provider.
              </p>
              <BusinessVerification
                tenantId={String(result.tenant_id)}
                embedded
                onReady={() => { if (result) void advance(String(result.tenant_id), 'finalsetup') }}
              />
            </motion.div>
          )}

          {stage === 'calendar' && result && (
            <motion.div key="calendar" className="np-step"
              initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.35 }}>
              <h2 className="np-title">Connect your booking system</h2>
              <p className="np-sub">
                So your receptionist can check availability and book appointments
                straight into the calendar you already use. You can do this later
                if you&apos;d rather.
              </p>
              {/* Authorisation happens in a popup so the wizard survives it. The
                  link this replaced sent the customer to the dashboard, where the
                  provider's redirect landed them -- ending onboarding at the step
                  whose whole job is to show what the receptionist can do. */}
              <CalendarConnect
                tenantId={String(result.tenant_id)}
                connected={Boolean(setup?.integration_connected)}
                onConnected={() => {
                  trackEvent('calendar_connected',
                    { location: 'onboarding_calendar', tenant_id: result.tenant_id })
                  void advance(String(result.tenant_id), 'notifications')
                }}
              />
              <div className="np-actions">
                <button type="button" className="np-defer" disabled={declining}
                        onClick={async () => {
                          if (!result) return
                          setDeclining(true); setDeclineError('')
                          try { await declineStep(String(result.tenant_id), 'booking') }
                          // Do NOT force the next stage on failure: the answer was
                          // not recorded, so advancing would lose it on refresh.
                          catch { setDeclineError("We couldn't save that. Please try again.") }
                          finally { setDeclining(false) }
                        }}>
                  {declining ? 'Saving…' : 'Skip for now'}
                </button>
                {declineError && <p className="np-error" role="alert">{declineError}</p>}
              </div>
            </motion.div>
          )}

          {stage === 'notifications' && result && (
            <motion.div key="notifications" className="np-step"
              initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.35 }}>
              <NotificationPreferences
                tenantId={String(result.tenant_id)}
                country={form.country}
                saveLabel="Save and continue →"
                // NOT a hardcoded 'finalsetup': with verification now the last
                // step before provisioning, a regulated tenant goes to it from
                // here, and naming the stage locally would skip the filing and
                // try to provision a +353 that no regulator has authorised.
                onSaved={() => { if (result) void advance(String(result.tenant_id),
                  setup?.needs_regulatory_verification && !setup?.regulatory?.done
                    ? 'verification' : 'finalsetup') }}
              />
              {/* SECONDARY, and genuinely deferred. It saves nothing, so it
                  cannot enable Email, cannot stamp notification_prefs_set_at,
                  and cannot be mistaken later for a choice the customer made.
                  They stay LEGACY until they answer -- on this screen or in
                  Settings -- which is exactly what the explicit-preference
                  model means by "never asked". */}
              <button type="button" className="np-defer" disabled={declining}
                      onClick={async () => {
                        if (!result) return
                        setDeclining(true); setDeclineError('')
                        try { await declineStep(String(result.tenant_id), 'notifications') }
                        catch { setDeclineError("We couldn't save that. Please try again.") }
                        finally { setDeclining(false) }
                      }}>
                {declining ? 'Saving…' : "I'll decide later"}
              </button>
              {declineError && <p className="np-error" role="alert">{declineError}</p>}
            </motion.div>
          )}

          {stage === 'finalsetup' && result && (
            <motion.div key="finalsetup" className="np-step"
              initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
              <FinalSetup
                tenantId={String(result.tenant_id)}
                onDone={st => { setSetup(st); setStage('done') }}
                onBlocked={msg => { setFinalError(msg); setStage('verification') }}
              />
            </motion.div>
          )}

          {/* READY — the real one. Which variant appears is decided by what the
              tenant actually HAS, read from the server, never by their country
              or by how they got here. The old screen said "your account is
              ready" to someone with no number and no way to get one. */}
          {stage === 'done' && result && setup?.phone?.permanent && (
            <motion.div key="ready-permanent" className="success-wrap"
              initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.4 }}>
              <div style={{ marginBottom: 10, display: 'flex', justifyContent: 'center' }}><CircleCheck size={36} strokeWidth={1.5} aria-hidden="true" style={{ color: 'var(--accent-text)' }} /></div>
              <div className="success-msg" style={{ fontFamily: 'var(--font-syne), sans-serif' }}>
                Your AI receptionist is ready
              </div>
              <div className="ready-number">
                <span className="ready-number-label">Your Open Lines number</span>
                <span className="ready-number-value">{setup.phone.permanent}</span>
                <span className="ready-number-status">Active</span>
              </div>
              <p className="np-sub" style={{ textAlign: 'center' }}>
                {setup.trial?.ends_at
                  ? `Your free trial ends on ${new Date(setup.trial.ends_at)
                      .toLocaleDateString('en-CA', { month: 'long', day: 'numeric' })}.`
                  : 'Your 7-day free trial starts today.'}
              </p>
              <div className="np-actions" style={{ justifyContent: 'center' }}>
                <a href={`tel:${setup.phone.permanent}`}
                   onClick={() => trackEvent('test_call_started',
                     { tenant_id: result.tenant_id, line: 'permanent' })}>
                  <button type="button" className="np-primary">
                    Test your AI receptionist →
                  </button>
                </a>
                <Link href={`/dashboard/${result.tenant_id}`}>
                  <button type="button" className="np-defer">Go to dashboard →</button>
                </Link>
              </div>
            </motion.div>
          )}

          {stage === 'done' && result && !setup?.phone?.permanent
            && setup?.phone?.temporary_test && (
            <motion.div key="ready-temporary" className="success-wrap"
              initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.4 }}>
              <div style={{ marginBottom: 10, display: 'flex', justifyContent: 'center' }}><FlaskConical size={36} strokeWidth={1.5} aria-hidden="true" style={{ color: 'var(--accent-text)' }} /></div>
              <div className="success-msg" style={{ fontFamily: 'var(--font-syne), sans-serif' }}>
                Your test line is ready
              </div>
              <p className="np-sub" style={{ textAlign: 'center' }}>
                Your business number is still being verified. In the meantime you
                can use this temporary number to try your AI receptionist.
              </p>
              <div className="ready-number is-temp">
                <span className="ready-number-label">Temporary test number</span>
                <span className="ready-number-value">{setup.phone.temporary_test}</span>
                {/* Said plainly, because a business that mistakes this for its
                    own number will put it on its website. */}
                <span className="ready-number-status">Not your business number</span>
              </div>
              <p className="np-sub" style={{ textAlign: 'center' }}>
                Your 7-day free trial hasn&apos;t started yet — it begins when your
                permanent number is approved and activated.
              </p>
              <div className="np-actions" style={{ justifyContent: 'center' }}>
                <a href={`tel:${setup.phone.temporary_test}`}
                   onClick={() => trackEvent('test_call_started',
                     { tenant_id: result.tenant_id, line: 'temporary' })}>
                  <button type="button" className="np-primary">
                    Test your AI receptionist →
                  </button>
                </a>
                <Link href={`/dashboard/${result.tenant_id}`}>
                  <button type="button" className="np-defer">Go to dashboard →</button>
                </Link>
              </div>
            </motion.div>
          )}

          {/* Filed, and nobody has a number yet. Honest about the wait rather
              than claiming a readiness that has not happened. */}
          {stage === 'done' && result && !setup?.phone?.permanent
            && !setup?.phone?.temporary_test && setup?.needs_regulatory_verification && (
            <motion.div key="done-waiting" className="success-wrap"
              initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.4 }}>
              <div style={{ fontSize: 36, marginBottom: 8 }}>⏳</div>
              <div className="success-msg" style={{ fontFamily: 'var(--font-syne), sans-serif' }}>
                We&apos;re verifying your business
              </div>
              <p className="np-sub" style={{ textAlign: 'center' }}>
                Your details are with our telecoms provider. We&apos;ll set your
                number up as soon as it&apos;s approved and let you know — nothing
                further is needed from you. Your free trial hasn&apos;t started.
              </p>
              <div className="np-actions" style={{ justifyContent: 'center' }}>
                <Link href={`/dashboard/${result.tenant_id}`}>
                  <button type="button" className="np-primary">Go to dashboard →</button>
                </Link>
              </div>
            </motion.div>
          )}

          {stage === 'done' && result && !setup?.needs_regulatory_verification
            && !setup?.phone?.permanent && !setup?.phone?.temporary_test && (
            <motion.div key="done" className="success-wrap"
              initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.4 }}>
              <div style={{ marginBottom: 10, display: 'flex', justifyContent: 'center' }}><CircleCheck size={36} strokeWidth={1.5} aria-hidden="true" style={{ color: 'var(--accent-text)' }} /></div>
              <div className="success-msg" style={{ fontFamily: 'var(--font-syne), sans-serif' }}>
                Your AI receptionist is ready
              </div>

              <div style={{
                display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, margin: '18px 0 8px', textAlign: 'left',
              }}>
                <div style={{ padding: '12px 14px', borderRadius: 10, border: '1px solid var(--border)', gridColumn: '1 / -1' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-3)', marginBottom: 2 }}>Your business number</div>
                  <div className="success-number" style={{ margin: 0 }}>{result.phone_number}</div>
                </div>
                <div style={{ padding: '12px 14px', borderRadius: 10, border: '1px solid var(--border)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-3)', marginBottom: 2 }}>AI receptionist</div>
                  <div style={{ fontSize: 15, fontWeight: 600 }}>{form.agent_name || 'Alex'}</div>
                </div>
                <div style={{ padding: '12px 14px', borderRadius: 10, border: '1px solid var(--border)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-3)', marginBottom: 2 }}>Knowledge base</div>
                  <div style={{ fontSize: 15, fontWeight: 600, color: '#22c55e' }}>Ready</div>
                </div>
              </div>

              {/* State the charge date on the success screen, not just in email —
                  it is the last moment we have their full attention. */}
              {result.trial?.trial_ends_at && (
                <div style={{
                  margin: '4px 0 10px', padding: '10px 13px', borderRadius: 10, textAlign: 'left',
                  background: 'rgba(52,199,89,0.08)', border: '1px solid rgba(52,199,89,0.25)',
                  fontSize: 12.5, color: 'var(--text-2)', lineHeight: 1.6,
                }}>
                  Your free trial runs until{' '}
                  <strong style={{ color: 'var(--text)' }}>
                    {new Date(result.trial.trial_ends_at).toLocaleDateString('en-CA', {
                      month: 'long', day: 'numeric', year: 'numeric',
                    })}
                  </strong>. We&rsquo;ll email you before your first charge — cancel anytime from your dashboard.
                </div>
              )}

              <div style={{ margin: '10px 0 4px', fontSize: 13, color: 'var(--text-2, var(--text))', fontWeight: 600 }}>
                Try it now — call your AI:
              </div>

              <a href={`tel:${result.phone_number}`}
                onClick={() => trackEvent('first_test_call_started', { method: 'tel', tenant_id: result.tenant_id })}
                style={{ textDecoration: 'none', display: 'block' }}>
                <button className="btn-submit" style={{ width: '100%', margin: '6px 0' }}>
                  Call my AI now
                </button>
              </a>

              {/* Only for someone who skipped it: this panel used to show
                  unconditionally, telling a customer who had just connected a
                  calendar that they still had "one more step". And it connected
                  by linking to the dashboard, which is the hand-off the calendar
                  step itself no longer does. */}
              {!setup?.integration_connected && (
                <div style={{
                  marginTop: 14, padding: '13px 15px', borderRadius: 10, textAlign: 'left',
                  border: '1px solid var(--border)', background: 'var(--bg-2, #fff)',
                }}>
                  <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 3 }}>
                    One more step: connect your calendar
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--text-2)', lineHeight: 1.5, marginBottom: 10 }}>
                    So your AI can book appointments in real time. Until it&rsquo;s connected, it takes the
                    caller&rsquo;s preferred time and says your team will follow up.
                  </div>
                  <CalendarConnect
                    tenantId={String(result.tenant_id)}
                    connected={false}
                    onConnected={() => {
                      trackEvent('calendar_connected',
                        { location: 'onboarding_success', tenant_id: result.tenant_id })
                      void syncSetupState(String(result.tenant_id))
                    }}
                  />
                </div>
              )}

              <Link href={`/dashboard/${result.tenant_id}`}>
                <button className="btn-dashboard" style={{ marginTop: 8 }}>View your dashboard →</button>
              </Link>
            </motion.div>
          )}

        </AnimatePresence>
      </motion.div>
    </div>
  )
}
