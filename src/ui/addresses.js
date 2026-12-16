// Écran « Adresses » : toutes les adresses suivies du wallet (réception et rendu de monnaie), avec leur solde.
// Uniquement des données publiques (dérivées de la clé publique du compte).
import { escapeHtml } from './status.ts';
import { formatKas, unitFor } from '../wallet/balance.ts';
import { GAP_LIMIT } from '../wallet/addresses.ts';

export function createAddressesScreen(root, { onDiscover, onNewAddress }) {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Adresses');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-close aria-label="Retour">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
        </button>
        <h1>Adresses</h1>
        <span class="spacer"></span>
      </header>
      <section class="card prose">
        <p class="muted small">Wallet HD (BIP44) : chaque adresse est dérivée de votre phrase de récupération.
          Le solde affiché est la somme de toutes ces adresses ; un envoi peut utiliser les fonds de plusieurs d’entre elles.
          Le rendu de monnaie va sur une adresse « Rendu » dédiée.</p>
        <div class="btn-row">
          <button class="btn btn-ghost btn-sm" data-new>Nouvelle adresse de réception</button>
          <button class="btn btn-ghost btn-sm" data-discover>Rechercher les adresses utilisées</button>
        </div>
        <small class="muted" data-status></small>
      </section>
      <section class="list-card" data-list></section>
    </div>
  `;
  root.appendChild(el);
  const $ = (s) => el.querySelector(s);
  let ctx = null; // { book, balance, networkId }

  const close = () => { el.hidden = true; };
  $('[data-close]').addEventListener('click', close);
  el.addEventListener('click', (e) => { if (e.target === el) close(); });

  $('[data-discover]').addEventListener('click', async () => {
    const st = $('[data-status]');
    st.textContent = `Recherche en cours (jusqu’à ${GAP_LIMIT} adresses inutilisées d’affilée)…`;
    try {
      const found = await onDiscover();
      st.textContent = found
        ? `Recherche terminée : dernière adresse utilisée réception n° ${found.receive < 0 ? '—' : found.receive}, rendu n° ${found.change < 0 ? '—' : found.change}.`
        : 'Une recherche est déjà en cours.';
    } catch (ex) {
      st.textContent = `Recherche impossible : ${ex?.message || ex}`;
    }
    render();
  });
  $('[data-new]').addEventListener('click', async () => {
    const st = $('[data-status]');
    try {
      const e = await onNewAddress();
      st.textContent = `Nouvelle adresse de réception n° ${e.index} créée.`;
    } catch (ex) {
      st.textContent = ex?.message || String(ex);
    }
    render();
  });

  function render() {
    if (!ctx || el.hidden) return;
    const { book, balance, networkId } = ctx;
    const by = balance.state.byAddress ?? new Map();
    const u = unitFor(networkId);
    const cur = book.currentReceive.address;
    const chg = book.changeAddress.address;
    $('[data-discover]').disabled = book.discovering;
    $('[data-new]').disabled = !book.canNewReceive;
    const rows = book.tracked().map((e) => {
      const b = by.get(e.address);
      const tags = [
        e.address === cur ? '<span class="pill">réception actuelle</span>' : '',
        e.address === chg ? '<span class="pill pill-muted">prochain rendu</span>' : '',
      ].join('');
      return `
        <div class="addr-row">
          <div class="addr-main">
            <strong>${e.branch === 'receive' ? 'Réception' : 'Rendu'} n° ${e.index}</strong> ${tags}
            <div class="mono small muted" title="${escapeHtml(e.address)}">${escapeHtml(shortAddr(e.address))}</div>
          </div>
          <div class="addr-side">
            <span class="${b > 0n ? '' : 'muted'}">${b == null ? '—' : `${formatKas(b)} ${u}`}</span>
            <button class="btn btn-ghost btn-sm" data-copy="${escapeHtml(e.address)}">Copier</button>
          </div>
        </div>`;
    });
    $('[data-list]').innerHTML = rows.join('');
    $('[data-list]').querySelectorAll('[data-copy]').forEach((btn) => btn.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(btn.dataset.copy); btn.textContent = 'Copiée ✓'; } catch { btn.textContent = 'Échec'; }
      setTimeout(() => { btn.textContent = 'Copier'; }, 1500);
    }));
  }

  return {
    open(c) { ctx = c; el.hidden = false; $('[data-status]').textContent = ''; render(); },
    refresh: render,
  };
}

function shortAddr(a) {
  const [p, b] = a.split(':');
  return `${p}:${b.slice(0, 10)}…${b.slice(-8)}`;
}
