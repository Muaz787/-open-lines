import {
  Bell, BookOpen, CalendarDays, Car, ChartColumn, ClipboardList, Clock, CreditCard,
  Flame, Footprints, Hourglass, PhoneForwarded, Globe, HandHelping, HardHat, House, Landmark, Layers, Link,
  Lock, Mail, MapPin, Megaphone, MessageSquare, Moon, Package, PartyPopper, Phone,
  Puzzle, Receipt, RefreshCw, Ruler, Scale, Scissors, Shield, Smartphone, Split,
  Target, TrendingUp, TriangleAlert, User, UserCheck, Users, UtensilsCrossed, Wrench, Zap,
  type LucideIcon,
} from 'lucide-react'

// The one icon set for marketing feature lists. Data files name an icon; this
// renders it as a line icon at one size and stroke, so every feature grid on
// the site reads as the same family (they used to be emoji).
const ICONS: Record<string, LucideIcon> = {
  alert: TriangleAlert, bank: Landmark, bell: Bell, book: BookOpen, calendar: CalendarDays,
  car: Car, chart: ChartColumn, clipboard: ClipboardList, clock: Clock, card: CreditCard,
  flame: Flame, footsteps: Footprints, hourglass: Hourglass, forward: PhoneForwarded, globe: Globe, handoff: HandHelping, hardhat: HardHat,
  home: House, layers: Layers, link: Link, lock: Lock, mail: Mail, pin: MapPin,
  megaphone: Megaphone, message: MessageSquare, moon: Moon, package: Package,
  party: PartyPopper, phone: Phone, puzzle: Puzzle, receipt: Receipt, repeat: RefreshCw,
  ruler: Ruler, scale: Scale, scissors: Scissors, shield: Shield, mobile: Smartphone,
  route: Split, target: Target, trend: TrendingUp, user: User, returning: UserCheck,
  users: Users, dining: UtensilsCrossed, wrench: Wrench, bolt: Zap,
}

export type FeatureIconName = keyof typeof ICONS

export default function FeatureIcon({ name, size = 22 }: { name: string; size?: number }) {
  const Icon = ICONS[name]
  if (!Icon) return null
  return <Icon size={size} strokeWidth={1.6} aria-hidden="true" style={{ color: 'var(--text)', display: 'block' }} />
}
