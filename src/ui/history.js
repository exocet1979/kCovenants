// Liste des transactions (carte de l'accueil) + fiche détaillée.
import { formatKas, unitFor } from '../wallet/balance.js';
import { explorerTxUrl, indexerHost } from '../history/indexer.js';
import { escapeHtml } from './status.js';

const ICON = {
  in: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 7 7 17M15 17H7V9"/></svg>',
  out: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg>',
  self: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3M18 3v4h-4M6 21v-4h4"/></svg>',
};

const LABEL = { in: 'Reçu', out: 'Envoyé', self: 'Vers moi-même' };

export function mountHistory({ listEl, sourceEl, getNetworkId, onLoadMore, onRetry, onOpenSettings }) {
  const detail = createDetailSheet(document.body, getNetworkId);
  let items = [];

  listEl.addEventListener('click', (e) => {
    const row = e.target.closest('[data-txid]');
    if (row) { detail.open(items.find((i) => i.txid === row.dataset.txid)); return; }
    if (e.target.closest('[data-more]')) onLoadMore();
    if (e.target.closest('[data-settings]')) onOpenSettings();
  });

  return {
    update(state, { hasWallet }) {
      items = state.items ?? [];
      const net = getNetworkId();
      const unit = unitFor(net);
      sourceEl.hidden = !hasWallet || state.status === 'none';
      sourceEl.textContent = state.status === 'local' ? 'local' : indexerHost(net) ?? '';
      sourceEl.title = state.status === 'local'
        ? 'Indexeur désactivé : seuls les envois faits depuis cette app sont listés.'
        : 'Historique fourni par l’indexeur public';

      if (!hasWallet) { listEl.innerHTML = '<div class="empty"><p>Aucune transaction.</p></div>'; return; }

      let html = '';
      if (state.status === 'loading' && items.length === 0) html += '<div class="empty"><p>Chargement de l’historique…</p></div>';
      if (state.status === 'error') html += `<div class="tx-note err">${escapeHtml(state.error)} <button class="link-btn" data-more-retry>Réessayer</button></div>`;
      if (state.status === 'local') {
        html += `<div class="tx-note">Historique local uniquement (envois faits depuis cette app). <button class="link-btn" data-settings>Activer l’indexeur</button></div>`;
      }
      if (items.length === 0 && state.status !== 'loading') html += '<div class="empty"><p>Aucune transaction.</p></div>';

      html += `<ul class="tx-list">${items.map((t) => row(t, unit)).join('')}</ul>`;
      if (state.hasMore) {
        html += `<button class="btn btn-ghost btn-block btn-sm" data-more ${state.loadingMore ? 'disabled' : ''}>${state.loadingMore ? 'Chargement…' : 'Charger plus'}</button>`;
      }
      listEl.innerHTML = html;
      listEl.querySelector('[data-more-retry]')?.addEventListener('click', onRetry);
    },
  };
}

function row(t, unit) {
  const sign = t.direction === 'in' ? '+' : t.direction === 'out' ? '−' : '';
  const amount = t.direction === 'self' ? (t.fee != null ? `−${formatKas(t.fee)}` : '—') : `${sign}${formatKas(t.amount)}`;
  const status = t.confirmed === false ? '<span class="tx-badge pending">En attente</span>'
    : t.confirmed === null ? '<span class="tx-badge">Local</span>' : '';
  const label = t.isCoinbase ? 'Récompense de bloc' : LABEL[t.direction];
  return `
    <li><button class="tx-row" data-txid="${escapeHtml(t.txid)}" data-dir="${t.direction}">
      <span class="tx-icon">${ICON[t.direction]}</span>
      <span class="tx-main">
        <span class="tx-label">${label} ${status}${t.hasCovenant ? '<span class="tx-badge cov">covenant</span>' : ''}</span>
        <span class="tx-sub">${escapeHtml(formatDate(t.time))}${t.counterparty ? ` · ${escapeHtml(shortAddr(t.counterparty))}` : ''}</span>
      </span>
      <span class="tx-amount">${amount} <small>${unit}</small></span>
    </button></li>`;
}

function createDetailSheet(root, getNetworkId) {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Détail de la transaction');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-close aria-label="Retour">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
        </button>
        <h1>Transaction</h1>
        <span class="spacer"></span>
      </header>
      <section class="card review" data-body></section>
    </div>`;
  root.appendChild(el);
  const body = el.querySelector('[data-body]');
  const close = () => { el.hidden = true; };
  el.querySelector('[data-close]').addEventListener('click', close);
  el.addEventListener('click', (e) => { if (e.target === el) close(); });

  return {
    open(t) {
      if (!t) return;
      const net = getNetworkId();
      const unit = unitFor(net);
      const explorer = explorerTxUrl(net, t.txid);
      const sign = t.direction === 'in' ? '+' : t.direction === 'out' ? '−' : '';
      const status = t.confirmed === true ? 'Confirmée (acceptée dans le DAG)'
        : t.confirmed === false ? 'En attente d’indexation' : 'Inconnu (historique local)';
      body.innerHTML = `
        <div class="review-amount">
          <span class="muted">${t.isCoinbase ? 'Récompense de bloc' : LABEL[t.direction]}</span>
          <strong>${t.direction === 'self' ? '0' : `${sign}${formatKas(t.amount)}`} <em>${unit}</em></strong>
        </div>
        <dl class="summary">
          <dt>Statut</dt><dd>${status}</dd>
          <dt>Date</dt><dd>${escapeHtml(formatDate(t.time, true))}</dd>
          ${t.fee != null && t.direction !== 'in' ? `<dt>Frais</dt><dd>${formatKas(t.fee)} ${unit}</dd>` : ''}
          <dt>Effet sur le solde</dt><dd>${t.net > 0n ? '+' : t.net < 0n ? '−' : ''}${formatKas(t.net < 0n ? -t.net : t.net)} ${unit}</dd>
          <dt>Source</dt><dd>${t.source === 'local' ? 'Historique local' : escapeHtml(indexerHost(net) ?? 'indexeur')}</dd>
        </dl>
        ${t.counterparty ? `<div class="field"><span class="muted">${t.direction === 'in' ? 'De' : 'À'}</span><div class="address mono small">${escapeHtml(t.counterparty)}</div></div>` : ''}
        <div class="field"><span class="muted">Identifiant</span><div class="address mono small">${escapeHtml(t.txid)}</div></div>
        <button class="btn btn-ghost btn-block" data-copy>Copier l’identifiant</button>
        ${explorer ? `<a class="btn btn-primary btn-block" href="${escapeHtml(explorer)}" target="_blank" rel="noopener noreferrer">Voir dans l’explorateur</a>` : ''}
        ${t.source !== 'local' ? '<p class="hint">Données fournies par un indexeur public : elles servent à l’affichage uniquement.</p>' : ''}
      `;
      body.querySelector('[data-copy]').addEventListener('click', async (e) => {
        try { await navigator.clipboard.writeText(t.txid); e.target.textContent = 'Copié ✓'; } catch { /* ignore */ }
      });
      el.hidden = false;
    },
  };
}

function formatDate(ms, long = false) {
  if (!ms) return '—';
  const d = new Date(ms);
  const today = new Date();
  if (!long && d.toDateString() === today.toDateString()) {
    return `Aujourd’hui ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
  }
  return d.toLocaleString('fr-FR', long
    ? { dateStyle: 'long', timeStyle: 'medium' }
    : { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function shortAddr(a) {
  const [p, b] = String(a).split(':');
  return b ? `${p}:${b.slice(0, 6)}…${b.slice(-4)}` : a;
}
