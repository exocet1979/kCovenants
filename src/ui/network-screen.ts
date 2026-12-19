// Choix du réseau Kaspa (mainnet ou testnet). Passer sur mainnet demande une confirmation : les KAS y sont réels.
import { NETWORKS, networkById } from '../node/networks.ts';
import type { Network } from '../node/networks.ts';
import { escapeHtml } from './status.ts';
import { all, el as find } from './dom.ts';

export interface NetworkScreen {
  open(): void;
}

const CLOSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

export function createNetworkScreen(root: HTMLElement, { getNetworkId, onSwitch }: {
  getNetworkId: () => string;
  onSwitch: (networkId: string) => void;
}): NetworkScreen {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Réseau Kaspa');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <span class="spacer"></span>
        <h1>Réseau</h1>
        <button class="icon-btn" data-close aria-label="Fermer">${CLOSE}</button>
      </header>
      <div class="step-body" data-body></div>
    </div>`;
  root.appendChild(el);
  const body = find(el, '[data-body]', HTMLElement);
  const close = () => { el.hidden = true; body.innerHTML = ''; };
  find(el, '[data-close]', HTMLElement).addEventListener('click', close);
  el.addEventListener('click', (e) => { if (e.target === el) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !el.hidden) close(); });

  const apply = (n: Network): void => { close(); onSwitch(n.id); };

  function renderChoice(): void {
    const current = getNetworkId();
    body.innerHTML = `
      <div class="network-list">
        ${NETWORKS.map((n) => `
          <button class="wallet-row" data-network="${n.id}"${n.id === current ? ' aria-current="true"' : ''}>
            <span class="wallet-ico" aria-hidden="true">${n.real ? 'K' : 'T'}</span>
            <span class="network-text"><strong>${escapeHtml(n.label)}</strong>
              <small>${n.real ? 'Réseau principal : les KAS ont une valeur réelle.' : 'Réseau de test : les TKAS n’ont pas de valeur.'}</small></span>
            ${n.id === current ? '<span class="network-on">Actif</span>' : '<span class="chev" aria-hidden="true">›</span>'}
          </button>`).join('')}
      </div>
      <p class="muted small">Votre phrase de récupération reste la même, mais chaque réseau a ses propres adresses, son solde, son historique et ses covenants.</p>`;
    for (const b of all(body, '[data-network]', HTMLElement)) {
      b.addEventListener('click', () => {
        const n = networkById(b.dataset.network);
        if (!n || n.id === getNetworkId()) { close(); return; }
        if (n.real) renderConfirm(n); else apply(n);
      });
    }
  }

  function renderConfirm(n: Network): void {
    body.innerHTML = `
      <section class="card danger-card">
        <strong>Passer sur ${escapeHtml(n.label)} ?</strong>
        <p>Vous allez utiliser de <strong>vrais KAS</strong>. Un envoi ne peut pas être annulé, et les fonds placés dans un covenant n’en sortent que selon ses règles.</p>
        <p>Essayez d’abord chaque type de covenant sur le testnet, puis commencez avec un petit montant.</p>
        <div class="btn-row">
          <button class="btn btn-ghost" data-cancel>Annuler</button>
          <button class="btn btn-primary" data-confirm-network>Passer sur ${escapeHtml(n.label)}</button>
        </div>
      </section>`;
    find(body, '[data-cancel]', HTMLElement).addEventListener('click', renderChoice);
    find(body, '[data-confirm-network]', HTMLElement).addEventListener('click', () => apply(n));
  }

  return { open() { renderChoice(); el.hidden = false; } };
}
