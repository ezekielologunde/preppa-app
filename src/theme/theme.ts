/* PREPPA — design tokens.
 *
 * "Warm Trust" redesign (2026-07): moved from the vibrant orange/rainbow-gradient
 * language to a calm, photography-led, single-accent system (Airbnb-adjacent, tuned
 * warmer for a food marketplace). Every colour below is WCAG-verified in both themes
 * (see docs/REDESIGN-DIRECTION.md). The public API — Palette keys, `type()`, `radius`,
 * `shadow`, `GRAD` — is UNCHANGED so the ~74 consuming screens inherit without churn;
 * only values changed. Two gradient escape-hatches survive as WARM tints, never rainbows.
 *
 * "Brighter & foodier" pass (2026-08-09): pushed the accent toward a deeper tomato-red
 * (appetite association is a real, studied effect — red/orange are the two colours food
 * brands lean on for a reason) and lifted the canvas out of "beige" territory toward a
 * crisper near-white, Apple-native in spirit (true whites/near-blacks carrying the calm,
 * accent doing the appetite work, not the background). All four white-on-fill / text-on-bg
 * pairs re-verified against WCAG AA (≥4.5:1) with a real contrast calc, not eyeballed —
 * this actually CAUGHT a pre-existing failure: the old primaryD (#E0490F) only cleared
 * 4.09:1 with white button text, under the 4.5:1 floor for text that size. `primary` (the
 * bright mark/icon colour, not a white-text fill) can run brighter than `primaryD`
 * (the button-fill colour) precisely because it isn't carrying white text — this is why
 * they're separate tokens, not one hue at two lightnesses.
 *
 * Website palette (2026-12-07, owner decision): back to the preppa.live orange and cream —
 * primary #FF5A24, cream bg #FFF6F0, ink #1E1208, with the other backgrounds/tints restored
 * from the July landing match (c636378). The AA-darkened text and fill tokens stay (primaryD
 * #D4430D, muted); accentText moved to the website's ember #B8380E so it also clears AA on
 * the primaryL tint. tests/themeContrast.test.ts pins every text/fill pair at ≥4.5:1.
 */
import { TextStyle } from 'react-native';

/** Per-cook / fallback tint ramps. Recoloured from the old neon rainbow to a cohesive
 *  warm "spice-drawer" set (terracotta, clay, sage, plum, tan) — earthy, appetite-adjacent,
 *  never a rainbow. Kept as 8 keys for consistent presentation options. White
 *  initials read AA-large on the deeper (second) stop, which is what Avatar fills with. */
export const GRAD = {
  g1: ['#CF6B4C', '#B23A22'], // terracotta
  g2: ['#7E6C58', '#5F5142'], // warm taupe
  g3: ['#6F8C68', '#4F6B4C'], // sage
  g4: ['#D18A4E', '#B96E2F'], // amber clay
  g5: ['#8C7CAC', '#6B5A93'], // muted plum
  g6: ['#C56B62', '#A84B45'], // clay rose
  g7: ['#5F7E88', '#456068'], // slate teal
  g8: ['#B78A5E', '#987043'], // tan
} as const;
export type GradKey = keyof typeof GRAD;

/** Brand washes — bright-orange family, unified with the preppa.live landing (was warm coral). */
export const BRAND_GRAD = ['#FF7A47', '#FF5A24', '#E0490F'] as const;
export const WARM_GRAD = ['#FF7A47', '#FF5A24'] as const;
/** Full-bleed splash + onboarding wash. Same bright-orange identity as the app and the
 *  landing, but ramped to a deeper ember at the base so white body text and inputs sitting
 *  low on the screen clear AA — a flat bright orange would wash the small text out. Splash
 *  and Onboarding MUST share this exactly so cold-launch → welcome has zero colour swap. */
export const ONBOARD_GRAD = ['#FF7A45', '#FB5C24', '#D23E0A'] as const;
/** Experiences hub wash (classes/dinners cards) — vivid rose/crimson, deliberately distinct
 *  from the brand-orange family; not a per-cook GRAD key since it names a concept, not a cook. */
export const EXPERIENCE_GRAD = ['#FB7185', '#E11D48'] as const;
/** PrepPlus membership wash (promo card + paywall/member heroes) — plum→deep orange (ends on
 *  the AA button fill, so white text holds on both stops), distinct from both the cook-keyed
 *  GRAD and the food-forward EXPERIENCE_GRAD. */
export const PREPPLUS_GRAD = ['#6B4A93', '#D4430D'] as const;
/** Cook Pro membership wash — green, distinct from the customer-facing PrepPlus identity. */
export const COOKPRO_GRAD = ['#1D6B4A', '#2E9E6B'] as const;

/** Theme-invariant brand marks (splash / onboarding / adaptive icon parity). */
export const BRAND_PRIMARY = '#FF5A24';
export const BRAND_PURPLE = '#6B4A93';

export interface Palette {
  primary: string; primaryD: string; primaryL: string;
  /** Accent TEXT on the page bg — deep on light (AA), bright on dark. Use for orange text
   *  (prices, links, labels); `primary` is the bright FILL/logo color, too light as text on white. */
  accentText: string;
  purple: string; purpleL: string; purpleOn: string; // "purple" is now the reserved PREMIUM plum
  ink: string; ink2: string; soft: string; muted: string;
  surface: string; bg: string; bg2: string; border: string; border2: string;
  /** Functional boundary (inputs/controls whose edge is their only affordance) — ≥3:1 per WCAG 1.4.11. */
  borderF: string;
  /** Stable dark "feature" surface (premium cards / dark buttons) — dark in BOTH themes. */
  feature: string;
  green: string; green2: string; greenL: string;
  blue: string; blueL: string; pink: string; pinkL: string; red: string; redL: string; star: string;
  amber: string; amberL: string;
  /** Absolute fill for a solid red badge/button under white text — identical in both themes
   *  (mirrors primaryD), since dark-mode `red` is brightened for text-on-bg use and fails
   *  AA as a white-on-fill background. */
  redD: string;
  unread: string;
}

/** Light — the preppa.live website palette: bright orange on cream, warm near-black ink.
 *  Contrast pairs are pinned by tests/themeContrast.test.ts. */
export const light: Palette = {
  primary: '#FF5A24', primaryD: '#D4430D', primaryL: '#FFE3D6', // website orange mark; primaryD = button/selected-chip FILL (white-on 4.56:1, AA)
  accentText: '#B8380E', // the website's "ember" — orange TEXT: AA on bg 5.45, surface 5.82, primaryL 4.77
  purple: '#6B4A93', purpleL: '#F1EAF8', purpleOn: '#5A3E7E',
  ink: '#1E1208', ink2: '#34302B', soft: '#6A645E', muted: '#67615A',
  surface: '#FFFFFF', bg: '#FFF6F0', bg2: '#FBEEE4', border: '#F3E4DA', border2: '#F8EDE4',
  borderF: '#B08E7E',
  feature: '#1E1A16',
  green: '#127C43', green2: '#1F9D57', greenL: '#E6F3EC',
  blue: '#0B6FA8', blueL: '#E3F1FA', pink: '#FF3D7F', pinkL: '#FFE1EC', red: '#D93A2B', redL: '#FDECEC', star: '#B7801A',
  amber: '#B45309', amberL: '#FEF3E2',
  redD: '#D93A2B', // white-on 4.58:1, AA
  unread: '#FFF3EC',
};

/** Dark — warm charcoal, same accent, brighter semantics (dark bg lifts contrast). */
export const dark: Palette = {
  primary: '#FF6A3D', primaryD: '#D4430D', primaryL: '#3A241E', // same AA-safe fill as light (white-on 4.56:1) — buttons work identically in both themes
  accentText: '#FF8659', // bright orange text on dark — AA on bg 7.83, surface 7.10, primaryL 6.07
  purple: '#9E7FD0', purpleL: '#2A2136', purpleOn: '#C9AEF0',
  ink: '#F4EFE8', ink2: '#E7DFD4', soft: '#B4A99B', muted: '#A09687',
  surface: '#201C17', bg: '#15120F', bg2: '#2A241D', border: '#332C23', border2: '#2A241D',
  borderF: '#776C60',
  feature: '#241C15',
  green: '#22C55E', green2: '#22C55E', greenL: '#16281B',
  blue: '#38BDF8', blueL: '#122836', pink: '#FF5C93', pinkL: '#331A28', red: '#F26558', redL: '#3A1D1D', star: '#E0A020',
  amber: '#F5A524', amberL: '#2E2110',
  redD: '#D93A2B', // same absolute fill as light — white-on 4.58:1, AA in both themes
  unread: 'rgba(255,90,36,.09)',
};

// Palettes are per-theme constants; freezing makes the "dark can never mutate light"
// guarantee enforced at runtime rather than merely conventional.
Object.freeze(light);
Object.freeze(dark);

/** Absolute fill (StyleSheet.absoluteFillObject isn't in this RN version's types). */
export const FILL = { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 } as const;

/** Rounding hierarchy — deliberately tiered (NOT uniform): controls 12, cards 16, sheets 24, pills 999.
 *  Uniform rounding is its own slop tell, so buttons/inputs stay tighter than cards. */
export const radius = {
  sm: 10, md: 12, lg: 14, card: 16, xl: 18, xxl: 20, hero: 20, sheet: 24, pill: 999,
};

/** Hanken Grotesk — a warm humanist grotesque (chosen over Inter/Jakarta, both AI-default tells).
 *  Loaded weights 400/500/600/700. The old 800/900 "black-weight reflex" (~480 call sites) is
 *  capped at 700 here so the whole app de-shouts with ZERO call-site churn; per-slice cleanup
 *  rewrites literal weights toward 600 headings over time. */
export const FONT: Record<number, string> = {
  400: 'HankenGrotesk_400Regular',
  500: 'HankenGrotesk_500Medium',
  600: 'HankenGrotesk_600SemiBold',
  700: 'HankenGrotesk_700Bold',
  800: 'HankenGrotesk_700Bold', // extrabold reflex → 700
  900: 'HankenGrotesk_700Bold', // black reflex → 700
};

/** Fraunces — warm humanist serif, ONE editorial role only (hero display). Never body/UI. */
export const SERIF: Record<number, string> = {
  400: 'Fraunces_400Regular',
  500: 'Fraunces_500Medium',
  600: 'Fraunces_600SemiBold',
  700: 'Fraunces_700Bold',
};

/** Global type-scale multiplier — every `type()`/`serif()` call site goes through this, so
 *  bumping it resizes the whole app's text from one place instead of touching each call site.
 *  Rounded to the nearest 0.5px so sizes stay crisp. */
const TYPE_SCALE = 1.12;
const scaled = (size: number) => Math.round(size * TYPE_SCALE * 2) / 2;

/** Build a text style with the right Hanken face. */
export function type(size: number, weight: keyof typeof FONT | number = 500, opts: Partial<TextStyle> = {}): TextStyle {
  return {
    fontFamily: FONT[weight as number] || FONT[500],
    fontSize: scaled(size),
    ...opts,
  };
}

/** Editorial serif style — hero display moments only (e.g. the Home greeting). */
export function serif(size: number, weight: keyof typeof SERIF | number = 600, opts: Partial<TextStyle> = {}): TextStyle {
  return {
    fontFamily: SERIF[weight as number] || SERIF[600],
    fontSize: scaled(size),
    ...opts,
  };
}

/** Tabular (monospaced) figures — use on prices/totals/timers so digits don't shift. */
export const tnum = { fontVariant: ['tabular-nums'] as ('tabular-nums')[] };

export const shadow = {
  card: { shadowColor: '#000', shadowOpacity: 0.05, shadowRadius: 10, shadowOffset: { width: 0, height: 2 }, elevation: 2 },
  soft: { shadowColor: '#000', shadowOpacity: 0.06, shadowRadius: 6, shadowOffset: { width: 0, height: 3 }, elevation: 2 },
  hero: { shadowColor: '#000', shadowOpacity: 0.12, shadowRadius: 20, shadowOffset: { width: 0, height: 10 }, elevation: 5 },
  // Retired the orange glow. Kept the key (20 call sites) — now a soft neutral lift so those
  // views keep their elevation instead of going flat. Replace per-site with `soft`+border over time.
  brand: { shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 3 },
  float: { shadowColor: '#000', shadowOpacity: 0.1, shadowRadius: 20, shadowOffset: { width: 0, height: 10 }, elevation: 6 },
};
