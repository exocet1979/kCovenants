// Page « Réglages » (onglet de la barre de navigation) : wallet actif, nœud, apparence,
// historique via indexeur et suppression du wallet de l'appareil.
import { escapeHtml } from './status.ts';
import { getThemePref, setThemePref } from './theme.ts';
import { createBiometricSettings } from './biometric.ts';
import { el as find } from './dom.ts';
import type { ElementClass } from './dom.ts';
import type { WalletView } from '../wallet/wallet.ts';
import { dateArg } from '../util/json.ts';

export interface Menu {
  open(): void;
  mountNode(node: Node): void;
  setNetwork(label: string): void;
  setIndexer(enabled: boolean, host: string | null | undefined): void;
  setWallet(wallet: WalletView | null, count?: number): void;
}

const ICO = {
  wallets: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="3"/><path d="M16 12.5h2M3 10h18"/></svg>',
  node: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/></svg>',
  network: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/></svg>',
  history: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/></svg>',
  trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>',
};

export function createMenu(root: HTMLElement, { onShow, onOpenNetwork, onOpenWallets, onDeleteWallet, onToggleIndexer }: {
  onShow?: () => void;
  onOpenNetwork: () => void;
  onOpenWallets: () => void;
  onDeleteWallet: () => void;
  onToggleIndexer: (enabled: boolean) => void;
}): Menu {
  const el = document.createElement('div');
  el.className = 'drawer-panel';
  el.innerHTML = `
      <div class="drawer-wallet" data-wallet></div>
      <div class="drawer-group">
        <button class="drawer-item" data-network-open>
          <span class="di-ico">${ICO.network}</span>
          <span class="di-text">Réseau <small data-network-label></small></span><span class="network-on">Changer</span>
        </button>
      </div>
      <div data-node-slot></div>
      <h2 class="section-title">Général</h2>
      <div class="drawer-group">
        <button class="drawer-item" data-wallets>
          <span class="di-ico">${ICO.wallets}</span>
          <span class="di-text">Wallets <small data-wallets-count></small></span><span class="chev" aria-hidden="true">›</span>
        </button>
        <label class="drawer-item toggle">
          <span class="di-ico">${ICO.history}</span>
          <span class="di-text">Historique via indexeur public <small data-indexer-hint></small></span>
          <input type="checkbox" role="switch" data-indexer />
        </label>
      </div>

      <div data-biometric-slot></div>

      <h2 class="section-title">Apparence</h2>
      <div class="drawer-group">
        <div class="theme-picker" role="radiogroup" aria-label="Thème">
          <div class="segmented three">
            <label><input type="radio" name="theme" value="light" /><span>Clair</span></label>
            <label><input type="radio" name="theme" value="dark" /><span>Sombre</span></label>
            <label><input type="radio" name="theme" value="system" /><span>Système</span></label>
          </div>
        </div>
      </div>

      <h2 class="section-title" data-danger-title hidden>Zone sensible</h2>
      <div class="drawer-group" data-danger-group hidden>
        <button class="drawer-item danger" data-delete>
          <span class="di-ico">${ICO.trash}</span>
          <span class="di-text">Supprimer ce wallet de cet appareil <small>La phrase de récupération papier reste indispensable.</small></span>
        </button>
      </div>

      <section class="card danger-card" data-confirm hidden>
        <strong>Supprimer le wallet « <span data-del-name></span> » ?</strong>
        <p>Les autres wallets de l’appareil ne sont pas touchés. La phrase chiffrée de celui-ci sera effacée de cet appareil. <strong>Sans votre phrase de récupération papier, les fonds seront définitivement perdus.</strong></p>
        <label class="field"><span>Tapez SUPPRIMER pour confirmer</span>
          <input type="text" data-typed autocomplete="off" spellcheck="false" /></label>
        <div class="btn-row">
          <button class="btn btn-ghost" data-cancel>Annuler</button>
          <button class="btn btn-danger" data-do disabled>Supprimer</button>
        </div>
      </section>
  `;
  root.appendChild(el);
  function $(s: string): HTMLElement;
  function $<T extends Element>(s: string, type: ElementClass<T>): T;
  function $(s: string, type: ElementClass<Element> = HTMLElement): Element { return find(el, s, type); }
  const typed = (): HTMLInputElement => $('[data-typed]', HTMLInputElement);
  const doBtn = (): HTMLButtonElement => $('[data-do]', HTMLButtonElement);
  const indexer = (): HTMLInputElement => $('[data-indexer]', HTMLInputElement);

  const biometric = createBiometricSettings($('[data-biometric-slot]'));
  const resetConfirm = () => { $('[data-confirm]').hidden = true; typed().value = ''; doBtn().disabled = true; };
  $('[data-network-open]').addEventListener('click', () => onOpenNetwork());
  $('[data-wallets]').addEventListener('click', () => onOpenWallets());
  $('[data-delete]').addEventListener('click', () => {
    $('[data-confirm]').hidden = false;
    $('[data-confirm]').scrollIntoView({ behavior: 'smooth', block: 'center' });
    typed().focus({ preventScroll: true });
  });
  $('[data-cancel]').addEventListener('click', resetConfirm);
  // e.target : le champ lui-même (écouteur posé directement dessus).
  typed().addEventListener('input', () => { doBtn().disabled = typed().value !== 'SUPPRIMER'; });
  doBtn().addEventListener('click', () => { resetConfirm(); onDeleteWallet(); });
  indexer().addEventListener('change', () => onToggleIndexer(indexer().checked));

  const themeInput = el.querySelector(`input[name="theme"][value="${getThemePref()}"]`);
  if (themeInput instanceof HTMLInputElement) themeInput.checked = true;
  // Seuls les boutons radio du thème portent name="theme".
  el.addEventListener('change', (e) => { if (e.target instanceof HTMLInputElement && e.target.name === 'theme') setThemePref(e.target.value); });

  return {
    open() { onShow?.(); },
    /** Place la carte d'état du nœud (rendue par la coquille) sous la carte du wallet. */
    mountNode(node: Node) { $('[data-node-slot]').replaceWith(node); },
    setNetwork(label: string) { $('[data-network-label]').textContent = label; },
    setIndexer(enabled: boolean, host: string | null | undefined) {
      indexer().checked = enabled;
      $('[data-indexer-hint]').textContent = enabled
        ? `Votre adresse est envoyée à ${host ?? 'l’indexeur'} pour lire l’historique complet.`
        : 'Désactivé : seuls les envois faits depuis cette app sont listés.';
    },
    setWallet(wallet: WalletView | null, count = wallet ? 1 : 0) {
      $('[data-danger-group]').hidden = !wallet;
      $('[data-danger-title]').hidden = !wallet;
      if (!wallet) resetConfirm();
      biometric.refresh();
      $('[data-del-name]').textContent = String(wallet?.name ?? '');
      $('[data-wallets-count]').textContent = count ? `${count} sur cet appareil` : 'Aucun';
      $('[data-wallet]').innerHTML = wallet
        ? `<span class="muted small">Wallet actif</span><strong>${escapeHtml(wallet.name)}</strong><span class="muted small">Créé le ${new Date(dateArg(wallet.createdAt)).toLocaleDateString('fr-FR')}</span>`
        : '<span class="muted">Aucun wallet sur cet appareil</span>';
    },
  };
}
