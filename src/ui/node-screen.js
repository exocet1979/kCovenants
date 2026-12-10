// Écran « Nœud » (panneau plein écran, comme les sous-pages de réglages de Kaspium).
import { Status } from '../node/connection.js';
import { STATUS_META, formatInt, escapeHtml } from './status.js';

export function createNodeScreen(root, { settings, networks, onConnect, onDisconnect, onPing }) {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Connexion au nœud');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-close aria-label="Retour">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
        </button>
        <h1>Nœud</h1>
        <span class="spacer"></span>
      </header>

      <section class="status-hero" data-tone="off">
        <div class="pulse"><span></span></div>
        <div>
          <div class="status-title">Hors ligne</div>
          <div class="status-sub">Aucune connexion</div>
        </div>
      </section>

      <form class="card form" autocomplete="off">
        <label class="field">
          <span>Réseau</span>
          <select name="networkId">
            ${networks.map((n) => `<option value="${n.id}">${escapeHtml(n.label)} (${n.id})</option>`).join('')}
          </select>
        </label>

        <div class="field">
          <span>Source du nœud</span>
          <div class="segmented" role="radiogroup">
            <label><input type="radio" name="mode" value="resolver" /><span>Nœud public</span></label>
            <label><input type="radio" name="mode" value="url" /><span>Mon nœud</span></label>
          </div>
          <small class="hint" data-hint-resolver>Un nœud public est choisi automatiquement par le Resolver officiel Kaspa.</small>
        </div>

        <label class="field" data-url-field>
          <span>URL wRPC (Borsh)</span>
          <input name="url" type="text" spellcheck="false" placeholder="ws://127.0.0.1:17210" />
          <small class="hint">Port par défaut du testnet-10 : 17210. Utilisez wss:// pour un nœud distant.</small>
        </label>

        <div class="btn-row">
          <button type="submit" class="btn btn-primary" data-connect>Se connecter</button>
          <button type="button" class="btn btn-ghost" data-disconnect hidden>Déconnecter</button>
        </div>
      </form>

      <div class="card error-card" data-error hidden></div>

      <section class="card details" data-details hidden>
        <div class="details-head">
          <h2>Connexion vérifiée</h2>
          <button class="btn btn-ghost btn-sm" data-ping>Ping</button>
        </div>
        <dl>
          <dt>Nœud</dt><dd data-k="url" class="mono"></dd>
          <dt>Réseau (annoncé par le nœud)</dt><dd data-k="networkId"></dd>
          <dt>Version du nœud</dt><dd data-k="serverVersion"></dd>
          <dt>API RPC</dt><dd data-k="rpcApiVersion"></dd>
          <dt>Synchronisé</dt><dd data-k="isSynced"></dd>
          <dt>Index UTXO</dt><dd data-k="hasUtxoIndex"></dd>
          <dt>Score DAA virtuel</dt><dd data-k="daaScore" class="mono live"></dd>
          <dt>Blocs</dt><dd data-k="blockCount" class="mono"></dd>
          <dt>Latence</dt><dd data-k="latencyMs"></dd>
          <dt>Vérifiée à</dt><dd data-k="verifiedAt"></dd>
        </dl>
      </section>
    </div>
  `;
  root.appendChild(el);

  const $ = (s) => el.querySelector(s);
  const form = $('form');

  form.networkId.value = settings.networkId;
  form.querySelector(`input[name="mode"][value="${settings.mode}"]`).checked = true;
  form.url.value = settings.url;

  const syncModeUi = () => {
    const isUrl = form.querySelector('input[name="mode"]:checked').value === 'url';
    $('[data-url-field]').hidden = !isUrl;
    $('[data-hint-resolver]').hidden = isUrl;
  };
  form.addEventListener('change', syncModeUi);
  syncModeUi();

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    onConnect({
      networkId: form.networkId.value,
      mode: form.querySelector('input[name="mode"]:checked').value,
      url: form.url.value.trim(),
    });
  });
  $('[data-disconnect]').addEventListener('click', onDisconnect);
  $('[data-ping]').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try { await onPing(); } finally { btn.disabled = false; }
  });

  const close = () => { el.hidden = true; };
  $('[data-close]').addEventListener('click', close);
  el.addEventListener('click', (e) => { if (e.target === el) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !el.hidden) close(); });

  const yesNo = (v) => (v ? '<span class="ok">Oui</span>' : '<span class="warn">Non</span>');

  return {
    open() { el.hidden = false; },
    close,
    update(state) {
      const meta = STATUS_META[state.status];
      const hero = $('.status-hero');
      hero.dataset.tone = meta.tone;
      $('.status-title').textContent = meta.label;

      let sub = 'Aucune connexion';
      if (state.status === Status.LOADING) sub = 'Initialisation du SDK WASM Kaspa';
      else if (state.status === Status.CONNECTING) sub = state.error || (state.mode === 'resolver' ? 'Recherche d’un nœud public…' : 'Ouverture du WebSocket…');
      else if (state.status === Status.VERIFYING) sub = 'Interrogation du nœud (getServerInfo)';
      else if (state.status === Status.CONNECTED) sub = `Nœud ${state.info.networkId} synchronisé et opérationnel`;
      else if (state.status === Status.UNSYNCED) sub = 'Connecté, mais le nœud n’est pas encore synchronisé';
      else if (state.status === Status.ERROR) sub = 'La connexion a échoué';
      $('.status-sub').textContent = sub;

      const busy = [Status.LOADING, Status.CONNECTING, Status.VERIFYING].includes(state.status);
      const live = state.status === Status.CONNECTED || state.status === Status.UNSYNCED;
      const connectBtn = $('[data-connect]');
      connectBtn.disabled = busy;
      connectBtn.textContent = busy ? 'Connexion…' : live ? 'Se reconnecter' : 'Se connecter';
      $('[data-disconnect]').hidden = !(busy || live);

      const err = $('[data-error]');
      err.hidden = state.status !== Status.ERROR;
      if (!err.hidden) err.innerHTML = `<strong>Échec de la connexion</strong><p>${escapeHtml(state.error)}</p>`;

      const details = $('[data-details]');
      details.hidden = !live;
      if (live) {
        const i = state.info;
        const set = (k, html) => { $(`[data-k="${k}"]`).innerHTML = html; };
        set('url', escapeHtml(state.url ?? '—'));
        set('networkId', escapeHtml(i.networkId));
        set('serverVersion', escapeHtml(i.serverVersion));
        set('rpcApiVersion', escapeHtml(i.rpcApiVersion));
        set('isSynced', yesNo(i.isSynced));
        set('hasUtxoIndex', yesNo(i.hasUtxoIndex));
        set('daaScore', formatInt(state.daaScore));
        set('blockCount', formatInt(i.blockCount));
        set('latencyMs', state.latencyMs != null ? `${state.latencyMs} ms` : '—');
        set('verifiedAt', state.verifiedAt ? state.verifiedAt.toLocaleTimeString('fr-FR') : '—');
      }
    },
  };
}
