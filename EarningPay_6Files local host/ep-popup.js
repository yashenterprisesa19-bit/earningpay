// ---------------------------------------------------------------------------
// ep-popup.js — the shared premium popup system for the EarningPay website
// AND the Admin Panel.
//
// Visual reference (owner instruction): the EarningPay REGISTRATION SUCCESS
// popup from index.html — Cinzel headings, gold #D4AF37 primary /
// #F3E5AB secondary, #141414 card, hairline gold border, soft glow, subtle
// reduced-motion-aware entry animation. This module extracts that exact
// visual language into ONE implementation every page reuses.
//
// LAYER STRATEGY (root fix for "popup appears behind the page"):
//   This system owns a single fixed layer appended directly to
//   document.body at z-index 2147483000 — the documented top of the
//   website's overlay stack. Page overlays live at 10 (nav) / 20-100
//   (page modals) / 20000 (spin) / 99999 (support-chooser, panels); a
//   message rendered here is always in the foreground, never clipped
//   (body child — no transform/overflow ancestor), and never sandwiched
//   between same-z-index modals (DOM order no longer decides).
//
// API (promise-based, native-shaped):
//   epAlert(...messageParts)  -> Promise<void>      (same text join as native alert)
//   epConfirm(...messageParts)-> Promise<boolean>   (OK/Cancel; ESC/backdrop = false)
//   epPrompt(message, defaultValue) -> Promise<string|null> (ESC/backdrop = null)
//   epNotify({type,title,message,type:success|error|warning|info}) -> Promise<void>
//   epSuccess(...messageParts) -> Promise<void>  (green checkmark + single OK;
//       reserved for server-confirmed success states such as verified payments)
//   window.epPopup = { alert, confirm, prompt, notify, success }
//
// window.alert is overridden, so EVERY existing alert() call site becomes
// themed with no call-site edits, and message text is preserved exactly
// (parts joined like the native dialog). window.confirm/prompt are NOT
// overridden — their raw sync call sites are converted to
// `await epConfirm(...)` / `await epPrompt(...)`, so a not-yet-converted
// site would still behave correctly (natively) rather than break; the
// popup regression suite proves none remain.
//
// Queueing: only ONE popup exists at a time. Further requests wait in a
// FIFO queue (never overlap), and an identical waiting request is dropped
// (no duplicate notifications).
// ---------------------------------------------------------------------------
(function () {
  'use strict';
  if (window.epPopup) return; // idempotent include

  var TOP_Z = 2147483000;
  var reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  var STYLE_ID = 'ep-popup-style';
  var LAYER_ID = 'ep-popup-layer';

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var s = document.createElement('style');
    s.id = STYLE_ID;
    s.textContent = [
      '#' + LAYER_ID + '{position:fixed;inset:0;z-index:' + TOP_Z + ';display:none;',
      'align-items:center;justify-content:center;padding:20px;box-sizing:border-box;',
      'background:rgba(0,0,0,.72);backdrop-filter:blur(6px);opacity:0;transition:opacity .25s ease;}',
      '#' + LAYER_ID + '.ep-show{display:flex;opacity:1;}',
      '#' + LAYER_ID + ' .ep-card{width:min(360px,100%);max-width:360px;background:#141414;',
      'border:1px solid rgba(var(--ep-primary-rgb,212,175,55),.5);border-radius:16px;padding:26px 22px;',
      'box-shadow:0 18px 50px rgba(0,0,0,.55);font-family:Cinzel,Georgia,serif;color:#EDEDED;',
      'text-align:center;max-height:85vh;overflow-y:auto;',
      (reduced ? '' : 'transform:translateY(14px) scale(.97);transition:transform .28s cubic-bezier(.2,.9,.3,1.2);'),
      '}',
      '#' + LAYER_ID + '.ep-show .ep-card' + (reduced ? '{}' : '{transform:translateY(0) scale(1);}'),
      '#' + LAYER_ID + ' .ep-ic{width:56px;height:56px;margin:0 auto 14px;border-radius:50%;',
      'display:flex;align-items:center;justify-content:center;font-size:26px;font-weight:700;',
      'color:#171717;background:linear-gradient(145deg,var(--ep-primary,#D4AF37),var(--ep-secondary,#F3E5AB));',
      'box-shadow:0 0 18px rgba(var(--ep-primary-rgb,212,175,55),.4);font-family:Arial,sans-serif;}',
      '#' + LAYER_ID + ' .ep-ic-ok{background:linear-gradient(145deg,#2BB673,#0E7A3C);color:#04220F;',
      'box-shadow:0 0 18px rgba(43,182,115,.45);}',
      '#' + LAYER_ID + ' .ep-ic-err{background:linear-gradient(145deg,#E5484D,#9F1419);color:#2A0508;',
      'box-shadow:0 0 18px rgba(229,72,77,.45);}',
      '#' + LAYER_ID + ' .ep-t{font-size:17px;font-weight:700;letter-spacing:.5px;',
      'color:var(--ep-primary,#D4AF37);margin-bottom:8px;line-height:1.35;}',
      '#' + LAYER_ID + ' .ep-m{font-size:12.5px;line-height:1.55;color:#B9B9B9;font-family:Arial,sans-serif;',
      'margin-bottom:18px;white-space:pre-line;word-break:break-word;text-align:center;}',
      '#' + LAYER_ID + ' .ep-in{width:100%;box-sizing:border-box;border-radius:10px;padding:11px 12px;',
      'margin-bottom:16px;background:#0F0F0F;border:1px solid rgba(var(--ep-primary-rgb,212,175,55),.4);',
      'color:#EDEDED;font-size:13px;font-family:Arial,sans-serif;outline:none;}',
      '#' + LAYER_ID + ' .ep-in:focus{border-color:var(--ep-primary,#D4AF37);',
      'box-shadow:0 0 0 2px rgba(var(--ep-primary-rgb,212,175,55),.22);}',
      '#' + LAYER_ID + ' .ep-row{display:flex;gap:10px;}',
      '#' + LAYER_ID + ' .ep-btn{flex:1;border:0;border-radius:10px;padding:12px 10px;font-size:13px;',
      'font-weight:700;letter-spacing:.5px;cursor:pointer;font-family:Cinzel,Georgia,serif;}',
      '#' + LAYER_ID + ' .ep-ok{color:#171717;background:linear-gradient(45deg,var(--ep-primary,#D4AF37),var(--ep-secondary,#F3E5AB));}',
      '#' + LAYER_ID + ' .ep-cancel{background:transparent;border:1px solid rgba(var(--ep-primary-rgb,212,175,55),.45);color:#C9C9C9;}',
      '#' + LAYER_ID + ' .ep-btn:focus-visible{outline:2px solid var(--ep-primary,#D4AF37);outline-offset:2px;}',
      '@media (max-width:400px){#' + LAYER_ID + ' .ep-card{padding:22px 16px;}}'
    ].join('\n');
    document.head.appendChild(s);
  }

  var queue = [];
  var busy = false;
  var current = null;

  function sameReq(a, b) {
    return a && b && a.kind === b.kind && a.title === b.title && a.message === b.message;
  }

  // Duplicate suppression: an identical request that arrives while its twin is
  // already rendering OR waiting is merged into it — one dialog is shown and
  // EVERY waiter resolves with that single result (nobody is left hanging).
  function enqueue(req) {
    req.waiters = [req.resolve];
    if (current && sameReq(current, req)) { current.waiters.push(req.resolve); return; }
    for (var i = 0; i < queue.length; i++) if (sameReq(queue[i], req)) { queue[i].waiters.push(req.resolve); return; }
    queue.push(req);
    pump();
  }

  function pump() {
    if (busy || !queue.length) return;
    busy = true;
    var req = queue.shift();
    current = req;
    render(req).then(function () {
      busy = false;
      current = null;
      var waiters = req.waiters || [];
      for (var i = 0; i < waiters.length; i++) { try { waiters[i](req.result); } catch (e) {} }
      pump();
    });
  }

  function glyphFor(kind) {
    switch (kind) {
      case 'success': return '\u2713';
      case 'error': return '\u2715';
      case 'warning': return '!';
      case 'prompt': return '?';
      default: return '\u2139';
    }
  }

  function render(req) {
    return new Promise(function (done) {
      // Retain the last dialog's content so callers (and tests) can read the
      // exact title/message after the overlay auto-dismisses or is closed.
      try {
        window.__EP_LAST_POPUP__ = {
          kind: req.kind,
          title: String(req.title || ''),
          message: String(req.message == null ? '' : req.message),
          result: undefined
        };
      } catch (e) {}
      ensureStyle();
      var old = document.getElementById(LAYER_ID);
      if (old && old.parentNode) old.parentNode.removeChild(old);

      var layer = document.createElement('div');
      layer.id = LAYER_ID;
      layer.setAttribute('role', 'dialog');
      layer.setAttribute('aria-modal', 'true');
      layer.setAttribute('aria-label', String(req.title || 'Message'));

      var card = document.createElement('div');
      card.className = 'ep-card';

      var ic = document.createElement('div');
      // Success renders green with the checkmark glyph, failures red with ✕;
      // informational states keep the original gold "i" badge.
      ic.className = 'ep-ic' + (req.kind === 'success' ? ' ep-ic-ok' : (req.kind === 'error' ? ' ep-ic-err' : ''));
      ic.setAttribute('aria-hidden', 'true');
      ic.textContent = glyphFor(req.kind);
      card.appendChild(ic);

      if (req.title) {
        var t = document.createElement('div');
        t.className = 'ep-t';
        t.textContent = String(req.title);
        card.appendChild(t);
      }

      var m = document.createElement('div');
      m.className = 'ep-m';
      m.textContent = String(req.message == null ? '' : req.message);
      card.appendChild(m);

      var input = null;
      if (req.kind === 'prompt') {
        input = document.createElement('input');
        input.className = 'ep-in';
        input.type = 'text';
        input.value = req.defaultValue == null ? '' : String(req.defaultValue);
        card.appendChild(input);
      }

      var row = document.createElement('div');
      row.className = 'ep-row';

      var settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        req.result = value;
        try { if (window.__EP_LAST_POPUP__) window.__EP_LAST_POPUP__.result = value; } catch (e) {}
        document.removeEventListener('keydown', onKey, true);
        layer.classList.remove('ep-show');
        var fade = reduced ? 0 : 220;
        setTimeout(function () {
          try { layer.remove(); } catch (e) { try { layer.parentNode.removeChild(layer); } catch (e2) {} }
          done();
        }, fade);
      }

      function dismissValue() {
        if (req.kind === 'confirm') return false;
        if (req.kind === 'prompt') return null;
        return undefined;
      }

      function acceptValue() {
        if (req.kind === 'confirm') return true;
        if (req.kind === 'prompt') return input ? input.value : null;
        return undefined;
      }

      function onKey(ev) {
        if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(dismissValue()); return; }
        if (ev.key === 'Enter' && req.kind !== 'alert') { ev.preventDefault(); finish(acceptValue()); return; }
        if (ev.key === 'Tab') { // minimal focus trap
          var f = card.querySelectorAll('button,input');
          if (!f.length) return;
          var first = f[0], last = f[f.length - 1];
          if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
          else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
        }
      }

      if (req.kind !== 'alert' && !req.single) {
        var cancel = document.createElement('button');
        cancel.className = 'ep-btn ep-cancel';
        cancel.type = 'button';
        cancel.textContent = 'Cancel';
        cancel.onclick = function () { finish(dismissValue()); };
        row.appendChild(cancel);
      }

      var ok = document.createElement('button');
      ok.className = 'ep-btn ep-ok';
      ok.type = 'button';
      ok.textContent = req.kind === 'confirm' ? 'Confirm' : (req.kind === 'prompt' ? 'Submit' : 'OK');
      ok.onclick = function () { finish(acceptValue()); };
      row.appendChild(ok);

      card.appendChild(row);

      layer.appendChild(card);
      layer.addEventListener('mousedown', function (ev) {
        if (ev.target === layer) finish(dismissValue());
      });

      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(layer);
      requestAnimationFrame(function () {
        layer.classList.add('ep-show');
        (input || ok).focus();
        if (input) { try { input.select(); } catch (e) {} }
      });
    });
  }

  // Native-shaped message joining: alert('a', 'b') shows "a b" exactly like
  // the browser dialog did, so no call-site text changes.
  function joinParts(args) {
    var out = [];
    for (var i = 0; i < args.length; i++) out.push(String(args[i]));
    return out.join(' ');
  }

  function alertPopup() {
    var text = joinParts(arguments);
    return new Promise(function (resolve) {
      enqueue({ kind: 'alert', title: '', message: text, resolve: resolve });
    });
  }

  function confirmPopup() {
    var text = joinParts(arguments);
    return new Promise(function (resolve) {
      enqueue({ kind: 'confirm', title: 'Confirm', message: text, resolve: resolve });
    });
  }

  function promptPopup(message, defaultValue) {
    var text = String(message);
    return new Promise(function (resolve) {
      enqueue({ kind: 'prompt', title: '', message: text, defaultValue: defaultValue, resolve: resolve });
    });
  }

  // Server-confirmed success states only (e.g. a verified payment): green
  // checkmark glyph with a single OK button. Informational confirmations keep
  // the gold "i" via epAlert; failures keep the red ✕ via
  // epNotify({type:'error'}). Never call this on user action alone — the
  // state must be confirmed by the backend first.
  function successPopup() {
    var text = joinParts(arguments);
    return new Promise(function (resolve) {
      enqueue({ kind: 'success', title: 'Success', message: text, single: true, resolve: resolve });
    });
  }

  var TYPE_TITLES = { success: 'Success', error: 'Error', warning: 'Warning', info: 'Notice' };

  function notify(opts) {
    opts = opts || {};
    var kind = ['success', 'error', 'warning', 'info'].indexOf(opts.type) >= 0 ? opts.type : 'info';
    return new Promise(function (resolve) {
      enqueue({
        kind: kind,
        title: opts.title ? String(opts.title) : TYPE_TITLES[kind],
        message: opts.message == null ? '' : String(opts.message),
        resolve: resolve
      });
    });
  }

  var api = { alert: alertPopup, confirm: confirmPopup, prompt: promptPopup, notify: notify, success: successPopup, version: 1 };
  window.epPopup = api;
  window.epAlert = alertPopup;
  window.epConfirm = confirmPopup;
  window.epPrompt = promptPopup;
  window.epNotify = notify;
  window.epSuccess = successPopup;

  // Theme every alert() call site with zero call-site edits. Text and
  // timing semantics preserved (fire-and-forget like native; navigation
  // sites are explicitly converted to `await epAlert(...)`).
  window.alert = function () { return alertPopup.apply(null, arguments); };
  // window.confirm / window.prompt intentionally NOT overridden: their sync
  // call sites are converted to await epConfirm/epPrompt (suite-proven), so
  // any future raw site keeps correct native behavior instead of breaking.
})();
