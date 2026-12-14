// Écran d'accueil du wallet, inspiré de la mise en page de Kaspium :
// barre supérieure, carte de solde, actions Envoyer / Recevoir, liste des transactions.
import { Status } from '../node/connection.js';
import { STATUS_META, formatInt, escapeHtml } from './status.js';
import { BalanceStatus, formatKas, unitFor } from '../wallet/balance.js';
import { formatUsd, formatUnitPrice, sompiToUsd } from '../wallet/price.js';
import kaspaMarkUrl from '../assets/kaspa-mark.svg?url';

const ICONS = {
  menu: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h10"/></svg>',
  send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg>',
  receive: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 7 7 17M15 17H7V9"/></svg>',
  shield: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 5 6v5c0 4.5 3 8.3 7 9.5 4-1.2 7-5 7-9.5V6l-7-3z"/><path d="m9 12 2 2 4-4"/></svg>',
  list: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1.2"/><circle cx="4.5" cy="12" r="1.2"/><circle cx="4.5" cy="18" r="1.2"/></svg>',
  node: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><circle cx="5" cy="5" r="2"/><circle cx="19" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="19" r="2"/><path d="m7 7 3 3M17 7l-3 3M7 17l3-3M17 17l-3-3"/></svg>',
};

export function renderShell(root, { onOpenMenu, onOpenNode, onConnect, onCreateWallet, onImportWallet, onReceive, onSend, onRefreshBalance, onOpenAddresses, onNewTimeLock, onOpenLock, onNewVault, onOpenVault, onNewLimit, onOpenLimit, onNewWhitelist, onOpenWhitelist, onNewDeadman, onOpenDeadman, onOpenWallets }) {
  root.innerHTML = `
    <div class="device">
      <header class="topbar">
        <button class="icon-btn" id="menu-btn" title="Réglages" aria-label="Réglages">${ICONS.menu}</button>
        <button class="account" id="account-btn" title="Changer de wallet" aria-label="Changer de wallet">
          <span class="account-name"><span id="account-name">kCovenants</span><svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg></span>
          <span class="account-sub mono" id="account-sub">Aucun wallet configuré</span>
        </button>
        <button class="net-chip" id="net-chip" data-tone="off" title="État du nœud">
          <span class="dot"></span><span class="net-label">Hors ligne</span>
        </button>
      </header>

      <main class="home">
        <section class="balance-card">
          <img class="kaspa-mark" src="${kaspaMarkUrl}" alt="" aria-hidden="true" width="54" height="54" />
          <div class="balance-label">Solde</div>
          <div class="balance" id="balance" data-stale="false"><span class="amount" id="balance-amount">—</span> <span class="unit" id="balance-unit">KAS</span></div>
          <div class="balance-usd" id="balance-usd" hidden></div>
          <div class="balance-fiat" id="network-line">Réseau : —</div>
          <div class="kas-price" id="kas-price" hidden></div>
          <div class="balance-status" id="balance-status" hidden>
            <span id="balance-status-text"></span>
            <button class="link-btn" id="balance-refresh" hidden>Actualiser</button>
          </div>
        </section>

        <div class="banner" id="offline-banner" hidden>
          <div>
            <strong>Non connecté à un nœud</strong>
            <p id="banner-text">Connectez-vous au testnet Kaspa pour commencer.</p>
          </div>
          <button class="btn btn-primary btn-sm" id="banner-connect">Se connecter</button>
        </div>

        <div class="banner banner-accent banner-stack" id="wallet-banner" hidden>
          <div>
            <strong>Aucun wallet</strong>
            <p>Créez un wallet ou importez-en un existant pour recevoir des KAS et créer des covenants (vault, time-lock).</p>
          </div>
          <div class="btn-row">
            <button class="btn btn-primary btn-sm" id="create-wallet">Créer un wallet</button>
            <button class="btn btn-ghost btn-sm" id="import-wallet">Importer</button>
          </div>
        </div>

        <div class="actions">
          <button class="action" id="send-btn" disabled title="Disponible après création d'un wallet">
            <span class="action-icon">${ICONS.send}</span>Envoyer
          </button>
          <button class="action" id="receive-btn" disabled title="Disponible après création d'un wallet">
            <span class="action-icon">${ICONS.receive}</span>Recevoir
          </button>
        </div>

        <section class="list-card node-summary addr-summary" id="addr-summary" role="button" tabindex="0" hidden>
          <span class="empty-icon">${ICONS.list}</span>
          <div class="node-summary-text">
            <strong>Adresses</strong>
            <small class="muted" id="addr-summary-line">—</small>
          </div>
          <span class="chev" aria-hidden="true">›</span>
        </section>

        <section class="list-card" id="cov-card">
          <div class="list-head">
            <h2>Covenants</h2>
            <span class="head-actions">
              <button class="btn btn-ghost btn-sm" id="new-vault" disabled>+ Vault</button>
              <button class="btn btn-ghost btn-sm" id="new-limit" disabled>+ Limite</button>
              <button class="btn btn-ghost btn-sm" id="new-whitelist" disabled>+ Liste blanche</button>
              <button class="btn btn-ghost btn-sm" id="new-deadman" disabled>+ Dead man switch</button>
              <button class="btn btn-ghost btn-sm" id="new-timelock" disabled>+ Time-lock</button>
            </span>
          </div>
          <div id="cov-list">
            <div class="empty">
              <span class="empty-icon">${ICONS.shield}</span>
              <p>Protégez des fonds avec un <strong>vault</strong> (retrait différé + clé de récupération) ou verrouillez-les
                jusqu’à une date avec un <strong>time-lock</strong>, plafonnez vos dépenses avec une <strong>limite</strong>, n’autorisez que quelques destinations avec une <strong>liste blanche</strong>, ou transmettez-les à un proche après une période d’inactivité avec un <strong>dead man switch</strong>.</p>
            </div>
          </div>
        </section>

        <section class="list-card" id="tx-card">
          <div class="list-head"><h2>Transactions</h2><span class="pill" id="tx-source" hidden></span></div>
          <div id="tx-list"><div class="empty"><p>Aucune transaction.</p></div></div>
        </section>

        <section class="list-card node-summary" id="node-summary" role="button" tabindex="0">
          <span class="empty-icon">${ICONS.node}</span>
          <div class="node-summary-text">
            <strong>Nœud</strong>
            <span id="node-summary-line">Hors ligne</span>
          </div>
          <span class="chev" aria-hidden="true">›</span>
        </section>
      </main>
    </div>
  `;

  const $ = (sel) => root.querySelector(sel);
  $('#menu-btn').addEventListener('click', onOpenMenu);
  $('#account-btn').addEventListener('click', () => onOpenWallets?.());
  $('#create-wallet').addEventListener('click', onCreateWallet);
  $('#import-wallet').addEventListener('click', onImportWallet);
  $('#receive-btn').addEventListener('click', onReceive);
  $('#addr-summary').addEventListener('click', () => onOpenAddresses?.());
  $('#new-timelock').addEventListener('click', () => onNewTimeLock?.());
  $('#new-vault').addEventListener('click', () => onNewVault?.());
  $('#new-limit').addEventListener('click', () => onNewLimit?.());
  $('#new-whitelist').addEventListener('click', () => onNewWhitelist?.());
  $('#new-deadman').addEventListener('click', () => onNewDeadman?.());
  $('#cov-list').addEventListener('click', (e) => {
    const row = e.target.closest('[data-lock]');
    if (!row) return;
    if (row.dataset.kind === 'vault') onOpenVault?.(row.dataset.lock);
    else if (row.dataset.kind === 'limit') onOpenLimit?.(row.dataset.lock);
    else if (row.dataset.kind === 'whitelist') onOpenWhitelist?.(row.dataset.lock);
    else if (row.dataset.kind === 'deadman') onOpenDeadman?.(row.dataset.lock);
    else onOpenLock?.(row.dataset.lock);
  });
  $('#addr-summary').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpenAddresses?.(); } });
  $('#send-btn').addEventListener('click', onSend);
  $('#balance-refresh').addEventListener('click', onRefreshBalance);
  $('#net-chip').addEventListener('click', onOpenNode);
  $('#node-summary').addEventListener('click', onOpenNode);
  $('#node-summary').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') onOpenNode(); });
  $('#banner-connect').addEventListener('click', onConnect);

  // Équivalent en dollars : recalculé à chaque changement de solde ou de cours.
  const fiat = { sompi: null, networkId: null, price: null };
  function renderFiat() {
    const line = $('#balance-usd');
    const priceLine = $('#kas-price');
    const usd = fiat.price?.usd ?? null;
    priceLine.hidden = usd == null;
    if (usd != null) {
      const stale = fiat.price.error && fiat.price.at && Date.now() - fiat.price.at.getTime() > 5 * 60_000;
      priceLine.textContent = `1 KAS = ${formatUnitPrice(usd)}`
        + (stale ? ` · cours de ${fiat.price.at.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}` : '');
      priceLine.title = `Cours indicatif (${fiat.price.source}), mis à jour à ${fiat.price.at.toLocaleTimeString('fr-FR')}`;
    }
    const testnet = fiat.networkId?.startsWith('testnet');
    if (fiat.sompi == null || (usd == null && !testnet)) { line.hidden = true; return; }
    line.hidden = false;
    line.textContent = testnet ? 'Les TKAS de testnet n’ont pas de valeur' : `≈ ${formatUsd(sompiToUsd(fiat.sompi, usd))}`;
    line.dataset.test = String(!!testnet);
  }

  return {
    setPrice(p) {
      fiat.price = p?.usd != null ? p : null;
      renderFiat();
    },
    setBalance(b, networkId) {
      fiat.sompi = b.sompi ?? null;
      fiat.networkId = networkId;
      renderFiat();
      $('#balance-unit').textContent = unitFor(networkId);
      const box = $('#balance-status');
      const text = $('#balance-status-text');
      const refresh = $('#balance-refresh');
      $('#balance-amount').textContent = b.sompi != null ? formatKas(b.sompi) : '—';
      $('#balance').dataset.stale = String(b.status !== BalanceStatus.OK);
      box.hidden = b.status === BalanceStatus.NONE;
      box.dataset.tone = b.status === BalanceStatus.ERROR || b.status === BalanceStatus.NO_INDEX ? 'err' : '';
      refresh.hidden = b.status !== BalanceStatus.OK && b.status !== BalanceStatus.ERROR;
      const time = b.updatedAt ? b.updatedAt.toLocaleTimeString('fr-FR') : null;
      switch (b.status) {
        case BalanceStatus.OFFLINE:
          text.textContent = time ? `Hors ligne · dernier solde connu à ${time}` : 'Connectez un nœud pour voir le solde';
          break;
        case BalanceStatus.LOADING: text.textContent = 'Lecture du solde…'; break;
        case BalanceStatus.NO_INDEX: text.textContent = 'Ce nœud n’a pas d’index UTXO : solde indisponible'; break;
        case BalanceStatus.ERROR: text.textContent = `Erreur : ${b.error}`; break;
        case BalanceStatus.OK:
          text.textContent = b.partial
            ? `Nœud non synchronisé : solde possiblement incomplet (${time})`
            : `${b.byAddress?.size > 1 ? `${b.byAddress.size} adresses` : '1 adresse'} · en direct · ${time}`;
          break;
        default: text.textContent = '';
      }
    },
    setWallet(wallet, address) {
      $('#wallet-banner').hidden = !!wallet;
      $('#receive-btn').disabled = !wallet;
      $('#send-btn').disabled = !wallet;
      $('#send-btn').title = wallet ? '' : "Disponible après création d'un wallet";
      $('#receive-btn').title = wallet ? '' : "Disponible après création d'un wallet";
      $('#account-name').textContent = wallet ? wallet.name : 'kCovenants';
      $('#account-sub').textContent = wallet
        ? (address ? shortAddress(address) : '…')
        : 'Aucun wallet configuré';
      $('#account-sub').title = address || '';
      $('#addr-summary').hidden = !wallet;
      $('#new-timelock').disabled = !wallet;
      $('#new-vault').disabled = !wallet;
      $('#new-limit').disabled = !wallet;
      $('#new-whitelist').disabled = !wallet;
      $('#new-deadman').disabled = !wallet;
    },
    /** rows : [{ address, unlockAt, amount (sompi|null), open, status }] */
    setLocks(rows, { unit, now, format, when }) {
      const list = $('#cov-list');
      if (!rows.length) {
        list.querySelector('.lock-list')?.remove();
        list.querySelector('.cov-total')?.remove();
        const empty = list.querySelector('.empty');
        if (empty) empty.hidden = false;
        return;
      }
      list.querySelector('.empty').hidden = true;
      let total = 0n;
      const items = rows.map((r) => {
        if (r.amount && !r.noTotal) total += r.amount;
        if (r.kind === 'vault') {
          return `<li><button class="lock-row" data-kind="vault" data-lock="${escapeHtml(r.address)}" data-open="${r.alert ? 0 : 1}" ${r.alert ? 'data-alert="1"' : ''}>
          <span class="lock-ico">${r.alert ? '⚠️' : '🏦'}</span>
          <span class="tx-main"><span class="tx-label">Vault${r.role === 'recovery' ? ' · récupération' : ''}</span><span class="tx-sub">${escapeHtml(r.stateText ?? '—')}</span></span>
          <span class="tx-amount">${r.amount == null ? '—' : format(r.amount)} <small>${unit}</small></span>
        </button></li>`;
        }
        if (r.kind === 'whitelist') {
          return `<li><button class="lock-row" data-kind="whitelist" data-lock="${escapeHtml(r.address)}" data-open="1">
          <span class="lock-ico">📋</span>
          <span class="tx-main"><span class="tx-label">Liste blanche${r.role === 'recovery' ? ' · récupération' : ''}</span><span class="tx-sub">${escapeHtml(r.stateText ?? '—')}</span></span>
          <span class="tx-amount">${r.amount == null ? '—' : format(r.amount)} <small>${unit}</small></span>
        </button></li>`;
        }
        if (r.kind === 'deadman') {
          return `<li><button class="lock-row" data-kind="deadman" data-lock="${escapeHtml(r.address)}" data-open="${r.alert ? 0 : 1}" ${r.alert ? 'data-alert="1"' : ''}>
          <span class="lock-ico">${r.alert ? '⚠️' : '⏳'}</span>
          <span class="tx-main"><span class="tx-label">Dead man switch${r.role === 'heir' ? ' · bénéficiaire' : ''}</span><span class="tx-sub">${escapeHtml(r.stateText ?? '—')}</span></span>
          <span class="tx-amount">${r.amount == null ? '—' : format(r.amount)} <small>${unit}</small></span>
        </button></li>`;
        }
        if (r.kind === 'limit') {
          return `<li><button class="lock-row" data-kind="limit" data-lock="${escapeHtml(r.address)}" data-open="1">
          <span class="lock-ico">🧮</span>
          <span class="tx-main"><span class="tx-label">Limite${r.role === 'recovery' ? ' · récupération' : ''}</span><span class="tx-sub">${escapeHtml(r.stateText ?? '—')}</span></span>
          <span class="tx-amount">${r.amount == null ? '—' : format(r.amount)} <small>${unit}</small></span>
        </button></li>`;
        }
        const state = r.amount === 0n ? (r.status === 'unlocked' ? 'Débloqué' : 'Vide')
          : r.open ? 'Déblocable maintenant' : `S’ouvre ${when(r.unlockAt - now)}`;
        return `<li><button class="lock-row" data-lock="${escapeHtml(r.address)}" data-open="${r.open ? 1 : 0}">
          <span class="lock-ico">${r.open || r.amount === 0n ? '🔓' : '🔒'}</span>
          <span class="tx-main"><span class="tx-label">Time-lock</span><span class="tx-sub">${escapeHtml(state)}</span></span>
          <span class="tx-amount">${r.amount == null ? '—' : format(r.amount)} <small>${unit}</small></span>
        </button></li>`;
      });
      let ul = list.querySelector('.lock-list');
      if (!ul) { ul = document.createElement('ul'); ul.className = 'lock-list'; list.appendChild(ul); }
      ul.innerHTML = items.join('');
      let tot = list.querySelector('.cov-total');
      if (!tot) { tot = document.createElement('div'); tot.className = 'cov-total'; list.appendChild(tot); }
      tot.textContent = total > 0n ? `${format(total)} ${unit} sous covenant (non compris dans le solde)` : '';
    },
    setAddressSummary(text) { $('#addr-summary-line').textContent = text; },
    update(state) {
      const meta = STATUS_META[state.status];
      const chip = $('#net-chip');
      chip.dataset.tone = meta.tone;
      chip.querySelector('.net-label').textContent =
        state.status === Status.CONNECTED || state.status === Status.UNSYNCED
          ? state.info?.networkId ?? state.networkId
          : meta.label;

      $('#network-line').textContent = `Réseau : ${state.networkId ?? '—'}`;

      const banner = $('#offline-banner');
      const showBanner = state.status === Status.IDLE || state.status === Status.ERROR;
      banner.hidden = !showBanner;
      banner.dataset.tone = state.status === Status.ERROR ? 'err' : 'off';
      $('#banner-text').textContent = state.status === Status.ERROR
        ? state.error
        : 'Connectez-vous au testnet Kaspa pour commencer.';
      $('#banner-connect').textContent = state.status === Status.ERROR ? 'Réessayer' : 'Se connecter';

      let line = meta.label;
      if (state.status === Status.CONNECTED || state.status === Status.UNSYNCED) {
        line = `${meta.label} · DAA ${formatInt(state.daaScore)}`;
      }
      $('#node-summary-line').innerHTML = escapeHtml(line);
    },
  };
}

function shortAddress(a) {
  const [prefix, body] = a.split(':');
  return body ? `${prefix}:${body.slice(0, 6)}…${body.slice(-6)}` : a;
}
