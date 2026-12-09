import Link from 'next/link'

// The tools OpenLines works with, shown once each in a static row that wraps on
// small screens. (Was an infinite marquee: it cut logos off at the edges and
// pushed the mobile page wider than the screen.)

const INTEGRATIONS: { name: string; src: string; href?: string }[] = [
  { name: 'Google Calendar',     src: '/integrations/google-calendar.svg',     href: '/integrations/google-calendar' },
  { name: 'Outlook Calendar',    src: '/integrations/outlook.svg',             href: '/integrations/outlook' },
  { name: 'Square',              src: '/integrations/square.svg' },
  { name: 'Square Appointments', src: '/integrations/square-appointments.svg', href: '/integrations/square-appointments' },
  { name: 'Stripe',              src: '/integrations/stripe.svg',              href: '/integrations/stripe' },
  { name: 'HubSpot',             src: '/integrations/hubspot.svg',             href: '/integrations/hubspot' },
  { name: 'Slack',               src: '/integrations/slack.svg',               href: '/integrations/slack' },
]

export default function IntegrationsMarquee() {
  return (
    <ul className="int-row" aria-label="Integrations">
      {INTEGRATIONS.map(it => {
        const body = (
          <>
            <span className="mq-chip">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={it.src} alt="" width={32} height={32} loading="lazy" draggable={false} />
            </span>
            <span className="mq-name">{it.name}</span>
          </>
        )
        return (
          <li key={it.name} className="mq-item">
            {it.href ? <Link href={it.href} className="int-link">{body}</Link> : body}
          </li>
        )
      })}
    </ul>
  )
}
