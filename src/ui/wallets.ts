// Liste des wallets de l'appareil : changer de wallet actif, en ajouter un (création ou import), renommer.
// Le changement ne déchiffre rien : il n'affiche que des données publiques (nom, adresse n° 0).
import { listWallets, receiveAddress, renameWallet } from '../wallet/wallet.ts';
import { escapeHtml } from './status.ts';
import { shortAddr } from './vault.ts';
import { el as find, all, control } from './dom.ts';
import { prop } from '../util/json.ts';

export interface WalletsScreen {
  open(): void;
}

/** Initiale affichée pour un wallet : `name.trim()[0]`, avec la TypeError d'origine si le nom n'est pas un texte. */
function initialOf(name: unknown): string {
  if (typeof name !== 'string') {
    throw new TypeError(name == null ? `Cannot read properties of ${String(name)} (reading 'trim')` : 'w.name.trim is not a function');
  }
  return name.trim()[0];
}

const CLOSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

export function createWalletsScreen(root: HTMLElement, { getNetworkId, onSwitch, onCreate, onImport, onRenamed }: {
  getNetworkId: () => string;
  onSwitch: (id: string) => void;
  onCreate: () => void;
  onImport: () => void;
  onRenamed?: () => void;
}): WalletsScreen {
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
  const body = find(el, '[data-body]', HTMLElement);
  const close = () => { el.hidden = true; body.innerHTML = ''; };
  find(el, '[data-close]', HTMLElement).addEventListener('click', close);
  el.addEventListener('click', (e) => { if (e.target === el) close(); });

  async function render(): Promise<void> {
    const wallets = listWallets();
    const networkId = getNetworkId();
    const addrs = await Promise.all(wallets.map((w) => receiveAddress(w, networkId, 0).catch(() => '')));
    body.innerHTML = `
      <section class="list-card">
        ${wallets.length ? `<ul class="wallet-list">
          ${wallets.map((w, i) => `<li>
            <button class="wallet-row" data-id="${escapeHtml(w.id)}" ${w.active ? 'aria-current="true"' : ''}>
              <span class="wallet-ico">${escapeHtml((initialOf(w.name) || '?').toUpperCase())}</span>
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
    all(body, '[data-id]', HTMLElement).forEach((b) => b.addEventListener('click', () => {
      const w = wallets.find((x) => x.id === b.dataset.id);
      close();
      if (w && !w.active) onSwitch(w.id);
    }));
    find(body, '[data-create]', HTMLElement).addEventListener('click', () => { close(); onCreate(); });
    find(body, '[data-import]', HTMLElement).addEventListener('click', () => { close(); onImport(); });
    const rename = body.querySelector('[data-rename]');
    if (rename instanceof HTMLFormElement) {
      rename.addEventListener('submit', (e) => {
        e.preventDefault();
        const active = wallets.find((w) => w.active);
        try {
          // Le formulaire n'existe que s'il y a des wallets, dont un actif.
          if (!active) throw new TypeError("Cannot read properties of undefined (reading 'id')");
          renameWallet(active.id, control(rename, 'name', HTMLInputElement).value);
          onRenamed?.();
          render();
        } catch (ex) {
          const err = find(body, '[data-err]', HTMLElement);
          err.hidden = false;
          err.textContent = String(prop(ex, 'message'));
        }
      });
    }
  }

  return {
    open() {
      if (!el.hidden) return;
      el.hidden = false;
      render();
    },
  };
}
