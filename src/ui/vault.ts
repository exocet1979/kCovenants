// Interface du vault avec clé de récupération :
// création (paramètres → récapitulatif + mot de passe → résultat), fiche (état, sauvegarde),
// opérations (lancer un retrait, finaliser, récupérer) et import d'une sauvegarde (wallet de récupération).
import { prepareSend, executeSend, getFeeTiers, parseKasAmount, SendError } from '../wallet/send.ts';
import { WrongPasswordError } from '../wallet/vault-crypto.ts';
import { formatKas, unitFor } from '../wallet/balance.ts';
import {
  VAULT_SOURCE, sourceOf, buildVault, newVaultParams, vaultRecord, vaultState, roleOf, planUnvault, planComplete, planRecover,
  executeWithWallet, backupJson, importBackup, daaToMs,
} from '../covenants/vault.ts';
import { saveVault, removeVault } from '../covenants/registry.ts';
import { longDate, relative } from './timelock.ts';
import { covenantIdRows, genesisRow, doneRow, GENESIS_HINT } from './covenant-id.ts';
import { escapeHtml } from './status.ts';
import { backupActionsHtml, bindBackupActions } from './backup-file.ts';
import { offerBiometric } from './biometric.ts';
import { el as find, all, control } from './dom.ts';
import { bookOf, rpcFor, walletOf } from './context.ts';
import type { CovenantContext } from './context.ts';
import type { PreparedSend, SendConnection, SendResult } from '../wallet/send.ts';
import type { BuiltVault, VaultParams, VaultPlan, VaultRef, VaultRole, VaultState } from '../covenants/vault.ts';
import { errorMessage, hasFields, prop } from '../util/json.ts';
import { bindAddressScans, scanButtonHtml } from './qr-scanner.ts';

/** Fiche d'un vault dans le registre local (données publiques uniquement). */
export interface StoredVault extends VaultRef {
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
  /** Dernière opération envoyée depuis cet appareil (unvault, complete, recover). */
  readonly lastOp?: string;
}

/** Fiche lue dans le registre local (donnée non vérifiée) : true si elle a les champs d'un vault, du bon type. */
export function isStoredVault(v: unknown): v is StoredVault {
  const role = prop(v, 'role');
  return hasFields(v,
    { address: 'string', unvaultingAddress: 'string', ownerPubkey: 'string', recoveryPubkey: 'string', delayDaa: 'number', maxFee: 'amount' },
    { version: 'number', kind: 'string', recoveryAddress: 'string', amount: 'string', createdAt: 'number', imported: 'boolean', status: 'string', fundTxId: 'string', lastTxId: 'string', lastOp: 'string' },
    { covenantId: 'string' })
    && (role == null || role === 'owner' || role === 'recovery');
}

/** Événement transmis à l'app : dépôt (sent + plan), opération (vaultOp + txid) ou import ({}). */
export interface VaultChange {
  sent?: SendResult;
  plan?: PreparedSend;
  vaultOp?: VaultPlan['op'];
  txid?: string;
}

export interface VaultUI {
  openCreate(): void;
  openDetail(vault: StoredVault): void;
}

/** Champs ajoutés par l'écran à la fiche d'un vault créé ici. */
interface StoredVaultExtra { role: VaultRole; recoveryAddress: string; amount: string }

/** Saisie en cours du formulaire de création. */
interface VaultDraft { amount: string; recovery: string; delay: string }

/** Création vérifiée, présentée pour confirmation. */
interface CreateReview { plan: PreparedSend; params: VaultParams; built: BuiltVault }

const DELAYS = [
  { id: '10m', label: '10 min', ms: 10 * 60_000, hint: 'pour tester' },
  { id: '1h', label: '1 heure', ms: 3_600_000 },
  { id: '1d', label: '24 heures', ms: 86_400_000 },
  { id: '3d', label: '3 jours', ms: 3 * 86_400_000 },
  { id: '7d', label: '7 jours', ms: 7 * 86_400_000 },
];

const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';

export function createVaultUI(root: HTMLElement, { connection, getContext, onChanged }: {
  connection: SendConnection;
  getContext: () => CovenantContext;
  onChanged?: (change: VaultChange) => void;
}): VaultUI {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Vault');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-back aria-label="Retour">${BACK}</button>
        <h1 data-title>Vault</h1>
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

  // --- Création : paramètres --------------------------------------------------
  let draft: VaultDraft | null = null; // { amount, recovery, delay }
  // Posé par le formulaire avant le récapitulatif.
  const draftOf = (): VaultDraft => { if (!draft) throw new TypeError("Cannot read properties of null (reading 'recovery')"); return draft; };

  function renderCreate(): void {
    const d: VaultDraft = draft ?? { amount: '', recovery: '', delay: '1d' };
    show('Nouveau vault', `
      <section class="card prose tl-intro">
        ${flowSvg()}
        <p>Un <strong>vault</strong> protège des fonds contre le vol de la clé de ce wallet. Pour les dépenser, il faut
          d’abord <strong>lancer un retrait</strong>, puis attendre un <strong>délai d’opposition</strong>. Pendant ce délai,
          une <strong>clé de récupération</strong>, gardée dans un autre wallet, peut rapatrier les fonds.</p>
      </section>
      <form class="card form" data-form autocomplete="off" novalidate>
        <label class="field">
          <span>Montant à placer au coffre (${unit()})</span>
          <input name="amount" inputmode="decimal" placeholder="0" value="${escapeHtml(d.amount)}" required />
          <small class="muted">Disponible : ${formatKas(ctx().balance)} ${unit()}</small>
          <small class="field-error" data-err-amount hidden></small>
        </label>
        <label class="field">
          <span>Clé de récupération : adresse d’un autre wallet</span>
          <input name="recovery" spellcheck="false" placeholder="${ctx().networkId.startsWith('testnet') ? 'kaspatest:' : 'kaspa:'}…" value="${escapeHtml(d.recovery)}" required />
          <small class="muted">Indiquez l’<strong>adresse de réception n° 0</strong> d’un autre wallet kCovenants, idéalement sur un
            autre appareil, avec sa propre phrase gardée à part. Seul ce wallet pourra récupérer les fonds.</small>
          <small class="field-error" data-err-recovery hidden></small>
        </label>
        ${scanButtonHtml('recovery', 'recovery')}
        <div class="field">
          <span>Délai d’opposition</span>
          <div class="chips" data-delays>
            ${DELAYS.map((x) => `<button type="button" class="chip ${x.id === d.delay ? 'on' : ''}" data-delay="${x.id}">${x.label}${x.hint ? `<small>${x.hint}</small>` : ''}</button>`).join('')}
          </div>
          <small class="muted">Temps pendant lequel un retrait peut être annulé par la clé de récupération. Plus il est long,
            plus vous avez le temps de réagir, mais plus vos retraits sont lents.</small>
        </div>
        <div class="inline-error" data-err hidden></div>
        <button class="btn btn-primary btn-block" type="submit">Vérifier le vault</button>
      </form>
      <section class="card prose">
        <p class="muted small">Ce wallet est la clé de récupération d’un vault ?</p>
        <button type="button" class="btn btn-ghost btn-sm" data-import>Importer une sauvegarde de vault</button>
      </section>`);
    const fm = find(body, '[data-form]', HTMLFormElement);
    const amountField = () => control(fm, 'amount', HTMLInputElement);
    const recoveryField = () => control(fm, 'recovery', HTMLInputElement);
    bindAddressScans(fm, () => ctx().networkId); // adresses par QR code
    find(body, '[data-import]', HTMLElement).addEventListener('click', () => renderImport(renderCreate));
    all(body, '[data-delay]', HTMLElement).forEach((b) => b.addEventListener('click', () => {
      all(body, '[data-delay]', HTMLElement).forEach((x) => x.classList.toggle('on', x === b));
    }));
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      all(body, '.field-error, [data-err]', HTMLElement).forEach((x) => { x.hidden = true; });
      const on = body.querySelector('[data-delay].on');
      const delay = (on instanceof HTMLElement ? on.dataset.delay : undefined) ?? '1d';
      const current: VaultDraft = { amount: amountField().value, recovery: recoveryField().value.trim(), delay };
      draft = current;
      // parseKasAmount ne lève que des SendError (message toujours présent).
      try { parseKasAmount(amountField().value); } catch (ex) { fail('[data-err-amount]', String(prop(ex, 'message'))); return; }
      if (!current.recovery) { fail('[data-err-recovery]', 'Indiquez l’adresse du wallet de récupération.'); return; }
      const c = ctx();
      if (bookOf(c).lookup(current.recovery)) {
        fail('[data-err-recovery]', 'Cette adresse appartient à CE wallet : une même phrase protégerait les deux clés. Utilisez un autre wallet.');
        return;
      }
      const btn = find(fm, 'button[type="submit"]', HTMLButtonElement);
      busy = true; btn.disabled = true; btn.textContent = 'Compilation du contrat…';
      try {
        const choice = DELAYS.find((x) => x.id === delay);
        // Chaque puce porte l'id d'un délai.
        if (!choice) throw new TypeError("Cannot read properties of undefined (reading 'ms')");
        const delayMs = choice.ms;
        const params = await newVaultParams(walletOf(c), current.recovery, delayMs, c.networkId);
        const built = await buildVault(params, c.networkId);
        btn.textContent = 'Estimation…';
        const plan = await prepareSend({
          connection, book: bookOf(c), to: built.vaultAddress, amount: amountField().value, max: false, feeRate: await feeRate(), networkId: c.networkId, genesis: true,
        });
        busy = false;
        renderCreateReview({ plan, params, built });
      } catch (ex) {
        busy = false; btn.disabled = false; btn.textContent = 'Vérifier le vault';
        const target = ex instanceof SendError && ex.code === 'amount' ? '[data-err-amount]'
          : ex instanceof SendError && ex.code === 'recovery' ? '[data-err-recovery]' : '[data-err]';
        fail(target, errorMessage(ex));
      }
    });
  }

  // --- Création : récapitulatif + confirmation --------------------------------
  function renderCreateReview({ plan, params, built }: CreateReview, message?: string): void {
    const u = unit();
    const draft = draftOf();
    const vault = vaultRecord(params, built, { role: 'owner', recoveryAddress: draft.recovery, amount: String(plan.received) } satisfies StoredVaultExtra);
    const delayTxt = durationText(daaToMs(params.delayDaa));
    show('Confirmer le vault', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">Placés au coffre</span>
          <strong>${formatKas(plan.received)} <em>${u}</em></strong>
        </div>
        ${flowSvg(delayTxt)}
        <ul class="rules">
          <li><strong>Retrait</strong> : avec ce wallet, en deux temps. Vous lancez le retrait, puis vous le finalisez
            vers l’adresse de votre choix après <strong>${escapeHtml(delayTxt)}</strong>.</li>
          <li><strong>Récupération</strong> : le wallet de récupération peut, <strong>à tout moment</strong>, déplacer tous les
            fonds du vault vers l’adresse de son choix, y compris pendant un retrait en cours.</li>
          <li>Si la clé de ce wallet est volée, le voleur doit lui aussi lancer un retrait et attendre le délai : surveillez
            le vault depuis le wallet de récupération et récupérez les fonds à temps.</li>
          <li>Si vous perdez la clé de récupération, vos retraits restent possibles avec ce wallet, sans protection.</li>
        </ul>
        <dl class="summary">
          <dt>Délai d’opposition</dt><dd>${escapeHtml(delayTxt)} (${params.delayDaa.toLocaleString('fr-FR')} DAA)</dd>
          <dt>Clé de récupération</dt><dd class="mono small" title="${escapeHtml(draft.recovery)}">${escapeHtml(shortAddr(draft.recovery))}</dd>
          <dt>Frais réseau</dt><dd>${formatKas(plan.fees)} ${u}</dd>
          <dt>Total débité</dt><dd><strong>${formatKas(plan.debited)} ${u}</strong></dd>
          <dt>Solde disponible après</dt><dd>${formatKas(plan.remaining)} ${u}</dd>
          <dt>Adresse du vault</dt><dd class="mono small" title="${escapeHtml(built.vaultAddress)}">${escapeHtml(shortAddr(built.vaultAddress))}</dd>
          <dt>Réseau</dt><dd>${escapeHtml(plan.networkId)}</dd>
          ${genesisRow(plan)}
        </dl>
        ${GENESIS_HINT}
        <details class="source"><summary>Voir le contrat Silverscript</summary><pre class="mono small">${escapeHtml(VAULT_SOURCE)}</pre></details>
      </section>
      <section class="card prose">
        <strong>Sauvegarde du vault</strong>
        <p class="muted small">Indispensable : <strong>importez ce fichier dans le wallet de récupération</strong> (bouton « + Vault »
          → « Importer une sauvegarde »), sinon il ne pourra ni surveiller ni récupérer les fonds. Gardez-en aussi une copie :
          avec la phrase, elle permet de retrouver le vault si ce navigateur est effacé. Elle ne contient aucun secret.</p>
        ${backupActionsHtml({ compact: true })}
      </section>
      <form class="card form" data-form autocomplete="off">
        <label class="checks single"><input type="checkbox" name="ack" required />
          <span>J’ai compris : retirer ces fonds demandera ${escapeHtml(delayTxt)} d’attente, et le wallet de récupération
            pourra les déplacer à tout moment.</span></label>
        <label class="field">
          <span>Mot de passe du wallet</span>
          <input type="password" name="pw" autocomplete="current-password" required />
        </label>
        <div class="inline-error" data-err ${message ? '' : 'hidden'}>${message ? escapeHtml(message) : ''}</div>
        <button class="btn btn-primary btn-block" type="submit" disabled>Signer et placer au coffre</button>
      </form>`, () => renderCreate());
    const fm = find(body, '[data-form]', HTMLFormElement);
    const btn = find(fm, 'button[type="submit"]', HTMLButtonElement);
    const ack = () => control(fm, 'ack', HTMLInputElement);
    const pwField = () => control(fm, 'pw', HTMLInputElement);
    ack().addEventListener('change', () => { btn.disabled = !ack().checked; });
    bindBackup(body, vault, plan.networkId);
    offerBiometric(fm);
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy || !ack().checked) return;
      const pw = pwField().value;
      pwField().value = '';
      if (!pw) return;
      busy = true; btn.disabled = true; btn.textContent = 'Signature et diffusion…';
      const c = ctx();
      // Enregistré AVANT la diffusion : si la page se ferme ensuite, le vault reste retrouvable.
      const pending: StoredVault = { ...vault, status: 'pending' };
      saveVault(String(c.address), c.networkId, pending);
      try {
        const res = await executeSend({ connection, book: bookOf(c), plan, password: pw });
        const funded: StoredVault = { ...vault, status: 'funded', fundTxId: res.finalTxId, covenantId: res.covenantId ?? undefined };
        saveVault(String(c.address), c.networkId, funded);
        busy = false;
        onChanged?.({ sent: res, plan });
        renderCreateDone(vault, res);
      } catch (ex) {
        busy = false;
        if (!(prop(prop(ex, 'txids'), 'length'))) removeVault(String(c.address), c.networkId, vault.address);
        if (ex instanceof WrongPasswordError) {
          btn.disabled = false; btn.textContent = 'Signer et placer au coffre';
          fail('[data-err]', 'Mot de passe incorrect. Rien n’a été signé.');
          pwField().focus();
          return;
        }
        if (ex instanceof SendError && ex.code === 'changed') { renderCreate(); return; }
        renderCreateReview({ plan, params, built }, errorMessage(ex));
      }
    });
  }

  function renderCreateDone(vault: StoredVault & { readonly amount: string }, res: SendResult): void {
    show('Vault créé', `
      <section class="card prose done">
        <div class="done-icon">🏦</div>
        <strong>${formatKas(BigInt(vault.amount))} ${unit()} au coffre</strong>
        <p class="muted">Dernière étape : importez la sauvegarde dans le <strong>wallet de récupération</strong>, pour qu’il
          puisse surveiller et protéger ce vault.</p>
        ${backupActionsHtml()}
        <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.finalTxId)}</div></div>
        ${doneRow(res)}
        <button class="btn btn-primary btn-block" data-close>Terminé</button>
      </section>`, close);
    bindBackup(body, vault, ctx().networkId);
    find(body, '[data-close]', HTMLElement).addEventListener('click', close);
  }

  // --- Import d'une sauvegarde (wallet de récupération, ou restauration) --------------
  function renderImport(onBack: () => void = close, message?: string): void {
    show('Importer un vault', `
      <section class="card prose">
        <p>Choisissez le fichier de sauvegarde <span class="mono small">kcovenants-vault-….json</span> exporté à la création du vault.
          L’app recompile le contrat et vérifie ses adresses avant de l’ajouter.</p>
        <p class="muted small">Ce wallet doit être le propriétaire ou la clé de récupération du vault (adresse de réception n° 0).</p>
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
        const vault = await importBackup(text, c.networkId);
        const role = await roleOf(walletOf(c), vault);
        if (!role) throw new SendError('Ce wallet n’est ni le propriétaire ni la clé de récupération de ce vault. Import refusé.');
        const saved: StoredVault = { ...vault, role, status: 'funded' };
        saveVault(String(c.address), c.networkId, saved);
        busy = false;
        onChanged?.({});
        renderDetail({ ...vault, role });
      } catch (ex) {
        busy = false;
        renderImport(onBack, errorMessage(ex));
      }
    });
  }

  // --- Fiche d'un vault -----------------------------------------------------------
  async function renderDetail(vault: StoredVault): Promise<void> {
    show('Vault', '<section class="card prose"><p class="muted">Lecture du vault…</p></section>', close);
    const c = ctx();
    let st: VaultState | null = null;
    let role: VaultRole | null = null;
    let error: string | null = null;
    try {
      role = await roleOf(walletOf(c), vault);
      if (!connection.isReady) throw new Error('Aucun nœud connecté.');
      st = await vaultState(rpcFor(connection, 'getUtxosByAddresses'), vault);
    } catch (ex) { error = errorMessage(ex); }
    const u = unit();
    const delayTxt = durationText(daaToMs(vault.delayDaa));
    const vaulted = st?.vaulted.total ?? null;
    const unv = st?.unvaulting.total ?? null;
    const pending = unv != null && unv > 0n;
    const matured = st ? st.unvaulting.maturedTotal : 0n;
    const leftMs = st ? daaToMs(st.unvaulting.remainingDaa) : 0;
    const empty = st && vaulted === 0n && unv === 0n;

    let actions = '';
    if (st && !empty) {
      if (role === 'owner') {
        actions = `<section class="card form">
          ${vaulted !== null && vaulted > 0n ? `<button class="btn btn-primary btn-block" data-op="unvault">Lancer un retrait (${formatKas(vaulted)} ${u})</button>
            <p class="hint">Les fonds passent en « retrait en cours ». Vous pourrez les envoyer où vous voulez après ${escapeHtml(delayTxt)}.</p>` : ''}
          ${pending ? (matured > 0n
            ? `<button class="btn btn-primary btn-block" data-op="complete">Finaliser le retrait vers mon wallet</button>`
            : `<button class="btn btn-primary btn-block" disabled>Finaliser (disponible ${escapeHtml(relative(leftMs))})</button>`) : ''}
        </section>`;
      } else if (role === 'recovery') {
        actions = `<section class="card form">
          <button class="btn ${pending ? 'btn-danger' : 'btn-primary'} btn-block" data-op="recover">Récupérer tous les fonds vers ce wallet</button>
          <p class="hint">Avec la clé de récupération, à tout moment, y compris pendant un retrait en cours.</p>
        </section>`;
      }
    }

    show('Vault', `
      ${pending ? `<section class="card ${role === 'recovery' ? 'error-card' : 'prose'}">
        <strong>⚠️ Retrait en cours : ${formatKas(unv)} ${u}</strong>
        <p class="small">${matured === unv ? 'Le délai d’opposition est écoulé : le propriétaire peut finaliser le retrait.'
          : `Finalisable par le propriétaire ${escapeHtml(relative(leftMs))}.`}
          ${role === 'recovery' ? ' Si ce retrait n’est pas voulu, récupérez les fonds maintenant.' : ' La clé de récupération peut encore l’annuler.'}</p>
      </section>` : ''}
      <section class="card review">
        <div class="review-amount">
          <span class="muted">${empty ? 'Vault vide' : 'Au coffre'}</span>
          <strong>${vaulted == null ? '—' : formatKas(vaulted)} <em>${u}</em></strong>
        </div>
        ${flowSvg(delayTxt)}
        <dl class="summary">
          <dt>Ce wallet</dt><dd>${role === 'owner' ? 'Propriétaire' : role === 'recovery' ? 'Clé de récupération' : '—'}</dd>
          <dt>Retrait en cours</dt><dd>${unv == null ? '—' : `${formatKas(unv)} ${u}`}</dd>
          <dt>Délai d’opposition</dt><dd>${escapeHtml(delayTxt)} (${vault.delayDaa.toLocaleString('fr-FR')} DAA)</dd>
          <dt>Adresse du vault</dt><dd class="mono small" title="${escapeHtml(vault.address)}">${escapeHtml(shortAddr(vault.address))}</dd>
          <dt>Adresse de retrait</dt><dd class="mono small" title="${escapeHtml(vault.unvaultingAddress)}">${escapeHtml(shortAddr(vault.unvaultingAddress))}</dd>
          ${covenantIdRows(vault, st ? [...st.vaulted.entries, ...st.unvaulting.entries] : null)}
          ${vault.recoveryAddress ? `<dt>Récupération</dt><dd class="mono small" title="${escapeHtml(vault.recoveryAddress)}">${escapeHtml(shortAddr(vault.recoveryAddress))}</dd>` : ''}
          ${vault.lastTxId ? `<dt>Dernière opération</dt><dd class="mono small">${escapeHtml(vault.lastTxId.slice(0, 16))}…</dd>` : ''}
        </dl>
        ${error ? `<div class="inline-error">${escapeHtml(error)}</div>` : ''}
        <details class="source"><summary>Voir le contrat Silverscript</summary><pre class="mono small">${escapeHtml(sourceOf(vault))}</pre></details>
        <strong class="small">Sauvegarde (.json)</strong>
        ${backupActionsHtml({ compact: true })}
        ${role === 'owner' ? '<button class="btn btn-ghost btn-sm" data-copy>Copier l’adresse de dépôt</button>' : ''}
      </section>
      ${actions}`, close);
    bindBackup(body, vault, c.networkId);
    const copy = body.querySelector('[data-copy]');
    if (copy) {
      copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(vault.address); copy.textContent = 'Copiée ✓'; } catch { copy.textContent = 'Échec'; }
      });
    }
    const myRole = role;
    all(body, '[data-op]', HTMLButtonElement).forEach((b) => b.addEventListener('click', () => startOp(vault, myRole, b.dataset.op, b)));
    if (pending && matured !== unv) {
      const startedAt = Date.now();
      timer = setInterval(() => {
        const left = leftMs - (Date.now() - startedAt);
        if (left < -5_000) renderDetail(vault);
      }, 5000);
    }
  }

  async function startOp(vault: StoredVault, role: VaultRole | null, op: string | undefined, btn: HTMLButtonElement): Promise<void> {
    const c = ctx();
    btn.disabled = true; const label = btn.textContent; btn.textContent = 'Préparation…';
    try {
      const args = { connection, vault, networkId: c.networkId, feeRate: await feeRate(), destination: bookOf(c).currentReceive.address };
      const plan = op === 'unvault' ? await planUnvault(args) : op === 'complete' ? await planComplete(args) : await planRecover(args);
      renderOpReview(plan, role);
    } catch (ex) {
      btn.disabled = false; btn.textContent = label;
      const box = document.createElement('div');
      box.className = 'inline-error';
      box.textContent = errorMessage(ex);
      btn.after(box);
    }
  }

  function renderOpReview(plan: VaultPlan<StoredVault>, role: VaultRole | null, message?: string): void {
    const u = unit();
    const c = ctx();
    const book = bookOf(c);
    const delayTxt = durationText(daaToMs(plan.vault.delayDaa));
    const T = {
      unvault: {
        title: 'Lancer un retrait', head: 'Passent en retrait', cta: 'Signer et lancer le retrait',
        to: 'Vers l’adresse de retrait du vault (même contrat, état « retrait en cours »)',
        note: `Après ${escapeHtml(delayTxt)}, vous pourrez finaliser le retrait vers votre wallet. D’ici là, le wallet de récupération peut l’annuler en récupérant les fonds.`,
      },
      complete: {
        title: 'Finaliser le retrait', head: 'Vous recevez', cta: 'Signer et finaliser',
        to: `Vers votre adresse de réception n° ${book.currentReceive.index}`,
        note: 'Le délai d’opposition est écoulé : les fonds quittent le vault.',
      },
      recover: {
        title: 'Récupérer les fonds', head: 'Vous récupérez', cta: 'Signer et récupérer',
        to: `Vers votre adresse de réception n° ${book.currentReceive.index} (wallet de récupération)`,
        note: 'Tous les fonds du vault (au coffre et en retrait) quittent le vault vers ce wallet.',
      },
    }[plan.op];
    // Seuls les retraits et les récupérations peuvent laisser des dépôts de côté.
    const skipped = plan.op === 'complete' ? undefined : plan.skipped;
    show(T.title, `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">${T.head}</span>
          <strong>${formatKas(plan.received)} <em>${u}</em></strong>
        </div>
        <div class="field"><span class="muted">${T.to}</span>
          <div class="address mono small">${escapeHtml(plan.destination)}</div></div>
        <dl class="summary">
          <dt>Montant concerné</dt><dd>${formatKas(plan.total)} ${u}</dd>
          <dt>Frais réseau</dt><dd>${formatKas(plan.fee)} ${u}</dd>
          <dt>Vault</dt><dd class="mono small">${escapeHtml(shortAddr(plan.vault.address))}</dd>
        </dl>
        <p class="hint">${T.note}</p>
        ${skipped ? `<p class="inline-warn">${skipped} dépôt(s) ${plan.op === 'unvault' ? 'de moins de 0,1 KAS, ou au-delà de 40 par transaction,' : 'au-delà de 40 par transaction'} ne sont pas inclus : relancez l’opération ensuite.</p>` : ''}
        <p class="hint">Signature avec la clé de votre adresse de réception n° 0 (${role === 'recovery' ? 'clé de récupération' : 'propriétaire'}).</p>
      </section>
      <form class="card form" data-form autocomplete="off">
        <label class="field"><span>Mot de passe du wallet</span>
          <input type="password" name="pw" autocomplete="current-password" required /></label>
        <div class="inline-error" data-err ${message ? '' : 'hidden'}>${message ? escapeHtml(message) : ''}</div>
        <button class="btn ${plan.op === 'recover' ? 'btn-danger' : 'btn-primary'} btn-block" type="submit">${T.cta}</button>
      </form>`, () => renderDetail(plan.vault));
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
        const vault = { ...plan.vault, lastTxId: res.txid, lastOp: plan.op };
        saveVault(String(cc.address), cc.networkId, vault);
        onChanged?.({ vaultOp: plan.op, txid: res.txid });
        show('Opération envoyée', `
          <section class="card prose done">
            <div class="done-icon">${plan.op === 'unvault' ? '⏳' : '✅'}</div>
            <strong>${plan.op === 'unvault' ? 'Retrait lancé' : plan.op === 'complete' ? 'Retrait finalisé' : 'Fonds récupérés'}</strong>
            <p class="muted">${plan.op === 'unvault' ? `Finalisable dans ${escapeHtml(delayTxt)} environ.` : 'Le solde se met à jour dès l’inclusion de la transaction.'}</p>
            <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.txid)}</div></div>
            <button class="btn btn-primary btn-block" data-close>Terminé</button>
          </section>`, close);
        find(body, '[data-close]', HTMLElement).addEventListener('click', close);
      } catch (ex) {
        busy = false;
        if (ex instanceof WrongPasswordError) { renderOpReview(plan, role, 'Mot de passe incorrect. Rien n’a été signé.'); return; }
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
    openDetail(vault: StoredVault) {
      if (!el.hidden) return;
      el.hidden = false;
      renderDetail(vault);
    },
  };
}

/** Schéma : coffre → retrait en cours (délai) → destination, avec la flèche de récupération. */
function flowSvg(delay = 'délai'): string {
  return `
    <div class="vault-flow" aria-hidden="true">
      <span class="vf-step">🏦<small>Au coffre</small></span>
      <span class="vf-arrow"></span>
      <span class="vf-step">⏳<small>Retrait<br>${escapeHtml(delay)}</small></span>
      <span class="vf-arrow"></span>
      <span class="vf-step">📤<small>Destination</small></span>
      <span class="vf-recover">🛟 La clé de récupération peut tout rapatrier à chaque étape</span>
    </div>`;
}

export function durationText(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} jours`;
}

function backupFilename(vault: VaultRef): string {
  return `kcovenants-vault-${vault.address.split(':')[1].slice(0, 10)}.json`;
}

function bindBackup(root: ParentNode, vault: VaultRef, networkId: string): void {
  bindBackupActions(root, { json: () => backupJson(vault, networkId), filename: backupFilename(vault), label: 'vault' });
}

export function shortAddr(a: string): string {
  const [p, b] = String(a).split(':');
  return b ? `${p}:${b.slice(0, 8)}…${b.slice(-8)}` : a;
}
