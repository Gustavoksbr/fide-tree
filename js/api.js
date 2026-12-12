// Acesso ao proxy do chess-results, à API FIDE do Lichess e ao cache (IndexedDB).

const LS_PROXY = "fidetree.proxy";

export function getProxyBase() {
  try {
    return localStorage.getItem(LS_PROXY) || "";
  } catch {
    return "";
  }
}
export function setProxyBase(v) {
  try {
    if (v) localStorage.setItem(LS_PROXY, v.replace(/\/+$/, ""));
    else localStorage.removeItem(LS_PROXY);
  } catch {}
}

async function api(path, { fresh = false, signal } = {}) {
  const base = getProxyBase();
  const url = `${base}${path}${fresh ? (path.includes("?") ? "&" : "?") + "fresh=1" : ""}`;
  const res = await fetch(url, { signal });
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`Proxy respondeu algo inesperado (HTTP ${res.status}). Confira a URL do proxy.`);
  }
  if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export const ping = () => api("/api/ping");
const qs = (params) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (Array.isArray(v)) v.filter(Boolean).forEach((x) => q.append(k, x));
    else if (v) q.set(k, v);
  }
  return q.toString();
};
export const getTournaments = (params, o) => api(`/api/tournaments?${qs(typeof params === "object" ? params : { fideId: params })}`, o);
export const getCard = (params, o) => api(`/api/card?${qs(params)}`, o);
export const getGame = (id, o) => api(`/api/game?id=${encodeURIComponent(id)}`, o);
export const getGames = (params, o) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  return api(`/api/games?${q}`, o);
};
export const getLichessTours = (params, o) => api(`/api/lichess/tours?${qs(params)}`, o);
export const getLichessTourGames = (params, o) => api(`/api/lichess/tourgames?${qs(params)}`, o);
export const fetchPgnUrl = (url, o) => api(`/api/fetchpgn?${qs({ url })}`, o);
export const getTournamentInfo = (tnr, o) => api(`/api/tinfo?tnr=${encodeURIComponent(tnr)}`, o);

/** Dados públicos do jogador (lista FIDE) – a API do Lichess tem CORS liberado. */
export async function getFidePlayer(fideId) {
  const res = await fetch(`https://lichess.org/api/fide/player/${encodeURIComponent(fideId)}`, {
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Lichess FIDE: HTTP ${res.status}`);
  return res.json();
}

/** Busca jogadores na lista FIDE por nome (API do Lichess, com CORS). */
export async function searchFidePlayers(q, signal) {
  const res = await fetch(`https://lichess.org/api/fide/player?q=${encodeURIComponent(q)}`, {
    headers: { Accept: "application/json" },
    signal,
  });
  if (!res.ok) throw new Error(`Lichess FIDE: HTTP ${res.status}`);
  return res.json();
}

/* --------------------------------------------------------------- IndexedDB */
let dbp = null;
function db() {
  if (!dbp)
    dbp = new Promise((resolve, reject) => {
      const r = indexedDB.open("fidetree", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  return dbp;
}
export async function idbGet(key) {
  try {
    const d = await db();
    return await new Promise((res, rej) => {
      const t = d.transaction("kv").objectStore("kv").get(key);
      t.onsuccess = () => res(t.result);
      t.onerror = () => rej(t.error);
    });
  } catch {
    return undefined;
  }
}
export async function idbSet(key, val) {
  try {
    const d = await db();
    await new Promise((res, rej) => {
      const t = d.transaction("kv", "readwrite");
      t.objectStore("kv").put(val, key);
      t.oncomplete = () => res();
      t.onerror = () => rej(t.error);
    });
  } catch {}
}
export async function idbDelete(key) {
  try {
    const d = await db();
    await new Promise((res, rej) => {
      const t = d.transaction("kv", "readwrite");
      t.objectStore("kv").delete(key);
      t.oncomplete = () => res();
      t.onerror = () => rej(t.error);
    });
  } catch {}
}

/* ---------------------------------------------- índice de jogadores salvos */
// As partidas ficam no IndexedDB (podem passar de vários MB); o localStorage guarda só o índice leve.
const LS_PLAYERS = "fidetree.players";
export function getSavedPlayers() {
  try {
    return JSON.parse(localStorage.getItem(LS_PLAYERS) || "{}");
  } catch {
    return {};
  }
}
export function setSavedPlayer(id, info) {
  const all = getSavedPlayers();
  if (info) all[id] = { ...(all[id] || {}), ...info };
  else delete all[id];
  try {
    localStorage.setItem(LS_PLAYERS, JSON.stringify(all));
  } catch {}
  return all;
}

export async function idbClear() {
  try {
    const d = await db();
    await new Promise((res) => {
      const t = d.transaction("kv", "readwrite");
      t.objectStore("kv").clear();
      t.oncomplete = () => res();
    });
  } catch {}
}
