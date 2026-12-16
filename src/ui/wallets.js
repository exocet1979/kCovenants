// Liste des wallets de l'appareil : changer de wallet actif, en ajouter un (création ou import), renommer.
// Le changement ne déchiffre rien : il n'affiche que des données publiques (nom, adresse n° 0).
import { listWallets, receiveAddress, renameWallet } from '../wallet/wallet.js';
import { escapeHtml } from './status.ts';
import { shortAddr } from './vault.js';

const CLOSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

export function createWalletsScreen(root, { getNetworkId, onSwitch, onCreate, onImport, onRenamed }) {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Wallets');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <span class="spacer"></span>
        <h1>Wallets</h1>
        <button class="icon-btn" data-close aria-label="Fermer">${CLOSE}</button>
      </header>
      <div class="step-body" data-body></div>
    </div>`;
  root.appendChild(el);
  const body = el.querySelector('[data-body]');
  const close = () => { el.hidden = true; body.innerHTML = ''; };
  el.querySelector('[data-close]').addEventListener('click', close);
  el.addEventListener('click', (e) => { if (e.target === el) close(); });

  async function render() {
    const wallets = listWallets();
    const networkId = getNetworkId();
    const addrs = await Promise.all(wallets.map((w) => receiveAddress(w, networkId, 0).catch(() => '')));
    body.innerHTML = `
      <section class="list-card">
        ${wallets.length ? `<ul class="wallet-list">
          ${wallets.map((w, i) => `<li>
            <button class="wallet-row" data-id="${escapeHtml(w.id)}" ${w.active ? 'aria-current="true"' : ''}>
              <span class="wallet-ico">${escapeHtml((w.name.trim()[0] || '?').toUpperCase())}</span>
              <span class="tx-main">
                <span class="tx-label">${escapeHtml(w.name)}</span>
                <span class="tx-sub mono">${escapeHtml(shortAddr(addrs[i]))}</span>
              </span>
              <span class="wallet-check" aria-hidden="true">${w.active ? '✓' : ''}</span>
            </button>
          </li>`).join('')}
        </ul>` : '<div class="empty"><p>Aucun wallet sur cet appareil.</p></div>'}
      </section>
      <section class="card prose">
        <p class="muted small">Chaque wallet a sa propre phrase de récupération et son propre mot de passe. Les covenants,
          adresses et l’historique sont rangés par wallet.</p>
        <div class="btn-row">
          <button class="btn btn-primary" data-create>Créer un wallet</button>
          <button class="btn btn-ghost" data-import>Importer</button>
        </div>
      </section>
      ${wallets.length ? `<form class="card form" data-rename autocomplete="off">
        <label class="field"><span>Renommer le wallet actif</span>
          <input name="name" maxlength="40" value="${escapeHtml(wallets.find((w) => w.active)?.name ?? '')}" /></label>
        <div class="inline-error" data-err hidden></div>
        <button class="btn btn-ghost btn-sm" type="submit">Renommer</button>
      </form>` : ''}`;
    body.querySelectorAll('[data-id]').forEach((b) => b.addEventListener('click', () => {
      const w = wallets.find((x) => x.id === b.dataset.id);
      close();
      if (w && !w.active) onSwitch(w.id);
    }));
    body.querySelector('[data-create]').addEventListener('click', () => { close(); onCreate(); });
    body.querySelector('[data-import]').addEventListener('click', () => { close(); onImport(); });
    body.querySelector('[data-rename]')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const active = wallets.find((w) => w.active);
      try {
        renameWallet(active.id, e.target.name.value);
        onRenamed?.();
        render();
      } catch (ex) {
        const err = body.querySelector('[data-err]');
        err.hidden = false;
        err.textContent = ex.message;
      }
    });
  }

  return {
    open() {
      if (!el.hidden) return;
      el.hidden = false;
      render();
    },
  };
}
