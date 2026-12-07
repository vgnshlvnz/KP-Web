import { describe, expect, it } from 'vitest';
import page from '../public/reference.html?raw';
import indexPage from '../public/index.html?raw';
import animatePage from '../public/animate.html?raw';
import matchPage from '../public/match.html?raw';
import app from '../src/index.js';
import { searchHouseMatters } from '../src/core/reference.js';
import { isPublicPath } from '../src/auth/gate.js';

/**
 * Structural and contract checks on `public/reference.html` (#137), the page for `GET /api/reference`.
 * Mirrors `match-page-integrity.test.ts`. The contract block calls the real Hono app, so the page cannot
 * read a field the API does not return.
 */

/** Inline scripts only (no `src`), as [source, 1-based line of the tag]. */
function inlineScripts(html: string): Array<{ source: string; line: number }> {
  const scripts: Array<{ source: string; line: number }> = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/.test(m[1])) continue;
    scripts.push({ source: m[2], line: html.slice(0, m.index).split('\n').length });
  }
  return scripts;
}

function between(from: string, to: string): string {
  const start = page.indexOf(from);
  const end = page.indexOf(to, start);
  if (start === -1 || end === -1) throw new Error(`Could not find "${from}" ... "${to}" in reference.html`);
  return page.slice(start, end);
}

const scripts = inlineScripts(page);
const code = scripts.map((s) => s.source).join('\n');

describe('public/reference.html integrity', () => {
  it('every inline script parses', () => {
    expect(scripts.length).toBeGreaterThan(0);
    for (const { source, line } of scripts) {
      expect(() => new Function(source), `inline script at line ${line}`).not.toThrow();
    }
  });

  it('has no duplicate id attributes', () => {
    const seen = new Map<string, number>();
    for (const m of page.matchAll(/<[a-zA-Z][\w-]*\b[^>]*?\sid="([^"]+)"/g)) {
      seen.set(m[1], (seen.get(m[1]) ?? 0) + 1);
    }
    expect([...seen].filter(([, n]) => n > 1)).toEqual([]);
  });

  it('every id the script reads by getElementById or el() exists exactly once', () => {
    const wanted = new Set<string>();
    for (const m of code.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)) wanted.add(m[1]);
    for (const m of code.matchAll(/\bel\(\s*'([^']+)'\s*\)/g)) wanted.add(m[1]);
    expect(wanted.size).toBeGreaterThan(10);
    expect([...wanted].filter((id) => page.split(`id="${id}"`).length - 1 !== 1)).toEqual([]);
  });

  it('has one tab per section, each naming a panel that exists', () => {
    const tabs = [...page.matchAll(/<md-primary-tab data-tab="([^"]+)"[^>]*>([^<]+)</g)].map((m) => [m[1], m[2]]);
    expect(tabs).toEqual([
      ['tab-nakshatras', 'Nakshatras'],
      ['tab-dasa', 'Dasa Periods'],
      ['tab-planets', 'Planets'],
      ['tab-signs', 'Signs'],
      ['tab-houses', 'House Matters'],
    ]);
    for (const [id] of tabs) expect(page).toMatch(new RegExp(`<div class="tab-panel[^"]*" id="${id}"`));
  });

  it('is linked from index.html, animate.html and match.html, and links back to them', () => {
    for (const html of [indexPage, animatePage, matchPage]) {
      expect(html).toMatch(/<a href="\/reference\.html"[^>]*>Reference<\/a>/);
    }
    for (const href of ['/index.html', '/animate.html', '/match.html']) expect(page).toContain(`<a href="${href}"`);
  });

  it('stores nothing, makes no external request, and writes table values as text', () => {
    expect(code).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|caches\./);
    expect(code).not.toMatch(/\bnavigator\.sendBeacon|\bXMLHttpRequest|\bWebSocket|\bimportScripts/);
    expect([...code.matchAll(/fetch\(\s*'([^']+)'/g)].map((m) => m[1])).toEqual(['/api/reference']);
    const urls = [...page.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]).filter((u) => /^(https?:)?\/\//.test(u));
    expect(urls).toEqual([]);
    expect(page).toContain('href="/styles/kp-m3-tokens.css"');
    expect(page).toContain('src="/vendor/material-web-2.5.0.js"');
    // The only innerHTML write is the theme button's own icon constant.
    expect([...code.matchAll(/\.innerHTML\s*=\s*([^;]+);/g)].map((m) => m[1].trim())).toEqual([
      'toLight ? ICON_DARK_MODE : ICON_LIGHT_MODE',
    ]);
  });

  it('stays behind sign-in: neither the page nor its API is a public path', () => {
    for (const path of ['/reference', '/reference.html', '/api/reference']) expect(isPublicPath(path)).toBe(false);
  });
});

describe('public/reference.html response contract', () => {
  it('reads only fields a real /api/reference response has', async () => {
    const res = await app.request('/api/reference');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;

    // reference.<section> and reference.dasaPeriods.<field>
    const sections = new Set([...code.matchAll(/\breference\.([A-Za-z]+)/g)].map((m) => m[1]));
    expect([...sections].sort()).toEqual(['dasaPeriods', 'houseMatters', 'nakshatras', 'planets', 'signs']);
    for (const s of sections) expect(body, s).toHaveProperty(s);
    for (const m of code.matchAll(/\breference\.dasaPeriods\.([A-Za-z]+)/g)) expect(body.dasaPeriods).toHaveProperty(m[1]);

    // Fields read off one item of each section, by the variable the page uses for it.
    const samples: Record<string, unknown> = {
      star: body.nakshatras[0],
      planet: body.planets[0],
      sign: body.signs[0],
      period: body.dasaPeriods.periods[0],
      matter: body.houseMatters[0],
      row: body.planets[0].rows[0],
    };
    for (const [name, sample] of Object.entries(samples)) {
      const fields = new Set([...code.matchAll(new RegExp(`\\b${name}\\.([A-Za-z]+)`, 'g'))].map((m) => m[1]));
      expect(fields.size, name).toBeGreaterThan(0);
      for (const f of fields) expect(sample, `${name}.${f}`).toHaveProperty(f);
    }
    expect(body.signs[0].rows[0]).toEqual({ label: 'Number', value: '1' });
  });

  it("the page's matter filter gives the same result as searchHouseMatters", () => {
    const fn = new Function(`${between('function matchingMatters', 'function showMatters')}; return matchingMatters;`)() as (
      matters: Array<{ topic: string; houses: string }>,
      query: string
    ) => Array<{ topic: string; houses: string }>;
    const all = searchHouseMatters('');
    for (const q of ['', 'marriage', 'purchase', '  OVERSEAS ', 'transfer', 'zzz', 'a']) {
      expect(fn(all, q), JSON.stringify(q)).toEqual(searchHouseMatters(q));
    }
  });
});
