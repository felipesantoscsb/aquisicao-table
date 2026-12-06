'use strict';

// Página de perguntas da bio (/comece). O contrato com o agente de inbound do
// sdr-table é o TEXTO da mensagem que a lead envia: o EXEMPLO abaixo é o mesmo,
// letra por letra, de sdr-table/tests/paginaBio.test.js, que confere que o
// agente lê cada resposta. Mudou aqui, muda lá.

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const M = require('../public/js/comece-mensagem.js');
const html = readFileSync(join(__dirname, '..', 'public', 'Funil', 'comece.html'), 'utf8');
const server = readFileSync(join(__dirname, '..', 'src', 'server.js'), 'utf8');

const EXEMPLO = [
  'Oi! Meu nome é Ana. Vim pela bio e quero saber mais sobre o acompanhamento da Table Clinic.',
  '',
  'Já tentei: dieta ou cortar carboidrato, nutricionista, terapia ou psiquiatra.',
  'O que mais pesa: como por ansiedade ou estresse.',
  'Com minhas palavras: chego em casa exausta e ataco a geladeira.',
].join('\n');

const estado = (extra = {}) => ({
  nome: 'Ana', tentativas: ['dieta', 'nutri', 'psi'], padrao: 'escape',
  relato: 'chego em casa exausta e ataco a geladeira', whatsapp: '(11) 98888-7777', ...extra,
});

test('a página gera exatamente a mensagem que o agente sabe ler', () => {
  assert.equal(M.montarMensagem(estado()), EXEMPLO);
});

test('a ordem das respostas segue a das opções, não a do clique', () => {
  assert.equal(M.montarMensagem(estado({ tentativas: ['psi', 'dieta', 'nutri'] })), EXEMPLO);
});

test('a frase da bio está sempre lá, com nome ou sem', () => {
  const nucleo = /Vim pela bio e quero saber mais sobre o acompanhamento da Table Clinic\./;
  assert.match(M.montarMensagem(estado()), nucleo);
  assert.match(M.montarMensagem(estado({ nome: '' })), nucleo);
});

test('relato é opcional e não quebra linha', () => {
  const sem = M.montarMensagem(estado({ relato: '' }));
  assert.doesNotMatch(sem, /Com minhas palavras/);
  const com = M.montarMensagem(estado({ relato: 'primeira linha\nsegunda linha' }));
  assert.match(com, /Com minhas palavras: primeira linha segunda linha\./);
});

test('a mensagem não leva horário nem telefone', () => {
  const m = M.montarMensagem(estado());
  assert.doesNotMatch(m, /Melhor horário/);
  assert.doesNotMatch(m, /98888/);
});

test('só fica pronta com tentativa, o que pesa, nome e WhatsApp com DDD', () => {
  assert.equal(M.completa(estado()), true);
  for (const campo of ['nome', 'padrao', 'whatsapp']) assert.equal(M.completa(estado({ [campo]: '' })), false, campo);
  assert.equal(M.completa(estado({ tentativas: [] })), false, 'tentativas');
  assert.equal(M.completa(estado({ whatsapp: '98888-7777' })), false, 'sem DDD');
  assert.equal(M.limparWhatsapp('(11) 98888-7777'), '5511988887777');
  assert.equal(M.completa(estado({ relato: '' })), true, 'relato não é obrigatório');
});

test('nome é limpo antes de entrar na mensagem', () => {
  assert.match(M.montarMensagem(estado({ nome: '  Ana <b>Paula</b> 123 ' })), /^Oi! Meu nome é Ana bPaulab\. /);
});

test('a página abre o WhatsApp do inbound e carrega o script versionado', () => {
  assert.match(html, /var NUMERO = '5511963934151'/);
  assert.match(html, /src="\/js\/comece-mensagem\.js\?v=\d+"/);
  assert.doesNotMatch(html, /data-k="turnos"|data-k="dias"/, 'horário saiu da página');
  assert.match(html, /id="whats" type="tel"/);
  assert.match(html, /fetch\('\/api\/comece\/lead'[\s\S]{0,80}keepalive: true/);
  assert.match(html, /prefers-reduced-motion: reduce/);
  assert.match(html, /href="\/legal"/);
});

test('a rota existe e o contador só aceita as quatro etapas', () => {
  assert.match(server, /app\.get\('\/comece'/);
  assert.match(server, /COMECE_ETAPAS = new Set\(\['view', 'inicio', 'completo', 'whatsapp'\]\)/);
  for (const e of ['comece_view', 'comece_inicio', 'comece_completo', 'comece_whatsapp', 'comece_lead', 'comece_lead_falha']) {
    assert.ok(server.includes(`'${e}'`), `${e} fora do DASH_METRICS`);
  }
});

test('o servidor monta a mensagem do resgate com o mesmo módulo da página', () => {
  assert.match(server, /require\('\.\.\/public\/js\/comece-mensagem\.js'\)/);
  const rota = server.slice(server.indexOf("app.post('/api/comece/lead'"), server.indexOf('// ─── Quiz: início e meio'));
  assert.match(rota, /isAllowedConversationOrigin\(req\)/, 'origem checada');
  assert.match(rota, /COMECE_TETO_IP_HORA/, 'teto por IP');
  assert.match(rota, /whatsappPlausivel\(telefone\)/);
  assert.match(rota, /mensagem: ComeceMensagem\.montarMensagem\(st\)/);
  assert.match(server, /\/webhook\/inbound\/pagina/);
});

// Desde 06/12/2026 o site e o blog também apontam para /comece, com ?de=.
// A origem vai na frase, e só vale o que o agente reconhece (bio, site, blog).
test('a origem do link muda só a frase de entrada', () => {
  const linha = (de) => M.montarMensagem(estado({ de })).split('\n')[0];
  assert.equal(linha(undefined), 'Oi! Meu nome é Ana. Vim pela bio e quero saber mais sobre o acompanhamento da Table Clinic.');
  assert.match(linha('site'), /Vim pelo site e quero saber mais sobre o acompanhamento da Table Clinic\./);
  assert.match(linha('blog'), /Vim pelo blog e quero saber mais sobre o acompanhamento da Table Clinic\./);
  assert.equal(linha('anuncio'), linha(undefined), 'origem desconhecida vira bio');
  assert.equal(M.montarMensagem(estado({ de: 'blog' })).split('\n').slice(1).join('\n'), EXEMPLO.split('\n').slice(1).join('\n'));
});

test('página e servidor usam a origem do link', () => {
  assert.match(html, /M\.origem\(new URLSearchParams\(location\.search\)\.get\('de'\)\)/);
  assert.match(html, /de: st\.de,/);
  assert.match(server, /de: ComeceMensagem\.origem\(b\.de\)/);
  const home = readFileSync(join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(home, /href="\/comece\?de=site"/);
});
