// Lemon Social: site estático + API de aprovação de conteúdo.
// Rotas:
//   GET  /api/aprova/:cliente/:mes             estado salvo (cliente retoma de onde parou)
//   PUT  /api/aprova/:cliente/:mes             salva o estado {state}
//   POST /api/aprova/:cliente/:mes/finalizar   marca como finalizado
//   GET  /api/painel/:cliente                  (senha) todas as aprovações do cliente
//   POST /api/painel/:cliente/:mes/reabrir     (senha) libera de novo para o cliente
//   POST /api/painel/:cliente/:mes/zerar       (senha) apaga todas as respostas do mês
//   GET  /api/datas/:cliente/:mes              datas de publicação definidas pela equipe
//   PUT  /api/painel/:cliente/:mes/data        (senha) {id, date} define ou limpa a data de um post
//   POST /api/hit                              contador público das páginas de links (lmon.cc)
//   GET|PUT /api/painel/:cliente/producao      (senha) datas de gravação e prazos de produção
//   GET  /api/painel/:cliente/acessos?dias=N   (senha) acessos e cliques por dia
//   /api/av/... e /api/painel/:cliente/(avaliacoes|clientes|av-config|garcons)  ver src/avaliacoes.js
//   GET  /a/:token                             página de avaliação do cliente (serve /avaliar/)

import { avaliacoesApi, painelAvaliacoes } from './avaliacoes.js';

const SLUG = /^[a-z0-9-]{1,40}$/;
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function authorized(request, env) {
  const senha = request.headers.get('x-senha') || '';
  return senha && (await sha256(senha)) === env.PAINEL_SENHA_SHA256;
}

function cleanState(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [id, v] of Object.entries(input).slice(0, 200)) {
    if (!/^[0-9a-z]{1,6}$/i.test(id) || !v || typeof v !== 'object') continue;
    const s = {};
    if (v.status === 'a' || v.status === 'w') s.status = v.status;
    if (typeof v.type === 'string') s.type = v.type.slice(0, 60);
    if (typeof v.note === 'string') s.note = v.note.slice(0, 100000);
    if (typeof v.at === 'string') s.at = v.at.slice(0, 40);
    out[id] = s;
  }
  return out;
}

// Data no fuso de Brasília, formato AAAA-MM-DD
const diaBR = (d = new Date()) => new Date(d.getTime() - 3 * 3600e3).toISOString().slice(0, 10);
const TIPOS = new Set(['view', 'cardapio', 'click', 'fotos']);
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };

async function hit(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'POST') return json({ error: 'método' }, 405);
  const body = await request.json().catch(() => null) || JSON.parse(await request.text().catch(() => '{}') || '{}');
  const c = String(body.c || ''), t = String(body.t || ''), l = String(body.l || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
  if (!SLUG.test(c) || !TIPOS.has(t)) return new Response(null, { status: 204, headers: CORS });
  const ua = request.headers.get('user-agent') || '';
  if (/bot|crawl|spider|preview|facebookexternalhit|whatsapp/i.test(ua)) return new Response(null, { status: 204, headers: CORS });
  await env.ACESSOS.prepare(
    `INSERT INTO acessos (dia, cliente, tipo, rotulo, total, unicos) VALUES (?1, ?2, ?3, ?4, 1, ?5)
     ON CONFLICT (dia, cliente, tipo, rotulo) DO UPDATE SET total = total + 1, unicos = unicos + ?5`
  ).bind(diaBR(), c, t, t === 'click' ? l : '', body.u ? 1 : 0).run();
  return new Response(null, { status: 204, headers: CORS });
}

async function api(request, env, parts) {
  const method = request.method;
  const key = (c, m) => `aprova:${c}:${m}`;

  if (parts[0] === 'aprova' && SLUG.test(parts[1] || '') && SLUG.test(parts[2] || '')) {
    const k = key(parts[1], parts[2]);
    const rec = (await env.APROVA.get(k, 'json')) || { state: {} };
    if (parts.length === 3 && method === 'GET') return json(rec);
    if (parts.length === 3 && method === 'PUT') {
      if (rec.finalizedAt) return json({ error: 'finalizado', ...rec }, 409);
      const body = await request.json().catch(() => null);
      if (!body) return json({ error: 'corpo inválido' }, 400);
      const next = { ...rec, state: cleanState(body.state), updatedAt: new Date().toISOString() };
      if (!next.startedAt) next.startedAt = next.updatedAt;
      await env.APROVA.put(k, JSON.stringify(next));
      return json(next);
    }
    if (parts.length === 4 && parts[3] === 'nota' && method === 'POST') {
      // observação de ajuste: aceita mesmo depois de finalizado
      const body = await request.json().catch(() => null);
      const id = String(body && body.id || '');
      if (!/^[0-9a-z]{1,6}$/i.test(id)) return json({ error: 'id inválido' }, 400);
      const note = String(body.note || '').slice(0, 4000);
      const state = { ...(rec.state || {}) };
      const cur = { ...(state[id] || {}) };
      cur.note = note; cur.at = new Date().toISOString();
      if (!cur.status && note.trim()) cur.status = 'w';
      state[id] = cur;
      const next = { ...rec, state, updatedAt: cur.at };
      await env.APROVA.put(k, JSON.stringify(next));
      return json(next);
    }
    if (parts.length === 4 && parts[3] === 'finalizar' && method === 'POST') {
      if (rec.finalizedAt) return json(rec);
      const body = await request.json().catch(() => ({}));
      const now = new Date().toISOString();
      const next = { ...rec, state: body.state ? cleanState(body.state) : rec.state, updatedAt: now, finalizedAt: now };
      await env.APROVA.put(k, JSON.stringify(next));
      return json(next);
    }
  }

  if (parts[0] === 'datas' && SLUG.test(parts[1] || '') && SLUG.test(parts[2] || '') && parts.length === 3 && method === 'GET') {
    return json({ dates: (await env.APROVA.get(`datas:${parts[1]}:${parts[2]}`, 'json')) || {} });
  }

  if (parts[0] === 'painel' && SLUG.test(parts[1] || '')) {
    if (!(await authorized(request, env))) return json({ error: 'senha incorreta' }, 401);
    if (['avaliacoes', 'clientes', 'av-config', 'garcons'].includes(parts[2])) {
      const r = await painelAvaliacoes(request, env, parts[1], parts.slice(2));
      if (r) return r;
    }
    if (parts.length === 3 && parts[2] === 'acessos' && method === 'GET') {
      const dias = Math.min(Math.max(parseInt(new URL(request.url).searchParams.get('dias') || '30', 10) || 30, 1), 3650);
      const desde = diaBR(new Date(Date.now() - (dias - 1) * 864e5));
      const { results } = await env.ACESSOS.prepare(
        'SELECT dia, tipo, rotulo, total, unicos FROM acessos WHERE cliente = ?1 AND dia >= ?2 ORDER BY dia'
      ).bind(parts[1], desde).all();
      return json({ cliente: parts[1], desde, hoje: diaBR(), linhas: results });
    }
    if (parts.length === 4 && parts[2] === 'midia' && method === 'PUT' && /^[a-z0-9-]{1,40}\.(jpg|png|webp)$/.test(parts[3])) {
      const ct = request.headers.get('content-type') || 'image/jpeg';
      if (!/^image\/(jpeg|png|webp)$/.test(ct)) return json({ error: 'tipo inválido' }, 400);
      const buf = await request.arrayBuffer();
      if (!buf.byteLength || buf.byteLength > 8e6) return json({ error: 'tamanho inválido' }, 400);
      await env.APROVA.put(`midia:${parts[1]}:${parts[3]}`, buf, { metadata: { ct } });
      return json({ ok: true, url: `/midia/${parts[1]}/${parts[3]}`, bytes: buf.byteLength });
    }
    if (parts.length === 3 && parts[2] === 'producao') {
      const pk = `producao:${parts[1]}`;
      if (method === 'GET') return json((await env.APROVA.get(pk, 'json')) || {});
      if (method === 'PUT') {
        const b = await request.json().catch(() => null);
        if (!b || typeof b !== 'object') return json({ error: 'corpo inválido' }, 400);
        const D = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) ? v : '';
        const N = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 && n <= 60 ? n : d; };
        const out = { gravacao: D(b.gravacao), proxima: D(b.proxima), edicao: N(b.edicao, 5), aprovacao: N(b.aprovacao, 2), folga: N(b.folga, 2), updatedAt: new Date().toISOString() };
        await env.APROVA.put(pk, JSON.stringify(out));
        return json(out);
      }
    }
    if (parts.length === 2 && method === 'GET') {
      const list = await env.APROVA.list({ prefix: `aprova:${parts[1]}:` });
      const meses = {};
      for (const { name } of list.keys) meses[name.split(':')[2]] = await env.APROVA.get(name, 'json');
      return json({ cliente: parts[1], meses });
    }
    if (parts.length === 4 && parts[3] === 'data' && method === 'PUT' && SLUG.test(parts[2] || '')) {
      const body = await request.json().catch(() => null);
      if (!body || !/^[0-9a-z]{1,6}$/i.test(body.id || '')) return json({ error: 'post inválido' }, 400);
      const dk = `datas:${parts[1]}:${parts[2]}`;
      const dates = (await env.APROVA.get(dk, 'json')) || {};
      if (body.date === '' || body.date == null) dates[body.id] = '';
      else if (/^\d{4}-\d{2}-\d{2}$/.test(body.date)) dates[body.id] = body.date;
      else return json({ error: 'data inválida' }, 400);
      await env.APROVA.put(dk, JSON.stringify(dates));
      return json({ dates });
    }
    if (parts.length === 4 && parts[3] === 'zerar' && method === 'POST' && SLUG.test(parts[2] || '')) {
      await env.APROVA.delete(key(parts[1], parts[2]));
      return json({ state: {} });
    }
    if (parts.length === 4 && parts[3] === 'reabrir' && method === 'POST' && SLUG.test(parts[2] || '')) {
      const k = key(parts[1], parts[2]);
      const rec = (await env.APROVA.get(k, 'json')) || { state: {} };
      delete rec.finalizedAt;
      rec.reopenedAt = new Date().toISOString();
      await env.APROVA.put(k, JSON.stringify(rec));
      return json(rec);
    }
  }
  return json({ error: 'não encontrado' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/hit') {
      try { return await hit(request, env); } catch (e) { return new Response(null, { status: 204, headers: CORS }); }
    }
    if (/^\/a\/[A-Za-z0-9]{10}\/?$/.test(url.pathname)) {
      return env.ASSETS.fetch(new Request(new URL('/avaliar/', url), request));
    }
    if (url.pathname.startsWith('/api/av/')) {
      try {
        return await avaliacoesApi(request, env, url.pathname.slice(8).split('/').filter(Boolean));
      } catch (e) {
        return json({ error: 'erro interno' }, 500);
      }
    }
    const mm = url.pathname.match(/^\/midia\/([a-z0-9-]{1,40})\/([a-z0-9-]{1,40}\.(?:jpg|png|webp))$/);
    if (mm && request.method === 'GET') {
      const { value, metadata } = await env.APROVA.getWithMetadata(`midia:${mm[1]}:${mm[2]}`, 'arrayBuffer');
      if (!value) return new Response('não encontrado', { status: 404 });
      return new Response(value, { headers: { 'content-type': (metadata && metadata.ct) || 'image/jpeg', 'cache-control': 'public, max-age=86400' } });
    }
    if (url.pathname.startsWith('/api/')) {
      try {
        return await api(request, env, url.pathname.slice(5).split('/').filter(Boolean));
      } catch (e) {
        return json({ error: 'erro interno' }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
