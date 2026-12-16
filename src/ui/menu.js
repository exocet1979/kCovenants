// Page « Réglages » (onglet de la barre de navigation) : wallet actif, nœud, apparence,
// historique via indexeur et suppression du wallet de l'appareil.
import { escapeHtml } from './status.ts';
import { getThemePref, setThemePref } from './theme.js';

const ICO = {
  wallets: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="3"/><path d="M16 12.5h2M3 10h18"/></svg>',
  node: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/></svg>',
  history: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/></svg>',
  trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>',
};

export function createMenu(root, { onShow, onOpenWallets, onDeleteWallet, onToggleIndexer }) {
  const el = document.createElement('div');
  el.className = 'drawer-panel';
  el.innerHTML = `
      <div class="drawer-wallet" data-wallet></div>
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
  const $ = (s) => el.querySelector(s);

  const resetConfirm = () => { $('[data-confirm]').hidden = true; $('[data-typed]').value = ''; $('[data-do]').disabled = true; };
  $('[data-wallets]').addEventListener('click', () => onOpenWallets());
  $('[data-delete]').addEventListener('click', () => {
    $('[data-confirm]').hidden = false;
    $('[data-confirm]').scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('[data-typed]').focus({ preventScroll: true });
  });
  $('[data-cancel]').addEventListener('click', resetConfirm);
  $('[data-typed]').addEventListener('input', (e) => { $('[data-do]').disabled = e.target.value !== 'SUPPRIMER'; });
  $('[data-do]').addEventListener('click', () => { resetConfirm(); onDeleteWallet(); });
  $('[data-indexer]').addEventListener('change', (e) => onToggleIndexer(e.target.checked));

  const themeInput = el.querySelector(`input[name="theme"][value="${getThemePref()}"]`);
  if (themeInput) themeInput.checked = true;
  el.addEventListener('change', (e) => { if (e.target.name === 'theme') setThemePref(e.target.value); });

  return {
    open() { onShow?.(); },
    /** Place la carte d'état du nœud (rendue par la coquille) sous la carte du wallet. */
    mountNode(node) { $('[data-node-slot]').replaceWith(node); },
    setIndexer(enabled, host) {
      $('[data-indexer]').checked = enabled;
      $('[data-indexer-hint]').textContent = enabled
        ? `Votre adresse est envoyée à ${host ?? 'l’indexeur'} pour lire l’historique complet.`
        : 'Désactivé : seuls les envois faits depuis cette app sont listés.';
    },
    setWallet(wallet, count = wallet ? 1 : 0) {
      $('[data-danger-group]').hidden = !wallet;
      $('[data-danger-title]').hidden = !wallet;
      if (!wallet) resetConfirm();
      $('[data-del-name]').textContent = wallet?.name ?? '';
      $('[data-wallets-count]').textContent = count ? `${count} sur cet appareil` : 'Aucun';
      $('[data-wallet]').innerHTML = wallet
        ? `<span class="muted small">Wallet actif</span><strong>${escapeHtml(wallet.name)}</strong><span class="muted small">Créé le ${new Date(wallet.createdAt).toLocaleDateString('fr-FR')}</span>`
        : '<span class="muted">Aucun wallet sur cet appareil</span>';
    },
  };
}
