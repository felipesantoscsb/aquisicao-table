// A Ruptura: página de venda (/ruptura) e de obrigado/entrega (/obrigado-ruptura).
// Garante as regras da marca no texto, o pixel sem eventos de compra e as rotas noindex.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ler = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const venda = ler('Ofertas/ruptura.html');
const obrigado = ler('Funil/obrigado-ruptura.html');
const texto = (html) => html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ');

for (const [nome, html] of [['ruptura.html', venda], ['obrigado-ruptura.html', obrigado]]) {
  test(`${nome}: sem travessão e sem palavras proibidas da marca`, () => {
    const t = texto(html);
    assert.ok(!/[—–]/.test(t), 'travessão no texto');
    for (const p of [/compuls/i, /transtorno/i, /\bTCA\b/, /bulimia/i, /anorexia/i, /\d+\s?kg\b/i, /antes e depois/i, /calorias/i, /\bIMC\b/, /garantido/i, /para sempre/i, /de uma vez por todas/i]) {
      assert.ok(!p.test(t), `palavra proibida: ${p}`);
    }
  });
}

test('ruptura.html: pixel principal só com PageView e ViewContent', () => {
  assert.ok(venda.includes("fbq('init','989971718548782')"));
  assert.ok(!/fbq\([^)]*'(Purchase|InitiateCheckout)'/.test(venda));
});

test('ruptura.html: botão leva ao checkout da Cakto da Ruptura', () => {
  assert.ok(venda.includes("const CHECKOUT_RUPTURA = 'https://pay.cakto.com.br/o3jndae_1443130'"));
});

test('ruptura.html: preço da turma fundadora e aviso de saúde', () => {
  for (const s of ['41,09', '30,76', 'sem enfiar o pé na jaca', 'Quem conduz', 'R$ 397', 'R$ 297', '22/12', '11 de janeiro', 'não substitui acompanhamento médico']) assert.ok(venda.includes(s), s);
});

test('obrigado-ruptura.html: link do grupo e da primeira aula', () => {
  assert.ok(obrigado.includes('https://chat.whatsapp.com/KMGYFNmEt794jMvVoUrJgM'));
  assert.ok(obrigado.includes('20270111T230000Z'));
  assert.ok(obrigado.includes('drive.google.com/file/d/1Bp25FA1z1zdgNmaHlwdeQ6QtsCRvLAM_'), 'link do livro');
});

test('rotas /ruptura, /obrigado-ruptura e /acesso-ruptura com noindex', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  assert.match(s, /app\.get\('\/ruptura',[\s\S]{0,120}noindex[\s\S]{0,80}ruptura\.html/);
  assert.match(s, /app\.get\(\['\/obrigado-ruptura', '\/acesso-ruptura'\],[\s\S]{0,120}noindex[\s\S]{0,80}obrigado-ruptura\.html/);
});

const { ehRuptura } = require('../src/ruptura');

test('webhook Cakto: reconhece A Ruptura sem confundir com A Primeira Ruptura nem com o PR', () => {
  assert.equal(ehRuptura({ product: { name: 'A Ruptura · Turma fundadora com a Evelyn Liu' } }), true);
  assert.equal(ehRuptura({ offer: { name: 'Ruptura fundadora' } }), true);
  assert.equal(ehRuptura({ product: { name: 'A Primeira Ruptura' } }), false);
  assert.equal(ehRuptura({ checkoutUrl: 'https://pay.cakto.com.br/3azm4o3', product: { name: 'Ruptura' } }), false);
  assert.equal(ehRuptura({ product: { name: 'Protocolo Raiz' } }), false);
  assert.equal(ehRuptura({}), false);
  assert.equal(ehRuptura({ checkoutUrl: 'https://pay.cakto.com.br/o3jndae_1443130?sck=x', product: { name: 'Produto' } }), true);
  process.env.CAKTO_RUPTURA_SLUG = 'abc123x';
  assert.equal(ehRuptura({ checkoutUrl: 'https://pay.cakto.com.br/abc123x_1', product: { name: 'Produto' } }), true);
  delete process.env.CAKTO_RUPTURA_SLUG;
});

test('webhook Cakto: a trava da Ruptura vem antes da compra do PR, do reembolso e da recuperação de Pix', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const trava = s.indexOf('if (ehRuptura(d))');
  assert.ok(trava > 0, 'trava não encontrada');
  assert.ok(trava < s.indexOf('await redisSet(`cakto:purchase:${id}`'));
  assert.ok(trava < s.indexOf('if (/refund|chargeback|reembols|estorn/i.test(String(event)))'));
  assert.ok(trava < s.indexOf("if (event === 'pix_gerado' && d.status === 'waiting_payment')"));
});

test('webhook Cakto: a compra e o reembolso da Ruptura vão ao Hub como "A Ruptura" (fora do PR)', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const trava = s.indexOf('if (ehRuptura(d))');
  const bloco = s.slice(trava, s.indexOf('// 2) Compra aprovada', trava));
  assert.match(bloco, /hubSync\.notificarCompra\(getRedis, 'cakto'/);
  assert.match(bloco, /product_name: 'A Ruptura'/);
  assert.match(bloco, /'chargeback'/);
  assert.match(bloco, /'refunded'/);
  assert.match(bloco, /src_lead_id: extractCaktoJoinKey\(d\)/);
});
