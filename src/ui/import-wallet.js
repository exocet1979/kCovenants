// Parcours d'import d'un wallet existant par sa phrase de récupération BIP39 (12 ou 24 mots).
//   1. Avertissements   2. Saisie de la phrase (masquée par défaut)
//   3. Aperçu : adresse n° 0 et soldes trouvés (données publiques uniquement)
//   4. Mot de passe   5. Confirmation explicite
// La phrase n'existe qu'en mémoire pendant le parcours et n'est enregistrée que chiffrée.
import { previewImport, createWallet, deleteWallet, normalizePhrase, DERIVATION_PATH } from '../wallet/wallet.js';
import { formatKas, unitFor } from '../wallet/balance.js';
import { renderPasswordStep } from './password-step.js';
import { escapeHtml } from './status.js';

export function createImportFlow(root, { connection, getNetworkId, onImported }) {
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
  const body = el.querySelector('[data-body]');
  const steps = [...el.querySelectorAll('.stepper li')];

  let words = null;      // mots saisis (mémoire uniquement)
  let wordCount = 24;
  let preview = null;    // données publiques dérivées
  let password = null;
  let step = 0;
  let busy = false;

  function wipe() {
    words = null; preview = null; password = null; wordCount = 24;
    body.innerHTML = '';
  }
  function close() { if (busy) return; wipe(); el.hidden = true; }
  function go(n) {
    step = n;
    steps.forEach((li, i) => { li.dataset.state = i < n ? 'done' : i === n ? 'current' : ''; });
    body.innerHTML = '';
    [renderIntro, renderPhrase, renderPreview, renderPassword, renderConfirm][n]();
    el.querySelector('.sheet-panel').scrollTop = 0;
  }

  el.querySelector('[data-back]').addEventListener('click', () => {
    if (busy) return;
    if (step === 0) close(); else go(step - 1);
  });

  // --- 1. Avertissements ---------------------------------------------------
  function renderIntro() {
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
    const boxes = [...body.querySelectorAll('input[type="checkbox"]')];
    const next = body.querySelector('[data-next]');
    boxes.forEach((b) => b.addEventListener('change', () => { next.disabled = !boxes.every((x) => x.checked); }));
    next.addEventListener('click', () => go(1));
  }

  // --- 2. Saisie -------------------------------------------------------------
  function renderPhrase() {
    body.innerHTML = `
      <section class="card prose">
        <h2>Phrase de récupération</h2>
        <div class="segmented" role="radiogroup" data-count>
          <label><input type="radio" name="wc" value="12" ${wordCount === 12 ? 'checked' : ''} /><span>12 mots</span></label>
          <label><input type="radio" name="wc" value="24" ${wordCount === 24 ? 'checked' : ''} /><span>24 mots</span></label>
        </div>
        <p class="hint">Vous pouvez coller la phrase entière dans la première case.</p>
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
    const grid = body.querySelector('[data-grid]');
    const form = body.querySelector('[data-form]');
    const err = body.querySelector('[data-err]');
    const toggle = body.querySelector('[data-toggle]');

    const build = (prefill = []) => {
      grid.innerHTML = Array.from({ length: wordCount }, (_, i) => `
        <li><input type="text" data-i="${i}" aria-label="Mot ${i + 1}" autocomplete="off" autocapitalize="off"
             autocorrect="off" spellcheck="false" value="${escapeHtml(prefill[i] ?? '')}" /></li>`).join('');
    };
    const inputs = () => [...grid.querySelectorAll('input')];
    build(words ?? []);

    body.querySelector('[data-count]').addEventListener('change', (e) => {
      const kept = inputs().map((i) => i.value);
      wordCount = Number(e.target.value);
      build(kept);
    });
    toggle.addEventListener('click', () => {
      const masked = grid.classList.toggle('masked');
      toggle.textContent = masked ? 'Afficher les mots' : 'Masquer les mots';
    });
    body.querySelector('[data-clear]').addEventListener('click', () => { inputs().forEach((i) => { i.value = ''; }); inputs()[0].focus(); });

    // Coller une phrase complète : répartition sur les cases (et choix automatique de 12/24).
    grid.addEventListener('paste', (e) => {
      const text = e.clipboardData?.getData('text') ?? '';
      const parts = normalizePhrase(text).split(' ').filter(Boolean);
      if (parts.length < 2) return;
      e.preventDefault();
      if (parts.length === 12 || parts.length === 24) {
        wordCount = parts.length;
        body.querySelector(`input[name="wc"][value="${wordCount}"]`).checked = true;
        build(parts);
      } else {
        const start = Number(e.target.dataset.i ?? 0);
        parts.forEach((w, k) => { const inp = inputs()[start + k]; if (inp) inp.value = w; });
      }
    });
    // Espace ou Entrée : passer au mot suivant.
    grid.addEventListener('keydown', (e) => {
      if ((e.key === ' ' || e.key === 'Enter') && e.target.dataset.i !== undefined) {
        const nextInput = inputs()[Number(e.target.dataset.i) + 1];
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
      const btn = form.querySelector('button[type="submit"]');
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
        err.textContent = ex?.message || String(ex);
      }
    });
    inputs()[0].focus();
  }

  // --- 3. Aperçu ---------------------------------------------------------------
  function renderPreview() {
    const net = getNetworkId();
    const unit = unitFor(net);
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
    body.querySelector('[data-next]').addEventListener('click', () => go(3));
    body.querySelector('[data-retype]').addEventListener('click', () => { words = null; preview = null; go(1); });
    scanBalances(body.querySelector('[data-scan]'), unit);
  }

  async function scanBalances(box, unit) {
    if (!connection.isReady) {
      box.innerHTML = '<span class="muted">Aucun nœud connecté : le solde ne peut pas être vérifié maintenant.</span>';
      return;
    }
    const all = [...preview.receive, ...preview.change];
    try {
      const { entries } = await connection.rpc.getBalancesByAddresses({ addresses: all });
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
          <dt>Solde de l’adresse n° 0</dt><dd><strong>${formatKas(main)} ${unit}</strong></dd>
          <dt>Autres adresses analysées</dt><dd>${all.length - 1}</dd>
        </dl>
        ${others > 0n ? `<div class="inline-warn">${formatKas(others)} ${unit} se trouvent sur ${othersCount} autre(s) adresse(s) de ce wallet.
          kCovenants ne gère pour l’instant que l’adresse n° 0 : ces fonds ne seront ni affichés ni dépensables ici
          (ils restent intacts et accessibles depuis votre autre wallet).</div>` : ''}
        ${main === 0n && others === 0n ? '<p class="hint">Aucun fonds trouvé sur ces adresses. Si vous attendiez un solde, vérifiez la phrase et le réseau sélectionné.</p>' : ''}
      `;
    } catch (ex) {
      if (box.isConnected) box.innerHTML = `<span class="field-error">Vérification du solde impossible : ${escapeHtml(ex?.message || String(ex))}</span>`;
    }
  }

  // --- 4. Mot de passe ---------------------------------------------------------
  function renderPassword() {
    renderPasswordStep(body, { onDone: (pw) => { password = pw; go(4); } });
  }

  // --- 5. Confirmation ---------------------------------------------------------
  function renderConfirm() {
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
          phrase: words.join(' '),
          password,
          wordCount: preview.wordCount,
          name: body.querySelector('[data-name]').value.trim() || 'Wallet importé',
          origin: 'imported',
        });
        if (wallet.accountXpub !== preview.accountXpub) {
          deleteWallet();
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

function shortAddr(a) {
  const [p, b] = a.split(':');
  return `${p}:${b.slice(0, 8)}…${b.slice(-8)}`;
}
