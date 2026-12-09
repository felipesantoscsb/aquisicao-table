'use strict';

// Funil da primeira consulta com a Evelyn (/consulta-evelyn) e o obrigado
// depois do pagamento (/obrigado-consulta-evelyn).
//
// O contrato com o agente do sdr-table é o TEXTO da mensagem: o EXEMPLO abaixo
// é o mesmo, letra por letra, de sdr-table/tests/consultaEvelyn.test.js, que
// confere que o agente reconhece a origem `evelyn`, lê as respostas e entra no
// modo consulta_evelyn. Mudou aqui, muda lá.

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const M = require('../public/js/comece-mensagem.js');
const ler = (...p) => readFileSync(join(__dirname, '..', ...p), 'utf8');
const html = ler('public', 'Funil', 'consulta-evelyn.html');
const obrigado = ler('public', 'Funil', 'obrigado-consulta-evelyn.html');
const server = ler('src', 'server.js');

const EXEMPLO_EVELYN = [
  'Oi! Meu nome é Ana. Quero saber mais sobre a primeira consulta com a Evelyn Liu.',
  '',
  'Já tentei: dieta ou cortar carboidrato, nutricionista, terapia ou psiquiatra.',
  'O que mais pesa: como por ansiedade ou estresse.',
  'Com minhas palavras: chego em casa exausta e ataco a geladeira.',
].join('\n');

const estado = (extra = {}) => ({
  nome: 'Ana', tentativas: ['dieta', 'nutri', 'psi'], padrao: 'escape',
  relato: 'chego em casa exausta e ataco a geladeira', whatsapp: '(11) 98888-7777', de: 'evelyn', ...extra,
});

test('a página da Evelyn gera exatamente a mensagem que o agente sabe ler', () => {
  assert.equal(M.montarMensagem(estado()), EXEMPLO_EVELYN);
});

test('a frase da Evelyn não carrega a frase da Table (senão o agente cai no fluxo da bio)', () => {
  const m = M.montarMensagem(estado());
  assert.doesNotMatch(m, /acompanhamento da Table Clinic/);
  assert.match(m, /primeira consulta com a Evelyn/i);
  assert.match(M.montarMensagem(estado({ nome: '' })), /^Oi! Quero saber mais sobre a primeira consulta com a Evelyn Liu\./);
});

test('as perguntas e os rótulos são os mesmos da bio', () => {
  const bio = M.montarMensagem(estado({ de: 'bio' }));
  assert.equal(M.montarMensagem(estado()).split('\n').slice(1).join('\n'), bio.split('\n').slice(1).join('\n'));
});

test('a página pede três perguntas, nome e WhatsApp, sem horário', () => {
  assert.match(html, /O que você já tentou até hoje\?/);
  assert.match(html, /E o que mais pesa hoje\?/);
  assert.match(html, /Como isso aparece no seu dia a dia\?/);
  assert.match(html, /id="whats" type="tel"/);
  assert.doesNotMatch(html, /data-k="turnos"|data-k="dias"/);
  assert.equal(M.completa(estado()), true);
  assert.equal(M.completa(estado({ whatsapp: '' })), false);
});

test('a página abre o WhatsApp do inbound com a origem da Evelyn e manda o resgate', () => {
  assert.match(html, /var NUMERO = '5511963934151'/);
  assert.match(html, /de: 'evelyn' \}/);
  assert.match(html, /src="\/js\/comece-mensagem\.js\?v=\d+"/);
  assert.match(html, /fetch\('\/api\/comece\/lead'[\s\S]{0,80}keepalive: true/);
  assert.match(html, /pagina: 'consulta_evelyn'/);
  assert.match(html, /href="\/legal"/);
  assert.match(html, /prefers-reduced-motion: reduce/);
});

test('o servidor aceita a origem evelyn e conta o funil à parte', () => {
  assert.equal(M.origem('evelyn'), 'evelyn');
  assert.equal(M.origem('qualquer'), 'bio');
  assert.match(server, /app\.get\('\/consulta-evelyn'/);
  assert.match(server, /app\.get\('\/obrigado-consulta-evelyn'/);
  assert.match(server, /prefixo = st\.de === 'evelyn' \? 'consulta_evelyn' : 'comece'/);
  for (const e of ['view', 'inicio', 'completo', 'whatsapp', 'lead', 'lead_falha']) {
    assert.ok(server.includes(`'consulta_evelyn_${e}'`), `consulta_evelyn_${e} fora do DASH_METRICS`);
  }
});

test('copy: sem preço na página (o valor vem na conversa), sem pré-consulta e sem promessa de resultado', () => {
  assert.doesNotMatch(html, /R\$ ?\d|\b600\b(?!;)|abatid|pagamento/i, 'o preço fica para o WhatsApp, depois de gerar valor');
  assert.match(html, /Mais de 500 mulheres acompanhadas/);
  assert.doesNotMatch(html, /pr[eé]-consulta/i, 'a Evelyn não faz pré-consulta');
  for (const pagina of [html, obrigado]) {
    assert.doesNotMatch(pagina, /emagre|perder peso|quilos|kg\b/i, 'sem prometer resultado');
    assert.ok(!pagina.includes('—'), 'sem travessão na copy');
  }
});

test('avaliações do Google: mesma base curada da oferta, só aprovadas, seção some sem base', () => {
  assert.match(html, /src="https:\/\/tableclinic\.com\.br\/js\/google-reviews\.v1\.js"/);
  assert.match(html, /approvedForMarketing/);
  assert.match(html, /'claudia-de-maria', 'fernanda-rodrigues-de-sa'/, 'as que citam a Evelyn vêm primeiro');
  assert.match(html, /getElementById\('avaliacoes'\)\.hidden = true/);
});

test('o obrigado abre o WhatsApp da Karina para agendar', () => {
  assert.match(obrigado, /var KARINA = '5511977130088'/);
  assert.match(obrigado, /'https:\/\/wa\.me\/' \+ KARINA \+ '\?text=' \+ encodeURIComponent\(TEXTO\)/);
  assert.match(obrigado, /primeira consulta com a Evelyn Liu e quero agendar/);
  assert.match(obrigado, /noindex/);
});

test('o obrigado não manda Purchase ao pixel', () => {
  assert.doesNotMatch(obrigado, /'Purchase'/);
});

test('títulos em Cormorant sem ê/ô (o circunflexo sai torto nessa fonte)', () => {
  for (const pagina of [html, obrigado]) {
    for (const h1 of pagina.match(/<h1>[\s\S]*?<\/h1>/g) || []) {
      assert.doesNotMatch(h1, /[êôÊÔ]/, h1);
    }
  }
});
