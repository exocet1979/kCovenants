// Tiroir latéral de réglages (comme le menu de Kaspium).
import { escapeHtml } from './status.js';

export function createMenu(root, { onOpenNode, onOpenWallets, onDeleteWallet, onToggleIndexer }) {
  const el = document.createElement('div');
  el.className = 'drawer';
  el.hidden = true;
  el.innerHTML = `
    <nav class="drawer-panel" aria-label="Réglages">
      <div class="drawer-head">
        <strong>Réglages</strong>
        <button class="icon-btn" data-close aria-label="Fermer">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
        </button>
      </div>
      <div class="drawer-wallet" data-wallet></div>
      <button class="drawer-item" data-wallets>Wallets <small class="muted" data-wallets-count></small></button>
      <button class="drawer-item" data-node>Nœud et réseau</button>
      <label class="drawer-item toggle">
        <span>
          Historique via indexeur public
          <small class="muted" data-indexer-hint></small>
        </span>
        <input type="checkbox" role="switch" data-indexer />
      </label>
      <button class="drawer-item danger" data-delete hidden>Supprimer ce wallet de cet appareil</button>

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
    </nav>
  `;
  root.appendChild(el);
  const $ = (s) => el.querySelector(s);

  const resetConfirm = () => { $('[data-confirm]').hidden = true; $('[data-typed]').value = ''; $('[data-do]').disabled = true; };
  const close = () => { el.hidden = true; resetConfirm(); };
  $('[data-close]').addEventListener('click', close);
  el.addEventListener('click', (e) => { if (e.target === el) close(); });
  $('[data-node]').addEventListener('click', () => { close(); onOpenNode(); });
  $('[data-wallets]').addEventListener('click', () => { close(); onOpenWallets(); });
  $('[data-delete]').addEventListener('click', () => { $('[data-confirm]').hidden = false; $('[data-typed]').focus(); });
  $('[data-cancel]').addEventListener('click', resetConfirm);
  $('[data-typed]').addEventListener('input', (e) => { $('[data-do]').disabled = e.target.value !== 'SUPPRIMER'; });
  $('[data-do]').addEventListener('click', () => { close(); onDeleteWallet(); });
  $('[data-indexer]').addEventListener('change', (e) => onToggleIndexer(e.target.checked));

  return {
    open() { el.hidden = false; },
    setIndexer(enabled, host) {
      $('[data-indexer]').checked = enabled;
      $('[data-indexer-hint]').textContent = enabled
        ? `Votre adresse est envoyée à ${host ?? 'l’indexeur'} pour lire l’historique complet.`
        : 'Désactivé : seuls les envois faits depuis cette app sont listés.';
    },
    setWallet(wallet, count = wallet ? 1 : 0) {
      $('[data-delete]').hidden = !wallet;
      $('[data-del-name]').textContent = wallet?.name ?? '';
      $('[data-wallets-count]').textContent = count ? `(${count})` : '';
      $('[data-wallet]').innerHTML = wallet
        ? `<span class="muted">Wallet</span><strong>${escapeHtml(wallet.name)}</strong><span class="muted small">Créé le ${new Date(wallet.createdAt).toLocaleDateString('fr-FR')}</span>`
        : '<span class="muted">Aucun wallet sur cet appareil</span>';
    },
  };
}
