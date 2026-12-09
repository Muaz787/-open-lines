'use client'

import { useState, useEffect } from 'react'
import Link from 'next/link'
import { trackEvent, getUtmParams } from '@/lib/analytics'
import { PLANS } from '@/lib/plans'

const Check = () => (
  <svg width="15" height="15" viewBox="0 0 15 15" fill="none" style={{ flexShrink: 0, marginTop: 1 }}>
    <circle cx="7.5" cy="7.5" r="7.5" fill="var(--accent-dim)" />
    <path d="M4.5 7.5L6.5 9.5L10.5 5.5" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

type Interval = 'month' | 'year'

export default function PricingCards() {
  useEffect(() => {
    trackEvent('pricing_page_viewed', {
      page_path: window.location.pathname,
      referrer: document.referrer || '$direct',
      ...getUtmParams(),
    })
  }, [])

  // One billing choice for the whole table
  const [interval, setBillingInterval] = useState<Interval>('month')
  const annual = interval === 'year'

  return (
    <div className="pricing-cards-wrap">
      <div className="pp-toggle-row">
        <div className="pp-toggle" role="group" aria-label="Billing period">
          <button type="button" aria-pressed={!annual} className={!annual ? 'on' : ''} onClick={() => setBillingInterval('month')}>
            Monthly
          </button>
          <button type="button" aria-pressed={annual} className={annual ? 'on' : ''} onClick={() => setBillingInterval('year')}>
            Annual · 2 months free
          </button>
        </div>
      </div>
      <div className="pp-grid">
        {PLANS.map(plan => {
          const monthlyEquiv = Math.round(plan.priceYear / 12)
          return (
            <div key={plan.name} className={`pp-card${plan.popular ? ' pp-popular' : ''}`}>
              {plan.popular && <div className="pp-badge">Recommended</div>}

              <div className="pp-body">
                <div className="pp-name-row">
                  <span className="pp-name">{plan.name}</span>
                </div>

                <div className="pp-price">
                  <span className="pp-price-num">${annual ? monthlyEquiv : plan.price}</span>
                  <span className="pp-price-unit">/mo</span>
                </div>

                {annual && (
                  <div className="pp-price-sub">
                    ${plan.priceYear.toLocaleString()} billed yearly
                  </div>
                )}

                <div className="pp-minutes">{plan.minutes} minutes included · {plan.note}</div>

                <Link
                  href="/onboarding"
                  style={{ display: 'block', textDecoration: 'none' }}
                  onClick={() => trackEvent('get_started_clicked', {
                    location: 'pricing',
                    plan: plan.name.toLowerCase(),
                    interval,
                  })}
                >
                  <button className={`pp-cta${plan.popular ? ' pp-cta-popular' : ''}`}>
                    Start free trial
                  </button>
                </Link>

                <div className="pp-divider" />

                <div className="pp-features">
                  {plan.features.map(f => (
                    <div key={f} className="pp-feat">
                      <Check />
                      <span>{f}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )
        })}
      </div>

      <p className="pp-overage-note">
        Overage minutes are billed at $0.69/min. Calls are never cut off mid-conversation.
      </p>
    </div>
  )
}
