// WCAG 2.x contrast floor for the theme's text and fill pairs, computed from the live
// palette values so a future recolour cannot quietly drop a pair below AA (4.5:1).
import assert from 'node:assert/strict';
import test from 'node:test';
import { light, dark, type Palette } from '../src/theme/theme';

function channel(v: number): number {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  assert.ok(m, `expected a #RRGGBB colour, got ${hex}`);
  const n = parseInt(m[1], 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const AA = 4.5;

const pairs = (p: Palette): [string, string, string][] => [
  ['white on primaryD', '#FFFFFF', p.primaryD],
  ['ink on bg', p.ink, p.bg],
  ['ink on surface', p.ink, p.surface],
  ['muted on bg', p.muted, p.bg],
  ['muted on surface', p.muted, p.surface],
  ['accentText on bg', p.accentText, p.bg],
  ['accentText on surface', p.accentText, p.surface],
  ['accentText on primaryL', p.accentText, p.primaryL],
];

for (const [name, palette] of [['light', light], ['dark', dark]] as const) {
  for (const [label, fg, bg] of pairs(palette)) {
    test(`${name}: ${label} meets WCAG AA (${fg} on ${bg})`, () => {
      const ratio = contrast(fg, bg);
      assert.ok(ratio >= AA, `${name} ${label}: ${ratio.toFixed(2)}:1 is below ${AA}:1`);
    });
  }
}

test('contrast() matches known reference ratios', () => {
  assert.equal(contrast('#FFFFFF', '#000000').toFixed(2), '21.00');
  assert.equal(contrast('#FFFFFF', '#FFFFFF').toFixed(2), '1.00');
  assert.equal(contrast('#777777', '#FFFFFF').toFixed(2), '4.48');
});

test('light palette is the website orange and cream', () => {
  assert.equal(light.primary, '#FF5A24');
  assert.equal(light.bg, '#FFF6F0');
  assert.equal(light.ink, '#1E1208');
});
