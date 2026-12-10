import './styles.css';
import { NodeConnection, NETWORKS, Status } from './node/connection.js';
import { renderShell } from './ui/shell.js';
import { createNodeScreen } from './ui/node-screen.js';
import { createWalletFlow } from './ui/create-wallet.js';
import { createImportFlow } from './ui/import-wallet.js';
import { createReceiveScreen } from './ui/receive.js';
import { createMenu } from './ui/menu.js';
import { createSendScreen } from './ui/send.js';
import { loadSettings, saveSettings } from './settings.js';
import { loadWallet, deleteWallet, receiveAddress } from './wallet/wallet.js';
import { BalanceTracker } from './wallet/balance.js';
import { HistoryService } from './history/history.js';
import { recordSend } from './history/local.js';
import { indexerHost } from './history/indexer.js';
import { mountHistory } from './ui/history.js';

const app = document.getElementById('app');
const settings = loadSettings();
const connection = new NodeConnection();
connection.state.networkId = settings.networkId;
const balance = new BalanceTracker(connection);
const history = new HistoryService();

let wallet = loadWallet();
let address = null;

const shell = renderShell(app, {
  onOpenMenu: () => menu.open(),
  onOpenNode: () => nodeScreen.open(),
  onConnect: () => connect(),
  onCreateWallet: () => walletFlow.open(),
  onImportWallet: () => importFlow.open(),
  onReceive: () => { if (wallet && address) receive.open({ address, networkId: settings.networkId }); },
  onSend: () => {
    if (!wallet || !address) return;
    if (!connection.isReady) { nodeScreen.open(); return; }
    sendScreen.open({ from: address, networkId: settings.networkId, balance: balance.state.sompi });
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
  onCreated: (w) => { wallet = w; refreshWallet(); },
});

const importFlow = createImportFlow(document.body, {
  connection,
  getNetworkId: () => settings.networkId,
  onImported: (w) => { wallet = w; refreshWallet(); },
});

const receive = createReceiveScreen(document.body);

const sendScreen = createSendScreen(document.body, {
  connection,
  onSent: (res, plan) => {
    if (res.finalTxId) {
      recordSend({ networkId: plan.networkId, from: plan.from, to: plan.to, amount: plan.received, fee: plan.fees, txid: res.finalTxId });
    }
    balance.refresh();
    history.refresh();
    history.refreshSoon(4000);
  },
});

const menu = createMenu(document.body, {
  onOpenNode: () => nodeScreen.open(),
  onDeleteWallet: () => { deleteWallet(); wallet = null; refreshWallet(); },
  onToggleIndexer: (enabled) => {
    settings.historyIndexer = enabled;
    saveSettings(settings);
    menu.setIndexer(enabled, indexerHost(settings.networkId));
    configureHistory();
  },
});

async function refreshWallet() {
  address = wallet ? await receiveAddress(wallet, settings.networkId, 0) : null;
  shell.setWallet(wallet, address);
  menu.setWallet(wallet);
  configureHistory();
  await balance.setAddress(address);
}

function configureHistory() {
  history.configure({ networkId: settings.networkId, address, useIndexer: settings.historyIndexer });
}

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

connection.addEventListener('change', (e) => {
  shell.update(e.detail);
  nodeScreen.update(e.detail);
});
shell.update(connection.state);
nodeScreen.update(connection.state);
shell.setWallet(wallet, null);
menu.setWallet(wallet);
menu.setIndexer(settings.historyIndexer, indexerHost(settings.networkId));
refreshWallet();

if (settings.autoConnect) connect();

// Pour le débogage en console uniquement (aucune donnée sensible exposée ici).
if (import.meta.env.DEV) window.__kc = { connection, balance, history, importFlow, Status };
