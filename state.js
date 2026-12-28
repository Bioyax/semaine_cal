/**
 * Fonction Cloudflare Pages : /api/state
 *
 * Garde les données de « Ma semaine » dans un espace KV de Cloudflare, pour les retrouver
 * sur tous tes appareils (iPhone, ordinateur…). Chaque appareil envoie le même « code de
 * synchro » dans l'en-tête X-Sync-Key ; le code n'est jamais stocké : seule son empreinte
 * (SHA-256) sert de clé. Sans le bon code, impossible de lire ni d'écrire les données.
 *
 * Même format et mêmes règles que serveur.py : une entrée par clé, la plus récente (`u`) gagne.
 * Liaison à créer dans le projet Pages : variable KV « SUIVI » (voir LISEZMOI.txt).
 *
 *   GET /api/state   → l'état enregistré (vide si rien)
 *   PUT /api/state   → fusionne l'état reçu avec celui qui est enregistré, renvoie le résultat
 */

const WEEK_START = Date.UTC(2026, 11, 28);   // lundi 28 décembre 2026 (comme CONFIG dans index.html)
const WEEK_DAYS = new Set(Array.from({ length: 7 }, (_, i) => new Date(WEEK_START + i * 86400000).toISOString().slice(0, 10)));
const SESSION_IDS = ['A', 'B', 'C', 'D', 'FOOT'];
const MAX_NAME_LENGTH = 24;
const MAX_BODY_BYTES = 64 * 1024;
const TTL_SECONDS = 60 * 24 * 3600;           // les données s'effacent seules 60 jours après la dernière modification
const CODE_RE = /^[a-z0-9-]{8,64}$/;
const TASK_KEY = 'message';
const MAPS = ['names', 'days', 'vals', 'tasks', 'settings'];

// Doit rester identique à METRICS / SUBJECTS de index.html et à VALUE_LIMITS de serveur.py.
const LIMITS = {
  coran: { max: 604, goalMax: 604 },
  abasa: { max: 42, goalMax: 42 },
  istighfar: { max: 9999, goalMax: 5000 },
  pas: { max: 100000, goalMax: 100000 },
  kcal: { max: 10000, goalMax: 10000 },
  eco: { max: 1440, goalMax: 3000 },
  signal: { max: 1440, goalMax: 3000 },
  voltaire: { max: 1440, goalMax: 3000 },
};

const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
const roundHalfUp = (n) => Math.floor(n + 0.5);
const isDay = (s) => typeof s === 'string' && WEEK_DAYS.has(s);
const asDict = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const hasKey = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const stamp = (u) => (isNum(u) ? Math.trunc(u) : 0);
const cleanName = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME_LENGTH);

const emptyState = () => ({ v: 3, names: {}, days: {}, vals: {}, tasks: {}, settings: {} });

function cleanState(raw) {
  const out = emptyState();
  const src = asDict(raw);

  for (const [day, entry] of Object.entries(asDict(src.days))) {
    if (!isDay(day) || !entry || typeof entry !== 'object') continue;
    const list = Array.isArray(entry.c) ? entry.c : [];
    out.days[day] = { c: SESSION_IDS.filter((id) => list.includes(id)), u: stamp(entry.u) };
  }
  for (const [key, entry] of Object.entries(asDict(src.vals))) {
    const [metric, day] = key.split('|');
    if (!hasKey(LIMITS, metric) || !isDay(day) || !entry || typeof entry !== 'object') continue;
    const v = isNum(entry.v) ? clamp(roundHalfUp(entry.v), 0, LIMITS[metric].max) : null;
    out.vals[`${metric}|${day}`] = { v, u: stamp(entry.u) };
  }
  const task = asDict(src.tasks)[TASK_KEY];
  if (task && typeof task === 'object') out.tasks[TASK_KEY] = { d: isDay(task.d) ? task.d : null, u: stamp(task.u) };
  for (const [key, entry] of Object.entries(asDict(src.settings))) {
    if (!hasKey(LIMITS, key) || !entry || typeof entry !== 'object' || !isNum(entry.n)) continue;
    out.settings[key] = { n: clamp(roundHalfUp(entry.n), 1, LIMITS[key].goalMax), u: stamp(entry.u) };
  }
  const names = asDict(src.names);
  for (const id of SESSION_IDS) {
    const entry = names[id];
    if (entry && typeof entry.n === 'string') out.names[id] = { n: cleanName(entry.n), u: stamp(entry.u) };
  }
  return out;
}

function mergeEntries(a, b) {
  const out = { ...a };
  for (const [key, entry] of Object.entries(b)) if (!hasKey(out, key) || entry.u > out[key].u) out[key] = entry;
  return out;
}

const mergeStates = (a, b) => ({ v: 3, ...Object.fromEntries(MAPS.map((name) => [name, mergeEntries(a[name], b[name])])) });

/** Écriture identique d'un état à l'autre (clés triées) : sert à ne pas réécrire dans le KV pour rien. */
function canonical(state) {
  const sorted = (m) => Object.fromEntries(Object.keys(m).sort().map((k) => [k, m[k]]));
  return JSON.stringify({ v: 3, ...Object.fromEntries(MAPS.map((name) => [name, sorted(state[name])])) });
}

async function storageKey(code) {
  const bytes = new TextEncoder().encode(`semaine-28dec:${code}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return `s1:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

const reply = (status, body, extra = {}) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Store': 'cloud',   // permet à la page de savoir qu'elle parle à cette fonction
    ...extra,
  },
});

/** Le plan gratuit limite les écritures à 1 par seconde sur une même clé : on retente une fois après une pause. */
async function putWithRetry(kv, key, value) {
  const options = { expirationTtl: TTL_SECONDS };
  try {
    await kv.put(key, value, options);
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await kv.put(key, value, options);
  }
}

async function readStored(kv, key) {
  try {
    return cleanState(await kv.get(key, 'json'));
  } catch {
    return emptyState();
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const kv = env && env.SUIVI;
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') {
    return reply(503, { error: 'kv', cloud: true });   // liaison KV « SUIVI » pas encore créée
  }
  if (request.method !== 'GET' && request.method !== 'PUT') {
    return reply(405, { error: 'method' }, { Allow: 'GET, PUT' });
  }

  const code = (request.headers.get('X-Sync-Key') || '').trim().toLowerCase();
  if (!CODE_RE.test(code)) return reply(401, { error: 'key', cloud: true });
  const key = await storageKey(code);

  if (request.method === 'GET') return reply(200, await readStored(kv, key));

  // PUT
  if (!(request.headers.get('Content-Type') || '').includes('application/json')) return reply(415, { error: 'type' });
  const announced = Number(request.headers.get('Content-Length') || 0);
  if (announced > MAX_BODY_BYTES) return reply(413, { error: 'size' });
  const body = await request.text();
  if (body.length === 0) return reply(400, { error: 'empty' });
  if (body.length > MAX_BODY_BYTES) return reply(413, { error: 'size' });
  let incoming;
  try {
    incoming = cleanState(JSON.parse(body));
  } catch {
    return reply(400, { error: 'json' });
  }

  const stored = await readStored(kv, key);
  const merged = mergeStates(stored, incoming);
  if (canonical(merged) !== canonical(stored)) {
    try {
      await putWithRetry(kv, key, canonical(merged));
    } catch {
      return reply(503, { error: 'busy', cloud: true });   // la page réessaiera toute seule
    }
  }
  return reply(200, merged);
}
