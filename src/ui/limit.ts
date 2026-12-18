// Interface de la limite de dépense : création (plafond, période, clé de récupération → récapitulatif + mot de passe),
// fiche (disponible sur la période, prochaine période), retrait plafonné vers n'importe quelle adresse,
// récupération (wallet de récupération) et import d'une sauvegarde.
import { prepareSend, executeSend, getFeeTiers, parseKasAmount, validateRecipient, SendError } from '../wallet/send.ts';
import { WrongPasswordError } from '../wallet/vault-crypto.ts';
import { formatKas, unitFor } from '../wallet/balance.ts';
import {
  LIMIT_SOURCE, sourceOf, MIN_AMOUNT, MIN_MAX_PER_PERIOD, buildLimit, newLimitParams, limitRecord, limitState, roleOf, planWithdraw, planRecover,
  executeWithWallet, backupJson, importBackup,
} from '../covenants/limit.ts';
import { daaToMs } from '../covenants/vault.ts';
import { saveLimit, removeLimit } from '../covenants/registry.ts';
import { relative } from './timelock.ts';
import { durationText, shortAddr } from './vault.ts';
import { covenantIdRows, genesisRow, doneRow, GENESIS_HINT } from './covenant-id.ts';
import { escapeHtml } from './status.ts';
import { backupActionsHtml, bindBackupActions } from './backup-file.ts';
import { offerBiometric } from './biometric.ts';
import { el as find, all, control } from './dom.ts';
import { bookOf, rpcFor, walletOf } from './context.ts';
import type { CovenantContext } from './context.ts';
import type { PreparedSend, SendConnection, SendResult } from '../wallet/send.ts';
import type { LimitParams, LimitPlan, LimitRef, LimitState } from '../covenants/limit.ts';
import type { VaultRole } from '../covenants/vault.ts';
import type { CompiledProgram } from '../covenants/program.ts';
import { errorMessage, hasFields, prop } from '../util/json.ts';
import { bindAddressScans, scanButtonHtml } from './qr-scanner.ts';

/** Fiche d'une limite de dépense dans le registre local (données publiques uniquement). */
export interface StoredLimit extends LimitRef {
  readonly kind?: string;
  /** Rôle du wallet qui a enregistré la fiche. */
  readonly role?: VaultRole | null;
  readonly recoveryAddress?: string;
  /** Montant déposé à la création (sompi, en texte). */
  readonly amount?: string;
  readonly createdAt?: number;
  readonly imported?: boolean;
  readonly status?: string;
  readonly fundTxId?: string;
  readonly covenantId?: string | null;
  readonly lastTxId?: string;
  /** Dernière opération envoyée depuis cet appareil (withdraw, recover). */
  readonly lastOp?: string;
}

/** Fiche lue dans le registre local (donnée non vérifiée) : true si elle a les champs d'une limite, du bon type. */
export function isStoredLimit(v: unknown): v is StoredLimit {
  const role = prop(v, 'role');
  return hasFields(v,
    { address: 'string', ownerPubkey: 'string', recoveryPubkey: 'string', maxPerPeriod: 'amount', periodDaa: 'number' },
    { version: 'number', kind: 'string', recoveryAddress: 'string', amount: 'string', createdAt: 'number', imported: 'boolean', status: 'string', fundTxId: 'string', lastTxId: 'string', lastOp: 'string' },
    { covenantId: 'string' })
    && (role == null || role === 'owner' || role === 'recovery');
}

/** Événement transmis à l'app : dépôt (sent + plan PreparedSend), opération (limitOp + txid + plan) ou import ({}). */
export interface LimitChange {
  sent?: SendResult;
  plan?: PreparedSend | LimitPlan<StoredLimit>;
  limitOp?: LimitPlan['op'];
  txid?: string;
}

export interface LimitUI {
  openCreate(): void;
  openDetail(limit: StoredLimit): void;
}

/** Champs ajoutés par l'écran à la fiche d'une limite créée ici. */
interface StoredLimitExtra { role: VaultRole; recoveryAddress: string; amount: string }

/** Saisie en cours du formulaire de création. */
interface LimitDraft { amount: string; max: string; recovery: string; period: string }

/** Création vérifiée, présentée pour confirmation. */
interface CreateReview { plan: PreparedSend; params: LimitParams; built: CompiledProgram }

const PERIODS = [
  { id: '10m', label: '10 min', ms: 10 * 60_000, hint: 'pour tester' },
  { id: '1d', label: 'Jour', ms: 86_400_000 },
  { id: '7d', label: 'Semaine', ms: 7 * 86_400_000 },
  { id: '30d', label: '30 jours', ms: 30 * 86_400_000 },
];

const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';

export function periodText(daa: number): string {
  const p = PERIODS.find((x) => Math.abs(daaToMs(daa) - x.ms) < 1000);
  return p ? (p.id === '1d' ? 'jour' : p.id === '7d' ? 'semaine' : durationText(p.ms)) : durationText(daaToMs(daa));
}

export function createLimitUI(root: HTMLElement, { connection, getContext, onChanged }: {
  connection: SendConnection;
  getContext: () => CovenantContext;
  onChanged?: (change: LimitChange) => void;
}): LimitUI {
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
  const body = find(el, '[data-body]', HTMLElement);
  const title = find(el, '[data-title]', HTMLElement);
  let busy = false;
  let back: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;

  const ctx = () => getContext(); // { wallet, book, networkId, address, balance }
  const unit = () => unitFor(ctx().networkId);
  const close = () => {
    if (busy) return;
    el.hidden = true;
    body.innerHTML = '';
    clearInterval(timer);
  };
  find(el, '[data-back]', HTMLElement).addEventListener('click', () => { if (!busy) (back ?? close)(); });
  el.addEventListener('click', (e) => { if (e.target === el) close(); });
  const show = (t: string, html: string, onBack: (() => void) | null = null): void => {
    title.textContent = t;
    body.innerHTML = html;
    back = onBack;
    clearInterval(timer);
  };
  const fail = (sel: string, msg: string): void => { const x = body.querySelector(sel); if (x instanceof HTMLElement) { x.hidden = false; x.textContent = msg; } };
  const feeRate = async (): Promise<number> => {
    const tiers = await getFeeTiers(rpcFor(connection, 'getFeeEstimate'));
    return (tiers.find((t) => t.id === 'normal') ?? tiers[0]).feeRate;
  };

  // --- Création -------------------------------------------------------------------
  let draft: LimitDraft | null = null;
  // Posé par le formulaire avant le récapitulatif.
  const draftOf = (): LimitDraft => { if (!draft) throw new TypeError("Cannot read properties of null (reading 'recovery')"); return draft; };

  function renderCreate(): void {
    const d: LimitDraft = draft ?? { amount: '', max: '', recovery: '', period: '1d' };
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
          <small class="muted">Montant maximum qui peut sortir par période, frais compris (0,25 minimum : le destinataire doit recevoir au moins 0,2 KAS).</small>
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
        ${scanButtonHtml('recovery', 'recovery')}
        <div class="inline-error" data-err hidden></div>
        <button class="btn btn-primary btn-block" type="submit">Vérifier la limite</button>
      </form>
      <section class="card prose">
        <p class="muted small">Ce wallet est la clé de récupération d’une limite ?</p>
        <button type="button" class="btn btn-ghost btn-sm" data-import>Importer une sauvegarde de limite</button>
      </section>`);
    const fm = find(body, '[data-form]', HTMLFormElement);
    const amountField = () => control(fm, 'amount', HTMLInputElement);
    const maxField = () => control(fm, 'max', HTMLInputElement);
    bindAddressScans(fm, () => ctx().networkId); // adresses par QR code
    const recoveryField = () => control(fm, 'recovery', HTMLInputElement);
    find(body, '[data-import]', HTMLElement).addEventListener('click', () => renderImport(renderCreate));
    all(body, '[data-period]', HTMLElement).forEach((b) => b.addEventListener('click', () => {
      all(body, '[data-period]', HTMLElement).forEach((x) => x.classList.toggle('on', x === b));
    }));
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      all(body, '.field-error, [data-err]', HTMLElement).forEach((x) => { x.hidden = true; });
      const on = body.querySelector('[data-period].on');
      const period = (on instanceof HTMLElement ? on.dataset.period : undefined) ?? '1d';
      const current: LimitDraft = { amount: amountField().value, max: maxField().value, recovery: recoveryField().value.trim(), period };
      draft = current;
      let amount: bigint;
      let max: bigint;
      // parseKasAmount ne lève que des SendError (message toujours présent).
      try { amount = parseKasAmount(amountField().value); } catch (ex) { fail('[data-err-amount]', String(prop(ex, 'message'))); return; }
      try { max = parseKasAmount(maxField().value); } catch (ex) { fail('[data-err-max]', String(prop(ex, 'message'))); return; }
      if (max < MIN_MAX_PER_PERIOD) { fail('[data-err-max]', 'Le plafond doit être d’au moins 0,25 KAS : un retrait doit laisser au moins 0,2 KAS au destinataire, frais compris.'); return; }
      if (max >= amount) { fail('[data-err-max]', 'Le plafond doit être inférieur au montant placé, sinon la limite ne protège rien.'); return; }
      if (amount - max > 0n && amount - max < MIN_AMOUNT) { fail('[data-err-amount]', 'Placez au moins 0,2 KAS de plus que le plafond.'); return; }
      if (!current.recovery) { fail('[data-err-recovery]', 'Indiquez l’adresse du wallet de récupération.'); return; }
      const c = ctx();
      if (bookOf(c).lookup(current.recovery)) {
        fail('[data-err-recovery]', 'Cette adresse appartient à CE wallet : une même phrase protégerait les deux clés. Utilisez un autre wallet.');
        return;
      }
      const btn = find(fm, 'button[type="submit"]', HTMLButtonElement);
      busy = true; btn.disabled = true; btn.textContent = 'Compilation du contrat…';
      try {
        const choice = PERIODS.find((x) => x.id === period);
        // Chaque puce porte l'id d'une période.
        if (!choice) throw new TypeError("Cannot read properties of undefined (reading 'ms')");
        const periodMs = choice.ms;
        const params = await newLimitParams(walletOf(c), { recoveryAddress: current.recovery, maxKas: maxField().value, periodMs }, c.networkId);
        const built = await buildLimit(params, c.networkId);
        btn.textContent = 'Estimation…';
        const plan = await prepareSend({
          connection, book: bookOf(c), to: built.address, amount: amountField().value, max: false, feeRate: await feeRate(), networkId: c.networkId, genesis: true,
        });
        busy = false;
        renderCreateReview({ plan, params, built });
      } catch (ex) {
        busy = false; btn.disabled = false; btn.textContent = 'Vérifier la limite';
        const code = ex instanceof SendError ? ex.code : null;
        fail(code === 'amount' ? '[data-err-amount]' : code === 'max' ? '[data-err-max]' : code === 'recovery' ? '[data-err-recovery]' : '[data-err]', errorMessage(ex));
      }
    });
  }

  function renderCreateReview({ plan, params, built }: CreateReview, message?: string): void {
    const u = unit();
    const draft = draftOf();
    const limit = limitRecord(params, built, { role: 'owner', recoveryAddress: draft.recovery, amount: String(plan.received) } satisfies StoredLimitExtra);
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
          ${genesisRow(plan)}
        </dl>
        ${GENESIS_HINT}
        <details class="source"><summary>Voir le contrat Silverscript</summary><pre class="mono small">${escapeHtml(LIMIT_SOURCE)}</pre></details>
      </section>
      <section class="card prose">
        <strong>Sauvegarde de la limite</strong>
        <p class="muted small">Indispensable : <strong>importez ce fichier dans le wallet de récupération</strong> (« + Limite »
          → « Importer une sauvegarde »), sinon il ne pourra pas récupérer les fonds. Gardez-en une copie. Elle ne contient aucun secret.</p>
        ${backupActionsHtml({ compact: true })}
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
    const fm = find(body, '[data-form]', HTMLFormElement);
    const btn = find(fm, 'button[type="submit"]', HTMLButtonElement);
    const ack = () => control(fm, 'ack', HTMLInputElement);
    const pwField = () => control(fm, 'pw', HTMLInputElement);
    ack().addEventListener('change', () => { btn.disabled = !ack().checked; });
    bindBackup(body, limit, plan.networkId);
    offerBiometric(fm);
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy || !ack().checked) return;
      const pw = pwField().value;
      pwField().value = '';
      if (!pw) return;
      busy = true; btn.disabled = true; btn.textContent = 'Signature et diffusion…';
      const c = ctx();
      const pending: StoredLimit = { ...limit, status: 'pending' };
      saveLimit(String(c.address), c.networkId, pending);
      try {
        const res = await executeSend({ connection, book: bookOf(c), plan, password: pw });
        const funded: StoredLimit = { ...limit, status: 'funded', fundTxId: res.finalTxId, covenantId: res.covenantId ?? undefined };
        saveLimit(String(c.address), c.networkId, funded);
        busy = false;
        onChanged?.({ sent: res, plan });
        show('Limite créée', `
          <section class="card prose done">
            <div class="done-icon">🧮</div>
            <strong>${formatKas(plan.received)} ${u} sous limite</strong>
            <p class="muted">Dernière étape : importez la sauvegarde dans le <strong>wallet de récupération</strong>.</p>
            ${backupActionsHtml()}
            <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.finalTxId)}</div></div>
        ${doneRow(res)}
            <button class="btn btn-primary btn-block" data-close>Terminé</button>
          </section>`, close);
        bindBackup(body, limit, c.networkId);
        find(body, '[data-close]', HTMLElement).addEventListener('click', close);
      } catch (ex) {
        busy = false;
        if (!(prop(prop(ex, 'txids'), 'length'))) removeLimit(String(c.address), c.networkId, limit.address);
        if (ex instanceof WrongPasswordError) {
          btn.disabled = false; btn.textContent = 'Signer et placer sous limite';
          fail('[data-err]', 'Mot de passe incorrect. Rien n’a été signé.');
          pwField().focus();
          return;
        }
        if (ex instanceof SendError && ex.code === 'changed') { renderCreate(); return; }
        renderCreateReview({ plan, params, built }, errorMessage(ex));
      }
    });
  }

  // --- Import -----------------------------------------------------------------------
  function renderImport(onBack: () => void = close, message?: string): void {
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
    const fm = find(body, '[data-form]', HTMLFormElement);
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      const btn = find(fm, 'button', HTMLButtonElement);
      busy = true; btn.disabled = true; btn.textContent = 'Vérification…';
      try {
        const files = control(fm, 'file', HTMLInputElement).files;
        const file = files?.[0];
        const text = file ? await file.text() : control(fm, 'text', HTMLTextAreaElement).value;
        if (!text.trim()) throw new SendError('Choisissez un fichier ou collez son contenu.');
        const c = ctx();
        const limit = await importBackup(text, c.networkId);
        const role = await roleOf(walletOf(c), limit);
        if (!role) throw new SendError('Ce wallet n’est ni le propriétaire ni la clé de récupération de cette limite. Import refusé.');
        const saved: StoredLimit = { ...limit, role, status: 'funded' };
        saveLimit(String(c.address), c.networkId, saved);
        busy = false;
        onChanged?.({});
        renderDetail({ ...limit, role });
      } catch (ex) {
        busy = false;
        renderImport(onBack, errorMessage(ex));
      }
    });
  }

  // --- Fiche ------------------------------------------------------------------------
  async function renderDetail(limit: StoredLimit): Promise<void> {
    show('Limite de dépense', '<section class="card prose"><p class="muted">Lecture de la limite…</p></section>', close);
    const c = ctx();
    let st: LimitState | null = null;
    let role: VaultRole | null = null;
    let error: string | null = null;
    try {
      role = await roleOf(walletOf(c), limit);
      if (!connection.isReady) throw new Error('Aucun nœud connecté.');
      st = await limitState(rpcFor(connection, 'getUtxosByAddresses'), limit);
    } catch (ex) { error = errorMessage(ex); }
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
                <input name="to" spellcheck="false" value="${escapeHtml(bookOf(c).currentReceive.address)}" required />
                <small class="muted">Par défaut, votre propre adresse de réception.</small>
                <small class="field-error" data-err-to hidden></small></label>
              ${scanButtonHtml('to', 'to')}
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
          ${covenantIdRows(limit, st?.entries ?? null)}
          ${limit.recoveryAddress ? `<dt>Récupération</dt><dd class="mono small" title="${escapeHtml(limit.recoveryAddress)}">${escapeHtml(shortAddr(limit.recoveryAddress))}</dd>` : ''}
          ${limit.lastTxId ? `<dt>Dernière opération</dt><dd class="mono small">${escapeHtml(limit.lastTxId.slice(0, 16))}…</dd>` : ''}
        </dl>
        ${error ? `<div class="inline-error">${escapeHtml(error)}</div>` : ''}
        <details class="source"><summary>Voir le contrat Silverscript</summary><pre class="mono small">${escapeHtml(sourceOf(limit))}</pre></details>
        <strong class="small">Sauvegarde (.json)</strong>
        ${backupActionsHtml({ compact: true })}
      </section>
      ${actions}`, close);
    bindBackup(body, limit, c.networkId);
    const recover = body.querySelector('[data-op="recover"]');
    if (recover instanceof HTMLButtonElement) recover.addEventListener('click', () => startRecover(limit, recover));
    const wf = body.querySelector('[data-wform]');
    if (wf instanceof HTMLFormElement) {
      bindAddressScans(wf, () => ctx().networkId); // destinataire par QR code
      // Le formulaire de retrait n'est affiché qu'avec un état lu (st).
      const state = st;
      find(wf, '[data-maxbtn]', HTMLElement).addEventListener('click', () => {
        if (!state) throw new TypeError("Cannot read properties of null (reading 'allowance')");
        control(wf, 'amount', HTMLInputElement).value = formatKas(state.allowance).replace(/\s/g, '');
      });
      wf.addEventListener('submit', (e) => { e.preventDefault(); startWithdraw(limit, wf); });
    }
    if (st && !st.ready && !empty) {
      const startedAt = Date.now();
      timer = setInterval(() => { if (waitMs - (Date.now() - startedAt) < -5_000) renderDetail(limit); }, 5000);
    }
  }

  async function startWithdraw(limit: StoredLimit, wf: HTMLFormElement): Promise<void> {
    if (busy) return;
    all(wf, '.field-error, [data-err]', HTMLElement).forEach((x) => { x.hidden = true; });
    const c = ctx();
    const btn = find(wf, 'button[type="submit"]', HTMLButtonElement);
    let amount: bigint;
    let to: string;
    // parseKasAmount et validateRecipient ne lèvent que des SendError (message toujours présent).
    try { amount = parseKasAmount(control(wf, 'amount', HTMLInputElement).value); } catch (ex) { fail('[data-err-amount]', String(prop(ex, 'message'))); return; }
    try { to = await validateRecipient(control(wf, 'to', HTMLInputElement).value, c.networkId); } catch (ex) { fail('[data-err-to]', String(prop(ex, 'message'))); return; }
    if (to === limit.address) { fail('[data-err-to]', 'Choisissez une autre adresse que celle du contrat.'); return; }
    busy = true; btn.disabled = true; btn.textContent = 'Préparation…';
    try {
      const plan = await planWithdraw({ connection, limit, networkId: c.networkId, feeRate: await feeRate(), amount, destination: to });
      busy = false;
      renderOpReview(plan, 'owner');
    } catch (ex) {
      busy = false; btn.disabled = false; btn.textContent = 'Vérifier le retrait';
      fail(ex instanceof SendError && ex.code === 'amount' ? '[data-err-amount]' : '[data-err]', errorMessage(ex));
    }
  }

  async function startRecover(limit: StoredLimit, btn: HTMLButtonElement): Promise<void> {
    const c = ctx();
    btn.disabled = true; const label = btn.textContent; btn.textContent = 'Préparation…';
    try {
      const plan = await planRecover({ connection, limit, networkId: c.networkId, feeRate: await feeRate(), destination: bookOf(c).currentReceive.address });
      renderOpReview(plan, 'recovery');
    } catch (ex) {
      btn.disabled = false; btn.textContent = label;
      const box = document.createElement('div');
      box.className = 'inline-error';
      box.textContent = errorMessage(ex);
      btn.after(box);
    }
  }

  function renderOpReview(plan: LimitPlan<StoredLimit>, role: VaultRole, message?: string): void {
    const u = unit();
    const c = ctx();
    const book = bookOf(c);
    const mine = book.lookup(plan.destination);
    const w = plan.op === 'withdraw';
    // Seule une récupération peut laisser des dépôts de côté.
    const skipped = plan.op === 'recover' ? plan.skipped : undefined;
    show(w ? 'Confirmer le retrait' : 'Récupérer les fonds', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">${w ? 'Le destinataire reçoit' : 'Vous récupérez'}</span>
          <strong>${formatKas(plan.received)} <em>${u}</em></strong>
        </div>
        <div class="field"><span class="muted">${w ? (mine ? 'Vers votre propre adresse' : 'Vers') : `Vers votre adresse de réception n° ${book.currentReceive.index} (wallet de récupération)`}</span>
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
        ${skipped ? `<p class="inline-warn">${skipped} dépôt(s) au-delà de 40 par transaction ne sont pas inclus : relancez l’opération ensuite.</p>` : ''}
        <p class="hint">Signature avec la clé de votre adresse de réception n° 0 (${role === 'recovery' ? 'clé de récupération' : 'propriétaire'}).</p>
      </section>
      <form class="card form" data-form autocomplete="off">
        <label class="field"><span>Mot de passe du wallet</span>
          <input type="password" name="pw" autocomplete="current-password" required /></label>
        <div class="inline-error" data-err ${message ? '' : 'hidden'}>${message ? escapeHtml(message) : ''}</div>
        <button class="btn ${w ? 'btn-primary' : 'btn-danger'} btn-block" type="submit">${w ? 'Signer et envoyer' : 'Signer et récupérer'}</button>
      </form>`, () => renderDetail(plan.limit));
    const fm = find(body, '[data-form]', HTMLFormElement);
    const pwField = () => control(fm, 'pw', HTMLInputElement);
    pwField().focus();
    offerBiometric(fm);
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      const pw = pwField().value;
      pwField().value = '';
      if (!pw) return;
      const btn = find(fm, 'button', HTMLButtonElement);
      busy = true; btn.disabled = true; btn.textContent = 'Signature et diffusion…';
      const cc = ctx();
      try {
        const res = await executeWithWallet({ connection, plan, wallet: walletOf(cc), book: bookOf(cc), password: pw, role });
        busy = false;
        const updated: StoredLimit = { ...plan.limit, lastTxId: res.txid, lastOp: plan.op };
        saveLimit(String(cc.address), cc.networkId, updated);
        onChanged?.({ limitOp: plan.op, txid: res.txid, plan });
        show('Opération envoyée', `
          <section class="card prose done">
            <div class="done-icon">✅</div>
            <strong>${w ? 'Retrait envoyé' : 'Fonds récupérés'}</strong>
            <p class="muted">${w ? `${formatKas(plan.received)} ${u} envoyés.` : 'Le solde se met à jour dès l’inclusion de la transaction.'}</p>
            <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.txid)}</div></div>
            <button class="btn btn-primary btn-block" data-close>Terminé</button>
          </section>`, close);
        find(body, '[data-close]', HTMLElement).addEventListener('click', close);
      } catch (ex) {
        busy = false;
        if (ex instanceof WrongPasswordError) { renderOpReview(plan, role, 'Mot de passe incorrect. Rien n’a été signé.'); return; }
        if (ex instanceof SendError && ex.code === 'changed') { renderDetail(plan.limit); return; }
        renderOpReview(plan, role, errorMessage(ex));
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
    openDetail(limit: StoredLimit) {
      if (!el.hidden) return;
      el.hidden = false;
      renderDetail(limit);
    },
  };
}

function flowHtml(max = 'plafond', per = 'période'): string {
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

function backupFilename(limit: LimitRef): string {
  return `kcovenants-limite-${limit.address.split(':')[1].slice(0, 10)}.json`;
}

function bindBackup(root: ParentNode, limit: LimitRef, networkId: string): void {
  bindBackupActions(root, { json: () => backupJson(limit, networkId), filename: backupFilename(limit), label: 'limite de dépense' });
}
