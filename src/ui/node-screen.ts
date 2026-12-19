// Écran « Nœud » (panneau plein écran, comme les sous-pages de réglages de Kaspium).
import { Status } from '../node/connection.ts';
import type { ConnectionState, ConnectionStatus, NodeInfo } from '../node/connection.ts';
import { STATUS_META, formatInt, escapeHtml } from './status.ts';
import type { Settings } from '../settings.ts';
import { el as find, control } from './dom.ts';
import type { ElementClass } from './dom.ts';
import { networkLabel, defaultNodeUrl } from '../node/networks.ts';

/** Choix du formulaire : `mode` est la valeur du bouton radio coché ('resolver' ou 'url'). */
export interface NodeChoice {
  mode: string;
  url: string;
}

export interface NodeScreen {
  open(): void;
  close(): void;
  /** Relit les préférences (après un changement de réseau). */
  sync(): void;
  update(state: ConnectionState): void;
}

/** `state.info` d'une connexion vérifiée : TypeError s'il manque, comme l'accès direct. */
function infoOf(state: ConnectionState): NodeInfo {
  if (!state.info) throw new TypeError(`Cannot read properties of ${String(state.info)} (reading 'networkId')`);
  return state.info;
}

export function createNodeScreen(root: HTMLElement, { settings, onChangeNetwork, onConnect, onDisconnect, onPing }: {
  settings: Pick<Settings, 'networkId' | 'mode' | 'url'>;
  onChangeNetwork: () => void;
  onConnect: (choice: NodeChoice) => void;
  onDisconnect: () => void;
  onPing: () => Promise<unknown>;
}): NodeScreen {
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
        <div class="field">
          <span>Réseau</span>
          <button type="button" class="wallet-row" data-change-network><strong data-network-name></strong><span class="network-on">Changer</span></button>
        </div>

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
          <input name="url" type="text" spellcheck="false" />
          <small class="hint" data-url-hint></small>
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

  function $(s: string): HTMLElement;
  function $<T extends Element>(s: string, type: ElementClass<T>): T;
  function $(s: string, type: ElementClass<Element> = HTMLElement): Element { return find(el, s, type); }
  const form = $('form', HTMLFormElement);
  const urlField = (): HTMLInputElement => control(form, 'url', HTMLInputElement);
  const checkedMode = (): HTMLInputElement => find(form, 'input[name="mode"]:checked', HTMLInputElement);

  const syncModeUi = () => {
    const isUrl = checkedMode().value === 'url';
    $('[data-url-field]').hidden = !isUrl;
    $('[data-hint-resolver]').hidden = isUrl;
  };
  const sync = () => {
    const local = defaultNodeUrl(settings.networkId);
    $('[data-network-name]').textContent = networkLabel(settings.networkId);
    find(form, `input[name="mode"][value="${settings.mode}"]`, HTMLInputElement).checked = true;
    urlField().value = settings.url;
    urlField().placeholder = local;
    $('[data-url-hint]').textContent = `Port par défaut sur ${networkLabel(settings.networkId)} : ${local.split(':').at(-1)}. Utilisez wss:// pour un nœud distant.`;
    syncModeUi();
  };
  form.addEventListener('change', syncModeUi);
  sync();
  $('[data-change-network]').addEventListener('click', onChangeNetwork);

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    onConnect({
      mode: checkedMode().value,
      url: urlField().value.trim(),
    });
  });
  $('[data-disconnect]').addEventListener('click', onDisconnect);
  const pingBtn = $('[data-ping]', HTMLButtonElement);
  pingBtn.addEventListener('click', async () => {
    const btn = pingBtn; // e.currentTarget
    btn.disabled = true;
    try { await onPing(); } finally { btn.disabled = false; }
  });

  const close = () => { el.hidden = true; };
  $('[data-close]').addEventListener('click', close);
  el.addEventListener('click', (e) => { if (e.target === el) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !el.hidden) close(); });

  const yesNo = (v: boolean): string => (v ? '<span class="ok">Oui</span>' : '<span class="warn">Non</span>');

  return {
    open() { el.hidden = false; },
    close,
    sync,
    update(state: ConnectionState) {
      const meta = STATUS_META[state.status];
      const hero = $('.status-hero');
      hero.dataset.tone = meta.tone;
      $('.status-title').textContent = meta.label;

      let sub = 'Aucune connexion';
      if (state.status === Status.LOADING) sub = 'Initialisation du SDK WASM Kaspa';
      else if (state.status === Status.CONNECTING) sub = state.error || (state.mode === 'resolver' ? 'Recherche d’un nœud public…' : 'Ouverture du WebSocket…');
      else if (state.status === Status.VERIFYING) sub = 'Interrogation du nœud (getServerInfo)';
      else if (state.status === Status.CONNECTED) sub = `Nœud ${infoOf(state).networkId} synchronisé et opérationnel`;
      else if (state.status === Status.UNSYNCED) sub = 'Connecté, mais le nœud n’est pas encore synchronisé';
      else if (state.status === Status.ERROR) sub = 'La connexion a échoué';
      $('.status-sub').textContent = sub;

      const busyStates: readonly ConnectionStatus[] = [Status.LOADING, Status.CONNECTING, Status.VERIFYING];
      const busy = busyStates.includes(state.status);
      const live = state.status === Status.CONNECTED || state.status === Status.UNSYNCED;
      const connectBtn = $('[data-connect]', HTMLButtonElement);
      connectBtn.disabled = busy;
      connectBtn.textContent = busy ? 'Connexion…' : live ? 'Se reconnecter' : 'Se connecter';
      $('[data-disconnect]').hidden = !(busy || live);

      const err = $('[data-error]');
      err.hidden = state.status !== Status.ERROR;
      if (!err.hidden) err.innerHTML = `<strong>Échec de la connexion</strong><p>${escapeHtml(state.error)}</p>`;

      const details = $('[data-details]');
      details.hidden = !live;
      if (live) {
        const i = infoOf(state);
        const set = (k: string, html: string) => { $(`[data-k="${k}"]`).innerHTML = html; };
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
