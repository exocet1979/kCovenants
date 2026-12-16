// Interface du time-lock : création (paramètres → récapitulatif + mot de passe → résultat)
// et fiche d'un time-lock (état, sauvegarde, déblocage).
import { prepareSend, executeSend, getFeeTiers, parseKasAmount, SendError } from '../wallet/send.js';
import { WrongPasswordError } from '../wallet/vault-crypto.ts';
import { formatKas, unitFor } from '../wallet/balance.js';
import {
  buildTimeLock, prepareUnlock, executeUnlock, backupJson, networkTime, TIMELOCK_SOURCE, sourceOf,
} from '../covenants/timelock.js';
import { saveLock, removeLock } from '../covenants/registry.js';
import { covenantIdRows, genesisRow, doneRow, GENESIS_HINT } from './covenant-id.js';
import { escapeHtml } from './status.js';

const PRESETS = [
  { id: '10m', label: '10 min', ms: 10 * 60_000, hint: 'pour tester' },
  { id: '1d', label: '1 jour', ms: 86_400_000 },
  { id: '1w', label: '1 semaine', ms: 7 * 86_400_000 },
  { id: '1M', label: '1 mois', ms: 30 * 86_400_000 },
  { id: '1y', label: '1 an', ms: 365 * 86_400_000 },
];

const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';

export function createTimeLockUI(root, { connection, getContext, onChanged }) {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Time-lock');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-back aria-label="Retour">${BACK}</button>
        <h1 data-title>Time-lock</h1>
        <span class="spacer"></span>
      </header>
      <div class="step-body" data-body></div>
    </div>`;
  root.appendChild(el);
  const body = el.querySelector('[data-body]');
  const title = el.querySelector('[data-title]');
  let busy = false;
  let back = null;
  let timer = null;

  const ctx = () => getContext(); // { wallet, book, networkId, address, balance }
  const unit = () => unitFor(ctx().networkId);
  const close = () => {
    if (busy) return;
    el.hidden = true;
    body.innerHTML = '';
    clearInterval(timer);
  };
  el.querySelector('[data-back]').addEventListener('click', () => { if (!busy) (back ?? close)(); });
  el.addEventListener('click', (e) => { if (e.target === el) close(); });

  const show = (t, html, onBack = null) => {
    title.textContent = t;
    body.innerHTML = html;
    back = onBack;
    clearInterval(timer);
  };

  // --- Création : paramètres --------------------------------------------------
  let draft = null; // { amount, unlockAt, preset }

  async function renderCreate() {
    const now = await safeNetworkTime();
    const d = draft ?? { amount: '', preset: '1d', unlockAt: roundUp(now + 86_400_000) };
    show('Nouveau time-lock', `
      <section class="card prose tl-intro">
        ${timelineSvg()}
        <p>Un <strong>time-lock</strong> place des fonds dans un contrat qui les bloque jusqu’à une date.
          Avant cette date, <strong>personne ne peut les dépenser, pas même vous</strong>. Après, vous seul pouvez les
          récupérer, avec la clé de votre wallet.</p>
      </section>
      <form class="card form" data-form autocomplete="off" novalidate>
        <label class="field">
          <span>Montant à verrouiller (${unit()})</span>
          <input name="amount" inputmode="decimal" placeholder="0" value="${escapeHtml(d.amount)}" required />
          <small class="muted">Disponible : ${formatKas(ctx().balance)} ${unit()}</small>
          <small class="field-error" data-err-amount hidden></small>
        </label>
        <div class="field">
          <span>Déblocage</span>
          <div class="chips" data-presets>
            ${PRESETS.map((p) => `<button type="button" class="chip ${p.id === d.preset ? 'on' : ''}" data-preset="${p.id}">${p.label}${p.hint ? `<small>${p.hint}</small>` : ''}</button>`).join('')}
          </div>
          <input type="datetime-local" name="date" value="${toLocalInput(d.unlockAt)}" step="60" />
          <small class="muted" data-rel></small>
          <small class="field-error" data-err-date hidden></small>
        </div>
        <div class="inline-error" data-err hidden></div>
        <button class="btn btn-primary btn-block" type="submit">Vérifier le time-lock</button>
      </form>`);
    const fm = body.querySelector('[data-form]');
    const rel = body.querySelector('[data-rel]');
    const updateRel = () => {
      const t = fromLocalInput(fm.date.value);
      rel.textContent = t ? `S’ouvre ${relative(t - now)} · ${longDate(t)}` : '';
    };
    updateRel();
    body.querySelectorAll('[data-preset]').forEach((b) => b.addEventListener('click', () => {
      const p = PRESETS.find((x) => x.id === b.dataset.preset);
      fm.date.value = toLocalInput(roundUp(now + p.ms));
      body.querySelectorAll('[data-preset]').forEach((x) => x.classList.toggle('on', x === b));
      updateRel();
    }));
    fm.date.addEventListener('input', () => {
      body.querySelectorAll('[data-preset]').forEach((x) => x.classList.remove('on'));
      updateRel();
    });
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      body.querySelectorAll('.field-error, [data-err]').forEach((x) => { x.hidden = true; });
      const preset = body.querySelector('[data-preset].on')?.dataset.preset ?? null;
      const unlockAt = fromLocalInput(fm.date.value);
      draft = { amount: fm.amount.value, preset, unlockAt: unlockAt ?? d.unlockAt };
      const fail = (sel, msg) => { const x = body.querySelector(sel); x.hidden = false; x.textContent = msg; };
      try { parseKasAmount(fm.amount.value); } catch (ex) { fail('[data-err-amount]', ex.message); return; }
      if (!unlockAt) { fail('[data-err-date]', 'Choisissez une date de déblocage.'); return; }
      if (unlockAt <= now + 60_000) { fail('[data-err-date]', 'La date doit être au moins une minute dans le futur.'); return; }
      if (unlockAt > now + 10 * 365 * 86_400_000) { fail('[data-err-date]', 'Date trop lointaine (10 ans maximum).'); return; }
      const btn = fm.querySelector('button[type="submit"]');
      busy = true; btn.disabled = true; btn.textContent = 'Compilation du contrat…';
      try {
        const c = ctx();
        const built = await buildTimeLock(c.wallet, c.networkId, unlockAt);
        btn.textContent = 'Estimation…';
        const tiers = await getFeeTiers(connection.rpc);
        const tier = tiers.find((t) => t.id === 'normal') ?? tiers[0];
        const plan = await prepareSend({
          connection, book: c.book, to: built.address, amount: fm.amount.value, max: false, feeRate: tier.feeRate, networkId: c.networkId, genesis: true,
        });
        busy = false;
        renderCreateReview({ plan, built, unlockAt, now });
      } catch (ex) {
        busy = false; btn.disabled = false; btn.textContent = 'Vérifier le time-lock';
        const target = ex instanceof SendError && ex.code === 'amount' ? '[data-err-amount]' : '[data-err]';
        fail(target, ex?.message || String(ex));
      }
    });
  }

  // --- Création : récapitulatif + confirmation --------------------------------
  function renderCreateReview({ plan, built, unlockAt, now }, message) {
    const u = unit();
    const lock = { address: built.address, unlockAt, ownerPubkey: built.ownerPubkey, amount: String(plan.received), version: built.version, createdAt: Date.now() };
    show('Confirmer le time-lock', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">Fonds verrouillés</span>
          <strong>${formatKas(plan.received)} <em>${u}</em></strong>
        </div>
        ${timelineSvg(longDate(unlockAt))}
        <ul class="rules">
          <li><strong>Jusqu’au ${escapeHtml(longDate(unlockAt))}</strong> (${relative(unlockAt - now)}) : aucune dépense possible, par personne.</li>
          <li><strong>Ensuite</strong> : seule la clé de votre adresse de réception n° 0 peut débloquer les fonds.</li>
          <li>Irréversible : il est impossible d’avancer la date ou d’annuler le verrou.</li>
        </ul>
        <dl class="summary">
          <dt>Frais réseau</dt><dd>${formatKas(plan.fees)} ${u}</dd>
          <dt>Total débité</dt><dd><strong>${formatKas(plan.debited)} ${u}</strong></dd>
          <dt>Solde disponible après</dt><dd>${formatKas(plan.remaining)} ${u}</dd>
          <dt>Adresse du contrat</dt><dd class="mono small" title="${escapeHtml(built.address)}">${escapeHtml(shortAddr(built.address))}</dd>
          <dt>Réseau</dt><dd>${escapeHtml(plan.networkId)}</dd>
          ${genesisRow(plan)}
        </dl>
        ${GENESIS_HINT}
        <details class="source"><summary>Voir le contrat Silverscript</summary><pre class="mono small">${escapeHtml(TIMELOCK_SOURCE)}</pre></details>
      </section>
      <section class="card prose">
        <strong>Sauvegarde du time-lock</strong>
        <p class="muted small">L’adresse du contrat dépend de la date exacte. Si ce navigateur est effacé, votre phrase de
          récupération <strong>et</strong> ce fichier sont nécessaires pour retrouver ces fonds. Il ne contient aucun secret.</p>
        <button type="button" class="btn btn-ghost btn-sm" data-dl>Télécharger la sauvegarde (.json)</button>
      </section>
      <form class="card form" data-form autocomplete="off">
        <label class="checks single"><input type="checkbox" name="ack" required />
          <span>J’ai compris que ces fonds seront bloqués jusqu’au ${escapeHtml(longDate(unlockAt))}, sans exception.</span></label>
        <label class="field">
          <span>Mot de passe du wallet</span>
          <input type="password" name="pw" autocomplete="current-password" required />
        </label>
        <div class="inline-error" data-err ${message ? '' : 'hidden'}>${message ? escapeHtml(message) : ''}</div>
        <button class="btn btn-primary btn-block" type="submit" disabled>Signer et verrouiller</button>
      </form>`, () => renderCreate());
    const fm = body.querySelector('[data-form]');
    const btn = fm.querySelector('button[type="submit"]');
    fm.ack.addEventListener('change', () => { btn.disabled = !fm.ack.checked; });
    prepareBackup(lock, plan.networkId);
    body.querySelector('[data-dl]').addEventListener('click', () => download(lock, plan.networkId));
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy || !fm.ack.checked) return;
      const pw = fm.pw.value;
      fm.pw.value = '';
      if (!pw) return;
      busy = true; btn.disabled = true; btn.textContent = 'Signature et diffusion…';
      const c = ctx();
      // Enregistré AVANT la diffusion : si la page se ferme ensuite, le time-lock reste retrouvable.
      saveLock(c.address, c.networkId, { ...lock, status: 'pending' });
      try {
        const res = await executeSend({ connection, book: c.book, plan, password: pw });
        saveLock(c.address, c.networkId, { ...lock, status: 'funded', fundTxId: res.finalTxId, covenantId: res.covenantId ?? undefined });
        busy = false;
        onChanged?.({ sent: res, plan });
        renderCreateDone(lock, res);
      } catch (ex) {
        busy = false;
        if (!(ex?.txids?.length)) {
          // Rien n'a été diffusé : on retire l'entrée provisoire.
          removeLock(c.address, c.networkId, lock.address);
        }
        if (ex instanceof WrongPasswordError) {
          btn.disabled = false; btn.textContent = 'Signer et verrouiller';
          const err = body.querySelector('[data-err]');
          err.hidden = false; err.textContent = 'Mot de passe incorrect. Rien n’a été signé.';
          fm.pw.focus();
          return;
        }
        if (ex instanceof SendError && ex.code === 'changed') { draft = null; renderCreate(); return; }
        renderCreateReview({ plan, built, unlockAt, now }, ex?.message || String(ex));
      }
    });
  }

  function renderCreateDone(lock, res) {
    show('Time-lock créé', `
      <section class="card prose done">
        <div class="done-icon">🔒</div>
        <strong>${formatKas(BigInt(lock.amount))} ${unit()} verrouillés</strong>
        <p class="muted">Jusqu’au ${escapeHtml(longDate(lock.unlockAt))}. Le contrat apparaît dans la section Covenants.</p>
        <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.finalTxId)}</div></div>
        ${doneRow(res)}
        <button class="btn btn-primary btn-block" data-close>Terminé</button>
      </section>`, close);
    body.querySelector('[data-close]').addEventListener('click', close);
  }

  // --- Fiche d'un time-lock ----------------------------------------------------
  async function renderDetail(lock) {
    show('Time-lock', '<section class="card prose"><p class="muted">Lecture du contrat…</p></section>', close);
    const c = ctx();
    let funds = null;
    let utxos = null;
    let now = null;
    let error = null;
    try {
      if (!connection.isReady) throw new Error('Aucun nœud connecté.');
      const { entries } = await connection.rpc.getUtxosByAddresses([lock.address]);
      utxos = entries;
      funds = entries.reduce((s, e) => s + BigInt(e.amount), 0n);
      now = await networkTime(connection.rpc);
    } catch (ex) { error = ex?.message || String(ex); }
    const u = unit();
    const open = now != null && now > lock.unlockAt;
    const empty = funds === 0n;
    show('Time-lock', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">${empty ? 'Contrat vide' : open ? 'Déblocable' : 'Verrouillé'}</span>
          <strong>${funds == null ? '—' : formatKas(funds)} <em>${u}</em></strong>
          ${!open && now != null ? `<span class="countdown" data-countdown>${relative(lock.unlockAt - now)}</span>` : ''}
        </div>
        ${timelineSvg(longDate(lock.unlockAt), open)}
        <dl class="summary">
          <dt>Déblocage</dt><dd>${escapeHtml(longDate(lock.unlockAt))}</dd>
          <dt>Heure du réseau</dt><dd>${now == null ? '—' : escapeHtml(longDate(now))}</dd>
          <dt>Propriétaire</dt><dd>Adresse de réception n° 0</dd>
          <dt>Adresse du contrat</dt><dd class="mono small" title="${escapeHtml(lock.address)}">${escapeHtml(shortAddr(lock.address))}</dd>
          ${covenantIdRows(lock, utxos)}
          ${lock.fundTxId ? `<dt>Création</dt><dd class="mono small">${escapeHtml(lock.fundTxId.slice(0, 16))}…</dd>` : ''}
          ${lock.unlockTxId ? `<dt>Déblocage</dt><dd class="mono small">${escapeHtml(lock.unlockTxId.slice(0, 16))}…</dd>` : ''}
        </dl>
        ${error ? `<div class="inline-error">${escapeHtml(error)}</div>` : ''}
        <details class="source"><summary>Voir le contrat Silverscript</summary><pre class="mono small">${escapeHtml(sourceOf(lock))}</pre></details>
        <div class="btn-row">
          <button class="btn btn-ghost btn-sm" data-dl>Sauvegarde (.json)</button>
          <button class="btn btn-ghost btn-sm" data-copy>Copier l’adresse</button>
        </div>
      </section>
      ${!empty && funds != null ? `<section class="card form">
        ${open
          ? `<p class="muted small">L’échéance est passée : vous pouvez récupérer les fonds sur votre adresse de réception actuelle.</p>
             <button class="btn btn-primary btn-block" data-unlock>Débloquer vers mon wallet</button>`
          : `<button class="btn btn-primary btn-block" disabled>Débloquer (disponible après l’échéance)</button>`}
      </section>` : ''}`, close);
    prepareBackup(lock, c.networkId);
    body.querySelector('[data-dl]').addEventListener('click', () => download(lock, c.networkId));
    body.querySelector('[data-copy]').addEventListener('click', async (e) => {
      try { await navigator.clipboard.writeText(lock.address); e.target.textContent = 'Copiée ✓'; } catch { e.target.textContent = 'Échec'; }
    });
    body.querySelector('[data-unlock]')?.addEventListener('click', () => startUnlock(lock));
    if (!open && now != null) {
      const startedAt = Date.now();
      timer = setInterval(() => {
        const left = lock.unlockAt - (now + (Date.now() - startedAt));
        const cd = body.querySelector('[data-countdown]');
        if (cd) cd.textContent = relative(left);
        if (left < -15_000) renderDetail(lock); // le temps médian du réseau a un léger retard
      }, 1000);
    }
  }

  async function startUnlock(lock, message) {
    const c = ctx();
    const btn = body.querySelector('[data-unlock]');
    if (btn) { btn.disabled = true; btn.textContent = 'Préparation…'; }
    let plan;
    try {
      const tiers = await getFeeTiers(connection.rpc);
      const tier = tiers.find((t) => t.id === 'normal') ?? tiers[0];
      plan = await prepareUnlock({ connection, wallet: c.wallet, lock, destination: c.book.currentReceive.address, feeRate: tier.feeRate, networkId: c.networkId });
    } catch (ex) {
      if (btn) { btn.disabled = false; btn.textContent = 'Débloquer vers mon wallet'; }
      const box = document.createElement('div');
      box.className = 'inline-error';
      box.textContent = ex?.message || String(ex);
      btn?.after(box);
      return;
    }
    renderUnlockReview(plan, message);
  }

  function renderUnlockReview(plan, message) {
    const u = unit();
    show('Débloquer', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">Vous recevez</span>
          <strong>${formatKas(plan.received)} <em>${u}</em></strong>
        </div>
        <div class="field"><span class="muted">Vers (votre adresse de réception n° ${ctx().book.currentReceive.index})</span>
          <div class="address mono small">${escapeHtml(plan.destination)}</div></div>
        <dl class="summary">
          <dt>Montant verrouillé</dt><dd>${formatKas(plan.total)} ${u}</dd>
          <dt>Frais réseau</dt><dd>${formatKas(plan.fee)} ${u}</dd>
          <dt>Contrat</dt><dd class="mono small">${escapeHtml(shortAddr(plan.lock.address))}</dd>
        </dl>
        <p class="hint">La transaction est signée avec la clé de votre adresse de réception n° 0, propriétaire du contrat.</p>
      </section>
      <form class="card form" data-form autocomplete="off">
        <label class="field"><span>Mot de passe du wallet</span>
          <input type="password" name="pw" autocomplete="current-password" required /></label>
        <div class="inline-error" data-err ${message ? '' : 'hidden'}>${message ? escapeHtml(message) : ''}</div>
        <button class="btn btn-primary btn-block" type="submit">Signer et débloquer</button>
      </form>`, () => renderDetail(plan.lock));
    const fm = body.querySelector('[data-form]');
    fm.pw.focus();
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      const pw = fm.pw.value;
      fm.pw.value = '';
      if (!pw) return;
      const btn = fm.querySelector('button');
      busy = true; btn.disabled = true; btn.textContent = 'Signature et diffusion…';
      const c = ctx();
      try {
        const res = await executeUnlock({ connection, wallet: c.wallet, book: c.book, plan, password: pw });
        busy = false;
        const lock = { ...plan.lock, status: 'unlocked', unlockTxId: res.txid };
        saveLock(c.address, c.networkId, lock);
        onChanged?.({ unlocked: res });
        show('Fonds débloqués', `
          <section class="card prose done">
            <div class="done-icon">🔓</div>
            <strong>${formatKas(plan.received)} ${unit()} débloqués</strong>
            <p class="muted">Transaction acceptée par le nœud. Le solde se met à jour dès son inclusion.</p>
            <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.txid)}</div></div>
            <button class="btn btn-primary btn-block" data-close>Terminé</button>
          </section>`, close);
        body.querySelector('[data-close]').addEventListener('click', close);
      } catch (ex) {
        busy = false;
        if (ex instanceof WrongPasswordError) { renderUnlockReview(plan, 'Mot de passe incorrect. Rien n’a été signé.'); return; }
        renderUnlockReview(plan, ex?.message || String(ex));
      }
    });
  }

  return {
    openCreate() {
      if (!el.hidden) return;
      draft = null;
      el.hidden = false;
      renderCreate();
    },
    openDetail(lock) {
      if (!el.hidden) return;
      el.hidden = false;
      renderDetail(lock);
    },
  };

  async function safeNetworkTime() {
    try { return await networkTime(connection.rpc); } catch { return Date.now(); }
  }
}

/** Ligne de temps : aujourd'hui → verrou → échéance. */
function timelineSvg(label = 'échéance', open = false) {
  return `
    <div class="tl-line ${open ? 'open' : ''}" aria-hidden="true">
      <span class="tl-dot">Aujourd’hui</span>
      <span class="tl-bar"><span class="tl-lock">${open ? '🔓' : '🔒'}</span></span>
      <span class="tl-dot end">${escapeHtml(label)}</span>
    </div>`;
}

// Sauvegarde préparée dès l'affichage (recompilation vérifiée + ABI), prête au moment du clic.
const prepared = new Map();
function prepareBackup(lock, networkId) {
  const key = `${networkId}|${lock.address}`;
  if (!prepared.has(key)) {
    const p = backupJson(lock, networkId);
    p.catch(() => prepared.delete(key));
    prepared.set(key, p);
  }
  return prepared.get(key);
}

async function download(lock, networkId) {
  let text;
  try { text = await prepareBackup(lock, networkId); } catch (err) { alert(`Sauvegarde impossible : ${err?.message || err}`); return; }
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `kcovenants-timelock-${new Date(lock.unlockAt).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const roundUp = (t) => Math.ceil(t / 60_000) * 60_000;

function toLocalInput(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fromLocalInput(v) {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

export function longDate(t) {
  return new Date(t).toLocaleString('fr-FR', { dateStyle: 'long', timeStyle: 'short' });
}

export function relative(ms) {
  if (ms <= 0) return 'maintenant';
  const s = Math.round(ms / 1000);
  if (s < 60) return `dans ${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `dans ${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `dans ${h} h`;
  const d = Math.round(h / 24);
  if (d < 60) return `dans ${d} jours`;
  const mo = Math.round(d / 30);
  if (mo < 24) return `dans ${mo} mois`;
  return `dans ${Math.round(d / 365)} ans`;
}

function shortAddr(a) {
  const [p, b] = a.split(':');
  return `${p}:${b.slice(0, 8)}…${b.slice(-8)}`;
}
