// Parcours d'import d'un wallet existant par sa phrase de récupération BIP39 (12 ou 24 mots).
//   1. Avertissements   2. Saisie de la phrase (masquée par défaut)
//   3. Aperçu : adresse n° 0 et soldes trouvés (données publiques uniquement)
//   4. Mot de passe   5. Confirmation explicite
// La phrase n'existe qu'en mémoire pendant le parcours et n'est enregistrée que chiffrée.
import { previewImport, createWallet, deleteWallet, normalizePhrase, DERIVATION_PATH } from '../wallet/wallet.ts';
import { formatKas, unitFor } from '../wallet/balance.ts';
import { renderPasswordStep } from './password-step.ts';
import { escapeHtml } from './status.ts';
import { el as find, all } from './dom.ts';
import type { BalancesRpc } from '../wallet/addresses.ts';
import { errorMessage } from '../util/json.ts';
import { suggestWords, completeWord, isBip39Word } from '../wallet/word-suggest.ts';

/** Données publiques dérivées de la phrase saisie. */
type ImportPreview = Awaited<ReturnType<typeof previewImport>>;
/** Wallet importé (vue publique, sans le coffre chiffré). */
export type ImportedWallet = Awaited<ReturnType<typeof createWallet>>;

export interface ImportFlow {
  open(): void;
}

export function createImportFlow(root: HTMLElement, { connection, getNetworkId, onImported }: {
  connection: { readonly isReady: boolean; readonly rpc: BalancesRpc | null };
  getNetworkId: () => string;
  onImported: (wallet: ImportedWallet) => void;
}): ImportFlow {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Importer un wallet');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-back aria-label="Retour">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
        </button>
        <h1>Importer un wallet</h1>
        <span class="spacer"></span>
      </header>
      <ol class="stepper" aria-hidden="true"><li></li><li></li><li></li><li></li><li></li></ol>
      <div class="step-body" data-body></div>
    </div>
  `;
  root.appendChild(el);
  const body = find(el, '[data-body]', HTMLElement);
  const steps = all(el, '.stepper li', HTMLElement);

  let words: string[] | null = null;      // mots saisis (mémoire uniquement)
  let wordCount = 24;
  let preview: ImportPreview | null = null;    // données publiques dérivées
  let password: string | null = null;
  let step = 0;
  let busy = false;

  // Posé par l'étape 2 avant les étapes qui le lisent.
  const previewOf = (): ImportPreview => { if (!preview) throw new TypeError("Cannot read properties of null (reading 'wordCount')"); return preview; };

  function wipe(): void {
    words = null; preview = null; password = null; wordCount = 24;
    body.innerHTML = '';
  }
  function close(): void { if (busy) return; wipe(); el.hidden = true; }
  function go(n: number): void {
    step = n;
    steps.forEach((li, i) => { li.dataset.state = i < n ? 'done' : i === n ? 'current' : ''; });
    body.innerHTML = '';
    [renderIntro, renderPhrase, renderPreview, renderPassword, renderConfirm][n]();
    find(el, '.sheet-panel', HTMLElement).scrollTop = 0;
  }

  find(el, '[data-back]', HTMLElement).addEventListener('click', () => {
    if (busy) return;
    if (step === 0) close(); else go(step - 1);
  });

  // --- 1. Avertissements ---------------------------------------------------
  function renderIntro(): void {
    body.innerHTML = `
      <section class="card prose">
        <h2>Avant d’importer</h2>
        <p>Vous allez saisir la <strong>phrase de récupération</strong> d’un wallet existant (12 ou 24 mots).
           Elle sera chiffrée sur cet appareil avec un mot de passe.</p>
        <ul class="checks">
          <li><label><input type="checkbox" /> <span>J’utilise un appareil de confiance, et personne ne regarde mon écran.</span></label></li>
          <li><label><input type="checkbox" /> <span>Personne ne m’a demandé de saisir ma phrase ici : un site ou une personne qui la réclame cherche à voler les fonds.</span></label></li>
        </ul>
        <p class="hint">Compatible avec les wallets Kaspa standard (chemin ${DERIVATION_PATH}). La phrase secrète BIP39 optionnelle (« 25e mot ») n’est pas encore prise en charge.</p>
      </section>
      <button class="btn btn-primary btn-block" data-next disabled>Saisir ma phrase</button>
    `;
    const boxes = all(body, 'input[type="checkbox"]', HTMLInputElement);
    const next = find(body, '[data-next]', HTMLButtonElement);
    boxes.forEach((b) => b.addEventListener('change', () => { next.disabled = !boxes.every((x) => x.checked); }));
    next.addEventListener('click', () => go(1));
  }

  // --- 2. Saisie -------------------------------------------------------------
  function renderPhrase(): void {
    body.innerHTML = `
      <section class="card prose">
        <h2>Phrase de récupération</h2>
        <div class="segmented" role="radiogroup" data-count>
          <label><input type="radio" name="wc" value="12" ${wordCount === 12 ? 'checked' : ''} /><span>12 mots</span></label>
          <label><input type="radio" name="wc" value="24" ${wordCount === 24 ? 'checked' : ''} /><span>24 mots</span></label>
        </div>
        <p class="hint">Vous pouvez coller la phrase entière dans la première case. Dès les premières lettres, les mots possibles sont proposés : touchez-en un pour le choisir.</p>
        <form data-form autocomplete="off">
          <ol class="seed-inputs masked" data-grid></ol>
          <div class="btn-row between">
            <button type="button" class="btn btn-ghost btn-sm" data-toggle>Afficher les mots</button>
            <button type="button" class="btn btn-ghost btn-sm" data-clear>Effacer</button>
          </div>
          <div class="inline-error" data-err hidden></div>
          <button class="btn btn-primary btn-block" type="submit">Continuer</button>
        </form>
      </section>
    `;
    const grid = find(body, '[data-grid]', HTMLElement);
    const form = find(body, '[data-form]', HTMLFormElement);
    const err = find(body, '[data-err]', HTMLElement);
    const toggle = find(body, '[data-toggle]', HTMLElement);

    const build = (prefill: readonly string[] = []) => {
      grid.innerHTML = Array.from({ length: wordCount }, (_, i) => `
        <li><input type="text" data-i="${i}" aria-label="Mot ${i + 1}" autocomplete="off" autocapitalize="off"
             autocorrect="off" spellcheck="false" aria-autocomplete="list" aria-controls="seed-suggest"
             value="${escapeHtml(prefill[i] ?? '')}" /></li>`).join('');
    };
    const inputs = (): HTMLInputElement[] => all(grid, 'input', HTMLInputElement);
    build(words ?? []);

    find(body, '[data-count]', HTMLElement).addEventListener('change', (e) => {
      const kept = inputs().map((i) => i.value);
      // e.target : un des deux boutons radio.
      wordCount = Number(e.target instanceof HTMLInputElement ? e.target.value : undefined);
      build(kept);
    });
    toggle.addEventListener('click', () => {
      const masked = grid.classList.toggle('masked');
      toggle.textContent = masked ? 'Afficher les mots' : 'Masquer les mots';
      // Safari (iOS) ne redessine pas le texte déjà affiché quand -webkit-text-security change :
      // il restait un mélange de points et de la dernière lettre. Les cases sont recréées avec
      // leurs valeurs pour être dessinées à neuf dans le bon mode.
      build(inputs().map((i) => i.value));
    });
    find(body, '[data-clear]', HTMLElement).addEventListener('click', () => { inputs().forEach((i) => { i.value = ''; }); inputs()[0].focus(); });

    // Coller une phrase complète : répartition sur les cases (et choix automatique de 12/24).
    grid.addEventListener('paste', (e) => {
      const text = e.clipboardData?.getData('text') ?? '';
      const parts = normalizePhrase(text).split(' ').filter(Boolean);
      if (parts.length < 2) return;
      e.preventDefault();
      if (parts.length === 12 || parts.length === 24) {
        wordCount = parts.length;
        find(body, `input[name="wc"][value="${wordCount}"]`, HTMLInputElement).checked = true;
        build(parts);
      } else {
        const start = Number((e.target instanceof HTMLElement ? e.target.dataset.i : undefined) ?? 0);
        parts.forEach((w, k) => { const inp = inputs()[start + k]; if (inp) inp.value = w; });
      }
    });
    // --- Suggestions de mots BIP-39 -------------------------------------------
    // Une seule liste, placée sous la case en cours. Elle n'existe que pendant la saisie :
    // rien n'est conservé. Les mots proposés s'affichent en clair même quand la saisie est
    // masquée (l'utilisateur a confirmé à l'étape 1 que personne ne regarde son écran).
    const bar = document.createElement('div');
    bar.className = 'seed-suggest';
    bar.id = 'seed-suggest';
    bar.setAttribute('role', 'listbox');
    bar.setAttribute('aria-label', 'Mots possibles');
    let active = -1;
    const options = (): HTMLButtonElement[] => all(bar, 'button', HTMLButtonElement);
    const hideSuggestions = () => {
      bar.remove();
      bar.replaceChildren();
      active = -1;
    };
    const showSuggestions = (input: HTMLInputElement) => {
      const found = suggestWords(input.value);
      if (!found.length) { hideSuggestions(); return; }
      bar.replaceChildren(...found.map((w, k) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.tabIndex = -1;
        b.id = `seed-suggest-${k}`;
        b.setAttribute('role', 'option');
        b.dataset.word = w;
        b.textContent = w;
        return b;
      }));
      active = -1;
      markActive(input);
      if (input.parentElement && bar.parentElement !== input.parentElement) input.parentElement.append(bar);
    };
    function markActive(input: HTMLInputElement): void {
      options().forEach((b, k) => b.setAttribute('aria-selected', String(k === active)));
      if (active >= 0) input.setAttribute('aria-activedescendant', `seed-suggest-${active}`);
      else input.removeAttribute('aria-activedescendant');
    }
    /** Écrit le mot choisi dans la case et passe à la suivante (ou quitte la dernière). */
    const accept = (input: HTMLInputElement, word: string, move = true) => {
      input.value = word;
      input.classList.remove('invalid');
      hideSuggestions();
      if (!move) return;
      const nextInput = inputs()[Number(input.dataset.i) + 1];
      if (nextInput) nextInput.focus(); else input.blur();
    };
    const inputOf = (t: EventTarget | null): HTMLInputElement | null =>
      t instanceof HTMLInputElement && t.dataset.i !== undefined ? t : null;

    grid.addEventListener('input', (e) => {
      const input = inputOf(e.target);
      if (!input) return;
      input.classList.remove('invalid');
      // Claviers de téléphone : l'espace arrive dans la case au lieu d'un keydown exploitable.
      // Espace en fin de mot : on complète si c'est sans ambiguïté, puis on passe à la case suivante.
      if (/\S\s+$/.test(input.value) && input.value.trim().split(/\s+/).length === 1) {
        const word = input.value.trim();
        accept(input, completeWord(word) ?? word.toLowerCase());
        return;
      }
      showSuggestions(input);
    });
    grid.addEventListener('focusin', (e) => { const input = inputOf(e.target); if (input) showSuggestions(input); });
    grid.addEventListener('focusout', (e) => {
      const input = inputOf(e.target);
      if (!input) return;
      hideSuggestions();
      // Mot hors liste : signalé dès la sortie de la case.
      input.classList.toggle('invalid', input.value.trim() !== '' && !isBip39Word(input.value));
    });
    // Toucher une suggestion ne doit pas retirer le focus de la case (le clavier reste ouvert).
    bar.addEventListener('pointerdown', (e) => e.preventDefault());
    bar.addEventListener('mousedown', (e) => e.preventDefault());
    bar.addEventListener('click', (e) => {
      const word = e.target instanceof HTMLElement ? e.target.closest('button')?.dataset.word : undefined;
      const input = inputOf(bar.parentElement?.querySelector('input') ?? null);
      if (word && input) accept(input, word);
    });

    // Flèches : parcourir les suggestions. Espace ou Entrée : valider la suggestion choisie, ou
    // compléter le mot s'il n'y en a qu'un possible, puis passer au mot suivant. Tab complète aussi.
    grid.addEventListener('keydown', (e) => {
      const input = inputOf(e.target);
      if (!input) return;
      const opts = options();
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && opts.length) {
        e.preventDefault();
        active = e.key === 'ArrowDown' ? (active + 1) % opts.length : (active <= 0 ? opts.length : active) - 1;
        markActive(input);
        return;
      }
      if (e.key === 'Escape' && opts.length) { e.preventDefault(); hideSuggestions(); return; }
      if (e.key === ' ' || e.key === 'Enter' || e.key === 'Tab') {
        const chosen = active >= 0 ? opts[active]?.dataset.word : completeWord(input.value);
        if (e.key === 'Tab') {
          if (chosen) accept(input, chosen, false);
          return; // Tab garde son comportement : case suivante.
        }
        if (chosen) { e.preventDefault(); accept(input, chosen); return; }
        const nextInput = inputs()[Number(input.dataset.i) + 1];
        if (nextInput) { e.preventDefault(); nextInput.focus(); }
      }
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const vals = inputs().map((i) => i.value.trim().toLowerCase());
      inputs().forEach((i, k) => i.classList.toggle('invalid', !/^[a-z]+$/.test(vals[k])));
      err.hidden = true;
      if (vals.some((v) => !/^[a-z]+$/.test(v))) {
        err.hidden = false;
        err.textContent = 'Chaque case doit contenir un seul mot (lettres minuscules).';
        return;
      }
      const unknown = vals.map((v, k) => (isBip39Word(v) ? -1 : k)).filter((k) => k >= 0);
      if (unknown.length) {
        unknown.forEach((k) => inputs()[k].classList.add('invalid'));
        err.hidden = false;
        err.textContent = `Mot${unknown.length > 1 ? 's' : ''} n° ${unknown.map((k) => k + 1).join(', ')} : absent${unknown.length > 1 ? 's' : ''} de la liste BIP-39.`;
        return;
      }
      const btn = find(form, 'button[type="submit"]', HTMLButtonElement);
      btn.disabled = true;
      btn.textContent = 'Vérification…';
      try {
        preview = await previewImport(vals.join(' '), getNetworkId());
        words = vals;
        inputs().forEach((i) => { i.value = ''; });
        go(2);
      } catch (ex) {
        btn.disabled = false;
        btn.textContent = 'Continuer';
        err.hidden = false;
        err.textContent = errorMessage(ex);
      }
    });
    inputs()[0].focus();
  }

  // --- 3. Aperçu ---------------------------------------------------------------
  function renderPreview(): void {
    const net = getNetworkId();
    const unit = unitFor(net);
    const preview = previewOf();
    body.innerHTML = `
      <section class="card prose">
        <h2>Est-ce bien votre wallet ?</h2>
        <p>Phrase valide (${preview.wordCount} mots). Voici l’adresse principale dérivée :</p>
        <div class="address mono small">${escapeHtml(preview.receive[0])}</div>
        <div class="scan" data-scan><span class="muted">Recherche des soldes…</span></div>
      </section>
      <button class="btn btn-primary btn-block" data-next>C’est mon wallet, continuer</button>
      <button class="btn btn-ghost btn-block" data-retype>Ressaisir la phrase</button>
    `;
    find(body, '[data-next]', HTMLElement).addEventListener('click', () => go(3));
    find(body, '[data-retype]', HTMLElement).addEventListener('click', () => { words = null; resetPreview(); go(1); });
    scanBalances(find(body, '[data-scan]', HTMLElement), unit);
  }

  // `preview = null` depuis une fonction où `preview` désigne la copie locale de l'étape.
  function resetPreview(): void { preview = null; }

  async function scanBalances(box: HTMLElement, unit: string): Promise<void> {
    if (!connection.isReady) {
      box.innerHTML = '<span class="muted">Aucun nœud connecté : le solde ne peut pas être vérifié maintenant.</span>';
      return;
    }
    const preview = previewOf();
    const all = [...preview.receive, ...preview.change];
    try {
      const rpc = connection.rpc;
      if (!rpc) throw new TypeError("Cannot read properties of null (reading 'getBalancesByAddresses')");
      const { entries } = await rpc.getBalancesByAddresses({ addresses: all });
      if (!box.isConnected) return;
      const byAddr = new Map(entries.map((x) => [x.address?.toString?.() ?? String(x.address), BigInt(x.balance ?? 0n)]));
      const main = byAddr.get(preview.receive[0]) ?? 0n;
      let others = 0n;
      let othersCount = 0;
      for (const a of all.slice(1)) {
        const b = byAddr.get(a) ?? 0n;
        if (b > 0n) { others += b; othersCount++; }
      }
      box.innerHTML = `
        <dl class="summary">
          <dt>Solde trouvé</dt><dd><strong>${formatKas(main + others)} ${unit}</strong></dd>
          <dt>Adresses avec des fonds</dt><dd>${othersCount + (main > 0n ? 1 : 0)} sur ${all.length} analysées</dd>
        </dl>
        ${others > 0n ? `<p class="hint">Les fonds répartis sur plusieurs adresses sont tous pris en compte : après l’import, kCovenants
          recherche automatiquement les adresses utilisées de ce wallet (connexion au nœud requise).</p>` : ''}
        ${main === 0n && others === 0n ? '<p class="hint">Aucun fonds trouvé sur ces adresses. Si vous attendiez un solde, vérifiez la phrase et le réseau sélectionné.</p>' : ''}
      `;
    } catch (ex) {
      if (box.isConnected) box.innerHTML = `<span class="field-error">Vérification du solde impossible : ${escapeHtml(errorMessage(ex))}</span>`;
    }
  }

  // --- 4. Mot de passe ---------------------------------------------------------
  function renderPassword(): void {
    renderPasswordStep(body, { onDone: (pw) => { password = pw; go(4); } });
  }

  // --- 5. Confirmation ---------------------------------------------------------
  function renderConfirm(): void {
    const preview = previewOf();
    body.innerHTML = `
      <section class="card prose">
        <h2>Récapitulatif</h2>
        <dl class="summary">
          <dt>Type</dt><dd>Wallet HD importé</dd>
          <dt>Phrase</dt><dd>${preview.wordCount} mots (BIP39)</dd>
          <dt>Chemin de dérivation</dt><dd class="mono">${DERIVATION_PATH}</dd>
          <dt>Adresse n° 0</dt><dd class="mono small">${escapeHtml(shortAddr(preview.receive[0]))}</dd>
          <dt>Stockage</dt><dd>Phrase chiffrée sur cet appareil uniquement</dd>
        </dl>
        <label class="field">
          <span>Nom du wallet</span>
          <input type="text" data-name value="Wallet importé" maxlength="40" />
        </label>
        <label class="checks single"><input type="checkbox" data-ack /> <span>Je confirme l’import de ce wallet sur cet appareil.</span></label>
        <div class="inline-error" data-err hidden></div>
      </section>
      <button class="btn btn-primary btn-block" data-create disabled>Importer le wallet</button>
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
        // Posés aux étapes 2 et 4, avant que ce bouton existe.
        if (words === null || password === null) throw new Error('Parcours d’import incomplet.');
        const wallet = await createWallet({
          phrase: words.join(' '),
          password,
          wordCount: preview.wordCount,
          name: find(body, '[data-name]', HTMLInputElement).value.trim() || 'Wallet importé',
          origin: 'imported',
        });
        if (wallet.accountXpub !== preview.accountXpub) {
          deleteWallet(wallet.id);
          throw new Error('Incohérence de dérivation : import annulé.');
        }
        busy = false;
        wipe();
        el.hidden = true;
        onImported(wallet);
      } catch (e) {
        busy = false;
        btn.disabled = false;
        btn.textContent = 'Importer le wallet';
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

function shortAddr(a: string): string {
  const [p, b] = a.split(':');
  return `${p}:${b.slice(0, 8)}…${b.slice(-8)}`;
}
