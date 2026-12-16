// Interface du dead man switch : création (période d'inactivité, bénéficiaire → récapitulatif + mot de passe),
// fiche (échéance, signe de vie, retrait), réclamation (wallet du bénéficiaire) et import d'une sauvegarde.
import { prepareSend, executeSend, getFeeTiers, parseKasAmount, validateRecipient, SendError } from '../wallet/send.ts';
import { WrongPasswordError } from '../wallet/vault-crypto.ts';
import { formatKas, unitFor } from '../wallet/balance.ts';
import {
  DEADMAN_SOURCE, sourceOf, buildDeadman, newDeadmanParams, deadmanRecord, deadmanState, roleOf, planCheckin, planWithdraw, planClaim,
  executeWithWallet, backupJson, importBackup,
} from '../covenants/deadman.ts';
import { daaToMs } from '../covenants/vault.ts';
import { saveDeadman, removeDeadman } from '../covenants/registry.ts';
import { relative } from './timelock.ts';
import { shortAddr } from './vault.ts';
import { covenantIdRows, genesisRow, doneRow, GENESIS_HINT } from './covenant-id.ts';
import { escapeHtml } from './status.ts';
import { backupActionsHtml, bindBackupActions } from './backup-file.ts';

const DAY = 86_400_000;
const PERIODS = [
  { id: '10m', label: '10 min', ms: 10 * 60_000, hint: 'pour tester' },
  { id: '3mo', label: '3 mois', ms: 90 * DAY },
  { id: '6mo', label: '6 mois', ms: 182 * DAY },
  { id: '1y', label: '1 an', ms: 365 * DAY },
];

const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';

/** Durée lisible d'une période d'inactivité (score DAA). */
export function inactivityText(daa) {
  const ms = daaToMs(daa);
  const p = PERIODS.find((x) => Math.abs(ms - x.ms) < 1000);
  if (p) return p.label;
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h`;
  const d = Math.round(h / 24);
  return d < 60 ? `${d} jours` : `${Math.round(d / 30)} mois`;
}

/** Texte d'état court, partagé avec la liste des covenants. */
export function deadmanStatusText(st, role) {
  if (st.total === 0n) return 'Vide';
  if (role === 'heir') {
    return st.claimable.length ? 'Réclamable maintenant' : `Réclamable ${relative(daaToMs(st.remainingDaa))} sans signe de vie`;
  }
  return st.remainingDaa <= 0 ? 'Échéance dépassée : signe de vie urgent' : `Signe de vie avant ${relative(daaToMs(st.remainingDaa)).replace(/^dans /, '')}`;
}

export function createDeadmanUI(root, { connection, getContext, onChanged }) {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Dead man switch');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-back aria-label="Retour">${BACK}</button>
        <h1 data-title>Dead man switch</h1>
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
    const d = draft ?? { amount: '', heir: '', period: '6mo' };
    const prefix = ctx().networkId.startsWith('testnet') ? 'kaspatest:' : 'kaspa:';
    show('Nouveau dead man switch', `
      <section class="card prose tl-intro">
        ${flowHtml()}
        <p>Un <strong>dead man switch</strong> transmet des fonds à un <strong>bénéficiaire</strong> si vous ne donnez plus
          signe de vie pendant une période choisie. Tant que vous êtes là, vous gardez le contrôle total : vous dépensez
          librement et un simple <strong>« Je suis toujours là »</strong> repousse l’échéance.</p>
      </section>
      <form class="card form" data-form autocomplete="off" novalidate>
        <label class="field">
          <span>Montant à placer (${unit()})</span>
          <input name="amount" inputmode="decimal" placeholder="0" value="${escapeHtml(d.amount)}" required />
          <small class="muted">Disponible : ${formatKas(ctx().balance)} ${unit()}</small>
          <small class="field-error" data-err-amount hidden></small>
        </label>
        <div class="field">
          <span>Période d’inactivité</span>
          <div class="chips" data-periods>
            ${PERIODS.map((x) => `<button type="button" class="chip ${x.id === d.period ? 'on' : ''}" data-period="${x.id}">${x.label}${x.hint ? `<small>${x.hint}</small>` : ''}</button>`).join('')}
          </div>
          <small class="muted">Sans signe de vie de votre part pendant cette durée, le bénéficiaire peut réclamer les fonds.
            Mesurée en score DAA (≈ 10 par seconde) : la durée réelle peut varier légèrement.</small>
        </div>
        <label class="field">
          <span>Bénéficiaire : adresse d’un autre wallet</span>
          <input name="heir" spellcheck="false" placeholder="${prefix}…" value="${escapeHtml(d.heir)}" required />
          <small class="muted">L’<strong>adresse de réception n° 0</strong> du wallet kCovenants du bénéficiaire. Il devra importer
            la sauvegarde du contrat pour pouvoir réclamer.</small>
          <small class="field-error" data-err-heir hidden></small>
        </label>
        <div class="inline-error" data-err hidden></div>
        <button class="btn btn-primary btn-block" type="submit">Vérifier le dead man switch</button>
      </form>
      <section class="card prose">
        <p class="muted small">Ce wallet est le bénéficiaire d’un dead man switch ?</p>
        <button type="button" class="btn btn-ghost btn-sm" data-import>Importer une sauvegarde</button>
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
      const period = body.querySelector('[data-period].on')?.dataset.period ?? '6mo';
      draft = { amount: fm.amount.value, heir: fm.heir.value.trim(), period };
      try { parseKasAmount(fm.amount.value); } catch (ex) { fail('[data-err-amount]', ex.message); return; }
      if (!draft.heir) { fail('[data-err-heir]', 'Indiquez l’adresse du wallet du bénéficiaire.'); return; }
      const c = ctx();
      if (c.book.lookup(draft.heir)) {
        fail('[data-err-heir]', 'Cette adresse appartient à CE wallet : le bénéficiaire doit avoir son propre wallet.');
        return;
      }
      const btn = fm.querySelector('button[type="submit"]');
      busy = true; btn.disabled = true; btn.textContent = 'Compilation du contrat…';
      try {
        const periodMs = PERIODS.find((x) => x.id === period).ms;
        const params = await newDeadmanParams(c.wallet, { heirAddress: draft.heir, periodMs }, c.networkId);
        const built = await buildDeadman(params, c.networkId);
        btn.textContent = 'Estimation…';
        const plan = await prepareSend({
          connection, book: c.book, to: built.address, amount: fm.amount.value, max: false, feeRate: await feeRate(), networkId: c.networkId, genesis: true,
        });
        busy = false;
        renderCreateReview({ plan, params, built });
      } catch (ex) {
        busy = false; btn.disabled = false; btn.textContent = 'Vérifier le dead man switch';
        const code = ex instanceof SendError ? ex.code : null;
        fail(code === 'amount' ? '[data-err-amount]' : code === 'heir' || code === 'recovery' ? '[data-err-heir]' : '[data-err]', ex?.message || String(ex));
      }
    });
  }

  function renderCreateReview({ plan, params, built }, message) {
    const u = unit();
    const dm = deadmanRecord(params, built, { role: 'owner', heirAddress: draft.heir, amount: String(plan.received) });
    const per = inactivityText(params.inactivityDaa);
    show('Confirmer le dead man switch', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">Placés sous dead man switch</span>
          <strong>${formatKas(plan.received)} <em>${u}</em></strong>
        </div>
        ${flowHtml(per)}
        <ul class="rules">
          <li><strong>Vous</strong> (ce wallet) : à tout moment, vous dépensez ces fonds vers l’adresse de votre choix.</li>
          <li><strong>Signe de vie</strong> : « Je suis toujours là » renvoie les fonds au contrat et repousse l’échéance de
            <strong>${escapeHtml(per)}</strong>. Un retrait partiel compte aussi pour le montant qui reste.</li>
          <li><strong>Bénéficiaire</strong> : sans signe de vie pendant ${escapeHtml(per)}, il peut réclamer les fonds, vers
            l’adresse de son choix. Tant que vous n’avez pas tout retiré, vous pouvez encore agir avant lui.</li>
          <li>Chaque dépôt a sa propre échéance : un dépôt ajouté plus tard n’est réclamable que ${escapeHtml(per)} après ce dépôt.</li>
          <li>Ouvrez l’app et donnez signe de vie régulièrement : <strong>personne ne vous préviendra</strong> de l’échéance.</li>
        </ul>
        <dl class="summary">
          <dt>Inactivité</dt><dd>${escapeHtml(per)} (${params.inactivityDaa.toLocaleString('fr-FR')} DAA)</dd>
          <dt>Bénéficiaire</dt><dd class="mono small" title="${escapeHtml(draft.heir)}">${escapeHtml(shortAddr(draft.heir))}</dd>
          <dt>Frais réseau</dt><dd>${formatKas(plan.fees)} ${u}</dd>
          <dt>Total débité</dt><dd><strong>${formatKas(plan.debited)} ${u}</strong></dd>
          <dt>Solde disponible après</dt><dd>${formatKas(plan.remaining)} ${u}</dd>
          <dt>Adresse du contrat</dt><dd class="mono small" title="${escapeHtml(built.address)}">${escapeHtml(shortAddr(built.address))}</dd>
          <dt>Réseau</dt><dd>${escapeHtml(plan.networkId)}</dd>
          ${genesisRow(plan)}
        </dl>
        ${GENESIS_HINT}
        <details class="source"><summary>Voir le contrat Silverscript</summary><pre class="mono small">${escapeHtml(DEADMAN_SOURCE)}</pre></details>
      </section>
      <section class="card prose">
        <strong>Sauvegarde du dead man switch</strong>
        <p class="muted small">Indispensable : <strong>transmettez ce fichier au bénéficiaire</strong>, qui l’importe dans son wallet
          (« + Dead man switch » → « Importer une sauvegarde »). Sans lui, il ne pourra pas réclamer les fonds. Gardez-en une copie.
          Il ne contient aucun secret.</p>
        ${backupActionsHtml({ compact: true })}
      </section>
      <form class="card form" data-form autocomplete="off">
        <label class="checks single"><input type="checkbox" name="ack" required />
          <span>J’ai compris : si je ne donne aucun signe de vie pendant ${escapeHtml(per)}, le bénéficiaire pourra prendre ces fonds.</span></label>
        <label class="field">
          <span>Mot de passe du wallet</span>
          <input type="password" name="pw" autocomplete="current-password" required />
        </label>
        <div class="inline-error" data-err ${message ? '' : 'hidden'}>${message ? escapeHtml(message) : ''}</div>
        <button class="btn btn-primary btn-block" type="submit" disabled>Signer et créer</button>
      </form>`, () => renderCreate());
    const fm = body.querySelector('[data-form]');
    const btn = fm.querySelector('button[type="submit"]');
    fm.ack.addEventListener('change', () => { btn.disabled = !fm.ack.checked; });
    bindBackup(body, dm, plan.networkId);
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy || !fm.ack.checked) return;
      const pw = fm.pw.value;
      fm.pw.value = '';
      if (!pw) return;
      busy = true; btn.disabled = true; btn.textContent = 'Signature et diffusion…';
      const c = ctx();
      saveDeadman(c.address, c.networkId, { ...dm, status: 'pending' });
      try {
        const res = await executeSend({ connection, book: c.book, plan, password: pw });
        saveDeadman(c.address, c.networkId, { ...dm, status: 'funded', fundTxId: res.finalTxId, covenantId: res.covenantId ?? undefined });
        busy = false;
        onChanged?.({ sent: res, plan });
        show('Dead man switch créé', `
          <section class="card prose done">
            <div class="done-icon">⏳</div>
            <strong>${formatKas(plan.received)} ${u} sous dead man switch</strong>
            <p class="muted">Dernière étape : transmettez la sauvegarde au <strong>bénéficiaire</strong>.</p>
            ${backupActionsHtml()}
            <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.finalTxId)}</div></div>
        ${doneRow(res)}
            <button class="btn btn-primary btn-block" data-close>Terminé</button>
          </section>`, close);
        bindBackup(body, dm, c.networkId);
        body.querySelector('[data-close]').addEventListener('click', close);
      } catch (ex) {
        busy = false;
        if (!(ex?.txids?.length)) removeDeadman(c.address, c.networkId, dm.address);
        if (ex instanceof WrongPasswordError) {
          btn.disabled = false; btn.textContent = 'Signer et créer';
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
    show('Importer un dead man switch', `
      <section class="card prose">
        <p>Choisissez le fichier <span class="mono small">kcovenants-deadman-….json</span> reçu du propriétaire. L’app recompile le contrat
          et vérifie son adresse avant de l’ajouter.</p>
        <p class="muted small">Ce wallet doit être le propriétaire ou le bénéficiaire (adresse de réception n° 0).</p>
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
        const dm = await importBackup(text, c.networkId);
        const role = await roleOf(c.wallet, dm);
        if (!role) throw new SendError('Ce wallet n’est ni le propriétaire ni le bénéficiaire de ce dead man switch. Import refusé.');
        saveDeadman(c.address, c.networkId, { ...dm, role, status: 'funded' });
        busy = false;
        onChanged?.({});
        renderDetail({ ...dm, role });
      } catch (ex) {
        busy = false;
        renderImport(onBack, ex?.message || String(ex));
      }
    });
  }

  // --- Fiche ------------------------------------------------------------------------
  async function renderDetail(dm) {
    show('Dead man switch', '<section class="card prose"><p class="muted">Lecture du contrat…</p></section>', close);
    const c = ctx();
    let st = null;
    let role = null;
    let error = null;
    try {
      role = await roleOf(c.wallet, dm);
      if (!connection.isReady) throw new Error('Aucun nœud connecté.');
      st = await deadmanState(connection.rpc, dm);
    } catch (ex) { error = ex?.message || String(ex); }
    const u = unit();
    const per = inactivityText(dm.inactivityDaa);
    const empty = st && st.total === 0n;
    const waitMs = st ? daaToMs(st.remainingDaa) : 0;
    const overdue = st && !empty && st.remainingDaa <= 0;

    let banner = '';
    let actions = '';
    if (st && !empty) {
      if (role === 'owner') {
        banner = overdue
          ? `<p class="inline-error">Échéance dépassée : le bénéficiaire peut réclamer ${formatKas(st.claimableTotal)} ${u} dès maintenant.
              Donnez signe de vie tout de suite pour garder le contrôle.</p>`
          : st.warn ? `<p class="inline-warn">Échéance proche : donnez signe de vie ${escapeHtml(relative(waitMs).replace(/^dans/, 'dans les'))}.</p>` : '';
        actions = `
          <section class="card form">
            <button class="btn btn-primary btn-block" data-op="checkin">✋ Je suis toujours là</button>
            <p class="hint">Renvoie les fonds au contrat (frais réseau seulement) : l’échéance repart à ${escapeHtml(per)}.</p>
          </section>
          <form class="card form" data-wform autocomplete="off" novalidate>
            <strong>Retirer des fonds</strong>
            <label class="field"><span>Montant reçu (${u}), frais en plus</span>
              <input name="amount" inputmode="decimal" placeholder="0" required />
              <button type="button" class="btn btn-ghost btn-sm" data-maxbtn>Tout retirer</button>
              <small class="field-error" data-err-amount hidden></small></label>
            <label class="field"><span>Destinataire</span>
              <input name="to" spellcheck="false" value="${escapeHtml(c.book.currentReceive.address)}" required />
              <small class="muted">Par défaut, votre propre adresse de réception.</small>
              <small class="field-error" data-err-to hidden></small></label>
            <div class="inline-error" data-err hidden></div>
            <button class="btn btn-ghost btn-block" type="submit">Vérifier le retrait</button>
          </form>`;
      } else if (role === 'heir') {
        actions = st.claimable.length
          ? `<section class="card form">
              <button class="btn btn-danger btn-block" data-op="claim">Réclamer ${formatKas(st.claimableTotal)} ${u} vers ce wallet</button>
              <p class="hint">Le propriétaire n’a donné aucun signe de vie depuis ${escapeHtml(per)}.</p>
            </section>`
          : `<section class="card form"><button class="btn btn-primary btn-block" disabled>Réclamable ${escapeHtml(relative(waitMs))}</button>
              <p class="hint">Si le propriétaire ne donne aucun signe de vie d’ici là. Chaque signe de vie repousse l’échéance de ${escapeHtml(per)}.</p></section>`;
      }
    }

    show('Dead man switch', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">${empty ? 'Contrat vide' : 'Sous dead man switch'}</span>
          <strong>${st ? formatKas(st.total) : '—'} <em>${u}</em></strong>
        </div>
        ${flowHtml(per)}
        ${banner}
        <dl class="summary">
          <dt>Ce wallet</dt><dd>${role === 'owner' ? 'Propriétaire' : role === 'heir' ? 'Bénéficiaire' : '—'}</dd>
          <dt>Inactivité</dt><dd>${escapeHtml(per)}</dd>
          ${st && !empty ? `<dt>Échéance</dt><dd>${overdue ? '<strong>dépassée</strong>' : escapeHtml(relative(waitMs))}</dd>` : ''}
          ${st && st.claimableTotal > 0n && role !== 'heir' ? `<dt>Réclamable</dt><dd>${formatKas(st.claimableTotal)} ${u}</dd>` : ''}
          ${st && st.entries.length > 1 ? `<dt>Dépôts séparés</dt><dd>${st.entries.length} (chacun a sa propre échéance)</dd>` : ''}
          <dt>Adresse du contrat</dt><dd class="mono small" title="${escapeHtml(dm.address)}">${escapeHtml(shortAddr(dm.address))}</dd>
          ${covenantIdRows(dm, st?.entries ?? null)}
          ${dm.heirAddress ? `<dt>Bénéficiaire</dt><dd class="mono small" title="${escapeHtml(dm.heirAddress)}">${escapeHtml(shortAddr(dm.heirAddress))}</dd>` : ''}
          ${dm.lastTxId ? `<dt>Dernière opération</dt><dd class="mono small">${escapeHtml(dm.lastTxId.slice(0, 16))}…</dd>` : ''}
        </dl>
        ${error ? `<div class="inline-error">${escapeHtml(error)}</div>` : ''}
        <details class="source"><summary>Voir le contrat Silverscript</summary><pre class="mono small">${escapeHtml(sourceOf(dm))}</pre></details>
        <strong class="small">Sauvegarde (.json)</strong>
        ${backupActionsHtml({ compact: true })}
      </section>
      ${actions}`, close);
    bindBackup(body, dm, c.networkId);
    body.querySelector('[data-op="checkin"]')?.addEventListener('click', (e) => startOp(dm, e.target, 'checkin'));
    body.querySelector('[data-op="claim"]')?.addEventListener('click', (e) => startOp(dm, e.target, 'claim'));
    const wf = body.querySelector('[data-wform]');
    if (wf) {
      wf.querySelector('[data-maxbtn]').addEventListener('click', () => { wf.amount.value = 'max'; wf.amount.dataset.max = '1'; });
      wf.amount.addEventListener('input', () => { delete wf.amount.dataset.max; });
      wf.addEventListener('submit', (e) => { e.preventDefault(); startWithdraw(dm, wf); });
    }
    // Rafraîchit la fiche quand l'échéance (du bénéficiaire) arrive.
    if (st && !empty && role === 'heir' && !st.claimable.length) {
      const startedAt = Date.now();
      timer = setInterval(() => { if (waitMs - (Date.now() - startedAt) < -5_000) renderDetail(dm); }, 5000);
    }
  }

  async function startWithdraw(dm, wf) {
    if (busy) return;
    wf.querySelectorAll('.field-error, [data-err]').forEach((x) => { x.hidden = true; });
    const c = ctx();
    const btn = wf.querySelector('button[type="submit"]');
    const max = wf.amount.dataset.max === '1';
    let amount = 0n;
    let to;
    if (!max) { try { amount = parseKasAmount(wf.amount.value); } catch (ex) { fail('[data-err-amount]', ex.message); return; } }
    try { to = await validateRecipient(wf.to.value, c.networkId); } catch (ex) { fail('[data-err-to]', ex.message); return; }
    if (to === dm.address) { fail('[data-err-to]', 'Pour renvoyer les fonds au contrat, utilisez « Je suis toujours là ».'); return; }
    busy = true; btn.disabled = true; btn.textContent = 'Préparation…';
    try {
      const plan = await planWithdraw({ connection, dm, networkId: c.networkId, feeRate: await feeRate(), amount, max, destination: to });
      busy = false;
      renderOpReview(plan, 'owner');
    } catch (ex) {
      busy = false; btn.disabled = false; btn.textContent = 'Vérifier le retrait';
      fail(ex instanceof SendError && ex.code === 'amount' ? '[data-err-amount]' : '[data-err]', ex?.message || String(ex));
    }
  }

  async function startOp(dm, btn, op) {
    if (busy) return;
    const c = ctx();
    btn.disabled = true; const label = btn.textContent; btn.textContent = 'Préparation…';
    try {
      const args = { connection, dm, networkId: c.networkId, feeRate: await feeRate() };
      const plan = op === 'claim' ? await planClaim({ ...args, destination: c.book.currentReceive.address }) : await planCheckin(args);
      renderOpReview(plan, op === 'claim' ? 'heir' : 'owner');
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
    const per = inactivityText(plan.dm.inactivityDaa);
    const mine = c.book.lookup(plan.destination);
    const T = {
      checkin: { title: 'Signe de vie', head: 'Reste sous dead man switch', btn: 'Signer et confirmer', cls: 'btn-primary' },
      withdraw: { title: 'Confirmer le retrait', head: 'Le destinataire reçoit', btn: 'Signer et envoyer', cls: 'btn-primary' },
      claim: { title: 'Réclamer les fonds', head: 'Vous recevez', btn: 'Signer et réclamer', cls: 'btn-danger' },
    }[plan.op];
    const dest = plan.op === 'checkin' ? 'Vers le contrat lui-même'
      : plan.op === 'claim' ? `Vers votre adresse de réception n° ${c.book.currentReceive.index}` : mine ? 'Vers votre propre adresse' : 'Vers';
    const hint = plan.op === 'checkin' ? `Après inclusion, l’échéance repart à ${escapeHtml(per)}.`
      : plan.op === 'claim' ? (plan.notYet > 0n ? `${formatKas(plan.notYet)} ${u} déposés plus récemment ne sont pas encore réclamables.` : 'Tous les fonds du contrat vous reviennent.')
        : plan.change > 0n ? `${formatKas(plan.change)} ${u} reviennent au contrat (échéance de ${escapeHtml(per)} pour ce montant).` : 'Les fonds sélectionnés quittent le contrat.';
    show(T.title, `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">${T.head}</span>
          <strong>${formatKas(plan.amount)} <em>${u}</em></strong>
        </div>
        <div class="field"><span class="muted">${dest}</span>
          <div class="address mono small">${escapeHtml(plan.destination)}</div></div>
        <dl class="summary">
          <dt>Montant concerné</dt><dd>${formatKas(plan.total)} ${u}</dd>
          <dt>Frais réseau</dt><dd>${formatKas(plan.fee)} ${u}</dd>
          ${plan.change > 0n ? `<dt>Rendu au contrat</dt><dd>${formatKas(plan.change)} ${u}</dd>` : ''}
          <dt>Contrat</dt><dd class="mono small">${escapeHtml(shortAddr(plan.dm.address))}</dd>
        </dl>
        <p class="hint">${hint}</p>
        ${plan.skipped ? `<p class="inline-warn">${plan.skipped} dépôt(s) au-delà de 40 par transaction ne sont pas inclus : relancez l’opération ensuite.</p>` : ''}
        <p class="hint">Signature avec la clé de votre adresse de réception n° 0 (${role === 'heir' ? 'bénéficiaire' : 'propriétaire'}).</p>
      </section>
      <form class="card form" data-form autocomplete="off">
        <label class="field"><span>Mot de passe du wallet</span>
          <input type="password" name="pw" autocomplete="current-password" required /></label>
        <div class="inline-error" data-err ${message ? '' : 'hidden'}>${message ? escapeHtml(message) : ''}</div>
        <button class="btn ${T.cls} btn-block" type="submit">${T.btn}</button>
      </form>`, () => renderDetail(plan.dm));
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
        saveDeadman(cc.address, cc.networkId, { ...plan.dm, lastTxId: res.txid, lastOp: plan.op, ...(plan.op === 'checkin' ? { lastCheckin: Date.now() } : {}) });
        onChanged?.({ deadmanOp: plan.op, txid: res.txid, plan });
        const done = { checkin: 'Signe de vie enregistré', withdraw: 'Retrait envoyé', claim: 'Fonds réclamés' }[plan.op];
        show('Opération envoyée', `
          <section class="card prose done">
            <div class="done-icon">✅</div>
            <strong>${done}</strong>
            <p class="muted">${plan.op === 'checkin' ? `Prochaine échéance dans ${escapeHtml(per)} environ.` : 'Le solde se met à jour dès l’inclusion de la transaction.'}</p>
            <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.txid)}</div></div>
            <button class="btn btn-primary btn-block" data-close>Terminé</button>
          </section>`, close);
        body.querySelector('[data-close]').addEventListener('click', close);
      } catch (ex) {
        busy = false;
        if (ex instanceof WrongPasswordError) { renderOpReview(plan, role, 'Mot de passe incorrect. Rien n’a été signé.'); return; }
        if (ex instanceof SendError && ex.code === 'changed') { renderDetail(plan.dm); return; }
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
    openDetail(dm) {
      if (!el.hidden) return;
      el.hidden = false;
      renderDetail(dm);
    },
  };
}

function flowHtml(per = 'période') {
  return `
    <div class="vault-flow" aria-hidden="true">
      <span class="vf-step">⏳<small>Sous contrat</small></span>
      <span class="vf-arrow"></span>
      <span class="vf-step">✋<small>Signe de vie<br>= échéance repoussée</small></span>
      <span class="vf-arrow"></span>
      <span class="vf-step">🎁<small>${escapeHtml(per)} sans signe<br>→ bénéficiaire</small></span>
      <span class="vf-recover">👤 Vous gardez le contrôle total tant que vous êtes là</span>
    </div>`;
}

function backupFilename(dm) {
  return `kcovenants-deadman-${dm.address.split(':')[1].slice(0, 10)}.json`;
}

function bindBackup(root, dm, networkId) {
  bindBackupActions(root, { json: () => backupJson(dm, networkId), filename: backupFilename(dm), label: 'dead man switch' });
}
