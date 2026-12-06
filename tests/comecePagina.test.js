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
  'Melhor horário: tarde ou noite, nos dias: segunda, quarta, sexta.',
].join('\n');

const estado = (extra = {}) => ({
  nome: 'Ana', tentativas: ['dieta', 'nutri', 'psi'], padrao: 'escape',
  relato: 'chego em casa exausta e ataco a geladeira', turnos: ['tarde', 'noite'],
  dias: ['seg', 'qua', 'sex'], ...extra,
});

test('a página gera exatamente a mensagem que o agente sabe ler', () => {
  assert.equal(M.montarMensagem(estado()), EXEMPLO);
});

test('a ordem das respostas segue a das opções, não a do clique', () => {
  assert.equal(M.montarMensagem(estado({ tentativas: ['psi', 'dieta', 'nutri'], dias: ['sex', 'seg', 'qua'] })), EXEMPLO);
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

test('"qualquer dia" sai como qualquer dia', () => {
  assert.match(M.montarMensagem(estado({ dias: ['qualquer'] })), /Melhor horário: tarde ou noite, nos dias: qualquer dia\./);
});

test('só fica pronta com nome, tentativa, o que pesa, turno e dia', () => {
  assert.equal(M.completa(estado()), true);
  for (const campo of ['nome', 'padrao']) assert.equal(M.completa(estado({ [campo]: '' })), false, campo);
  for (const campo of ['tentativas', 'turnos', 'dias']) assert.equal(M.completa(estado({ [campo]: [] })), false, campo);
  assert.equal(M.completa(estado({ relato: '' })), true, 'relato não é obrigatório');
});

test('nome é limpo antes de entrar na mensagem', () => {
  assert.match(M.montarMensagem(estado({ nome: '  Ana <b>Paula</b> 123 ' })), /^Oi! Meu nome é Ana bPaulab\. /);
});

test('a página abre o WhatsApp do inbound e carrega o script versionado', () => {
  assert.match(html, /var NUMERO = '5511963934151'/);
  assert.match(html, /src="\/js\/comece-mensagem\.js\?v=\d+"/);
  assert.match(html, /prefers-reduced-motion: reduce/);
  assert.match(html, /href="\/legal"/);
});

test('a rota existe e o contador só aceita as quatro etapas', () => {
  assert.match(server, /app\.get\('\/comece'/);
  assert.match(server, /COMECE_ETAPAS = new Set\(\['view', 'inicio', 'completo', 'whatsapp'\]\)/);
  for (const e of ['comece_view', 'comece_inicio', 'comece_completo', 'comece_whatsapp']) {
    assert.ok(server.includes(`'${e}'`), `${e} fora do DASH_METRICS`);
  }
});
