import './styles.css';
import { NodeConnection, NETWORKS, Status } from './node/connection.ts';
import { renderShell } from './ui/shell.js';
import { createNodeScreen } from './ui/node-screen.js';
import { createWalletFlow } from './ui/create-wallet.js';
import { createImportFlow } from './ui/import-wallet.js';
import { createReceiveScreen } from './ui/receive.js';
import { createMenu } from './ui/menu.js';
import { initTheme } from './ui/theme.js';
import { createSendScreen } from './ui/send.js';
import { loadSettings, saveSettings } from './settings.ts';
import { loadWallet, deleteWallet, listWallets, setActiveWallet } from './wallet/wallet.js';
import { createWalletsScreen } from './ui/wallets.js';
import { AddressBook, clearAddressBook } from './wallet/addresses.ts';
import { createAddressesScreen } from './ui/addresses.js';
import { createTimeLockUI, relative } from './ui/timelock.js';
import { listLocks, listVaults, listLimits, listWhitelists, listDeadmen } from './covenants/registry.js';
import { createDeadmanUI, deadmanStatusText } from './ui/deadman.js';
import { deadmanState } from './covenants/deadman.js';
import { createWhitelistUI } from './ui/whitelist.js';
import { whitelistState } from './covenants/whitelist.js';
import { createLimitUI, periodText } from './ui/limit.js';
import { limitState } from './covenants/limit.js';
import { createVaultUI, durationText } from './ui/vault.js';
import { vaultState, daaToMs } from './covenants/vault.js';
import { networkTime } from './covenants/timelock.js';
import { formatKas, unitFor } from './wallet/balance.ts';
import { BalanceTracker } from './wallet/balance.ts';
import { PriceFeed } from './wallet/price.js';
import { HistoryService } from './history/history.js';
import { recordSend } from './history/local.js';
import { indexerHost } from './history/indexer.ts';
import { mountHistory } from './ui/history.js';

initTheme();
const app = document.getElementById('app');
const settings = loadSettings();
const connection = new NodeConnection();
connection.state.networkId = settings.networkId;
const balance = new BalanceTracker(connection);
const history = new HistoryService();

let wallet = loadWallet();
let address = null;   // adresse de réception n° 0 : identifiant stable du wallet
let book = null;      // carnet d'adresses HD du wallet sur le réseau courant
let discovered = null; // carnet pour lequel la découverte a déjà été faite sur cette session

const shell = renderShell(app, {
  onOpenNode: () => nodeScreen.open(),
  onConnect: () => connect(),
  onCreateWallet: () => walletFlow.open(),
  onOpenWallets: () => walletsScreen.open(),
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
    const v = listLimits(address, settings.networkId).find((x) => x.address === addr);
    if (v) limitUI.openDetail(v);
  },
  onNewWhitelist: () => {
    if (!book) return;
    if (!connection.isReady) { nodeScreen.open(); return; }
    whitelistUI.openCreate();
  },
  onOpenWhitelist: (addr) => {
    const v = listWhitelists(address, settings.networkId).find((x) => x.address === addr);
    if (v) whitelistUI.openDetail(v);
  },
  onNewDeadman: () => {
    if (!book) return;
    if (!connection.isReady) { nodeScreen.open(); return; }
    deadmanUI.openCreate();
  },
  onOpenDeadman: (addr) => {
    const v = listDeadmen(address, settings.networkId).find((x) => x.address === addr);
    if (v) deadmanUI.openDetail(v);
  },
  onOpenVault: (addr) => {
    const v = listVaults(address, settings.networkId).find((x) => x.address === addr);
    if (v) vaultUI.openDetail(v);
  },
  onOpenLock: (addr) => {
    const lock = listLocks(address, settings.networkId).find((l) => l.address === addr);
    if (lock) timeLockUI.openDetail(lock);
  },
  onOpenAddresses: () => { if (book) addressesScreen.open({ book, balance, networkId: settings.networkId }); },
  onSend: () => {
    if (!book) return;
    if (!connection.isReady) { nodeScreen.open(); return; }
    sendScreen.open({ book, networkId: settings.networkId, balance: balance.state.sompi });
  },
  onRefreshBalance: () => balance.refresh(),
});

const nodeScreen = createNodeScreen(document.body, {
  settings,
  networks: NETWORKS,
  onConnect: (cfg) => {
    const networkChanged = cfg.networkId !== settings.networkId;
    Object.assign(settings, cfg);
    connect();
    if (networkChanged) refreshWallet();
  },
  onDisconnect: () => {
    settings.autoConnect = false;
    saveSettings(settings);
    connection.disconnect();
  },
  onPing: () => connection.ping(),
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

const newAddress = () => book.newReceiveAddress();
const receive = createReceiveScreen(document.body, { onNewAddress: newAddress });
const addressesScreen = createAddressesScreen(document.body, {
  onNewAddress: newAddress,
  onDiscover: () => discover(),
});

const sendScreen = createSendScreen(document.body, {
  connection,
  onSent: async (res, plan) => {
    if (res.finalTxId) {
      recordSend({ networkId: plan.networkId, from: address, to: plan.to, amount: plan.received, fee: plan.fees, txid: res.finalTxId });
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
      recordSend({ networkId: plan.networkId, from: address, to: plan.to, amount: plan.received, fee: plan.fees, txid: sent.finalTxId });
    }
    if (sent?.usedChange && book && plan.change.address === book.changeAddress.address) await book.commitChange();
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
      recordSend({ networkId: plan.networkId, from: address, to: plan.to, amount: plan.received, fee: plan.fees, txid: sent.finalTxId });
    }
    if (sent?.usedChange && book && plan.change.address === book.changeAddress.address) await book.commitChange();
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
      recordSend({ networkId: plan.networkId, from: address, to: plan.to, amount: plan.received, fee: plan.fees, txid: sent.finalTxId });
    }
    if (sent?.usedChange && book && plan.change.address === book.changeAddress.address) await book.commitChange();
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
      recordSend({ networkId: plan.networkId, from: address, to: plan.to, amount: plan.received, fee: plan.fees, txid: sent.finalTxId });
    }
    if (sent?.usedChange && book && plan.change.address === book.changeAddress.address) await book.commitChange();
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
      recordSend({ networkId: plan.networkId, from: address, to: plan.to, amount: plan.received, fee: plan.fees, txid: sent.finalTxId });
    }
    if (sent?.usedChange && book && plan.change.address === book.changeAddress.address) await book.commitChange();
    if (sent || deadmanOp) { balance.refresh(); history.refreshSoon(4000); }
    refreshLocks();
    setTimeout(refreshLocks, 4000);
  },
});

/** État des dead man switches : échéance (alerte si proche ou dépassée pour le propriétaire, si réclamable pour le bénéficiaire). */
async function deadmanRows(rpc) {
  const list = wallet && address ? listDeadmen(address, settings.networkId) : [];
  const rows = [];
  for (const v of list) {
    const base = { ...v, kind: 'deadman', noTotal: v.role === 'heir' };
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
async function whitelistRows(rpc) {
  const list = wallet && address ? listWhitelists(address, settings.networkId) : [];
  const rows = [];
  for (const v of list) {
    const base = { ...v, kind: 'whitelist', noTotal: v.role === 'recovery' };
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
async function limitRows(rpc) {
  const limits = wallet && address ? listLimits(address, settings.networkId) : [];
  const rows = [];
  for (const v of limits) {
    const base = { ...v, kind: 'limit', noTotal: v.role === 'recovery' };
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
async function vaultRows(rpc) {
  const vaults = wallet && address ? listVaults(address, settings.networkId) : [];
  const rows = [];
  for (const v of vaults) {
    const base = { ...v, kind: 'vault', noTotal: v.role === 'recovery' };
    if (!rpc) { rows.push({ ...base, amount: null, stateText: 'Hors ligne' }); continue; }
    try {
      const st = await vaultState(rpc, v);
      const total = st.vaulted.total + st.unvaulting.total;
      let stateText;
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
  const locks = wallet && address ? listLocks(address, settings.networkId) : [];
  const fmt = { unit: unitFor(settings.networkId), format: (v) => formatKas(v), when: relative, now: Date.now() };
  const hasVaults = wallet && address && (listVaults(address, settings.networkId).length > 0 || listLimits(address, settings.networkId).length > 0
    || listWhitelists(address, settings.networkId).length > 0 || listDeadmen(address, settings.networkId).length > 0);
  if ((!locks.length && !hasVaults) || !connection.isReady) {
    const vrows = hasVaults ? [...await vaultRows(null), ...await limitRows(null), ...await whitelistRows(null), ...await deadmanRows(null)] : [];
    if (seq !== locksSeq) return;
    shell.setLocks([...vrows, ...locks.map((l) => ({ ...l, amount: null, open: false }))], fmt);
    return;
  }
  try {
    const rpc = connection.rpc;
    const now = await networkTime(rpc);
    const vrows = await vaultRows(rpc);
    const lrows = await limitRows(rpc);
    const wrows = await whitelistRows(rpc);
    const drows = await deadmanRows(rpc);
    const { entries } = locks.length ? await rpc.getUtxosByAddresses(locks.map((l) => l.address)) : { entries: [] };
    const by = new Map();
    for (const e of entries) {
      const a = e.address?.toString?.() ?? String(e.address);
      by.set(a, (by.get(a) ?? 0n) + BigInt(e.amount));
    }
    if (seq !== locksSeq) return;
    const rows = locks
      .map((l) => ({ ...l, amount: by.get(l.address) ?? 0n, open: now > l.unlockAt }))
      .sort((a, b) => (a.amount === 0n) - (b.amount === 0n) || a.unlockAt - b.unlockAt);
    const vsorted = [...vrows, ...drows].sort((a, b) => (b.alert === true) - (a.alert === true) || (a.amount === 0n) - (b.amount === 0n));
    shell.setLocks([...vsorted, ...lrows, ...wrows, ...rows], { ...fmt, now });
  } catch { /* état réseau indisponible : on réessaiera au prochain rafraîchissement */ }
}
setInterval(refreshLocks, 30_000);
connection.addEventListener('ready', () => refreshLocks());

const menu = createMenu(shell.settingsHost, {
  onShow: () => shell.showView('settings'),
  // Le registre des time-locks (données publiques) est conservé : après réimport de la phrase,
  // les contrats en cours réapparaissent.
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
menu.mountNode(document.getElementById('node-summary'));

let walletSeq = 0;
// Arrivée sur un autre wallet (changement, création, import, suppression) : on repart de l'accueil.
function enterWallet() {
  shell.showView('home');
  return refreshWallet();
}

async function refreshWallet() {
  const seq = ++walletSeq;
  // Changement de wallet ou de réseau : l'ancien carnet ne doit plus rien déclencher, ni rester affiché.
  book?.removeEventListener('change', onBookChange);
  book = null;
  address = null;
  lastSompi = null;
  shell.setWallet(wallet, null);
  const next = wallet ? await new AddressBook(wallet, settings.networkId).init() : null;
  if (seq !== walletSeq) return; // un autre changement a eu lieu entre-temps
  book = next;
  discovered = null;
  address = book ? book.cache.receive[0] : null;
  if (book) book.addEventListener('change', onBookChange);
  shell.setWallet(wallet, book ? book.currentReceive : null);
  menu.setWallet(wallet, listWallets().length);
  await onBookChange();
  refreshLocks();
  if (connection.isReady) discover();
}

async function onBookChange(e) {
  const rotatedFrom = e?.detail?.rotatedFrom;
  if (book && rotatedFrom != null) receive.rotated(book.currentReceive, rotatedFrom);
  if (book) shell.setReceive(book.currentReceive);
  configureHistory();
  updateAddressSummary();
  addressesScreen.refresh();
  await balance.setAddresses(book ? book.trackedAddresses() : []);
}

function configureHistory() {
  history.configure({
    networkId: settings.networkId,
    walletKey: address,
    addresses: book ? book.trackedAddresses() : [],
    useIndexer: settings.historyIndexer,
  });
}

function updateAddressSummary() {
  if (!book) return;
  const n = book.tracked().length;
  const funded = balance.fundedAddresses().length;
  shell.setAddressSummary(book.discovering
    ? 'Recherche des adresses utilisées…'
    : `${n} adresse${n > 1 ? 's' : ''} suivie${n > 1 ? 's' : ''} · ${funded} avec des fonds · réception n° ${book.currentReceive.index}`);
}

/** Recherche des adresses utilisées (une fois par wallet et par session, ou à la demande). */
async function discover() {
  if (!book || !connection.isReady) throw new Error('Aucun nœud connecté.');
  const b = book;
  discovered = b;
  return b.discover({ rpc: connection.rpc, useIndexer: settings.historyIndexer });
}
connection.addEventListener('ready', () => {
  if (book && discovered !== book) discover().catch(() => {});
});

const historyView = mountHistory({
  listEl: document.getElementById('tx-list'),
  sourceEl: document.getElementById('tx-source'),
  getNetworkId: () => settings.networkId,
  onLoadMore: () => history.loadMore(),
  onRetry: () => history.refresh(),
  onOpenSettings: () => menu.open(),
});
history.addEventListener('change', (e) => historyView.update(e.detail, { hasWallet: !!wallet }));

// Le solde a changé (réception, confirmation d'un envoi) : l'historique est relu quand l'indexeur l'a vu.
let lastSompi = null;
balance.addEventListener('change', (e) => {
  // Des fonds sur une adresse plus récente que la dernière connue (ex. adresse de réception neuve) : on la note.
  if (book && e.detail.status === 'ok') book.markUsed(balance.fundedAddresses());
  updateAddressSummary();
  addressesScreen.refresh();
  refreshLocks();
  const s = e.detail.sompi;
  if (s != null && lastSompi != null && s !== lastSompi) history.refreshSoon();
  if (s != null) lastSompi = s;
});

function connect() {
  settings.autoConnect = true;
  saveSettings(settings);
  connection.connect({ networkId: settings.networkId, mode: settings.mode, url: settings.url });
}

balance.addEventListener('change', (e) => shell.setBalance(e.detail, settings.networkId));

// Cours du KAS en dollars (affichage seulement).
const price = new PriceFeed();
price.addEventListener('change', (e) => shell.setPrice(e.detail));
price.start();

connection.addEventListener('change', (e) => {
  shell.update(e.detail);
  nodeScreen.update(e.detail);
});
shell.update(connection.state);
nodeScreen.update(connection.state);
shell.setWallet(wallet, null);
menu.setWallet(wallet, listWallets().length);
menu.setIndexer(settings.historyIndexer, indexerHost(settings.networkId));
refreshWallet();

if (settings.autoConnect) connect();

// Pour le débogage en console uniquement (aucune donnée sensible exposée ici).
if (import.meta.env.DEV) window.__kc = { connection, balance, history, importFlow, Status, get book() { return book; } };
