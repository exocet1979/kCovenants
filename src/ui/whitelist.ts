// Interface de la liste blanche : création (1 à 3 destinations, clé de récupération → récapitulatif + mot de passe),
// fiche (solde, destinations), paiement vers une destination autorisée, récupération (wallet de récupération)
// et import d'une sauvegarde.
import { prepareSend, executeSend, getFeeTiers, parseKasAmount, validateRecipient, SendError } from '../wallet/send.ts';
import { WrongPasswordError } from '../wallet/vault-crypto.ts';
import { formatKas, unitFor } from '../wallet/balance.ts';
import {
  WHITELIST_SOURCE, sourceOf, MIN_AMOUNT, MAX_DESTINATIONS, PAY_MAX_INPUTS, buildWhitelist, newWhitelistParams, whitelistRecord,
  whitelistState, roleOf, planPay, planRecover, executeWithWallet, backupJson, importBackup,
} from '../covenants/whitelist.ts';
import { saveWhitelist, removeWhitelist } from '../covenants/registry.ts';
import { shortAddr } from './vault.ts';
import { covenantIdRows, genesisRow, doneRow, GENESIS_HINT } from './covenant-id.ts';
import { escapeHtml } from './status.ts';
import { backupActionsHtml, bindBackupActions } from './backup-file.ts';
import { offerBiometric } from './biometric.ts';
import { el as find, all as findAll, control } from './dom.ts';
import { bookOf, rpcFor, walletOf } from './context.ts';
import type { CovenantContext } from './context.ts';
import type { PreparedSend, SendConnection, SendResult } from '../wallet/send.ts';
import type { WhitelistParams, WhitelistPlan, WhitelistRef, WhitelistState } from '../covenants/whitelist.ts';
import type { VaultRole } from '../covenants/vault.ts';
import type { CompiledProgram } from '../covenants/program.ts';
import { errorMessage, hasFields, isArray, prop } from '../util/json.ts';
import { bindAddressScans, scanButtonHtml } from './qr-scanner.ts';

/** Fiche d'une liste blanche dans le registre local (données publiques uniquement). */
export interface StoredWhitelist extends WhitelistRef {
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
  /** Dernière opération envoyée depuis cet appareil (pay, recover). */
  readonly lastOp?: string;
}

/** Fiche lue dans le registre local (donnée non vérifiée) : true si elle a les champs d'une liste blanche, du bon type. */
export function isStoredWhitelist(v: unknown): v is StoredWhitelist {
  const role = prop(v, 'role');
  const allowed = prop(v, 'allowed');
  return hasFields(v,
    { address: 'string', ownerPubkey: 'string', recoveryPubkey: 'string', maxFee: 'amount' },
    { version: 'number', kind: 'string', recoveryAddress: 'string', amount: 'string', createdAt: 'number', imported: 'boolean', status: 'string', fundTxId: 'string', lastTxId: 'string', lastOp: 'string' },
    { covenantId: 'string' })
    && isArray(allowed) && allowed.every((d) => hasFields(d, { address: 'string', spk: 'string', label: 'string' }))
    && (role == null || role === 'owner' || role === 'recovery');
}

/** Événement transmis à l'app : dépôt (sent + plan PreparedSend), opération (whitelistOp + txid + plan) ou import ({}). */
export interface WhitelistChange {
  sent?: SendResult;
  plan?: PreparedSend | WhitelistPlan<StoredWhitelist>;
  whitelistOp?: WhitelistPlan['op'];
  txid?: string;
}

export interface WhitelistUI {
  openCreate(): void;
  openDetail(wl: StoredWhitelist): void;
}

/** Champs ajoutés par l'écran à la fiche d'une liste blanche créée ici. */
interface StoredWhitelistExtra { role: VaultRole; recoveryAddress: string; amount: string }

/** Destination saisie (adresse vide : case non remplie). */
interface DestDraft { address: string; label: string }

/** Saisie en cours du formulaire de création. */
interface WhitelistDraft { amount: string; recovery: string; dests: DestDraft[] }

/** Création vérifiée, présentée pour confirmation. */
interface CreateReview { plan: PreparedSend; params: WhitelistParams; built: CompiledProgram }

/** `form.<name>.value` d'un groupe de boutons radio (un seul bouton : l'élément lui-même). */
function radioValue(form: HTMLFormElement, name: string): string {
  const field = form.elements.namedItem(name);
  if (field instanceof RadioNodeList || field instanceof HTMLInputElement) return field.value;
  throw new TypeError("Cannot read properties of null (reading 'value')");
}

const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';

export function createWhitelistUI(root: HTMLElement, { connection, getContext, onChanged }: {
  connection: SendConnection;
  getContext: () => CovenantContext;
  onChanged?: (change: WhitelistChange) => void;
}): WhitelistUI {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Liste blanche');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-back aria-label="Retour">${BACK}</button>
        <h1 data-title>Liste blanche</h1>
        <span class="spacer"></span>
      </header>
      <div class="step-body" data-body></div>
    </div>`;
  root.appendChild(el);
  const body = find(el, '[data-body]', HTMLElement);
  const title = find(el, '[data-title]', HTMLElement);
  let busy = false;
  let back: (() => void) | null = null;

  const ctx = () => getContext(); // { wallet, book, networkId, address, balance }
  const unit = () => unitFor(ctx().networkId);
  const close = () => {
    if (busy) return;
    el.hidden = true;
    body.innerHTML = '';
  };
  find(el, '[data-back]', HTMLElement).addEventListener('click', () => { if (!busy) (back ?? close)(); });
  el.addEventListener('click', (e) => { if (e.target === el) close(); });
  const show = (t: string, html: string, onBack: (() => void) | null = null): void => {
    title.textContent = t;
    body.innerHTML = html;
    back = onBack;
  };
  const fail = (sel: string, msg: string): void => { const x = body.querySelector(sel); if (x instanceof HTMLElement) { x.hidden = false; x.textContent = msg; } };
  const feeRate = async (): Promise<number> => {
    const tiers = await getFeeTiers(rpcFor(connection, 'getFeeEstimate'));
    return (tiers.find((t) => t.id === 'normal') ?? tiers[0]).feeRate;
  };

  // --- Création -------------------------------------------------------------------
  let draft: WhitelistDraft | null = null;
  // Posé par le formulaire avant le récapitulatif.
  const draftOf = (): WhitelistDraft => { if (!draft) throw new TypeError("Cannot read properties of null (reading 'recovery')"); return draft; };

  function renderCreate(): void {
    const d: WhitelistDraft = draft ?? { amount: '', recovery: '', dests: [{ address: '', label: '' }, { address: '', label: '' }, { address: '', label: '' }] };
    const prefix = ctx().networkId.startsWith('testnet') ? 'kaspatest:' : 'kaspa:';
    show('Nouvelle liste blanche', `
      <section class="card prose tl-intro">
        ${flowHtml()}
        <p>Une <strong>liste blanche</strong> fixe à l’avance les seules adresses vers lesquelles ces fonds peuvent partir
          (par exemple votre cold wallet ou votre compte d’exchange). Même avec la clé de ce wallet, un voleur ne pourrait
          rien envoyer ailleurs. Une <strong>clé de récupération</strong>, gardée dans un autre wallet, peut tout rapatrier
          à tout moment, par exemple pour changer la liste.</p>
      </section>
      <form class="card form" data-form autocomplete="off" novalidate>
        <label class="field">
          <span>Montant à placer sous liste blanche (${unit()})</span>
          <input name="amount" inputmode="decimal" placeholder="0" value="${escapeHtml(d.amount)}" required />
          <small class="muted">Disponible : ${formatKas(ctx().balance)} ${unit()}</small>
          <small class="field-error" data-err-amount hidden></small>
        </label>
        <div class="field">
          <span>Destinations autorisées (1 à ${MAX_DESTINATIONS})</span>
          ${d.dests.map((x, i) => `
            <div class="wl-dest">
              <input name="label${i}" placeholder="Nom (facultatif), ex. Cold wallet" maxlength="40" value="${escapeHtml(x.label)}" />
              <input name="dest${i}" spellcheck="false" placeholder="${prefix}…" value="${escapeHtml(x.address)}" />
              ${scanButtonHtml(`dest${i}`, 'dest')}
            </div>`).join('')}
          <small class="muted">Ces adresses sont <strong>inscrites dans le contrat</strong> : impossible de les modifier ensuite
            (seule la clé de récupération peut sortir les fonds pour recréer une liste).</small>
          <small class="field-error" data-err-dest hidden></small>
        </div>
        <label class="field">
          <span>Clé de récupération : adresse d’un autre wallet</span>
          <input name="recovery" spellcheck="false" placeholder="${prefix}…" value="${escapeHtml(d.recovery)}" required />
          <small class="muted">L’<strong>adresse de réception n° 0</strong> d’un autre wallet kCovenants, gardé à part. Lui seul peut
            sortir les fonds vers une adresse hors liste.</small>
          <small class="field-error" data-err-recovery hidden></small>
        </label>
        ${scanButtonHtml('recovery', 'recovery')}
        <div class="inline-error" data-err hidden></div>
        <button class="btn btn-primary btn-block" type="submit">Vérifier la liste blanche</button>
      </form>
      <section class="card prose">
        <p class="muted small">Ce wallet est la clé de récupération d’une liste blanche ?</p>
        <button type="button" class="btn btn-ghost btn-sm" data-import>Importer une sauvegarde de liste blanche</button>
      </section>`);
    const fm = find(body, '[data-form]', HTMLFormElement);
    const amountField = () => control(fm, 'amount', HTMLInputElement);
    find(body, '[data-import]', HTMLElement).addEventListener('click', () => renderImport(renderCreate));
    bindAddressScans(fm, () => ctx().networkId); // adresses par QR code
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      findAll(body, '.field-error, [data-err]', HTMLElement).forEach((x) => { x.hidden = true; });
      const dests = d.dests.map((_, i) => ({ address: control(fm, `dest${i}`, HTMLInputElement).value.trim(), label: control(fm, `label${i}`, HTMLInputElement).value }));
      const current: WhitelistDraft = { amount: amountField().value, recovery: control(fm, 'recovery', HTMLInputElement).value.trim(), dests };
      draft = current;
      let amount: bigint;
      // parseKasAmount et validateRecipient ne lèvent que des SendError (message toujours présent).
      try { amount = parseKasAmount(amountField().value); } catch (ex) { fail('[data-err-amount]', String(prop(ex, 'message'))); return; }
      if (amount < MIN_AMOUNT) { fail('[data-err-amount]', 'Placez au moins 0,2 KAS.'); return; }
      const c = ctx();
      const filled = dests.filter((x) => x.address);
      if (!filled.length) { fail('[data-err-dest]', 'Indiquez au moins une destination autorisée.'); return; }
      for (const x of filled) {
        let a: string;
        try { a = await validateRecipient(x.address, c.networkId); } catch (ex) { fail('[data-err-dest]', `${shortAddr(x.address)} : ${String(prop(ex, 'message'))}`); return; }
        if (bookOf(c).lookup(a)) {
          fail('[data-err-dest]', 'Une destination appartient à CE wallet : un voleur de sa clé pourrait y envoyer les fonds puis les dépenser librement. Choisissez des adresses d’autres wallets.');
          return;
        }
      }
      if (!current.recovery) { fail('[data-err-recovery]', 'Indiquez l’adresse du wallet de récupération.'); return; }
      if (bookOf(c).lookup(current.recovery)) {
        fail('[data-err-recovery]', 'Cette adresse appartient à CE wallet : une même phrase protégerait les deux clés. Utilisez un autre wallet.');
        return;
      }
      const btn = find(fm, 'button[type="submit"]', HTMLButtonElement);
      busy = true; btn.disabled = true; btn.textContent = 'Compilation du contrat…';
      try {
        const params = await newWhitelistParams(walletOf(c), { recoveryAddress: current.recovery, destinations: filled }, c.networkId);
        const built = await buildWhitelist(params, c.networkId);
        btn.textContent = 'Estimation…';
        const plan = await prepareSend({
          connection, book: bookOf(c), to: built.address, amount: amountField().value, max: false, feeRate: await feeRate(), networkId: c.networkId, genesis: true,
        });
        busy = false;
        renderCreateReview({ plan, params, built });
      } catch (ex) {
        busy = false; btn.disabled = false; btn.textContent = 'Vérifier la liste blanche';
        const code = ex instanceof SendError ? ex.code : null;
        fail(code === 'amount' ? '[data-err-amount]' : code === 'dest' ? '[data-err-dest]' : code === 'recovery' ? '[data-err-recovery]' : '[data-err]', errorMessage(ex));
      }
    });
  }

  function renderCreateReview({ plan, params, built }: CreateReview, message?: string): void {
    const u = unit();
    const draft = draftOf();
    const wl = whitelistRecord(params, built, { role: 'owner', recoveryAddress: draft.recovery, amount: String(plan.received) } satisfies StoredWhitelistExtra);
    const feeTxt = `${formatKas(BigInt(params.maxFee))} ${u}`;
    show('Confirmer la liste blanche', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">Placés sous liste blanche</span>
          <strong>${formatKas(plan.received)} <em>${u}</em></strong>
        </div>
        ${flowHtml()}
        ${destListHtml(wl)}
        <ul class="rules">
          <li><strong>Dépense</strong> : avec ce wallet, uniquement vers ${wl.allowed.length > 1 ? `les ${wl.allowed.length} adresses` : 'l’adresse'} ci-dessus,
            à tout moment, sans plafond de montant. Le reste revient automatiquement sous liste blanche.</li>
          <li>Les frais de chaque paiement sont plafonnés à <strong>${escapeHtml(feeTxt)}</strong> par le contrat.</li>
          <li><strong>Récupération</strong> : le wallet de récupération peut, à tout moment, sortir tous les fonds vers n’importe quelle adresse.</li>
          <li>Si la clé de ce wallet est volée, le voleur ne peut envoyer les fonds que vers vos destinations : récupérez-les
            depuis le wallet de récupération.</li>
        </ul>
        <dl class="summary">
          <dt>Clé de récupération</dt><dd class="mono small" title="${escapeHtml(draft.recovery)}">${escapeHtml(shortAddr(draft.recovery))}</dd>
          <dt>Frais réseau</dt><dd>${formatKas(plan.fees)} ${u}</dd>
          <dt>Total débité</dt><dd><strong>${formatKas(plan.debited)} ${u}</strong></dd>
          <dt>Solde disponible après</dt><dd>${formatKas(plan.remaining)} ${u}</dd>
          <dt>Adresse du contrat</dt><dd class="mono small" title="${escapeHtml(built.address)}">${escapeHtml(shortAddr(built.address))}</dd>
          <dt>Réseau</dt><dd>${escapeHtml(plan.networkId)}</dd>
          ${genesisRow(plan)}
        </dl>
        ${GENESIS_HINT}
        <details class="source"><summary>Voir le contrat Silverscript</summary><pre class="mono small">${escapeHtml(WHITELIST_SOURCE)}</pre></details>
      </section>
      <section class="card prose">
        <strong>Sauvegarde de la liste blanche</strong>
        <p class="muted small">Indispensable : <strong>importez ce fichier dans le wallet de récupération</strong> (« + Liste blanche »
          → « Importer une sauvegarde »), sinon il ne pourra pas récupérer les fonds. Gardez-en une copie. Elle ne contient aucun secret.</p>
        ${backupActionsHtml({ compact: true })}
      </section>
      <form class="card form" data-form autocomplete="off">
        <label class="checks single"><input type="checkbox" name="ack" required />
          <span>J’ai vérifié les adresses autorisées : ce wallet ne pourra envoyer ces fonds que vers elles, et le wallet
            de récupération pourra les déplacer à tout moment.</span></label>
        <label class="field">
          <span>Mot de passe du wallet</span>
          <input type="password" name="pw" autocomplete="current-password" required />
        </label>
        <div class="inline-error" data-err ${message ? '' : 'hidden'}>${message ? escapeHtml(message) : ''}</div>
        <button class="btn btn-primary btn-block" type="submit" disabled>Signer et placer sous liste blanche</button>
      </form>`, () => renderCreate());
    const fm = find(body, '[data-form]', HTMLFormElement);
    const btn = find(fm, 'button[type="submit"]', HTMLButtonElement);
    const ack = () => control(fm, 'ack', HTMLInputElement);
    const pwField = () => control(fm, 'pw', HTMLInputElement);
    ack().addEventListener('change', () => { btn.disabled = !ack().checked; });
    bindBackup(body, wl, plan.networkId);
    offerBiometric(fm);
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy || !ack().checked) return;
      const pw = pwField().value;
      pwField().value = '';
      if (!pw) return;
      busy = true; btn.disabled = true; btn.textContent = 'Signature et diffusion…';
      const c = ctx();
      const pending: StoredWhitelist = { ...wl, status: 'pending' };
      saveWhitelist(String(c.address), c.networkId, pending);
      try {
        const res = await executeSend({ connection, book: bookOf(c), plan, password: pw });
        const funded: StoredWhitelist = { ...wl, status: 'funded', fundTxId: res.finalTxId, covenantId: res.covenantId ?? undefined };
        saveWhitelist(String(c.address), c.networkId, funded);
        busy = false;
        onChanged?.({ sent: res, plan });
        show('Liste blanche créée', `
          <section class="card prose done">
            <div class="done-icon">📋</div>
            <strong>${formatKas(plan.received)} ${u} sous liste blanche</strong>
            <p class="muted">Dernière étape : importez la sauvegarde dans le <strong>wallet de récupération</strong>.</p>
            ${backupActionsHtml()}
            <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.finalTxId)}</div></div>
        ${doneRow(res)}
            <button class="btn btn-primary btn-block" data-close>Terminé</button>
          </section>`, close);
        bindBackup(body, wl, c.networkId);
        find(body, '[data-close]', HTMLElement).addEventListener('click', close);
      } catch (ex) {
        busy = false;
        if (!(prop(prop(ex, 'txids'), 'length'))) removeWhitelist(String(c.address), c.networkId, wl.address);
        if (ex instanceof WrongPasswordError) {
          btn.disabled = false; btn.textContent = 'Signer et placer sous liste blanche';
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
    show('Importer une liste blanche', `
      <section class="card prose">
        <p>Choisissez le fichier <span class="mono small">kcovenants-liste-blanche-….json</span> exporté à la création. L’app recompile
          le contrat et vérifie son adresse avant de l’ajouter.</p>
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
        const wl = await importBackup(text, c.networkId);
        const role = await roleOf(walletOf(c), wl);
        if (!role) throw new SendError('Ce wallet n’est ni le propriétaire ni la clé de récupération de cette liste blanche. Import refusé.');
        const saved: StoredWhitelist = { ...wl, role, status: 'funded' };
        saveWhitelist(String(c.address), c.networkId, saved);
        busy = false;
        onChanged?.({});
        renderDetail({ ...wl, role });
      } catch (ex) {
        busy = false;
        renderImport(onBack, errorMessage(ex));
      }
    });
  }

  // --- Fiche ------------------------------------------------------------------------
  async function renderDetail(wl: StoredWhitelist): Promise<void> {
    show('Liste blanche', '<section class="card prose"><p class="muted">Lecture de la liste blanche…</p></section>', close);
    const c = ctx();
    let st: WhitelistState | null = null;
    let role: VaultRole | null = null;
    let error: string | null = null;
    try {
      role = await roleOf(walletOf(c), wl);
      if (!connection.isReady) throw new Error('Aucun nœud connecté.');
      st = await whitelistState(rpcFor(connection, 'getUtxosByAddresses'), wl);
    } catch (ex) { error = errorMessage(ex); }
    const u = unit();
    const empty = st && st.total === 0n;

    let actions = '';
    if (st && !empty) {
      if (role === 'owner') {
        actions = `<form class="card form" data-pform autocomplete="off" novalidate>
            <strong>Payer une destination autorisée</strong>
            <div class="field"><span>Destination</span>
              <div class="wl-choices">
                ${wl.allowed.map((d, i) => `<label class="wl-choice"><input type="radio" name="dest" value="${i}" ${i === 0 ? 'checked' : ''} />
                  <span><strong>${escapeHtml(d.label || `Destination ${i + 1}`)}</strong><small class="mono">${escapeHtml(shortAddr(d.address))}</small></span></label>`).join('')}
              </div>
            </div>
            <label class="field"><span>Montant reçu par la destination (${u})</span>
              <input name="amount" inputmode="decimal" placeholder="0" required />
              <button type="button" class="btn btn-ghost btn-sm" data-allbtn>Tout envoyer</button>
              <small class="muted">Frais en plus${st.entries.length > PAY_MAX_INPUTS ? ` ; au plus ${PAY_MAX_INPUTS} dépôts par paiement` : ''}.</small>
              <small class="field-error" data-err-amount hidden></small></label>
            <div class="inline-error" data-err hidden></div>
            <button class="btn btn-primary btn-block" type="submit">Vérifier le paiement</button>
          </form>`;
      } else if (role === 'recovery') {
        actions = `<section class="card form">
          <button class="btn btn-danger btn-block" data-op="recover">Récupérer tous les fonds vers ce wallet</button>
          <p class="hint">Avec la clé de récupération, vers une adresse hors liste, à tout moment.</p>
        </section>`;
      }
    }

    show('Liste blanche', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">${empty ? 'Liste blanche vide' : 'Sous liste blanche'}</span>
          <strong>${st ? formatKas(st.total) : '—'} <em>${u}</em></strong>
        </div>
        ${flowHtml()}
        ${destListHtml(wl)}
        <dl class="summary">
          <dt>Ce wallet</dt><dd>${role === 'owner' ? 'Propriétaire' : role === 'recovery' ? 'Clé de récupération' : '—'}</dd>
          <dt>Frais max. par paiement</dt><dd>${formatKas(BigInt(wl.maxFee))} ${u}</dd>
          ${st && st.entries.length > 1 ? `<dt>Dépôts séparés</dt><dd>${st.entries.length}</dd>` : ''}
          <dt>Adresse du contrat</dt><dd class="mono small" title="${escapeHtml(wl.address)}">${escapeHtml(shortAddr(wl.address))}</dd>
          ${covenantIdRows(wl, st?.entries ?? null)}
          ${wl.recoveryAddress ? `<dt>Récupération</dt><dd class="mono small" title="${escapeHtml(wl.recoveryAddress)}">${escapeHtml(shortAddr(wl.recoveryAddress))}</dd>` : ''}
          ${wl.lastTxId ? `<dt>Dernière opération</dt><dd class="mono small">${escapeHtml(wl.lastTxId.slice(0, 16))}…</dd>` : ''}
        </dl>
        ${error ? `<div class="inline-error">${escapeHtml(error)}</div>` : ''}
        <details class="source"><summary>Voir le contrat Silverscript</summary><pre class="mono small">${escapeHtml(sourceOf(wl))}</pre></details>
        <strong class="small">Sauvegarde (.json)</strong>
        ${backupActionsHtml({ compact: true })}
      </section>
      ${actions}`, close);
    bindBackup(body, wl, c.networkId);
    const recover = body.querySelector('[data-op="recover"]');
    if (recover instanceof HTMLButtonElement) recover.addEventListener('click', () => startRecover(wl, recover));
    const pf = body.querySelector('[data-pform]');
    if (pf instanceof HTMLFormElement) {
      let all = false;
      // Le formulaire de paiement n'est affiché qu'avec un état lu (st).
      const state = st;
      const amountField = () => control(pf, 'amount', HTMLInputElement);
      find(pf, '[data-allbtn]', HTMLElement).addEventListener('click', () => {
        all = true;
        if (!state) throw new TypeError("Cannot read properties of null (reading 'payable')");
        amountField().value = formatKas(state.payable).replace(/\s/g, '');
        amountField().readOnly = true;
      });
      amountField().addEventListener('focus', () => { if (all) { all = false; amountField().readOnly = false; amountField().select(); } });
      pf.addEventListener('submit', (e) => { e.preventDefault(); startPay(wl, pf, all); });
    }
  }

  async function startPay(wl: StoredWhitelist, pf: HTMLFormElement, all: boolean): Promise<void> {
    if (busy) return;
    findAll(pf, '.field-error, [data-err]', HTMLElement).forEach((x) => { x.hidden = true; });
    const c = ctx();
    const btn = find(pf, 'button[type="submit"]', HTMLButtonElement);
    const dest = wl.allowed[Number(radioValue(pf, 'dest'))];
    let amount = 0n;
    if (!all) { try { amount = parseKasAmount(control(pf, 'amount', HTMLInputElement).value); } catch (ex) { fail('[data-err-amount]', String(prop(ex, 'message'))); return; } }
    busy = true; btn.disabled = true; btn.textContent = 'Préparation…';
    try {
      const plan = await planPay({ connection, wl, networkId: c.networkId, feeRate: await feeRate(), amount, max: all, destination: dest.address });
      busy = false;
      renderOpReview(plan, 'owner');
    } catch (ex) {
      busy = false; btn.disabled = false; btn.textContent = 'Vérifier le paiement';
      fail(ex instanceof SendError && ex.code === 'amount' ? '[data-err-amount]' : '[data-err]', errorMessage(ex));
    }
  }

  async function startRecover(wl: StoredWhitelist, btn: HTMLButtonElement): Promise<void> {
    const c = ctx();
    btn.disabled = true; const label = btn.textContent; btn.textContent = 'Préparation…';
    try {
      const plan = await planRecover({ connection, wl, networkId: c.networkId, feeRate: await feeRate(), destination: bookOf(c).currentReceive.address });
      renderOpReview(plan, 'recovery');
    } catch (ex) {
      btn.disabled = false; btn.textContent = label;
      const box = document.createElement('div');
      box.className = 'inline-error';
      box.textContent = errorMessage(ex);
      btn.after(box);
    }
  }

  function renderOpReview(plan: WhitelistPlan<StoredWhitelist>, role: VaultRole, message?: string): void {
    const u = unit();
    const c = ctx();
    const p = plan.op === 'pay';
    // Seul un paiement peut replier un petit reste dans les frais.
    const fold = plan.op === 'pay' ? plan.fold : undefined;
    const dest = p ? plan.wl.allowed.find((d) => d.address === plan.destination) : null;
    show(p ? 'Confirmer le paiement' : 'Récupérer les fonds', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">${p ? 'La destination reçoit' : 'Vous récupérez'}</span>
          <strong>${formatKas(plan.amount)} <em>${u}</em></strong>
        </div>
        <div class="field"><span class="muted">${p ? `Vers ${escapeHtml(dest?.label || 'la destination autorisée')}`
          : `Vers votre adresse de réception n° ${bookOf(c).currentReceive.index} (wallet de récupération)`}</span>
          <div class="address mono small">${escapeHtml(plan.destination)}</div></div>
        <dl class="summary">
          <dt>Frais réseau</dt><dd>${formatKas(plan.fee)} ${u}</dd>
          ${p ? `<dt>Reste sous liste blanche</dt><dd>${formatKas(plan.change)} ${u}</dd>` : `<dt>Montant concerné</dt><dd>${formatKas(plan.total)} ${u}</dd>`}
          <dt>Contrat</dt><dd class="mono small">${escapeHtml(shortAddr(plan.wl.address))}</dd>
        </dl>
        ${fold ? '<p class="hint">Le petit reste (moins de 0,2 KAS) part en frais réseau.</p>' : ''}
        ${p ? '' : '<p class="hint">Tous les fonds de la liste blanche quittent le contrat vers ce wallet.</p>'}
        ${plan.skipped ? `<p class="inline-warn">${plan.skipped} dépôt(s) ne sont pas inclus dans cette transaction : relancez l’opération ensuite.</p>` : ''}
        <p class="hint">Signature avec la clé de votre adresse de réception n° 0 (${role === 'recovery' ? 'clé de récupération' : 'propriétaire'}).</p>
      </section>
      <form class="card form" data-form autocomplete="off">
        <label class="field"><span>Mot de passe du wallet</span>
          <input type="password" name="pw" autocomplete="current-password" required /></label>
        <div class="inline-error" data-err ${message ? '' : 'hidden'}>${message ? escapeHtml(message) : ''}</div>
        <button class="btn ${p ? 'btn-primary' : 'btn-danger'} btn-block" type="submit">${p ? 'Signer et payer' : 'Signer et récupérer'}</button>
      </form>`, () => renderDetail(plan.wl));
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
        const updated: StoredWhitelist = { ...plan.wl, lastTxId: res.txid, lastOp: plan.op };
        saveWhitelist(String(cc.address), cc.networkId, updated);
        onChanged?.({ whitelistOp: plan.op, txid: res.txid, plan });
        show('Opération envoyée', `
          <section class="card prose done">
            <div class="done-icon">✅</div>
            <strong>${p ? 'Paiement envoyé' : 'Fonds récupérés'}</strong>
            <p class="muted">${p ? `${formatKas(plan.amount)} ${u} envoyés.` : 'Le solde se met à jour dès l’inclusion de la transaction.'}</p>
            <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.txid)}</div></div>
            <button class="btn btn-primary btn-block" data-close>Terminé</button>
          </section>`, close);
        find(body, '[data-close]', HTMLElement).addEventListener('click', close);
      } catch (ex) {
        busy = false;
        if (ex instanceof WrongPasswordError) { renderOpReview(plan, role, 'Mot de passe incorrect. Rien n’a été signé.'); return; }
        if (ex instanceof SendError && ex.code === 'changed') { renderDetail(plan.wl); return; }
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
    openDetail(wl: StoredWhitelist) {
      if (!el.hidden) return;
      el.hidden = false;
      renderDetail(wl);
    },
  };
}

function flowHtml(): string {
  return `
    <div class="vault-flow" aria-hidden="true">
      <span class="vf-step">📋<small>Sous liste<br>blanche</small></span>
      <span class="vf-arrow"></span>
      <span class="vf-step">✅<small>Uniquement vers<br>vos destinations</small></span>
      <span class="vf-arrow"></span>
      <span class="vf-step">🔁<small>Le reste<br>reste protégé</small></span>
      <span class="vf-recover">🛟 La clé de récupération peut tout rapatrier à tout moment</span>
    </div>`;
}

function destListHtml(wl: WhitelistRef): string {
  return `
    <ol class="wl-list">
      ${wl.allowed.map((d, i) => `<li><strong>${escapeHtml(d.label || `Destination ${i + 1}`)}</strong>
        <span class="mono small" title="${escapeHtml(d.address)}">${escapeHtml(d.address)}</span></li>`).join('')}
    </ol>`;
}

function backupFilename(wl: WhitelistRef): string {
  return `kcovenants-liste-blanche-${wl.address.split(':')[1].slice(0, 10)}.json`;
}

function bindBackup(root: ParentNode, wl: WhitelistRef, networkId: string): void {
  bindBackupActions(root, { json: () => backupJson(wl, networkId), filename: backupFilename(wl), label: 'liste blanche' });
}

