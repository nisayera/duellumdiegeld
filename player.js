'use strict';
/* =========================================================
   Schätzpoker – Handy-Seite für Spieler
   Verbindet sich per WebRTC mit dem Spieltisch (Hauptseite).
   ========================================================= */
(() => {
  const PREFIX = 'schaetzpoker-v1-';
  const hashParts = (location.hash.slice(1) || '').split('.');
  const room = (hashParts[0] || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  // Spielleiter-Schlüssel: kommt per QR-Code, wird gespeichert und aus der Adresszeile entfernt
  const LS_KEY = 'sp_key_' + room;
  let ctlKey = (hashParts[1] || '').replace(/[^a-z0-9]/gi, '');
  if (ctlKey) { try { localStorage.setItem(LS_KEY, ctlKey); history.replaceState(null, '', location.pathname + location.search + '#' + room); } catch { /* egal */ } }
  else { try { ctlKey = localStorage.getItem(LS_KEY) || ''; } catch { ctlKey = ''; } }
  let viewMode = ctlKey ? 'ctl' : 'me';
  let ctlRaise = null;
  const LS_TOKEN = 'sp_tok_' + room;
  const LS_PID = 'sp_pid_' + room;

  let peer = null;
  let conn = null;
  let status = room ? 'connecting' : 'noroom'; // connecting | online | nohost | noroom | error
  let st = null;            // letzter Zustand vom Tisch
  let pid = ls(LS_PID);
  let token = ls(LS_TOKEN);
  if (!token) { token = Math.random().toString(36).slice(2) + Date.now().toString(36); lsSet(LS_TOKEN, token); }
  let raiseVal = null;
  let estDraft = '';
  let editEst = false;
  let lastTurnKey = '';
  let pendingRender = false;
  let retryTimer = null;
  let wakeLock = null;

  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const nf = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 3 });
  const fmt = (n) => (n == null || isNaN(n) ? '–' : nf.format(n));
  const fmtA = (q, n) => (q && q.unit === '' && Number.isInteger(n) && n > 999 && n < 2200 ? String(n) : fmt(n));
  function ls(k) { try { return localStorage.getItem(k); } catch { return null; } }
  function lsSet(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* egal */ } }
  function parseNum(s) {
    s = String(s ?? '').trim().replace(/[\s']/g, '');
    if (!s) return NaN;
    if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    else if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
    const n = Number(s);
    return isFinite(n) ? n : NaN;
  }

  /* ---------- Verbindung ---------- */
  function peerOpts() {
    const q = new URLSearchParams(location.search).get('peer');
    if (!q) return { debug: 0 };
    const [host, port] = q.split(':');
    return { host, port: Number(port) || 443, path: '/', secure: location.protocol === 'https:' && host !== 'localhost', debug: 0 };
  }
  function boot() {
    if (!room) return render();
    if (typeof Peer === 'undefined') { status = 'error'; return render(); }
    peer = new Peer(undefined, peerOpts());
    peer.on('open', connect);
    peer.on('disconnected', () => { setTimeout(() => { try { if (!peer.destroyed) peer.reconnect(); } catch { /* egal */ } }, 1000); });
    peer.on('error', (e) => {
      if (e.type === 'peer-unavailable') { status = 'nohost'; render(); retry(3000); }
      else if (e.type === 'network' || e.type === 'server-error' || e.type === 'socket-error' || e.type === 'socket-closed') {
        if (conn && conn.open) return retry(4000); // Spiel läuft direkt weiter, Server kommt im Hintergrund zurück
        status = 'error'; render(); retry(4000);
      }
    });
  }
  function retry(ms) {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      if (!peer || peer.destroyed) { peer = null; return boot(); }
      if (peer.disconnected) { try { peer.reconnect(); } catch { /* egal */ } return retry(2000); }
      // Direktverbindung steht noch (nur der Vermittlungsserver war kurz weg) → nichts tun
      if (conn && conn.open) return;
      connect();
    }, ms);
  }
  function connect() {
    const old = conn;
    conn = null;
    if (old) { try { old.removeAllListeners(); old.close(); } catch { /* egal */ } }
    const c = peer.connect(PREFIX + room, { reliable: true });
    conn = c;
    // Meldungen alter Verbindungen ignorieren – sonst schaukelt sich das Neuverbinden endlos auf
    c.on('open', () => {
      if (c !== conn) return;
      status = 'online';
      send({ t: 'hello', key: ctlKey || undefined });
      if (pid) send({ t: 'claim', pid, token });
      render();
    });
    c.on('data', (d) => { if (c === conn) onData(d); });
    c.on('close', () => { if (c !== conn) return; status = 'nohost'; render(); retry(1500); });
    c.on('error', () => { if (c !== conn) return; status = 'nohost'; render(); retry(2000); });
  }
  function send(m) { try { if (conn && conn.open) conn.send(m); } catch { /* egal */ } }

  function onData(d) {
    if (!d || typeof d !== 'object') return;
    if (d.t === 'error' || d.t === 'info') { if (viewMode === 'ctl' || d.t === 'error') toast(d.msg); return; }
    if (d.t === 'kicked') { pid = null; lsSet(LS_PID, null); toast('Du wurdest vom Tisch getrennt.'); render(); return; }
    if (d.t !== 'state') return;
    const prev = st;
    st = d;
    // Ich bin (noch) nicht zugeordnet, habe aber einen gespeicherten Platz → neu anmelden
    if (pid && !d.me && d.players && d.players.some((p) => p.id === pid)) send({ t: 'claim', pid, token });
    if (pid && d.players && !d.players.some((p) => p.id === pid)) { pid = null; lsSet(LS_PID, null); }
    // Neue Runde/Phase → Entwürfe zurücksetzen
    if (!prev || prev.round !== d.round) { estDraft = ''; editEst = false; }
    if (!prev || prev.phase !== d.phase || prev.toAct !== d.toAct) raiseVal = null;
    // Du bist dran → vibrieren
    const turnKey = d.me && d.me.turn ? `${d.round}-${d.phase}-${d.currentBet}-${d.pot}` : '';
    if (turnKey && turnKey !== lastTurnKey) { buzz(); }
    lastTurnKey = turnKey;
    // Nicht neu zeichnen, während getippt wird (sonst geht die Tastatur zu)
    const a = document.activeElement;
    const typing = a && a.tagName === 'INPUT';
    const sameView = prev && prev.phase === d.phase && prev.toAct === d.toAct && prev.round === d.round;
    if (typing && sameView) { pendingRender = true; return; }
    render();
  }
  document.addEventListener('focusout', () => {
    if (!pendingRender) return;
    setTimeout(() => { const a = document.activeElement; if (!(a && a.tagName === 'INPUT')) { pendingRender = false; render(); } }, 0);
  });

  function buzz() {
    try { if (navigator.vibrate) navigator.vibrate([180, 90, 180]); } catch { /* egal */ }
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.0001, ctx.currentTime); g.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);
      o.start(); o.stop(ctx.currentTime + 0.27);
    } catch { /* egal */ }
  }
  async function keepAwake() {
    try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch { /* egal */ }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { keepAwake(); if (status !== 'online') retry(200); } });

  function toast(msg) {
    const t = document.createElement('div');
    t.className = 'toast'; t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.classList.add('show'), 10);
    setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 2600);
  }

  /* ---------- Darstellung ---------- */
  const PH = ['intro', 'question', 'bet0', 'hint1', 'bet1', 'hint2', 'bet2', 'showdown', 'result'];
  const meP = () => (st && st.players ? st.players.find((p) => p.id === pid) : null);
  const nameOf = (id) => { const p = st.players.find((x) => x.id === id); return p ? p.name : '?'; };

  function render() {
    const app = $('#app');
    if (status === 'noroom') { app.innerHTML = screenMsg('Kein Spieltisch gefunden', 'Scanne den QR-Code, der auf dem Spieltisch-Bildschirm über das Handy-Symbol oben angezeigt wird.'); return; }
    if (!st) {
      const msg = status === 'nohost' ? 'Der Spieltisch ist gerade nicht erreichbar. Ist die Seite dort offen? Neuer Versuch läuft …'
        : status === 'error' ? 'Keine Verbindung. Hast du Internet (WLAN oder mobile Daten)? Neuer Versuch läuft …'
        : 'Verbinde mit dem Spieltisch …';
      app.innerHTML = screenMsg(`Raum ${esc(room)}`, msg, true); return;
    }
    if (st.screen === 'setup') { app.innerHTML = screenMsg('Gleich geht’s los', 'Der Spielleiter richtet gerade das Spiel ein.', true); return; }
    const tabs = st.ctl ? `<nav class="pl-tabs"><button class="${viewMode === 'ctl' ? 'on' : ''}" data-act="tab" data-v="ctl">Spielleiter</button><button class="${viewMode === 'me' ? 'on' : ''}" data-act="tab" data-v="me">${pid && meP() ? esc(meP().name) : 'Mitspielen'}</button></nav>` : '';
    if (st.ctl && viewMode === 'ctl') { app.innerHTML = tabs + renderCtl(); return; }
    if (!pid || !meP()) { app.innerHTML = tabs + renderPick(); return; }
    app.innerHTML = tabs + renderMain();
  }
  function screenMsg(title, text, spin) {
    return `<div class="pl-center"><div class="pl-logo" aria-hidden="true">?</div><h1>${title}</h1><p class="sub">${text}</p>${spin ? '<div class="spinner"></div>' : ''}</div>`;
  }
  /* ---------- Spielleiter-Ansicht ---------- */
  function renderCtl() {
    const c = st.ctl;
    if (!c || c.screen !== 'game') {
      return `<main class="pl-main"><div class="pl-card center"><div class="kick">${st.screen === 'end' ? 'Spielende' : 'Spielleiter'}</div><p class="sub">${st.screen === 'end' ? 'Die Preise stehen auf dem großen Bildschirm.' : 'Warte, bis das Spiel startet.'}</p></div></main>`;
    }
    const q = st.q;
    const PHN = { intro: 'Blinds', question: 'Frage', bet0: 'Setzrunde 1', hint1: 'Hinweis 1', bet1: 'Setzrunde 2', hint2: 'Hinweis 2', bet2: 'Setzrunde 3', showdown: 'Aufdecken', result: 'Auflösung' };
    let body = '';
    // Für Spieler ohne Handy setzen
    if (c.turn) {
      const t = c.turn;
      if (ctlRaise == null || ctlRaise < t.minTo || ctlRaise > t.maxTo) ctlRaise = t.minTo;
      body += `<div class="pl-card turn">
        <div class="turn-head"><b>${esc(t.name)}</b><small>ist dran${t.linked ? ' (hat Handy)' : ''}</small></div>
        <p class="sub small">Stack <b>${fmt(t.stack)}</b> · gesetzt <b>${fmt(t.inRound)}</b>${t.toCall > 0 ? ` · zu zahlen <b>${fmt(t.toCall)}</b>` : ''}</p>
        <div class="pl-actions">
          <button class="btn red big" data-act="c-act" data-a="fold">Passen</button>
          <button class="btn green big" data-act="c-act" data-a="call">${t.toCall <= 0 ? 'Checken' : `Mitgehen ${fmt(t.toCall)}`}</button>
        </div>
        ${t.canRaise ? `<div class="pl-raise">
          <label>${t.currentBet === 0 ? 'Setzen' : 'Erhöhen auf'}
            <div class="raise-line"><button class="icon-btn" data-act="c-r" data-d="-1">−</button><input id="c-raise" type="text" inputmode="numeric" value="${ctlRaise}"><button class="icon-btn" data-act="c-r" data-d="1">+</button></div></label>
          <p class="add-note">Dazulegen: <b id="c-add">${fmt(Math.max(0, ctlRaise - t.inRound))}</b></p>
          <button class="btn gold big full" data-act="c-act" data-a="raise">${t.currentBet === 0 ? 'Setzen' : 'Erhöhen'}</button>
        </div>` : ''}
        <button class="btn ghost full allin-btn" data-act="c-act" data-a="allin">${t.atCap ? 'Maximum' : 'All-in'} (${fmt(t.maxTo)}, +${fmt(t.maxTo - t.inRound)})</button>
      </div>`;
    }
    // Schätzungen beim Aufdecken
    if (c.showdown) {
      const sd = c.showdown;
      body += `<div class="pl-card">
        <b>Schätzungen eintragen</b>
        <p class="sub small">Handy-Schätzungen stehen schon drin. ${sd.canPot ? 'Wer gepasst hat: leer lassen.' : ''}</p>
        ${sd.canPot ? `<button class="btn ${sd.potCalc ? 'gold' : 'ghost'} sm" data-act="c-cmd" data-cmd="potcalc">${sd.potCalc ? '✓ Pot-Rechner an' : 'Jemand All-in? Pot-Rechner'}</button>` : ''}
        <div class="ctl-est">${sd.list.map((x) => `
          <label><span>${esc(x.name)}</span>
            <input type="text" inputmode="decimal" placeholder="Schätzung" value="${x.est == null ? '' : String(x.est).replace('.', ',')}" data-cest="${esc(x.id)}">
            ${sd.potCalc ? `<input type="text" inputmode="numeric" placeholder="Einsatz" value="${x.contrib == null || isNaN(x.contrib) ? '' : x.contrib}" data-ccon="${esc(x.id)}">` : ''}
          </label>`).join('')}</div>
      </div>`;
    }
    const mainBtn = c.label
      ? `<button class="btn gold big full ctl-next" data-act="c-cmd" data-cmd="next">${esc(c.label)}</button>`
      : `<button class="btn ghost big full ctl-next" disabled>Warte auf die Setzrunde …</button>`;
    return `
      <header class="pl-head ctl-head">
        <div class="pl-me"><b>Spielleiter</b></div>
        <div class="pl-meta"><span>${st.mode === 'quiz' ? 'Frage' : 'Runde'} <b>${st.round}${st.rounds ? '/' + st.rounds : ''}</b></span><span>Jetzt: <b>${PHN[c.phase] || ''}</b></span>${st.mode === 'chips' ? `<span>Pot <b>${fmt(st.pot)}</b></span>` : ''}</div>
      </header>
      <main class="pl-main">
        ${mainBtn}
        ${q ? `<div class="pl-card ctl-q"><small>Frage</small><b>${esc(q.q)}</b>${['question', 'bet0', 'hint1', 'bet1', 'hint2', 'bet2'].includes(c.phase) && c.estTotal ? `<span class="sub small">${c.estDone}/${c.estTotal} Schätzungen per Handy</span>` : ''}</div>` : ''}
        ${body}
        <div class="ctl-tools">
          <button class="btn ghost" data-act="c-cmd" data-cmd="undo" ${c.canUndo ? '' : 'disabled'}>↶ Zurück</button>
          ${c.canSwap ? '<button class="btn ghost" data-act="c-cmd" data-cmd="swap">Andere Frage</button>' : ''}
          ${c.phase === 'question' ? `<button class="btn ghost" data-act="c-cmd" data-cmd="timer">${c.timer ? `Timer stoppen (${c.timer} s)` : `Timer ${c.timerSec} s`}</button>` : ''}
          ${['question', 'result', 'intro'].includes(c.phase) ? '<button class="btn ghost" data-act="c-report">Frage melden</button>' : ''}
        </div>
        ${tableCard()}
      </main>`;
  }
  function renderPick() {
    const list = st.players.filter((p) => !(p.out && st.mode === 'chips'));
    return `
      <div class="pl-center">
        <div class="pl-logo" aria-hidden="true">?</div>
        <h1>Wer bist du?</h1>
        <p class="sub">Tippe auf deinen Namen.</p>
        <div class="pick">${list.map((p) => `
          <button class="btn ${p.linked ? 'ghost' : 'gold'} big" data-act="claim" data-id="${esc(p.id)}" ${p.linked ? 'disabled' : ''}>
            ${esc(p.name)}${p.linked ? '<small>schon verbunden</small>' : ''}</button>`).join('')}</div>
        <p class="sub small">Dein Name fehlt? Sag dem Spielleiter Bescheid – er kann dich unter „Spieler“ hinzufügen.</p>
        ${st.ctl ? '<button class="btn ghost" data-act="tab" data-v="ctl">Ich spiele nicht mit – nur Spielleiter</button>' : ''}
      </div>`;
  }

  function renderMain() {
    const me = meP(); const chips = st.mode === 'chips';
    const ph = st.phase; const pi = PH.indexOf(ph);
    const roles = [me.dealer ? '<i class="m d">D</i>' : '', me.sb ? '<i class="m sb">SB</i>' : '', me.bb ? '<i class="m bb">BB</i>' : ''].join('');
    const head = `
      <header class="pl-head">
        <div class="pl-me"><b>${esc(me.name)}</b>${roles}<button class="link" data-act="switch">wechseln</button></div>
        ${chips ? `<div class="pl-stack"><small>Deine Chips</small><b>${fmt(me.stack)}</b></div>` : st.mode === 'quiz' ? `<div class="pl-stack"><small>Deine Punkte</small><b>${me.score || 0}</b></div>` : ''}
        <div class="pl-meta"><span>${st.mode === 'quiz' ? 'Frage' : 'Runde'} <b>${st.round}${st.rounds ? '/' + st.rounds : ''}</b></span>${st.mode === 'quiz' ? '<span>Aufwärmrunde</span>' : `<span>Blinds <b>${fmt(st.sb)}/${fmt(st.bb)}</b></span>`}${chips ? `<span>Pot <b>${fmt(st.pot)}</b></span>` : ''}</div>
      </header>`;
    if (st.screen === 'end') return head + renderEnd();
    let body = '';
    if (ph === 'intro') {
      body = `<div class="pl-card center"><div class="kick">Runde ${st.round}</div>
        ${st.levelUp ? '<div class="levelup">Die Blinds steigen!</div>' : ''}
        <p class="sub">${me.sb ? `Du zahlst den <b>Small Blind (${fmt(st.sb)})</b>.` : me.bb ? `Du zahlst den <b>Big Blind (${fmt(st.bb)})</b>.` : 'Gleich kommt die Frage.'}</p></div>`;
    } else {
      const myTurn = !!(st.me && st.me.turn);
      body = (myTurn ? betCard() : '') + questionCard(pi) + estimateCard(ph) + (chips && ph.startsWith('bet') && !myTurn ? betCard() : '') + (ph === 'showdown' ? `<div class="pl-card center"><b class="big-t">Showdown!</b><p class="sub">${me.folded ? 'Du hast gepasst.' : 'Gleich wird aufgelöst – der Spielleiter deckt die Lösung auf.'}</p></div>` : '') + (ph === 'result' ? resultCard() : '');
      if (!chips && st.mode !== 'quiz' && ph.startsWith('bet')) body += `<div class="pl-card center"><p class="sub">Setzrunde ${Number(ph.slice(3)) + 1} – gesetzt wird mit echten Chips am Tisch.</p></div>`;
    }
    return head + `<main class="pl-main">${body}${tableCard()}</main>`;
  }

  function questionCard(pi) {
    const q = st.q; if (!q) return '';
    return `<div class="qcard slip">
      <div class="qlabel"><span>Frage ${st.round}</span>${q.cat ? `<span class="qcat" style="--cat:${esc(q.catColor)}">${esc(q.cat)}</span>` : ''}${q.unit ? `<span>Antwort in <b>${esc(q.unit)}</b></span>` : ''}</div>
      <h2 class="qtext">${esc(q.q)}</h2>
    </div>
    ${q.h1 ? `<div class="hint"><span class="hint-n">Hinweis 1</span><p>${esc(q.h1)}</p></div>` : ''}
    ${q.h2 ? `<div class="hint"><span class="hint-n">Hinweis 2</span><p>${esc(q.h2)}</p></div>` : ''}`;
  }

  function estimateCard(ph) {
    const me = meP(); const est = st.me ? st.me.est : null; const unit = st.q && st.q.unit ? esc(st.q.unit) : '';
    if (ph === 'result') return '';
    if (ph === 'question') {
      if (est != null && !editEst) {
        return `<div class="pl-card est-done"><small>Deine geheime Schätzung</small><b>${fmtA(st.q, est)} <span>${unit}</span></b>
          <button class="btn ghost sm" data-act="est-edit">Ändern</button><p class="sub small">Ändern geht nur, solange die Frage offen ist.</p></div>`;
      }
      return `<div class="pl-card">
        <label class="est-label">Deine Schätzung <small>(sieht niemand)</small>
          <div class="est-row"><input id="est" type="text" inputmode="decimal" autocomplete="off" placeholder="Zahl eingeben" value="${esc(estDraft || (est != null ? String(est).replace('.', ',') : ''))}">${unit ? `<em>${unit}</em>` : ''}</div></label>
        <button class="btn gold big full" data-act="est-send">Schätzung abgeben</button>
      </div>`;
    }
    if (me.folded) return '';
    return est != null
      ? `<div class="pl-card est-done slim"><small>Deine Schätzung</small><b>${fmtA(st.q, est)} <span>${unit}</span></b></div>`
      : `<div class="pl-card slim"><p class="sub small">Keine Schätzung im Handy – nimm deinen Zettel, der Spielleiter trägt sie beim Aufdecken ein.</p></div>`;
  }

  function betCard() {
    const t = st.me && st.me.turn; const me = meP();
    const k = Number(st.phase.slice(3)) + 1;
    if (me.folded) return `<div class="pl-card center"><p class="sub">Du hast gepasst. Warte auf die nächste Runde.</p></div>`;
    if (st.betDone) return `<div class="pl-card center"><b>Setzrunde ${k} abgeschlossen</b><p class="sub">Gleich geht’s weiter.</p></div>`;
    if (!t) {
      return `<div class="pl-card center wait"><small>Setzrunde ${k} von 3</small><p class="sub"><b>${esc(nameOf(st.toAct))}</b> ist dran …</p>
        ${me.allIn ? '<p class="sub small">Du bist All-in – du musst nichts mehr tun.</p>' : `<p class="sub small">Du hast diese Runde <b>${fmt(me.bet)}</b> gesetzt. Höchster Einsatz: <b>${fmt(st.currentBet)}</b>.</p>`}</div>`;
    }
    if (raiseVal == null) raiseVal = t.minTo;
    const round = (x) => Math.max(t.minTo, Math.min(t.maxTo, Math.round(x / t.step) * t.step));
    const half = round(t.currentBet + (t.pot + t.toCall) / 2);
    const full = round(t.currentBet + t.pot + t.toCall);
    const callLabel = t.toCall <= 0 ? 'Checken' : t.toCall >= me.stack ? `All-in mitgehen ${fmt(t.toCall)}` : `Mitgehen ${fmt(t.toCall)}`;
    return `<div class="pl-card turn">
      <div class="turn-head"><b>Du bist dran!</b><small>Setzrunde ${k} von 3</small></div>
      <p class="sub small">Höchster Einsatz <b>${fmt(t.currentBet)}</b> · du hast <b>${fmt(t.inRound)}</b> gesetzt${t.toCall > 0 ? ` · zu zahlen <b>${fmt(t.toCall)}</b>` : ''}</p>
      <div class="pl-actions">
        <button class="btn red big" data-act="a-fold">Passen</button>
        <button class="btn green big" data-act="a-call">${callLabel}</button>
      </div>
      ${t.canRaise ? `
      <div class="pl-raise">
        <label>${t.currentBet === 0 ? 'Setzen' : 'Erhöhen auf'}
          <div class="raise-line">
            <button class="icon-btn" data-act="r-minus" aria-label="weniger">−</button>
            <input id="raise" type="text" inputmode="numeric" value="${raiseVal}">
            <button class="icon-btn" data-act="r-plus" aria-label="mehr">+</button>
          </div></label>
        <div class="quick">
          <button class="chip-btn" data-act="r-set" data-v="${t.minTo}">Min</button>
          <button class="chip-btn" data-act="r-set" data-v="${half}">½ Pot</button>
          <button class="chip-btn" data-act="r-set" data-v="${full}">Pot</button>
        </div>
        <p class="add-note">Dazulegen: <b id="raise-add">${fmt(Math.max(0, raiseVal - t.inRound))}</b>${t.inRound ? ` <small>(du hast schon ${fmt(t.inRound)} liegen)</small>` : ''}</p>
        <button class="btn gold big full" data-act="a-raise">${t.currentBet === 0 ? 'Setzen' : 'Erhöhen auf'} <span id="raise-lbl">${fmt(raiseVal)}</span></button>
      </div>` : ''}
      <button class="btn ghost full allin-btn" data-act="a-allin">${t.atCap ? 'Maximum' : 'All-in'} (${fmt(t.maxTo)}, +${fmt(t.maxTo - t.inRound)})</button>
      ${st.cap ? `<p class="sub small">Höchsteinsatz pro Frage: <b>${fmt(st.cap)}</b></p>` : ''}
    </div>`;
  }

  function resultCard() {
    const q = st.q; const res = st.result || { ranking: [], pots: [] };
    const rank = res.ranking || [];
    const best = rank.length ? rank[0].dist : null;
    let mine = '';
    if (st.mode === 'chips') {
      const won = (res.pots || []).filter((p) => p.winners.includes(pid)).reduce((s, p) => s + Math.floor(p.amount / p.winners.length), 0);
      mine = won > 0 ? `<div class="won">Du gewinnst ${fmt(won)}!</div>` : '';
    }
    if (res.points) { const pts = res.points[pid] || 0; mine = `<div class="won">${pts > 0 ? `+${pts} Punkte für dich!` : 'Diesmal keine Punkte.'}</div>`; }
    return `<div class="pl-card center">
      <small>Die richtige Antwort</small>
      <div class="pl-answer">${fmtA(q, Number(q.a))} <span>${esc(q.unit)}</span></div>
      ${q.info ? `<p class="sub small">${esc(q.info)}</p>` : ''}
      ${mine}
      ${res.foldWin ? `<p class="sub"><b>${esc(nameOf(res.foldWin.id))}</b> gewinnt – alle anderen haben gepasst.</p>` : ''}
      ${rank.length ? `<ol class="ranking">${rank.map((x) => `<li class="${Math.abs(x.dist - best) < 1e-9 ? 'best' : ''} ${x.id === pid ? 'me' : ''}">
        <span class="n">${esc(nameOf(x.id))}</span><span class="e">${fmtA(q, x.est)}</span><span class="d">${x.dist === 0 ? 'exakt!' : '± ' + fmt(x.dist)}</span></li>`).join('')}</ol>` : ''}
    </div>`;
  }

  function tableCard() {
    const chips = st.mode === 'chips';
    return `<div class="pl-card table-mini"><small>Am Tisch</small><ul>${st.players.map((p) => `
      <li class="${p.out ? 'out' : ''} ${p.folded ? 'folded' : ''} ${p.id === st.toAct ? 'turn' : ''} ${p.id === pid ? 'me' : ''}">
        <span class="nm">${esc(p.name)}${p.dealer ? ' <i class="m d">D</i>' : ''}${p.sb ? ' <i class="m sb">SB</i>' : ''}${p.bb ? ' <i class="m bb">BB</i>' : ''}</span>
        <span class="v">${p.out ? 'raus' : p.folded ? 'gepasst' : p.allIn ? 'all-in' : ''}${chips && !p.out ? ` <b>${fmt(p.stack)}</b>` : ''}${st.mode === 'quiz' ? ` <b>${p.score || 0} P</b>` : ''}${chips && p.bet ? ` <em>● ${fmt(p.bet)}</em>` : ''}${!chips && st.phase === 'question' && p.estDone ? ' ✓' : ''}</span>
      </li>`).join('')}</ul></div>`;
  }

  function renderEnd() {
    const quiz = st.mode === 'quiz';
    const list = st.players.slice().sort((a, b) => (quiz ? (b.score || 0) - (a.score || 0) : (b.stack || 0) - (a.stack || 0)));
    return `<main class="pl-main"><div class="pl-card center"><div class="kick">Spielende</div>
      ${st.mode === 'chips' || quiz ? `<p class="sub"><b>${esc(list[0].name)}</b> gewinnt mit <b>${quiz ? `${list[0].score || 0} Punkten` : `${fmt(list[0].stack)} Chips`}</b>.</p>
      <ol class="ranking">${list.map((p) => `<li class="${p.id === pid ? 'me' : ''}"><span class="n">${esc(p.name)}</span><span class="e">${quiz ? `${p.score || 0} P` : fmt(p.stack)}</span></li>`).join('')}</ol>` : '<p class="sub">Danke fürs Mitspielen!</p>'}
    </div></main>`;
  }

  /* ---------- Eingaben ---------- */
  document.addEventListener('click', (e) => {
    keepAwake();
    const el = e.target.closest('[data-act]'); if (!el) return;
    const a = el.dataset.act;
    const t = st && st.me && st.me.turn;
    switch (a) {
      case 'tab': viewMode = el.dataset.v; render(); break;
      case 'c-cmd': send({ t: 'ctl', cmd: el.dataset.cmd, phase: st && st.ctl ? st.ctl.phase : undefined }); if (el.dataset.cmd === 'next') el.disabled = true; break;
      case 'c-report': send({ t: 'ctl', cmd: 'report', reason: 'vom Spielleiter gemeldet' }); break;
      case 'c-r': {
        const ct = st && st.ctl && st.ctl.turn; if (!ct) break;
        const step = Math.max(ct.step, st.bb);
        ctlRaise = Math.max(ct.minTo, Math.min(ct.maxTo, (parseNum($('#c-raise').value) || ct.minTo) + Number(el.dataset.d) * step));
        $('#c-raise').value = ctlRaise; $('#c-add').textContent = fmt(Math.max(0, ctlRaise - ct.inRound)); break;
      }
      case 'c-act': {
        const ct = st && st.ctl && st.ctl.turn; if (!ct) break;
        const msg = { t: 'ctl', cmd: 'act', a: el.dataset.a, pid: ct.pid, phase: st.ctl.phase };
        if (el.dataset.a === 'raise') {
          const v = parseNum($('#c-raise').value);
          if (isNaN(v) || v < ct.minTo) return toast(`Mindestens ${fmt(ct.minTo)}.`);
          msg.v = Math.min(v, ct.maxTo);
        }
        send(msg); document.querySelectorAll('.turn .btn').forEach((b) => { b.disabled = true; }); ctlRaise = null; break;
      }
      case 'claim': pid = el.dataset.id; lsSet(LS_PID, pid); send({ t: 'claim', pid, token }); render(); break;
      case 'switch': send({ t: 'leave' }); pid = null; lsSet(LS_PID, null); render(); break;
      case 'est-edit': editEst = true; render(); $('#est')?.focus(); break;
      case 'est-send': {
        const v = parseNum($('#est').value);
        if (isNaN(v)) return toast('Bitte eine Zahl eingeben.');
        estDraft = ''; editEst = false; send({ t: 'est', v });
        if (document.activeElement) document.activeElement.blur();
        toast('Schätzung abgegeben ✓');
        break;
      }
      case 'a-fold': if (t) { send({ t: 'act', a: 'fold', phase: st.phase }); lock(); } break;
      case 'a-call': if (t) { send({ t: 'act', a: 'call', phase: st.phase }); lock(); } break;
      case 'a-allin': if (t) { send({ t: 'act', a: 'allin', phase: st.phase }); lock(); } break;
      case 'a-raise': {
        if (!t) break;
        const v = parseNum($('#raise').value);
        if (isNaN(v) || v < t.minTo) return toast(`Mindestens ${fmt(t.minTo)}.`);
        send({ t: 'act', a: 'raise', v: Math.min(v, t.maxTo), phase: st.phase }); lock();
        break;
      }
      case 'r-set': setRaise(Number(el.dataset.v)); break;
      case 'r-plus': if (t) setRaise((parseNum($('#raise').value) || t.minTo) + Math.max(t.step, st.bb)); break;
      case 'r-minus': if (t) setRaise((parseNum($('#raise').value) || t.minTo) - Math.max(t.step, st.bb)); break;
    }
  });
  function setRaise(v) {
    const t = st && st.me && st.me.turn; if (!t) return;
    raiseVal = Math.max(t.minTo, Math.min(t.maxTo, Math.round(v)));
    const i = $('#raise'); if (i) i.value = raiseVal;
    const l = $('#raise-lbl'); if (l) l.textContent = fmt(raiseVal);
    const ad = $('#raise-add'); if (ad) ad.textContent = fmt(Math.max(0, raiseVal - t.inRound));
  }
  // Doppeltippen verhindern, bis der Tisch geantwortet hat
  function lock() { document.querySelectorAll('.turn .btn, .turn .chip-btn').forEach((b) => { b.disabled = true; }); }
  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.cest != null) { const v = parseNum(t.value); send({ t: 'ctl', cmd: 'est', pid: t.dataset.cest, v: t.value.trim() === '' ? null : (isNaN(v) ? null : v) }); }
    if (t.dataset.ccon != null) { const v = parseNum(t.value); if (!isNaN(v)) send({ t: 'ctl', cmd: 'contrib', pid: t.dataset.ccon, v }); }
  });
  document.addEventListener('input', (e) => {
    if (e.target.id === 'c-raise') { const ct = st && st.ctl && st.ctl.turn; const v = parseNum(e.target.value); if (ct && !isNaN(v)) { ctlRaise = v; const ad = $('#c-add'); if (ad) ad.textContent = fmt(Math.max(0, v - ct.inRound)); } }
    if (e.target.id === 'est') estDraft = e.target.value;
    if (e.target.id === 'raise') { const v = parseNum(e.target.value); if (!isNaN(v)) { raiseVal = v; const l = $('#raise-lbl'); if (l) l.textContent = fmt(v); const t = st && st.me && st.me.turn; const ad = $('#raise-add'); if (ad && t) ad.textContent = fmt(Math.max(0, v - t.inRound)); } }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (e.target.id === 'est') { e.preventDefault(); $('[data-act="est-send"]')?.click(); }
    if (e.target.id === 'raise') { e.preventDefault(); $('[data-act="a-raise"]')?.click(); }
  });

  render();
  boot();
})();
