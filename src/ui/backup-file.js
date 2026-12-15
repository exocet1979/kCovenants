// Actions communes sur un fichier de sauvegarde de covenant (.json, sans aucun secret) :
// enregistrement dans un dossier choisi, et envoi par email (pièce jointe via le partage
// du système quand il existe, sinon fichier enregistré + email pré-rempli à compléter).
const EMAIL_KEY = 'kcovenants.backupEmail';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Bloc HTML : boutons « Enregistrer dans un dossier » / « Envoyer par email » + formulaire email. */
export function backupActionsHtml({ compact = false } = {}) {
  const sm = compact ? ' btn-sm' : '';
  return `
    <div class="backup-actions" data-backup>
      <div class="btn-row wrap">
        <button type="button" class="btn btn-ghost${sm}" data-bk-save>💾 Enregistrer dans un dossier…</button>
        <button type="button" class="btn btn-ghost${sm}" data-bk-mail-toggle>✉️ Envoyer par email…</button>
      </div>
      <form class="backup-mail" data-bk-mail hidden novalidate>
        <label class="field"><span>Adresse email</span>
          <input type="email" name="email" autocomplete="email" inputmode="email" placeholder="vous@exemple.com" required /></label>
        <p class="hint">Le fichier ne contient aucun secret, mais il révèle les adresses et clés publiques du contrat :
          envoyez-le uniquement à vous-même ou à la personne qui détient la clé de récupération.</p>
        <button type="submit" class="btn btn-ghost btn-sm">Envoyer</button>
      </form>
      <p class="hint" data-bk-status role="status" hidden></p>
    </div>`;
}

/**
 * Branche les actions sur `root` (élément contenant backupActionsHtml()).
 * @param {{ json: () => string|Promise<string>, filename: string, label: string }} opts
 * `json` peut être asynchrone (recompilation vérifiée + ABI) : il est lancé dès l'affichage, pour que le contenu
 * soit prêt au moment du clic (Safari n'autorise le partage / l'enregistrement que juste après le geste).
 */
export function bindBackupActions(root, { json: makeJson, filename, label }) {
  const box = root.querySelector('[data-backup]');
  if (!box) return;
  let ready = null;
  const pending = Promise.resolve().then(makeJson).then((t) => { ready = t; return t; });
  pending.catch(() => { /* l'erreur est affichée au clic */ });
  const json = async () => ready ?? pending;
  const status = box.querySelector('[data-bk-status]');
  const form = box.querySelector('[data-bk-mail]');
  const say = (msg, err = false) => {
    status.hidden = !msg;
    status.textContent = msg || '';
    status.classList.toggle('err', err);
  };
  try { form.email.value = localStorage.getItem(EMAIL_KEY) || ''; } catch { /* stockage indisponible */ }

  box.querySelector('[data-bk-save]').addEventListener('click', async () => {
    try {
      const how = await saveToFolder(ready ?? await json(), filename);
      say(how === 'picker' ? `Enregistrée : ${filename}`
        : how === 'share' ? `Si vous avez choisi « Enregistrer dans Fichiers », la sauvegarde ${filename} est dans le dossier choisi.`
        : `Téléchargée : ${filename} (dossier de téléchargement du navigateur).`);
    } catch (ex) {
      if (ex?.name === 'AbortError') { say(''); return; }
      say(`Échec de l’enregistrement : ${ex?.message || ex}`, true);
    }
  });

  box.querySelector('[data-bk-mail-toggle]').addEventListener('click', () => {
    form.hidden = !form.hidden;
    if (!form.hidden) form.email.focus();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const to = form.email.value.trim();
    if (!EMAIL_RE.test(to)) { form.email.classList.add('invalid'); say('Adresse email invalide.', true); form.email.focus(); return; }
    form.email.classList.remove('invalid');
    try { localStorage.setItem(EMAIL_KEY, to); } catch { /* ignore */ }
    const text = ready ?? await json();
    const subject = `Sauvegarde kCovenants – ${label}`;
    const body = `Sauvegarde kCovenants (${label}) : fichier ${filename}.\n`
      + 'Pour l’importer : kCovenants → « Importer une sauvegarde » → choisir le fichier, ou coller son contenu.\n'
      + 'Ce fichier ne contient aucune clé privée ni phrase secrète.';
    const file = new File([text], filename, { type: 'application/json' });
    // 1) Partage système avec pièce jointe (iPhone, Android, Windows récent) : choisir « Mail ».
    if (navigator.canShare?.({ files: [file] })) {
      try {
        copyText(to); // sans attendre : Safari exige que share() suive directement le geste
        await navigator.share({ files: [file], title: subject, text: `${body}\nDestinataire : ${to}` });
        say(`Feuille de partage ouverte : choisissez votre app Mail. L’adresse ${to} a été copiée, collez-la comme destinataire.`);
        return;
      } catch (ex) {
        if (ex?.name === 'AbortError') { say(''); return; }
        // sinon on retombe sur l'email pré-rempli
      }
    }
    // 2) Repli : le fichier est enregistré, puis l'email est pré-rempli (le joindre à la main).
    try { await saveToFolder(text, filename, { download: true }); } catch { /* le mail reste utile */ }
    const mailBody = `${body}\n\nJoignez le fichier ${filename} qui vient d’être téléchargé.`
      + (text.length < 1500 ? `\n\nContenu de la sauvegarde :\n${text}` : '');
    window.location.href = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(mailBody)}`;
    say(`Email préparé pour ${to} : joignez le fichier ${filename} qui vient d’être téléchargé, puis envoyez.`);
  });
}

/**
 * Enregistre via le sélecteur de dossier quand il existe (Chrome/Edge ordinateur) ; sur iPhone/iPad,
 * via la feuille de partage (« Enregistrer dans Fichiers » → choix du dossier), car Safari et l'app
 * installée sur l'écran d'accueil affichent le JSON au lieu de le télécharger ; sinon téléchargement.
 */
export async function saveToFolder(text, filename, { download = false } = {}) {
  if (!download && isAppleMobile()) {
    const file = new File([text], filename, { type: 'application/json' });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file] }); // doit suivre directement le geste : aucun await avant
      return 'share';
    }
  }
  if (!download && typeof window.showSaveFilePicker === 'function') {
    const handle = await window.showSaveFilePicker({
      id: 'kcovenants-backups',
      suggestedName: filename,
      types: [{ description: 'Sauvegarde kCovenants', accept: { 'application/json': ['.json'] } }],
    });
    const w = await handle.createWritable();
    await w.write(new Blob([text], { type: 'application/json' }));
    await w.close();
    return 'picker';
  }
  // octet-stream : force un vrai téléchargement plutôt qu'un affichage du JSON dans l'onglet.
  const url = URL.createObjectURL(new Blob([text], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return 'download';
}

function isAppleMobile() {
  const ua = navigator.userAgent || '';
  // iPadOS se présente comme un Mac : on le reconnaît à l'écran tactile.
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

function copyText(t) {
  navigator.clipboard?.writeText(t).catch(() => { /* facultatif */ });
}
