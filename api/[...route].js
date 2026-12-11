// Vercel Function: expõe o proxy (proxy/worker.js) em /api/*
// Mesma lógica do Cloudflare Worker e do servidor Node local.
import worker from "../proxy/worker.js";

const env = {
  CR_BASE: process.env.CR_BASE,
  LICHESS_BASE: process.env.LICHESS_BASE,
  LICHESS_MAX_GAMES: process.env.LICHESS_MAX_GAMES || 150,
};

async function handle(request) {
  const res = await worker.fetch(request, env, null);
  if (res.status !== 200) return res;
  // cache na CDN da Vercel: respostas do chess-results/Lichess mudam pouco
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", "public, max-age=0, s-maxage=21600, stale-while-revalidate=86400");
  return new Response(res.body, { status: 200, headers });
}

export const GET = handle;
export const OPTIONS = handle;
