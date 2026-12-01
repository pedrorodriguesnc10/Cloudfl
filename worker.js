// PondusApp - estimativa de macros por IA (Cloudflare Worker + Workers AI)
// Não contém chave nenhuma. A IA vem da "binding" chamada AI (configurada no painel).
const MODEL = '@cf/meta/llama-3.1-8b-instruct'; // troque aqui se a Cloudflare mudar os modelos grátis
const ALLOWED = ['.github.io'];                  // só aceita pedidos de sites github.io (aperte depois para o seu endereço exato)
const SYS = 'Você é um nutricionista. Responda SOMENTE com JSON, sem texto extra, neste formato exato: ' +
  '{"nome":"...","un":"un|g|ml","kcal":0,"p":0,"c":0,"g":0}. ' +
  'Se o alimento é contado por unidade (bombom, biscoito, fatia), use un="un" e os valores de UMA unidade. ' +
  'Caso contrário use un="g" (ou "ml" para líquidos) e os valores por 100 g (ou 100 ml). ' +
  'kcal em quilocalorias; p, c, g = proteína, carboidrato e gordura em gramas. Seja realista; se não souber, estime pelo tipo de alimento.';

function cors(origin) {
  return { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin', 'Content-Type': 'application/json; charset=utf-8' };
}
function okOrigin(o) {
  try { const h = new URL(o).hostname; return h === 'localhost' || ALLOWED.some(s => h.endsWith(s)); } catch (e) { return false; }
}
function num(v, max) { const n = Number(String(v).replace(',', '.')); return isFinite(n) && n >= 0 && n <= max ? Math.round(n * 10) / 10 : null; }
function parse(txt) {
  const m = String(txt || '').match(/\{[\s\S]*\}/); if (!m) return null;
  let j; try { j = JSON.parse(m[0]); } catch (e) { return null; }
  const un = ['un', 'g', 'ml'].includes(j.un) ? j.un : 'g';
  const k = num(j.kcal, 1500), p = num(j.p, 200), c = num(j.c, 200), g = num(j.g, 200);
  if (k === null || p === null || c === null || g === null) return null;
  const est = 4 * p + 4 * c + 9 * g;                       // conferência simples: kcal deve ser coerente com os macros
  if (k > 20 && Math.abs(est - k) > Math.max(40, 0.35 * k)) return null;
  return { nome: String(j.nome || '').slice(0, 80), un, kcal: k, p, c, g };
}
export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(okOrigin(origin) ? origin : 'null') });
    if (req.method !== 'POST' || !okOrigin(origin)) return new Response('{"erro":"nao_permitido"}', { status: 403, headers: cors('null') });
    let q = ''; try { q = String((await req.json()).q || '').trim().slice(0, 120); } catch (e) {}
    if (q.length < 2) return new Response('{"erro":"consulta_vazia"}', { status: 400, headers: cors(origin) });
    try {
      const r = await env.AI.run(MODEL, { messages: [{ role: 'system', content: SYS }, { role: 'user', content: 'Alimento: ' + q }], max_tokens: 120, temperature: 0.1 });
      const out = parse(r && (r.response || r.result || ''));
      if (!out) return new Response('{"erro":"resposta_invalida"}', { status: 502, headers: cors(origin) });
      return new Response(JSON.stringify(out), { headers: cors(origin) });
    } catch (e) {
      return new Response(JSON.stringify({ erro: 'ia_indisponivel' }), { status: 503, headers: cors(origin) });
    }
  }
};
