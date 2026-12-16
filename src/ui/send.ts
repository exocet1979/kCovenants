// Écran « Envoyer » : saisie → récapitulatif + mot de passe → résultat.
import { prepareSend, executeSend, getFeeTiers, SendError } from '../wallet/send.ts';
import { WrongPasswordError } from '../wallet/vault-crypto.ts';
import { formatKas, unitFor } from '../wallet/balance.ts';
import { escapeHtml } from './status.ts';
import { rpcOf } from '../wallet/send.ts';
import type { FeeTier, PreparedSend, SendBook, SendConnection, SendResult } from '../wallet/send.ts';
import { el as find, control } from './dom.ts';
import { errorMessage, isArray, prop } from '../util/json.ts';
import { recipientFromQr } from '../wallet/qr-address.ts';
import { openQrScanner } from './qr-scanner.ts';

/** Plan confirmé à l'écran : le plan estimé et le palier de frais choisi. */
export type ReviewedSend = PreparedSend & { tier: FeeTier };

/** Contexte d'ouverture : carnet d'adresses, réseau, solde affiché. */
interface SendContext {
  book: SendBook;
  networkId: string;
  balance: bigint;
}

/** Dernière saisie, conservée pour revenir en arrière. */
interface SendDraft {
  to: string;
  amount: string;
  max: boolean;
  tier: string | undefined;
}

export interface SendScreen {
  open(args: { book: SendBook; networkId: string; balance: bigint | null | undefined }): void;
}

export function createSendScreen(root: HTMLElement, { connection, onSent }: {
  connection: SendConnection;
  onSent?: (res: SendResult, plan: ReviewedSend) => unknown;
}): SendScreen {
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
  const body = find(el, '[data-body]', HTMLElement);
  const title = find(el, '[data-title]', HTMLElement);

  let ctx: SendContext | null = null;   // { book, networkId, balance }
  let form: SendDraft | null = null;  // dernière saisie, conservée pour revenir en arrière
  let plan: ReviewedSend | null = null;
  let tiers: FeeTier[] = [];
  let step: 'form' | 'review' | 'done' = 'form';
  let busy = false;

  // ctx est posé par open() et plan par l'estimation, avant tout rendu qui les lit.
  const cur = (): SendContext => { if (!ctx) throw new TypeError("Cannot read properties of null (reading 'networkId')"); return ctx; };
  const planOf = (): ReviewedSend => { if (!plan) throw new TypeError("Cannot read properties of null (reading 'received')"); return plan; };
  const unit = () => unitFor(cur().networkId);
  const close = () => { if (busy) return; el.hidden = true; plan = null; body.innerHTML = ''; };

  find(el, '[data-back]', HTMLElement).addEventListener('click', () => {
    if (busy) return;
    if (step === 'review') renderForm(); else close();
  });

  // --- Saisie ---------------------------------------------------------------
  function renderForm(message?: string): void {
    step = 'form';
    plan = null;
    title.textContent = 'Envoyer';
    const f = form || { to: '', amount: '', max: false, tier: 'normal' };
    body.innerHTML = `
      <form class="card form" data-form autocomplete="off" novalidate>
        <div class="avail">Disponible : <strong>${formatKas(cur().balance)} ${unit()}</strong></div>
        <label class="field">
          <span>Adresse du destinataire</span>
          <textarea name="to" rows="3" spellcheck="false" autocapitalize="off" placeholder="${unit() === 'TKAS' ? 'kaspatest:' : 'kaspa:'}…">${escapeHtml(f.to)}</textarea>
          <small class="field-error" data-err-to hidden></small>
        </label>
        ${canScan() ? `<button type="button" class="btn btn-ghost btn-sm scan-btn" data-scan>
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><path d="M8 12h8"/></svg>
          Scanner un QR code</button>` : ''}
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
    const fm = find(body, '[data-form]', HTMLFormElement);
    const err = find(body, '[data-err]', HTMLElement);
    const maxBtn = find(body, '[data-max]', HTMLElement);
    const amountField = (): HTMLInputElement => control(fm, 'amount', HTMLInputElement);
    let max = f.max;

    if (message) { err.hidden = false; err.textContent = message; }

    // Lecture de l'adresse par QR code : seule l'adresse est reprise, puis vérifiée (SDK).
    // Rien n'est envoyé : la saisie du montant et l'écran de vérification restent inchangés.
    fm.querySelector('[data-scan]')?.addEventListener('click', () => {
      openQrScanner({
        onScan: async (text) => {
          try {
            const address = await recipientFromQr(text, cur().networkId);
            control(fm, 'to', HTMLTextAreaElement).value = address;
            find(body, '[data-err-to]', HTMLElement).hidden = true;
            return null;
          } catch (ex) {
            const msg = errorMessage(ex);
            return msg === 'Adresse invalide.' ? 'Ce QR code ne contient pas d’adresse Kaspa valide.' : msg;
          }
        },
      });
    });

    maxBtn.addEventListener('click', () => {
      max = !max;
      maxBtn.setAttribute('aria-pressed', String(max));
      amountField().disabled = max;
      if (max) amountField().value = '';
      find(body, '[data-max-hint]', HTMLElement).hidden = !max;
    });

    renderTiers(f.tier);

    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      const checked = fm.querySelector('input[name="tier"]:checked');
      const tierId = checked instanceof HTMLInputElement ? checked.value : undefined;
      const tier = tiers.find((t) => t.id === tierId);
      const draft: SendDraft = { to: control(fm, 'to', HTMLTextAreaElement).value.trim(), amount: amountField().value, max, tier: tierId };
      form = draft;
      body.querySelectorAll('.field-error').forEach((x) => { if (x instanceof HTMLElement) x.hidden = true; });
      err.hidden = true;
      if (!tier) { err.hidden = false; err.textContent = 'Frais indisponibles : vérifiez la connexion au nœud.'; return; }

      const btn = find(fm, 'button[type="submit"]', HTMLButtonElement);
      busy = true;
      btn.disabled = true;
      btn.textContent = 'Estimation…';
      try {
        const prepared = await prepareSend({
          connection, book: cur().book, to: draft.to, amount: draft.amount, max,
          feeRate: tier.feeRate, networkId: cur().networkId,
        });
        plan = Object.assign(prepared, { tier }); // plan.tier = tier
        busy = false;
        renderReview();
      } catch (ex) {
        busy = false;
        btn.disabled = false;
        btn.textContent = 'Vérifier l’envoi';
        const target = ex instanceof SendError && ex.code ? body.querySelector(`[data-err-${ex.code}]`) : null;
        const shown = target instanceof HTMLElement ? target : err; // target || err
        shown.hidden = false;
        shown.textContent = errorMessage(ex);
      }
    });
  }

  async function renderTiers(selected: string | undefined): Promise<void> {
    const box = find(body, '[data-tiers]', HTMLElement);
    try {
      if (!connection.isReady) throw new Error('offline');
      tiers = await getFeeTiers(rpcOf(connection));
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
  function renderReview(message?: string): void {
    step = 'review';
    title.textContent = 'Confirmer l’envoi';
    const u = unit();
    const plan = planOf();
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
    const fm = find(body, '[data-form]', HTMLFormElement);
    const err = find(body, '[data-err]', HTMLElement);
    const pwField = (): HTMLInputElement => control(fm, 'pw', HTMLInputElement);
    pwField().focus();
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      const pw = pwField().value;
      pwField().value = '';
      if (!pw) return;
      const btn = find(fm, 'button', HTMLButtonElement);
      busy = true;
      btn.disabled = true;
      btn.textContent = 'Signature et diffusion…';
      try {
        const res = await executeSend({ connection, book: cur().book, plan, password: pw });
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
          pwField().focus();
        } else if (ex instanceof SendError && ex.code === 'changed') {
          renderForm(ex.message);
        } else if (txidsOf(ex)?.length) {
          renderDone({ txids: txidsOf(ex) ?? [], finalTxId: null }, String(prop(ex, 'message')));
        } else {
          btn.disabled = false;
          btn.textContent = 'Signer et envoyer';
          err.hidden = false;
          err.textContent = `${errorMessage(ex)} Rien n’a été envoyé.`;
        }
      }
    });
  }

  // --- Résultat -------------------------------------------------------------
  function renderDone({ txids, finalTxId }: { txids: readonly unknown[]; finalTxId: string | null }, warning?: string): void {
    step = 'done';
    title.textContent = warning ? 'Envoi partiel' : 'Envoyé';
    const u = unit();
    body.innerHTML = `
      <section class="card done ${warning ? 'partial' : ''}">
        <div class="done-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="${warning ? 'M12 8v5M12 16.5v.5' : 'm6 12 4 4 8-8'}"/></svg>
        </div>
        <strong>${warning ? 'Une partie seulement a été diffusée' : `${formatKas(planOf().received)} ${u} envoyés`}</strong>
        <p class="muted">${warning ? escapeHtml(warning) : 'Transaction acceptée par le nœud. Le solde se mettra à jour dès son inclusion dans le DAG.'}</p>
        <div class="field">
          <span class="muted">${txids.length > 1 ? 'Identifiants de transaction' : 'Identifiant de transaction'}</span>
          ${txids.map((id) => `<div class="address mono small">${escapeHtml(id)}</div>`).join('')}
        </div>
        <button class="btn btn-ghost btn-block" data-copy>Copier l’identifiant</button>
        <button class="btn btn-primary btn-block" data-close>Terminer</button>
      </section>
    `;
    const copy = find(body, '[data-copy]', HTMLElement); // e.target : le bouton (texte seul)
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(finalTxId || txids.join('\n')); copy.textContent = 'Copié ✓'; } catch { /* ignore */ }
    });
    find(body, '[data-close]', HTMLElement).addEventListener('click', () => { form = null; close(); });
  }

  return {
    open({ book, networkId, balance }: { book: SendBook; networkId: string; balance: bigint | null | undefined }) {
      if (!el.hidden) return;
      ctx = { book, networkId, balance: balance ?? 0n };
      form = null;
      el.hidden = false;
      renderForm();
    },
  };
}

/** `ex?.txids` : transactions déjà diffusées d'un envoi partiel. */
function txidsOf(ex: unknown): readonly unknown[] | undefined {
  const t = prop(ex, 'txids');
  return isArray(t) ? t : undefined;
}

function formatSeconds(s: number | null | undefined): string {
  if (s == null) return '';
  if (s < 1) return '< 1 s';
  if (s < 60) return `~${Math.round(s)} s`;
  if (s < 3600) return `~${Math.round(s / 60)} min`;
  return `~${Math.round(s / 3600)} h`;
}

function shortAddr(a: string): string {
  const [p, b] = a.split(':');
  return `${p}:${b.slice(0, 8)}…${b.slice(-8)}`;
}

/** Met en évidence le début et la fin de l'adresse, les parties le plus souvent vérifiées. */
/** Caméra utilisable : contexte sécurisé (https ou localhost) et API disponible. */
function canScan(): boolean {
  return window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === 'function';
}

function highlightAddress(a: string): string {
  const [p, b] = a.split(':');
  const head = b.slice(0, 8);
  const tail = b.slice(-8);
  const mid = b.slice(8, -8);
  return `${escapeHtml(p)}:<mark>${escapeHtml(head)}</mark>${escapeHtml(mid)}<mark>${escapeHtml(tail)}</mark>`;
}
