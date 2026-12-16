// Écran « Envoyer » : saisie → récapitulatif + mot de passe → résultat.
import { prepareSend, executeSend, getFeeTiers, SendError } from '../wallet/send.js';
import { WrongPasswordError } from '../wallet/vault-crypto.ts';
import { formatKas, unitFor } from '../wallet/balance.js';
import { escapeHtml } from './status.js';

export function createSendScreen(root, { connection, onSent }) {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Envoyer');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-back aria-label="Retour">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
        </button>
        <h1 data-title>Envoyer</h1>
        <span class="spacer"></span>
      </header>
      <div class="step-body" data-body></div>
    </div>
  `;
  root.appendChild(el);
  const body = el.querySelector('[data-body]');
  const title = el.querySelector('[data-title]');

  let ctx = null;   // { book, networkId, balance }
  let form = null;  // dernière saisie, conservée pour revenir en arrière
  let plan = null;
  let tiers = [];
  let step = 'form';
  let busy = false;

  const unit = () => unitFor(ctx.networkId);
  const close = () => { if (busy) return; el.hidden = true; plan = null; body.innerHTML = ''; };

  el.querySelector('[data-back]').addEventListener('click', () => {
    if (busy) return;
    if (step === 'review') renderForm(); else close();
  });

  // --- Saisie ---------------------------------------------------------------
  function renderForm(message) {
    step = 'form';
    plan = null;
    title.textContent = 'Envoyer';
    const f = form || { to: '', amount: '', max: false, tier: 'normal' };
    body.innerHTML = `
      <form class="card form" data-form autocomplete="off" novalidate>
        <div class="avail">Disponible : <strong>${formatKas(ctx.balance)} ${unit()}</strong></div>
        <label class="field">
          <span>Adresse du destinataire</span>
          <textarea name="to" rows="2" spellcheck="false" autocapitalize="off" placeholder="${unit() === 'TKAS' ? 'kaspatest:' : 'kaspa:'}…">${escapeHtml(f.to)}</textarea>
          <small class="field-error" data-err-to hidden></small>
        </label>
        <label class="field">
          <span>Montant (${unit()})</span>
          <div class="amount-row">
            <input name="amount" type="text" inputmode="decimal" placeholder="0" value="${escapeHtml(f.max ? '' : f.amount)}" ${f.max ? 'disabled' : ''} />
            <button type="button" class="btn btn-ghost btn-sm" data-max aria-pressed="${f.max}">Max</button>
          </div>
          <small class="hint" data-max-hint ${f.max ? '' : 'hidden'}>Tout le solde est envoyé ; les frais sont déduits du montant reçu.</small>
          <small class="field-error" data-err-amount hidden></small>
        </label>
        <div class="field">
          <span>Frais</span>
          <div class="segmented fee-tiers" data-tiers role="radiogroup"><small class="hint">Chargement des frais…</small></div>
        </div>
        <div class="inline-error" data-err hidden></div>
        <button class="btn btn-primary btn-block" type="submit">Vérifier l’envoi</button>
      </form>
    `;
    const fm = body.querySelector('[data-form]');
    const err = body.querySelector('[data-err]');
    const maxBtn = body.querySelector('[data-max]');
    let max = f.max;

    if (message) { err.hidden = false; err.textContent = message; }

    maxBtn.addEventListener('click', () => {
      max = !max;
      maxBtn.setAttribute('aria-pressed', String(max));
      fm.amount.disabled = max;
      if (max) fm.amount.value = '';
      body.querySelector('[data-max-hint]').hidden = !max;
    });

    renderTiers(f.tier);

    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      const tierId = fm.querySelector('input[name="tier"]:checked')?.value;
      const tier = tiers.find((t) => t.id === tierId);
      form = { to: fm.to.value.trim(), amount: fm.amount.value, max, tier: tierId };
      body.querySelectorAll('.field-error').forEach((x) => { x.hidden = true; });
      err.hidden = true;
      if (!tier) { err.hidden = false; err.textContent = 'Frais indisponibles : vérifiez la connexion au nœud.'; return; }

      const btn = fm.querySelector('button[type="submit"]');
      busy = true;
      btn.disabled = true;
      btn.textContent = 'Estimation…';
      try {
        plan = await prepareSend({
          connection, book: ctx.book, to: form.to, amount: form.amount, max,
          feeRate: tier.feeRate, networkId: ctx.networkId,
        });
        plan.tier = tier;
        busy = false;
        renderReview();
      } catch (ex) {
        busy = false;
        btn.disabled = false;
        btn.textContent = 'Vérifier l’envoi';
        const target = ex instanceof SendError && ex.code ? body.querySelector(`[data-err-${ex.code}]`) : null;
        (target || err).hidden = false;
        (target || err).textContent = ex?.message || String(ex);
      }
    });
  }

  async function renderTiers(selected) {
    const box = body.querySelector('[data-tiers]');
    try {
      if (!connection.isReady) throw new Error('offline');
      tiers = await getFeeTiers(connection.rpc);
    } catch {
      tiers = [];
      if (box.isConnected) box.innerHTML = '<small class="field-error">Frais indisponibles : aucun nœud connecté.</small>';
      return;
    }
    if (!box.isConnected) return;
    box.style.gridTemplateColumns = `repeat(${tiers.length}, 1fr)`;
    const sel = tiers.some((t) => t.id === selected) ? selected : 'normal';
    box.innerHTML = tiers.map((t) => `
      <label><input type="radio" name="tier" value="${t.id}" ${t.id === sel ? 'checked' : ''} />
        <span>${t.label}<small>${formatSeconds(t.seconds)}</small></span></label>`).join('');
  }

  // --- Récapitulatif + mot de passe ------------------------------------------
  function renderReview(message) {
    step = 'review';
    title.textContent = 'Confirmer l’envoi';
    const u = unit();
    body.innerHTML = `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">Le destinataire reçoit</span>
          <strong>${formatKas(plan.received)} <em>${u}</em></strong>
        </div>
        <div class="field">
          <span class="muted">À</span>
          <div class="address mono">${highlightAddress(plan.to)}</div>
        </div>
        ${plan.toSelf ? '<div class="inline-warn">Vous envoyez à une adresse de votre propre wallet.</div>' : ''}
        <dl class="summary">
          <dt>Frais réseau</dt><dd>${formatKas(plan.fees)} ${u} · ${escapeHtml(plan.tier.label)}</dd>
          <dt>Total débité</dt><dd><strong>${formatKas(plan.debited)} ${u}</strong></dd>
          <dt>Solde après envoi</dt><dd>${formatKas(plan.remaining)} ${u}</dd>
          <dt>Réseau</dt><dd>${escapeHtml(plan.networkId)}</dd>
          <dt>Depuis</dt><dd>${plan.inputAddressCount > 1 ? `${plan.inputAddressCount} adresses du wallet` : '1 adresse du wallet'}</dd>
          <dt>Rendu de monnaie</dt><dd class="mono small" title="${escapeHtml(plan.change.address)}">Rendu n° ${plan.change.index} · ${escapeHtml(shortAddr(plan.change.address))}</dd>
          ${plan.txCount > 1 ? `<dt>Transactions</dt><dd>${plan.txCount} (regroupement de ${plan.utxoCount} UTXO)</dd>` : ''}
        </dl>
        <p class="hint">Une transaction diffusée ne peut pas être annulée. Vérifiez l’adresse caractère par caractère.</p>
      </section>
      <form class="card form" data-form autocomplete="off">
        <label class="field">
          <span>Mot de passe du wallet</span>
          <input type="password" name="pw" autocomplete="current-password" required />
        </label>
        <div class="inline-error" data-err ${message ? '' : 'hidden'}>${message ? escapeHtml(message) : ''}</div>
        <button class="btn btn-primary btn-block" type="submit">Signer et envoyer</button>
      </form>
    `;
    const fm = body.querySelector('[data-form]');
    const err = body.querySelector('[data-err]');
    fm.pw.focus();
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      const pw = fm.pw.value;
      fm.pw.value = '';
      if (!pw) return;
      const btn = fm.querySelector('button');
      busy = true;
      btn.disabled = true;
      btn.textContent = 'Signature et diffusion…';
      try {
        const res = await executeSend({ connection, book: ctx.book, plan, password: pw });
        busy = false;
        renderDone(res);
        onSent?.(res, plan);
      } catch (ex) {
        busy = false;
        if (ex instanceof WrongPasswordError) {
          btn.disabled = false;
          btn.textContent = 'Signer et envoyer';
          err.hidden = false;
          err.textContent = 'Mot de passe incorrect. Rien n’a été signé.';
          fm.pw.focus();
        } else if (ex instanceof SendError && ex.code === 'changed') {
          renderForm(ex.message);
        } else if (ex?.txids?.length) {
          renderDone({ txids: ex.txids, finalTxId: null }, ex.message);
        } else {
          btn.disabled = false;
          btn.textContent = 'Signer et envoyer';
          err.hidden = false;
          err.textContent = `${ex?.message || ex} Rien n’a été envoyé.`;
        }
      }
    });
  }

  // --- Résultat -------------------------------------------------------------
  function renderDone({ txids, finalTxId }, warning) {
    step = 'done';
    title.textContent = warning ? 'Envoi partiel' : 'Envoyé';
    const u = unit();
    body.innerHTML = `
      <section class="card done ${warning ? 'partial' : ''}">
        <div class="done-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="${warning ? 'M12 8v5M12 16.5v.5' : 'm6 12 4 4 8-8'}"/></svg>
        </div>
        <strong>${warning ? 'Une partie seulement a été diffusée' : `${formatKas(plan.received)} ${u} envoyés`}</strong>
        <p class="muted">${warning ? escapeHtml(warning) : 'Transaction acceptée par le nœud. Le solde se mettra à jour dès son inclusion dans le DAG.'}</p>
        <div class="field">
          <span class="muted">${txids.length > 1 ? 'Identifiants de transaction' : 'Identifiant de transaction'}</span>
          ${txids.map((id) => `<div class="address mono small">${escapeHtml(id)}</div>`).join('')}
        </div>
        <button class="btn btn-ghost btn-block" data-copy>Copier l’identifiant</button>
        <button class="btn btn-primary btn-block" data-close>Terminer</button>
      </section>
    `;
    body.querySelector('[data-copy]').addEventListener('click', async (e) => {
      try { await navigator.clipboard.writeText(finalTxId || txids.join('\n')); e.target.textContent = 'Copié ✓'; } catch { /* ignore */ }
    });
    body.querySelector('[data-close]').addEventListener('click', () => { form = null; close(); });
  }

  return {
    open({ book, networkId, balance }) {
      if (!el.hidden) return;
      ctx = { book, networkId, balance: balance ?? 0n };
      form = null;
      el.hidden = false;
      renderForm();
    },
  };
}

function formatSeconds(s) {
  if (s == null) return '';
  if (s < 1) return '< 1 s';
  if (s < 60) return `~${Math.round(s)} s`;
  if (s < 3600) return `~${Math.round(s / 60)} min`;
  return `~${Math.round(s / 3600)} h`;
}

function shortAddr(a) {
  const [p, b] = a.split(':');
  return `${p}:${b.slice(0, 8)}…${b.slice(-8)}`;
}

/** Met en évidence le début et la fin de l'adresse, les parties le plus souvent vérifiées. */
function highlightAddress(a) {
  const [p, b] = a.split(':');
  const head = b.slice(0, 8);
  const tail = b.slice(-8);
  const mid = b.slice(8, -8);
  return `${escapeHtml(p)}:<mark>${escapeHtml(head)}</mark>${escapeHtml(mid)}<mark>${escapeHtml(tail)}</mark>`;
}
