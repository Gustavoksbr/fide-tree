#!/usr/bin/env node
/**
 * Servidor local: serve o site E o proxy do chess-results na mesma porta.
 *
 *   node proxy/server.mjs           -> http://localhost:8787
 *   PORT=3000 node proxy/server.mjs
 *
 * Requer Node 18+ (usa fetch nativo). Sem dependências.
 */
import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "./worker.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT || 8787);
const env = {
  CR_BASE: process.env.CR_BASE || undefined,
  LICHESS_BASE: process.env.LICHESS_BASE || undefined,
  ALLOW_PRIVATE_URLS: process.env.ALLOW_PRIVATE_URLS || undefined,
  LICHESS_MAX_GAMES: process.env.LICHESS_MAX_GAMES || 300, // Node não tem o limite de subrequisições do Worker
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".pgn": "application/x-chess-pgn",
};

// Cache em memória + fila sequencial (gentil com o chess-results)
const cache = new Map();
const TTL = 1000 * 60 * 60 * 6;
let queue = Promise.resolve();
const GAP_MS = 600;
function enqueue(fn) {
  const run = queue.then(fn, fn);
  queue = run.then(
    () => new Promise((r) => setTimeout(r, GAP_MS)),
    () => new Promise((r) => setTimeout(r, GAP_MS))
  );
  return run;
}

async function handleApi(req, res, url) {
  const fresh = url.searchParams.has("fresh");
  url.searchParams.delete("fresh");
  const key = url.pathname + "?" + url.searchParams.toString();
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.t < TTL) {
    res.writeHead(hit.status, hit.headers);
    return res.end(hit.body);
  }
  const request = new Request(`http://localhost${url.pathname}${url.search}`, { method: req.method });
  const response = await enqueue(() => worker.fetch(request, env, null));
  const body = Buffer.from(await response.arrayBuffer());
  const headers = Object.fromEntries(response.headers.entries());
  if (response.status === 200) cache.set(key, { t: Date.now(), status: 200, headers, body });
  res.writeHead(response.status, headers);
  res.end(body);
}

async function handleStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.resolve(ROOT, "." + rel);
  if (!file.startsWith(ROOT) || file.includes(`${path.sep}proxy${path.sep}`)) {
    res.writeHead(403);
    return res.end("forbidden");
  }
  try {
    const st = await stat(file);
    if (!st.isFile()) throw new Error("not file");
    const data = await readFile(file);
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("404");
  }
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    try {
      if (url.pathname.startsWith("/api/")) await handleApi(req, res, url);
      else await handleStatic(req, res, url);
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(e && e.message) }));
    }
  })
  .listen(PORT, () => {
    console.log(`FIDE Tree rodando em http://localhost:${PORT}`);
    if (env.CR_BASE) console.log(`(usando CR_BASE=${env.CR_BASE})`);
  });
