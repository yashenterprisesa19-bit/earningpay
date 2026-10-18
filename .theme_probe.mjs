// Probe: what can we verify for real (CSSOM rules + computed styles) in jsdom?
import { loadPage } from './.e2e_browser.mjs';
import fs from 'fs';

const DIR = process.cwd() + '/EarningPay_6Files local host';

async function probe(file, forcedHtml) {
  const p = await loadPage(file, { html: forcedHtml, waitMs: 2500, token: 'x' });
  const w = p.window, d = w.document;
  const out = { file, errors: (p.pageErrors || []).slice(0, 2) };

  // 1) style sheets / rules enumeration
  try {
    const sheets = [...d.styleSheets];
    out.sheetCount = sheets.length;
    let keyframes = [], animRefs = [], transRefs = [], varRules = 0;
    for (const s of sheets) {
      let rules;
      try { rules = s.cssRules; } catch (e) { continue; }
      const walk = (list) => {
        for (const r of list) {
          if (r.type === 7 /* KEYFRAMES */ || r.constructor?.name === 'CSSKeyframesRule') {
            keyframes.push(r.name || r.keyText || '?');
          }
          if (r.cssRules && r.constructor?.name !== 'CSSKeyframesRule') walk(r.cssRules);
          const txt = r.cssText || '';
          if (/@keyframes/.test(txt)) {
            const m = txt.match(/@keyframes\s+([^\s{]+)/);
            if (m) keyframes.push(m[1]);
          }
          if (/\banimation(-name)?\s*:/.test(txt)) animRefs.push(txt.slice(0, 120));
          if (/\btransition\s*:/.test(txt)) transRefs.push(txt.slice(0, 120));
          if (/:root/.test(txt)) varRules++;
        }
      };
      try { walk(rules); } catch (e) {}
    }
    out.keyframes = [...new Set(keyframes)];
    out.animRefCount = animRefs.length;
    out.animSamples = animRefs.slice(0, 5);
    out.transRefCount = transRefs.length;
    out.transSamples = transRefs.slice(0, 5);
    out.rootVarRules = varRules;
  } catch (e) { out.sheetsErr = String(e); }

  // 2) computed styles
  try {
    const cs = (el) => w.getComputedStyle(el);
    out.bodyBg = cs(d.body).backgroundColor;
    out.bodyColor = cs(d.body).color;
    const g = d.querySelector('.text-gold');
    if (g) out.textGoldColor = cs(g).color;
    const rootVar = cs(d.documentElement).getPropertyValue('--ep-bg');
    out.rootEpBg = rootVar;
    const el = d.querySelector('[style*="transition"]');
    if (el) out.inlineTransition = cs(el).transition;
    // an element that should carry an animation class
    const animEl = [...d.querySelectorAll('*')].find(e => /anim|fade|spin|pulse|shimmer/i.test(e.className || '') && typeof e.className === 'string');
    if (animEl) {
      out.animElClass = animEl.className.slice(0, 60);
      out.animElComputed = { name: cs(animEl).animationName, dur: cs(animEl).animationDuration, trans: cs(animEl).transitionProperty };
    }
  } catch (e) { out.csErr = String(e); }

  console.log(JSON.stringify(out, null, 1));
}

await probe('admin_2.html');
await probe('Home.html', fs.readFileSync(DIR + '/Home.html', 'utf8'));
process.exit(0);
