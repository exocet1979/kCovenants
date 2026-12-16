// Écran « Adresses » : toutes les adresses suivies du wallet (réception et rendu de monnaie), avec leur solde.
// Uniquement des données publiques (dérivées de la clé publique du compte).
import { escapeHtml } from './status.ts';
import { formatKas, unitFor } from '../wallet/balance.ts';
import { GAP_LIMIT } from '../wallet/addresses.ts';
import type { AddressBook, AddressBranch, AddressEntry } from '../wallet/addresses.ts';
import type { BalanceTracker } from '../wallet/balance.ts';
import { el as find } from './dom.ts';
import type { ElementClass } from './dom.ts';
import { errorMessage } from '../util/json.ts';

/** Données de l'écran : carnet d'adresses, soldes par adresse, réseau. */
export interface AddressesContext {
  book: Pick<AddressBook, 'currentReceive' | 'changeAddress' | 'discovering' | 'canNewReceive' | 'tracked'>;
  balance: Pick<BalanceTracker, 'state'>;
  networkId: string;
}

export interface AddressesScreen {
  open(c: AddressesContext): void;
  refresh(): void;
}

export function createAddressesScreen(root: HTMLElement, { onDiscover, onNewAddress }: {
  /** Dernières adresses utilisées par branche, ou null si une recherche est déjà en cours. */
  onDiscover: () => Promise<Record<AddressBranch, number> | null>;
  onNewAddress: () => Promise<Pick<AddressEntry, 'index'>>;
}): AddressesScreen {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Adresses');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-close aria-label="Retour">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
        </button>
        <h1>Adresses</h1>
        <span class="spacer"></span>
      </header>
      <section class="card prose">
        <p class="muted small">Wallet HD (BIP44) : chaque adresse est dérivée de votre phrase de récupération.
          Le solde affiché est la somme de toutes ces adresses ; un envoi peut utiliser les fonds de plusieurs d’entre elles.
          Le rendu de monnaie va sur une adresse « Rendu » dédiée.</p>
        <div class="btn-row">
          <button class="btn btn-ghost btn-sm" data-new>Nouvelle adresse de réception</button>
          <button class="btn btn-ghost btn-sm" data-discover>Rechercher les adresses utilisées</button>
        </div>
        <small class="muted" data-status></small>
      </section>
      <section class="list-card" data-list></section>
    </div>
  `;
  root.appendChild(el);
  function $(s: string): HTMLElement;
  function $<T extends Element>(s: string, type: ElementClass<T>): T;
  function $(s: string, type: ElementClass<Element> = HTMLElement): Element { return find(el, s, type); }
  let ctx: AddressesContext | null = null; // { book, balance, networkId }

  const close = () => { el.hidden = true; };
  $('[data-close]').addEventListener('click', close);
  el.addEventListener('click', (e) => { if (e.target === el) close(); });

  $('[data-discover]').addEventListener('click', async () => {
    const st = $('[data-status]');
    st.textContent = `Recherche en cours (jusqu’à ${GAP_LIMIT} adresses inutilisées d’affilée)…`;
    try {
      const found = await onDiscover();
      st.textContent = found
        ? `Recherche terminée : dernière adresse utilisée réception n° ${found.receive < 0 ? '—' : found.receive}, rendu n° ${found.change < 0 ? '—' : found.change}.`
        : 'Une recherche est déjà en cours.';
    } catch (ex) {
      st.textContent = `Recherche impossible : ${errorMessage(ex)}`;
    }
    render();
  });
  $('[data-new]').addEventListener('click', async () => {
    const st = $('[data-status]');
    try {
      const e = await onNewAddress();
      st.textContent = `Nouvelle adresse de réception n° ${e.index} créée.`;
    } catch (ex) {
      st.textContent = errorMessage(ex);
    }
    render();
  });

  function render(): void {
    if (!ctx || el.hidden) return;
    const { book, balance, networkId } = ctx;
    const by = balance.state.byAddress ?? new Map();
    const u = unitFor(networkId);
    const cur = book.currentReceive.address;
    const chg = book.changeAddress.address;
    $('[data-discover]', HTMLButtonElement).disabled = book.discovering;
    $('[data-new]', HTMLButtonElement).disabled = !book.canNewReceive;
    const rows = book.tracked().map((e) => {
      const b = by.get(e.address);
      const tags = [
        e.address === cur ? '<span class="pill">réception actuelle</span>' : '',
        e.address === chg ? '<span class="pill pill-muted">prochain rendu</span>' : '',
      ].join('');
      return `
        <div class="addr-row">
          <div class="addr-main">
            <strong>${e.branch === 'receive' ? 'Réception' : 'Rendu'} n° ${e.index}</strong> ${tags}
            <div class="mono small muted" title="${escapeHtml(e.address)}">${escapeHtml(shortAddr(e.address))}</div>
          </div>
          <div class="addr-side">
            <span class="${b !== undefined && b > 0n ? '' : 'muted'}">${b == null ? '—' : `${formatKas(b)} ${u}`}</span>
            <button class="btn btn-ghost btn-sm" data-copy="${escapeHtml(e.address)}">Copier</button>
          </div>
        </div>`;
    });
    $('[data-list]').innerHTML = rows.join('');
    $('[data-list]').querySelectorAll('[data-copy]').forEach((btn) => {
      if (!(btn instanceof HTMLElement)) return;
      btn.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(String(btn.dataset.copy)); btn.textContent = 'Copiée ✓'; } catch { btn.textContent = 'Échec'; }
        setTimeout(() => { btn.textContent = 'Copier'; }, 1500);
      });
    });
  }

  return {
    open(c: AddressesContext) { ctx = c; el.hidden = false; $('[data-status]').textContent = ''; render(); },
    refresh: render,
  };
}

function shortAddr(a: string): string {
  const [p, b] = a.split(':');
  return `${p}:${b.slice(0, 10)}…${b.slice(-8)}`;
}
