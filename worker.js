// PondusApp - estimativa de macros por IA (Cloudflare Worker + Workers AI)
// Não contém chave nenhuma. A IA vem da "binding" chamada AI (configurada no painel).
const MODELS = ['@cf/meta/llama-3.1-8b-instruct', '@cf/meta/llama-3.2-3b-instruct', '@cf/meta/llama-3-8b-instruct']; // tenta em ordem até um funcionar
const ALLOWED = ['.github.io'];                  // só aceita pedidos de sites github.io (aperte depois para o seu endereço exato)
const SYS = 'Você é um nutricionista. Responda SOMENTE com JSON, sem texto extra, neste formato exato: ' +
  '{"nome":"...","liquido":false,"kcal100":0,"p100":0,"c100":0,"g100":0,"peso_unidade_g":null}. ' +
  'Todos os valores nutricionais são por 100 g (ou por 100 ml se liquido=true), como na tabela nutricional de um rótulo: kcal100 em quilocalorias; p100, c100, g100 = proteína, carboidrato e gordura em gramas. ' +
  'peso_unidade_g = peso em gramas de UMA unidade típica quando o alimento é contado por unidade (bombom, ovo, banana, biscoito, fatia de pão, lata); use null quando não é contado por unidade (arroz, carne, leite). ' +
  'Exemplos de formato: arroz branco cozido -> {"nome":"Arroz branco cozido","liquido":false,"kcal100":130,"p100":2.5,"c100":28,"g100":0.3,"peso_unidade_g":null}; ' +
  'ovo cozido -> {"nome":"Ovo cozido","liquido":false,"kcal100":155,"p100":13,"c100":1.1,"g100":11,"peso_unidade_g":50}; ' +
  'leite integral -> {"nome":"Leite integral","liquido":true,"kcal100":61,"p100":3.2,"c100":4.8,"g100":3.3,"peso_unidade_g":null}. ' +
  'Seja realista; se não souber o produto exato, estime pelo tipo de alimento.';

function cors(origin) {
  return { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin', 'Content-Type': 'application/json; charset=utf-8' };
}
function okOrigin(o) {
  try { const h = new URL(o).hostname; return h === 'localhost' || ALLOWED.some(s => h.endsWith(s)); } catch (e) { return false; }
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
  if (!(isFinite(w) && w >= 2 && w <= 600)) w = null;
  const f = w ? w / 100 : 1, r1 = x => Math.round(x * 10) / 10;
  const base = { nome: String(j.nome || '').slice(0, 80), k100: k, p100: p, c100: c, g100: g, peso: w, ml: liquido };
  if (w) return Object.assign(base, { un: 'un', kcal: Math.round(k * f), p: r1(p * f), c: r1(c * f), g: r1(g * f) });
  return Object.assign(base, { un: liquido ? 'ml' : 'g', kcal: k, p, c, g });
}
export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(okOrigin(origin) ? origin : 'null') });
    if (req.method !== 'POST' || !okOrigin(origin)) return new Response('{"erro":"nao_permitido"}', { status: 403, headers: cors('null') });
    let q = ''; try { q = String((await req.json()).q || '').trim().slice(0, 120); } catch (e) {}
    if (q.length < 2) return new Response('{"erro":"consulta_vazia"}', { status: 400, headers: cors(origin) });
    let lastErr = '', lastRaw = '';
    for (const model of MODELS) {
      try {
        const r = await env.AI.run(model, { messages: [{ role: 'system', content: SYS }, { role: 'user', content: 'Alimento: ' + q }], max_tokens: 120, temperature: 0.1 });
        const raw = r && (r.response !== undefined ? r.response : r.result);
        const out = parse(raw);
        if (out) return new Response(JSON.stringify(out), { headers: cors(origin) });
        lastRaw = typeof raw === 'string' ? raw : JSON.stringify(raw);
        lastErr = 'resposta_invalida';
      } catch (e) { lastErr = String((e && e.message) || e).slice(0, 140); }
    }
    return new Response(JSON.stringify({ erro: lastErr === 'resposta_invalida' ? 'resposta_invalida' : 'ia_indisponivel', detalhe: lastErr, bruto: String(lastRaw).slice(0, 120) }), { status: 502, headers: cors(origin) });
  }
};
