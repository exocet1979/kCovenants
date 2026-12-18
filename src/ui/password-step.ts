// Étape « mot de passe de l'appareil », partagée par la création et l'import de wallet.

import { el, control } from './dom.ts';

export const MIN_PASSWORD = 10;

/**
 * Affiche le formulaire dans `body` et appelle `onDone(password)` quand il est valide.
 * Les champs sont vidés dès la validation.
 */
export function renderPasswordStep(body: HTMLElement, { onDone }: { onDone: (password: string) => void }): void {
  body.innerHTML = `
    <section class="card prose">
      <h2>Mot de passe de l’appareil</h2>
      <p>Il chiffre la phrase de récupération sur cet appareil (AES-256-GCM, clé dérivée par PBKDF2-SHA256 avec 600 000 itérations).
         Il vous sera demandé pour chaque signature, sauf si vous activez ensuite la biométrie dans Réglages. S’il est perdu, seule la phrase papier permet de restaurer le wallet.</p>
      <form class="form" data-form autocomplete="off">
        <label class="field">
          <span>Mot de passe (${MIN_PASSWORD} caractères minimum)</span>
          <input type="password" name="pw" autocomplete="new-password" minlength="${MIN_PASSWORD}" required />
          <div class="meter" data-meter><span></span></div>
        </label>
        <label class="field">
          <span>Confirmer le mot de passe</span>
          <input type="password" name="pw2" autocomplete="new-password" required />
        </label>
        <div class="inline-error" data-err hidden></div>
        <button class="btn btn-primary btn-block" type="submit">Continuer</button>
      </form>
    </section>
  `;
  const form = el(body, '[data-form]', HTMLFormElement);
  const err = el(body, '[data-err]', HTMLElement);
  const meter = el(body, '[data-meter]', HTMLElement);
  const pwField = (): HTMLInputElement => control(form, 'pw', HTMLInputElement);
  pwField().focus();
  pwField().addEventListener('input', () => { meter.dataset.level = String(passwordStrength(pwField().value)); });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const pw = pwField().value;
    let msg = '';
    if (pw.length < MIN_PASSWORD) msg = `Au moins ${MIN_PASSWORD} caractères.`;
    else if (passwordStrength(pw) < 2) msg = 'Mot de passe trop faible : mélangez lettres, chiffres et symboles, ou allongez-le.';
    else if (pw !== control(form, 'pw2', HTMLInputElement).value) msg = 'Les deux mots de passe ne correspondent pas.';
    if (msg) { err.hidden = false; err.textContent = msg; return; }
    form.reset();
    onDone(pw);
  });
}

/** Estimation simple de robustesse : 0 (faible) à 4 (forte). */
export function passwordStrength(pw: string): number {
  if (!pw) return 0;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  let s = 0;
  if (pw.length >= MIN_PASSWORD) s++;
  if (pw.length >= 14) s++;
  if (classes >= 3) s++;
  if (pw.length >= 20 || (pw.length >= 14 && classes === 4)) s++;
  return s;
}
