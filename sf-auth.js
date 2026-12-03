/* StudyFlow · couche d'authentification (nom d'utilisateur + mot de passe via Supabase Auth) */
(function () {
  const RM = 'sf_rm'; // '1' = rester connecté (localStorage) · '0' = session seulement (sessionStorage)
  const store = {
    _s() { return localStorage.getItem(RM) === '0' ? sessionStorage : localStorage; },
    getItem(k) { return this._s().getItem(k); },
    setItem(k, v) { this._s().setItem(k, v); },
    removeItem(k) { localStorage.removeItem(k); sessionStorage.removeItem(k); }
  };
  const email = u => u.trim().toLowerCase() + '@studyflow.local'; // email technique, jamais envoyé
  window.SF = {
    USER_RE: /^[a-z0-9_.-]{3,24}$/,
    async init() {
      const c = await (await fetch('/api/config')).json();
      if (!c.url || !c.key) throw new Error('Variables Supabase manquantes sur Vercel');
      this.sb = supabase.createClient(c.url, c.key, { auth: { storage: store, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });
      return this.sb;
    },
    async session() { return (await this.sb.auth.getSession()).data.session; },
    login(u, p, remember) {
      localStorage.setItem(RM, remember ? '1' : '0');
      return this.sb.auth.signInWithPassword({ email: email(u), password: p });
    },
    signup(u, p, remember) {
      localStorage.setItem(RM, remember ? '1' : '0');
      return this.sb.auth.signUp({ email: email(u), password: p, options: { data: { username: u.trim().toLowerCase() } } });
    },
    logout() { return this.sb.auth.signOut(); }
  };
})();
