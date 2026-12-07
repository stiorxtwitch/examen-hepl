// StudyFlow · stockage des PDF sur Google Drive (Vercel Serverless Function)
//
// Arborescence créée dans TON Drive :
//   StudyFlow/<nom-du-compte>/<cours>-<q>-b<bloc>/fichier.pdf     ex. StudyFlow/marie/anglais-q1-b2/synthese.pdf
//
// Variables d'environnement Vercel (en plus de SUPABASE_URL / SUPABASE_ANON_KEY) :
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN   (voir LIRE-MOI.txt)
//   DRIVE_QUOTA_MB (optionnel, défaut 300) : espace max par compte
//
// Sécurité : chaque appel doit porter le jeton de session Supabase de l'utilisateur ; le serveur le vérifie,
// et ne touche qu'aux fichiers marqués avec l'identifiant de CET utilisateur (appProperties.uid).
// Le jeton Google ne quitte jamais le serveur.

const https = require('https');

const API = 'https://www.googleapis.com/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const MAX_FILE = 60 * 1024 * 1024;                                   // 60 Mo par PDF
const QUOTA = (parseInt(process.env.DRIVE_QUOTA_MB, 10) || 300) * 1024 * 1024;
const CHUNK = 3.5 * 1024 * 1024;                                     // les réponses Vercel sont limitées à ~4,5 Mo

let tokenCache = { value: '', exp: 0 };

async function googleToken() {
  if (tokenCache.value && Date.now() < tokenCache.exp - 60000) return tokenCache.value;
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN) throw httpErr(503, 'drive_not_configured');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token'
    })
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) { console.error('Google token error', j); throw httpErr(503, 'drive_auth_failed'); }
  tokenCache = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return tokenCache.value;
}

function httpErr(status, code) { const e = new Error(code); e.status = status; e.code = code; return e; }

// Appel à l'API Drive avec le jeton du propriétaire
async function g(path, opts = {}) {
  const t = await googleToken();
  const r = await fetch(path.startsWith('http') ? path : API + path, {
    ...opts, headers: { Authorization: 'Bearer ' + t, ...(opts.headers || {}) }
  });
  return r;
}
async function gj(path, opts) {
  const r = await g(path, opts);
  if (!r.ok) { console.error('Drive error', r.status, await r.text().catch(() => '')); throw httpErr(502, 'drive_error'); }
  return r.json();
}

// Vérifie le jeton Supabase et renvoie { uid, username }
async function authUser(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) throw httpErr(401, 'unauthorized');
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_ANON_KEY;
  if (!url || !key) throw httpErr(503, 'supabase_not_configured');
  const r = await fetch(url.replace(/\/$/, '') + '/auth/v1/user', { headers: { apikey: key, Authorization: h } });
  if (!r.ok) throw httpErr(401, 'unauthorized');
  const u = await r.json();
  const name = String(u.user_metadata?.username || '').toLowerCase();
  const username = /^[a-z0-9_.-]{3,24}$/.test(name) ? name : 'compte-' + String(u.id).slice(0, 8);
  return { uid: u.id, username };
}

const esc = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const slug = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'cours';

// Cherche un dossier (créé par l'app) ou le crée
async function ensureFolder(name, parent, props) {
  let q = `mimeType='${FOLDER}' and trashed=false and name='${esc(name)}' and '${parent}' in parents`;
  for (const [k, v] of Object.entries(props || {})) q += ` and appProperties has { key='${k}' and value='${esc(v)}' }`;
  const l = await gj(`/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1&spaces=drive`);
  if (l.files && l.files[0]) return l.files[0].id;
  const c = await gj('/files?fields=id', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER, parents: [parent], appProperties: props || {} })
  });
  return c.id;
}
const ensureUserFolder = async user => {
  const root = await ensureFolder('StudyFlow', 'root', { sf: 'root' });
  return ensureFolder(user.username, root, { uid: user.uid });
};

// Tous les PDF de l'utilisateur
async function listFiles(user) {
  const q = `appProperties has { key='uid' and value='${esc(user.uid)}' } and mimeType='application/pdf' and trashed=false`;
  const out = []; let pageToken = '';
  do {
    const j = await gj(`/files?q=${encodeURIComponent(q)}&pageSize=200&fields=nextPageToken,files(id,name,size,createdTime,appProperties)` +
      (pageToken ? '&pageToken=' + pageToken : ''));
    out.push(...(j.files || [])); pageToken = j.nextPageToken || '';
  } while (pageToken);
  return out;
}

// Vérifie qu'un fichier appartient bien à l'utilisateur
async function ownFile(user, id) {
  if (!/^[\w-]{10,80}$/.test(id || '')) throw httpErr(400, 'bad_id');
  const r = await g(`/files/${id}?fields=id,size,trashed,appProperties`);
  if (!r.ok) throw httpErr(404, 'not_found');
  const f = await r.json();
  if (f.trashed || f.appProperties?.uid !== user.uid) throw httpErr(404, 'not_found');
  return f;
}

// Ouvre une session d'envoi « resumable » : le navigateur enverra le PDF directement à Google (pas de limite de 4,5 Mo Vercel).
// L'en-tête Origin est indispensable pour que Google autorise ensuite l'envoi depuis le navigateur (CORS).
function startResumable(token, origin, meta, size) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(meta);
    const rq = https.request('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token, 'Content-Type': 'application/json; charset=UTF-8',
        'Content-Length': Buffer.byteLength(body), 'X-Upload-Content-Type': 'application/pdf',
        'X-Upload-Content-Length': String(size), Origin: origin
      }
    }, res => {
      res.resume();
      res.on('end', () => res.headers.location && res.statusCode < 300 ? resolve(res.headers.location) : reject(httpErr(502, 'drive_error')));
    });
    rq.on('error', () => reject(httpErr(502, 'drive_error')));
    rq.end(body);
  });
}

const readJson = req => new Promise((resolve, reject) => {
  if (req.body && typeof req.body === 'object') return resolve(req.body);
  let s = ''; req.on('data', c => { s += c; if (s.length > 20000) { req.destroy(); reject(httpErr(413, 'too_big')); } });
  req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch (e) { reject(httpErr(400, 'bad_json')); } });
  req.on('error', reject);
});

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const a = (req.query && req.query.a) || new URL(req.url, 'http://x').searchParams.get('a');
  const qs = (k) => (req.query && req.query[k]) || new URL(req.url, 'http://x').searchParams.get(k);
  try {
    const user = await authUser(req);

    // Crée StudyFlow/<compte> (appelé automatiquement à la première connexion)
    if (a === 'ensure') {
      await ensureUserFolder(user);
      return res.status(200).json({ ok: true, folder: user.username });
    }

    if (a === 'list') {
      const files = await listFiles(user);
      return res.status(200).json({
        files: files.map(f => ({
          did: f.id, lid: f.appProperties?.lid || f.id, cid: f.appProperties?.cid || '',
          name: f.name, size: +f.size || 0, added: Date.parse(f.createdTime) || Date.now()
        })),
        used: files.reduce((n, f) => n + (+f.size || 0), 0), quota: QUOTA
      });
    }

    // Prépare l'envoi : crée les dossiers puis renvoie l'adresse d'envoi direct
    if (a === 'init' && req.method === 'POST') {
      const b = await readJson(req);
      const size = +b.size || 0;
      if (!size || size > MAX_FILE) throw httpErr(413, 'file_too_big');
      const q = b.q === 'Q2' ? 'q2' : 'q1', bloc = [1, 2, 3].includes(+b.bloc) ? +b.bloc : 1;
      const used = (await listFiles(user)).reduce((n, f) => n + (+f.size || 0), 0);
      if (used + size > QUOTA) throw httpErr(413, 'quota_exceeded');
      const userFolder = await ensureUserFolder(user);
      const courseFolder = await ensureFolder(`${slug(b.course)}-${q}-b${bloc}`, userFolder, { uid: user.uid, cf: '1' });
      const name = String(b.name || 'synthese.pdf').replace(/[\\/\0]/g, '_').slice(0, 150);
      const uploadUrl = await startResumable(await googleToken(), req.headers.origin || `https://${req.headers.host}`, {
        name, mimeType: 'application/pdf', parents: [courseFolder],
        appProperties: { uid: user.uid, cid: String(b.cid || '').slice(0, 60), lid: String(b.lid || '').slice(0, 60) }
      }, size);
      return res.status(200).json({ uploadUrl });
    }

    // Téléchargement par morceaux (?start=0) : renvoie ≤ 3,5 Mo à la fois
    if (a === 'get') {
      const f = await ownFile(user, qs('id'));
      const total = +f.size || 0, start = Math.max(0, parseInt(qs('start'), 10) || 0);
      if (start >= total) return res.status(416).json({ error: 'range' });
      const end = Math.min(total, start + CHUNK) - 1;
      const r = await g(`/files/${f.id}?alt=media`, { headers: { Range: `bytes=${start}-${end}` } });
      if (!r.ok && r.status !== 206) throw httpErr(502, 'drive_error');
      const buf = Buffer.from(await r.arrayBuffer());
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('X-Total-Size', String(total));
      res.setHeader('X-Chunk-End', String(start + buf.length));
      return res.status(200).end(buf);
    }

    // Suppression : le fichier va dans la corbeille de ton Drive (récupérable 30 jours)
    if (a === 'del' && req.method === 'POST') {
      const b = await readJson(req);
      const f = await ownFile(user, b.did);
      await gj(`/files/${f.id}?fields=id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) });
      return res.status(200).json({ ok: true });
    }

    throw httpErr(400, 'bad_request');
  } catch (e) {
    if (!e.status) console.error(e);
    res.status(e.status || 500).json({ error: e.code || 'server_error' });
  }
};
