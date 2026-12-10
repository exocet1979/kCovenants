// Écran « Recevoir » : affiche l'adresse de réception (publique) du compte.
import { escapeHtml } from './status.js';

export function createReceiveScreen(root) {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Recevoir');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-close aria-label="Retour">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
        </button>
        <h1>Recevoir</h1>
        <span class="spacer"></span>
      </header>
      <section class="card prose receive">
        <p class="muted" data-net></p>
        <div class="address mono" data-address></div>
        <button class="btn btn-primary btn-block" data-copy>Copier l’adresse</button>
        <p class="hint" data-warn></p>
      </section>
    </div>
  `;
  root.appendChild(el);
  const $ = (s) => el.querySelector(s);
  let address = '';

  const close = () => { el.hidden = true; };
  $('[data-close]').addEventListener('click', close);
  el.addEventListener('click', (e) => { if (e.target === el) close(); });
  $('[data-copy]').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    try {
      await navigator.clipboard.writeText(address);
      btn.textContent = 'Adresse copiée ✓';
    } catch {
      btn.textContent = 'Copie impossible : sélectionnez l’adresse';
    }
    setTimeout(() => { btn.textContent = 'Copier l’adresse'; }, 2000);
  });

  return {
    open({ address: a, networkId }) {
      address = a;
      $('[data-net]').textContent = `Adresse de réception n° 0 · ${networkId}`;
      $('[data-address]').innerHTML = escapeHtml(a);
      $('[data-warn]').textContent = networkId.startsWith('testnet')
        ? 'Réseau de test : n’envoyez que des KAS de test (TKAS) à cette adresse.'
        : 'Vérifiez toujours l’adresse complète avant de la communiquer.';
      el.hidden = false;
    },
  };
}
