// Interface de la limite de dépense : création (plafond, période, clé de récupération → récapitulatif + mot de passe),
// fiche (disponible sur la période, prochaine période), retrait plafonné vers n'importe quelle adresse,
// récupération (wallet de récupération) et import d'une sauvegarde.
import { prepareSend, executeSend, getFeeTiers, parseKasAmount, validateRecipient, SendError } from '../wallet/send.js';
import { WrongPasswordError } from '../wallet/vault-crypto.js';
import { formatKas, unitFor } from '../wallet/balance.js';
import {
  LIMIT_SOURCE, MIN_AMOUNT, buildLimit, newLimitParams, limitRecord, limitState, roleOf, planWithdraw, planRecover,
  executeWithWallet, backupJson, importBackup,
} from '../covenants/limit.js';
import { daaToMs } from '../covenants/vault.js';
import { saveLimit, removeLimit } from '../covenants/registry.js';
import { relative } from './timelock.js';
import { durationText, shortAddr } from './vault.js';
import { escapeHtml } from './status.js';

const PERIODS = [
  { id: '10m', label: '10 min', ms: 10 * 60_000, hint: 'pour tester' },
  { id: '1d', label: 'Jour', ms: 86_400_000 },
  { id: '7d', label: 'Semaine', ms: 7 * 86_400_000 },
  { id: '30d', label: '30 jours', ms: 30 * 86_400_000 },
];

const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';

export function periodText(daa) {
  const p = PERIODS.find((x) => Math.abs(daaToMs(daa) - x.ms) < 1000);
  return p ? (p.id === '1d' ? 'jour' : p.id === '7d' ? 'semaine' : durationText(p.ms)) : durationText(daaToMs(daa));
}

export function createLimitUI(root, { connection, getContext, onChanged }) {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Limite de dépense');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-back aria-label="Retour">${BACK}</button>
        <h1 data-title>Limite de dépense</h1>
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
  const fail = (sel, msg) => { const x = body.querySelector(sel); if (x) { x.hidden = false; x.textContent = msg; } };
  const feeRate = async () => {
    const tiers = await getFeeTiers(connection.rpc);
    return (tiers.find((t) => t.id === 'normal') ?? tiers[0]).feeRate;
  };

  // --- Création -------------------------------------------------------------------
  let draft = null;

  function renderCreate() {
    const d = draft ?? { amount: '', max: '', recovery: '', period: '1d' };
    const prefix = ctx().networkId.startsWith('testnet') ? 'kaspatest:' : 'kaspa:';
    show('Nouvelle limite de dépense', `
      <section class="card prose tl-intro">
        ${flowHtml()}
        <p>Une <strong>limite de dépense</strong> plafonne ce qui peut sortir par période, même avec la clé de ce wallet.
          Si elle est volée, le voleur ne peut prendre que le plafond d’une période. Une <strong>clé de récupération</strong>,
          gardée dans un autre wallet, peut tout rapatrier à tout moment.</p>
      </section>
      <form class="card form" data-form autocomplete="off" novalidate>
        <label class="field">
          <span>Montant à placer sous limite (${unit()})</span>
          <input name="amount" inputmode="decimal" placeholder="0" value="${escapeHtml(d.amount)}" required />
          <small class="muted">Disponible : ${formatKas(ctx().balance)} ${unit()}</small>
          <small class="field-error" data-err-amount hidden></small>
        </label>
        <label class="field">
          <span>Plafond par période (${unit()})</span>
          <input name="max" inputmode="decimal" placeholder="0" value="${escapeHtml(d.max)}" required />
          <small class="muted">Montant maximum qui peut sortir par période, frais compris (0,2 minimum).</small>
          <small class="field-error" data-err-max hidden></small>
        </label>
        <div class="field">
          <span>Période</span>
          <div class="chips" data-periods>
            ${PERIODS.map((x) => `<button type="button" class="chip ${x.id === d.period ? 'on' : ''}" data-period="${x.id}">${x.label}${x.hint ? `<small>${x.hint}</small>` : ''}</button>`).join('')}
          </div>
          <small class="muted">Un retrait au plus par période. Une période non utilisée ne se cumule pas avec la suivante.</small>
        </div>
        <label class="field">
          <span>Clé de récupération : adresse d’un autre wallet</span>
          <input name="recovery" spellcheck="false" placeholder="${prefix}…" value="${escapeHtml(d.recovery)}" required />
          <small class="muted">L’<strong>adresse de réception n° 0</strong> d’un autre wallet kCovenants, gardé à part. Lui seul peut
            sortir les fonds sans plafond.</small>
          <small class="field-error" data-err-recovery hidden></small>
        </label>
        <div class="inline-error" data-err hidden></div>
        <button class="btn btn-primary btn-block" type="submit">Vérifier la limite</button>
      </form>
      <section class="card prose">
        <p class="muted small">Ce wallet est la clé de récupération d’une limite ?</p>
        <button type="button" class="btn btn-ghost btn-sm" data-import>Importer une sauvegarde de limite</button>
      </section>`);
    const fm = body.querySelector('[data-form]');
    body.querySelector('[data-import]').addEventListener('click', () => renderImport(renderCreate));
    body.querySelectorAll('[data-period]').forEach((b) => b.addEventListener('click', () => {
      body.querySelectorAll('[data-period]').forEach((x) => x.classList.toggle('on', x === b));
    }));
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      body.querySelectorAll('.field-error, [data-err]').forEach((x) => { x.hidden = true; });
      const period = body.querySelector('[data-period].on')?.dataset.period ?? '1d';
      draft = { amount: fm.amount.value, max: fm.max.value, recovery: fm.recovery.value.trim(), period };
      let amount;
      let max;
      try { amount = parseKasAmount(fm.amount.value); } catch (ex) { fail('[data-err-amount]', ex.message); return; }
      try { max = parseKasAmount(fm.max.value); } catch (ex) { fail('[data-err-max]', ex.message); return; }
      if (max < MIN_AMOUNT) { fail('[data-err-max]', 'Le plafond doit être d’au moins 0,2 KAS.'); return; }
      if (max >= amount) { fail('[data-err-max]', 'Le plafond doit être inférieur au montant placé, sinon la limite ne protège rien.'); return; }
      if (amount - max > 0n && amount - max < MIN_AMOUNT) { fail('[data-err-amount]', 'Placez au moins 0,2 KAS de plus que le plafond.'); return; }
      if (!draft.recovery) { fail('[data-err-recovery]', 'Indiquez l’adresse du wallet de récupération.'); return; }
      const c = ctx();
      if (c.book.lookup(draft.recovery)) {
        fail('[data-err-recovery]', 'Cette adresse appartient à CE wallet : une même phrase protégerait les deux clés. Utilisez un autre wallet.');
        return;
      }
      const btn = fm.querySelector('button[type="submit"]');
      busy = true; btn.disabled = true; btn.textContent = 'Compilation du contrat…';
      try {
        const periodMs = PERIODS.find((x) => x.id === period).ms;
        const params = await newLimitParams(c.wallet, { recoveryAddress: draft.recovery, maxKas: fm.max.value, periodMs }, c.networkId);
        const built = await buildLimit(params, c.networkId);
        btn.textContent = 'Estimation…';
        const plan = await prepareSend({
          connection, book: c.book, to: built.address, amount: fm.amount.value, max: false, feeRate: await feeRate(), networkId: c.networkId,
        });
        busy = false;
        renderCreateReview({ plan, params, built });
      } catch (ex) {
        busy = false; btn.disabled = false; btn.textContent = 'Vérifier la limite';
        const code = ex instanceof SendError ? ex.code : null;
        fail(code === 'amount' ? '[data-err-amount]' : code === 'max' ? '[data-err-max]' : code === 'recovery' ? '[data-err-recovery]' : '[data-err]', ex?.message || String(ex));
      }
    });
  }

  function renderCreateReview({ plan, params, built }, message) {
    const u = unit();
    const limit = limitRecord(params, built, { role: 'owner', recoveryAddress: draft.recovery, amount: String(plan.received) });
    const per = periodText(params.periodDaa);
    const maxTxt = `${formatKas(BigInt(params.maxPerPeriod))} ${u}`;
    show('Confirmer la limite', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">Placés sous limite</span>
          <strong>${formatKas(plan.received)} <em>${u}</em></strong>
        </div>
        ${flowHtml(maxTxt, per)}
        <ul class="rules">
          <li><strong>Dépense</strong> : avec ce wallet, au plus <strong>${escapeHtml(maxTxt)} par ${escapeHtml(per)}</strong>, frais compris,
            vers l’adresse de votre choix. Le reste revient automatiquement sous limite.</li>
          <li>Le premier retrait sera possible <strong>${escapeHtml(durationText(daaToMs(params.periodDaa)))} après le dépôt</strong>, puis
            ${escapeHtml(durationText(daaToMs(params.periodDaa)))} après chaque retrait. Une période non utilisée ne se cumule pas.</li>
          <li><strong>Récupération</strong> : le wallet de récupération peut, à tout moment, sortir tous les fonds sans plafond.</li>
          <li>Si la clé de ce wallet est volée, le voleur ne peut prendre que le plafond : récupérez le reste depuis le wallet de récupération.</li>
        </ul>
        <dl class="summary">
          <dt>Plafond</dt><dd>${escapeHtml(maxTxt)} par ${escapeHtml(per)} (${params.periodDaa.toLocaleString('fr-FR')} DAA)</dd>
          <dt>Clé de récupération</dt><dd class="mono small" title="${escapeHtml(draft.recovery)}">${escapeHtml(shortAddr(draft.recovery))}</dd>
          <dt>Frais réseau</dt><dd>${formatKas(plan.fees)} ${u}</dd>
          <dt>Total débité</dt><dd><strong>${formatKas(plan.debited)} ${u}</strong></dd>
          <dt>Solde disponible après</dt><dd>${formatKas(plan.remaining)} ${u}</dd>
          <dt>Adresse du contrat</dt><dd class="mono small" title="${escapeHtml(built.address)}">${escapeHtml(shortAddr(built.address))}</dd>
          <dt>Réseau</dt><dd>${escapeHtml(plan.networkId)}</dd>
        </dl>
        <details class="source"><summary>Voir le contrat Silverscript</summary><pre class="mono small">${escapeHtml(LIMIT_SOURCE)}</pre></details>
      </section>
      <section class="card prose">
        <strong>Sauvegarde de la limite</strong>
        <p class="muted small">Indispensable : <strong>importez ce fichier dans le wallet de récupération</strong> (« + Limite »
          → « Importer une sauvegarde »), sinon il ne pourra pas récupérer les fonds. Gardez-en une copie. Elle ne contient aucun secret.</p>
        <button type="button" class="btn btn-ghost btn-sm" data-dl>Télécharger la sauvegarde (.json)</button>
      </section>
      <form class="card form" data-form autocomplete="off">
        <label class="checks single"><input type="checkbox" name="ack" required />
          <span>J’ai compris : ce wallet ne pourra dépenser que ${escapeHtml(maxTxt)} par ${escapeHtml(per)} sur ces fonds, et le wallet
            de récupération pourra les déplacer à tout moment.</span></label>
        <label class="field">
          <span>Mot de passe du wallet</span>
          <input type="password" name="pw" autocomplete="current-password" required />
        </label>
        <div class="inline-error" data-err ${message ? '' : 'hidden'}>${message ? escapeHtml(message) : ''}</div>
        <button class="btn btn-primary btn-block" type="submit" disabled>Signer et placer sous limite</button>
      </form>`, () => renderCreate());
    const fm = body.querySelector('[data-form]');
    const btn = fm.querySelector('button[type="submit"]');
    fm.ack.addEventListener('change', () => { btn.disabled = !fm.ack.checked; });
    body.querySelector('[data-dl]').addEventListener('click', () => download(limit, plan.networkId));
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy || !fm.ack.checked) return;
      const pw = fm.pw.value;
      fm.pw.value = '';
      if (!pw) return;
      busy = true; btn.disabled = true; btn.textContent = 'Signature et diffusion…';
      const c = ctx();
      saveLimit(c.address, c.networkId, { ...limit, status: 'pending' });
      try {
        const res = await executeSend({ connection, book: c.book, plan, password: pw });
        saveLimit(c.address, c.networkId, { ...limit, status: 'funded', fundTxId: res.finalTxId });
        busy = false;
        onChanged?.({ sent: res, plan });
        show('Limite créée', `
          <section class="card prose done">
            <div class="done-icon">🧮</div>
            <strong>${formatKas(plan.received)} ${u} sous limite</strong>
            <p class="muted">Dernière étape : importez la sauvegarde dans le <strong>wallet de récupération</strong>.</p>
            <button class="btn btn-ghost btn-block" data-dl>Télécharger la sauvegarde (.json)</button>
            <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.finalTxId)}</div></div>
            <button class="btn btn-primary btn-block" data-close>Terminé</button>
          </section>`, close);
        body.querySelector('[data-dl]').addEventListener('click', () => download(limit, c.networkId));
        body.querySelector('[data-close]').addEventListener('click', close);
      } catch (ex) {
        busy = false;
        if (!(ex?.txids?.length)) removeLimit(c.address, c.networkId, limit.address);
        if (ex instanceof WrongPasswordError) {
          btn.disabled = false; btn.textContent = 'Signer et placer sous limite';
          fail('[data-err]', 'Mot de passe incorrect. Rien n’a été signé.');
          fm.pw.focus();
          return;
        }
        if (ex instanceof SendError && ex.code === 'changed') { renderCreate(); return; }
        renderCreateReview({ plan, params, built }, ex?.message || String(ex));
      }
    });
  }

  // --- Import -----------------------------------------------------------------------
  function renderImport(onBack = close, message) {
    show('Importer une limite', `
      <section class="card prose">
        <p>Choisissez le fichier <span class="mono small">kcovenants-limite-….json</span> exporté à la création. L’app recompile le contrat
          et vérifie son adresse avant de l’ajouter.</p>
        <p class="muted small">Ce wallet doit être le propriétaire ou la clé de récupération (adresse de réception n° 0).</p>
      </section>
      <form class="card form" data-form>
        <label class="field"><span>Fichier de sauvegarde</span><input type="file" name="file" accept="application/json,.json" /></label>
        <label class="field"><span>…ou collez son contenu</span><textarea name="text" rows="4" spellcheck="false" class="mono small"></textarea></label>
        <div class="inline-error" data-err ${message ? '' : 'hidden'}>${message ? escapeHtml(message) : ''}</div>
        <button class="btn btn-primary btn-block" type="submit">Vérifier et importer</button>
      </form>`, onBack);
    const fm = body.querySelector('[data-form]');
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      const btn = fm.querySelector('button');
      busy = true; btn.disabled = true; btn.textContent = 'Vérification…';
      try {
        const text = fm.file.files?.[0] ? await fm.file.files[0].text() : fm.text.value;
        if (!text.trim()) throw new SendError('Choisissez un fichier ou collez son contenu.');
        const c = ctx();
        const limit = await importBackup(text, c.networkId);
        const role = await roleOf(c.wallet, limit);
        if (!role) throw new SendError('Ce wallet n’est ni le propriétaire ni la clé de récupération de cette limite. Import refusé.');
        saveLimit(c.address, c.networkId, { ...limit, role, status: 'funded' });
        busy = false;
        onChanged?.({});
        renderDetail({ ...limit, role });
      } catch (ex) {
        busy = false;
        renderImport(onBack, ex?.message || String(ex));
      }
    });
  }

  // --- Fiche ------------------------------------------------------------------------
  async function renderDetail(limit) {
    show('Limite de dépense', '<section class="card prose"><p class="muted">Lecture de la limite…</p></section>', close);
    const c = ctx();
    let st = null;
    let role = null;
    let error = null;
    try {
      role = await roleOf(c.wallet, limit);
      if (!connection.isReady) throw new Error('Aucun nœud connecté.');
      st = await limitState(connection.rpc, limit);
    } catch (ex) { error = ex?.message || String(ex); }
    const u = unit();
    const per = periodText(limit.periodDaa);
    const maxTxt = `${formatKas(BigInt(limit.maxPerPeriod))} ${u}`;
    const empty = st && st.total === 0n;
    const waitMs = st ? daaToMs(st.nextInDaa) : 0;

    let actions = '';
    if (st && !empty) {
      if (role === 'owner') {
        actions = st.ready
          ? `<form class="card form" data-wform autocomplete="off" novalidate>
              <strong>Dépenser (au plus ${formatKas(st.allowance)} ${u})</strong>
              <label class="field"><span>Montant, frais compris (${u})</span>
                <input name="amount" inputmode="decimal" placeholder="0" required />
                <button type="button" class="btn btn-ghost btn-sm" data-maxbtn>Maximum</button>
                <small class="field-error" data-err-amount hidden></small></label>
              <label class="field"><span>Destinataire</span>
                <input name="to" spellcheck="false" value="${escapeHtml(c.book.currentReceive.address)}" required />
                <small class="muted">Par défaut, votre propre adresse de réception.</small>
                <small class="field-error" data-err-to hidden></small></label>
              <div class="inline-error" data-err hidden></div>
              <button class="btn btn-primary btn-block" type="submit">Vérifier le retrait</button>
            </form>`
          : `<section class="card form"><button class="btn btn-primary btn-block" disabled>Prochain retrait ${escapeHtml(relative(waitMs))}</button>
              <p class="hint">Un retrait au plus par ${escapeHtml(per)}.</p></section>`;
      } else if (role === 'recovery') {
        actions = `<section class="card form">
          <button class="btn btn-danger btn-block" data-op="recover">Récupérer tous les fonds vers ce wallet</button>
          <p class="hint">Avec la clé de récupération, sans plafond, à tout moment.</p>
        </section>`;
      }
    }

    show('Limite de dépense', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">${empty ? 'Limite vide' : 'Sous limite'}</span>
          <strong>${st ? formatKas(st.total) : '—'} <em>${u}</em></strong>
        </div>
        ${flowHtml(maxTxt, per)}
        <dl class="summary">
          <dt>Ce wallet</dt><dd>${role === 'owner' ? 'Propriétaire' : role === 'recovery' ? 'Clé de récupération' : '—'}</dd>
          <dt>Plafond</dt><dd>${escapeHtml(maxTxt)} par ${escapeHtml(per)}</dd>
          <dt>Disponible maintenant</dt><dd>${st ? `${formatKas(st.allowance)} ${u}` : '—'}</dd>
          ${st && !st.ready && !empty ? `<dt>Prochain retrait</dt><dd>${escapeHtml(relative(waitMs))}</dd>` : ''}
          ${st && st.entries.length > 1 ? `<dt>Dépôts séparés</dt><dd>${st.entries.length} (chacun a son propre plafond)</dd>` : ''}
          <dt>Adresse du contrat</dt><dd class="mono small" title="${escapeHtml(limit.address)}">${escapeHtml(shortAddr(limit.address))}</dd>
          ${limit.recoveryAddress ? `<dt>Récupération</dt><dd class="mono small" title="${escapeHtml(limit.recoveryAddress)}">${escapeHtml(shortAddr(limit.recoveryAddress))}</dd>` : ''}
          ${limit.lastTxId ? `<dt>Dernière opération</dt><dd class="mono small">${escapeHtml(limit.lastTxId.slice(0, 16))}…</dd>` : ''}
        </dl>
        ${error ? `<div class="inline-error">${escapeHtml(error)}</div>` : ''}
        <details class="source"><summary>Voir le contrat Silverscript</summary><pre class="mono small">${escapeHtml(LIMIT_SOURCE)}</pre></details>
        <div class="btn-row">
          <button class="btn btn-ghost btn-sm" data-dl>Sauvegarde (.json)</button>
        </div>
      </section>
      ${actions}`, close);
    body.querySelector('[data-dl]').addEventListener('click', () => download(limit, c.networkId));
    body.querySelector('[data-op="recover"]')?.addEventListener('click', (e) => startRecover(limit, e.target));
    const wf = body.querySelector('[data-wform]');
    if (wf) {
      wf.querySelector('[data-maxbtn]').addEventListener('click', () => { wf.amount.value = formatKas(st.allowance).replace(/\s/g, ''); });
      wf.addEventListener('submit', (e) => { e.preventDefault(); startWithdraw(limit, wf); });
    }
    if (st && !st.ready && !empty) {
      const startedAt = Date.now();
      timer = setInterval(() => { if (waitMs - (Date.now() - startedAt) < -5_000) renderDetail(limit); }, 5000);
    }
  }

  async function startWithdraw(limit, wf) {
    if (busy) return;
    wf.querySelectorAll('.field-error, [data-err]').forEach((x) => { x.hidden = true; });
    const c = ctx();
    const btn = wf.querySelector('button[type="submit"]');
    let amount;
    let to;
    try { amount = parseKasAmount(wf.amount.value); } catch (ex) { fail('[data-err-amount]', ex.message); return; }
    try { to = await validateRecipient(wf.to.value, c.networkId); } catch (ex) { fail('[data-err-to]', ex.message); return; }
    if (to === limit.address) { fail('[data-err-to]', 'Choisissez une autre adresse que celle du contrat.'); return; }
    busy = true; btn.disabled = true; btn.textContent = 'Préparation…';
    try {
      const plan = await planWithdraw({ connection, limit, networkId: c.networkId, feeRate: await feeRate(), amount, destination: to });
      busy = false;
      renderOpReview(plan, 'owner');
    } catch (ex) {
      busy = false; btn.disabled = false; btn.textContent = 'Vérifier le retrait';
      fail(ex instanceof SendError && ex.code === 'amount' ? '[data-err-amount]' : '[data-err]', ex?.message || String(ex));
    }
  }

  async function startRecover(limit, btn) {
    const c = ctx();
    btn.disabled = true; const label = btn.textContent; btn.textContent = 'Préparation…';
    try {
      const plan = await planRecover({ connection, limit, networkId: c.networkId, feeRate: await feeRate(), destination: c.book.currentReceive.address });
      renderOpReview(plan, 'recovery');
    } catch (ex) {
      btn.disabled = false; btn.textContent = label;
      const box = document.createElement('div');
      box.className = 'inline-error';
      box.textContent = ex?.message || String(ex);
      btn.after(box);
    }
  }

  function renderOpReview(plan, role, message) {
    const u = unit();
    const c = ctx();
    const mine = c.book.lookup(plan.destination);
    const w = plan.op === 'withdraw';
    show(w ? 'Confirmer le retrait' : 'Récupérer les fonds', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">${w ? 'Le destinataire reçoit' : 'Vous récupérez'}</span>
          <strong>${formatKas(plan.received)} <em>${u}</em></strong>
        </div>
        <div class="field"><span class="muted">${w ? (mine ? 'Vers votre propre adresse' : 'Vers') : `Vers votre adresse de réception n° ${c.book.currentReceive.index} (wallet de récupération)`}</span>
          <div class="address mono small">${escapeHtml(plan.destination)}</div></div>
        <dl class="summary">
          ${w ? `<dt>Sortie du contrat</dt><dd>${formatKas(plan.amount)} ${u}</dd>
                 <dt>Frais réseau (compris)</dt><dd>${formatKas(plan.fee)} ${u}</dd>
                 <dt>Reste sous limite</dt><dd>${formatKas(plan.rest)} ${u}</dd>`
            : `<dt>Montant concerné</dt><dd>${formatKas(plan.total)} ${u}</dd>
               <dt>Frais réseau</dt><dd>${formatKas(plan.fee)} ${u}</dd>`}
          <dt>Contrat</dt><dd class="mono small">${escapeHtml(shortAddr(plan.limit.address))}</dd>
        </dl>
        <p class="hint">${w ? `Prochain retrait possible ${escapeHtml(durationText(daaToMs(plan.limit.periodDaa)))} après celui-ci (le reste forme un nouveau dépôt).`
          : 'Tous les fonds de la limite quittent le contrat vers ce wallet.'}</p>
        ${plan.skipped ? `<p class="inline-warn">${plan.skipped} dépôt(s) au-delà de 40 par transaction ne sont pas inclus : relancez l’opération ensuite.</p>` : ''}
        <p class="hint">Signature avec la clé de votre adresse de réception n° 0 (${role === 'recovery' ? 'clé de récupération' : 'propriétaire'}).</p>
      </section>
      <form class="card form" data-form autocomplete="off">
        <label class="field"><span>Mot de passe du wallet</span>
          <input type="password" name="pw" autocomplete="current-password" required /></label>
        <div class="inline-error" data-err ${message ? '' : 'hidden'}>${message ? escapeHtml(message) : ''}</div>
        <button class="btn ${w ? 'btn-primary' : 'btn-danger'} btn-block" type="submit">${w ? 'Signer et envoyer' : 'Signer et récupérer'}</button>
      </form>`, () => renderDetail(plan.limit));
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
      const cc = ctx();
      try {
        const res = await executeWithWallet({ connection, plan, wallet: cc.wallet, book: cc.book, password: pw, role });
        busy = false;
        saveLimit(cc.address, cc.networkId, { ...plan.limit, lastTxId: res.txid, lastOp: plan.op });
        onChanged?.({ limitOp: plan.op, txid: res.txid, plan });
        show('Opération envoyée', `
          <section class="card prose done">
            <div class="done-icon">✅</div>
            <strong>${w ? 'Retrait envoyé' : 'Fonds récupérés'}</strong>
            <p class="muted">${w ? `${formatKas(plan.received)} ${u} envoyés.` : 'Le solde se met à jour dès l’inclusion de la transaction.'}</p>
            <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.txid)}</div></div>
            <button class="btn btn-primary btn-block" data-close>Terminé</button>
          </section>`, close);
        body.querySelector('[data-close]').addEventListener('click', close);
      } catch (ex) {
        busy = false;
        if (ex instanceof WrongPasswordError) { renderOpReview(plan, role, 'Mot de passe incorrect. Rien n’a été signé.'); return; }
        if (ex instanceof SendError && ex.code === 'changed') { renderDetail(plan.limit); return; }
        renderOpReview(plan, role, ex?.message || String(ex));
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
    openDetail(limit) {
      if (!el.hidden) return;
      el.hidden = false;
      renderDetail(limit);
    },
  };
}

function flowHtml(max = 'plafond', per = 'période') {
  return `
    <div class="vault-flow" aria-hidden="true">
      <span class="vf-step">🧮<small>Sous limite</small></span>
      <span class="vf-arrow"></span>
      <span class="vf-step">📤<small>${escapeHtml(max)}<br>par ${escapeHtml(per)}</small></span>
      <span class="vf-arrow"></span>
      <span class="vf-step">🔁<small>Le reste<br>reste protégé</small></span>
      <span class="vf-recover">🛟 La clé de récupération peut tout rapatrier à tout moment</span>
    </div>`;
}

function download(limit, networkId) {
  const blob = new Blob([backupJson(limit, networkId)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `kcovenants-limite-${limit.address.split(':')[1].slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
