import { DurableObject } from 'cloudflare:workers';
// PondusApp - estimativa de macros por IA (Cloudflare Worker + Workers AI)
// Não contém chave nenhuma. A IA vem da "binding" chamada AI (configurada no painel).
const MODELS = ['@cf/meta/llama-3.1-8b-instruct-fast', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/google/gemma-4-26b-a4b-it']; // tenta em ordem até um funcionar (jan/2027: os três seguem ativos; os antigos llama-3.1-8b, 3.2-3b e 3-8b foram aposentados pela Cloudflare em 2026)
// Pedido no formato de cada modelo (o Gemma 4 precisa do raciocínio desligado e aceita JSON garantido)
function aiIn(model, inp, json) { if (model.indexOf('gemma-4') >= 0) { inp.chat_template_kwargs = { enable_thinking: false }; if (json) inp.response_format = { type: 'json_object' }; } return inp; }
const HOSTS = ['pondusapp.pages.dev'];   // só aceita pedidos do app (o endereço antigo no GitHub Pages saiu em jan/2027)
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
  try { const h = new URL(o).hostname; return HOSTS.indexOf(h) >= 0 || /^[a-z0-9-]+\.pondusapp\.pages\.dev$/.test(h); } catch (e) { return false; }   // + versões de teste do próprio projeto (ramo.pondusapp.pages.dev)
}
// ===== Limites de uso por endereço IP (o cabeçalho Origin pode ser falsificado fora do navegador) =====
// [por dia (UTC), por minuto]. Generosos para uma casa ou academia no mesmo IP; cortam scripts que repetem pedidos.
const LIM = { ai: [200, 20], usda: [200, 30], foto: [30, 4], push: [600, 60], cat: [300, 30] };
const ADM_MAX = { hora: 5, dia: 20, todos: 100 };   // erros de chave de admin: por IP por hora, por IP por dia, no total por dia
const dayUTC = t => new Date(t).toISOString().slice(0, 10);
async function limStub(env, req) { const ip = req.headers.get('CF-Connecting-IP') || req.headers.get('X-Forwarded-For') || 'sem-ip'; return env.PUSH.get(env.PUSH.idFromName('lim:' + (await hashHex('pafit:' + ip)))); }
async function allow(env, req, kind) {
  const [perDay, perMin] = LIM[kind];
  try { return await (await limStub(env, req)).hit(kind, dayUTC(Date.now()), perDay, perMin); }
  catch (e) { console.log('limite indisponivel', kind, String(e && e.message || e)); return true; }   // se o contador falhar, o app continua funcionando
}
const tooMany = origin => new Response('{"erro":"limite"}', { status: 429, headers: Object.assign(cors(origin), { 'Retry-After': '60' }) });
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
      const r = await env.AI.run(model, aiIn(model, { messages: [
        { role: 'system', content: 'Responda SOMENTE com JSON: {"por_unidade":true,"peso_g":0}. por_unidade=true se esse alimento é normalmente consumido contado em unidades (bombom, ovo, banana, biscoito, fatia de pão, lata, pedaço); peso_g = peso em gramas de UMA unidade típica. Se não é contado por unidade, por_unidade=false e peso_g=0. Exemplos: "bombom de chocolate" -> {"por_unidade":true,"peso_g":12}; "ovo cozido" -> {"por_unidade":true,"peso_g":50}; "arroz cozido" -> {"por_unidade":false,"peso_g":0}.' },
        { role: 'user', content: 'Alimento: ' + q }], max_tokens: 40, temperature: 0.1 }, true));
      const raw = aiText(r);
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
function tzOff(tz, t) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000;
}
function nextAt(hm, tz, now = Date.now()) {
  const [h, m] = hm.split(':').map(Number), loc = new Date(now + tzOff(tz, now));
  for (let add = 0; add < 3; add++) { let g = Date.UTC(loc.getUTCFullYear(), loc.getUTCMonth(), loc.getUTCDate() + add, h, m); g -= tzOff(tz, g - tzOff(tz, g)); if (g > now + 60000) return g; }
  return now + 86400000;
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
  async daily(ep, hm, tz) { await this.ctx.storage.put({ ep, hm, tz }); const at = nextAt(hm, tz); await this.ctx.storage.setAlarm(at); return at; }
  async cancel() { await this.ctx.storage.deleteAlarm(); await this.ctx.storage.delete('hm'); return true; }
  async alarm() {
    const ep = await this.ctx.storage.get('ep'), hm = await this.ctx.storage.get('hm');
    if (ep) await this.send(ep, hm ? 3600 : 60);
    if (hm && await this.ctx.storage.get('ep')) await this.ctx.storage.setAlarm(nextAt(hm, (await this.ctx.storage.get('tz')) || 'UTC'));
  }
  async send(ep, ttl = 60) {
    const k = await this.env.PUSH.get(this.env.PUSH.idFromName('vapid-keys')).keys();
    const key = await crypto.subtle.importKey('jwk', k.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const head = b64uStr(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const body = b64uStr(JSON.stringify({ aud: new URL(ep).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://pondusapp.pages.dev' }));
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(head + '.' + body));
    const r = await fetch(ep, { method: 'POST', headers: { TTL: String(ttl), Urgency: ttl > 60 ? 'normal' : 'high', Authorization: 'vapid t=' + head + '.' + body + '.' + b64u(sig) + ', k=' + k.pub } });
    const txt = r.status >= 300 ? (await r.text()).slice(0, 160) : '';
    await this.ctx.storage.put('last', { at: Date.now(), status: r.status, txt });
    if (r.status === 404 || r.status === 410) await this.ctx.storage.delete('ep');
    return { status: r.status, txt };
  }
  async last() { return (await this.ctx.storage.get('last')) || null; }
  // contador de uso (um objeto por IP, guardado com hash; zera a cada dia UTC)
  async hit(kind, day, perDay, perMin) {
    const min = Math.floor(Date.now() / 60000);
    let s = (await this.ctx.storage.get('lim')) || {};
    if (s.d !== day) s = { d: day };
    const k = s[kind] || (s[kind] = { n: 0, m: min, c: 0 });
    if (k.m !== min) { k.m = min; k.c = 0; }
    if (k.n >= perDay || k.c >= perMin) return false;
    k.n++; k.c++; await this.ctx.storage.put('lim', s); return true;
  }
  // tentativas erradas da chave de admin
  async admState(day, hour) {
    const a = (await this.ctx.storage.get('adm')) || {};
    return { hora: a.h === hour ? a.hn || 0 : 0, dia: a.d === day ? a.dn || 0 : 0 };
  }
  async admFail(day, hour) {
    const a = (await this.ctx.storage.get('adm')) || {};
    if (a.h !== hour) { a.h = hour; a.hn = 0; } if (a.d !== day) { a.d = day; a.dn = 0; }
    a.hn++; a.dn++; await this.ctx.storage.put('adm', a); return a;
  }
  async catGet() { return (await this.ctx.storage.get('cat')) || { v: 0, eq: [], ex: [] }; }
  async catPut(c) { c.v = Date.now(); await this.ctx.storage.put('cat', c); return c.v; }
}
// ===== Catálogo extra (aparelhos e exercícios cadastrados pelo criador para todos os usuários) =====
const CAT_GROUPS = ['maq', 'polia', 'livre', 'banco', 'infra', 'pc'];
const CAT_MUS = ['peito', 'costas', 'ombros', 'trapezio', 'biceps', 'triceps', 'antebraco', 'quadriceps', 'posteriores', 'gluteos', 'panturrilha', 'abdomen'];
const catTxt = (v, n) => String(v == null ? '' : v).replace(/[|'"\\<>\n\r\t]/g, ' ').trim().slice(0, n);
const catId = v => /^c_[a-z0-9_]{2,40}$/.test(String(v)) ? String(v) : '';
function catClean(c) {
  const eq = (Array.isArray(c && c.eq) ? c.eq : []).slice(0, 200).map(e => ({ id: catId(e.id), pt: catTxt(e.pt, 60), en: catTxt(e.en, 60), g: CAT_GROUPS.includes(e.g) ? e.g : 'maq' })).filter(e => e.id && e.pt);
  const ex = (Array.isArray(c && c.ex) ? c.ex : []).slice(0, 500).map(x => ({ id: catId(x.id), pt: catTxt(x.pt, 80), en: catTxt(x.en, 80), m: CAT_MUS.includes(x.m) ? x.m : '', sec: (Array.isArray(x.sec) ? x.sec : []).filter(m => CAT_MUS.includes(m) && m !== x.m).slice(0, 4),
    pat: /^[a-z_]{2,20}$/.test(String(x.pat)) ? x.pat : '', mec: x.mec === 'C' ? 'C' : 'I', eq: (Array.isArray(x.eq) ? x.eq : []).map(q => String(q)).filter(q => /^[a-z0-9_]{2,40}$/.test(q)).slice(0, 4), lv: [1, 2, 3].includes(+x.lv) ? +x.lv : 1, uni: x.uni ? 1 : 0, hid: x.hid ? 1 : 0 })).filter(x => x.id && x.pt && x.m && x.pat && x.eq.length);
  return { eq, ex };
}
async function catRoute(req, env, path, origin) {
  const h = cors(origin), stub = env.PUSH.get(env.PUSH.idFromName('catalog'));
  if (path === '/cat' && req.method === 'GET') { if (!(await allow(env, req, 'cat'))) return tooMany(origin); return new Response(JSON.stringify(await stub.catGet()), { headers: h }); }
  if (path !== '/cat/put' || req.method !== 'POST') return new Response('{"erro":"nao_permitido"}', { status: 403, headers: h });
  if (!env.ADMIN_KEY) return new Response('{"erro":"sem_chave_no_servidor"}', { status: 503, headers: h });
  // limite de tentativas: se o contador não responder, recusa (aqui é melhor falhar fechado)
  const now = Date.now(), day = dayUTC(now), hour = Math.floor(now / 3600000), me = await limStub(env, req), all = env.PUSH.get(env.PUSH.idFromName('adm-todos'));
  const st = await me.admState(day, hour), tot = await all.admState(day, hour);
  if (st.hora >= ADM_MAX.hora || st.dia >= ADM_MAX.dia || tot.dia >= ADM_MAX.todos) return new Response('{"erro":"tentativas"}', { status: 429, headers: Object.assign(h, { 'Retry-After': '3600' }) });
  let j = {}; try { j = JSON.parse(await req.text()); } catch (e) {}
  const a = new TextEncoder().encode(await hashHex(String(j.key || ''))), b = new TextEncoder().encode(await hashHex(env.ADMIN_KEY));
  let diff = a.length ^ b.length; for (let i = 0; i < Math.min(a.length, b.length); i++) diff |= a[i] ^ b[i];
  if (diff) { await me.admFail(day, hour); await all.admFail(day, hour); console.log('chave de admin errada'); return new Response('{"erro":"chave"}', { status: 401, headers: h }); }
  if (j.check) return new Response('{"ok":true}', { headers: h });
  const c = catClean(j.cat), v = await stub.catPut(c);
  return new Response(JSON.stringify({ ok: true, v, n: c.eq.length + c.ex.length }), { headers: h });
}
async function pushRoute(req, env, path, origin) {
  const h = cors(origin);
  if (!(await allow(env, req, 'push'))) return tooMany(origin);
  if (path === '/push/key') { const k = await env.PUSH.get(env.PUSH.idFromName('vapid-keys')).keys(); return new Response(JSON.stringify({ key: k.pub }), { headers: h }); }
  let j = {}; try { j = JSON.parse(await req.text()); } catch (e) {}
  const ep = String(j.ep || ''); if (!okEndpoint(ep)) return new Response('{"erro":"endpoint"}', { status: 400, headers: h });
  if (path === '/push/daily') {
    const ds = env.PUSH.get(env.PUSH.idFromName((await hashHex(ep)) + ':daily'));
    if (!j.on) { await ds.cancel(); return new Response('{"ok":true}', { headers: h }); }
    const hm = String(j.hm || ''), tz = String(j.tz || 'UTC');
    let tzOk = true; try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch (e) { tzOk = false; }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(hm) || !tzOk) return new Response('{"erro":"hora"}', { status: 400, headers: h });
    const at = await ds.daily(ep, hm, tz); return new Response(JSON.stringify({ ok: true, at }), { headers: h });
  }
  const stub = env.PUSH.get(env.PUSH.idFromName(await hashHex(ep)));
  if (path === '/push/cancel') { await stub.cancel(); return new Response('{"ok":true}', { headers: h }); }
  if (path === '/push/test') { const r = await stub.send(ep); return new Response(JSON.stringify(r), { headers: h }); }
  if (path === '/push/last') { return new Response(JSON.stringify(await stub.last()), { headers: h }); }
  const at = Number(j.at), now = Date.now();
  if (!(at > now - 5000 && at < now + 15 * 60000)) return new Response('{"erro":"hora"}', { status: 400, headers: h });
  await stub.schedule(ep, Math.max(at, now + 1000)); return new Response('{"ok":true}', { headers: h });
}
// ===== Foto do prato: IA de visão estima os alimentos e as porções =====
const VMODELS = ['@cf/google/gemma-4-26b-a4b-it', '@cf/meta/llama-4-scout-17b-16e-instruct'];   // modelos com visão ativos na Cloudflare (dez/2026)
const VSYS = 'Você é um nutricionista que analisa fotos de refeições. Seu maior cuidado é NÃO deixar nenhum alimento de fora. ' +
  'Passo 1, inventário: percorra a foto inteira, do centro até as bordas e os cantos, incluindo outras tigelas, pratinhos, copos e pedaços meio escondidos atrás ou embaixo de outros alimentos. ' +
  'Liste cada alimento separado: cada tipo de carne, cada acompanhamento, cada salada, farofa, molho, pão e bebida é um item próprio. Nunca junte alimentos diferentes num item só (ex.: carne de porco e frango frito são dois itens; arroz e feijão são dois itens). ' +
  'Quando houver vários pedaços iguais (2 pedaços de frango, 3 fatias de tomate), conte-os e coloque a contagem no nome, como "Frango frito (2 pedaços)". ' +
  'Passo 2, porções: estime a porção de cada item pelo tamanho aparente (um prato raso tem cerca de 26 cm; uma colher de servir de arroz cozido tem cerca de 45 g; um filé de frango médio tem cerca de 120 g). ' +
  'Para cada item dê a quantidade da porção e os valores DESSA PORÇÃO: kcal, proteína (p), carboidrato (c) e gordura (g) em gramas. ' +
  'un = "g" para comida pesada em gramas, "ml" para bebidas e caldos, "un" para itens contados (ovo, pão francês, bombom, fatia, biscoito); para pedaços de carne use "g" com o peso total. ' +
  'Considere óleo, fritura ou molho visível no valor do item. Não inclua o prato, talheres nem a mesa. Só junte num item temperos e folhas pequenas de enfeite. No máximo 12 itens. ' +
  'Responda SOMENTE com JSON, sem texto extra, neste formato: {"visiveis":["arroz branco","feijão carioca","frango frito, 2 pedaços"],"prato":"Nome curto do prato","itens":[{"nome":"Arroz branco cozido","qtd":120,"un":"g","kcal":156,"p":3,"c":34,"g":0.4}]}. ' +
  'Todo alimento de "visiveis" precisa aparecer em "itens". Nomes em português do Brasil, curtos e específicos (ex.: "Feijão carioca cozido", "Peito de frango grelhado", "Alface"). ' +
  'Se a foto não mostrar comida nem bebida, responda {"visiveis":[],"prato":"","itens":[]}.';
function vItem(x) {
  if (!x || typeof x !== 'object') return null;
  let nome = String(x.nome || x.name || '').replace(/\s+/g, ' ').trim().slice(0, 70); if (nome.length < 2) return null;
  nome = nome.charAt(0).toUpperCase() + nome.slice(1);
  let un = String(x.un || x.unidade || 'g').toLowerCase().trim(); un = un === 'ml' ? 'ml' : (un === 'un' || un === 'unidade' || un === 'unidades') ? 'un' : 'g';
  const q = num(x.qtd != null ? x.qtd : x.quantidade, un === 'un' ? 30 : 2000), p = num(x.p, 300), c = num(x.c, 400), g = num(x.g, 300);
  let k = num(x.kcal, 4000);
  if (!q || p === null || c === null || g === null) return null;
  const est = 4 * p + 4 * c + 9 * g;                       // kcal coerente com os macros; se não bater, vale a conta dos macros
  if (k === null || (Math.max(k, est) > 30 && Math.abs(est - k) > Math.max(40, 0.35 * Math.max(k, est)))) k = Math.round(est);
  return { nome, qtd: un === 'un' ? Math.max(1, Math.round(q)) : Math.round(q), un, kcal: Math.round(k), p, c, g };
}
function vParse(raw) {
  let j = null;
  if (raw && typeof raw === 'object') j = raw;
  else { const m = String(raw || '').replace(/```(json)?/g, '').match(/\{[\s\S]*\}/); if (!m) return null; try { j = JSON.parse(m[0]); } catch (e) { return null; } }
  const arr = Array.isArray(j.itens) ? j.itens : Array.isArray(j.items) ? j.items : Array.isArray(j) ? j : null; if (!arr) return null;
  const itens = arr.map(vItem).filter(Boolean).slice(0, 12);
  const prato = String(j.prato || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return { ver: 1, prato: prato ? prato.charAt(0).toUpperCase() + prato.slice(1) : '', itens };
}
function aiText(r) {
  if (!r) return '';
  if (r.response !== undefined) return r.response;
  if (r.result !== undefined) return r.result;
  const ch = r.choices && r.choices[0]; if (ch) return (ch.message && ch.message.content) || ch.text || '';
  return '';
}
async function fotoRoute(req, env, origin) {
  const h = cors(origin);
  let j = {}; try { j = await req.json(); } catch (e) {}
  const img = String(j.img || ''), dica = String(j.dica || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(img) || img.length > 1600000) return new Response('{"erro":"imagem"}', { status: 400, headers: h });
  const txt = 'Analise esta foto de refeição e liste todos os alimentos, um por um.' + (dica ? ' Informação de quem tirou a foto (use se ajudar): ' + dica : '');
  let lastErr = '', lastRaw = '';
  for (const model of VMODELS) {
    try {
      const inp = aiIn(model, { messages: [{ role: 'system', content: VSYS }, { role: 'user', content: [{ type: 'text', text: txt }, { type: 'image_url', image_url: { url: img } }] }], max_tokens: 1400, temperature: 0.2 }, true);
      const r = await env.AI.run(model, inp);
      const raw = aiText(r), out = vParse(raw);
      if (out) return new Response(JSON.stringify(out), { status: out.itens.length ? 200 : 422, headers: h });
      lastRaw = typeof raw === 'string' ? raw : JSON.stringify(raw); lastErr = 'resposta_invalida';
    } catch (e) { lastErr = String((e && e.message) || e).slice(0, 140); }
  }
  console.log('foto falhou', lastErr, String(lastRaw).slice(0, 120));   // detalhes só no registro do servidor, não na resposta
  return new Response(JSON.stringify({ erro: lastErr === 'resposta_invalida' ? 'resposta_invalida' : 'ia_indisponivel' }), { status: 502, headers: h });
}
export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(okOrigin(origin) ? origin : 'null') });
    const path = new URL(req.url).pathname;
    if (path.startsWith('/push/')) { if (!okOrigin(origin)) return new Response('{"erro":"nao_permitido"}', { status: 403, headers: cors('null') }); try { return await pushRoute(req, env, path, origin); } catch (e) { console.log('push falhou', String(e && e.message || e).slice(0, 140)); return new Response('{"erro":"push"}', { status: 500, headers: cors(origin) }); } }
    if (path === '/cat' || path === '/cat/put') { if (!okOrigin(origin)) return new Response('{"erro":"nao_permitido"}', { status: 403, headers: cors('null') }); try { return await catRoute(req, env, path, origin); } catch (e) { console.log('catalogo falhou', String(e && e.message || e).slice(0, 140)); return new Response('{"erro":"catalogo"}', { status: 500, headers: cors(origin) }); } }
    if (path === '/foto') { if (req.method !== 'POST' || !okOrigin(origin)) return new Response('{"erro":"nao_permitido"}', { status: 403, headers: cors('null') }); if (!(await allow(env, req, 'foto'))) return tooMany(origin); try { return await fotoRoute(req, env, origin); } catch (e) { console.log('foto falhou', String(e && e.message || e).slice(0, 140)); return new Response('{"erro":"foto"}', { status: 500, headers: cors(origin) }); } }
    if (req.method === 'GET' && okOrigin(origin)) {
      const uq = (new URL(req.url).searchParams.get('usda') || '').trim().slice(0, 80);
      if (!env.USDA_KEY || uq.length < 2) return new Response('{"res":[]}', { headers: cors(origin) });
      if (!(await allow(env, req, 'usda'))) return tooMany(origin);
      try {
        let en = '';
        for (const model of MODELS) { try { en = aiText(await env.AI.run(model, aiIn(model, { messages: [{ role: 'system', content: 'Traduza o nome do alimento para inglês (termo curto, como no banco USDA). Responda só com o termo.' }, { role: 'user', content: uq }], max_tokens: 20, temperature: 0 }, false))); if (en) break; } catch (e) { /* tenta o próximo modelo */ } }
        const term = String(typeof en === 'string' && en ? en : uq).replace(/[^\w ,'-]/g, ' ').trim().slice(0, 60) || uq;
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
    if (!(await allow(env, req, 'ai'))) return tooMany(origin);
    let lastErr = '', lastRaw = '';
    for (const model of MODELS) {
      try {
        const r = await env.AI.run(model, aiIn(model, { messages: [{ role: 'system', content: SYS }, { role: 'user', content: 'Alimento: ' + q }], max_tokens: 120, temperature: 0.1 }, true));
        const raw = aiText(r);
        let out = parse(raw);
        if (out && !out.peso && !out.ml) { const w = await unitWeight(env, q); if (w) out = build(out, w); }
        if (out) return new Response(JSON.stringify(out), { headers: cors(origin) });
        lastRaw = typeof raw === 'string' ? raw : JSON.stringify(raw);
        lastErr = 'resposta_invalida';
      } catch (e) { lastErr = String((e && e.message) || e).slice(0, 140); }
    }
    console.log('texto falhou', lastErr, String(lastRaw).slice(0, 120));
    return new Response(JSON.stringify({ erro: lastErr === 'resposta_invalida' ? 'resposta_invalida' : 'ia_indisponivel' }), { status: 502, headers: cors(origin) });
  }
};
