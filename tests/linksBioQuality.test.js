'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const html = readFileSync(join(__dirname, '..', 'public', 'Funil', 'links-bio.html'), 'utf8');

test('/links declara canonical, descrição e política de indexação', () => {
  assert.match(html, /<link rel="canonical" href="https:\/\/www\.evelynliu\.com\.br\/links"\/>/);
  assert.match(html, /<meta name="description"/);
  assert.match(html, /<meta name="robots" content="noindex,follow"\/>/);
  assert.match(html, /<meta property="og:title"/);
});

test('/links tem estrutura semântica, foco e movimento reduzido', () => {
  assert.match(html, /<main class="container">/);
  assert.match(html, /<h1 class="name">Evelyn Liu<\/h1>/);
  assert.match(html, /a:focus-visible/);
  assert.match(html, /prefers-reduced-motion: reduce/);
  assert.match(html, /href="\/legal">Privacidade e termos<\/a>/);
  assert.doesNotMatch(html, /target="_blank"\s+onclick=/);
});

// Desde 06/12/2026 o CTA principal leva às três perguntas (/comece), que
// montam a mensagem com a frase da bio. Link direto para o wa.me aqui pularia
// as perguntas e voltaria ao funil que só tinha metade de comparecimento.
test('/links leva o CTA principal à página de perguntas', () => {
  assert.match(html, /<a href="\/comece" class="link-primary">/);
  assert.doesNotMatch(html, /class="link-primary"[^>]*wa\.me|wa\.me[^"]*"\s+class="link-primary"/);
});

test('/links exibe prova social compacta, manual e vinculada à fonte central', () => {
  assert.match(html, /class="social-proof" id="social-proof"/);
  assert.match(html, /Trecho de avaliação no Google/);
  assert.match(html, /Conheça as avaliações da Table/);
  assert.match(html, /tableclinic\.com\.br\/js\/google-reviews\.v1\.js/);
  assert.match(html, /approvedPages\.includes\('links'\)/);
  assert.match(html, /\['adriana-mendonca', 'paula-figueiredo', 'gabriel-martins-de-oliveira'\]/);
  assert.match(html, /aria-live="polite"/);
  assert.doesNotMatch(html, /setInterval|setTimeout/);
});

// Lançamento do livro Para se amar (11/12/2026): o Reels chama para a bio,
// então o livro vem antes de tudo e leva as UTMs da campanha orgânica.
test('/links destaca o livro Para se amar antes do CTA da conversa', () => {
  const livro = html.indexOf('class="book-card"');
  assert.ok(livro > 0 && livro < html.indexOf('class="link-primary"'));
  assert.match(html, /href="https:\/\/www\.evelynliu\.com\.br\/para-se-amar\?utm_source=organico&amp;utm_medium=bio&amp;utm_campaign=para-se-amar-lancamento-202612"/);
  assert.match(html, /id="book-ribbon">Lançamento</);
  assert.match(html, /R\$ 29,90 até 24\/12/);
  assert.match(html, /R\$ 39,90 · PDF e EPUB/);
});
