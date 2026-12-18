// Interface du time-lock : création (paramètres → récapitulatif + mot de passe → résultat)
// et fiche d'un time-lock (état, sauvegarde, déblocage).
import { prepareSend, executeSend, getFeeTiers, parseKasAmount, SendError } from '../wallet/send.ts';
import { WrongPasswordError } from '../wallet/vault-crypto.ts';
import { formatKas, unitFor } from '../wallet/balance.ts';
import {
  buildTimeLock, prepareUnlock, executeUnlock, backupJson, networkTime, TIMELOCK_SOURCE, sourceOf,
} from '../covenants/timelock.ts';
import { saveLock, removeLock } from '../covenants/registry.ts';
import { covenantIdRows, genesisRow, doneRow, GENESIS_HINT } from './covenant-id.ts';
import { escapeHtml } from './status.ts';
import { offerBiometric } from './biometric.ts';
import { el as find, all, control } from './dom.ts';
import { bookOf, rpcFor, walletOf } from './context.ts';
import type { CovenantContext } from './context.ts';
import type { PreparedSend, SendConnection, SendResult } from '../wallet/send.ts';
import type { BuiltTimeLock, TimeLockRef, UnlockPlan } from '../covenants/timelock.ts';
import type { UtxoEntry } from '../covenants/kip20.ts';
import { errorMessage, hasFields, prop } from '../util/json.ts';
import { bindAddressScans, scanButtonHtml } from './qr-scanner.ts';

/** Fiche d'un time-lock dans le registre local (données publiques uniquement). */
export interface StoredLock extends TimeLockRef {
  /** Montant déposé (sompi, en texte). */
  readonly amount?: string;
  readonly createdAt?: number;
  readonly status?: string;
  readonly fundTxId?: string;
  readonly unlockTxId?: string;
  readonly covenantId?: string | null;
}

/** Fiche lue dans le registre local (donnée non vérifiée) : true si elle a les champs d'un time-lock, du bon type. */
export function isStoredLock(v: unknown): v is StoredLock {
  return hasFields(v, { address: 'string', unlockAt: 'number', ownerPubkey: 'string' },
    { version: 'number', amount: 'string', createdAt: 'number', status: 'string', fundTxId: 'string', unlockTxId: 'string' },
    { covenantId: 'string' });
}

/** Événement transmis à l'app après un dépôt (sent + plan) ou un déblocage (unlocked). */
export interface TimeLockChange {
  sent?: SendResult;
  plan?: PreparedSend;
  unlocked?: { txid: string };
}

export interface TimeLockUI {
  openCreate(): void;
  openDetail(lock: StoredLock): void;
}

/** Saisie en cours du formulaire de création. */
interface TimeLockDraft { amount: string; preset: string | null; unlockAt: number }

/** Création vérifiée, présentée pour confirmation. */
interface CreateReview { plan: PreparedSend; built: BuiltTimeLock; unlockAt: number; now: number }

const PRESETS = [
  { id: '10m', label: '10 min', ms: 10 * 60_000, hint: 'pour tester' },
  { id: '1d', label: '1 jour', ms: 86_400_000 },
  { id: '1w', label: '1 semaine', ms: 7 * 86_400_000 },
  { id: '1M', label: '1 mois', ms: 30 * 86_400_000 },
  { id: '1y', label: '1 an', ms: 365 * 86_400_000 },
];

const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';

export function createTimeLockUI(root: HTMLElement, { connection, getContext, onChanged }: {
  connection: SendConnection;
  getContext: () => CovenantContext;
  onChanged?: (change: TimeLockChange) => void;
}): TimeLockUI {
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

  // --- Création : paramètres --------------------------------------------------
  let draft: TimeLockDraft | null = null; // { amount, unlockAt, preset }
  let unlockTo: string | null = null; // destinataire saisi pour le déblocage (gardé au retour du récapitulatif)

  async function renderCreate(): Promise<void> {
    const now = await safeNetworkTime();
    const d: TimeLockDraft = draft ?? { amount: '', preset: '1d', unlockAt: roundUp(now + 86_400_000) };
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
    const fm = find(body, '[data-form]', HTMLFormElement);
    const dateField = () => control(fm, 'date', HTMLInputElement);
    const amountField = () => control(fm, 'amount', HTMLInputElement);
    const rel = find(body, '[data-rel]', HTMLElement);
    const updateRel = () => {
      const t = fromLocalInput(dateField().value);
      rel.textContent = t ? `S’ouvre ${relative(t - now)} · ${longDate(t)}` : '';
    };
    updateRel();
    all(body, '[data-preset]', HTMLElement).forEach((b) => b.addEventListener('click', () => {
      const p = PRESETS.find((x) => x.id === b.dataset.preset);
      // Chaque puce porte l'id d'un préréglage.
      if (!p) throw new TypeError("Cannot read properties of undefined (reading 'ms')");
      dateField().value = toLocalInput(roundUp(now + p.ms));
      all(body, '[data-preset]', HTMLElement).forEach((x) => x.classList.toggle('on', x === b));
      updateRel();
    }));
    dateField().addEventListener('input', () => {
      all(body, '[data-preset]', HTMLElement).forEach((x) => x.classList.remove('on'));
      updateRel();
    });
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      all(body, '.field-error, [data-err]', HTMLElement).forEach((x) => { x.hidden = true; });
      const on = body.querySelector('[data-preset].on');
      const preset = (on instanceof HTMLElement ? on.dataset.preset : undefined) ?? null;
      const unlockAt = fromLocalInput(dateField().value);
      draft = { amount: amountField().value, preset, unlockAt: unlockAt ?? d.unlockAt };
      const fail = (sel: string, msg: string) => { const x = find(body, sel, HTMLElement); x.hidden = false; x.textContent = msg; };
      // parseKasAmount ne lève que des SendError (message toujours présent).
      try { parseKasAmount(amountField().value); } catch (ex) { fail('[data-err-amount]', String(prop(ex, 'message'))); return; }
      if (!unlockAt) { fail('[data-err-date]', 'Choisissez une date de déblocage.'); return; }
      if (unlockAt <= now + 60_000) { fail('[data-err-date]', 'La date doit être au moins une minute dans le futur.'); return; }
      if (unlockAt > now + 10 * 365 * 86_400_000) { fail('[data-err-date]', 'Date trop lointaine (10 ans maximum).'); return; }
      const btn = find(fm, 'button[type="submit"]', HTMLButtonElement);
      busy = true; btn.disabled = true; btn.textContent = 'Compilation du contrat…';
      try {
        const c = ctx();
        const built = await buildTimeLock(walletOf(c), c.networkId, unlockAt);
        btn.textContent = 'Estimation…';
        const tiers = await getFeeTiers(rpcFor(connection, 'getFeeEstimate'));
        const tier = tiers.find((t) => t.id === 'normal') ?? tiers[0];
        const plan = await prepareSend({
          connection, book: bookOf(c), to: built.address, amount: amountField().value, max: false, feeRate: tier.feeRate, networkId: c.networkId, genesis: true,
        });
        busy = false;
        renderCreateReview({ plan, built, unlockAt, now });
      } catch (ex) {
        busy = false; btn.disabled = false; btn.textContent = 'Vérifier le time-lock';
        const target = ex instanceof SendError && ex.code === 'amount' ? '[data-err-amount]' : '[data-err]';
        fail(target, errorMessage(ex));
      }
    });
  }

  // --- Création : récapitulatif + confirmation --------------------------------
  function renderCreateReview({ plan, built, unlockAt, now }: CreateReview, message?: string): void {
    const u = unit();
    const lock = { address: built.address, unlockAt, ownerPubkey: built.ownerPubkey, amount: String(plan.received), version: built.version, createdAt: Date.now() } satisfies StoredLock;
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
    const fm = find(body, '[data-form]', HTMLFormElement);
    const btn = find(fm, 'button[type="submit"]', HTMLButtonElement);
    const ack = () => control(fm, 'ack', HTMLInputElement);
    const pwField = () => control(fm, 'pw', HTMLInputElement);
    ack().addEventListener('change', () => { btn.disabled = !ack().checked; });
    prepareBackup(lock, plan.networkId);
    find(body, '[data-dl]', HTMLElement).addEventListener('click', () => download(lock, plan.networkId));
    offerBiometric(fm);
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy || !ack().checked) return;
      const pw = pwField().value;
      pwField().value = '';
      if (!pw) return;
      busy = true; btn.disabled = true; btn.textContent = 'Signature et diffusion…';
      const c = ctx();
      // Enregistré AVANT la diffusion : si la page se ferme ensuite, le time-lock reste retrouvable.
      const pending: StoredLock = { ...lock, status: 'pending' };
      saveLock(String(c.address), c.networkId, pending);
      try {
        const res = await executeSend({ connection, book: bookOf(c), plan, password: pw });
        const funded: StoredLock = { ...lock, status: 'funded', fundTxId: res.finalTxId, covenantId: res.covenantId ?? undefined };
        saveLock(String(c.address), c.networkId, funded);
        busy = false;
        onChanged?.({ sent: res, plan });
        renderCreateDone(lock, res);
      } catch (ex) {
        busy = false;
        if (!(prop(prop(ex, 'txids'), 'length'))) {
          // Rien n'a été diffusé : on retire l'entrée provisoire.
          removeLock(String(c.address), c.networkId, lock.address);
        }
        if (ex instanceof WrongPasswordError) {
          btn.disabled = false; btn.textContent = 'Signer et verrouiller';
          const err = find(body, '[data-err]', HTMLElement);
          err.hidden = false; err.textContent = 'Mot de passe incorrect. Rien n’a été signé.';
          pwField().focus();
          return;
        }
        if (ex instanceof SendError && ex.code === 'changed') { draft = null; renderCreate(); return; }
        renderCreateReview({ plan, built, unlockAt, now }, errorMessage(ex));
      }
    });
  }

  function renderCreateDone(lock: StoredLock & { readonly amount: string }, res: SendResult): void {
    show('Time-lock créé', `
      <section class="card prose done">
        <div class="done-icon">🔒</div>
        <strong>${formatKas(BigInt(lock.amount))} ${unit()} verrouillés</strong>
        <p class="muted">Jusqu’au ${escapeHtml(longDate(lock.unlockAt))}. Le contrat apparaît dans la section Covenants.</p>
        <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.finalTxId)}</div></div>
        ${doneRow(res)}
        <button class="btn btn-primary btn-block" data-close>Terminé</button>
      </section>`, close);
    find(body, '[data-close]', HTMLElement).addEventListener('click', close);
  }

  // --- Fiche d'un time-lock ----------------------------------------------------
  async function renderDetail(lock: StoredLock): Promise<void> {
    show('Time-lock', '<section class="card prose"><p class="muted">Lecture du contrat…</p></section>', close);
    const c = ctx();
    let funds: bigint | null = null;
    let utxos: UtxoEntry[] | null = null;
    let now: number | null = null;
    let error: string | null = null;
    try {
      if (!connection.isReady) throw new Error('Aucun nœud connecté.');
      const { entries } = await rpcFor(connection, 'getUtxosByAddresses').getUtxosByAddresses([lock.address]);
      utxos = entries;
      funds = entries.reduce((s, e) => s + BigInt(e.amount), 0n);
      now = await networkTime(rpcFor(connection, 'getBlockDagInfo'));
    } catch (ex) { error = errorMessage(ex); }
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
      ${!empty && funds != null ? (open
        ? `<form class="card form" data-uform autocomplete="off" novalidate>
            <strong>Débloquer les fonds</strong>
            <p class="muted small">L’échéance est passée : tous les fonds du contrat peuvent partir vers l’adresse de votre choix.</p>
            <label class="field"><span>Destinataire</span>
              <textarea name="to" rows="3" spellcheck="false" required>${escapeHtml(unlockTo ?? bookOf(c).currentReceive.address)}</textarea>
              <small class="muted">Par défaut, votre propre adresse de réception.</small>
              <small class="field-error" data-err-to hidden></small></label>
            ${scanButtonHtml('to', 'to')}
            <div class="inline-error" data-err hidden></div>
            <button class="btn btn-primary btn-block" type="submit" data-unlock>Vérifier le déblocage</button>
          </form>`
        : `<section class="card form"><button class="btn btn-primary btn-block" disabled>Débloquer (disponible après l’échéance)</button></section>`) : ''}`, close);
    prepareBackup(lock, c.networkId);
    find(body, '[data-dl]', HTMLElement).addEventListener('click', () => download(lock, c.networkId));
    const copy = find(body, '[data-copy]', HTMLElement);
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(lock.address); copy.textContent = 'Copiée ✓'; } catch { copy.textContent = 'Échec'; }
    });
    const uf = body.querySelector('[data-uform]');
    if (uf instanceof HTMLFormElement) {
      bindAddressScans(uf, () => c.networkId); // destinataire par QR code
      uf.addEventListener('submit', (e) => { e.preventDefault(); startUnlock(lock, uf); });
    }
    if (!open && now != null) {
      const startedAt = Date.now();
      const networkNow = now;
      timer = setInterval(() => {
        const left = lock.unlockAt - (networkNow + (Date.now() - startedAt));
        const cd = body.querySelector('[data-countdown]');
        if (cd) cd.textContent = relative(left);
        if (left < -15_000) renderDetail(lock); // le temps médian du réseau a un léger retard
      }, 1000);
    }
  }

  async function startUnlock(lock: StoredLock, uf: HTMLFormElement): Promise<void> {
    if (busy) return;
    all(uf, '.field-error, [data-err]', HTMLElement).forEach((x) => { x.hidden = true; });
    const c = ctx();
    const btn = find(uf, 'button[type="submit"]', HTMLButtonElement);
    const to = control(uf, 'to', HTMLTextAreaElement).value.trim();
    unlockTo = to;
    busy = true; btn.disabled = true; btn.textContent = 'Préparation…';
    let plan: UnlockPlan<StoredLock>;
    try {
      const tiers = await getFeeTiers(rpcFor(connection, 'getFeeEstimate'));
      const tier = tiers.find((t) => t.id === 'normal') ?? tiers[0];
      plan = await prepareUnlock({ connection, wallet: walletOf(c), lock, destination: to, feeRate: tier.feeRate, networkId: c.networkId });
    } catch (ex) {
      busy = false; btn.disabled = false; btn.textContent = 'Vérifier le déblocage';
      const target = ex instanceof SendError && ex.code === 'to' ? find(uf, '[data-err-to]', HTMLElement) : find(uf, '[data-err]', HTMLElement);
      target.textContent = errorMessage(ex);
      target.hidden = false;
      return;
    }
    busy = false;
    renderUnlockReview(plan);
  }

  function renderUnlockReview(plan: UnlockPlan<StoredLock>, message?: string): void {
    const u = unit();
    const book = bookOf(ctx());
    const own = book.lookup(plan.destination);
    const destLabel = own ? `Vers votre adresse ${own.branch === 'change' ? 'de rendu' : 'de réception'} n° ${own.index}` : 'Vers une adresse extérieure à ce wallet';
    show('Débloquer', `
      <section class="card review">
        <div class="review-amount">
          <span class="muted">Vous recevez</span>
          <strong>${formatKas(plan.received)} <em>${u}</em></strong>
        </div>
        <div class="field"><span class="muted">${escapeHtml(destLabel)}</span>
          <div class="address mono small">${escapeHtml(plan.destination)}</div></div>
        ${own ? '' : '<p class="inline-error">Cette adresse n’appartient pas à ce wallet : vérifiez-la caractère par caractère. Un envoi ne peut pas être annulé.</p>'}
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
      const c = ctx();
      try {
        const res = await executeUnlock({ connection, wallet: walletOf(c), book: bookOf(c), plan, password: pw });
        busy = false;
        const lock: StoredLock = { ...plan.lock, status: 'unlocked', unlockTxId: res.txid };
        saveLock(String(c.address), c.networkId, lock);
        unlockTo = null;
        onChanged?.({ unlocked: res });
        show('Fonds débloqués', `
          <section class="card prose done">
            <div class="done-icon">🔓</div>
            <strong>${formatKas(plan.received)} ${unit()} débloqués</strong>
            <p class="muted">Transaction acceptée par le nœud. Le solde se met à jour dès son inclusion.</p>
            <div class="field"><span class="muted">Transaction</span><div class="address mono small">${escapeHtml(res.txid)}</div></div>
            <button class="btn btn-primary btn-block" data-close>Terminé</button>
          </section>`, close);
        find(body, '[data-close]', HTMLElement).addEventListener('click', close);
      } catch (ex) {
        busy = false;
        if (ex instanceof WrongPasswordError) { renderUnlockReview(plan, 'Mot de passe incorrect. Rien n’a été signé.'); return; }
        renderUnlockReview(plan, errorMessage(ex));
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
    openDetail(lock: StoredLock) {
      if (!el.hidden) return;
      el.hidden = false;
      unlockTo = null;
      renderDetail(lock);
    },
  };

  async function safeNetworkTime(): Promise<number> {
    try { return await networkTime(rpcFor(connection, 'getBlockDagInfo')); } catch { return Date.now(); }
  }
}

/** Ligne de temps : aujourd'hui → verrou → échéance. */
function timelineSvg(label = 'échéance', open = false): string {
  return `
    <div class="tl-line ${open ? 'open' : ''}" aria-hidden="true">
      <span class="tl-dot">Aujourd’hui</span>
      <span class="tl-bar"><span class="tl-lock">${open ? '🔓' : '🔒'}</span></span>
      <span class="tl-dot end">${escapeHtml(label)}</span>
    </div>`;
}

// Sauvegarde préparée dès l'affichage (recompilation vérifiée + ABI), prête au moment du clic.
const prepared = new Map<string, Promise<string>>();
function prepareBackup(lock: TimeLockRef, networkId: string): Promise<string> {
  const key = `${networkId}|${lock.address}`;
  let p = prepared.get(key);
  if (!p) {
    p = backupJson(lock, networkId);
    p.catch(() => prepared.delete(key));
    prepared.set(key, p);
  }
  return p;
}

async function download(lock: TimeLockRef, networkId: string): Promise<void> {
  let text: string;
  try { text = await prepareBackup(lock, networkId); } catch (err) { alert(`Sauvegarde impossible : ${errorMessage(err)}`); return; }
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

const roundUp = (t: number): number => Math.ceil(t / 60_000) * 60_000;

function toLocalInput(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fromLocalInput(v: string): number | null {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

export function longDate(t: number): string {
  return new Date(t).toLocaleString('fr-FR', { dateStyle: 'long', timeStyle: 'short' });
}

export function relative(ms: number): string {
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

function shortAddr(a: string): string {
  const [p, b] = a.split(':');
  return `${p}:${b.slice(0, 8)}…${b.slice(-8)}`;
}
