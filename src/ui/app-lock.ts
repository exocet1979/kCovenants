// Écran de verrouillage. <dialog> modal : toujours au-dessus des autres écrans, et tout le reste de la page est inerte.
import kaspaMarkUrl from '../assets/kaspa-mark.svg?url';
import { checkPassword, listWallets, loadWallet } from '../wallet/wallet.ts';
import { biometricName, hasBiometric, unlockPassword } from '../wallet/biometric.ts';
import { appLockEnabled, shouldRelock } from '../wallet/app-lock.ts';
import { control, el as find } from './dom.ts';
import { escapeHtml } from './status.ts';
import { errorMessage } from '../util/json.ts';

/**
 * off : app visible ; cover : app en arrière-plan, contenu caché (aperçu du sélecteur d'apps) ;
 * locked : identité exigée ; confirm : identité demandée pour changer le réglage (annulable).
 */
type Mode = 'off' | 'cover' | 'locked' | 'confirm';

let created: HTMLDialogElement | null = null;
/** Créé au premier usage : importer ce module ne touche pas au document. */
function lockDialog(): HTMLDialogElement {
  if (!created) {
    created = document.createElement('dialog');
    created.className = 'app-lock';
    created.setAttribute('aria-label', 'Application verrouillée');
  }
  return created;
}

let mode: Mode = 'off';
let hiddenAt: number | null = null;
let settle: ((ok: boolean) => void) | null = null;
let run = 0; // une vérification lancée pour un écran précédent ne déverrouille pas le suivant

const isLockable = (): boolean => appLockEnabled() && loadWallet() !== null;

function show(next: Exclude<Mode, 'off'>): void {
  run++;
  if (mode === 'confirm') finish(false);
  mode = next;
  render();
  if (!lockDialog().open) lockDialog().showModal();
}

function hide(): void {
  run++;
  mode = 'off';
  lockDialog().innerHTML = '';
  lockDialog().close();
}

function finish(ok: boolean): void {
  const done = settle;
  settle = null;
  done?.(ok);
}

function render(): void {
  const brand = `<img class="kaspa-mark" src="${kaspaMarkUrl}" alt="" />`;
  if (mode === 'cover') { lockDialog().innerHTML = `<div class="app-lock-body">${brand}</div>`; return; }
  const mine = run;
  const wallet = loadWallet();
  // Clé d'accès du wallet actif, sinon celle d'un autre wallet de l'appareil.
  const bioId = wallet && hasBiometric(wallet.id) ? wallet.id : listWallets().find((w) => hasBiometric(w.id))?.id;
  const name = biometricName();
  const confirming = mode === 'confirm';
  lockDialog().innerHTML = `
    <div class="app-lock-body">
      ${brand}
      <h1>${confirming ? 'Confirmez votre identité' : 'kCovenants est verrouillé'}</h1>
      ${bioId ? `<button class="btn btn-primary btn-block" type="button" data-lock-bio autofocus>${confirming ? 'Confirmer' : 'Déverrouiller'} avec ${name}</button>` : ''}
      <form class="form" data-lock-form autocomplete="off">
        <label class="field"><span>${bioId ? 'Ou mot de passe' : 'Mot de passe'} du wallet « ${escapeHtml(wallet?.name)} »</span>
          <input type="password" name="pw" autocomplete="current-password" required /></label>
        <div class="inline-error" data-err role="alert" hidden></div>
        <button class="btn ${bioId ? 'btn-ghost' : 'btn-primary'} btn-block" type="submit">${confirming ? 'Confirmer' : 'Déverrouiller'}</button>
      </form>
      ${confirming ? '<button class="btn btn-ghost btn-block" type="button" data-lock-cancel>Annuler</button>' : ''}
    </div>`;
  const form = find(lockDialog(), '[data-lock-form]', HTMLFormElement);
  const pw = control(form, 'pw', HTMLInputElement);
  const err = find(form, '[data-err]', HTMLElement);
  const submit = find(form, 'button[type="submit"]', HTMLButtonElement);
  const bio = lockDialog().querySelector('[data-lock-bio]');
  let busy = false;

  const attempt = async (check: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    submit.disabled = true;
    if (bio instanceof HTMLButtonElement) bio.disabled = true;
    err.hidden = true;
    try {
      await check();
      if (mine !== run) return;
      hide();
      finish(true);
    } catch (ex) {
      if (mine !== run) return;
      err.hidden = false;
      err.textContent = errorMessage(ex);
      submit.disabled = false;
      if (bio instanceof HTMLButtonElement) bio.disabled = false;
    } finally {
      busy = false;
    }
  };

  bio?.addEventListener('click', () => {
    // Le déchiffrement authentifié réussit seulement avec le secret donné par la biométrie.
    void attempt(async () => { if (bioId) await unlockPassword(bioId); });
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const typed = pw.value;
    pw.value = '';
    if (!typed) return;
    void attempt(async () => { if (!(await checkPassword(typed))) throw new Error('Mot de passe incorrect.'); });
  });
  lockDialog().querySelector('[data-lock-cancel]')?.addEventListener('click', () => { hide(); finish(false); });
}

/** Demande la biométrie ou le mot de passe (écran annulable). Vrai si l'identité est confirmée. */
export function confirmIdentity(): Promise<boolean> {
  if (mode !== 'off') return Promise.resolve(false);
  return new Promise((resolve) => {
    show('confirm');
    settle = resolve;
  });
}

/** À appeler avant d'afficher l'app : verrouille dès l'ouverture, puis au retour après une absence. */
export function initAppLock(): void {
  document.body.append(lockDialog());
  // Échap (ou geste retour) ne ferme jamais l'écran ; s'il est fermé malgré tout, il se rouvre.
  lockDialog().addEventListener('cancel', (e) => e.preventDefault());
  lockDialog().addEventListener('close', () => { if (mode !== 'off' && !lockDialog().open) lockDialog().showModal(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      if (mode === 'off' && isLockable()) show('cover');
      return;
    }
    const since = hiddenAt;
    hiddenAt = null;
    if (mode === 'locked') return;
    if (since !== null && isLockable() && shouldRelock(since, Date.now())) show('locked');
    else if (mode === 'cover') hide();
  });
  if (isLockable()) show('locked');
}
