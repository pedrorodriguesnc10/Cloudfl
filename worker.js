import { DurableObject } from 'cloudflare:workers';
// PondusApp - estimativa de macros por IA (Cloudflare Worker + Workers AI)
// Não contém chave nenhuma. A IA vem da "binding" chamada AI (configurada no painel).
const MODELS = ['@cf/meta/llama-3.1-8b-instruct', '@cf/meta/llama-3.2-3b-instruct', '@cf/meta/llama-3-8b-instruct']; // tenta em ordem até um funcionar
const HOSTS = ['pondusapp.pages.dev', 'pedrorodriguesnc10.github.io'];   // só aceita pedidos do app (endereço novo + antigo durante a troca)
const SYS = 'Você é um nutricionista. Responda SOMENTE com JSON, sem texto extra, neste formato exato: ' +
  '{"nome":"...","liquido":false,"kcal100":0,"p100":0,"c100":0,"g100":0,"peso_unidade_g":null}. ' +
  'Todos os valores nutricionais são por 100 g (ou por 100 ml se liquido=true), como na tabela nutricional de um rótulo: kcal100 em quilocalorias; p100, c100, g100 = proteína, carboidrato e gordura em gramas. ' +
  'peso_unidade_g = peso em gramas de UMA unidade típica quando o alimento é contado por unidade (bombom, ovo, banana, biscoito, fatia de pão, lata); use null quando não é contado por unidade (arroz, carne, leite). ' +
  'Exemplos de formato: arroz branco cozido -> {"nome":"Arroz branco cozido","liquido":false,"kcal100":130,"p100":2.5,"c100":28,"g100":0.3,"peso_unidade_g":null}; ' +
  'ovo cozido -> {"nome":"Ovo cozido","liquido":false,"kcal100":155,"p100":13,"c100":1.1,"g100":11,"peso_unidade_g":50}; ' +
  'bombom de chocolate -> {"nome":"Bombom de chocolate","liquido":false,"kcal100":540,"p100":6,"c100":58,"g100":31,"peso_unidade_g":12}; ' +
  'leite integral -> {"nome":"Leite integral","liquido":true,"kcal100":61,"p100":3.2,"c100":4.8,"g100":3.3,"peso_unidade_g":null}. ' +
  'Seja realista; se não souber o produto exato, estime pelo tipo de alimento.';

function cors(origin) {
  return { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin', 'Content-Type': 'application/json; charset=utf-8' };
}
function okOrigin(o) {
  try { const h = new URL(o).hostname; return HOSTS.indexOf(h) >= 0; } catch (e) { return false; }
}
function num(v, max) { const n = Number(String(v).replace(',', '.')); return isFinite(n) && n >= 0 && n <= max ? Math.round(n * 10) / 10 : null; }
function parse(txt) {
  let j = null;
  if (txt && typeof txt === 'object') j = txt;
  else { const m = String(txt || '').match(/\{[\s\S]*\}/); if (!m) return null; try { j = JSON.parse(m[0]); } catch (e) { return null; } }
  const k = num(j.kcal100, 950), p = num(j.p100, 100), c = num(j.c100, 100), g = num(j.g100, 100);
  if (k === null || p === null || c === null || g === null) return null;
  const est = 4 * p + 4 * c + 9 * g;                       // conferência: kcal coerente com os macros
  if (k > 20 && Math.abs(est - k) > Math.max(40, 0.35 * k)) return null;
  let w = Number(String(j.peso_unidade_g == null ? '' : j.peso_unidade_g).replace(',', '.'));
  const liquido = j.liquido === true || j.liquido === 'true';
  return build({ nome: (n => n.charAt(0).toUpperCase() + n.slice(1))(String(j.nome || '').trim().slice(0, 80)), k100: k, p100: p, c100: c, g100: g, ml: liquido }, w);
}
function build(base, w) {
  if (!(isFinite(w) && w >= 2 && w <= 600)) w = null;
  const f = w ? w / 100 : 1, r1 = x => Math.round(x * 10) / 10;
  const o = Object.assign({}, base, { ver: 2, peso: w });
  if (w) return Object.assign(o, { un: 'un', kcal: Math.round(base.k100 * f), p: r1(base.p100 * f), c: r1(base.c100 * f), g: r1(base.g100 * f) });
  return Object.assign(o, { un: base.ml ? 'ml' : 'g', kcal: base.k100, p: base.p100, c: base.c100, g: base.g100 });
}
async function unitWeight(env, q) {
  for (const model of MODELS) {
    try {
      const r = await env.AI.run(model, { messages: [
        { role: 'system', content: 'Responda SOMENTE com JSON: {"por_unidade":true,"peso_g":0}. por_unidade=true se esse alimento é normalmente consumido contado em unidades (bombom, ovo, banana, biscoito, fatia de pão, lata, pedaço); peso_g = peso em gramas de UMA unidade típica. Se não é contado por unidade, por_unidade=false e peso_g=0. Exemplos: "bombom de chocolate" -> {"por_unidade":true,"peso_g":12}; "ovo cozido" -> {"por_unidade":true,"peso_g":50}; "arroz cozido" -> {"por_unidade":false,"peso_g":0}.' },
        { role: 'user', content: 'Alimento: ' + q }], max_tokens: 40, temperature: 0.1 });
      const raw = r && (r.response !== undefined ? r.response : r.result);
      const j = raw && typeof raw === 'object' ? raw : JSON.parse(String(raw).match(/\{[\s\S]*\}/)[0]);
      if (j.por_unidade === true || j.por_unidade === 'true') { const w = Number(j.peso_g); if (w >= 2 && w <= 600) return w; }
      return null;
    } catch (e) { /* tenta o próximo modelo */ }
  }
  return null;
}

// ===== Aviso de fim de descanso (Web Push sem conteúdo, chaves VAPID geradas e guardadas no próprio Durable Object) =====
const PUSH_HOSTS = ['web.push.apple.com', 'fcm.googleapis.com', 'updates.push.services.mozilla.com'];
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uStr = s => b64u(new TextEncoder().encode(s));
function okEndpoint(ep) {
  try { const u = new URL(ep); return u.protocol === 'https:' && PUSH_HOSTS.some(h => u.hostname === h || u.hostname.endsWith('.' + h) || u.hostname.endsWith('.notify.windows.com')); } catch (e) { return false; }
}
async function hashHex(s) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join(''); }
export class Push extends DurableObject {
  async keys() {
    let k = await this.ctx.storage.get('vapid');
    if (!k) {
      const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      k = { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)) };
      await this.ctx.storage.put('vapid', k);
    }
    return k;
  }
  async schedule(ep, at) { await this.ctx.storage.put('ep', ep); await this.ctx.storage.setAlarm(at); return true; }
  async cancel() { await this.ctx.storage.deleteAlarm(); return true; }
  async alarm() { const ep = await this.ctx.storage.get('ep'); if (ep) await this.send(ep); }
  async send(ep) {
    const k = await this.env.PUSH.get(this.env.PUSH.idFromName('vapid-keys')).keys();
    const key = await crypto.subtle.importKey('jwk', k.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const head = b64uStr(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const body = b64uStr(JSON.stringify({ aud: new URL(ep).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://pondusapp.pages.dev' }));
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(head + '.' + body));
    const r = await fetch(ep, { method: 'POST', headers: { TTL: '60', Urgency: 'high', Authorization: 'vapid t=' + head + '.' + body + '.' + b64u(sig) + ', k=' + k.pub } });
    const txt = r.status >= 300 ? (await r.text()).slice(0, 160) : '';
    await this.ctx.storage.put('last', { at: Date.now(), status: r.status, txt });
    if (r.status === 404 || r.status === 410) await this.ctx.storage.delete('ep');
    return { status: r.status, txt };
  }
  async last() { return (await this.ctx.storage.get('last')) || null; }
}
async function pushRoute(req, env, path, origin) {
  const h = cors(origin);
  if (path === '/push/key') { const k = await env.PUSH.get(env.PUSH.idFromName('vapid-keys')).keys(); return new Response(JSON.stringify({ key: k.pub }), { headers: h }); }
  let j = {}; try { j = JSON.parse(await req.text()); } catch (e) {}
  const ep = String(j.ep || ''); if (!okEndpoint(ep)) return new Response('{"erro":"endpoint"}', { status: 400, headers: h });
  const stub = env.PUSH.get(env.PUSH.idFromName(await hashHex(ep)));
  if (path === '/push/cancel') { await stub.cancel(); return new Response('{"ok":true}', { headers: h }); }
  if (path === '/push/test') { const r = await stub.send(ep); return new Response(JSON.stringify(r), { headers: h }); }
  if (path === '/push/last') { return new Response(JSON.stringify(await stub.last()), { headers: h }); }
  const at = Number(j.at), now = Date.now();
  if (!(at > now - 5000 && at < now + 15 * 60000)) return new Response('{"erro":"hora"}', { status: 400, headers: h });
  await stub.schedule(ep, Math.max(at, now + 1000)); return new Response('{"ok":true}', { headers: h });
}
export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(okOrigin(origin) ? origin : 'null') });
    const path = new URL(req.url).pathname;
    if (path.startsWith('/push/')) { if (!okOrigin(origin)) return new Response('{"erro":"nao_permitido"}', { status: 403, headers: cors('null') }); try { return await pushRoute(req, env, path, origin); } catch (e) { return new Response(JSON.stringify({ erro: 'push', detalhe: String(e && e.message || e).slice(0, 140) }), { status: 500, headers: cors(origin) }); } }
    if (req.method === 'GET' && okOrigin(origin)) {
      const uq = (new URL(req.url).searchParams.get('usda') || '').trim().slice(0, 80);
      if (!env.USDA_KEY || uq.length < 2) return new Response('{"res":[]}', { headers: cors(origin) });
      try {
        const en = await env.AI.run(MODELS[0], { messages: [{ role: 'system', content: 'Traduza o nome do alimento para inglês (termo curto, como no banco USDA). Responda só com o termo.' }, { role: 'user', content: uq }], max_tokens: 20, temperature: 0 });
        const term = String((en && (en.response || en.result)) || uq).replace(/[^\w ,'-]/g, ' ').trim().slice(0, 60) || uq;
        const r = await fetch('https://api.nal.usda.gov/fdc/v1/foods/search?api_key=' + env.USDA_KEY + '&pageSize=10&dataType=Foundation,SR%20Legacy&query=' + encodeURIComponent(term));
        const j = await r.json(), res = [];
        for (const f of (j.foods || [])) {
          const g = {}; for (const n of (f.foodNutrients || [])) g[n.nutrientNumber] = n.value;
          const k = g['208'] != null ? g['208'] : g['957'];
          if (k == null) continue;
          res.push({ name: f.description, k: Math.round(k), p: Math.round((g['203'] || 0) * 10) / 10, c: Math.round((g['205'] || 0) * 10) / 10, g: Math.round((g['204'] || 0) * 10) / 10, serv: 0 });
        }
        return new Response(JSON.stringify({ res }), { headers: cors(origin) });
      } catch (e) { return new Response('{"res":[]}', { headers: cors(origin) }); }
    }
    if (req.method !== 'POST' || !okOrigin(origin)) return new Response('{"erro":"nao_permitido"}', { status: 403, headers: cors('null') });
    let q = ''; try { q = String((await req.json()).q || '').trim().slice(0, 120); } catch (e) {}
    if (q.length < 2) return new Response('{"erro":"consulta_vazia"}', { status: 400, headers: cors(origin) });
    let lastErr = '', lastRaw = '';
    for (const model of MODELS) {
      try {
        const r = await env.AI.run(model, { messages: [{ role: 'system', content: SYS }, { role: 'user', content: 'Alimento: ' + q }], max_tokens: 120, temperature: 0.1 });
        const raw = r && (r.response !== undefined ? r.response : r.result);
        let out = parse(raw);
        if (out && !out.peso && !out.ml) { const w = await unitWeight(env, q); if (w) out = build(out, w); }
        if (out) return new Response(JSON.stringify(out), { headers: cors(origin) });
        lastRaw = typeof raw === 'string' ? raw : JSON.stringify(raw);
        lastErr = 'resposta_invalida';
      } catch (e) { lastErr = String((e && e.message) || e).slice(0, 140); }
    }
    return new Response(JSON.stringify({ erro: lastErr === 'resposta_invalida' ? 'resposta_invalida' : 'ia_indisponivel', detalhe: lastErr, bruto: String(lastRaw).slice(0, 120) }), { status: 502, headers: cors(origin) });
  }
};
