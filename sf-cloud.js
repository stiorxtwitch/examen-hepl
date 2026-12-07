/* StudyFlow · garde d'accès + synchronisation cloud. Chargé en dernier dans app.html.
   1) pas de session => retour à l'accueil  2) charge les données Supabase  3) lance l'app  4) sauvegarde auto */
(async function () {
  const KEY = 'studyflow_v2', LAST = 'sf_uid', show = () => (document.body.style.visibility = 'visible');
  try {
    await SF.init();
    const ses = await SF.session();
    if (!ses) return location.replace('/');
    const uid = ses.user.id, uname = ses.user.user_metadata?.username || 'compte';

    // PDF : le cache local des fichiers déjà envoyés sur Google Drive est effacé en cas de changement de compte / déconnexion
    // (les PDF pas encore envoyés restent, pour ne rien perdre). La liste est reconstruite depuis Drive à la connexion.
    const purgePdfCache = () => new Promise(done => {
      try {
        const r = indexedDB.open('mes_cours_pdf', 1);
        r.onupgradeneeded = () => r.transaction.abort(); // base inexistante : rien à purger
        r.onerror = r.onblocked = () => done();
        r.onsuccess = () => {
          const d = r.result;
          try {
            const t = d.transaction('files', 'readwrite');
            t.objectStore('files').openCursor().onsuccess = e => { const c = e.target.result; if (c) { if (c.value.did) c.delete(); c.continue(); } };
            t.oncomplete = t.onerror = t.onabort = () => { d.close(); done(); };
          } catch (e) { d.close(); done(); }
        };
      } catch (e) { done(); }
    });

    // Cache local d'un autre compte => on le purge. Premier passage sur cet appareil => on garde (migration).
    const prev = localStorage.getItem(LAST);
    if (prev && prev !== uid) { localStorage.removeItem(KEY); localStorage.removeItem('mes_cours_v1'); await purgePdfCache(); }
    localStorage.setItem(LAST, uid);

    // Google Drive : crée le dossier du compte (StudyFlow/<compte>) dès la première connexion sur cet appareil
    const DF = 'sf_drive_' + uid;
    if (!localStorage.getItem(DF)) {
      fetch('/api/drive?a=ensure', { headers: { Authorization: 'Bearer ' + ses.access_token } })
        .then(r => { if (r.ok) localStorage.setItem(DF, '1'); }).catch(() => {});
    }

    const push = async () => {
      const v = localStorage.getItem(KEY); if (!v) return true;
      const { error } = await SF.sb.from('user_data').upsert({ user_id: uid, data: JSON.parse(v) });
      const b = document.getElementById('sf-st'); if (b) b.textContent = error ? '⚠️' : '☁️';
      if (error) console.error(error);
      return !error;
    };

    const { data, error } = await SF.sb.from('user_data').select('data').eq('user_id', uid).maybeSingle();
    if (error) throw error;
    if (data && data.data && data.data.courses) localStorage.setItem(KEY, JSON.stringify(data.data));
    else if (localStorage.getItem(KEY)) await push(); // première connexion : envoie les données locales existantes

    // Sauvegarde auto : intercepte l'écriture de l'app, envoi groupé (max. toutes les 4 s, même pendant un Pomodoro)
    let t = 0; const orig = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      orig.call(this, k, v);
      if (this === localStorage && k === KEY && !t) t = setTimeout(() => { t = 0; push(); }, 4000);
    };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') push(); });

    // Bouton de déconnexion + statut dans l'en-tête
    const bar = document.querySelector('header .ml-auto');
    bar.insertAdjacentHTML('afterbegin', `<span class="hidden sm:inline-flex items-center gap-1 text-xs text-zinc-500 px-2" title="Synchronisé"><span id="sf-st">☁️</span> ${uname.replace(/[<>&"]/g, '')}</span><button class="btn" id="sf-out" title="Se déconnecter">🚪 <span class="hidden sm:inline">Déconnexion</span></button>`);
    document.getElementById('sf-out').onclick = async () => {
      if (!(await push()) && !confirm('Synchronisation impossible : des modifications risquent d\'être perdues. Se déconnecter quand même ?')) return;
      await purgePdfCache();
      await SF.logout();
      [KEY, 'mes_cours_v1', LAST].forEach(k => localStorage.removeItem(k)); // appareil partagé : on ne laisse rien en cache
      location.replace('/');
    };
    SF.sb.auth.onAuthStateChange(ev => { if (ev === 'SIGNED_OUT') location.replace('/'); });

    // Lance enfin le code de l'application
    const s = document.createElement('script'); s.text = document.getElementById('mainjs').textContent; document.body.appendChild(s);
    show();
  } catch (e) {
    console.error(e); document.body.innerHTML = '<p style="padding:2rem;font-family:sans-serif">Connexion au serveur impossible. <a href="/" style="text-decoration:underline">Retour à l\'accueil</a></p>'; show();
  }
})();
