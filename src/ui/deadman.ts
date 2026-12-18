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
import { offerBiometric } from './biometric.ts';
import { el as find, all, control } from './dom.ts';
import { bookOf, rpcFor, walletOf } from './context.ts';
import type { CovenantContext } from './context.ts';
import type { PreparedSend, SendConnection, SendResult } from '../wallet/send.ts';
import type { DeadmanParams, DeadmanPlan, DeadmanRef, DeadmanRole, DeadmanState } from '../covenants/deadman.ts';
import type { CompiledProgram } from '../covenants/program.ts';
import { errorMessage, hasFields, prop } from '../util/json.ts';
import { bindAddressScans, scanButtonHtml } from './qr-scanner.ts';

/** Fiche d'un dead man switch dans le registre local (données publiques uniquement). */
export interface StoredDeadman extends DeadmanRef {
  readonly kind?: string;
  /** Rôle du wallet qui a enregistré la fiche. */
  readonly role?: DeadmanRole | null;
  readonly heirAddress?: string;
  /** Montant déposé à la création (sompi, en texte). */
  readonly amount?: string;
  readonly createdAt?: number;
  readonly imported?: boolean;
  readonly status?: string;
  readonly fundTxId?: string;
  readonly covenantId?: string | null;
  readonly lastTxId?: string;
  /** Dernière opération envoyée depuis cet appareil (checkin, withdraw, claim). */
  readonly lastOp?: string;
  /** Date (ms) du dernier signe de vie envoyé depuis cet appareil. */
  readonly lastCheckin?: number;
}

/** Fiche lue dans le registre local (donnée non vérifiée) : true si elle a les champs d'un dead man switch, du bon type. */
export function isStoredDeadman(v: unknown): v is StoredDeadman {
  const role = prop(v, 'role');
  return hasFields(v,
    { address: 'string', ownerPubkey: 'string', heirPubkey: 'string', inactivityDaa: 'number' },
    { version: 'number', kind: 'string', heirAddress: 'string', amount: 'string', createdAt: 'number', imported: 'boolean', status: 'string', fundTxId: 'string', lastTxId: 'string', lastOp: 'string', lastCheckin: 'number' },
    { covenantId: 'string' })
    && (role == null || role === 'owner' || role === 'heir');
}

/** Événement transmis à l'app : dépôt (sent + plan PreparedSend), opération (deadmanOp + txid + plan) ou import ({}). */
export interface DeadmanChange {
  sent?: SendResult;
  plan?: PreparedSend | DeadmanPlan<StoredDeadman>;
  deadmanOp?: DeadmanPlan['op'];
  txid?: string;
}

export interface DeadmanUI {
  openCreate(): void;
  openDetail(dm: StoredDeadman): void;
}

/** Champs ajoutés par l'écran à la fiche d'un dead man switch créé ici. */
interface StoredDeadmanExtra { role: DeadmanRole; heirAddress: string; amount: string }

/** Saisie en cours du formulaire de création. */
interface DeadmanDraft { amount: string; heir: string; period: string }

/** Création vérifiée, présentée pour confirmation. */
interface CreateReview { plan: PreparedSend; params: DeadmanParams; built: CompiledProgram }

const DAY = 86_400_000;
const PERIODS = [
  { id: '10m', label: '10 min', ms: 10 * 60_000, hint: 'pour tester' },
  { id: '3mo', label: '3 mois', ms: 90 * DAY },
  { id: '6mo', label: '6 mois', ms: 182 * DAY },
  { id: '1y', label: '1 an', ms: 365 * DAY },
];

const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';

/** Durée lisible d'une période d'inactivité (score DAA). */
export function inactivityText(daa: number): string {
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
export function deadmanStatusText(st: DeadmanState, role: DeadmanRole | null | undefined): string {
  if (st.total === 0n) return 'Vide';
  if (role === 'heir') {
    return st.claimable.length ? 'Réclamable maintenant' : `Réclamable ${relative(daaToMs(st.remainingDaa))} sans signe de vie`;
  }
  return st.remainingDaa <= 0 ? 'Échéance dépassée : signe de vie urgent' : `Signe de vie avant ${relative(daaToMs(st.remainingDaa)).replace(/^dans /, '')}`;
}

export function createDeadmanUI(root: HTMLElement, { connection, getContext, onChanged }: {
  connection: SendConnection;
  getContext: () => CovenantContext;
  onChanged?: (change: DeadmanChange) => void;
}): DeadmanUI {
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
  let draft: DeadmanDraft | null = null;
  // Posé par le formulaire avant le récapitulatif.
  const draftOf = (): DeadmanDraft => { if (!draft) throw new TypeError("Cannot read properties of null (reading 'heir')"); return draft; };

  function renderCreate(): void {
    const d: DeadmanDraft = draft ?? { amount: '', heir: '', period: '6mo' };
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
        ${scanButtonHtml('heir', 'heir')}
        <div class="inline-error" data-err hidden></div>
        <button class="btn btn-primary btn-block" type="submit">Vérifier le dead man switch</button>
      </form>
      <section class="card prose">
        <p class="muted small">Ce wallet est le bénéficiaire d’un dead man switch ?</p>
        <button type="button" class="btn btn-ghost btn-sm" data-import>Importer une sauvegarde</button>
      </section>`);
    const fm = find(body, '[data-form]', HTMLFormElement);
    const amountField = () => control(fm, 'amount', HTMLInputElement);
    find(body, '[data-import]', HTMLElement).addEventListener('click', () => renderImport(renderCreate));
    // Adresse du bénéficiaire par QR code (même lecture et validation que l'écran Envoyer).
    bindAddressScans(fm, () => ctx().networkId);
    all(body, '[data-period]', HTMLElement).forEach((b) => b.addEventListener('click', () => {
      all(body, '[data-period]', HTMLElement).forEach((x) => x.classList.toggle('on', x === b));
    }));
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      all(body, '.field-error, [data-err]', HTMLElement).forEach((x) => { x.hidden = true; });
      const on = body.querySelector('[data-period].on');
      const period = (on instanceof HTMLElement ? on.dataset.period : undefined) ?? '6mo';
      const current: DeadmanDraft = { amount: amountField().value, heir: control(fm, 'heir', HTMLInputElement).value.trim(), period };
      draft = current;
      // parseKasAmount ne lève que des SendError (message toujours présent).
      try { parseKasAmount(amountField().value); } catch (ex) { fail('[data-err-amount]', String(prop(ex, 'message'))); return; }
      if (!current.heir) { fail('[data-err-heir]', 'Indiquez l’adresse du wallet du bénéficiaire.'); return; }
      const c = ctx();
      if (bookOf(c).lookup(current.heir)) {
        fail('[data-err-heir]', 'Cette adresse appartient à CE wallet : le bénéficiaire doit avoir son propre wallet.');
        return;
      }
      const btn = find(fm, 'button[type="submit"]', HTMLButtonElement);
      busy = true; btn.disabled = true; btn.textContent = 'Compilation du contrat…';
      try {
        const choice = PERIODS.find((x) => x.id === period);
        // Chaque puce porte l'id d'une période.
        if (!choice) throw new TypeError("Cannot read properties of undefined (reading 'ms')");
        const periodMs = choice.ms;
        const params = await newDeadmanParams(walletOf(c), { heirAddress: current.heir, periodMs }, c.networkId);
        const built = await buildDeadman(params, c.networkId);
        btn.textContent = 'Estimation…';
        const plan = await prepareSend({
          connection, book: bookOf(c), to: built.address, amount: amountField().value, max: false, feeRate: await feeRate(), networkId: c.networkId, genesis: true,
        });
        busy = false;
        renderCreateReview({ plan, params, built });
      } catch (ex) {
        busy = false; btn.disabled = false; btn.textContent = 'Vérifier le dead man switch';
        const code = ex instanceof SendError ? ex.code : null;
        fail(code === 'amount' ? '[data-err-amount]' : code === 'heir' || code === 'recovery' ? '[data-err-heir]' : '[data-err]', errorMessage(ex));
      }
    });
  }

  function renderCreateReview({ plan, params, built }: CreateReview, message?: string): void {
    const u = unit();
    const draft = draftOf();
    const dm = deadmanRecord(params, built, { role: 'owner', heirAddress: draft.heir, amount: String(plan.received) } satisfies StoredDeadmanExtra);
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
    const fm = find(body, '[data-form]', HTMLFormElement);
    const btn = find(fm, 'button[type="submit"]', HTMLButtonElement);
    const ack = () => control(fm, 'ack', HTMLInputElement);
    const pwField = () => control(fm, 'pw', HTMLInputElement);
    ack().addEventListener('change', () => { btn.disabled = !ack().checked; });
    bindBackup(body, dm, plan.networkId);
    offerBiometric(fm);
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy || !ack().checked) return;
      const pw = pwField().value;
      pwField().value = '';
      if (!pw) return;
      busy = true; btn.disabled = true; btn.textContent = 'Signature et diffusion…';
      const c = ctx();
      const pending: StoredDeadman = { ...dm, status: 'pending' };
      saveDeadman(String(c.address), c.networkId, pending);
      try {
        const res = await executeSend({ connection, book: bookOf(c), plan, password: pw });
        const funded: StoredDeadman = { ...dm, status: 'funded', fundTxId: res.finalTxId, covenantId: res.covenantId ?? undefined };
        saveDeadman(String(c.address), c.networkId, funded);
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
        find(body, '[data-close]', HTMLElement).addEventListener('click', close);
      } catch (ex) {
        busy = false;
        if (!(prop(prop(ex, 'txids'), 'length'))) removeDeadman(String(c.address), c.networkId, dm.address);
        if (ex instanceof WrongPasswordError) {
          btn.disabled = false; btn.textContent = 'Signer et créer';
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
        const dm = await importBackup(text, c.networkId);
        const role = await roleOf(walletOf(c), dm);
        if (!role) throw new SendError('Ce wallet n’est ni le propriétaire ni le bénéficiaire de ce dead man switch. Import refusé.');
        const saved: StoredDeadman = { ...dm, role, status: 'funded' };
        saveDeadman(String(c.address), c.networkId, saved);
        busy = false;
        onChanged?.({});
        renderDetail({ ...dm, role });
      } catch (ex) {
        busy = false;
        renderImport(onBack, errorMessage(ex));
      }
    });
  }

  // --- Fiche ------------------------------------------------------------------------
  async function renderDetail(dm: StoredDeadman): Promise<void> {
    show('Dead man switch', '<section class="card prose"><p class="muted">Lecture du contrat…</p></section>', close);
    const c = ctx();
    let st: DeadmanState | null = null;
    let role: DeadmanRole | null = null;
    let error: string | null = null;
    try {
      role = await roleOf(walletOf(c), dm);
      if (!connection.isReady) throw new Error('Aucun nœud connecté.');
      st = await deadmanState(rpcFor(connection, 'getUtxosByAddresses'), dm);
    } catch (ex) { error = errorMessage(ex); }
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
              <input name="to" spellcheck="false" value="${escapeHtml(bookOf(c).currentReceive.address)}" required />
              <small class="muted">Par défaut, votre propre adresse de réception.</small>
              <small class="field-error" data-err-to hidden></small></label>
            ${scanButtonHtml('to', 'to')}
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
    const checkin = body.querySelector('[data-op="checkin"]');
    if (checkin instanceof HTMLButtonElement) checkin.addEventListener('click', () => startOp(dm, checkin, 'checkin'));
    const claim = body.querySelector('[data-op="claim"]');
    if (claim instanceof HTMLButtonElement) claim.addEventListener('click', () => startOp(dm, claim, 'claim'));
    const wf = body.querySelector('[data-wform]');
    if (wf instanceof HTMLFormElement) {
      bindAddressScans(wf, () => ctx().networkId); // destinataire par QR code
      const amountField = () => control(wf, 'amount', HTMLInputElement);
      find(wf, '[data-maxbtn]', HTMLElement).addEventListener('click', () => { amountField().value = 'max'; amountField().dataset.max = '1'; });
      amountField().addEventListener('input', () => { delete amountField().dataset.max; });
      wf.addEventListener('submit', (e) => { e.preventDefault(); startWithdraw(dm, wf); });
    }
    // Rafraîchit la fiche quand l'échéance (du bénéficiaire) arrive.
    if (st && !empty && role === 'heir' && !st.claimable.length) {
      const startedAt = Date.now();
      timer = setInterval(() => { if (waitMs - (Date.now() - startedAt) < -5_000) renderDetail(dm); }, 5000);
    }
  }

  async function startWithdraw(dm: StoredDeadman, wf: HTMLFormElement): Promise<void> {
    if (busy) return;
    all(wf, '.field-error, [data-err]', HTMLElement).forEach((x) => { x.hidden = true; });
    const c = ctx();
    const btn = find(wf, 'button[type="submit"]', HTMLButtonElement);
    const amountField = control(wf, 'amount', HTMLInputElement);
    const max = amountField.dataset.max === '1';
    let amount = 0n;
    let to: string;
    // parseKasAmount et validateRecipient ne lèvent que des SendError (message toujours présent).
    if (!max) { try { amount = parseKasAmount(amountField.value); } catch (ex) { fail('[data-err-amount]', String(prop(ex, 'message'))); return; } }
    try { to = await validateRecipient(control(wf, 'to', HTMLInputElement).value, c.networkId); } catch (ex) { fail('[data-err-to]', String(prop(ex, 'message'))); return; }
    if (to === dm.address) { fail('[data-err-to]', 'Pour renvoyer les fonds au contrat, utilisez « Je suis toujours là ».'); return; }
    busy = true; btn.disabled = true; btn.textContent = 'Préparation…';
    try {
      const plan = await planWithdraw({ connection, dm, networkId: c.networkId, feeRate: await feeRate(), amount, max, destination: to });
      busy = false;
      renderOpReview(plan, 'owner');
    } catch (ex) {
      busy = false; btn.disabled = false; btn.textContent = 'Vérifier le retrait';
      fail(ex instanceof SendError && ex.code === 'amount' ? '[data-err-amount]' : '[data-err]', errorMessage(ex));
    }
  }

  async function startOp(dm: StoredDeadman, btn: HTMLButtonElement, op: 'checkin' | 'claim'): Promise<void> {
    if (busy) return;
    const c = ctx();
    btn.disabled = true; const label = btn.textContent; btn.textContent = 'Préparation…';
    try {
      const args = { connection, dm, networkId: c.networkId, feeRate: await feeRate() };
      const plan = op === 'claim' ? await planClaim({ ...args, destination: bookOf(c).currentReceive.address }) : await planCheckin(args);
      renderOpReview(plan, op === 'claim' ? 'heir' : 'owner');
    } catch (ex) {
      btn.disabled = false; btn.textContent = label;
      const box = document.createElement('div');
      box.className = 'inline-error';
      box.textContent = errorMessage(ex);
      btn.after(box);
    }
  }

  function renderOpReview(plan: DeadmanPlan<StoredDeadman>, role: DeadmanRole, message?: string): void {
    const u = unit();
    const c = ctx();
    const book = bookOf(c);
    const per = inactivityText(plan.dm.inactivityDaa);
    const mine = book.lookup(plan.destination);
    const T = {
      checkin: { title: 'Signe de vie', head: 'Reste sous dead man switch', btn: 'Signer et confirmer', cls: 'btn-primary' },
      withdraw: { title: 'Confirmer le retrait', head: 'Le destinataire reçoit', btn: 'Signer et envoyer', cls: 'btn-primary' },
      claim: { title: 'Réclamer les fonds', head: 'Vous recevez', btn: 'Signer et réclamer', cls: 'btn-danger' },
    }[plan.op];
    const dest = plan.op === 'checkin' ? 'Vers le contrat lui-même'
      : plan.op === 'claim' ? `Vers votre adresse de réception n° ${book.currentReceive.index}` : mine ? 'Vers votre propre adresse' : 'Vers';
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
        const updated: StoredDeadman = { ...plan.dm, lastTxId: res.txid, lastOp: plan.op, ...(plan.op === 'checkin' ? { lastCheckin: Date.now() } : {}) };
        saveDeadman(String(cc.address), cc.networkId, updated);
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
        find(body, '[data-close]', HTMLElement).addEventListener('click', close);
      } catch (ex) {
        busy = false;
        if (ex instanceof WrongPasswordError) { renderOpReview(plan, role, 'Mot de passe incorrect. Rien n’a été signé.'); return; }
        if (ex instanceof SendError && ex.code === 'changed') { renderDetail(plan.dm); return; }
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
    openDetail(dm: StoredDeadman) {
      if (!el.hidden) return;
      el.hidden = false;
      renderDetail(dm);
    },
  };
}

function flowHtml(per = 'période'): string {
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

function backupFilename(dm: DeadmanRef): string {
  return `kcovenants-deadman-${dm.address.split(':')[1].slice(0, 10)}.json`;
}

function bindBackup(root: ParentNode, dm: DeadmanRef, networkId: string): void {
  bindBackupActions(root, { json: () => backupJson(dm, networkId), filename: backupFilename(dm), label: 'dead man switch' });
}
