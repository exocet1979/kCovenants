// Parcours de création de wallet, en 5 étapes :
//   1. Avertissements   2. Phrase de récupération (affichée à la demande, une seule fois)
//   3. Vérification de 3 mots   4. Mot de passe de chiffrement   5. Récapitulatif + confirmation explicite
//
// La phrase n'existe qu'en mémoire pendant ce parcours. Elle est retirée du DOM dès qu'on quitte l'étape 2,
// et la variable est effacée à la fin ou à l'annulation. Elle n'est jamais copiée, journalisée ni stockée en clair.
import { generateMnemonic, createWallet, listWallets, DERIVATION_PATH } from '../wallet/wallet.js';
import { escapeHtml } from './status.js';
import { renderPasswordStep } from './password-step.js';

const WORD_COUNT = 24;

export function createWalletFlow(root, { onCreated }) {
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

  const body = el.querySelector('[data-body]');
  const steps = [...el.querySelectorAll('.stepper li')];

  // État du parcours (en mémoire uniquement).
  let phrase = null;
  let words = null;
  let quiz = null;
  let password = null;
  let step = 0;
  let busy = false;

  function wipe() {
    phrase = null;
    words = null;
    quiz = null;
    password = null;
    body.innerHTML = '';
  }

  function close() {
    if (busy) return;
    wipe();
    el.hidden = true;
  }

  function go(n) {
    step = n;
    steps.forEach((li, i) => { li.dataset.state = i < n ? 'done' : i === n ? 'current' : ''; });
    body.innerHTML = '';
    [renderIntro, renderPhrase, renderQuiz, renderPassword, renderConfirm][n]();
    el.querySelector('.sheet-panel').scrollTop = 0;
  }

  el.querySelector('[data-back]').addEventListener('click', () => {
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
  function renderIntro() {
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
    const boxes = [...body.querySelectorAll('input[type="checkbox"]')];
    const next = body.querySelector('[data-next]');
    boxes.forEach((b) => b.addEventListener('change', () => { next.disabled = !boxes.every((x) => x.checked); }));
    next.addEventListener('click', async () => {
      next.disabled = true;
      next.textContent = 'Génération…';
      try {
        if (!phrase) {
          phrase = await generateMnemonic(WORD_COUNT);
          words = phrase.split(' ');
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
  function renderPhrase() {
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
    const box = body.querySelector('[data-seed]');
    const grid = body.querySelector('[data-grid]');
    const hideBtn = body.querySelector('[data-hide]');
    const ack = body.querySelector('[data-ack]');
    const next = body.querySelector('[data-next]');
    let seen = false;

    const reveal = () => {
      // Les mots ne sont insérés dans le DOM qu'au moment de l'affichage.
      grid.innerHTML = words.map((w) => `<li><span>${escapeHtml(w)}</span></li>`).join('');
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

    body.querySelector('[data-reveal]').addEventListener('click', reveal);
    hideBtn.addEventListener('click', hide);
    ack.addEventListener('change', update);
    // Empêche la copie de la phrase depuis la grille.
    grid.addEventListener('copy', (e) => e.preventDefault());
    next.addEventListener('click', () => { hide(); newQuiz(); go(2); });
  }

  // --- 3. Vérification -----------------------------------------------------
  function newQuiz() {
    const idx = new Set();
    const r = new Uint32Array(1);
    while (idx.size < 3) { crypto.getRandomValues(r); idx.add(r[0] % WORD_COUNT); }
    quiz = [...idx].sort((a, b) => a - b);
  }

  function renderQuiz() {
    body.innerHTML = `
      <section class="card prose">
        <h2>Vérifiez votre sauvegarde</h2>
        <p>Saisissez les mots demandés, à partir de ce que vous avez écrit.</p>
        <form class="form" data-form autocomplete="off">
          ${quiz.map((i) => `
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
    const form = body.querySelector('[data-form]');
    const err = body.querySelector('[data-err]');
    body.querySelector('[data-again]').addEventListener('click', () => go(1));
    form.querySelector('input').focus();
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const inputs = [...form.querySelectorAll('input[data-i]')];
      let ok = true;
      for (const input of inputs) {
        const good = input.value.trim().toLowerCase() === words[Number(input.dataset.i)];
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
  function renderPassword() {
    renderPasswordStep(body, { onDone: (pw) => { password = pw; go(4); } });
  }

  // --- 5. Confirmation -----------------------------------------------------
  function renderConfirm() {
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
    const ack = body.querySelector('[data-ack]');
    const btn = body.querySelector('[data-create]');
    const err = body.querySelector('[data-err]');
    ack.addEventListener('change', () => { btn.disabled = !ack.checked; });
    btn.addEventListener('click', async () => {
      busy = true;
      btn.disabled = true;
      btn.textContent = 'Chiffrement…';
      try {
        const wallet = await createWallet({
          phrase,
          password,
          wordCount: WORD_COUNT,
          name: body.querySelector('[data-name]').value.trim(),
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
        err.textContent = e?.message || String(e);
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

function showError(body, err) {
  const div = document.createElement('div');
  div.className = 'inline-error';
  div.textContent = err?.message || String(err);
  body.appendChild(div);
}
