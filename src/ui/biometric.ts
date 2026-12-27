// Face ID / biométrie dans l'interface : bouton « Signer avec… » des écrans de confirmation, et activation (Réglages).
import { checkPassword, loadWallet } from '../wallet/wallet.ts';
import {
  biometricName, biometricUnavailable, createCredential, discardCredential, hasBiometric, removeBiometric, saveBiometric, sealWithCredential, unlockPassword,
} from '../wallet/biometric.ts';
import { isNativeApp } from '../platform.ts';
import { appLockEnabled, setAppLock } from '../wallet/app-lock.ts';
import { confirmIdentity } from './app-lock.ts';
import { control, el as find } from './dom.ts';
import { escapeHtml } from './status.ts';
import { errorMessage } from '../util/json.ts';

const LOCK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
export const FACE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/><path d="M9 9.5v1M15 9.5v1M12 9.5v3h-.8M9 15.2c1.8 1.4 4.2 1.4 6 0"/></svg>';

/**
 * Ajoute « Signer avec Face ID » à un formulaire de confirmation (champ `pw`), si c'est activé pour le wallet actif.
 * Le mot de passe déchiffré suit exactement le chemin du mot de passe tapé : mêmes contrôles, même signature.
 */
export function offerBiometric(form: HTMLFormElement): void {
  const wallet = loadWallet();
  if (!wallet || !hasBiometric(wallet.id)) return;
  const walletId = wallet.id;
  const submit = find(form, 'button[type="submit"]', HTMLButtonElement);
  const err = find(form, '[data-err]', HTMLElement);
  const pw = control(form, 'pw', HTMLInputElement);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn btn-tonal btn-block';
  btn.dataset.biometric = '';
  btn.innerHTML = `${FACE_ICON}<span>Signer avec ${biometricName()}</span>`;
  submit.after(btn);
  // Suit l'état du bouton principal : case « J'ai compris » non cochée, ou signature en cours.
  let asking = false;
  const sync = () => { btn.disabled = asking || submit.disabled; };
  new MutationObserver(sync).observe(submit, { attributes: true, attributeFilter: ['disabled'] });
  sync();
  // Pas de clavier ouvert d'office quand la biométrie suffit.
  if (document.activeElement === pw) btn.focus();

  btn.addEventListener('click', async () => {
    if (asking || submit.disabled) return;
    asking = true;
    sync();
    err.hidden = true;
    try {
      const password = await unlockPassword(walletId);
      // L'écran a pu être quitté, ou la confirmation retirée, pendant la demande : ne rien signer.
      if (!form.isConnected || form.getClientRects().length === 0 || submit.disabled) return;
      pw.value = password;
      form.requestSubmit(submit);
      pw.value = '';
    } catch (ex) {
      err.hidden = false;
      err.textContent = `${errorMessage(ex)} Rien n’a été signé.`;
    } finally {
      asking = false;
      sync();
    }
  });
}

/** Ligne « Face ID » des Réglages et son parcours d'activation, pour le wallet actif. */
export function createBiometricSettings(host: HTMLElement): { refresh(): void } {
  const name = biometricName();
  host.innerHTML = `
    <h2 class="section-title">Sécurité</h2>
    <div class="drawer-group">
      <label class="drawer-item toggle">
        <span class="di-ico">${FACE_ICON}</span>
        <span class="di-text">Signer avec ${name} <small data-bio-hint></small></span>
        <input type="checkbox" role="switch" data-bio-toggle disabled />
      </label>
      <label class="drawer-item toggle">
        <span class="di-ico">${LOCK_ICON}</span>
        <span class="di-text">Verrouiller l’app à l’ouverture <small data-lock-hint></small></span>
        <input type="checkbox" role="switch" data-lock-toggle disabled />
      </label>
    </div>
    <section class="card prose" data-bio-setup hidden></section>`;
  const toggle = find(host, '[data-bio-toggle]', HTMLInputElement);
  const hint = find(host, '[data-bio-hint]', HTMLElement);
  const lockToggle = find(host, '[data-lock-toggle]', HTMLInputElement);
  const lockHint = find(host, '[data-lock-hint]', HTMLElement);
  const setup = find(host, '[data-bio-setup]', HTMLElement);
  // Change à chaque abandon ou changement de wallet : une étape asynchrone en retard ne fait alors plus rien.
  let run = 0;
  let pending = ''; // clé créée par une activation pas encore terminée

  const stop = () => {
    run++;
    setup.hidden = true;
    setup.innerHTML = '';
    if (pending) discardCredential(pending);
    pending = '';
  };

  async function refresh(): Promise<void> {
    stop();
    const mine = run;
    const wallet = loadWallet();
    host.hidden = !wallet;
    // Plus aucun wallet : rien à verrouiller, et le prochain wallet ne doit pas hériter du réglage.
    if (!wallet) { setAppLock(false); return; }
    const on = hasBiometric(wallet.id);
    toggle.checked = on;
    refreshLock(on);
    const reason = await biometricUnavailable();
    if (mine !== run) return;
    toggle.disabled = !on && reason !== null;
    hint.textContent = reason ?? (on
      ? 'Activé pour ce wallet. Le mot de passe reste utilisable.'
      : 'Remplace la saisie du mot de passe à chaque signature, pour ce wallet.');
  }

  function refreshLock(biometricOn: boolean): void {
    const locked = appLockEnabled();
    lockToggle.checked = locked;
    lockToggle.disabled = !locked && !biometricOn;
    lockHint.textContent = locked
      ? `Demande ${biometricOn ? name : 'le mot de passe'} à l’ouverture et après 1 minute hors de l’app.`
      : biometricOn
        ? `Cache l’app jusqu’à la vérification par ${name} ou le mot de passe.`
        : `Activez d’abord « Signer avec ${name} ».`;
  }

  function start(walletId: string, label: string): void {
    stop();
    const mine = run;
    const native = isNativeApp();
    const active = () => mine === run && loadWallet()?.id === walletId;
    setup.hidden = false;
    setup.innerHTML = `
      <strong>Activer ${name} pour « ${escapeHtml(label)} »</strong>
      <p>Le mot de passe du wallet sera gardé chiffré sur cet appareil. Seule une clé ${native ? 'du trousseau de l’appareil' : 'd’accès'}, débloquée par ${name}, pourra le déchiffrer.</p>
      <ul class="rules">
        ${native ? `<li>Le code de l’appareil <strong>ne remplace pas</strong> ${name} ici : en cas d’échec, seul le mot de passe du wallet fonctionne.</li>
        <li>Toute personne dont le visage ou l’empreinte est enregistré sur cet appareil pourra signer.</li>
        <li>La clé reste sur cet appareil, jamais dans iCloud. Si vous modifiez ${name} dans les réglages de l’appareil, il faudra le réactiver ici.</li>` : `<li>Si ${name} échoue, l’appareil peut accepter <strong>son code de déverrouillage</strong> à la place : quiconque connaît ce code pourrait alors signer.</li>
        <li>La clé d’accès peut être synchronisée par votre compte (trousseau iCloud, par exemple) : protégez bien ce compte.</li>`}
        <li>Gardez votre mot de passe et votre phrase de récupération : ${name} ne les remplace pas.</li>
      </ul>
      <form class="form" data-bio-form autocomplete="off">
        <label class="field"><span>Mot de passe du wallet</span>
          <input type="password" name="pw" autocomplete="current-password" required /></label>
        <div class="inline-error" data-err hidden></div>
        <div class="btn-row">
          <button class="btn btn-ghost" type="button" data-bio-cancel>Annuler</button>
          <button class="btn btn-primary" type="submit">Continuer</button>
        </div>
      </form>`;
    const form = find(setup, '[data-bio-form]', HTMLFormElement);
    const field = find(form, '.field', HTMLElement);
    const pw = control(form, 'pw', HTMLInputElement);
    const err = find(form, '[data-err]', HTMLElement);
    const btn = find(form, 'button[type="submit"]', HTMLButtonElement);
    find(form, '[data-bio-cancel]', HTMLElement).addEventListener('click', () => { void refresh(); });
    setup.scrollIntoView({ behavior: 'smooth', block: 'center' });
    pw.focus({ preventScroll: true });

    // Une étape par appui : les navigateurs n'acceptent une demande biométrique que juste après un geste.
    // Dans l'app, créer la clé ne demande rien : cette étape s'enchaîne avec la confirmation.
    let password = '';
    let credentialId = '';
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (btn.disabled) return;
      btn.disabled = true;
      err.hidden = true;
      try {
        if (!password) {
          const typed = pw.value;
          pw.value = '';
          btn.textContent = 'Vérification…';
          const ok = await checkPassword(typed);
          if (!active()) return;
          if (!ok) throw new Error('Mot de passe incorrect.');
          password = typed;
          pw.required = false;
          field.hidden = true;
        } else {
          const create = !credentialId;
          if (create) {
            const id = await createCredential(label);
            if (!active()) { discardCredential(id); return; }
            credentialId = id;
            pending = id;
          }
          if (!create || native) {
            const record = await sealWithCredential({ walletId, password, credentialId });
            if (!active()) return;
            saveBiometric(walletId, record);
            pending = '';
            password = '';
            void refresh();
            return;
          }
        }
      } catch (ex) {
        if (!active()) return;
        err.hidden = false;
        err.textContent = errorMessage(ex);
      }
      btn.disabled = false;
      btn.textContent = !password ? 'Continuer' : !credentialId && !native ? 'Créer la clé d’accès' : `Confirmer avec ${name}`;
    });
  }

  toggle.addEventListener('change', () => {
    const wallet = loadWallet();
    if (!wallet) return;
    if (toggle.checked) {
      toggle.checked = false; // coché seulement une fois l'activation terminée
      start(wallet.id, String(wallet.name ?? 'Wallet'));
    } else {
      removeBiometric(wallet.id);
      void refresh().then(() => { hint.textContent = isNativeApp()
        ? 'Désactivé : le mot de passe chiffré et sa clé sont effacés de cet appareil.'
        : 'Désactivé : le mot de passe chiffré est effacé. Vous pouvez aussi supprimer la clé d’accès « kCovenants » dans les mots de passe de l’appareil.'; });
    }
  });

  // Activer comme désactiver demande une vérification : une app laissée ouverte ne suffit pas à retirer le verrou.
  lockToggle.addEventListener('change', async () => {
    const wanted = lockToggle.checked;
    lockToggle.checked = !wanted;
    if (await confirmIdentity()) setAppLock(wanted);
    const wallet = loadWallet();
    refreshLock(wallet !== null && hasBiometric(wallet.id));
  });

  return { refresh() { void refresh(); } };
}
