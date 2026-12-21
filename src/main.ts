import './styles.css';
import { NodeConnection, Status, ConnectionEvent } from './node/connection.ts';
import { renderShell } from './ui/shell.ts';
import { createNodeScreen } from './ui/node-screen.ts';
import { createNetworkScreen } from './ui/network-screen.ts';
import { networkLabel } from './node/networks.ts';
import { createWalletFlow } from './ui/create-wallet.ts';
import { createImportFlow } from './ui/import-wallet.ts';
import { createReceiveScreen } from './ui/receive.ts';
import { createMenu } from './ui/menu.ts';
import { initTheme } from './ui/theme.ts';
import { initAppLock } from './ui/app-lock.ts';
import { createSendScreen } from './ui/send.ts';
import { loadSettings, saveSettings, switchNetwork } from './settings.ts';
import { loadWallet, deleteWallet, listWallets, setActiveWallet } from './wallet/wallet.ts';
import { createWalletsScreen } from './ui/wallets.ts';
import { AddressBook, clearAddressBook } from './wallet/addresses.ts';
import { createAddressesScreen } from './ui/addresses.ts';
import { createTimeLockUI, relative, isStoredLock } from './ui/timelock.ts';
import { listLocks, listVaults, listLimits, listWhitelists, listDeadmen } from './covenants/registry.ts';
import { createDeadmanUI, deadmanStatusText, isStoredDeadman } from './ui/deadman.ts';
import { deadmanState } from './covenants/deadman.ts';
import { createWhitelistUI, isStoredWhitelist } from './ui/whitelist.ts';
import { whitelistState } from './covenants/whitelist.ts';
import { createLimitUI, periodText, isStoredLimit } from './ui/limit.ts';
import { limitState } from './covenants/limit.ts';
import { createVaultUI, durationText, isStoredVault } from './ui/vault.ts';
import { vaultState, daaToMs } from './covenants/vault.ts';
import { networkTime } from './covenants/timelock.ts';
import { formatKas, unitFor } from './wallet/balance.ts';
import { BalanceTracker, BalanceEvent, BalanceStatus } from './wallet/balance.ts';
import { PriceFeed, PriceEvent } from './wallet/price.ts';
import { HistoryService, HistoryEvent } from './history/history.ts';
import { recordSend } from './history/local.ts';
import { indexerHost } from './history/indexer.ts';
import { mountHistory } from './ui/history.ts';
import { el as find } from './ui/dom.ts';
import { rpcFor } from './ui/context.ts';
import { AddressBookEvent } from './wallet/addresses.ts';
import type { RpcClient } from '../vendor/kaspa/kaspa.js';
import type { PreparedSend, SendResult } from './wallet/send.ts';
import type { StateRow } from './ui/shell.ts';

declare global {
  interface Window {
    /** Objets de l'app exposés en développement, pour le débogage en console. */
    __kc?: unknown;
  }
}

/**
 * Plan du dépôt qui a accompagné `sent` (un covenant ne transmet sent qu'avec le plan d'envoi, PreparedSend).
 * Sans plan, même TypeError que la lecture directe `plan.networkId`.
 */
function sendPlanOf(plan: PreparedSend | { readonly op: string } | undefined): PreparedSend {
  if (plan === undefined) throw new TypeError("Cannot read properties of undefined (reading 'networkId')");
  if ('op' in plan) throw new TypeError('Plan d’opération inattendu pour un dépôt.');
  return plan;
}

initTheme();
initAppLock(); // avant tout affichage : rien n'est visible tant que l'app est verrouillée
const app = find(document, '#app', HTMLElement);
const settings = loadSettings();
const connection = new NodeConnection();
connection.state.networkId = settings.networkId;
const balance = new BalanceTracker(connection);
const history = new HistoryService();

let wallet = loadWallet();
let address: string | null = null;   // adresse de réception n° 0 : identifiant stable du wallet
let book: AddressBook | null = null;      // carnet d'adresses HD du wallet sur le réseau courant
let discovered: AddressBook | null = null; // carnet pour lequel la découverte a déjà été faite sur cette session

/** Derniers soldes lus, par réseau et wallet : en mémoire seulement, pour l'aperçu des cartes voisines. */
const knownBalances = new Map<string, bigint>();
const balanceKey = (id: string): string => `${settings.networkId}:${id}`;

const shell = renderShell(app, {
  onOpenNode: () => nodeScreen.open(),
  balanceHidden: settings.hideBalance,
  onBalanceHiddenChange: (hidden) => { settings.hideBalance = hidden; saveSettings(settings); },
  onConnect: () => connect(),
  onCreateWallet: () => walletFlow.open(),
  onOpenWallets: () => walletsScreen.open(),
  getWallets: () => listWallets().map((w) => ({
    id: w.id, name: w.name, active: w.active, sompi: knownBalances.get(balanceKey(w.id)) ?? null,
  })),
  onSwitchWallet: (id) => { wallet = setActiveWallet(id); enterWallet(); },
  onImportWallet: () => importFlow.open(),
  onReceive: () => { if (book) receive.open({ entry: book.currentReceive, networkId: settings.networkId }); },
  onNewTimeLock: () => {
    if (!book) return;
    if (!connection.isReady) { nodeScreen.open(); return; }
    timeLockUI.openCreate();
  },
  onNewVault: () => {
    if (!book) return;
    if (!connection.isReady) { nodeScreen.open(); return; }
    vaultUI.openCreate();
  },
  onNewLimit: () => {
    if (!book) return;
    if (!connection.isReady) { nodeScreen.open(); return; }
    limitUI.openCreate();
  },
  onOpenLimit: (addr) => {
    const v = listLimits(String(address), settings.networkId).filter(isStoredLimit).find((x) => x.address === addr);
    if (v) limitUI.openDetail(v);
  },
  onNewWhitelist: () => {
    if (!book) return;
    if (!connection.isReady) { nodeScreen.open(); return; }
    whitelistUI.openCreate();
  },
  onOpenWhitelist: (addr) => {
    const v = listWhitelists(String(address), settings.networkId).filter(isStoredWhitelist).find((x) => x.address === addr);
    if (v) whitelistUI.openDetail(v);
  },
  onNewDeadman: () => {
    if (!book) return;
    if (!connection.isReady) { nodeScreen.open(); return; }
    deadmanUI.openCreate();
  },
  onOpenDeadman: (addr) => {
    const v = listDeadmen(String(address), settings.networkId).filter(isStoredDeadman).find((x) => x.address === addr);
    if (v) deadmanUI.openDetail(v);
  },
  onOpenVault: (addr) => {
    const v = listVaults(String(address), settings.networkId).filter(isStoredVault).find((x) => x.address === addr);
    if (v) vaultUI.openDetail(v);
  },
  onOpenLock: (addr) => {
    const lock = listLocks(String(address), settings.networkId).filter(isStoredLock).find((l) => l.address === addr);
    if (lock) timeLockUI.openDetail(lock);
  },
  onOpenAddresses: () => { if (book) addressesScreen.open({ book, balance, networkId: settings.networkId }); },
  onSend: () => {
    if (!book) return;
    if (!connection.isReady) { nodeScreen.open(); return; }
    // Juste après un changement de wallet, le solde est encore en lecture : dernier solde connu de CE wallet.
    const known = wallet ? knownBalances.get(balanceKey(wallet.id)) : null;
    sendScreen.open({ book, networkId: settings.networkId, balance: balance.state.sompi ?? known });
  },
  onRefreshBalance: () => balance.refresh(),
});

const nodeScreen = createNodeScreen(document.body, {
  settings,
  onChangeNetwork: () => networkScreen.open(),
  onConnect: (cfg) => {
    Object.assign(settings, cfg);
    connect();
  },
  onDisconnect: () => {
    settings.autoConnect = false;
    saveSettings(settings);
    connection.disconnect();
  },
  onPing: () => connection.ping(),
});

/** Change de réseau : rien de l'ancien réseau (connexion, adresses, solde, covenants) ne reste à l'écran. */
const networkScreen = createNetworkScreen(document.body, {
  getNetworkId: () => settings.networkId,
  onSwitch: (networkId) => {
    switchNetwork(settings, networkId);
    saveSettings(settings);
    connection.selectNetwork(networkId);
    nodeScreen.sync();
    menu.setNetwork(networkLabel(networkId));
    menu.setIndexer(settings.historyIndexer, indexerHost(networkId));
    refreshWallet();
    refreshLocks(); // carnet en cours de chargement : vide la liste de l'ancien réseau
    if (settings.autoConnect) connect();
  },
});

const walletFlow = createWalletFlow(document.body, {
  onCreated: (w) => { wallet = w; enterWallet(); },
});

const importFlow = createImportFlow(document.body, {
  connection,
  getNetworkId: () => settings.networkId,
  onImported: (w) => { wallet = w; enterWallet(); },
});

const walletsScreen = createWalletsScreen(document.body, {
  getNetworkId: () => settings.networkId,
  onSwitch: (id) => { wallet = setActiveWallet(id); enterWallet(); },
  onCreate: () => walletFlow.open(),
  onImport: () => importFlow.open(),
  onRenamed: () => { wallet = loadWallet(); shell.setWallet(wallet, book?.currentReceive ?? null); menu.setWallet(wallet, listWallets().length); },
});

const newAddress = () => {
  if (!book) throw new TypeError("Cannot read properties of null (reading 'newReceiveAddress')");
  return book.newReceiveAddress();
};
const receive = createReceiveScreen(document.body, { onNewAddress: newAddress });
const addressesScreen = createAddressesScreen(document.body, {
  onNewAddress: newAddress,
  onDiscover: () => discover(),
});

const sendScreen = createSendScreen(document.body, {
  connection,
  onSent: async (res, plan) => {
    if (res.finalTxId) {
      recordSend({ networkId: plan.networkId, from: String(address), to: plan.to, amount: plan.received, fee: plan.fees, txid: res.finalTxId });
    }
    // L'adresse de rendu a reçu des fonds : la suivante sera utilisée au prochain envoi.
    if (res.usedChange && book && plan.change.address === book.changeAddress.address) await book.commitChange();
    balance.refresh();
    history.refresh();
    history.refreshSoon(4000);
  },
});

const timeLockUI = createTimeLockUI(document.body, {
  connection,
  getContext: () => ({ wallet, book, networkId: settings.networkId, address, balance: balance.state.sompi ?? 0n }),
  onChanged: async ({ sent, plan } = {}) => {
    if (sent?.finalTxId) {
      const p = sendPlanOf(plan);
      recordSend({ networkId: p.networkId, from: String(address), to: p.to, amount: p.received, fee: p.fees, txid: sent.finalTxId });
    }
    if (sent?.usedChange && book && sendPlanOf(plan).change.address === book.changeAddress.address) await book.commitChange();
    balance.refresh();
    history.refreshSoon(4000);
    refreshLocks();
    setTimeout(refreshLocks, 4000);
  },
});

const vaultUI = createVaultUI(document.body, {
  connection,
  getContext: () => ({ wallet, book, networkId: settings.networkId, address, balance: balance.state.sompi ?? 0n }),
  onChanged: async ({ sent, plan, vaultOp } = {}) => {
    if (sent?.finalTxId) {
      const p = sendPlanOf(plan);
      recordSend({ networkId: p.networkId, from: String(address), to: p.to, amount: p.received, fee: p.fees, txid: sent.finalTxId });
    }
    if (sent?.usedChange && book && sendPlanOf(plan).change.address === book.changeAddress.address) await book.commitChange();
    if (sent || vaultOp) { balance.refresh(); history.refreshSoon(4000); }
    refreshLocks();
    setTimeout(refreshLocks, 4000);
  },
});

const limitUI = createLimitUI(document.body, {
  connection,
  getContext: () => ({ wallet, book, networkId: settings.networkId, address, balance: balance.state.sompi ?? 0n }),
  onChanged: async ({ sent, plan, limitOp } = {}) => {
    if (sent?.finalTxId) {
      const p = sendPlanOf(plan);
      recordSend({ networkId: p.networkId, from: String(address), to: p.to, amount: p.received, fee: p.fees, txid: sent.finalTxId });
    }
    if (sent?.usedChange && book && sendPlanOf(plan).change.address === book.changeAddress.address) await book.commitChange();
    if (sent || limitOp) { balance.refresh(); history.refreshSoon(4000); }
    refreshLocks();
    setTimeout(refreshLocks, 4000);
  },
});

const whitelistUI = createWhitelistUI(document.body, {
  connection,
  getContext: () => ({ wallet, book, networkId: settings.networkId, address, balance: balance.state.sompi ?? 0n }),
  onChanged: async ({ sent, plan, whitelistOp } = {}) => {
    if (sent?.finalTxId) {
      const p = sendPlanOf(plan);
      recordSend({ networkId: p.networkId, from: String(address), to: p.to, amount: p.received, fee: p.fees, txid: sent.finalTxId });
    }
    if (sent?.usedChange && book && sendPlanOf(plan).change.address === book.changeAddress.address) await book.commitChange();
    if (sent || whitelistOp) { balance.refresh(); history.refreshSoon(4000); }
    refreshLocks();
    setTimeout(refreshLocks, 4000);
  },
});

const deadmanUI = createDeadmanUI(document.body, {
  connection,
  getContext: () => ({ wallet, book, networkId: settings.networkId, address, balance: balance.state.sompi ?? 0n }),
  onChanged: async ({ sent, plan, deadmanOp } = {}) => {
    if (sent?.finalTxId) {
      const p = sendPlanOf(plan);
      recordSend({ networkId: p.networkId, from: String(address), to: p.to, amount: p.received, fee: p.fees, txid: sent.finalTxId });
    }
    if (sent?.usedChange && book && sendPlanOf(plan).change.address === book.changeAddress.address) await book.commitChange();
    if (sent || deadmanOp) { balance.refresh(); history.refreshSoon(4000); }
    refreshLocks();
    setTimeout(refreshLocks, 4000);
  },
});

/** État des dead man switches : échéance (alerte si proche ou dépassée pour le propriétaire, si réclamable pour le bénéficiaire). */
async function deadmanRows(rpc: RpcClient | null): Promise<StateRow<'deadman'>[]> {
  const list = wallet && address ? listDeadmen(address, settings.networkId).filter(isStoredDeadman) : [];
  const rows: StateRow<'deadman'>[] = [];
  for (const v of list) {
    const base = { ...v, kind: 'deadman' as const, noTotal: v.role === 'heir' };
    if (!rpc) { rows.push({ ...base, amount: null, stateText: 'Hors ligne' }); continue; }
    try {
      const st = await deadmanState(rpc, v);
      const alert = st.total > 0n && (v.role === 'heir' ? st.claimable.length > 0 : st.warn);
      rows.push({ ...base, amount: st.total, stateText: deadmanStatusText(st, v.role), alert });
    } catch { rows.push({ ...base, amount: null, stateText: '—' }); }
  }
  return rows;
}

/** État des listes blanches : total et destinations. */
async function whitelistRows(rpc: RpcClient | null): Promise<StateRow<'whitelist'>[]> {
  const list = wallet && address ? listWhitelists(address, settings.networkId).filter(isStoredWhitelist) : [];
  const rows: StateRow<'whitelist'>[] = [];
  for (const v of list) {
    const base = { ...v, kind: 'whitelist' as const, noTotal: v.role === 'recovery' };
    if (!rpc) { rows.push({ ...base, amount: null, stateText: 'Hors ligne' }); continue; }
    try {
      const st = await whitelistState(rpc, v);
      const n = v.allowed.length;
      const names = v.allowed.map((d) => d.label).filter(Boolean).join(', ');
      const stateText = st.total === 0n ? 'Vide' : `${n} destination${n > 1 ? 's' : ''} autorisée${n > 1 ? 's' : ''}${names ? ` · ${names}` : ''}`;
      rows.push({ ...base, amount: st.total, stateText });
    } catch { rows.push({ ...base, amount: null, stateText: '—' }); }
  }
  return rows;
}

/** État des limites de dépense : total, disponible sur la période ou délai avant le prochain retrait. */
async function limitRows(rpc: RpcClient | null): Promise<StateRow<'limit'>[]> {
  const limits = wallet && address ? listLimits(address, settings.networkId).filter(isStoredLimit) : [];
  const rows: StateRow<'limit'>[] = [];
  for (const v of limits) {
    const base = { ...v, kind: 'limit' as const, noTotal: v.role === 'recovery' };
    if (!rpc) { rows.push({ ...base, amount: null, stateText: 'Hors ligne' }); continue; }
    try {
      const st = await limitState(rpc, v);
      const unitTxt = unitFor(settings.networkId);
      const stateText = st.total === 0n ? 'Vide'
        : st.ready ? `${formatKas(st.allowance)} ${unitTxt} disponibles · max ${formatKas(BigInt(v.maxPerPeriod))} / ${periodText(v.periodDaa)}`
          : `Prochain retrait ${relative(daaToMs(st.nextInDaa))}`;
      rows.push({ ...base, amount: st.total, stateText });
    } catch { rows.push({ ...base, amount: null, stateText: '—' }); }
  }
  return rows;
}

/** État des vaults enregistrés : au coffre, retrait en cours (alerte), délai restant. */
async function vaultRows(rpc: RpcClient | null): Promise<StateRow<'vault'>[]> {
  const vaults = wallet && address ? listVaults(address, settings.networkId).filter(isStoredVault) : [];
  const rows: StateRow<'vault'>[] = [];
  for (const v of vaults) {
    const base = { ...v, kind: 'vault' as const, noTotal: v.role === 'recovery' };
    if (!rpc) { rows.push({ ...base, amount: null, stateText: 'Hors ligne' }); continue; }
    try {
      const st = await vaultState(rpc, v);
      const total = st.vaulted.total + st.unvaulting.total;
      let stateText: string;
      let alert = false;
      if (st.unvaulting.total > 0n) {
        alert = true;
        stateText = st.unvaulting.remainingDaa > 0
          ? `Retrait en cours · finalisable dans ${durationText(daaToMs(st.unvaulting.remainingDaa))}`
          : 'Retrait en cours · délai écoulé';
      } else stateText = total > 0n ? 'Au coffre' : 'Vide';
      rows.push({ ...base, amount: total, stateText, alert });
    } catch { rows.push({ ...base, amount: null, stateText: '—' }); }
  }
  return rows;
}

/** Relit l'état des time-locks enregistrés (fonds sur chaque adresse de contrat, heure du réseau). */
let locksSeq = 0;
async function refreshLocks() {
  const seq = ++locksSeq;
  const locks = wallet && address ? listLocks(address, settings.networkId).filter(isStoredLock) : [];
  const fmt = { unit: unitFor(settings.networkId), format: (v: bigint) => formatKas(v), when: relative, now: Date.now() };
  const hasVaults = wallet && address && (listVaults(address, settings.networkId).length > 0 || listLimits(address, settings.networkId).length > 0
    || listWhitelists(address, settings.networkId).length > 0 || listDeadmen(address, settings.networkId).length > 0);
  if ((!locks.length && !hasVaults) || !connection.isReady) {
    const vrows = hasVaults ? [...await vaultRows(null), ...await limitRows(null), ...await whitelistRows(null), ...await deadmanRows(null)] : [];
    if (seq !== locksSeq) return;
    shell.setLocks([...vrows, ...locks.map((l) => ({ ...l, amount: null, open: false }))], fmt);
    return;
  }
  try {
    // isReady (vérifié ci-dessus) implique le client ; sinon la TypeError est absorbée par le catch, comme avant.
    const rpc = rpcFor(connection, 'getBlockDagInfo');
    const now = await networkTime(rpc);
    const vrows = await vaultRows(rpc);
    const lrows = await limitRows(rpc);
    const wrows = await whitelistRows(rpc);
    const drows = await deadmanRows(rpc);
    const { entries } = locks.length ? await rpc.getUtxosByAddresses(locks.map((l) => l.address)) : { entries: [] };
    const by = new Map<string, bigint>();
    for (const e of entries) {
      const a = e.address?.toString?.() ?? String(e.address);
      by.set(a, (by.get(a) ?? 0n) + BigInt(e.amount));
    }
    if (seq !== locksSeq) return;
    const rows = locks
      .map((l) => ({ ...l, amount: by.get(l.address) ?? 0n, open: now > l.unlockAt }))
      .sort((a, b) => Number(a.amount === 0n) - Number(b.amount === 0n) || a.unlockAt - b.unlockAt);
    const vsorted = [...vrows, ...drows].sort((a, b) => Number(b.alert === true) - Number(a.alert === true) || Number(a.amount === 0n) - Number(b.amount === 0n));
    shell.setLocks([...vsorted, ...lrows, ...wrows, ...rows], { ...fmt, now });
  } catch { /* état réseau indisponible : on réessaiera au prochain rafraîchissement */ }
}
setInterval(refreshLocks, 30_000);
connection.addEventListener('ready', () => refreshLocks());

const menu = createMenu(shell.settingsHost, {
  onShow: () => shell.showView('settings'),
  // Le registre des time-locks (données publiques) est conservé : après réimport de la phrase,
  // les contrats en cours réapparaissent.
  onOpenNetwork: () => networkScreen.open(),
  onOpenWallets: () => walletsScreen.open(),
  // Supprime le wallet actif ; le suivant de la liste (s'il y en a) devient actif.
  onDeleteWallet: () => { if (!wallet) return; clearAddressBook(wallet); deleteWallet(wallet.id); wallet = loadWallet(); enterWallet(); },
  onToggleIndexer: (enabled) => {
    settings.historyIndexer = enabled;
    saveSettings(settings);
    menu.setIndexer(enabled, indexerHost(settings.networkId));
    configureHistory();
  },
});
menu.mountNode(find(document, '#node-summary', HTMLElement));

let walletSeq = 0;
// Arrivée sur un autre wallet (changement, création, import, suppression) : on repart de l'accueil.
function enterWallet(): Promise<void> {
  shell.showView('home');
  return refreshWallet();
}

async function refreshWallet(): Promise<void> {
  const seq = ++walletSeq;
  // Changement de wallet ou de réseau : l'ancien carnet ne doit plus rien déclencher, ni rester affiché.
  book?.removeEventListener('change', onBookChange);
  book = null;
  address = null;
  lastSompi = null;
  shell.setWallet(wallet, null);
  // Le solde du wallet précédent ne doit pas rester sous le nom du nouveau.
  if (wallet) shell.setBalance({ status: BalanceStatus.LOADING, byAddress: new Map() }, settings.networkId);
  const next = wallet ? await new AddressBook(wallet, settings.networkId).init() : null;
  if (seq !== walletSeq) return; // un autre changement a eu lieu entre-temps
  book = next;
  discovered = null;
  address = book ? book.cache.receive[0] : null;
  if (book) book.addEventListener('change', onBookChange);
  shell.setWallet(wallet, book ? book.currentReceive : null);
  menu.setWallet(wallet, listWallets().length);
  await onBookChange();
  if (seq === walletSeq) shell.walletReady();
  refreshLocks();
  if (connection.isReady) discover();
}

async function onBookChange(e?: Event): Promise<void> {
  // Appelé par le carnet (AddressBookEvent) ou directement, sans événement.
  const rotatedFrom = e instanceof AddressBookEvent ? e.detail?.rotatedFrom : undefined;
  if (book && rotatedFrom != null) receive.rotated(book.currentReceive, rotatedFrom);
  if (book) shell.setReceive(book.currentReceive);
  configureHistory();
  updateAddressSummary();
  addressesScreen.refresh();
  await balance.setAddresses(book ? book.trackedAddresses() : []);
}

function configureHistory(): void {
  history.configure({
    networkId: settings.networkId,
    walletKey: address,
    addresses: book ? book.trackedAddresses() : [],
    useIndexer: settings.historyIndexer,
  });
}

function updateAddressSummary(): void {
  if (!book) return;
  const n = book.tracked().length;
  const funded = balance.fundedAddresses().length;
  shell.setAddressSummary(book.discovering
    ? 'Recherche des adresses utilisées…'
    : `${n} adresse${n > 1 ? 's' : ''} suivie${n > 1 ? 's' : ''} · ${funded} avec des fonds · réception n° ${book.currentReceive.index}`);
}

/** Recherche des adresses utilisées (une fois par wallet et par session, ou à la demande). */
async function discover(): Promise<Awaited<ReturnType<AddressBook['discover']>>> {
  if (!book || !connection.isReady) throw new Error('Aucun nœud connecté.');
  const b = book;
  discovered = b;
  return b.discover({ rpc: connection.rpc, useIndexer: settings.historyIndexer });
}
connection.addEventListener('ready', () => {
  if (book && discovered !== book) discover().catch(() => {});
});

const historyView = mountHistory({
  listEl: find(document, '#tx-list', HTMLElement),
  sourceEl: find(document, '#tx-source', HTMLElement),
  getNetworkId: () => settings.networkId,
  onLoadMore: () => history.loadMore(),
  onRetry: () => history.refresh(),
  onOpenSettings: () => menu.open(),
});
history.addEventListener('change', (e) => { if (e instanceof HistoryEvent) historyView.update(e.detail, { hasWallet: !!wallet }); });

// Le solde a changé (réception, confirmation d'un envoi) : l'historique est relu quand l'indexeur l'a vu.
let lastSompi: bigint | null = null;
balance.addEventListener('change', (e) => {
  if (!(e instanceof BalanceEvent)) return;
  // Des fonds sur une adresse plus récente que la dernière connue (ex. adresse de réception neuve) : on la note.
  if (book && e.detail.status === 'ok') book.markUsed(balance.fundedAddresses());
  updateAddressSummary();
  addressesScreen.refresh();
  refreshLocks();
  const s = e.detail.sompi;
  if (s != null && lastSompi != null && s !== lastSompi) history.refreshSoon();
  if (s != null) lastSompi = s;
  if (s != null && wallet && book && e.detail.status === BalanceStatus.OK) knownBalances.set(balanceKey(wallet.id), s);
});

function connect(): void {
  settings.autoConnect = true;
  saveSettings(settings);
  connection.connect({ networkId: settings.networkId, mode: settings.mode, url: settings.url });
}

// Sans carnet (changement de wallet en cours), une lecture tardive concerne l'ancien wallet : ignorée.
balance.addEventListener('change', (e) => { if (e instanceof BalanceEvent && (book || !wallet)) shell.setBalance(e.detail, settings.networkId); });

// Cours du KAS en dollars (affichage seulement).
const price = new PriceFeed();
price.addEventListener('change', (e) => { if (e instanceof PriceEvent) shell.setPrice(e.detail); });
price.start();

connection.addEventListener('change', (e) => {
  if (!(e instanceof ConnectionEvent)) return;
  shell.update(e.detail);
  nodeScreen.update(e.detail);
});
shell.update(connection.state);
nodeScreen.update(connection.state);
shell.setWallet(wallet, null);
menu.setWallet(wallet, listWallets().length);
menu.setNetwork(networkLabel(settings.networkId));
menu.setIndexer(settings.historyIndexer, indexerHost(settings.networkId));
refreshWallet();

if (settings.autoConnect) connect();

// Pour le débogage en console uniquement (aucune donnée sensible exposée ici).
// Build d'autotest de l'app iOS seulement (GitHub Actions) : absent du site et de l'app distribuée.
if (import.meta.env.VITE_KC_SELFTEST === '1') void import('./selftest.ts').then((m) => m.runSelfTest());

if (import.meta.env.DEV) window.__kc = { connection, balance, history, importFlow, Status, get book() { return book; } };
