// Écran « Recevoir » : affiche l'adresse de réception (publique) courante et permet d'en générer une nouvelle.
import { escapeHtml } from './status.ts';
import { el as find } from './dom.ts';
import { errorMessage } from '../util/json.ts';
import type { AddressEntry } from '../wallet/addresses.ts';

/** Adresse affichée : son numéro et sa forme texte. */
type ShownEntry = Pick<AddressEntry, 'index' | 'address'>;

export interface ReceiveScreen {
  open(args: { entry: ShownEntry; networkId: string }): void;
  rotated(entry: ShownEntry, fromIndex: number): void;
}

export function createReceiveScreen(root: HTMLElement, { onNewAddress }: { onNewAddress: () => Promise<ShownEntry> }): ReceiveScreen {
  const el = document.createElement('div');
  el.className = 'sheet';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Recevoir');
  el.innerHTML = `
    <div class="sheet-panel">
      <header class="sheet-head">
        <button class="icon-btn" data-close aria-label="Retour">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
        </button>
        <h1>Recevoir</h1>
        <span class="spacer"></span>
      </header>
      <section class="card prose receive">
        <p class="muted" data-net></p>
        <div class="address mono" data-address></div>
        <button class="btn btn-primary btn-block" data-copy>Copier l’adresse</button>
        <button class="btn btn-ghost btn-block" data-new>Nouvelle adresse</button>
        <small class="field-error" data-new-err hidden></small>
        <p class="inline-warn" data-rotated hidden role="status"></p>
        <p class="hint">Dès qu’une adresse reçoit des fonds, le wallet en affiche automatiquement une neuve : vos paiements
          ne sont pas reliés entre eux. Les anciennes adresses restent valides et comptent dans le solde.</p>
        <p class="hint" data-warn></p>
      </section>
    </div>
  `;
  root.appendChild(el);
  const $ = (s: string): HTMLElement => find(el, s, HTMLElement);
  let address = '';
  let networkId = '';

  const close = () => { el.hidden = true; };
  $('[data-close]').addEventListener('click', close);
  el.addEventListener('click', (e) => { if (e.target === el) close(); });
  const copyBtn = $('[data-copy]');
  copyBtn.addEventListener('click', async () => {
    const btn = copyBtn; // e.currentTarget
    try {
      await navigator.clipboard.writeText(address);
      btn.textContent = 'Adresse copiée ✓';
    } catch {
      btn.textContent = 'Copie impossible : sélectionnez l’adresse';
    }
    setTimeout(() => { btn.textContent = 'Copier l’adresse'; }, 2000);
  });
  $('[data-new]').addEventListener('click', async () => {
    const err = $('[data-new-err]');
    err.hidden = true;
    try {
      const e = await onNewAddress();
      show(e);
    } catch (ex) {
      err.hidden = false;
      err.textContent = errorMessage(ex);
    }
  });

  function show(entry: ShownEntry): void {
    if (entry.address !== address) $('[data-address]').classList.remove('fresh');
    address = entry.address;
    $('[data-net]').textContent = `Adresse de réception n° ${entry.index} · ${networkId}`;
    $('[data-address]').innerHTML = escapeHtml(address);
  }

  return {
    open({ entry, networkId: net }) {
      networkId = net;
      show(entry);
      $('[data-new-err]').hidden = true;
      $('[data-rotated]').hidden = true;
      $('[data-warn]').textContent = net.startsWith('testnet')
        ? 'Réseau de test : n’envoyez que des KAS de test (TKAS) à cette adresse.'
        : 'Vérifiez toujours l’adresse complète avant de la communiquer.';
      el.hidden = false;
    },
    /** Rotation automatique pendant que l'écran est ouvert : affiche la nouvelle adresse et le signale. */
    rotated(entry, fromIndex) {
      if (el.hidden || entry.address === address) return;
      show(entry);
      const note = $('[data-rotated]');
      note.textContent = `Fonds reçus sur l’adresse n° ${fromIndex}. Voici une adresse neuve pour votre prochain paiement (l’ancienne reste valide).`;
      note.hidden = false;
      const box = $('[data-address]');
      box.classList.add('fresh');
    },
  };
}
