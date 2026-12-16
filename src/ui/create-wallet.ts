// Parcours de création de wallet, en 5 étapes :
//   1. Avertissements   2. Phrase de récupération (affichée à la demande, une seule fois)
//   3. Vérification de 3 mots   4. Mot de passe de chiffrement   5. Récapitulatif + confirmation explicite
//
// La phrase n'existe qu'en mémoire pendant ce parcours. Elle est retirée du DOM dès qu'on quitte l'étape 2,
// et la variable est effacée à la fin ou à l'annulation. Elle n'est jamais copiée, journalisée ni stockée en clair.
import { generateMnemonic, createWallet, listWallets, DERIVATION_PATH } from '../wallet/wallet.ts';
import { escapeHtml } from './status.ts';
import { renderPasswordStep } from './password-step.ts';
import { el as find, all } from './dom.ts';
import { errorMessage } from '../util/json.ts';

/** Wallet créé (vue publique, sans le coffre chiffré). */
export type CreatedWallet = Awaited<ReturnType<typeof createWallet>>;

export interface WalletFlow {
  open(): void;
}

const WORD_COUNT = 24;

export function createWalletFlow(root: HTMLElement, { onCreated }: { onCreated: (wallet: CreatedWallet) => void }): WalletFlow {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Créer un wallet');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-back aria-label="Retour">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
        </button>
        <h1>Créer un wallet</h1>
        <span class="spacer"></span>
      </header>
      <ol class="stepper" aria-hidden="true"><li></li><li></li><li></li><li></li><li></li></ol>
      <div class="step-body" data-body></div>
    </div>
  `;
  root.appendChild(el);

  const body = find(el, '[data-body]', HTMLElement);
  const steps = all(el, '.stepper li', HTMLElement);

  // État du parcours (en mémoire uniquement).
  let phrase: string | null = null;
  let words: string[] | null = null;
  let quiz: number[] | null = null;
  let password: string | null = null;
  let step = 0;
  let busy = false;

  // Posés par les étapes précédentes avant d'être lus (mots : étape 1, quiz : passage à l'étape 3).
  const wordsOf = (): string[] => { if (!words) throw new TypeError("Cannot read properties of null (reading 'map')"); return words; };
  const quizOf = (): number[] => { if (!quiz) throw new TypeError("Cannot read properties of null (reading 'map')"); return quiz; };

  function wipe(): void {
    phrase = null;
    words = null;
    quiz = null;
    password = null;
    body.innerHTML = '';
  }

  function close(): void {
    if (busy) return;
    wipe();
    el.hidden = true;
  }

  function go(n: number): void {
    step = n;
    steps.forEach((li, i) => { li.dataset.state = i < n ? 'done' : i === n ? 'current' : ''; });
    body.innerHTML = '';
    [renderIntro, renderPhrase, renderQuiz, renderPassword, renderConfirm][n]();
    find(el, '.sheet-panel', HTMLElement).scrollTop = 0;
  }

  find(el, '[data-back]', HTMLElement).addEventListener('click', () => {
    if (busy) return;
    if (step === 0 || step === 1) {
      if (step === 1 && !confirm('Annuler la création ? La phrase affichée sera abandonnée.')) return;
      close();
    } else {
      go(step - 1);
    }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !el.hidden && step === 0) close(); });

  // --- 1. Avertissements ---------------------------------------------------
  function renderIntro(): void {
    body.innerHTML = `
      <section class="card prose">
        <h2>Avant de commencer</h2>
        <p>Votre wallet est protégé par une <strong>phrase de récupération de ${WORD_COUNT} mots</strong>.
           C’est la seule façon de récupérer vos fonds si vous perdez cet appareil ou votre mot de passe.</p>
        <ul class="checks">
          <li><label><input type="checkbox" required /> <span>Je noterai la phrase <strong>sur papier</strong>, hors ligne, et je la garderai en lieu sûr.</span></label></li>
          <li><label><input type="checkbox" required /> <span>Toute personne qui connaît cette phrase peut <strong>prendre tous mes fonds</strong>. Je ne la partagerai jamais.</span></label></li>
          <li><label><input type="checkbox" required /> <span>Personne (ni support, ni développeur) ne me la demandera jamais. kCovenants ne peut pas la récupérer pour moi.</span></label></li>
        </ul>
      </section>
      <button class="btn btn-primary btn-block" data-next disabled>Générer ma phrase</button>
    `;
    const boxes = all(body, 'input[type="checkbox"]', HTMLInputElement);
    const next = find(body, '[data-next]', HTMLButtonElement);
    boxes.forEach((b) => b.addEventListener('change', () => { next.disabled = !boxes.every((x) => x.checked); }));
    next.addEventListener('click', async () => {
      next.disabled = true;
      next.textContent = 'Génération…';
      try {
        if (!phrase) {
          const generated = await generateMnemonic(WORD_COUNT);
          phrase = generated;
          words = generated.split(' ');
        }
        go(1);
      } catch (err) {
        next.disabled = false;
        next.textContent = 'Générer ma phrase';
        showError(body, err);
      }
    });
  }

  // --- 2. Phrase de récupération -------------------------------------------
  function renderPhrase(): void {
    body.innerHTML = `
      <section class="card prose">
        <h2>Votre phrase de récupération</h2>
        <p>Écrivez ces ${WORD_COUNT} mots <strong>dans l’ordre</strong>. Pas de capture d’écran, pas de copier-coller, pas de stockage en ligne.</p>
        <div class="seed-box" data-seed data-hidden="true">
          <ol class="seed-grid" data-grid></ol>
          <button class="seed-cover" data-reveal type="button">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>
            <span>Assurez-vous que personne ne regarde votre écran,<br>puis cliquez pour afficher.</span>
          </button>
        </div>
        <button class="btn btn-ghost btn-sm" data-hide type="button" hidden>Masquer</button>
        <label class="checks single"><input type="checkbox" data-ack /> <span>J’ai écrit les ${WORD_COUNT} mots dans l’ordre.</span></label>
      </section>
      <button class="btn btn-primary btn-block" data-next disabled>Continuer</button>
    `;
    const box = find(body, '[data-seed]', HTMLElement);
    const grid = find(body, '[data-grid]', HTMLElement);
    const hideBtn = find(body, '[data-hide]', HTMLElement);
    const ack = find(body, '[data-ack]', HTMLInputElement);
    const next = find(body, '[data-next]', HTMLButtonElement);
    let seen = false;

    const reveal = () => {
      // Les mots ne sont insérés dans le DOM qu'au moment de l'affichage.
      grid.innerHTML = wordsOf().map((w) => `<li><span>${escapeHtml(w)}</span></li>`).join('');
      box.dataset.hidden = 'false';
      hideBtn.hidden = false;
      seen = true;
      update();
    };
    const hide = () => {
      grid.innerHTML = '';
      box.dataset.hidden = 'true';
      hideBtn.hidden = true;
    };
    const update = () => { next.disabled = !(seen && ack.checked); };

    find(body, '[data-reveal]', HTMLElement).addEventListener('click', reveal);
    hideBtn.addEventListener('click', hide);
    ack.addEventListener('change', update);
    // Empêche la copie de la phrase depuis la grille.
    grid.addEventListener('copy', (e) => e.preventDefault());
    next.addEventListener('click', () => { hide(); newQuiz(); go(2); });
  }

  // --- 3. Vérification -----------------------------------------------------
  function newQuiz(): void {
    const idx = new Set<number>();
    const r = new Uint32Array(1);
    while (idx.size < 3) { crypto.getRandomValues(r); idx.add(r[0] % WORD_COUNT); }
    quiz = [...idx].sort((a, b) => a - b);
  }

  function renderQuiz(): void {
    body.innerHTML = `
      <section class="card prose">
        <h2>Vérifiez votre sauvegarde</h2>
        <p>Saisissez les mots demandés, à partir de ce que vous avez écrit.</p>
        <form class="form" data-form autocomplete="off">
          ${quizOf().map((i) => `
            <label class="field">
              <span>Mot n° ${i + 1}</span>
              <input type="text" data-i="${i}" autocomplete="off" autocapitalize="off" spellcheck="false" required />
            </label>`).join('')}
          <div class="inline-error" data-err hidden></div>
          <button class="btn btn-primary btn-block" type="submit">Vérifier</button>
        </form>
        <button class="btn btn-ghost btn-sm" data-again type="button">Revoir la phrase</button>
      </section>
    `;
    const form = find(body, '[data-form]', HTMLFormElement);
    const err = find(body, '[data-err]', HTMLElement);
    find(body, '[data-again]', HTMLElement).addEventListener('click', () => go(1));
    find(form, 'input', HTMLInputElement).focus();
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const inputs = all(form, 'input[data-i]', HTMLInputElement);
      let ok = true;
      for (const input of inputs) {
        const good = input.value.trim().toLowerCase() === wordsOf()[Number(input.dataset.i)];
        input.classList.toggle('invalid', !good);
        ok &&= good;
      }
      if (!ok) {
        err.hidden = false;
        err.textContent = 'Un ou plusieurs mots ne correspondent pas. Vérifiez votre copie papier.';
        return;
      }
      inputs.forEach((i) => { i.value = ''; });
      go(3);
    });
  }

  // --- 4. Mot de passe -----------------------------------------------------
  function renderPassword(): void {
    renderPasswordStep(body, { onDone: (pw) => { password = pw; go(4); } });
  }

  // --- 5. Confirmation -----------------------------------------------------
  function renderConfirm(): void {
    body.innerHTML = `
      <section class="card prose">
        <h2>Récapitulatif</h2>
        <dl class="summary">
          <dt>Type</dt><dd>Wallet HD à signature simple</dd>
          <dt>Phrase</dt><dd>${WORD_COUNT} mots (BIP39), sauvegarde vérifiée</dd>
          <dt>Chemin de dérivation</dt><dd class="mono">${DERIVATION_PATH}</dd>
          <dt>Stockage</dt><dd>Phrase chiffrée sur cet appareil uniquement</dd>
        </dl>
        <label class="field">
          <span>Nom du wallet</span>
          <input type="text" data-name value="${listWallets().length ? `Wallet ${listWallets().length + 1}` : 'Portefeuille principal'}" maxlength="40" />
        </label>
        <label class="checks single"><input type="checkbox" data-ack /> <span>Je confirme la création de ce wallet.</span></label>
        <div class="inline-error" data-err hidden></div>
      </section>
      <button class="btn btn-primary btn-block" data-create disabled>Créer le wallet</button>
    `;
    const ack = find(body, '[data-ack]', HTMLInputElement);
    const btn = find(body, '[data-create]', HTMLButtonElement);
    const err = find(body, '[data-err]', HTMLElement);
    ack.addEventListener('change', () => { btn.disabled = !ack.checked; });
    btn.addEventListener('click', async () => {
      busy = true;
      btn.disabled = true;
      btn.textContent = 'Chiffrement…';
      try {
        // Posés aux étapes 1 et 4, avant que ce bouton existe.
        if (phrase === null || password === null) throw new Error('Parcours de création incomplet.');
        const wallet = await createWallet({
          phrase,
          password,
          wordCount: WORD_COUNT,
          name: find(body, '[data-name]', HTMLInputElement).value.trim(),
        });
        busy = false;
        wipe();
        el.hidden = true;
        onCreated(wallet);
      } catch (e) {
        busy = false;
        btn.disabled = false;
        btn.textContent = 'Créer le wallet';
        err.hidden = false;
        err.textContent = errorMessage(e);
      }
    });
  }

  return {
    open() {
      if (!el.hidden) return;
      wipe();
      el.hidden = false;
      go(0);
    },
  };
}

function showError(body: HTMLElement, err: unknown): void {
  const div = document.createElement('div');
  div.className = 'inline-error';
  div.textContent = errorMessage(err);
  body.appendChild(div);
}
