// Variantes de entrada do /raiz (/raiz-a e /raiz-c): só podem mudar a tela de
// entrada e a ordem das perguntas 1 e 2. Checkout, pixel, slug e as perguntas
// 3 a 7 (o desempate do resultado lê as respostas 5 e 6 pelo índice) ficam iguais.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ler = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
function perguntas(html) {
  const m = html.match(/const questions = (\[[\s\S]*?\n\]);/);
  assert.ok(m, 'array de perguntas não encontrado');
  return vm.runInNewContext(m[1]);
}
const base = ler('quiz-cakto.html');
const qBase = perguntas(base);
const semPerguntas = (html) => html.replace(/const questions = \[[\s\S]*?\n\];/, '');

for (const arquivo of ['quiz-raiz-a.html', 'quiz-raiz-c.html']) {
  const html = ler(arquivo);
  const q = perguntas(html);

  test(`${arquivo}: 7 perguntas, 3 a 7 idênticas ao /raiz`, () => {
    assert.equal(q.length, 7);
    assert.deepEqual(JSON.parse(JSON.stringify(q.slice(2))), JSON.parse(JSON.stringify(qBase.slice(2))));
  });

  test(`${arquivo}: pergunta 2 é a antiga pergunta 1 e a 1 mantém o mapeamento E/R/S/A`, () => {
    assert.deepEqual(JSON.parse(JSON.stringify(q[1])), JSON.parse(JSON.stringify(qBase[0])));
    assert.equal(q[0].options.map((o) => o.type).join(), qBase[1].options.map((o) => o.type).join());
  });

  test(`${arquivo}: checkout, pixel e slug iguais ao /raiz`, () => {
    for (const trecho of ["slug: 'raiz-cakto'", "fbq('init','989971718548782'", 'function goOffer(', "fetch('/api/capi/quiz-start'"]) {
      assert.equal(html.split(trecho).length, base.split(trecho).length, trecho);
    }
    assert.ok(!html.includes('1 de 8'));
  });
}

test('quiz-raiz-c.html: as opções da entrada repetem a pergunta 1, na mesma ordem', () => {
  const html = ler('quiz-raiz-c.html');
  const q = perguntas(html);
  const entrada = [...html.matchAll(/onclick="startFromIntro\((\d)\)"><span class="option-letter">[A-D]<\/span><span>([^<]+)<\/span>/g)];
  assert.equal(entrada.length, 4);
  entrada.forEach(([, i, texto]) => assert.equal(texto, q[0].options[Number(i)].text));
  assert.match(html, /function startFromIntro\(i\)\{\s*startQuiz\(\);/);
});

for (const arquivo of ['quiz-raiz-a.html', 'quiz-raiz-c.html']) {
  test(`${arquivo}: o <head> e tudo depois da entrada são o /raiz`, () => {
    const v = semPerguntas(ler(arquivo));
    const b = semPerguntas(base);
    const cabeca = (h) => h.slice(0, h.indexOf('<body>'));
    const depois = (h) => h.slice(h.indexOf('<!-- PAGE 2: CAPTURE -->'))
      .replace('1 de 7', '1 de 8')
      .replace(/\/\/ \/raiz-c: a tela de entrada[\s\S]*?\n\}\n\n(?=function startQuiz)/, '');
    assert.equal(cabeca(v), cabeca(b));
    assert.equal(depois(v), depois(b));
  });
}

test('rotas /raiz-a e /raiz-c servem as variantes com noindex', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  assert.match(s, /app\.get\('\/raiz-a'[\s\S]{0,120}noindex[\s\S]{0,80}quiz-raiz-a\.html/);
  assert.match(s, /app\.get\('\/raiz-c'[\s\S]{0,120}noindex[\s\S]{0,80}quiz-raiz-c\.html/);
});
