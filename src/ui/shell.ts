// Coquille de l'app : barre supérieure, quatre vues (Accueil, Covenants, Activité, Réglages)
// et barre de navigation en bas (thumb-first, Material 3 Expressive).
import { Status } from '../node/connection.ts';
import { STATUS_META, formatInt, escapeHtml } from './status.ts';
import { networkLabel } from '../node/networks.ts';
import { BalanceStatus, formatKas, unitFor } from '../wallet/balance.ts';
import { formatUsd, formatUnitPrice, sompiToUsd } from '../wallet/price.ts';
import kaspaMarkUrl from '../assets/kaspa-mark.svg?url';
import type { ConnectionState } from '../node/connection.ts';
import type { BalanceState } from '../wallet/balance.ts';
import type { PriceState } from '../wallet/price.ts';
import type { WalletView } from '../wallet/wallet.ts';
import { el as find, all, closest, text } from './dom.ts';
import { bindSwipe } from './swipe.ts';
import { bindWalletSwipe, cycle } from './wallet-swipe.ts';
import type { ElementClass } from './dom.ts';

/** Ligne d'un covenant à état : vault, limite, liste blanche, dead man switch. */
export interface StateRow<K extends 'vault' | 'limit' | 'whitelist' | 'deadman'> {
  readonly kind: K;
  readonly address: string;
  /** Montant sous covenant (sompi), null si inconnu. */
  readonly amount: bigint | null;
  /** Exclu du total (fonds d'un autre wallet : rôle récupération ou bénéficiaire). */
  readonly noTotal?: boolean;
  readonly alert?: boolean;
  readonly role?: string | null;
  readonly stateText?: string | null;
}

/** Ligne de la liste « Mes covenants » : un covenant à état (kind) ou un time-lock (sans kind). */
export type CovenantRow =
  | StateRow<'vault'> | StateRow<'limit'> | StateRow<'whitelist'> | StateRow<'deadman'>
  | {
    readonly kind?: undefined;
    readonly address: string;
    readonly amount: bigint | null;
    readonly noTotal?: boolean;
    /** Date de déblocage (ms). */
    readonly unlockAt: number;
    readonly open: boolean;
    readonly status?: unknown;
  };

/** Adresse de réception affichée dans la barre supérieure. */
type ReceiveRef = { readonly address: string; readonly index: number };

/** Ouverture d'une fiche : adresse lue sur la ligne cliquée (attribut data-lock). */
type OpenRow = (address: string | undefined) => void;

/** Wallet de l'appareil, pour passer de l'un à l'autre depuis la carte du solde. */
export interface WalletCard {
  readonly id: string;
  readonly name: unknown;
  readonly active: boolean;
  /** Dernier solde lu pendant cette session (sompi), null si inconnu. */
  readonly sompi: bigint | null;
}

export interface Shell {
  settingsHost: HTMLElement;
  showView(id: string | undefined): void;
  setPrice(p: PriceState | null | undefined): void;
  setBalance(b: BalanceState, networkId: string): void;
  setWallet(wallet: WalletView | null, receive: ReceiveRef | null): void;
  setLocks(rows: readonly CovenantRow[], fmt: { unit: string; now: number; format: (v: bigint) => string; when: (ms: number) => string }): void;
  setReceive(receive: ReceiveRef | null | undefined): void;
  setAddressSummary(text: string): void;
  /** Le solde du wallet actif vient d'être relu (ou ne peut pas l'être). */
  walletReady(): void;
  update(state: ConnectionState): void;
}

const ICONS = {
  send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg>',
  receive: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 7 7 17M15 17H7V9"/></svg>',
  shield: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 5 6v5c0 4.5 3 8.3 7 9.5 4-1.2 7-5 7-9.5V6l-7-3z"/><path d="m9 12 2 2 4-4"/></svg>',
  list: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1.2"/><circle cx="4.5" cy="12" r="1.2"/><circle cx="4.5" cy="18" r="1.2"/></svg>',
  node: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><circle cx="5" cy="5" r="2"/><circle cx="19" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="19" r="2"/><path d="m7 7 3 3M17 7l-3 3M7 17l3-3M17 17l-3-3"/></svg>',
  home: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 11.5 12 5l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5h-5v5H5a1 1 0 0 1-1-1z"/></svg>',
  activity: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h4l3-7 4 14 3-7h4"/></svg>',
  settings: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
};

// Types de covenants proposés à la création (ordre d'affichage des tuiles).
const COVENANT_TILES = [
  { id: 'new-vault', kind: 'vault', ico: '🏦', name: 'Vault', desc: 'Retrait différé, avec une clé de récupération pour annuler un vol.' },
  { id: 'new-limit', kind: 'limit', ico: '🧮', name: 'Limite', desc: 'Un plafond de dépense par période.' },
  { id: 'new-whitelist', kind: 'whitelist', ico: '📋', name: 'Liste blanche', desc: 'Seulement vers 1 à 3 adresses choisies.' },
  { id: 'new-deadman', kind: 'deadman', ico: '⏳', name: 'Dead man switch', desc: 'Transmis à un proche après inactivité.' },
  { id: 'new-timelock', kind: 'timelock', ico: '🔒', name: 'Time-lock', desc: 'Bloqué jusqu’à une date.' },
];

const VIEWS = [
  { id: 'home', label: 'Accueil', icon: ICONS.home },
  { id: 'covenants', label: 'Covenants', icon: ICONS.shield },
  { id: 'activity', label: 'Activité', icon: ICONS.activity },
  { id: 'settings', label: 'Réglages', icon: ICONS.settings },
];

export function renderShell(root: HTMLElement, { onOpenNode, onConnect, onCreateWallet, onImportWallet, onReceive, onSend, onRefreshBalance, onOpenAddresses, onNewTimeLock, onOpenLock, onNewVault, onOpenVault, onNewLimit, onOpenLimit, onNewWhitelist, onOpenWhitelist, onNewDeadman, onOpenDeadman, onOpenWallets, getWallets = () => [], onSwitchWallet, balanceHidden = false, onBalanceHiddenChange }: {
  onOpenNode: () => void;
  onConnect: () => void;
  onCreateWallet: () => void;
  onImportWallet: () => void;
  onReceive: () => void;
  onSend: () => void;
  onRefreshBalance: () => void;
  /** Solde masqué au démarrage (préférence enregistrée). */
  balanceHidden?: boolean;
  /** Appelé quand l'utilisateur masque ou affiche le solde (double-clic). */
  onBalanceHiddenChange?: (hidden: boolean) => void;
  onOpenAddresses?: () => void;
  getWallets?: () => readonly WalletCard[];
  onSwitchWallet?: (id: string) => void;
  onNewTimeLock?: () => void;
  onOpenLock?: OpenRow;
  onNewVault?: () => void;
  onOpenVault?: OpenRow;
  onNewLimit?: () => void;
  onOpenLimit?: OpenRow;
  onNewWhitelist?: () => void;
  onOpenWhitelist?: OpenRow;
  onNewDeadman?: () => void;
  onOpenDeadman?: OpenRow;
  onOpenWallets?: () => void;
}): Shell {
  root.innerHTML = `
    <div class="device">
      <header class="topbar">
        <img class="brand-mark" src="${kaspaMarkUrl}" alt="Kaspa" width="36" height="36" />
        <button class="account" id="account-btn" title="Changer de wallet" aria-label="Changer de wallet">
          <span class="account-name"><span id="account-name">kCovenants</span><svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg></span>
          <span class="account-sub mono" id="account-sub">Aucun wallet configuré</span>
        </button>
        <button class="net-chip" id="net-chip" data-tone="off" title="État du nœud">
          <span class="dot"></span><span class="net-label">Hors ligne</span>
        </button>
      </header>

      <main class="home">
        <!-- Accueil -->
        <section class="view" data-view="home" data-active="true" aria-label="Accueil">
          <div class="wallet-stack" id="wallet-stack">
          <section class="balance-card" aria-label="Solde">
            <div class="balance-top">
              <div class="balance-label" id="balance-label">Solde disponible</div>
              <img class="kaspa-mark" src="${kaspaMarkUrl}" alt="" aria-hidden="true" width="44" height="44" />
            </div>
            <div class="balance" id="balance" data-stale="false" role="button" tabindex="0" aria-pressed="false" title="Double-cliquez (ou touchez deux fois) pour masquer le solde"><span class="amount" id="balance-amount">—</span> <span class="unit" id="balance-unit">KAS</span></div>
            <div class="balance-usd" id="balance-usd" hidden></div>
            <div class="balance-meta">
              <span class="balance-fiat" id="network-line">Réseau : —</span>
              <span class="kas-price" id="kas-price" hidden></span>
            </div>
            <div class="balance-status" id="balance-status" hidden>
              <span id="balance-status-text"></span>
              <button class="link-btn" id="balance-refresh" hidden>Actualiser</button>
            </div>
          </section>
          <div class="wallet-dots" id="wallet-dots" aria-hidden="true" hidden></div>
          </div>

          <div class="banner" id="offline-banner" hidden>
            <div>
              <strong>Non connecté à un nœud</strong>
              <p id="banner-text">Connectez-vous au réseau Kaspa pour commencer.</p>
            </div>
            <button class="btn btn-primary btn-sm" id="banner-connect">Se connecter</button>
          </div>

          <div class="banner banner-accent banner-stack" id="wallet-banner" hidden>
            <div>
              <strong>Bienvenue sur kCovenants</strong>
              <p>Créez un wallet ou importez-en un existant pour recevoir des KAS et protéger vos fonds avec des covenants.</p>
            </div>
            <div class="btn-row">
              <button class="btn btn-primary" id="create-wallet">Créer un wallet</button>
              <button class="btn btn-ghost" id="import-wallet">Importer</button>
            </div>
          </div>

          <div class="actions">
            <button class="action primary" id="send-btn" disabled title="Disponible après création d'un wallet">
              <span class="action-icon">${ICONS.send}</span>Envoyer
            </button>
            <button class="action" id="receive-btn" disabled title="Disponible après création d'un wallet">
              <span class="action-icon">${ICONS.receive}</span>Recevoir
            </button>
            <button class="action" id="protect-btn" data-goto="covenants">
              <span class="action-icon">${ICONS.shield}</span>Protéger
            </button>
          </div>

          <div class="stat-row">
            <button class="stat" data-goto="covenants"><small>Sous covenant</small><strong id="home-cov-total">—</strong></button>
            <button class="stat" data-goto="covenants"><small>Covenants actifs</small><strong id="home-cov-count">0</strong></button>
          </div>

          <section class="list-card node-summary addr-summary" id="addr-summary" role="button" tabindex="0" hidden>
            <span class="empty-icon">${ICONS.list}</span>
            <div class="node-summary-text">
              <strong>Adresses</strong>
              <small class="muted" id="addr-summary-line">—</small>
            </div>
            <span class="chev" aria-hidden="true">›</span>
          </section>
        </section>

        <!-- Covenants -->
        <section class="view" data-view="covenants" data-active="false" aria-label="Covenants">
          <header class="view-head">
            <h1>Covenants</h1>
            <p>Des règles inscrites on-chain qui protègent vos fonds, même si votre clé est volée.</p>
          </header>
          <div class="tiles">
            ${COVENANT_TILES.map((t) => `
              <button class="tile" id="${t.id}" data-kind="${t.kind}" disabled>
                <span class="tile-ico" aria-hidden="true">${t.ico}</span>
                <span class="tile-text"><strong>${t.name}</strong><small>${t.desc}</small></span>
              </button>`).join('')}
          </div>
          <h2 class="section-title">Mes covenants</h2>
          <section class="list-card" id="cov-card">
            <div id="cov-list">
              <div class="empty">
                <span class="empty-icon">${ICONS.shield}</span>
                <p>Aucun covenant pour l’instant. Choisissez un modèle ci-dessus : chaque règle est expliquée et confirmée avant la signature.</p>
              </div>
            </div>
          </section>
        </section>

        <!-- Activité -->
        <section class="view" data-view="activity" data-active="false" aria-label="Activité">
          <header class="view-head">
            <h1>Activité</h1>
            <p>Vos transactions reçues et envoyées.</p>
          </header>
          <section class="list-card" id="tx-card">
            <div class="list-head"><h2>Transactions</h2><span class="pill" id="tx-source" hidden></span></div>
            <div id="tx-list"><div class="empty"><p>Aucune transaction.</p></div></div>
          </section>
        </section>

        <!-- Réglages -->
        <section class="view" data-view="settings" data-active="false" aria-label="Réglages">
          <header class="view-head">
            <h1>Réglages</h1>
          </header>
          <section class="list-card node-summary" id="node-summary" role="button" tabindex="0">
            <span class="empty-icon">${ICONS.node}</span>
            <div class="node-summary-text">
              <strong>Nœud</strong>
              <span id="node-summary-line">Hors ligne</span>
            </div>
            <span class="chev" aria-hidden="true">›</span>
          </section>
          <div id="settings-host"></div>
        </section>
      </main>

      <nav class="bottom-nav" aria-label="Navigation principale">
        ${VIEWS.map((v) => `
          <button class="nav-item" data-nav="${v.id}" ${v.id === 'home' ? 'aria-current="page"' : ''}>
            <span class="nav-pill">${v.icon}</span><span>${v.label}</span>
          </button>`).join('')}
      </nav>
    </div>
  `;

  function $(sel: string): HTMLElement;
  function $<T extends Element>(sel: string, type: ElementClass<T>): T;
  function $(sel: string, type: ElementClass<Element> = HTMLElement): Element { return find(root, sel, type); }
  const button = (sel: string): HTMLButtonElement => $(sel, HTMLButtonElement);

  // Navigation entre les vues : fondu + léger glissement, défilement remis en haut.
  let current = 'home';
  function showView(id: string | undefined, swiped = false): void {
    if (!VIEWS.some((v) => v.id === id)) return;
    if (!swiped) swipe.stop();
    all(root, '[data-view]', HTMLElement).forEach((v) => {
      // Après un glissement, la vue est déjà à l'écran : pas d'animation d'entrée.
      if (v.dataset.view === id && id !== current) v.toggleAttribute('data-swiped', swiped);
      v.dataset.active = String(v.dataset.view === id);
    });
    all(root, '[data-nav]', HTMLElement).forEach((b) => {
      if (b.dataset.nav === id) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    if (id !== current) window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
    current = String(id); // id est l'une des vues (vérifié ci-dessus)
  }
  $('.bottom-nav').addEventListener('click', (e) => {
    const b = closest(e.target, '[data-nav]');
    if (b) showView(b.dataset.nav);
  });
  root.addEventListener('click', (e) => {
    const g = closest(e.target, '[data-goto]');
    if (g) showView(g.dataset.goto);
  });
  // Glissement du doigt : onglet voisin, dans l'ordre de la barre du bas.
  const neighbour = (step: -1 | 1) => VIEWS[VIEWS.findIndex((v) => v.id === current) + step]?.id;
  const swipe = bindSwipe($('main.home'), {
    view: () => $(`[data-view="${current}"]`),
    neighbour: (step) => { const id = neighbour(step); return id ? $(`[data-view="${id}"]`) : null; },
    onStep: (step) => showView(neighbour(step), true),
  });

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
    const row = closest(e.target, '[data-lock]');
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

  // Solde sur une seule ligne : si montant + unité dépassent la largeur de la carte,
  // la taille du texte est réduite juste assez (jamais sous 22 px).
  const balanceEl = $('#balance');
  const amountEl = $('#balance-amount');
  // Solde masqué (voir plus bas) : déclaré ici car l'ajustement de taille en dépend.
  const MASK = '••••••';
  let hidden = balanceHidden;
  let amountText = '—';
  // Masqué, la taille est calculée sur le vrai montant, pas sur les points : la ligne garde
  // exactement la même hauteur et rien ne bouge en dessous quand on masque ou affiche.
  // Le vrai montant n'est posé que le temps de la mesure (synchrone, jamais peint).
  function fitBalance(): void {
    const shown = amountEl.textContent;
    const measureReal = hidden && amountText !== '—' && shown !== amountText;
    if (measureReal) amountEl.textContent = amountText;
    try {
      fitText(balanceEl);
    } finally {
      if (measureReal) {
        amountEl.textContent = shown;
        // Ces deux changements ne doivent pas relancer l'ajustement.
        contentObserver.takeRecords();
      }
    }
  }
  function fitText(balanceEl: HTMLElement): void {
    delete balanceEl.dataset.fit;
    balanceEl.style.removeProperty('--balance-fit');
    const avail = balanceEl.clientWidth;
    const need = balanceEl.scrollWidth;
    if (!avail || need <= avail) return;
    let size = parseFloat(getComputedStyle(balanceEl).fontSize);
    balanceEl.style.setProperty('--balance-fit', `${size}px`);
    balanceEl.dataset.fit = '';
    // L'unité ne rétrécit pas tout à fait comme le montant : quelques passes pour converger.
    for (let i = 0; i < 4 && size > 22 && balanceEl.scrollWidth > balanceEl.clientWidth; i++) {
      size = Math.max(22, Math.floor(size * (balanceEl.clientWidth / balanceEl.scrollWidth) * 10) / 10 - 0.5);
      balanceEl.style.setProperty('--balance-fit', `${size}px`);
    }
  }
  const balanceCard = balanceEl.parentElement;
  if (!balanceCard) throw new TypeError('Carte du solde introuvable.');
  new ResizeObserver(() => fitBalance()).observe(balanceCard);
  const contentObserver = new MutationObserver(() => fitBalance());
  contentObserver.observe(balanceEl, { childList: true, characterData: true, subtree: true });
  document.fonts?.ready.then(fitBalance);

  // L'animation du montant ne doit pas se rejouer à chaque retour sur l'accueil.
  amountEl.addEventListener('animationend', () => amountEl.classList.remove('bump'));

  // Glissement vertical sur la carte : wallet suivant ou précédent.
  const stack = $('#wallet-stack');
  /** Copie inerte de la carte du solde, superposée à la vraie. */
  function copyCard(): HTMLElement {
    const copy = find(stack, '.balance-card', HTMLElement).cloneNode(true);
    if (!(copy instanceof HTMLElement)) throw new TypeError('Carte du solde introuvable.');
    copy.classList.add('card-copy');
    copy.setAttribute('aria-hidden', 'true');
    all(copy, '[id]', HTMLElement).forEach((x) => { x.dataset.part = x.id; x.removeAttribute('id'); });
    stack.append(copy);
    return copy;
  }
  const neighbourWallet = (step: -1 | 1): WalletCard => {
    const list = getWallets();
    return list[cycle(list.findIndex((w) => w.active), step, list.length)];
  };
  const cards = bindWalletSwipe(stack, find(stack, '.balance-card', HTMLElement), {
    enabled: () => getWallets().length > 1,
    ghost: copyCard,
    preview: (step) => {
      const w = neighbourWallet(step);
      const copy = copyCard();
      const part = (id: string) => find(copy, `[data-part="${id}"]`, HTMLElement);
      part('balance-label').textContent = text(w.name);
      part('balance-amount').textContent = w.sompi == null ? '—' : hidden ? MASK : formatKas(w.sompi);
      const usd = fiatText(w.sompi);
      part('balance-usd').textContent = usd;
      if (usd) part('balance-usd').hidden = false;
      // Solde inconnu : la ligne garde sa place, pour que la hauteur de la carte ne change pas.
      part('balance-usd').style.visibility = usd ? '' : 'hidden';
      if (connected) part('balance-status-text').textContent = w.sompi == null ? 'Lecture du solde…' : 'Dernier solde connu';
      part('balance-refresh').hidden = true;
      fitText(part('balance'));
      return copy;
    },
    onStep: (step) => onSwitchWallet?.(neighbourWallet(step).id),
  });
  let connected = false;
  /** Repères à droite de la carte : nombre de wallets et position (chiffres au-delà de 8). */
  function renderWalletDots(): void {
    const list = getWallets();
    const at = list.findIndex((w) => w.active);
    const many = list.length > 1;
    const dots = $('#wallet-dots');
    stack.toggleAttribute('data-many', many);
    dots.hidden = !many;
    dots.innerHTML = list.length > 8 ? `<span>${at + 1}/${list.length}</span>`
      : list.map((_, i) => `<i ${i === at ? 'data-on' : ''}></i>`).join('');
    $('#balance-label').textContent = many && at >= 0 ? text(list[at].name) : 'Solde disponible';
  }

  // Solde masqué : double-clic (ou Entrée / Espace au clavier) sur le montant pour basculer.
  // Seul l'affichage change ; la préférence est enregistrée par l'appelant.
  function renderAmount(): void {
    const txt = hidden && amountText !== '—' ? MASK : amountText;
    if (amountEl.textContent !== txt) {
      amountEl.textContent = txt;
      // Changement de solde : apparition douce du nouveau montant.
      amountEl.classList.remove('bump');
      void amountEl.offsetWidth;
      if (txt !== '—' && !cards.covering()) amountEl.classList.add('bump');
    }
    balanceEl.dataset.hidden = String(hidden);
    balanceEl.setAttribute('aria-pressed', String(hidden));
    // Masqué : le lecteur d'écran annonce « Solde masqué » plutôt que les points.
    if (hidden) balanceEl.setAttribute('aria-label', 'Solde masqué');
    else balanceEl.removeAttribute('aria-label');
    balanceEl.title = hidden ? 'Double-cliquez (ou touchez deux fois) pour afficher le solde' : 'Double-cliquez (ou touchez deux fois) pour masquer le solde';
  }
  function toggleHidden(): void {
    hidden = !hidden;
    renderAmount();
    renderFiat();
    onBalanceHiddenChange?.(hidden);
  }
  // Double-tap au doigt : détecté à la main, car tous les navigateurs mobiles (Safari iOS
  // notamment) n'émettent pas `dblclick`. Deux appuis à moins de 350 ms et 30 px d'écart.
  let lastTap: { at: number; x: number; y: number } | null = null;
  let touchToggledAt = -Infinity;
  let tapStart = { x: 0, y: 0 };
  balanceEl.addEventListener('pointerdown', (e) => { tapStart = { x: e.clientX, y: e.clientY }; });
  balanceEl.addEventListener('pointerup', (e) => {
    if (e.pointerType !== 'touch') return;
    // Un glissement (changement d'onglet) n'est pas un appui.
    if (Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y) > 10) { lastTap = null; return; }
    const now = performance.now();
    if (lastTap && now - lastTap.at < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30) {
      lastTap = null;
      touchToggledAt = now;
      e.preventDefault();
      toggleHidden();
    } else {
      lastTap = { at: now, x: e.clientX, y: e.clientY };
    }
  });
  balanceEl.addEventListener('dblclick', (e) => {
    e.preventDefault();
    // Le navigateur peut émettre aussi `dblclick` après un double-tap déjà traité : on l'ignore.
    if (performance.now() - touchToggledAt < 800) return;
    toggleHidden();
  });
  balanceEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleHidden(); }
  });
  renderAmount();

  // Équivalent en dollars : recalculé à chaque changement de solde ou de cours.
  const fiat: { sompi: bigint | null; networkId: string | null; price: PriceState | null } = { sompi: null, networkId: null, price: null };
  /** Équivalent en dollars d'un solde, ou '' s'il n'est pas connu. */
  function fiatText(sompi: bigint | null): string {
    const usd = fiat.price?.usd ?? null;
    const testnet = fiat.networkId?.startsWith('testnet');
    if (sompi == null || (usd == null && !testnet)) return '';
    // usd est connu hors testnet ; formatUsd(null) et formatUsd(0) donnent le même texte.
    return testnet ? 'Les TKAS de testnet n’ont pas de valeur'
      : hidden ? `≈ ${MASK}` : `≈ ${formatUsd(sompiToUsd(sompi, usd) ?? 0)}`;
  }
  function renderFiat(): void {
    const line = $('#balance-usd');
    const priceLine = $('#kas-price');
    const price = fiat.price;
    const usd = price?.usd ?? null;
    priceLine.hidden = usd == null;
    if (price && usd != null) {
      // Un cours connu porte toujours sa date (PriceFeed).
      const at = price.at;
      if (!at) throw new TypeError("Cannot read properties of null (reading 'toLocaleTimeString')");
      const stale = price.error && at && Date.now() - at.getTime() > 5 * 60_000;
      priceLine.textContent = `1 KAS = ${formatUnitPrice(usd)}`
        + (stale ? ` · cours de ${at.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}` : '');
      priceLine.title = `Cours indicatif (${String(price.source)}), mis à jour à ${at.toLocaleTimeString('fr-FR')}`;
    }
    const value = fiatText(fiat.sompi);
    line.hidden = !value;
    if (!value) return;
    line.textContent = value;
    line.dataset.test = String(!!fiat.networkId?.startsWith('testnet'));
  }

  return {
    /** Conteneur de la vue Réglages (rempli par le menu). */
    settingsHost: $('#settings-host'),
    showView,
    walletReady: () => cards.ready(),
    setPrice(p: PriceState | null | undefined) {
      fiat.price = p?.usd != null ? p : null;
      renderFiat();
    },
    setBalance(b: BalanceState, networkId: string) {
      fiat.sompi = b.sompi ?? null;
      connected = b.status !== BalanceStatus.OFFLINE && b.status !== BalanceStatus.NONE;
      fiat.networkId = networkId;
      renderFiat();
      $('#balance-unit').textContent = unitFor(networkId);
      const box = $('#balance-status');
      const text = $('#balance-status-text');
      const refresh = $('#balance-refresh');
      amountText = b.sompi != null ? formatKas(b.sompi) : '—';
      renderAmount();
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
    /** @param {{address: string, index: number}|null} receive adresse de réception actuelle (suit la rotation) */
    setWallet(wallet: WalletView | null, receive: ReceiveRef | null) {
      const address = receive?.address ?? null;
      $('#wallet-banner').hidden = !!wallet;
      renderWalletDots();
      button('#receive-btn').disabled = !wallet;
      button('#send-btn').disabled = !wallet;
      $('#send-btn').title = wallet ? '' : "Disponible après création d'un wallet";
      $('#receive-btn').title = wallet ? '' : "Disponible après création d'un wallet";
      $('#account-name').textContent = wallet ? text(wallet.name) : 'kCovenants';
      $('#account-sub').textContent = wallet
        ? (address ? shortAddress(address) : '…')
        : 'Aucun wallet configuré';
      $('#account-sub').title = address && receive ? `Adresse de réception n° ${receive.index} : ${address}` : '';
      $('#addr-summary').hidden = !wallet;
      button('#new-timelock').disabled = !wallet;
      button('#new-vault').disabled = !wallet;
      button('#new-limit').disabled = !wallet;
      button('#new-whitelist').disabled = !wallet;
      button('#new-deadman').disabled = !wallet;
      button('#protect-btn').disabled = !wallet;
    },
    /** rows : [{ address, unlockAt, amount (sompi|null), open, status }] */
    setLocks(rows: readonly CovenantRow[], { unit, now, format, when }: { unit: string; now: number; format: (v: bigint) => string; when: (ms: number) => string }) {
      const list = $('#cov-list');
      $('#home-cov-count').textContent = String(rows.filter((r) => r.amount == null || r.amount > 0n).length);
      if (!rows.length) {
        $('#home-cov-total').textContent = '—';
        list.querySelector('.lock-list')?.remove();
        list.querySelector('.cov-total')?.remove();
        const empty = list.querySelector('.empty');
        if (empty instanceof HTMLElement) empty.hidden = false;
        return;
      }
      find(list, '.empty', HTMLElement).hidden = true;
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
      let ul: Element | null = list.querySelector('.lock-list');
      if (!ul) { ul = document.createElement('ul'); ul.className = 'lock-list'; list.appendChild(ul); }
      ul.innerHTML = items.join('');
      let tot: Element | null = list.querySelector('.cov-total');
      if (!tot) { tot = document.createElement('div'); tot.className = 'cov-total'; list.appendChild(tot); }
      tot.textContent = total > 0n ? `${format(total)} ${unit} sous covenant (non compris dans le solde)` : '';
      $('#home-cov-total').textContent = total > 0n ? `${format(total)} ${unit}` : '—';
    },
    /** Rotation de l'adresse de réception : met à jour la barre supérieure. */
    setReceive(receive: ReceiveRef | null | undefined) {
      if (!receive?.address) return;
      const sub = $('#account-sub');
      const text = shortAddress(receive.address);
      if (sub.textContent === text) return;
      sub.textContent = text;
      sub.title = `Adresse de réception n° ${receive.index} : ${receive.address}`;
    },
    setAddressSummary(line: string) { $('#addr-summary-line').textContent = line; },
    update(state: ConnectionState) {
      const meta = STATUS_META[state.status];
      const chip = $('#net-chip');
      chip.dataset.tone = meta.tone;
      find(chip, '.net-label', HTMLElement).textContent =
        state.status === Status.CONNECTED || state.status === Status.UNSYNCED
          ? networkLabel(state.info?.networkId ?? state.networkId)
          : meta.label;

      $('#network-line').textContent = `Réseau : ${networkLabel(state.networkId)}`;

      const banner = $('#offline-banner');
      const showBanner = state.status === Status.IDLE || state.status === Status.ERROR;
      banner.hidden = !showBanner;
      banner.dataset.tone = state.status === Status.ERROR ? 'err' : 'off';
      $('#banner-text').textContent = state.status === Status.ERROR
        ? text(state.error)
        : `Connectez-vous à Kaspa ${networkLabel(state.networkId)} pour commencer.`;
      $('#banner-connect').textContent = state.status === Status.ERROR ? 'Réessayer' : 'Se connecter';

      let line = meta.label;
      if (state.status === Status.CONNECTED || state.status === Status.UNSYNCED) {
        line = `${meta.label} · DAA ${formatInt(state.daaScore)}`;
      }
      $('#node-summary-line').innerHTML = escapeHtml(line);
    },
  };
}

function shortAddress(a: string): string {
  const [prefix, body] = a.split(':');
  return body ? `${prefix}:${body.slice(0, 6)}…${body.slice(-6)}` : a;
}
