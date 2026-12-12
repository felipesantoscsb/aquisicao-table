require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const Redis = require('ioredis');
const {
  normalizeAndHashUserData,
  sanitizeAttribution,
  validateLeadTracking,
  sanitizeLogRecord,
} = require('./conversaTracking');
const primeiraRuptura = require('./primeiraRuptura');
const dossieRuptura = require('./dossieRuptura');

// Mesmo Pixel principal do /raiz. O token da CAPI continua exclusivamente no ambiente.
const CONVERSA_PIXEL_ID = '989971718548782';
// Evento de conversao do /conversa. NAO pode ser 'Lead': o quiz do /raiz
// dispara 'Lead' no mesmo pixel e os dois funis viravam um numero so.
const CONVERSA_CONVERSION_EVENT = 'SubmitApplication';
const CONVERSA_ALLOWED_ORIGINS = ['https://www.evelynliu.com.br', 'https://evelynliu.com.br'];

// ─── Redis (compartilhado com sdr-table) ──────────────────────────────────────
let _redis;
const captacaoEventStates = new Map();

function getRedis() {
  if (!_redis) {
    _redis = new Redis(process.env.REDIS_URL_TRACKING, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      lazyConnect: true,
      retryStrategy: (t) => (t > 3 ? null : Math.min(t * 500, 2000)),
    });
    _redis.on('error', (e) => console.error('[Redis]', e.message));
  }
  return _redis;
}
// Garante a conexão pronta antes de comandos crus (keys/mget). Necessário porque
// o client usa lazyConnect + enableOfflineQueue:false: um comando disparado com a
// conexão fora do ar estoura na hora. Os wrappers redisGet/Set engolem isso, mas
// rotas que leem keys/mget cru (ex.: /tictovscakto) precisam esperar o 'ready'.
async function ensureRedisReady(timeoutMs = 4000) {
  const redis = getRedis();
  if (redis.status === 'ready') return redis;
  if (redis.status === 'wait' || redis.status === 'end') redis.connect().catch(() => {});
  await new Promise((resolve) => {
    if (redis.status === 'ready') return resolve();
    const timer = setTimeout(resolve, timeoutMs);
    redis.once('ready', () => { clearTimeout(timer); resolve(); });
  });
  return redis;
}
async function redisGet(key) { try { return await getRedis().get(key); } catch { return null; } }
async function redisSet(key, value, ...args) { try { return await getRedis().set(key, value, ...args); } catch { return null; } }
async function redisDel(key) { try { return await getRedis().del(key); } catch { return null; } }

function isEvelynCheckoutProduct(productId, productName) {
  const expectedId = String(process.env.EVELYN_CHECKOUT_PRODUCT_ID || '').trim();
  if (expectedId && String(productId || '').trim() === expectedId) return true;
  const pattern = String(process.env.EVELYN_CHECKOUT_PRODUCT_NAME_PATTERN || '').trim();
  if (!pattern) return false;
  try { return new RegExp(pattern, 'i').test(String(productName || '')); }
  catch { console.error('[Evelyn] EVELYN_CHECKOUT_PRODUCT_NAME_PATTERN inválido'); return false; }
}

async function notifyEvelynCommercialEvent({ eventId, eventType, phone, name, payload }) {
  const url = process.env.HUB_EVELYN_EVENT_URL;
  const secret = process.env.HUB_WEBHOOK_SECRET;
  if (!url || !secret) return false;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-secret': secret },
    body: JSON.stringify({ event_id:eventId,event_type:eventType,phone,lead_name:name||null,source:'checkout',occurred_at:new Date().toISOString(),payload }),
  });
  if (!response.ok) throw new Error(`Hub Evelyn HTTP ${response.status}`);
  return true;
}

const hubSync = require('./hubSync');
const { ehRuptura } = require('./ruptura');
const app = express();
const PORT = process.env.PORT || 3000;

// ─── Middlewares ───────────────────────────────────────────────────────────────


// ─── Verificação de domínio Apple Pay (Paddle) ────────────────────────────────
// A Apple busca https://evelynliu.com.br/.well-known/apple-developer-merchantid-domain-association
// e é intransigente: não segue redirect, não passa por login e compara o corpo
// byte a byte. Por isso este mount vem ANTES de tudo — antes dos parsers, do
// gate de token e das rotas do funil — e serve o arquivo cru.
// Sem ele daria 404 mesmo com o arquivo no lugar: o express.static lá embaixo
// usa dotfiles:'ignore' (padrão) e finge que a pasta .well-known não existe.
app.use('/.well-known', express.static(path.join(__dirname, '..', 'public', '.well-known'), {
  dotfiles: 'allow',
  index: false,
  redirect: false,
  setHeaders: (res, filePath) => {
    // O arquivo da Apple não tem extensão; sem isto sairia application/octet-stream.
    if (!path.extname(filePath)) res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  },
}));

// Body parsers — json primário, text como fallback para webhooks sem Content-Type correto
app.use(express.json({ strict: false }));
app.use(express.text({ type: '*/*' }));
app.use((req, res, next) => {
  if (typeof req.body === 'string') {
    try { req.body = JSON.parse(req.body); } catch { req.body = {}; }
  }
  if (req.body === undefined) req.body = {};
  next();
});

// CORS — permite que o quiz em evelynliu.com.br chame este endpoint
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Dashboard e rotas de gestão Meta exigem token (antes do static, senão o
// dashboard.html público vaza — e /api/meta-action permitiria a qualquer um
// pausar campanhas e mexer em orçamento)
app.use(
  ['/dashboard.html', '/dash', '/api/dash', '/api/meta-insights', '/api/meta-action', '/api/meta-budget', '/api/meta-duplicate'],
  requireDashToken
);

// Pesquisa de mercado (/pesquisa). Respostas e relatório ficam no Hub
// (/admin/pesquisa-mercado). Antes do static para /pesquisa cair na rota com
// cabeçalhos no-store/noindex.
app.use(require('./pesquisa/routes').createPesquisaRouter());

// Serve os arquivos estáticos da pasta public/
app.use(express.static(path.join(__dirname, '..', 'public')));

// ─── Rotas do funil ───────────────────────────────────────────────────────────

const funil = path.join(__dirname, '..', 'public', 'Funil');
const pub   = path.join(__dirname, '..', 'public');

// /raiz agora serve o funil CAKTO (checkout mais barato — pix 0%). Mesmo quiz de
// sempre; só o goOffer muda (Ticto→Cakto). Campanhas seguem apontando p/ /raiz.
// REVERTER: trocar 'quiz-cakto.html' de volta por 'quiz.html' (1 linha).
app.get('/raiz',       (req, res) => res.sendFile(path.join(pub,   'quiz-cakto.html')));
// Protótipo isolado: somente a etapa final da futura variante B. Não carrega
// quiz, tracking nem checkout; existe apenas para validação visual/editorial.
app.get('/raiz-B',     (req, res) => res.sendFile(path.join(pub,   'raiz-b.html')));
// /raiz-v2 preserva o fluxo anterior de canetas. /raiz-radar passa a ser a
// aquisição universal da Table com roteamento A/B/C: pré-consulta para A e
// A Primeira Ruptura para B/C, com ponte educativa mais longa na rota C.
app.get('/raiz-v2',    (req, res) => res.sendFile(path.join(pub,   'quiz-raiz-v2.html')));
app.get('/raiz-radar', (req, res) => res.sendFile(path.join(pub,   'quiz-ascensao-table.html')));
// Revisao das telas finais sem refazer o quiz: mesma pagina, com o resultado
// ja montado na rota pedida. noindex porque sao a mesma copy de /raiz-radar e
// nao podem competir com ela na busca; a pagina desliga o pixel sozinha.
app.get(['/raiz-radar-a', '/raiz-radar-b', '/raiz-radar-c'], (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(pub, 'quiz-ascensao-table.html'));
});
// Porta de entrada barata do método, enviada no D+1 depois do quiz 1 para quem
// não comprou o Protocolo Raiz. Página curta, sem quiz: vende só a conversa.
app.get('/sessao-raiz', (req, res) => res.sendFile(path.join(pub,   'sessao-raiz.html')));
app.get('/quiz',       (req, res) => res.redirect(301, '/raiz' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '')));
// Teste A/B da migração de pagamento: mesmo quiz, checkout CAKTO (cópia isolada).
// /raiz continua no Ticto; o tráfego que o Felipe direcionar pra cá vai pro Cakto.
app.get('/raiz-cakto', (req, res) => res.sendFile(path.join(pub,   'quiz-cakto.html')));
// Variante da VSL: cópia do /raiz-cakto (mesmo checkout Cakto) com VSL interpolada
// por perfil (Desconectada/Sobrevivência/Emocional/Restritiva) — ver injectVSL em quiz-vi.html.
app.get('/raiz-vi',    (req, res) => res.sendFile(path.join(pub,   'quiz-vi.html')));
// Teste de entrada do /raiz (dez/26): mesma oferta, checkout, pixel e slug
// 'raiz-cakto' do /raiz; muda só a tela de entrada e a ordem das perguntas 1 e 2.
// /raiz-a = "Quatro fomes" (casa com os anúncios da geladeira); /raiz-c = a
// primeira tela já é a pergunta 1. Leitura por UTM. noindex: cópias do /raiz.
app.get('/raiz-a', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(pub, 'quiz-raiz-a.html'));
});
app.get('/raiz-c', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(pub, 'quiz-raiz-c.html'));
});
// Google Ads (Search/YouTube): cópia do quiz-cakto (checkout CAKTO, mais barato).
// Slug isolado p/ separar o tráfego Google do Meta. Tracking/isolamento de
// métricas (evt_qc_cakto ainda conta como raiz-cakto) fica p/ a fase de tracking.
app.get('/raiz-google', (req, res) => res.sendFile(path.join(pub,   'quiz-google.html')));
// TikTok: cópia isolada (pixel TikTok, sem Meta), checkout CAKTO. channel:'tiktok'.
app.get('/raiz-tiktok', (req, res) => res.sendFile(path.join(pub,   'quiz-tiktok.html')));
app.get('/legal',      (req, res) => res.sendFile(path.join(funil, 'privacidade_termos_evelynliu.html')));
app.get('/mediakit',   (req, res) => res.sendFile(path.join(pub,   'mediakit.html')));
// Apresentação de palestras (substitui o PDF enviado a agências de palestrantes).
app.get('/palestras',  (req, res) => res.sendFile(path.join(pub,   'palestras.html')));
app.get(['/para-se-amar', '/paraseamar'], (req, res) => res.sendFile(path.join(pub, 'para-se-amar.html')));
app.get(['/acesso-para-se-amar', '/obrigado-para-se-amar'], (req, res) => res.sendFile(path.join(pub, 'acesso-para-se-amar.html')));
app.get('/acesso-doses-para-se-amar', (req, res) => res.sendFile(path.join(pub, 'acesso-doses-para-se-amar.html')));
app.get('/acesso-caderno-para-se-amar', (req, res) => res.sendFile(path.join(pub, 'acesso-caderno-para-se-amar.html')));
// Proposta comercial de palestra para a Alma Talks (noindex, fora do sitemap).
app.get('/alma-talks', (req, res) => res.sendFile(path.join(pub,   'alma-talks.html')));
app.get('/protocolo-raiz', (req, res) => res.sendFile(path.join(funil, 'protocolo_raiz_bio.html')));
// Reativação PR via WhatsApp (Hub): mesma página da bio, checkout próprio (Cakto vuq4djv).
app.get('/protocolo-raiz-r', (req, res) => res.sendFile(path.join(funil, 'protocolo_raiz_reativacao.html')));
app.get('/obrigado',           (req, res) => res.sendFile(path.join(funil, 'obrigado-protocolo-raiz.html')));
// Obrigado da Primeira Ruptura. A pagina antiga continua servindo /obrigado
// porque os checkouts dos funis antigos apontam para la e dizem Protocolo
// Raiz, que e o nome que aquelas compradoras viram.
app.get('/obrigado-primeira-ruptura', (req, res) => res.sendFile(path.join(funil, 'obrigado-primeira-ruptura.html')));

// ───── Mapa da Primeira Ruptura ─────────────────────────────────────────────
// O entregavel pago. A espinha dos sete dias vive em data/primeira-ruptura.json
// e o montador em src/primeiraRuptura.js; aqui sao so a pagina, a leitura por
// token e o salvamento das praticas.
//
// O token e opaco e sorteado na compra (pr:mapa:<token> -> radarId). NAO e o
// radarId na URL: ele tambem e `sck` no checkout e aparece em link de
// atribuicao, e link de atribuicao vaza para fora. Nenhum dado pessoal vai na
// query, so o token.
app.get('/mapa-primeira-ruptura', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(funil, 'mapa-primeira-ruptura.html'));
});

// `t=demo` monta o mapa com notas de exemplo, para revisar a estrutura sem
// precisar de uma compra real. Nao le nem escreve nada da cliente.
app.get('/api/pr/mapa', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  const t = String(req.query.t || '').trim();
  if (!t) return res.status(400).json({ error: 'token ausente' });

  if (t === 'demo') {
    return res.json(primeiraRuptura.montarMapa({ nome: null, scores: primeiraRuptura.SCORES_DEMO }));
  }

  const cru = await redisGet(`pr:mapa:${t}`);
  if (!cru) return res.status(404).json({ error: 'token desconhecido' });

  let ref;
  try { ref = JSON.parse(cru); } catch { return res.status(500).json({ error: 'registro ilegivel' }); }

  // As notas do Radar ficam em radar:<radarId>, gravadas no CompleteRegistration.
  // Se a compra veio sem passar pelo quiz (ou o registro expirou), o mapa ainda
  // tem de abrir: cai nas notas de exemplo e a dramaturgia dos sete dias
  // continua inteira. Entregar erro aqui seria entregar nada a quem pagou.
  let scores = null;
  let nomeRadar = null;
  if (ref.radar_id) {
    const r = await redisGet(`radar:${ref.radar_id}`);
    if (r) {
      try {
        const reg = JSON.parse(r) || {};
        scores = reg.scores || null;
        // O nome do quiz e como ELA se chama; o da Cakto e o do pagador, que as
        // vezes e o marido, a mae, ou vem em CAIXA ALTA do cadastro do cartao.
        nomeRadar = reg.nome || null;
      } catch {}
    }
  }
  if (!scores) console.warn(`[pr-mapa] ${t}: sem notas do Radar (radar_id=${ref.radar_id || 'ausente'}), caindo no exemplo`);

  // Primeira abertura fica registrada. Sem isto, "ela recebeu o mapa?" so tem
  // resposta por pratica escrita — e escrever no dia 1 da trabalho, entao zero
  // pratica era indistinguivel de zero entrega. Abrir e o sinal mais barato.
  if (!ref.aberto_em) {
    redisSet(`pr:mapa:${t}`, JSON.stringify({ ...ref, aberto_em: new Date().toISOString() }),
      'EX', 60 * 60 * 24 * 365).catch(() => {});
  }

  const mapa = primeiraRuptura.montarMapa({ nome: nomeRadar || ref.nome || null, scores: scores || primeiraRuptura.SCORES_DEMO });

  // Devolve o que ela ja escreveu, para o mapa nao parecer vazio num segundo
  // aparelho (o localStorage nao atravessa dispositivo).
  const praticas = {};
  for (const dia of mapa.dias) {
    const txt = await redisGet(`pr:pratica:${t}:${dia.n}`);
    if (txt) praticas[dia.n] = txt;
  }
  res.json({ ...mapa, praticas });
});

// O que ela escreve na pratica. Fica no servidor para ela reencontrar em outro
// aparelho, nao so no navegador em que digitou.
//
// A equipe PODE ler isto, mas a pagina nao diz isso a ela: amarrar a pratica a
// sessao transforma o exercicio em dever de casa e ela passa a escrever para
// ser avaliada em vez de para se enxergar. Decisao do Felipe em 22/10/2026.
// Segunda via de entrega. A pagina de obrigado chama isto com o id da lead que
// o Radar guardou no navegador, e revela o link do mapa na hora — sem depender
// de template aprovado nem da janela de 24h do WhatsApp.
// Conferencia das entregas do mapa. Nasceu da pergunta "sairam tres vendas,
// deu tudo certo?", que ate entao so tinha resposta no log do Railway.
//
// Telefone sempre mascarado: a pergunta e operacional e nao precisa do numero
// inteiro para ser respondida.
app.get('/api/pr/entregas', async (req, res) => {
  // Dois segredos aceitos, e a ordem importa.
  //
  // PR_DIAG_TOKEN existe para esta rota ser conferivel sem passar por aqui o
  // segredo interno compartilhado, que tambem autentica /webhook/* e permite
  // ESCRITA no Hub. Esta rota so le, e devolve telefone mascarado, entao ela
  // nao precisa de uma chave com esse poder: quem so quer conferir entrega
  // recebe um token descartavel e trocavel sozinho.
  const diag = process.env.PR_DIAG_TOKEN || null;
  const interno = process.env.HUB_WEBHOOK_SECRET || process.env.INTERNAL_WEBHOOK_SECRET || null;
  const recebido = req.headers['x-webhook-secret'] || req.query.secret || '';
  const ok = (diag && recebido === diag) || (interno && recebido === interno);
  if (!ok) return res.status(401).json({ ok: false, error: 'Nao autorizado' });

  res.set('Cache-Control', 'no-store');
  try {
    // keys() cru precisa da conexao pronta: lazyConnect + enableOfflineQueue:false
    // faz o comando estourar na hora quando o client ainda esta frio, que e o
    // estado logo depois de um deploy.
    const redis = await ensureRedisReady();
    const chaves = (await redis.keys('pr:mapa:*')).filter(k => !k.startsWith('pr:mapa:lead:'));
    const itens = [];
    for (const chave of chaves) {
      const cru = await redisGet(chave);
      if (!cru) continue;
      let ref; try { ref = JSON.parse(cru); } catch { continue; }
      const token = chave.slice('pr:mapa:'.length);
      const d = String(ref.phone || '').replace(/\D/g, '');

      // O mapa so e personalizado se as notas do Radar existirem. Sem elas ele
      // abre, mas com as de exemplo — e isso e invisivel para quem recebeu.
      let temNotas = false;
      if (ref.radar_id) {
        const r = await redisGet(`radar:${ref.radar_id}`);
        if (r) { try { temNotas = Boolean((JSON.parse(r) || {}).scores); } catch {} }
      }

      let praticas = 0;
      for (let dia = 1; dia <= 7; dia++) if (await redisGet(`pr:pratica:${token}:${dia}`)) praticas++;

      itens.push({
        token,
        criado_em: ref.at || null,
        telefone: d.length > 4 ? `****${d.slice(-4)}` : '****',
        tem_radar_id: Boolean(ref.radar_id),
        mapa_personalizado: temNotas,
        envio: ref.envio || 'desconhecido',   // anterior a 25/10 nao foi gravado
        envio_em: ref.envio_em || null,
        aberto: Boolean(ref.aberto_em),
        aberto_em: ref.aberto_em || null,
        faltando: ref.faltando || null,
        erro: ref.erro || null,
        praticas_escritas: praticas,
        url: `https://www.evelynliu.com.br/mapa-primeira-ruptura?t=${token}`,
      });
    }
    itens.sort((a, b) => String(b.criado_em || '').localeCompare(String(a.criado_em || '')));
    const resumo = {
      mapas: itens.length,
      sem_notas_do_radar: itens.filter(i => !i.mapa_personalizado).length,
      enviados: itens.filter(i => i.envio === 'enviado').length,
      em_sombra: itens.filter(i => i.envio === 'sombra').length,
      com_erro: itens.filter(i => i.envio === 'erro').length,
      anteriores_ao_registro: itens.filter(i => i.envio === 'desconhecido').length,
      abertos: itens.filter(i => i.aberto).length,
      nunca_abertos: itens.filter(i => !i.aberto).length,
    };
    res.json({ ok: true, resumo, itens: itens.slice(0, 50) });
  } catch (e) {
    console.error('[pr-entregas]', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Reenvio do mapa. Existe porque as tres primeiras vendas sairam antes de o
// desfecho do envio ser gravado, e nao da para saber se a mensagem chegou.
//
// DISPARA MENSAGEM PARA CLIENTE REAL, entao e seco por padrao: sem
// `confirmar: true` ele devolve o que FARIA e nao envia nada. Endpoint que
// manda WhatsApp a partir de um GET descuidado e acidente esperando acontecer.
app.post('/api/pr/reenviar', async (req, res) => {
  const diag    = process.env.PR_DIAG_TOKEN || null;
  const interno = process.env.HUB_WEBHOOK_SECRET || process.env.INTERNAL_WEBHOOK_SECRET || null;
  const recebido = req.headers['x-webhook-secret'] || req.body?.secret || '';
  if (!((diag && recebido === diag) || (interno && recebido === interno))) {
    return res.status(401).json({ ok: false, error: 'Nao autorizado' });
  }
  res.set('Cache-Control', 'no-store');

  const confirmar = req.body?.confirmar === true;
  const forcar    = req.body?.forcar === true;
  const pedidos   = Array.isArray(req.body?.tokens) ? req.body.tokens.map(String) : null;

  try {
    const redis = await ensureRedisReady();  // mesmo motivo do /api/pr/entregas
    const chaves = pedidos
      ? pedidos.map(t => `pr:mapa:${t}`)
      : (await redis.keys('pr:mapa:*')).filter(k => !k.startsWith('pr:mapa:lead:'));

    const plano = [];
    for (const chave of chaves) {
      const cru = await redisGet(chave);
      if (!cru) { plano.push({ token: chave.slice('pr:mapa:'.length), acao: 'pular', motivo: 'token desconhecido' }); continue; }
      let ref; try { ref = JSON.parse(cru); } catch { continue; }
      const token = chave.slice('pr:mapa:'.length);
      const d = String(ref.phone || '').replace(/\D/g, '');

      if (!d) { plano.push({ token, acao: 'pular', motivo: 'compra sem telefone' }); continue; }
      // Ja enviado nao e reenviado sem querer: so com `forcar`.
      if (ref.envio === 'enviado' && !forcar) {
        plano.push({ token, telefone: `****${d.slice(-4)}`, acao: 'pular', motivo: 'ja enviado em ' + (ref.envio_em || '?') });
        continue;
      }
      plano.push({ token, telefone: `****${d.slice(-4)}`, acao: 'enviar', envio_atual: ref.envio || 'desconhecido', _ref: ref });
    }

    const vaoSair = plano.filter(p => p.acao === 'enviar');
    if (!confirmar) {
      return res.json({
        ok: true, simulacao: true,
        aviso: 'Nada foi enviado. Repita com "confirmar": true para disparar.',
        enviaria: vaoSair.length,
        plano: plano.map(({ _ref, ...p }) => p),
      });
    }

    const base = 'https://www.evelynliu.com.br';
    const urlObrig = `${base}/obrigado-primeira-ruptura`;
    const resultado = [];
    for (const item of vaoSair) {
      const ref = item._ref;
      const urlMapa = `${base}/mapa-primeira-ruptura?t=${item.token}`;
      // O nome do quiz vence o do pagador, igual na pagina do mapa.
      let nome = ref.nome || null;
      if (ref.radar_id) {
        const r = await redisGet(`radar:${ref.radar_id}`);
        if (r) { try { nome = (JSON.parse(r) || {}).nome || nome; } catch {} }
      }
      try {
        const r = await enviarMapaPorWhatsapp({ phone: ref.phone, nome, urlMapa, urlObrig });
        await marcarEntrega(item.token, { envio: r?.shadow ? 'sombra' : 'enviado', faltando: r?.faltando || null, erro: null });
        resultado.push({ token: item.token, telefone: item.telefone, status: r?.shadow ? 'sombra' : 'enviado', faltando: r?.faltando || null });
      } catch (e) {
        await marcarEntrega(item.token, { envio: 'erro', erro: e.message.slice(0, 300) });
        resultado.push({ token: item.token, telefone: item.telefone, status: 'erro', erro: e.message.slice(0, 200) });
      }
      await sleep(1200); // nao despeja tudo de uma vez na instancia
    }
    res.json({ ok: true, simulacao: false, enviados: resultado.filter(r => r.status === 'enviado').length, resultado });
  } catch (e) {
    console.error('[pr-reenviar]', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ───── Dossiê da Primeira Ruptura ───────────────────────────────────────────
// Página do resultado do Radar, enviada por WhatsApp 15 min depois do quiz.
// Token opaco (pr:dossie:<token> → radarId), mesmo raciocínio do mapa.
const PREVIEW_PATH_RE = /\/raiz-radar-[abc]\/?(\?|#|$)/i;

app.get('/dossie-ruptura/:token', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(funil, 'dossie-ruptura.html'));
});

// Notas de revisão. Valores só em 1/2/4/5, que são os que o Radar produz —
// com 3 o classificador de identidade recusa o desenho.
const DOSSIE_DEMO = {
  nome: 'Mariana', identity_key: 'bill', identity_confidence: 'clear',
  scores: { body: 2, food: 1, resources: 4, knowledge: 4, awareness: 2, adaptability: 5 },
};

app.get('/api/pr/dossie', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  const t = String(req.query.t || '').trim();
  if (!t) return res.status(400).json({ error: 'token ausente' });

  // `t=demo&rota=A|B|C` revisa as três versões sem lead real.
  if (t === 'demo') {
    const rota = String(req.query.rota || 'B').toUpperCase();
    return res.json(dossieRuptura.montarDossie({ registro: { ...DOSSIE_DEMO, route: rota }, radarId: null }));
  }
  if (!/^[0-9a-f]{32}$/.test(t)) return res.status(404).json({ error: 'token desconhecido' });

  const cru = await redisGet(`pr:dossie:${t}`);
  if (!cru) return res.status(404).json({ error: 'token desconhecido' });
  let ref; try { ref = JSON.parse(cru); } catch { return res.status(500).json({ error: 'registro ilegivel' }); }

  let registro = null, lead = null;
  try { const r = await redisGet(`radar:${ref.radar_id}`); if (r) registro = JSON.parse(r); } catch {}
  try { const l = await redisGet(`lead:${ref.radar_id}`); if (l) lead = JSON.parse(l); } catch {}
  if (!registro || !registro.scores) {
    console.warn(`[dossie-pr] ${t}: sem notas do Radar (radar_id=${ref.radar_id})`);
    return res.status(404).json({ error: 'resultado expirado' });
  }

  // Primeira abertura: o sinal mais barato de que o dossiê chegou.
  if (!ref.aberto_em) {
    redisSet(`pr:dossie:${t}`, JSON.stringify({ ...ref, aberto_em: new Date().toISOString() }), 'KEEPTTL').catch(() => {});
    redisIncrStats('dossie_ruptura_aberto');
  }
  res.json(dossieRuptura.montarDossie({ registro, lead, radarId: ref.radar_id }));
});

app.get('/api/pr/meu-mapa', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const lid = String(req.query.lid || '').trim();
  if (!lid) return res.status(400).json({ error: 'lid ausente' });
  const token = await redisGet(`pr:mapa:lead:${lid}`);
  if (!token) return res.status(404).json({ error: 'sem mapa para esta lead' });
  res.json({ url: `/mapa-primeira-ruptura?t=${token}` });
});

app.post('/api/pr/pratica', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const t = String(req.body?.t || '').trim();
  const dia = Number(req.body?.dia);
  const texto = String(req.body?.texto ?? '');
  if (!t || t === 'demo' || !Number.isInteger(dia) || dia < 1 || dia > 7) {
    return res.status(400).json({ error: 'requisicao invalida' });
  }
  // Token tem de existir: sem isto qualquer um escreveria em qualquer chave.
  if (!(await redisGet(`pr:mapa:${t}`))) return res.status(404).json({ error: 'token desconhecido' });
  // Teto de tamanho. E campo de texto livre exposto na internet.
  await redisSet(`pr:pratica:${t}:${dia}`, texto.slice(0, 8000), 'EX', 60 * 60 * 24 * 365);
  res.json({ ok: true });
});
app.get('/obrigado-essential',    (req, res) => res.sendFile(path.join(funil, 'obrigado-essential.html')));
app.get('/obrigado-premium',      (req, res) => res.sendFile(path.join(funil, 'obrigado-premium.html')));
app.get('/obrigado-elite',        (req, res) => res.sendFile(path.join(funil, 'obrigado-elite.html')));
app.get('/obrigado-evelyn',       (req, res) => res.sendFile(path.join(funil, 'obrigado-evelyn.html')));
app.get('/obrigado-essential-pr', (req, res) => res.sendFile(path.join(funil, 'obrigado-essential-pr.html')));

// ─── Rotas de ofertas ─────────────────────────────────────────────────────────

const ofertas = path.join(__dirname, '..', 'public', 'Ofertas');

app.get('/oferta-essential-ju',      (req, res) => res.sendFile(path.join(ofertas, 'table-essential-ju.html')));
app.get('/oferta-essential-nati',    (req, res) => res.sendFile(path.join(ofertas, 'table-essential-nati.html')));
app.get('/oferta-essential-pr-ju',   (req, res) => res.sendFile(path.join(ofertas, 'table-essential-pr-ju.html')));
app.get('/oferta-essential-pr-nati', (req, res) => res.sendFile(path.join(ofertas, 'table-essential-pr-nati.html')));
app.get('/oferta-premium-ju',        (req, res) => res.sendFile(path.join(ofertas, 'table-premium-ju.html')));
app.get('/oferta-premium-nati',      (req, res) => res.sendFile(path.join(ofertas, 'table-premium-nati.html')));
app.get('/oferta-premium-pr-ju',     (req, res) => res.sendFile(path.join(ofertas, 'table-premium-pr-ju.html')));
app.get('/oferta-premium-pr-nati',   (req, res) => res.sendFile(path.join(ofertas, 'table-premium-pr-nati.html')));
app.get('/oferta-elite-ju',          (req, res) => res.sendFile(path.join(ofertas, 'table-elite-ju.html')));
app.get('/oferta-elite-nati',        (req, res) => res.sendFile(path.join(ofertas, 'table-elite-nati.html')));
app.get('/oferta-elite-pr-ju',       (req, res) => res.sendFile(path.join(ofertas, 'table-elite-pr-ju.html')));
app.get('/oferta-elite-pr-nati',     (req, res) => res.sendFile(path.join(ofertas, 'table-elite-pr-nati.html')));
app.get('/oferta-essential-isa',     (req, res) => res.sendFile(path.join(ofertas, 'table-essential-isa.html')));
app.get('/oferta-essential-pr-isa',  (req, res) => res.sendFile(path.join(ofertas, 'table-essential-pr-isa.html')));
app.get('/oferta-premium-isa',       (req, res) => res.sendFile(path.join(ofertas, 'table-premium-isa.html')));
app.get('/oferta-premium-pr-isa',    (req, res) => res.sendFile(path.join(ofertas, 'table-premium-pr-isa.html')));
app.get('/oferta-elite-isa',         (req, res) => res.sendFile(path.join(ofertas, 'table-elite-isa.html')));
app.get('/oferta-elite-pr-isa',      (req, res) => res.sendFile(path.join(ofertas, 'table-elite-pr-isa.html')));
// Table Friday 2026: Premium R$ 1.197 + Volta às Aulas da Table (30/01/2027).
// Link enviado pela Karina na conversa da Reativação do Hub; noindex.
// A Ruptura (turma de 8 semanas com a Evelyn, dez/26): página de venda e a
// página de obrigado/entrega (mesma URL na Cakto e no e-mail de acesso). noindex.
app.get('/ruptura', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(ofertas, 'ruptura.html'));
});
app.get(['/obrigado-ruptura', '/acesso-ruptura'], (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(funil, 'obrigado-ruptura.html'));
});
app.get('/table-friday',             (req, res) => res.sendFile(path.join(ofertas, 'table-friday.html')));
// Table Friday com a Evelyn: semestral R$ 6.000 / trimestral R$ 3.600, 3 vagas.
// Usada na venda para ex-pacientes da Evelyn (link da Karina); noindex.
// Table Friday com a equipe inteira (Evelyn + nutris clínicas): para as leads
// da Elena, que só vende e não acompanha. Mesma oferta e checkout do /table-friday.
app.get('/table-friday-equipe',      (req, res) => res.sendFile(path.join(ofertas, 'table-friday-equipe.html')));
app.get('/table-friday-com-evelyn-liu', (req, res) => res.sendFile(path.join(ofertas, 'table-friday-evelyn.html')));
app.get('/obrigado-premium-pr',   (req, res) => res.sendFile(path.join(funil, 'obrigado-premium-pr.html')));
app.get('/obrigado-elite-pr',     (req, res) => res.sendFile(path.join(funil, 'obrigado-elite-pr.html')));
app.get('/forms',      (req, res) => res.sendFile(path.join(funil, 'formulario-pre-sessao.html')));
// Segundo filtro do /raiz-radar. Nao repete o que o quiz ja levantou: pede so
// relato aberto, historico de modalidades e disponibilidade.
app.get('/pre-consulta', (req, res) => res.sendFile(path.join(funil, 'formulario-pre-consulta-v2.html')));
app.get('/onboardinge',(req, res) => res.sendFile(path.join(funil, 'plano-acao-emocional.html')));
app.get('/onboardings',(req, res) => res.sendFile(path.join(funil, 'plano-acao-sobrevivencia.html')));
app.get('/onboardingr',(req, res) => res.sendFile(path.join(funil, 'plano-acao-restritiva.html')));
app.get('/onboardingd',(req, res) => res.sendFile(path.join(funil, 'plano-acao-desconectada.html')));
app.get('/proximo-passo', (req, res) => res.sendFile(path.join(funil, 'pagina_vendas_rmkt.html')));
app.get('/rmkt',       (req, res) => res.redirect(301, '/proximo-passo' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '')));
app.get('/links',      (req, res) => res.sendFile(path.join(funil, 'links-bio.html')));
// Botão principal da bio desde 06/12/2026: três perguntas que montam a mensagem
// do WhatsApp. Nada é enviado para cá além da contagem anônima abaixo.
app.get('/comece',     (req, res) => res.sendFile(path.join(funil, 'comece.html')));
// Funil da primeira consulta com a Evelyn (R$ 600, dez/2026): as mesmas três
// perguntas da bio, página centrada nela, frase própria no WhatsApp do inbound
// (o agente entra no modo consulta_evelyn). Obrigado = depois do pagamento na
// InfinitePay, com o botão para a Karina agendar.
app.get('/consulta-evelyn',          (req, res) => res.sendFile(path.join(funil, 'consulta-evelyn.html')));
app.get('/obrigado-consulta-evelyn', (req, res) => res.sendFile(path.join(funil, 'obrigado-consulta-evelyn.html')));
app.get('/table',      (req, res) => res.sendFile(path.join(funil, 'site_table.html')));
app.get('/conversa',   (req, res) => res.sendFile(path.join(funil, 'formulario_captacao_table.html')));
// Google Ads (Search fundo de funil): versão enxuta do /conversa — sem mapeamento
// longo, direto pra conversa com a nutri. Mesmo backend (/api/captacao/conversa).
app.get('/conversa-google', (req, res) => res.sendFile(path.join(funil, 'formulario_conversa_google.html')));
app.get('/evelyn',     (req, res) => res.sendFile(path.join(funil, 'formulario_consulta_evelyn.html')));
// Quiz "Qual é a sua cor?" — funil do ebook "A Cor de Cada Pessoa".
// Página de resultado = página de venda do ebook.
app.get('/cores',      (req, res) => res.sendFile(path.join(pub,   'cores.html')));
// Página de obrigado do ebook Cores: hospeda o PDF p/ download.
app.get('/acesso-ebook', (req, res) => res.sendFile(path.join(pub, 'acesso-ebook.html')));
// Página de vendas dedicada do ebook (hero + narrativa + oferta).
app.get('/livro',      (req, res) => res.sendFile(path.join(pub, 'livro.html')));
// Bio pré-links: 2 caminhos (Nutrição Comportamental | Evelyn e as Cores).
app.get('/bio',        (req, res) => res.sendFile(path.join(pub, 'bio.html')));
// Sub-menu das Cores: fazer o teste (/cores) ou conhecer o livro (/livro).
app.get('/as-cores',   (req, res) => res.sendFile(path.join(pub, 'as-cores.html')));

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Aplica hash SHA-256 em uma string normalizada (lowercase + trim).
 * Retorna null se o valor for falsy.
 */
function sha256(value) {
  if (!value) return null;
  return crypto
    .createHash('sha256')
    .update(String(value).toLowerCase().trim())
    .digest('hex');
}

/**
 * Remove tudo que não for dígito e garante o DDI 55 na frente.
 * Ex: "11999999999" → "5511999999999"
 */
function normalizePhone(raw) {
  if (!raw) return null;
  let digits = String(raw).replace(/\D/g, '');
  // Testar só o prefixo quebra DDD 55 (Santa Maria/RS): 55999887766 ja parece
  // ter pais e fica sem ele. Numero brasileiro com pais tem 12 ou 13 digitos,
  // entao o que vem com 11 ou menos e local, inclusive o que comeca com 55.
  if (digits.length <= 11) digits = '55' + digits;
  return digits;
}

// Chave canonica de telefone, IDENTICA ao pr_phone_key do Hub:
// 55 + DDD + ultimos 8 digitos. Colapsa o 9o digito de proposito — a mesma
// pessoa digita "(11) 98082-9196" no quiz e "11 8082-9196" no formulario, e com
// comparacao exata a ponte entre os dois quebrava em silencio.
//
// Usada so pelo indice reverso do Radar. O `quiz:perfil:` continua indexado por
// normalizePhone porque ja existem 180 dias de chaves gravadas assim; trocar a
// regra la orfanaria todas elas de uma vez.
function phoneKey(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.length === 10 || d.length === 11) return '55' + d.slice(0, 2) + d.slice(-8);
  if (d.startsWith('55') && d.length >= 12) return d.slice(0, 4) + d.slice(-8);
  return null;
}

/**
 * Extrai o primeiro nome de uma string "Nome Sobrenome".
 */
function firstName(fullName) {
  if (!fullName) return null;
  return String(fullName).trim().split(/\s+/)[0];
}

/**
 * Pega o IP real do usuário, considerando o proxy do Railway
 * que injeta o IP original no header x-forwarded-for.
 */
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    // Pode vir como "IP1, IP2, IP3" — o primeiro é o cliente real
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || null;
}

// ─── Métricas diárias (série temporal p/ dashboard /dash) ────────────────────
//
// Contadores por dia (fuso de São Paulo) em metrics:{YYYY-MM-DD}:{nome}.
// Fire-and-forget: falha de Redis nunca afeta a rota que instrumenta.
// TTL 400 dias — histórico de ~13 meses para comparações ano a ano.

function spDate(ts = Date.now()) {
  // en-CA → formato YYYY-MM-DD direto
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(ts);
}

async function metricsIncr(name, n = 1) {
  const amount = Math.round(Number(n));
  if (!amount) return;
  try {
    const key = `metrics:${spDate()}:${name}`;
    const redis = getRedis();
    await redis.incrby(key, amount);
    await redis.expire(key, 60 * 60 * 24 * 400);
  } catch {}
}

// Autenticação simples por token para dashboard e rotas de gestão Meta.
// Token via ?token= ou header x-dash-token; valor em DASH_TOKEN (ou HEALTH_TOKEN).
function requireDashToken(req, res, next) {
  const expected = process.env.DASH_TOKEN || process.env.HEALTH_TOKEN;
  if (!expected) return res.status(500).json({ error: 'DASH_TOKEN não configurado no servidor.' });
  const got = req.query.token || req.headers['x-dash-token'];
  if (got !== expected) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

// ─── Pixel próprio do /raiz-v2 ────────────────────────────────────────────────
// A V2 roda na conta de anúncios da LIA (1351521745339326) com pixel próprio,
// para não misturar o sinal de conversão com o do funil principal. O id fica
// hardcoded por decisão; o token é segredo e só pode viver em env.
const PIXEL_RAIZ_V2 = '519946826343805';

function ehRaizV2(body = {}) {
  return [body.slug, body.source, body.content_name, body.funnel]
    .some(v => /raiz-v2|raiz-radar|radar-table/i.test(String(v || '')));
}

/**
 * Radar Table (/raiz-radar), especificamente.
 *
 * Existe porque ehRaizV2 decide DUAS coisas que agora divergem: qual pixel
 * recebe o evento, e se o SDR e acordado. O Radar passou para o pixel
 * principal, mas continua NAO acordando o SDR — concluir o quiz sozinho nao
 * pode virar abordagem comercial, so o clique no convite vira.
 */
function ehRadarTable(body = {}) {
  return [body.slug, body.source, body.content_name, body.funnel]
    .some(v => /raiz-radar|radar-table/i.test(String(v || '')));
}

/**
 * Valor da oferta, fixo no servidor de proposito: nao confia em valor vindo
 * do cliente. Precisa ser por funil porque o mesmo endpoint de
 * InitiateCheckout atende oito paginas. A Primeira Ruptura subiu para 127 em
 * 20/10/2026; o Protocolo Raiz dos funis antigos continua a 97, entao um
 * numero global so estaria certo para um deles.
 */
function valorDaOferta(body = {}) {
  if (ehRadarTable(body)) return 127;
  // A Sessao Raiz custa 67 e mandava esse valor no corpo desde sempre; o
  // servidor descartava e reportava 97 para a Meta.
  if (String(body.source || '') === 'sessao-raiz') return 67;
  return 97;
}

/**
 * Par pixel+token do funil que originou o evento. Para a V2 sem
 * RAIZ_V2_CAPI_TOKEN devolve accessToken null de propósito: quem chama tem de
 * PULAR o envio. Cair no token principal mandaria o evento da V2 para o pixel
 * principal, que é exatamente o que a separação existe para evitar.
 */
function credenciaisCapi(body) {
  // Radar Table usa o pixel PRINCIPAL desde 18/10/2026, por decisao do Felipe.
  // Dois motivos: zero variavel nova no Railway — RAIZ_V2_CAPI_TOKEN nunca foi
  // configurado e o CAPI da V2 vinha sendo pulado em silencio ha semanas — e o
  // Radar herda um dataset com EMQ 9,3 em vez de nascer frio em zero.
  // A separacao de pixel continua valendo para o /raiz-v2, que e outro funil.
  if (!ehRaizV2(body) || ehRadarTable(body)) {
    return { pixelId: process.env.META_PIXEL_ID, accessToken: process.env.META_CAPI_TOKEN, v2: false };
  }
  return { pixelId: PIXEL_RAIZ_V2, accessToken: process.env.RAIZ_V2_CAPI_TOKEN || null, v2: true };
}

// ─── Rota CAPI ────────────────────────────────────────────────────────────────

const RADAR_EVENT_NAMES = new Set([
  'page_view','quiz_started','question_answered','capture_viewed','lead_submitted',
  'result_viewed','preconsult_started','preconsult_requested','checkout_started',
]);

// Telemetria própria do Radar. A página manda somente marcos anônimos; este
// backend remove qualquer campo extra e assina o envio ao Hub. Assim o segredo
// interno nunca aparece no navegador e nenhuma resposta do quiz é armazenada.
app.post('/api/radar-event', (req, res) => {
  if (/bot|crawler|spider|preview|facebookexternalhit|whatsapp/i.test(String(req.headers['user-agent'] || ''))) {
    return res.status(202).json({ ok: true, ignored: 'bot' });
  }
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const eventName = String(b.event_name || '').slice(0, 40);
  const eventId = String(b.event_id || '').slice(0, 120);
  const sessionId = String(b.session_id || '').slice(0, 120);
  if (!RADAR_EVENT_NAMES.has(eventName) || !eventId || !sessionId) {
    return res.status(400).json({ ok: false, error: 'Evento inválido' });
  }
  const keep = {};
  for (const key of ['lead_sck','milestone','route','lowest_pillar','highest_pillar','identity_key','identity_confidence',
    'utm_source','utm_medium','utm_campaign','utm_content','utm_term','device_type',
    'occurred_at','page_version']) {
    if (b[key] != null) keep[key] = String(b[key]).slice(0, 250);
  }
  for (const key of ['question_number','fit_score','readiness_score','elapsed_ms']) {
    if (b[key] != null && Number.isFinite(Number(b[key]))) keep[key] = Number(b[key]);
  }
  hubSync.enviarRadarEvento(getRedis, { event_id: eventId, session_id: sessionId, event_name: eventName, ...keep });
  res.status(202).json({ ok: true });
});

app.post('/api/capi', async (req, res) => {
  console.log('[CAPI] Payload recebido:', JSON.stringify(req.body, null, 2));

  // Extrai apenas os campos permitidos — profile, profileName, scores,
  // qualification e respostas são ignorados intencionalmente: dados sensíveis
  // de saúde/perfil psicológico que não devem trafegar para a Meta.
  const {
    nome,
    email,
    whats,
    fbc,
    fbp,
    external_id,       // SHA-256 do email — gerado no browser, não rehashear
    lead_event_id,
    pageview_event_id,
    event_name,
    content_name,
    content_category,  // ViewContent do dossiê envia o perfil aqui
    perfil,
    tier,
    event_source_url,
    lid,               // token opaco do dossiê — permite enriquecimento via Redis
  } = req.body;

  // Série diária p/ dashboard (fire-and-forget)
  metricsIncr('evt_' + (event_name || 'Lead')).catch(() => {});

  // Separação de canal pelo content_name que cada front já envia — nenhuma
  // página precisou mudar e nada disso altera o que vai para a Meta:
  //   QuizView   → landing do quiz (o dossiê também manda ViewContent)
  //   RmktPage   → página de remarketing (/proximo-passo)
  //   ProtocoloRaiz → CTA da página de remarketing
  const evt = event_name || '';
  if (evt === 'ViewContent' && content_name === 'QuizView') {
    metricsIncr('evt_QuizView').catch(() => {});
  }
  if (evt === 'ViewContent' && content_name === 'RmktPage') {
    metricsIncr('evt_RmktPageView').catch(() => {});
  }
  if (evt === 'InitiateCheckout' && content_name === 'ProtocoloRaiz') {
    metricsIncr('evt_RmktCTA').catch(() => {});
  }
  // Cadastro por perfil — a fatia de cada perfil no topo do funil
  if (evt === 'CompleteRegistration') {
    const letra = perfilLetra(req.body.perfil);
    if (letra) metricsIncr(`evt_CompleteRegistration_${letra}`).catch(() => {});
    // QuizComplete por slug → base da conversão QuizComplete→checkout no /tictovscakto
    const slug = String(req.body.slug || '');
    if (slug === 'raiz-cakto') metricsIncr('evt_qc_cakto').catch(() => {});
    else if (slug === 'raiz-vi') metricsIncr('evt_qc_vi').catch(() => {});
  }

  // Perfil do quiz (E/R/S/A) indexado por telefone: o formulário de pré-sessão
  // é preenchido depois e não conhece o perfil — é aqui que ele fica disponível
  // para o Hub gravar em leads.profile e medir venda por perfil.
  if ((event_name || '') === 'CompleteRegistration') {
    const perfilPhone = normalizePhone(req.body.whats);
    const perfilVal = String(req.body.perfil || '').trim().toUpperCase();
    if (perfilPhone && perfilVal) {
      getRedis().set(
        `quiz:perfil:${perfilPhone}`,
        JSON.stringify({ perfil: perfilVal, tier: req.body.tier || null, at: new Date().toISOString() }),
        'EX', 60 * 60 * 24 * 180 // 180 dias — cobre a distância entre quiz e pré-sessão
      ).catch(e => console.error('[perfil-persist] Redis:', e.message));
    }
  }

  // Resultado do Radar, indexado pelo MESMO id que vira `sck` no checkout da
  // Cakto. E daqui que o mapa da Primeira Ruptura nasce: sem as seis notas
  // guardadas, a venda chega e nao ha de onde montar nada.
  // Nada disto vai para a Meta — custom_data leva so content_name/category.
  if ((event_name || '') === 'CompleteRegistration' && ehRadarTable(req.body)) {
    const radarId = req.body.quiz_lead_event_id || req.body.lead_event_id || null;
    const notas = req.body.pillar_scores;
    if (radarId && notas && typeof notas === 'object') {
      const registro = {
        scores:          notas,
        route:           req.body.commercial_route || null,
        fit_score:       Number(req.body.fit_score) || 0,
        readiness_score: Number(req.body.readiness_score) || 0,
        lowest_pillar:   req.body.lowest_pillar  || null,
        highest_pillar:  req.body.highest_pillar || null,
        // A identidade que ela LEU no resultado. Calculada no front com as
        // respostas de confirmação, que não chegam aqui: sem guardar a chave,
        // o dossiê teria de recalcular e poderia mostrar outro nome.
        identity_key:        req.body.identity_key || null,
        identity_confidence: req.body.identity_confidence || null,
        nome:            req.body.nome || null,
        phone:           normalizePhone(req.body.whats) || null,
        at:              new Date().toISOString(),
      };
      getRedis().set(
        `radar:${radarId}`,
        JSON.stringify(registro),
        'EX', 60 * 60 * 24 * 180 // 180 dias: cobre a distancia entre quiz e compra
      ).catch(e => console.error('[radar-persist] Redis:', e.message));

      // Indice reverso por telefone. O /forms e preenchido depois da compra,
      // nao conhece o radarId e nao recebe `lid` — sem esta chave o card da
      // pre-consulta nasce sem as seis notas, e o formulario e obrigado a
      // repetir perguntas que o Radar ja fez.
      const chaveTel = phoneKey(registro.phone);
      if (chaveTel) {
        getRedis().set(
          `radar:phone:${chaveTel}`,
          radarId,
          'EX', 60 * 60 * 24 * 180
        ).catch(e => console.error('[radar-persist] indice por telefone:', e.message));
      }

      console.log(`[radar-persist] ${radarId} rota=${registro.route} baixo=${registro.lowest_pillar} tel=${chaveTel ? 'ok' : 'ausente'}`);

      // Dossiê de 15 min (src/dossieRuptura.js). Agenda sempre; quem decide se
      // sai de verdade é o sweep, pela RADAR_DOSSIE_ENABLED.
      if (!PREVIEW_PATH_RE.test(String(req.body.event_source_url || ''))) {
        dossieRuptura.agendarDossie(getRedis(), {
          radarId, phone: registro.phone, nome: registro.nome, route: registro.route,
        }).then(r => console.log(`[dossie-pr] ${radarId}: ${r.agendado ? 'agendado' : 'nao agendado (' + r.motivo + ')'}`))
          .catch(e => console.error('[dossie-pr] agendar:', e.message));
      }
    }
  }

  // SDR forward só no CompleteRegistration: único momento com perfil+respostas+qualificação completos.
  // V2: sem SDR nem dossiê, mas o contato vai para o banco de leads do Hub.
  if ((req.body.event_name || 'Lead') === 'CompleteRegistration' && ehRaizV2(req.body)) {
    hubSync.enviarLeadV2(getRedis, req.body);
  }
  if ((req.body.event_name || 'Lead') === 'CompleteRegistration' && !ehRaizV2(req.body)) {
    forwardToSDR(req.body).catch(err =>
      console.error('[SDR-forward] Erro ao encaminhar para o SDR:', err.message)
    );
    // Sequência pós-quiz: agenda a mensagem de 4h (regras de parada no sweep)
    scheduleQuizSequence(req.body).catch(() => {});
  }

  // Fase 2 — persiste lead no Redis para enriquecimento do Purchase CAPI.
  // Gravado no evento Lead: aqui req.body.lead_event_id === _leadEventId do quiz,
  // exatamente o valor enviado em tracking.src do checkout Ticto (join key correto).
  // Bloco ADITIVO e ISOLADO: não toca o envio do Lead à Meta (escrita fire-and-forget).
  if ((req.body.event_name || 'Lead') === 'Lead' && req.body.lead_event_id) {
    const leadRecord = {
      lead_event_id: req.body.lead_event_id,
      nome:          req.body.nome        || null, // para first_name no /api/lead-context
      email:         req.body.email       || null,
      phone:         req.body.whats       || null,
      external_id:   req.body.external_id || null,
      fbc:           req.body.fbc         || null,
      fbp:           req.body.fbp         || null,
      channel:       req.body.channel     || null,  // 'tiktok'/'google' → atribuição de canal no webhook Cakto
      // Funil de origem. O Purchase chega por webhook, onde não há como saber
      // de qual quiz a pessoa veio — e /raiz-v2 tem pixel próprio. Sem isto
      // gravado aqui, a venda do Radar iria para o pixel do funil principal.
      funnel:        ehRadarTable(req.body) ? 'raiz-radar'
                     : ehRaizV2(req.body) ? 'raiz-v2' : (req.body.slug || null),
      ttclid:        req.body.ttclid      || null,  // TikTok click id (Purchase server-side)
      ttp:           req.body.ttp         || null,  // TikTok cookie _ttp
      gclid:         req.body.gclid       || null,  // Google click id → import de conversão offline (Cakto→Google)
      // IP e user agent DO COMPRADOR, capturados aqui porque este req é o
      // browser dele. O Purchase chega depois por webhook do gateway, onde o
      // req é do servidor da Ticto/Cakto — sem guardar agora, o Purchase vai
      // à Meta sem os dois parâmetros e o EMQ dele fica abaixo dos demais.
      client_ip:     getClientIp(req) || null,
      client_ua:     req.headers['user-agent'] || null,
      // De qual anuncio a lead veio. O Meta so entrega ultimo toque dentro da
      // janela e nao expoe anuncio que ajudou sem levar o credito; guardando
      // aqui, a venda que chega por webhook (join por sck = lead_event_id) pode
      // ser atribuida ao criativo pelo nosso proprio dado.
      // `first` = primeiro toque, `latest` = ultimo. Null enquanto os anuncios
      // nao carregarem utm_content={{ad.name}}&utm_term={{ad.id}} no link.
      attribution:   req.body.attribution || null,
      saved_at:      new Date().toISOString(),
    };
    getRedis().set(
      `lead:${req.body.lead_event_id}`,
      JSON.stringify(leadRecord),
      'EX', 60 * 60 * 24 * 90  // 90 dias
    ).catch(e => console.error('[Lead-persist] Redis write error:', e.message));
    console.log(`[Lead-persist] Lead salvo: ${req.body.lead_event_id} / ${req.body.email}`);
  }

  // Credenciais via variáveis de ambiente
  const cred = credenciaisCapi(req.body);
  const PIXEL_ID    = cred.pixelId;
  const CAPI_TOKEN  = cred.accessToken;

  if (cred.v2 && !CAPI_TOKEN) {
    // 200 de propósito: a página não deve quebrar por falta de um segredo de
    // servidor. O pixel do browser já registrou o evento.
    console.warn('[CAPI] raiz-v2 sem RAIZ_V2_CAPI_TOKEN — evento nao enviado.');
    return res.json({ ok: true, skipped: 'raiz_v2_capi_token_ausente' });
  }
  if (!PIXEL_ID || !CAPI_TOKEN) {
    console.error('[CAPI] META_PIXEL_ID ou META_CAPI_TOKEN não configurados.');
    return res.status(500).json({ ok: false, error: 'Credenciais da Meta não configuradas no servidor.' });
  }

  // ── Enriquecimento via lid (dossiê) ─────────────────────────────────────────
  // Quando o browser não tem email/phone (ex: ViewContent do dossiê),
  // o servidor faz lookup no Redis usando o lid para montar user_data completo.

  let _email = email, _whats = whats, _nome = nome,
      _fbc = fbc, _fbp = fbp, _external_id = external_id;

  if (lid && (!email || !whats)) {
    const enriched = await enrichFromLid(lid, { phone: whats, em: email, fn: firstName(nome), fbc, fbp });
    _email       = _email       || enriched.em;
    _whats       = _whats       || enriched.phone;
    _fbc         = _fbc         || enriched.fbc;
    _fbp         = _fbp         || enriched.fbp;
    _external_id = _external_id || enriched.external_id;
  }

  // ── Monta user_data ─────────────────────────────────────────────────────────

  const phoneNormalized = normalizePhone(_whats);

  const user_data = {
    em:          sha256(_email),
    ph:          sha256(phoneNormalized),
    fn:          sha256(firstName(_nome)),
    external_id: _external_id || sha256(_email),
    client_ip_address: getClientIp(req),
    client_user_agent: req.headers['user-agent'] || null,
  };

  if (_fbc) user_data.fbc = _fbc;
  if (_fbp) user_data.fbp = _fbp;

  // Remove chaves com valor null para não poluir o payload
  Object.keys(user_data).forEach(k => {
    if (user_data[k] === null || user_data[k] === undefined) {
      delete user_data[k];
    }
  });

  // ── Monta o evento ───────────────────────────────────────────────────────────

  // event_name vem do frontend (ViewContent no page-load, Lead no QuizCompleted).
  // Default 'Lead' por retrocompatibilidade. Page-load não cria mais Lead espúrio.
  const resolvedEventName = event_name || 'Lead';

  const event = {
    event_name:        resolvedEventName,
    event_time:        Math.floor(Date.now() / 1000),   // timestamp unix em segundos
    action_source:     'website',
    event_source_url:  event_source_url || 'https://www.evelynliu.com.br/raiz',
    event_id:          lead_event_id || null,            // deduplicação com pixel browser
    user_data,
  };
  // custom_data por tipo de evento
  // LGPD / Meta policy: perfil e tier são dados psicológicos sensíveis — nunca enviar à Meta
  if (content_name || content_category) {
    event.custom_data = {};
    if (content_name)     event.custom_data.content_name     = content_name;
    if (content_category) event.custom_data.content_category = content_category;
  }
  // value/currency: paridade com o pixel browser, senão o par não deduplica.
  if (resolvedEventName === 'InitiateCheckout') {
    event.custom_data = event.custom_data || {};
    event.custom_data.value = valorDaOferta(req.body);
    event.custom_data.currency = 'BRL';
  }
  // Lead não é receita, mas a Meta recusa o dado de moeda quando vem ausente ou
  // malformado. Vai com valor 0: formato válido e ROAS intacto.
  if (resolvedEventName === 'Lead') {
    event.custom_data = event.custom_data || {};
    event.custom_data.value = 0;
    event.custom_data.currency = 'BRL';
  }

  // Remove event_id se não veio (evita enviar null)
  if (!event.event_id) delete event.event_id;

  // ── Chama a API da Meta ──────────────────────────────────────────────────────

  const url = `https://graph.facebook.com/v21.0/${PIXEL_ID}/events?access_token=${CAPI_TOKEN}`;

  const dataEvents = [event];

  // PageView server-side — pareado com browser via pageview_event_id
  // Só no fluxo de page load (ViewContent/QuizView). Mesmo user_data → fbc+fbp
  // presentes → EMQ elevado para tráfego vindo de anúncio.
  if (resolvedEventName === 'ViewContent' && pageview_event_id) {
    dataEvents.push({
      event_name:       'PageView',
      event_time:       Math.floor(Date.now() / 1000),
      action_source:    'website',
      event_source_url: event_source_url || 'https://www.evelynliu.com.br/raiz',
      event_id:         pageview_event_id,
      user_data,
    });
  }

  // QuizCompleted é browser-only (audiences). Sem par server-side.

  const metaPayload = {
    data: dataEvents,
  };

  // test_event_code — só incluído se a variável existir e não estiver vazia.
  // Em produção, deixe META_TEST_EVENT_CODE ausente ou vazia no ambiente.
  const TEST_CODE = process.env.META_TEST_EVENT_CODE;
  if (TEST_CODE) metaPayload.test_event_code = TEST_CODE;

  // Isolamento Google/TikTok: a origem já fez Redis + contagem interna acima;
  // aqui apenas NÃO envia à Meta CAPI (esses funis são isolados do Meta).
  if (['google', 'tiktok'].includes(String(req.body.channel || '').toLowerCase())) {
    console.log('[CAPI] Origem isolada (' + req.body.channel + ') — envio à Meta pulado.');
    return res.json({ ok: true, skipped: 'meta_isolated' });
  }

  console.log('[CAPI] Enviando para a Meta:', JSON.stringify(metaPayload, null, 2));

  try {
    const metaRes = await fetch(url, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(metaPayload),
    });

    const metaJson = await metaRes.json();

    if (!metaRes.ok) {
      console.error('[CAPI] Erro da Meta:', JSON.stringify(metaJson, null, 2));
      return res.status(500).json({ ok: false, error: 'Erro retornado pela Meta CAPI.', meta_response: metaJson });
    }

    console.log('[CAPI] Sucesso! fbtrace_id:', metaJson.fbtrace_id);
    console.log('[CAPI] Resposta completa:', JSON.stringify(metaJson, null, 2));

    return res.json({ ok: true, meta_response: metaJson });

  } catch (err) {
    console.error('[CAPI] Erro de rede ao chamar a Meta:', err.message);
    return res.status(500).json({ ok: false, error: 'Falha de conexão com a Meta CAPI.', detail: err.message });
  }
});

// ─── Captação Table → SDR direto ─────────────────────────────────────────────

function toArray(value) {
  if (Array.isArray(value)) return value.filter(Boolean);
  if (!value) return [];
  return [value];
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function whatsappPlausivel(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length !== 12 && d.length !== 13) return false;
  const ddd = Number(d.slice(2, 4));
  return ddd >= 11 && ddd <= 99;
}

function normalizeCaptacaoLead(body = {}) {
  const phone = normalizePhone(body.whats || body.whatsapp || body.WhatsApp || '');
  const historico = toArray(body.historico);
  const saude = toArray(body.saude);
  const qualificacao = body.qualificacao && typeof body.qualificacao === 'object'
    ? body.qualificacao
    : null;

  return {
    nome: body.nome || body.Nome || 'Lead',
    whatsapp: phone,
    whats: phone,
    temperatura: body.temperatura || qualificacao?.tier || 'desconhecida',
    score: body.score || qualificacao?.score || '0',
    qualificacao,
    oqueMaisPesa: body.oqueMaisPesa || body.dores || '',
    dores: body.dores || body.oqueMaisPesa || '',
    historico: historico.join(', '),
    saude: saude.join(', '),
    comprometimento: body.comprometimento || '',
    maiorDificuldade: body.maiorDificuldade || body.dificuldade || '',
    dificuldade: body.dificuldade || body.maiorDificuldade || '',
    utm: body.utm || {},
    attribution: sanitizeAttribution(body.attribution),
    event_id: body.event_id || crypto.randomUUID(),
    event_time: Number(body.event_time) || Math.floor(Date.now() / 1000),
    source: body.source || 'formulario_captacao_table_clinic',
    created_at: body.created_at || new Date().toISOString(),
  };
}

async function reserveCaptacaoEvent(eventId) {
  const key = `captacao:event:${eventId}`;
  try {
    const result = await getRedis().eval(
      `local current = redis.call('GET', KEYS[1])
       if not current then redis.call('SET', KEYS[1], 'processing', 'EX', ARGV[1]); return 'new' end
       if current == 'failed' then redis.call('SET', KEYS[1], 'processing', 'EX', ARGV[1]); return 'retry' end
       if current == 'capi_failed' then return 'capi_retry' end
       return current`,
      1, key, 24 * 60 * 60
    );
    return result;
  } catch {
    const current = captacaoEventStates.get(eventId);
    if (!current || current === 'failed') {
      captacaoEventStates.set(eventId, 'processing');
      setTimeout(() => captacaoEventStates.delete(eventId), 24 * 60 * 60 * 1000).unref?.();
      return current === 'failed' ? 'retry' : 'new';
    }
    return current === 'capi_failed' ? 'capi_retry' : current;
  }
}

async function setCaptacaoEventState(eventId, state) {
  captacaoEventStates.set(eventId, state);
  await redisSet(`captacao:event:${eventId}`, state, 'EX', 24 * 60 * 60);
}

function trackingLog(record) {
  console.log(JSON.stringify({ scope: 'conversa_tracking', ...sanitizeLogRecord(record) }));
}

function isAllowedConversationOrigin(req) {
  if (process.env.NODE_ENV !== 'production') return true;
  const origin = req.get('origin');
  return Boolean(origin && CONVERSA_ALLOWED_ORIGINS.includes(origin));
}

async function sendConversationLeadCapi({ leadData, req }) {
  if (['development', 'test'].includes(process.env.NODE_ENV) && !process.env.META_TEST_EVENT_CODE) {
    return { skipped: 'non_production' };
  }
  const token = process.env.META_CAPI_TOKEN;
  if (!token) return { skipped: 'missing_configuration' };

  const attribution = leadData.attribution || {};
  const userData = normalizeAndHashUserData({
    phone: leadData.whatsapp,
    name: leadData.nome,
    externalId: leadData.whatsapp,
  });
  if (attribution.fbp) userData.fbp = attribution.fbp;
  if (attribution.fbc) userData.fbc = attribution.fbc;
  const ip = req ? getClientIp(req) : null;
  const userAgent = req ? req.get('user-agent') : null;
  if (ip) userData.client_ip_address = ip;
  if (userAgent) userData.client_user_agent = userAgent;

  const customData = { content_name: 'Conversa' };
  ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'].forEach((key) => {
    if (attribution[key]) customData[key] = attribution[key];
  });
  const payload = {
    data: [{
      // Tem de ser o MESMO nome que o browser dispara, senao o Meta para de
      // deduplicar e passa a contar dois eventos por cadastro.
      event_name: CONVERSA_CONVERSION_EVENT,
      event_time: leadData.event_time,
      event_id: leadData.event_id,
      action_source: 'website',
      event_source_url: 'https://www.evelynliu.com.br/conversa',
      user_data: userData,
      custom_data: customData,
    }],
  };
  if (process.env.META_TEST_EVENT_CODE) payload.test_event_code = process.env.META_TEST_EVENT_CODE;

  const delays = [0, 400, 1200];
  let lastError;
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt]) await sleep(delays[attempt]);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(`https://graph.facebook.com/v21.0/${CONVERSA_PIXEL_ID}/events?access_token=${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const json = await response.json().catch(() => ({}));
      const retryable = response.status === 429 || response.status >= 500;
      trackingLog({
        event_name: 'Lead', event_id: leadData.event_id, time: new Date().toISOString(),
        environment: process.env.NODE_ENV || 'development', success: response.ok,
        meta_status: response.status, fbtrace_id: json.fbtrace_id || null,
        match_fields: Object.fromEntries(['ph', 'fn', 'ln', 'external_id', 'fbp', 'fbc'].map(key => [key, Boolean(userData[key])])),
        attempt: attempt + 1,
      });
      if (response.ok) return { ok: true, fbtrace_id: json.fbtrace_id || null };
      lastError = new Error(json?.error?.message || `Meta HTTP ${response.status}`);
      if (!retryable) break;
    } catch (error) {
      lastError = error;
      trackingLog({
        event_name: 'Lead', event_id: leadData.event_id, time: new Date().toISOString(),
        environment: process.env.NODE_ENV || 'development', success: false,
        validation_reason: error.name === 'AbortError' ? 'timeout' : 'network_error', attempt: attempt + 1,
      });
    } finally {
      clearTimeout(timeout);
    }
  }
  return { ok: false, error: lastError?.message || 'meta_failed' };
}

async function forwardCaptacaoToSDR(leadData) {
  const SDR_URL = process.env.SDR_LEAD_WEBHOOK_URL || 'https://table-production-07c5.up.railway.app/webhook/lead';
  const SDR_SECRET = process.env.SDR_WEBHOOK_SECRET;

  if (!SDR_SECRET) {
    throw new Error('SDR_WEBHOOK_SECRET não configurado');
  }

  const retryDelays = [0, 1500, 4000];
  let lastError;

  for (let attempt = 0; attempt < retryDelays.length; attempt++) {
    if (retryDelays[attempt]) await sleep(retryDelays[attempt]);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    try {
      const sdrRes = await fetch(SDR_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-secret': SDR_SECRET },
        body: JSON.stringify(leadData),
        signal: controller.signal,
      });
      const text = await sdrRes.text();
      if (!sdrRes.ok) {
        throw new Error(`SDR respondeu ${sdrRes.status}: ${text.slice(0, 300)}`);
      }

      let sdrPayload = null;
      try { sdrPayload = text ? JSON.parse(text) : null; } catch {}
      if (sdrPayload?.activated !== true) {
        const reason = sdrPayload?.reason || sdrPayload?.error || 'activation_not_confirmed';
        throw new Error(`SDR não confirmou ativação: ${reason}`);
      }

      console.log(`[captacao/conversa] SDR ativou lead — event_id=${leadData.event_id}`);
      return sdrPayload;
    } catch (err) {
      lastError = err;
      console.warn(`[captacao/conversa] tentativa ${attempt + 1} falhou — event_id=${leadData.event_id}`);
    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastError;
}

// Solicitacao de pre-consulta vinda do /pre-consulta (segundo filtro do
// /raiz-radar). Monta o card em "A Agendar" no Hub e pede que a Karina seja
// avisada — este caminho NAO passa pelo agente de SDR, entao ninguem avisaria.
//
// O contato nunca vem do formulario: vem de lead:{lid}, gravado no evento Lead
// do quiz. Telefone em campo de formulario seria redigitavel e redigitavel e
// errado; e na URL seria PII em query string.
const HISTORICO_ROTULO = {
  dieta:'Dieta restritiva ou low carb', jejum:'Jejum intermitente',
  nutri:'Nutricionista convencional', nutri_comp:'Nutrição comportamental',
  psi:'Psicólogo ou psiquiatra', remedio:'Medicação prescrita',
  coach:'Coach ou programa online', cirurgia:'Cirurgia bariátrica',
  nenhum:'Ainda não tentou nada',
};
const TURNO_ROTULO = { manha:'manhã', tarde:'tarde', noite:'noite' };
const DIA_ROTULO = { seg:'segunda', ter:'terça', qua:'quarta', qui:'quinta', sex:'sexta', sab:'sábado', dom:'domingo' };
const soConhecidos = (v, mapa) => (Array.isArray(v) ? v : []).filter(x => mapa[x]);

app.post('/api/pre-consulta/solicitar', async (req, res) => {
  const { lid, dificuldade, historico, turnos, dias } = req.body || {};
  const texto = String(dificuldade || '').trim();
  const hist = soConhecidos(historico, HISTORICO_ROTULO);
  const turnosOk = soConhecidos(turnos, TURNO_ROTULO);
  const diasOk = soConhecidos(dias, DIA_ROTULO);

  if (texto.length < 40 || !hist.length || !turnosOk.length || !diasOk.length) {
    return res.status(400).json({ ok: false, error: 'Preencha relato, histórico e disponibilidade.' });
  }

  let lead = null;
  try {
    const raw = lid ? await redisGet(`lead:${lid}`) : null;
    if (raw) lead = JSON.parse(raw);
  } catch { /* segue sem contexto */ }

  const telefone = lead?.phone ? normalizePhone(lead.phone) : null;
  if (!telefone) {
    console.warn(`[pre-consulta] sem telefone para lid=${lid} — solicitação não encaminhada`);
    return res.status(409).json({ ok: false, error: 'Não encontramos seu cadastro. Refaça o Radar, por favor.' });
  }

  const disponibilidade = `${turnosOk.map(t => TURNO_ROTULO[t]).join(' / ')} — ${diasOk.map(d => DIA_ROTULO[d]).join(', ')}`;

  // De qual anuncio ela veio. Fica no briefing porque e o unico campo que a
  // Karina le de fato; o objeto cru vai junto para o Hub poder usar depois.
  const attr = lead.attribution?.first || {};
  const campanha = [attr.utm_campaign, attr.utm_content].filter(Boolean).join(' / ');

  const payload = {
    nome: lead.nome || 'Lead',
    telefone,
    email: lead.email || null,
    source: 'radar_table_pre_consulta',
    origin: 'Radar Table',
    temperatura: 'hot',
    maiorDificuldade: texto,
    historico: hist.map(h => HISTORICO_ROTULO[h]),
    turno: disponibilidade,
    notificar_karina: true,
    attribution: lead.attribution || null,
    briefing: [
      'Pré-consulta solicitada pelo Radar Table (quiz + formulário).',
      `Disponibilidade: ${disponibilidade}`,
      `Já tentou: ${hist.map(h => HISTORICO_ROTULO[h]).join(', ')}`,
      ...(campanha ? [`Veio de: ${campanha}`] : []),
      '',
      'Nas palavras dela:',
      texto,
    ].join('\n'),
    created_at: new Date().toISOString(),
  };

  // Pediu a conversa: a Karina assume, e o dossiê de 15 min viraria ruído.
  dossieRuptura.cancelarDossie(getRedis(), telefone).catch(() => {});

  // Responde antes de falar com o Hub: a pessoa nao pode ficar olhando spinner
  // por causa da latencia de outro servico.
  res.json({ ok: true });

  const HUB = process.env.HUB_HANDOFF_URL || 'https://crm.tableclinic.com.br/webhook/handoff-agendamento';
  const SECRET = process.env.HUB_WEBHOOK_SECRET || process.env.INTERNAL_WEBHOOK_SECRET;
  try {
    const r = await fetch(HUB, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': SECRET || '' },
      body: JSON.stringify(payload),
    });
    console.log(`[pre-consulta] ${payload.nome} (${telefone}) → Hub status ${r.status}`);
  } catch (e) {
    console.error(`[pre-consulta] Hub inalcançável para ${telefone}: ${e.message}`);
  }
});

app.post('/api/captacao/conversa', async (req, res) => {
  const isTrackedConversation = !req.body?.source || req.body.source === 'formulario_captacao_table_clinic';
  if (isTrackedConversation && !isAllowedConversationOrigin(req)) {
    trackingLog({ event_name: CONVERSA_CONVERSION_EVENT, event_id: req.body?.event_id, time: new Date().toISOString(), success: false, validation_reason: 'origin_not_allowed' });
    return res.status(403).json({ ok: false, error: 'Origem não permitida.' });
  }
  if (isTrackedConversation) {
    const validation = validateLeadTracking(req.body || {});
    if (!validation.ok) {
      trackingLog({ event_name: req.body?.event_name, event_id: req.body?.event_id, time: new Date().toISOString(), success: false, validation_reason: validation.errors.join(',') });
      return res.status(400).json({ ok: false, error: 'Payload de tracking inválido.', reasons: validation.errors });
    }
  }
  const leadData = normalizeCaptacaoLead(req.body || {});

  if (!leadData.nome || leadData.nome === 'Lead' || !leadData.whatsapp) {
    return res.status(400).json({ ok: false, error: 'Nome e WhatsApp são obrigatórios.' });
  }
  // Normalizar nao e validar: o formulario prefixa 55 em qualquer coisa. Numero
  // torto passava ate a Z-API recusar o envio, e o lead morria em silencio.
  // Celular BR: 55 + DDD (11-99) + 8 ou 9 digitos.
  if (!whatsappPlausivel(leadData.whatsapp)) {
    trackingLog({ event_name: CONVERSA_CONVERSION_EVENT, event_id: leadData.event_id, time: new Date().toISOString(), success: false, validation_reason: 'whatsapp_implausivel' });
    return res.status(400).json({ ok: false, error: 'WhatsApp inválido. Informe DDD e número completo.' });
  }

  const reservation = await reserveCaptacaoEvent(leadData.event_id);
  if (reservation === 'confirmed') {
    trackingLog({ event_name: CONVERSA_CONVERSION_EVENT, event_id: leadData.event_id, time: new Date().toISOString(), success: true, idempotency: 'duplicate_confirmed' });
    return res.json({ ok: true, duplicate: true, event_id: leadData.event_id });
  }
  if (reservation === 'processing') {
    return res.status(409).json({ ok: false, retryable: true, event_id: leadData.event_id, error: 'Evento em processamento.' });
  }
  if (reservation === 'capi_retry') {
    await setCaptacaoEventState(leadData.event_id, 'confirmed');
    if (isTrackedConversation) {
      sendConversationLeadCapi({ leadData, req }).then(async capi => {
        if (capi.ok === false) await setCaptacaoEventState(leadData.event_id, 'capi_failed');
      }).catch(() => setCaptacaoEventState(leadData.event_id, 'capi_failed'));
    }
    return res.json({ ok: true, duplicate: true, event_id: leadData.event_id, capi: isTrackedConversation ? 'queued' : 'not_tracked' });
  }

  try {
    await forwardCaptacaoToSDR(leadData);
    await redisDel(`captacao:failed:${leadData.event_id}`);
    await setCaptacaoEventState(leadData.event_id, 'confirmed');
    // Conta só o lead novo e confirmado — duplicata e retry de CAPI saem antes
    // daqui, então o contador não infla com reenvio do mesmo formulário.
    metricsIncr('conversa_lead').catch(() => {});
    if (isTrackedConversation) {
      sendConversationLeadCapi({ leadData, req }).then(async capi => {
        if (capi.ok === false) await setCaptacaoEventState(leadData.event_id, 'capi_failed');
      }).catch(() => setCaptacaoEventState(leadData.event_id, 'capi_failed'));
    }
    trackingLog({ event_name: CONVERSA_CONVERSION_EVENT, event_id: leadData.event_id, time: new Date().toISOString(), success: true, idempotency: reservation });
    return res.json({ ok: true, event_id: leadData.event_id, capi: isTrackedConversation ? 'queued' : 'not_tracked' });
  } catch (err) {
    await setCaptacaoEventState(leadData.event_id, 'failed');
    console.error('[captacao/conversa] falha ao encaminhar para SDR');
    await redisSet(
      `captacao:failed:${leadData.event_id}`,
      JSON.stringify({ leadData, error: err.message, failed_at: new Date().toISOString() }),
      'EX',
      7 * 24 * 60 * 60
    );
    return res.status(502).json({ ok: false, error: 'Falha ao encaminhar lead para o SDR.' });
  }
});

// ─── Formulário pré-sessão → Hub CRM direto ─────────────────────────────────

function normalizePreSessaoPayload(body = {}) {
  return {
    nome: body.nome || body.name || '',
    telefone: normalizePhone(body.telefone || body.whats || body.whatsapp || body.phone || ''),
    email: body.email || null,
    dificuldade_hoje: body.dificuldade_hoje || '',
    sentimento_inicial: body.sentimento_inicial || '',
    historico: toArray(body.historico),
    padrao_abandono: body.padrao_abandono || '',
    saude: toArray(body.saude),
    saude_outro: body.saude_outro || '',
    objetivo: toArray(body.objetivo),
    uma_coisa: body.uma_coisa || '',
    rotina: body.rotina || '',
    horario: body.horario || '',
    observacoes: body.observacoes || '',
    origem: body.origem || 'formulario_pre_sessao',
    // Preservado para o reenvio do drain: um payload ja gravado em
    // `pre_sessao:failed:*` chega aqui com o radar anexado, e normalizar sem
    // esta linha o descartaria justamente na tentativa que deu certo.
    radar: body.radar || null,
    event_id: body.event_id || crypto.randomUUID(),
    created_at: body.created_at || new Date().toISOString(),
  };
}

async function forwardPreSessaoToHub(payload) {
  const HUB_URL = process.env.HUB_PRE_SESSAO_WEBHOOK_URL || 'https://crm.tableclinic.com.br/webhook/pre-sessao';
  const HUB_SECRET = process.env.HUB_WEBHOOK_SECRET || process.env.INTERNAL_WEBHOOK_SECRET;
  if (!HUB_SECRET) throw new Error('HUB_WEBHOOK_SECRET não configurado');

  const retryDelays = [0, 1500, 4000];
  let lastError;
  for (let attempt = 0; attempt < retryDelays.length; attempt++) {
    if (retryDelays[attempt]) await sleep(retryDelays[attempt]);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    try {
      const hubRes = await fetch(HUB_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-secret': HUB_SECRET },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const text = await hubRes.text();
      if (!hubRes.ok) {
        throw new Error(`Hub respondeu ${hubRes.status}: ${text.slice(0, 300)}`);
      }
      console.log(`[pre-sessao] Hub ok — ${payload.nome} (${payload.telefone})`);
      return text;
    } catch (err) {
      lastError = err;
      console.warn(`[pre-sessao] tentativa ${attempt + 1} falhou: ${err.message}`);
    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastError;
}

// Recupera o perfil do quiz (E/R/S/A) pelo telefone, gravado no CompleteRegistration.
// Sem perfil o Hub não consegue medir venda por perfil — mas nunca bloqueia o envio.
async function attachPerfilDoQuiz(payload) {
  try {
    if (!payload.telefone) return payload;
    const raw = await redisGet(`quiz:perfil:${payload.telefone}`);
    if (!raw) return payload;
    const rec = JSON.parse(raw);
    if (rec?.perfil) {
      payload.perfil = rec.perfil;
      if (rec.tier) payload.tier = rec.tier;
    }
  } catch (e) {
    console.warn('[pre-sessao] perfil do quiz indisponível:', e.message);
  }
  return payload;
}

// Recupera o resultado do Radar (as seis notas, a rota e os pilares extremos)
// pelo telefone, via indice reverso gravado no CompleteRegistration do quiz.
//
// E esta ponte que permite o formulario ser curto: `rotina`, `objetivo` e
// `padrao_abandono` eram perguntas que o Radar JA faz (Q3/Q10, Q12 e Q6), e
// so estavam sendo repetidas porque o resultado nao chegava ao card.
//
// Nunca bloqueia o envio. Sem Radar — lead que veio do quiz antigo, ou que
// comprou por fora — o formulario segue exatamente como seguia antes.
async function attachRadarDoQuiz(payload) {
  try {
    const chave = phoneKey(payload.telefone);
    if (!chave) return payload;
    const radarId = await redisGet(`radar:phone:${chave}`);
    if (!radarId) return payload;
    const raw = await redisGet(`radar:${radarId}`);
    if (!raw) return payload;
    const rec = JSON.parse(raw);
    if (rec && rec.scores && typeof rec.scores === 'object') {
      payload.radar = {
        scores:         rec.scores,
        route:          rec.route || null,
        lowest_pillar:  rec.lowest_pillar || null,
        highest_pillar: rec.highest_pillar || null,
        at:             rec.at || null,
      };
    }
  } catch (e) {
    console.warn('[pre-sessao] radar do quiz indisponível:', e.message);
  }
  return payload;
}

// GET aqui só existe para não falhar em silêncio: um POST para o domínio sem
// www vira 301, o navegador reenvia como GET e o formulário morria com 404
// sem ninguém saber. Agora a resposta diz o que aconteceu.
app.get('/api/pre-sessao', (req, res) => res.status(405).json({
  ok: false,
  error: 'Use POST em https://www.evelynliu.com.br/api/pre-sessao (com www).',
}));

app.post('/api/pre-sessao', async (req, res) => {
  const payload = await attachRadarDoQuiz(
    await attachPerfilDoQuiz(normalizePreSessaoPayload(req.body || {}))
  );

  if (!payload.nome || !payload.telefone) {
    console.warn('[pre-sessao] recusado sem nome/telefone:', JSON.stringify(req.body || {}).slice(0, 300));
    return res.status(400).json({ ok: false, error: 'Nome e WhatsApp são obrigatórios.' });
  }

  // Guarda ANTES de encaminhar: o formulário não existe em nenhum outro lugar,
  // e já perdemos respostas por depender só do repasse ao Hub.
  await redisSet(
    `pre_sessao:recebido:${payload.event_id}`,
    JSON.stringify({ payload, recebido_em: new Date().toISOString(), origem_http: req.headers.origin || req.headers.referer || null }),
    'EX', 90 * 24 * 60 * 60
  );

  try {
    await forwardPreSessaoToHub(payload);
    return res.json({ ok: true, event_id: payload.event_id });
  } catch (err) {
    console.error('[pre-sessao] falha ao encaminhar para Hub:', err.message);
    await redisSet(
      `pre_sessao:failed:${payload.event_id}`,
      JSON.stringify({ payload, error: err.message, failed_at: new Date().toISOString() }),
      'EX',
      7 * 24 * 60 * 60
    );
    return res.status(502).json({ ok: false, error: 'Falha ao encaminhar formulário para o CRM.' });
  }
});

// Tudo que o formulário de pré-sessão recebeu, para conferência quando alguém
// diz "preenchi e não apareceu no CRM". Protegido pelo token do dash.
app.get('/api/dash/pre-sessao', async (req, res) => {
  try {
    const redis = getRedis();
    const recebidos = [];
    for (const key of await redis.keys('pre_sessao:recebido:*')) {
      const raw = await redisGet(key);
      if (raw) { try { recebidos.push(JSON.parse(raw)); } catch {} }
    }
    const falhas = [];
    for (const key of await redis.keys('pre_sessao:failed:*')) {
      const raw = await redisGet(key);
      if (raw) { try { falhas.push(JSON.parse(raw)); } catch {} }
    }
    recebidos.sort((a, b) => String(b.recebido_em).localeCompare(String(a.recebido_em)));
    res.json({ total: recebidos.length, pendentes: falhas.length, recebidos: recebidos.slice(0, 200), falhas });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Vendas que a Cakto entregou, por produto, e se o Purchase foi à Meta.
//
// A pergunta que isto responde é "a Sessão Raiz chega aqui?": se o produto não
// aparece na lista, a Cakto não está chamando este webhook para ele (cadastro
// no painel), e nenhum ajuste de código resolve. Se aparece com
// capi_sent_at nulo, o problema é nosso.
app.get('/api/dash/cakto-vendas', requireDashToken, async (req, res) => {
  try {
    const redis = getRedis();
    const compras = [];
    for (const key of await redis.keys('cakto:purchase:*')) {
      const raw = await redisGet(key);
      if (!raw) continue;
      try {
        const c = JSON.parse(raw);
        compras.push({
          transaction_id: c.transaction_id, criado_em: c.created_at,
          produto: c.produto || c.product_name || c.offer_name || null,
          offer_id: c.offer_id, valor: c.value,
          join_key: c.src_lead_id || null,
          capi_enviado_em: c.capi_sent_at || null, capi_pixel: c.capi_pixel || null,
        });
      } catch { /* registro corrompido não derruba o diagnóstico */ }
    }
    compras.sort((a, b) => String(b.criado_em).localeCompare(String(a.criado_em)));
    const porProduto = {};
    for (const c of compras) {
      const k = c.produto || '(sem nome)';
      porProduto[k] = porProduto[k] || { vendas: 0, com_capi: 0, sem_capi: 0, valor: 0 };
      porProduto[k].vendas++;
      porProduto[k][c.capi_enviado_em ? 'com_capi' : 'sem_capi']++;
      porProduto[k].valor += Number(c.valor || 0);
    }
    res.json({
      total: compras.length,
      capi_ligado: process.env.CAKTO_PURCHASE_CAPI_ENABLED === 'true',
      raiz_v2_token: Boolean(process.env.RAIZ_V2_CAPI_TOKEN),
      por_produto: porProduto,
      compras: compras.slice(0, 200),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Reprocessa formulários pré-sessão que falharam ao encaminhar para o Hub.
// Roda periodicamente; ao ter sucesso, remove a chave de falha do Redis.
let drainingPreSessao = false;
async function drainFailedPreSessao() {
  if (drainingPreSessao) return;
  drainingPreSessao = true;
  try {
    const keys = await getRedis().keys('pre_sessao:failed:*');
    if (!keys.length) return;
    console.log(`[pre-sessao] drain: ${keys.length} pendente(s)`);
    for (const key of keys) {
      const raw = await redisGet(key);
      if (!raw) { await redisDel(key); continue; }
      let payload;
      try { payload = JSON.parse(raw).payload; } catch { await redisDel(key); continue; }
      if (!payload) { await redisDel(key); continue; }
      try {
        await forwardPreSessaoToHub(payload);
        await redisDel(key);
        console.log(`[pre-sessao] drain ok — ${payload.nome} (${payload.telefone})`);
      } catch (err) {
        console.warn(`[pre-sessao] drain ainda falhando para ${key}: ${err.message}`);
      }
    }
  } catch (err) {
    console.error('[pre-sessao] drain erro:', err.message);
  } finally {
    drainingPreSessao = false;
  }
}

// Reprocessa leads de captação (/conversa) que falharam ao encaminhar para o
// SDR. Roda periodicamente; ao ter sucesso, remove a chave de falha do Redis.
let drainingCaptacao = false;
async function drainFailedCaptacao() {
  if (drainingCaptacao) return;
  drainingCaptacao = true;
  try {
    const keys = await getRedis().keys('captacao:failed:*');
    if (!keys.length) return;
    console.log(`[captacao/conversa] drain: ${keys.length} pendente(s)`);
    for (const key of keys) {
      const raw = await redisGet(key);
      if (!raw) { await redisDel(key); continue; }
      let pending;
      try { pending = JSON.parse(raw); } catch { await redisDel(key); continue; }
      const leadData = pending.leadData;
      if (!leadData) { await redisDel(key); continue; }
      const reservation = await reserveCaptacaoEvent(leadData.event_id);
      if (reservation === 'confirmed') { await redisDel(key); continue; }
      if (reservation !== 'retry' && reservation !== 'new') continue;
      try {
        await forwardCaptacaoToSDR(leadData);
        await redisDel(key);
        await setCaptacaoEventState(leadData.event_id, 'confirmed');
        const tracked = leadData.source === 'formulario_captacao_table_clinic';
        const capi = tracked ? await sendConversationLeadCapi({ leadData, req: null }) : { skipped: 'not_tracked' };
        if (tracked && capi.ok === false) await setCaptacaoEventState(leadData.event_id, 'capi_failed');
        console.log(`[captacao/conversa] drain ok — event_id=${leadData.event_id}`);
      } catch (err) {
        await setCaptacaoEventState(leadData.event_id, 'failed');
        await redisSet(
          key,
          JSON.stringify({
            ...pending,
            error: err.message,
            attempts: (pending.attempts || 0) + 1,
            last_attempt_at: new Date().toISOString(),
          }),
          'EX',
          7 * 24 * 60 * 60
        );
        console.warn(`[captacao/conversa] drain ainda falhando para ${key}: ${err.message}`);
      }
    }
  } catch (err) {
    console.error('[captacao/conversa] drain erro:', err.message);
  } finally {
    drainingCaptacao = false;
  }
}

// ─── Rota Purchase (webhook Infinitepay → Meta CAPI) ─────────────────────────

// Webhook de compra da InfinitePay. NAO MANDA MAIS NADA PARA A META desde
// 17/10/2026, a pedido do Felipe.
//
// A InfinitePay processa UPSELL (planos de acompanhamento e Evelyn), nao o
// Protocolo Raiz — o PR entra por Cakto e Ticto, que seguem enviando. A regra
// agora e: so venda de PR bate no Meta.
//
// A hipotese do Felipe era fraca, mas o codigo a sustentou. Tres upsells num
// dia produziam MUITO mais que tres eventos de compra:
//   - o Purchase daqui NAO tinha email nem telefone com hash, so IP e user
//     agent. A Meta casa isso por IP, que e grosseiro — e atribuicao grosseira
//     foi o que grudou uma venda num anuncio PAUSADO.
//   - a pagina de obrigado disparava outro Purchase, SEM eventID, entao os
//     dois NAO deduplicavam: a mesma venda contava duas vezes, com valor alto.
//   - e sem guarda de recarga: cada F5 na pagina gerava mais uma.
//
// O endpoint continua existindo e respondendo 200: a InfinitePay precisa disso
// para nao reenviar, e o log segue sendo a trilha de conferencia da conciliacao.
//
// Para religar, nao reponha como estava. Precisa de user_data com email e
// telefone com hash, e de eventID compartilhado com a pagina.
app.post('/api/purchase', async (req, res) => {
  const { paid_amount, transaction_nsu, order_nsu } = req.body || {};
  const value = typeof paid_amount === 'number' ? paid_amount / 100 : null;
  console.log(`[PURCHASE] InfinitePay recebida (NAO enviada a Meta): `
    + `nsu=${transaction_nsu || '-'} pedido=${order_nsu || '-'} valor=${value != null ? `R$${value}` : '-'}`);
  return res.json({ ok: true, enviado_meta: false, motivo: 'upsell_silenciado' });
});

app.get('/api/meta-insights', async (req, res) => {
  const period = req.query.period || 'today';
  const level  = req.query.level  || 'campaign';
  const preset = PERIOD_MAP[period];

  if (!preset) {
    return res.status(400).json({ error: `period inválido. Use: ${Object.keys(PERIOD_MAP).join(', ')}` });
  }
  if (!VALID_LEVELS.includes(level)) {
    return res.status(400).json({ error: `level inválido. Use: ${VALID_LEVELS.join(', ')}` });
  }

  const token     = process.env.META_ADS_ACCESS_TOKEN;
  const accountId = process.env.META_AD_ACCOUNT_ID;
  if (!token || !accountId) {
    return res.status(500).json({ error: 'META_ADS_ACCESS_TOKEN ou META_AD_ACCOUNT_ID não configurados.' });
  }

  try {
    const baseParams = { date_preset: preset, limit: 200 };

    // Visão geral (account) — sempre buscada
    const overviewJson = await metaFetch(`act_${accountId}/insights`, {
      ...baseParams, level: 'account', fields: INSIGHTS_FIELDS,
    });
    const overview = parseInsight(overviewJson.data?.[0]);

    // Rows por level solicitado
    let rows = [];
    if (level !== 'account') {
      const levelFields = {
        campaign: `campaign_id,campaign_name,${INSIGHTS_FIELDS}`,
        adset:    `campaign_id,campaign_name,adset_id,adset_name,${INSIGHTS_FIELDS}`,
        ad:       `campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,${INSIGHTS_FIELDS}`,
      }[level];

      const [rowsJson, statuses] = await Promise.all([
        metaFetch(`act_${accountId}/insights`, { ...baseParams, level, fields: levelFields }),
        getCampaignStatuses(),
      ]);

      rows = (rowsJson.data || []).map(d => {
        const base = {
          campaignId:   d.campaign_id,
          campaignName: d.campaign_name,
          status:       statuses[d.campaign_id] || 'UNKNOWN',
          ...parseInsight(d),
        };
        if (level === 'adset' || level === 'ad') {
          base.adsetId   = d.adset_id;
          base.adsetName = d.adset_name;
        }
        if (level === 'ad') {
          base.adId   = d.ad_id;
          base.adName = d.ad_name;
        }
        return base;
      }).sort((a, b) => b.spend - a.spend);
    }

    return res.json({ period, level, overview, rows });

  } catch (err) {
    console.error('[meta-insights]', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ─── Ações de gestão ──────────────────────────────────────────────────────────

const VALID_ENTITY_TYPES   = ['campaign', 'adset', 'ad'];
const VALID_ACTIONS        = ['ACTIVE', 'PAUSED'];
const VALID_BUDGET_TYPES   = ['daily', 'lifetime'];
const VALID_DUP_TYPES      = ['campaign', 'adset'];

// Helper para PATCH/POST na entidade
async function metaPatch(entityId, params) {
  const token = process.env.META_ADS_ACCESS_TOKEN;
  const qs    = new URLSearchParams({ ...params, access_token: token });
  const url   = `https://graph.facebook.com/v21.0/${entityId}?${qs}`;
  const res   = await fetch(url, { method: 'POST' }); // Meta usa POST para updates
  const json  = await res.json();
  if (!res.ok) throw new Error(json.error?.message || `Meta API error ${res.status}`);
  return json;
}

async function metaPost(path, body) {
  const token = process.env.META_ADS_ACCESS_TOKEN;
  const url   = `https://graph.facebook.com/v21.0/${path}`;
  const res   = await fetch(url, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ ...body, access_token: token }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error?.message || `Meta API error ${res.status}`);
  return json;
}

// POST /api/meta-action — pausar ou ativar entidade
app.post('/api/meta-action', async (req, res) => {
  const { entity_type, entity_id, action } = req.body || {};

  if (!VALID_ENTITY_TYPES.includes(entity_type)) return res.status(400).json({ ok: false, error: 'entity_type inválido.' });
  if (!entity_id)                                 return res.status(400).json({ ok: false, error: 'entity_id obrigatório.' });
  if (!VALID_ACTIONS.includes(action))            return res.status(400).json({ ok: false, error: 'action inválida. Use ACTIVE ou PAUSED.' });

  const token = process.env.META_ADS_ACCESS_TOKEN;
  if (!token) return res.status(500).json({ ok: false, error: 'Token não configurado.' });

  console.log(`[meta-action] ${new Date().toISOString()} | ${entity_type} ${entity_id} → ${action}`);

  try {
    await metaPatch(entity_id, { status: action });
    // Invalida cache de status
    campaignsCache = { data: null, at: 0 };
    return res.json({ ok: true });
  } catch (err) {
    console.error('[meta-action] erro:', err.message);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/meta-budget — atualizar orçamento
app.post('/api/meta-budget', async (req, res) => {
  const { entity_type, entity_id, budget_type, amount } = req.body || {};

  if (!['campaign', 'adset'].includes(entity_type)) return res.status(400).json({ ok: false, error: 'entity_type deve ser campaign ou adset.' });
  if (!entity_id)                                    return res.status(400).json({ ok: false, error: 'entity_id obrigatório.' });
  if (!VALID_BUDGET_TYPES.includes(budget_type))     return res.status(400).json({ ok: false, error: 'budget_type deve ser daily ou lifetime.' });
  if (!amount || isNaN(Number(amount)) || Number(amount) <= 0)
    return res.status(400).json({ ok: false, error: 'amount inválido (em centavos, ex: 5000 = R$50).' });

  const token = process.env.META_ADS_ACCESS_TOKEN;
  if (!token) return res.status(500).json({ ok: false, error: 'Token não configurado.' });

  const field = budget_type === 'daily' ? 'daily_budget' : 'lifetime_budget';
  console.log(`[meta-budget] ${new Date().toISOString()} | ${entity_type} ${entity_id} | ${field}=${amount}`);

  try {
    await metaPatch(entity_id, { [field]: String(Math.round(Number(amount))) });
    return res.json({ ok: true });
  } catch (err) {
    console.error('[meta-budget] erro:', err.message);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/meta-duplicate — duplicar campanha ou conjunto
app.post('/api/meta-duplicate', async (req, res) => {
  const { entity_type, entity_id } = req.body || {};

  if (!VALID_DUP_TYPES.includes(entity_type)) return res.status(400).json({ ok: false, error: 'entity_type deve ser campaign ou adset.' });
  if (!entity_id)                              return res.status(400).json({ ok: false, error: 'entity_id obrigatório.' });

  const token = process.env.META_ADS_ACCESS_TOKEN;
  if (!token) return res.status(500).json({ ok: false, error: 'Token não configurado.' });

  // Endpoint de cópia da Meta: POST /{id}/copies
  const copyPath = entity_type === 'campaign'
    ? `${entity_id}/copies`
    : `${entity_id}/copies`;

  console.log(`[meta-duplicate] ${new Date().toISOString()} | ${entity_type} ${entity_id}`);

  try {
    const json = await metaPost(copyPath, { status: 'PAUSED', deep_copy: true });
    const newId = json.copied_campaign_id || json.id || json.copied_adset_id;
    return res.json({ ok: true, new_id: newId });
  } catch (err) {
    console.error('[meta-duplicate] erro:', err.message);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── SDR Forward ─────────────────────────────────────────────────────────────

async function forwardToSDR(body) {
  const SDR_URL    = 'https://table-production-07c5.up.railway.app/webhook/quiz';
  const SDR_SECRET = process.env.SDR_WEBHOOK_SECRET;

  if (!SDR_SECRET) {
    console.warn('[SDR-forward] SDR_WEBHOOK_SECRET não configurado — forward ignorado');
    return;
  }

  const phone = normalizePhone(body.whats || body.whatsapp || '');
  if (!phone) return;

  // Mapeia rótulos legíveis para os valores de qualificação do quiz
  const QUAL_LABELS = {
    nutri_convencional:   'nutricionista convencional',
    jejum:                'jejum intermitente',
    dieta_calorias:       'dieta restritiva',
    psicologo:            'psicólogo ou psiquiatra',
    remedios:             'medicação prescrita',
    nutri_comportamental: 'nutrição comportamental',
    cirurgia:             'cirurgia bariátrica',
    coach:                'coach ou programa online',
  };

  // Histórico: monta a partir dos itens de qualificação (tentativas anteriores)
  const qualItems = body.qualification?.items || [];
  const historico = qualItems
    .filter(v => v !== 'nenhum' && QUAL_LABELS[v])
    .map(v => QUAL_LABELS[v])
    .join(', ');

  // "Perguntas e respostas": formata array [{pergunta, resposta}] como string
  const respostasArr = Array.isArray(body.respostas) ? body.respostas : [];
  const perguntasRespostas = respostasArr
    .map(r => `${r.pergunta}: ${r.resposta}`)
    .join(', ');

  const payload = {
    nome:                   body.nome || body.Nome || '',
    whatsapp:               phone,
    perfil:                 body.profileName || body.profile || '',
    historico:              historico || '',
    'Perguntas e respostas': perguntasRespostas,
    source:                 'quiz_evelynliu',
    lead_event_id:          body.quiz_lead_event_id || body.lead_event_id || null,
    tier:                   body.qualification?.tier || body.tier || null, // hot/warm/cold para parágrafo de tier no dossiê
  };

  console.log('[SDR-forward] URL:', SDR_URL);
  console.log('[SDR-forward] Payload:', JSON.stringify(payload, null, 2));

  const sdrRes = await fetch(SDR_URL, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', 'x-webhook-secret': SDR_SECRET },
    body:    JSON.stringify(payload),
  });

  const sdrBody = await sdrRes.text();
  console.log(`[SDR-forward] Status: ${sdrRes.status} — lead ${payload.nome} (${phone})`);
  console.log(`[SDR-forward] Resposta: ${sdrBody}`);
}

// ─── Helper CAPI genérico ─────────────────────────────────────────────────────

async function sendCapiEvent({ eventName, phone, fbclid, fbc, fbp, em, fn, external_id, customData, eventSourceUrl, eventId, req, pixelId, accessToken, clientIp, clientUserAgent }) {
  // pixelId/accessToken opcionais: sem eles cai no pixel principal, que e o
  // comportamento historico. Funis isolados podem passar o proprio par para
  // nao misturar sinais de conversao.
  const PIXEL_ID   = pixelId     || process.env.META_PIXEL_ID;
  const CAPI_TOKEN = accessToken || process.env.META_CAPI_TOKEN;
  if (!PIXEL_ID || !CAPI_TOKEN) return;

  const user_data = {};
  const phoneHashed = sha256(phone);
  if (phoneHashed) user_data.ph = phoneHashed;
  const emHashed = sha256(em);
  if (emHashed) user_data.em = emHashed;
  const fnHashed = sha256(fn);
  if (fnHashed) user_data.fn = fnHashed;
  // external_id: já vem pré-hasheado do Redis (sha256 do email)
  if (external_id) user_data.external_id = external_id;
  if (fbclid)      user_data.fbc = fbclid;
  if (fbc)         user_data.fbc = fbc;
  if (fbp)         user_data.fbp = fbp;
  // ip + user_agent: os dois parametros que mais sobem o EMQ.
  // clientIp/clientUserAgent vem ANTES do req de proposito. Em webhook de
  // pagamento o req e do servidor da Ticto/Cakto, nao do comprador: usar ele
  // ali manda dado errado para a Meta. O valor certo e o capturado no browser
  // no evento Lead e guardado em lead:{id}.
  const ipFinal = clientIp || (req ? getClientIp(req) : null);
  const uaFinal = clientUserAgent || (req ? req.headers['user-agent'] : null);
  if (ipFinal) user_data.client_ip_address = ipFinal;
  if (uaFinal) user_data.client_user_agent  = uaFinal;

  const event = {
    event_name:       eventName,
    event_time:       Math.floor(Date.now() / 1000),
    action_source:    'website',
    event_id:         eventId || crypto.randomUUID(),   // pareia com pixel quando enviado
    event_source_url: eventSourceUrl || 'https://www.evelynliu.com.br/raiz',
    user_data,
    custom_data:      customData || {},
  };

  const metaPayload = { data: [event] };
  const TEST_CODE = process.env.META_TEST_EVENT_CODE;
  if (TEST_CODE) metaPayload.test_event_code = TEST_CODE;

  const url = `https://graph.facebook.com/v21.0/${PIXEL_ID}/events?access_token=${CAPI_TOKEN}`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metaPayload),
    });
    const json = await res.json();
    if (!res.ok) {
      const detail = json?.error?.message || `Meta CAPI respondeu ${res.status}`;
      throw new Error(detail);
    }
    console.log(`[CAPI] ${eventName} — fbtrace_id: ${json.fbtrace_id}`);
    return json;
  } catch (err) {
    console.error(`[CAPI] ${eventName} erro:`, err.message);
    throw err;
  }
}

// ─── Lead Context (dossiê bootstrap) ─────────────────────────────────────────
// Retorna hashes e first_name para hidratação do fbq('init') no dossiê.
// Não expõe PII — apenas campos hasheados + primeiro nome em texto puro.

app.get('/api/lead-context', async (req, res) => {
  const lid = req.query.lid;
  if (!lid) return res.status(400).json({ error: 'lid obrigatório' });
  try {
    const raw = await getRedis().get(`lead:${lid}`);
    if (!raw) return res.status(404).json({});
    const lead = JSON.parse(raw);
    const phoneNorm = normalizePhone(lead.phone || '');
    return res.json({
      em_hash:     sha256(lead.email)           || null,
      ph_hash:     sha256(phoneNorm)            || null,
      fn_hash:     sha256(firstName(lead.nome)) || null,
      external_id: lead.external_id || sha256(lead.email) || null,
      first_name:  firstName(lead.nome)         || null,  // texto puro para interpolação visual
    });
  } catch {
    return res.status(404).json({});
  }
});

// Semente de atribuição: grava lead:{sck} com fbc/fbp para o Purchase CAPI
// enriquecer depois. NÃO dispara nada à Meta — só persiste a identidade do
// clique de anúncio. Usada pelas páginas de venda (RMKT/Bio) no tráfego frio
// (sem lid do quiz), para que a compra Cakto vinda desse sck seja atribuível.
app.post('/api/attribution/seed', async (req, res) => {
  res.json({ ok: true });
  const { sck, fbc, fbp, em, ph } = req.body || {};
  if (!sck) return;
  try {
    const key = `lead:${sck}`;
    const existing = await getRedis().get(key);
    if (existing) {
      // Já existe (ex.: lead do quiz, que tem PII) — só completa fbc/fbp
      // faltantes; nunca sobrescreve email/phone/external_id.
      const lead = JSON.parse(existing);
      let changed = false;
      if (!lead.fbc && fbc) { lead.fbc = fbc; changed = true; }
      if (!lead.fbp && fbp) { lead.fbp = fbp; changed = true; }
      if (changed) await redisSet(key, JSON.stringify(lead), 'EX', 60 * 60 * 24 * 90);
      return;
    }
    const leadRecord = {
      lead_event_id: sck,
      email:         em  || null,
      phone:         ph  || null,
      external_id:   null,
      fbc:           fbc || null,
      fbp:           fbp || null,
      channel:       null,
      saved_at:      new Date().toISOString(),
      source:        'attribution-seed',
    };
    await redisSet(key, JSON.stringify(leadRecord), 'EX', 60 * 60 * 24 * 90);
    console.log(`[Attr-seed] lead semeado: ${sck} | fbc:${fbc ? 'sim' : 'nao'}`);
  } catch (e) {
    console.error('[Attr-seed] erro:', e.message);
  }
});

// Helper: enriquece dados de evento a partir do lid (lookup Redis)
async function enrichFromLid(lid, base = {}) {
  if (!lid) return base;
  try {
    const raw = await getRedis().get(`lead:${lid}`);
    if (!raw) return base;
    const lead = JSON.parse(raw);
    return {
      phone:       base.phone       || lead.phone,
      em:          base.em          || lead.email,
      fn:          base.fn          || firstName(lead.nome),
      fbc:         base.fbc         || lead.fbc,
      fbp:         base.fbp         || lead.fbp,
      external_id: base.external_id || lead.external_id || sha256(lead.email),
      client_ip:   base.client_ip   || lead.client_ip || null,
      client_ua:   base.client_ua   || lead.client_ua || null,
    };
  } catch { return base; }
}

// ─── Contexto de um lead do quiz 1 ──────────────────────────────────────────
// O link do D+3 chega pelo WhatsApp como
//   /raiz-v2?source=pr_nurture&lid=<lead_event_id do quiz 1>
// Com o lid o servidor resolve nome, contato e o perfil do primeiro quiz, então
// a pessoa não reescreve o que já entregou e nenhum dado pessoal viaja na URL.
// Duas chaves que já existem: lead:<lid> (90d, gravada no Lead) e
// quiz:perfil:<telefone> (180d, gravada no CompleteRegistration do quiz 1).
// O telefone guardado no lead vem sem DDI; normalizePhone reconstrói a chave.
// Nome neutro: o /sessao-raiz também usa. O caminho antigo continua valendo
// para não quebrar nada que já esteja no ar.
app.get(['/api/lead-contexto', '/api/raiz-v2/contexto'], async (req, res) => {
  const lid = String(req.query.lid || '').trim();
  if (!lid || lid.length > 80) return res.json({ ok: false });
  try {
    const raw = await redisGet(`lead:${lid}`);
    if (!raw) return res.json({ ok: false });
    const lead = JSON.parse(raw) || {};
    const phone = lead.phone ? normalizePhone(lead.phone) : '';
    let perfil = null;
    if (phone) {
      const rec = await redisGet(`quiz:perfil:${phone}`);
      if (rec) perfil = (JSON.parse(rec) || {}).perfil || null;
    }
    res.json({
      ok: true,
      nome:   lead.nome  || null,
      email:  lead.email || null,
      whats:  phone || null,
      perfil: perfil || null,   // E | R | S | A | null
    });
  } catch (e) {
    console.warn('[raiz-v2/contexto]', e.message);
    res.json({ ok: false });
  }
});

// ─── CAPI Dossiê: DossieView ──────────────────────────────────────────────────

app.post('/api/capi/dossie-view', async (req, res) => {
  // DossieView: telemetria interna apenas — não repassa à Meta.
  // ViewContent nativo (2.1) já vai à Meta com EMQ completo via /api/capi.
  // Decisão registrada em CONTRACT.md.
  console.log('[DossieView] Telemetria interna:', req.body?.event_id, '| perfil:', req.body?.perfil, '| lid:', req.body?.lid);
  res.json({ ok: true });

  // Série diária p/ o funil de saúde (fire-and-forget) + fatia por perfil
  metricsIncrPerfil('evt_DossieView', req.body?.perfil);

  // Reabertura via sequência pós-quiz: o botão da mensagem de 4h leva ao
  // dossiê com &via=seq4h — a página reporta a URL completa aqui
  try {
    if (/[?&]via=seq4h(&|$)/.test(String(req.body?.event_source_url || ''))) {
      await redisIncrStats('seq_dossie_reopen_4h');
      metricsIncr('seq_dossie_reopen_4h').catch(() => {});
      console.log('[Seq] Dossiê reaberto via mensagem de 4h');
    }
  } catch {}
});

// ─── /comece: funil anônimo da página de perguntas da bio ───────────────────
// Abriu, começou (primeira resposta), completou (pronta para enviar) e clicou
// no WhatsApp. Sem dado pessoal: só contador por dia. Existe porque o
// formulário antigo (/conversa) nunca mediu abandono, e a decisão de trocar a
// bio para WhatsApp direto em 16/10/2026 foi tomada sem esse número.
const COMECE_ETAPAS = new Set(['view', 'inicio', 'completo', 'whatsapp']);
// A página da primeira consulta com a Evelyn usa o mesmo contador, com
// prefixo próprio, para os dois funis não se misturarem no painel.
const COMECE_PAGINAS = { comece: 'comece', consulta_evelyn: 'consulta_evelyn' };
app.post('/api/comece/evento', express.text({ type: '*/*', limit: '1kb' }), (req, res) => {
  res.status(204).end();
  let etapa = null;
  let prefixo = 'comece';
  try {
    const corpo = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    etapa = String(corpo.etapa || '');
    prefixo = COMECE_PAGINAS[corpo.pagina] || 'comece';
  } catch { return; }
  if (!COMECE_ETAPAS.has(etapa)) return;
  metricsIncr(`${prefixo}_${etapa}`).catch(() => {});
});

// ─── /comece: respostas + WhatsApp para o resgate ───────────────────────────
// No clique de "Enviar pelo WhatsApp" a página manda as respostas e o WhatsApp
// dela. A mensagem é montada AQUI, com o mesmo comece-mensagem.js da página, e
// vai para o sdr-table (/webhook/inbound/pagina). Lá ela fica pendente: se a
// mensagem não chegar no número do inbound em ~15 min, o agente chama ela.
// Sem isso, quem abria o WhatsApp e não apertava enviar sumia sem rastro.
//
// Este endpoint faz o agente escrever para um número digitado num site
// público: origem checada e teto por IP, como o /conversa.
const ComeceMensagem = require('../public/js/comece-mensagem.js');
const COMECE_TENTATIVAS = new Set(ComeceMensagem.TENTATIVAS.map(t => t[0]));
const COMECE_PESOS = new Set(ComeceMensagem.PESOS.map(t => t[0]));
const COMECE_TETO_IP_HORA = 10;

async function forwardComeceToSDR(payload) {
  const url = process.env.SDR_PAGINA_WEBHOOK_URL || 'https://table-production-07c5.up.railway.app/webhook/inbound/pagina';
  const secret = process.env.SDR_WEBHOOK_SECRET;
  if (!secret) throw new Error('SDR_WEBHOOK_SECRET não configurado');
  let ultimo;
  for (const espera of [0, 1500, 4000]) {
    if (espera) await sleep(espera);
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-secret': secret },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      if (r.ok) return r.json().catch(() => ({}));
      // 4xx é recusa do SDR (telefone, mensagem): tentar de novo não muda nada.
      if (r.status >= 400 && r.status < 500) throw Object.assign(new Error(`SDR recusou: ${r.status}`), { definitivo: true });
      ultimo = new Error(`SDR respondeu ${r.status}`);
    } catch (err) {
      if (err.definitivo) throw err;
      ultimo = err;
    }
  }
  throw ultimo;
}

app.post('/api/comece/lead', async (req, res) => {
  if (!isAllowedConversationOrigin(req)) return res.status(403).json({ ok: false });
  const b = req.body || {};
  const st = {
    nome: ComeceMensagem.limparNome(b.nome),
    whatsapp: String(b.whatsapp || ''),
    tentativas: (Array.isArray(b.tentativas) ? b.tentativas : []).filter(t => COMECE_TENTATIVAS.has(t)),
    padrao: COMECE_PESOS.has(b.padrao) ? b.padrao : '',
    relato: String(b.relato || '').slice(0, 400),
    de: ComeceMensagem.origem(b.de),
  };
  if (!ComeceMensagem.completa(st)) return res.status(400).json({ ok: false, error: 'incompleto' });
  const telefone = normalizePhone(ComeceMensagem.limparWhatsapp(st.whatsapp));
  if (!whatsappPlausivel(telefone)) return res.status(400).json({ ok: false, error: 'whatsapp' });

  // Teto por IP: falha aberta se o Redis cair (perder lead é pior).
  try {
    const ip = (req.get('x-forwarded-for') || req.ip || '').split(',')[0].trim();
    const chave = `comece:ip:${ip}`;
    const redis = await ensureRedisReady(1500);
    const n = await redis.incr(chave);
    if (n === 1) await redis.expire(chave, 3600);
    if (n > COMECE_TETO_IP_HORA) return res.status(429).json({ ok: false });
  } catch {}

  res.status(202).json({ ok: true });
  const prefixo = st.de === 'evelyn' ? 'consulta_evelyn' : 'comece';
  metricsIncr(`${prefixo}_lead`).catch(() => {});
  try {
    await forwardComeceToSDR({ telefone, mensagem: ComeceMensagem.montarMensagem(st) });
  } catch (err) {
    metricsIncr(`${prefixo}_lead_falha`).catch(() => {});
    console.error(`[comece] resgate não registrado no SDR: ${err.message}`);
  }
});

// ─── Quiz: início e meio ──────────────────────────────────────────────────────
// Contagem própria (além do pixel): fecha o vão entre "visitou a página" e
// "completou o cadastro" no funil de saúde, sem depender de atribuição a anúncio.
app.post('/api/capi/quiz-start', async (req, res) => {
  res.json({ ok: true });
  metricsIncr('evt_QuizStart').catch(() => {});
});

// Metade do quiz (4ª de 8 respondida) — separa quem desistiu de cara de quem
// engajou e largou no meio.
app.post('/api/capi/quiz-progress', async (req, res) => {
  res.json({ ok: true });
  metricsIncr('evt_QuizProgress').catch(() => {});
});

// ─── CAPI Dossiê: InitiateCheckout ────────────────────────────────────────────

app.post('/api/capi/initiate-checkout', async (req, res) => {
  const { phone, content_name, perfil, source, event_source_url, event_id, em, fbp, fbc, fn, channel } = req.body || {};
  let { lid } = req.body || {};
  res.json({ ok: true });

  // O dossiê da Primeira Ruptura não conhece o id da lead, só o token opaco
  // da URL. Resolve aqui, no servidor, para o enriquecimento (e a recuperação
  // de checkout) funcionar sem expor o id no navegador.
  if (!lid && /^[0-9a-f]{32}$/.test(String(req.body?.dossie_token || ''))) {
    try { lid = (JSON.parse(await redisGet(`pr:dossie:${req.body.dossie_token}`) || '{}')).radar_id || null; } catch {}
  }

  const enriched = await enrichFromLid(lid, { phone, em, fbc, fbp, fn });
  const src = String(source || '');
  // Qual checkout (e portanto qual modelo/link de recuperação) vale para esta
  // origem: ver recoveryProviderDoIC. raiz-cakto e raiz-vi contam em métricas
  // separadas logo abaixo, mas recuperam pelo mesmo canal Cakto.

  // Série diária p/ dashboard (fire-and-forget)
  metricsIncr('evt_InitiateCheckout').catch(() => {});

  // Contadores de IC por slug (internos, não mexem no evento do Meta):
  //   evt_ic_cakto → /raiz-cakto (teste de checkout Ticto vs Cakto)
  //   evt_ic_vi    → /raiz-vi    (teste de VSL por perfil)
  //   evt_ic_raiz  → /raiz       (checkout que sai direto do quiz; exclui os
  //                  CTAs do dossiê, que usam content_name InitiateCheckout_Dossie)
  if (src === 'raiz-cakto') {
    metricsIncr('evt_ic_cakto').catch(() => {});
  } else if (src === 'raiz-vi') {
    metricsIncr('evt_ic_vi').catch(() => {});
  } else if (String(content_name || '') === 'InitiateCheckout_Raiz') {
    metricsIncr('evt_ic_raiz').catch(() => {});
  }

  // CTA do dossiê separado do checkout que sai direto do quiz — os dois caem
  // neste mesmo endpoint, e sem separar a performance do dossiê fica inflada.
  if (String(content_name || '') === 'InitiateCheckout_Dossie') {
    metricsIncrPerfil('evt_DossieCTA', perfil);
  }
  // CTA do dossiê da Primeira Ruptura: contador próprio, fora do /raiz.
  if (String(content_name || '') === 'InitiateCheckout_DossieRuptura') {
    metricsIncr('evt_DossieRupturaCTA').catch(() => {});
  }

  // Agenda recuperação de checkout: se o Purchase não chegar via webhook em
  // RECOVERY_DELAY_MIN, o sweep dispara o WhatsApp (authorized cancela).
  // provider decide o template + a base do link (Ticto vs Cakto).
  scheduleCheckoutRecovery({
    phone: enriched.phone,
    email: enriched.em,
    name:  enriched.fn,
    lid,
    stage: 'ic',
    provider: recoveryProviderDoIC(src),
  }).catch(() => {});

  // Isolamento Google/TikTok: métricas e recuperação de checkout acima rodam
  // normalmente; só o envio à Meta CAPI é pulado quando a origem é isolada.
  if (['google', 'tiktok'].includes(String(channel || '').toLowerCase())) return;

  // Mesma separação de pixel do /api/capi: a V2 tem o seu, e sem token dela o
  // evento não vai — nunca para o pixel principal.
  const credIc = credenciaisCapi(req.body);
  if (credIc.v2 && !credIc.accessToken) {
    console.warn('[CAPI] IC raiz-v2 sem RAIZ_V2_CAPI_TOKEN — evento nao enviado.');
    return;
  }

  sendCapiEvent({
    pixelId:     credIc.pixelId,
    accessToken: credIc.accessToken,
    eventName: 'InitiateCheckout',
    phone:       enriched.phone,
    em:          enriched.em,
    fbp:         enriched.fbp,
    fbc:         enriched.fbc,
    fn:          enriched.fn,
    external_id: enriched.external_id,
    customData: {
      content_name: content_name || 'InitiateCheckout_Dossie',
      currency: 'BRL',
      value: valorDaOferta(req.body),
    },
    eventSourceUrl: event_source_url,
    eventId: event_id,
    req,
  }).catch(() => {});
});

// ─── TikTok Events API (server-side, par de dedup do pixel) ──────────────────
// Isolado do Meta. Token em TIKTOK_CAPI_TOKEN (Railway). email/phone chegam já
// hasheados em SHA-256 do client. VALIDAR com o Test Events do TikTok antes de
// confiar na atribuição.
app.post('/api/tiktok-capi', async (req, res) => {
  res.json({ ok: true });

  const TOKEN = process.env.TIKTOK_CAPI_TOKEN;
  const PIXEL = process.env.TIKTOK_PIXEL_ID || 'D9KG3FBC77U751E5R0AG';
  if (!TOKEN) { console.error('[TT CAPI] TIKTOK_CAPI_TOKEN ausente — evento não enviado.'); return; }

  const b = req.body || {};
  const user = {};
  if (b.email)       user.email = b.email;             // SHA-256 (client)
  if (b.phone)       user.phone = b.phone;             // SHA-256 (client)
  if (b.external_id) user.external_id = b.external_id;
  if (b.ttclid)      user.ttclid = b.ttclid;
  if (b.ttp)         user.ttp = b.ttp;
  const ip = getClientIp(req);            if (ip) user.ip = ip;
  const ua = req.headers['user-agent'];   if (ua) user.user_agent = ua;

  const properties = { value: b.value, currency: b.currency || 'BRL' };
  if (b.content_id) {
    properties.contents = [{ content_id: b.content_id, content_type: 'product', content_name: b.content_name || undefined }];
  }

  const payload = {
    event_source: 'web',
    event_source_id: PIXEL,
    data: [{
      event:      b.event,
      event_time: Math.floor(Date.now() / 1000),
      event_id:   b.event_id || undefined,
      user,
      page:       { url: b.event_source_url || undefined },
      properties,
    }],
  };

  try {
    const r = await fetch('https://business-api.tiktok.com/open_api/v1.3/event/track/', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'Access-Token': TOKEN },
      body:    JSON.stringify(payload),
    });
    const j = await r.json();
    if (j.code !== 0) console.error('[TT CAPI] Erro TikTok:', JSON.stringify(j));
    else console.log('[TT CAPI] OK:', b.event, '·', j.request_id || '');
  } catch (e) {
    console.error('[TT CAPI] rede:', e.message);
  }
});

// ─── Ticto Webhook ───────────────────────────────────────────────────────────
//
// Estrutura esperada (payload v2.0 da Ticto):
//   order.hash          → event_id para dedup (estável em retries)
//   order.paid_amount   → valor em centavos
//   order.status        → authorized | refunded | chargeback | ...
//   customer.email      → e-mail do comprador
//   customer.cpf        → CPF (usar como external_id hasheado)
//   customer.phone      → telefone
//   query_params.fbclid → fbclid capturado no checkout
//   query_params.fbp    → _fbp
//   query_params.fbc    → _fbc
//   tracking.src        → join key que passamos no redirect (= _leadEventId)
//   tracking.utm_*      → UTMs
//   item.product_name   → nome do produto
//   item.offer_id       → ID da oferta
//
// Env vars:
//   TICTO_WEBHOOK_SECRET  → token de validação (opcional; se ausente, aceita tudo)
//   PURCHASE_CAPI_ENABLED → 'true' para ativar envio à Meta (padrão: false / SOMBRA)

// Helpers Redis para persistência leve de eventos Ticto
async function redisPurchaseSet(hash, data) {
  try {
    const redis = getRedis();
    await redis.set(`ticto:purchase:${hash}`, JSON.stringify(data), 'EX', 60 * 60 * 24 * 90); // 90 dias
  } catch (e) {
    console.error('[Ticto] Redis write error:', e.message);
  }
}
async function redisPurchaseGet(hash) {
  try {
    const raw = await getRedis().get(`ticto:purchase:${hash}`);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
async function redisIncrStats(key) {
  try { await getRedis().incr(`ticto:stats:${key}`); } catch {}
}
async function redisSetLastEvent(ts) {
  try { await getRedis().set('ticto:stats:last_event_at', ts); } catch {}
}
async function redisGetStats() {
  try {
    const redis = getRedis();
    const [total, lastAt, totalFbc, totalFbcPresent] = await Promise.all([
      redis.get('ticto:stats:total'),
      redis.get('ticto:stats:last_event_at'),
      redis.get('ticto:stats:authorized'),
      redis.get('ticto:stats:fbc_present'),
    ]);
    return { total: Number(total)||0, lastAt, authorized: Number(totalFbc)||0, fbc_present: Number(totalFbcPresent)||0 };
  } catch { return {}; }
}

// ─── Recuperação de checkout via WhatsApp Cloud API ──────────────────────────
//
// Três gatilhos agendam uma mensagem de recuperação (1 por lead a cada 24h):
//   1. InitiateCheckout do quiz sem Purchase em RECOVERY_DELAY_MIN (cobre quem
//      abriu o checkout e não digitou nada — a Ticto não enxerga esses)
//   2. Webhook abandoned_cart da Ticto (lead digitou email/phone e saiu;
//      payload traz checkout_url de retorno)
//   3. Webhook waiting_payment/pix_created (gerou Pix e não pagou)
// O status authorized cancela qualquer recuperação pendente do telefone.
//
// Env vars:
//   RECOVERY_ENABLED            → envio real é o padrão; 'false' derruba (kill switch)
//   WHATSAPP_CLOUD_TOKEN        → token permanente da WhatsApp Cloud API
//   WHATSAPP_PHONE_NUMBER_ID    → phone number id do remetente
//   WHATSAPP_RECOVERY_TEMPLATE  → modelo Ticto (padrão: recuperacao_checkout_raizv2)
//   WHATSAPP_RECOVERY_TEMPLATE_CAKTO → modelo Cakto (padrão: recuperacao_checkout_cakto)
//   WHATSAPP_RECOVERY_URL_BASE  → base do botão (padrão: https://pay.cakto.com.br/)
//   RECOVERY_DELAY_MIN          → atraso do envio após o gatilho (padrão: 30)
//   TICTO_CHECKOUT_PATH         → path da oferta no checkout (padrão: O3EB65FBD)

const RECOVERY_TTL_PENDING = 60 * 60 * 24;      // pendência expira em 24h
const RECOVERY_TTL_SENT    = 60 * 60 * 24;      // no máximo 1 mensagem por lead a cada 24h

function recoveryDelayMs() {
  return (Number(process.env.RECOVERY_DELAY_MIN) || 30) * 60 * 1000;
}

// Sufixo do link do checkout (vai no botão do template como variável de URL,
// base fixa https://checkout.ticto.app/ definida no modelo)
function buildCheckoutSuffix({ email, phone, name, lid }) {
  const path = process.env.TICTO_CHECKOUT_PATH || 'O3EB65FBD';
  const params = new URLSearchParams();
  if (email) params.set('email', email);
  // phonenumber: formato DDD+numero, sem DDI 55 (doc de checkout pré-populado da Ticto)
  if (phone) params.set('phonenumber', String(phone).replace(/\D/g, '').replace(/^55/, ''));
  if (name)  params.set('name', name);
  if (lid)   params.set('src', lid);
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

// Sufixo do link de recuperação Cakto (base fixa https://pay.cakto.com.br/ no
// template recuperacao_checkout_cakto, URL dinâmica). Params confirmados no
// /raiz-cakto: email, phone (E.164 com +55), name, e sck = join key para
// atribuir a venda recuperada de volta ao lead.
function buildCaktoCheckoutSuffix({ email, phone, name, lid, path: pathOverride }) {
  const path = pathOverride || process.env.CAKTO_CHECKOUT_PATH || 'pjgpde8_1000061';
  const params = new URLSearchParams();
  if (email) params.set('email', email);
  if (phone) {
    const norm = normalizePhone(String(phone)); // garante 55 na frente
    if (norm) params.set('phone', '+' + norm);  // E.164; URLSearchParams codifica + como %2B
  }
  if (name) params.set('name', name);
  if (lid)  params.set('sck', lid);
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

async function scheduleCheckoutRecovery({
  phone, email, name, lid, stage, checkoutSuffix, provider,
  paymentMethod, bankSlipUrl, bankSlipCode, pixCode, pixUrl,
  dueAt, touch2At, pixExpiration,
}) {
  const phoneNorm = normalizePhone(phone);
  if (!phoneNorm) return;
  try {
    const redis = getRedis();
    if (await redis.get(`recovery:optout:${phoneNorm}`)) return;    // lead pediu SAIR — nunca mais
    if (await redis.get(`recovery:sent:${phoneNorm}`)) return;      // já recebeu nas últimas 24h
    const existing = await redis.get(`recovery:pending:${phoneNorm}`);
    const prev = existing ? JSON.parse(existing) : null;
    const record = {
      phone:           phoneNorm,
      email:           email || prev?.email || null,
      name:            name  || prev?.name  || null,
      lid:             lid   || prev?.lid   || null,
      // provider do checkout: 'cakto' (origem /raiz-cakto) escolhe o template
      // recuperacao_checkout_cakto + link pay.cakto.com.br; default 'ticto'.
      provider:        provider || prev?.provider || 'ticto',
      // Reservado p/ um link de sessão específica melhor que o nosso, se algum
      // evento futuro trouxer um — hoje nenhum gatilho popula isto (ver abandoned_cart)
      checkout_suffix: checkoutSuffix || prev?.checkout_suffix || null,
      // Dados da transação específica (boleto/Pix) — capturados mas ainda não
      // usados no envio (template atual só aceita link de checkout.ticto.app)
      payment_method:  paymentMethod || prev?.payment_method || null,
      bank_slip_url:   bankSlipUrl   || prev?.bank_slip_url  || null,
      bank_slip_code:  bankSlipCode  || prev?.bank_slip_code || null,
      pix_code:        pixCode       || prev?.pix_code       || null,
      pix_url:         pixUrl        || prev?.pix_url        || null,
      pix_expiration:  pixExpiration || prev?.pix_expiration || null,
      stage,                                                        // ic | abandoned_cart | waiting_payment
      // Cadência: pix_gerado usa 2 toques (touch_no 1→2); abandono usa 1.
      touch_no:        prev?.touch_no || 1,
      touch2_at:       touch2At || prev?.touch2_at || null,
      due_at:          dueAt || prev?.due_at || (Date.now() + recoveryDelayMs()),
      created_at:      prev?.created_at || new Date().toISOString(),
    };
    await redis.set(`recovery:pending:${phoneNorm}`, JSON.stringify(record), 'EX', RECOVERY_TTL_PENDING);
    console.log(`[Recovery] Agendada (${stage}): ${phoneNorm} para ${new Date(record.due_at).toISOString()}`);
  } catch (e) {
    console.error('[Recovery] Erro ao agendar:', e.message);
  }
}

async function cancelCheckoutRecovery(phone, reason) {
  const phoneNorm = normalizePhone(phone);
  if (!phoneNorm) return;
  try {
    const removed = await getRedis().del(`recovery:pending:${phoneNorm}`);
    if (removed) console.log(`[Recovery] Cancelada (${reason}): ${phoneNorm}`);
  } catch {}
}

// Envio real é o padrão desde 30/09/2026 (decisão do Felipe: volume baixo, o
// risco de rajada não existe hoje). O kill switch continua valendo: setar
// RECOVERY_ENABLED=false no Railway devolve a recuperação ao modo sombra sem
// precisar de deploy.
function recoveryEnabled() {
  return process.env.RECOVERY_ENABLED !== 'false';
}

// Cada modelo aprovado na Meta guarda uma base fixa no botão de URL dinâmica e
// recebe só o sufixo como variável. Base e sufixo têm de sair do mesmo provider,
// senão o botão aponta para um link que não existe.
const RECOVERY_CHANNELS = {
  cakto: {
    template: () => process.env.WHATSAPP_RECOVERY_TEMPLATE_CAKTO || 'recuperacao_checkout_cakto',
    urlBase:  () => process.env.WHATSAPP_RECOVERY_URL_BASE || 'https://pay.cakto.com.br/',
    suffix:   (rec) => {
      const qs = buildCaktoCheckoutSuffix({
        email: rec.email, phone: rec.phone, name: rec.name, lid: rec.lid,
      });
      // O modelo cadastrado usa `path/?query`; sem a barra o link do botão
      // diverge do exemplo aprovado na Meta.
      return qs.includes('?') ? qs.replace('?', '/?') : qs;
    },
  },
  // A Primeira Ruptura (/raiz-radar), R$ 127. Canal próprio desde 09/11/2026:
  // antes o IC do Radar caía no default 'ticto' e a lead recebia o link Ticto
  // do Protocolo Raiz de R$ 97 — outro produto, outro preço. Modelo e oferta
  // próprios; nasce em SOMBRA (RADAR_RECOVERY_ENABLED=true liga).
  radar: {
    template: () => process.env.WHATSAPP_RECOVERY_TEMPLATE_RADAR || 'recuperacao_checkout_ruptura',
    urlBase:  () => 'https://pay.cakto.com.br/',
    suffix:   (rec) => {
      const qs = buildCaktoCheckoutSuffix({
        email: rec.email, phone: rec.phone, name: rec.name, lid: rec.lid,
        path: RADAR_CAKTO_PATH,
      });
      // Mesma forma `path/?query` do modelo Cakto aprovado.
      return qs.includes('?') ? qs.replace('?', '/?') : qs;
    },
  },
  ticto: {
    template: () => process.env.WHATSAPP_RECOVERY_TEMPLATE || 'recuperacao_checkout_raizv2',
    urlBase:  () => 'https://checkout.ticto.app/',
    suffix:   (rec) => buildCheckoutSuffix({
      email: rec.email, phone: rec.phone, name: rec.name, lid: rec.lid,
    }),
  },
};

// Oferta do /raiz-radar na Cakto — a mesma do botão do quiz.
const RADAR_CAKTO_PATH = '3azm4o3_1219891';

function radarRecoveryEnabled() {
  return process.env.RADAR_RECOVERY_ENABLED === 'true';
}

// Provider da recuperação a partir de onde o checkout nasceu.
function recoveryProviderDoIC(source) {
  const src = String(source || '');
  if (src === 'raiz-radar' || src === 'dossie-ruptura') return 'radar';
  if (src === 'raiz-cakto' || src === 'raiz-vi') return 'cakto';
  return 'ticto';
}

function recoveryChannel(rec) {
  return RECOVERY_CHANNELS[rec.provider] || RECOVERY_CHANNELS.ticto;
}

function recoveryTemplateName(rec) {
  return recoveryChannel(rec).template();
}

// Com pix vivo reaproveita a URL do próprio evento (mantém o pix válido); senão
// monta um link novo com o sck para atribuir a venda recuperada ao anúncio.
function recoveryButtonSuffix(rec) {
  const ch = recoveryChannel(rec);
  const base = ch.urlBase();
  if (rec.pix_url && rec.pix_url.startsWith(base)) return rec.pix_url.slice(base.length);
  return ch.suffix(rec);
}

// Envio pela WhatsApp Cloud API. Tem de ser template: a lead abandonou o
// checkout sem nunca ter escrito para nós, então não existe janela de 24h e
// mensagem livre não seria entregue.
// Canal da recuperação. Desde 13/10/2026 a recuperação sai como CONVERSA pelo
// agente (Z-API, número da Karina), personalizada com as respostas do quiz —
// não como template.
//
// O caminho por template continua no código, dormente: foi ele que consertou
// 30 dias de envio zero em 30/09, e é a rede se a instância Z-API cair.
// RECOVERY_CANAL=template volta para ele sem deploy.
// REVERTIDO em 14/10/2026 para 'template'. Uma lead recebeu mensagem
// espontanea triplicada e a origem ainda nao esta identificada; o canal por
// agente subiu hoje e e um dos poucos caminhos que mandam sozinho. Volta para
// o template, que e o estado anterior e estava funcionando.
// Religar so depois de identificado o que triplicou.
const RECOVERY_CANAL_FORCADO = 'template';

function recoveryCanal() {
  return RECOVERY_CANAL_FORCADO;
}

// URL do sdr-table, FIXA no código e sem override por env — de propósito.
//
// Esta variável já errou duas vezes: em jul/2026 estava ausente (recuperação
// em sombra por um dia) e em out/2026 apontava para o domínio antigo do
// Railway, que responde 404 — foram 30 dias de fila descartada em silêncio.
// Nos dois casos o código estava certo e o ambiente, errado, e ninguém viu
// porque falha de envio aqui não grita.
//
// CORRIGIDO em 16/10/2026. O endereço fixado aqui antes
// (jornada.tableclinic.com.br) NÃO EXISTE em DNS: devolve NXDOMAIN. Ou seja,
// a migração que era para consertar os "0 disparos em 30 dias" trocou um
// destino morto por outro, e seguiu sem enviar nada — com um comentário
// afirmando que o endereço era estável e público. Não era.
//
// O host real do sdr-table é raiz.evelynliu.com.br, confirmado por /health,
// /d/:slug e /evelyn/:slug respondendo 200.
//
// A lição não é "não fixe a URL": é que destino de webhook precisa de prova
// de vida, não de confiança. Falha de envio aqui continua não gritando.
const SDR_RECOVERY_URL = 'https://raiz.evelynliu.com.br/webhook/checkout-recovery';

async function sendRecoveryViaSdr(rec) {
  const TOKEN = process.env.SDR_RECOVERY_TOKEN || process.env.RECOVERY_TOKEN;
  // O link vai montado daqui: o sdr-table não conhece oferta nem join key.
  const checkoutUrl = rec.pix_url
    || (RECOVERY_CHANNELS.cakto.urlBase() + RECOVERY_CHANNELS.cakto.suffix(rec));

  const payload = {
    phone:          rec.phone,
    name:           rec.name || null,
    stage:          rec.stage,          // waiting_payment | ic | abandoned_cart
    touch:          rec.touch_no || 1,
    pix_code:       rec.pix_code || null,
    pix_expiration: rec.pix_expiration || null,
    checkout_url:   checkoutUrl,
    lid:            rec.lid || null,
    // O perfil e as RESPOSTAS do quiz não vão daqui de propósito: o sdr-table
    // já guarda as duas coisas por telefone, e dado sensível de saúde não
    // precisa trafegar de novo entre serviços só para montar uma frase.
  };

  if (!recoveryEnabled() || !TOKEN) {
    console.log('[Recovery] SOMBRA — payload SDR:', JSON.stringify(payload));
    return { shadow: true };
  }

  const resp = await fetch(SDR_RECOVERY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-recovery-token': TOKEN },
    body: JSON.stringify(payload),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`SDR recovery ${resp.status}: ${JSON.stringify(json)}`);
  return json;
}

async function sendRecoveryViaTemplate(rec) {
  const ENABLED  = recoveryEnabled() && (rec.provider !== 'radar' || radarRecoveryEnabled());
  const TOKEN    = process.env.WHATSAPP_CLOUD_TOKEN || process.env.WHATSAPP_ACCESS_TOKEN;
  const PHONE_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;

  const payload = {
    messaging_product: 'whatsapp',
    to: rec.phone,
    type: 'template',
    template: {
      name: recoveryTemplateName(rec),
      language: { code: 'pt_BR' },
      components: [
        { type: 'body',   parameters: [{ type: 'text', text: firstName(rec.name) || 'querida' }] },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: recoveryButtonSuffix(rec) }] },
      ],
    },
  };

  if (!ENABLED || !TOKEN || !PHONE_ID) {
    console.log('[Recovery] SOMBRA — payload WhatsApp:', JSON.stringify(payload));
    return { shadow: true };
  }

  const resp = await fetch(`https://graph.facebook.com/v21.0/${PHONE_ID}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(payload),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`WhatsApp API ${resp.status}: ${JSON.stringify(json.error || json)}`);
  return json;
}

async function sendRecoveryMessage(rec) {
  return recoveryCanal() === 'template'
    ? sendRecoveryViaTemplate(rec)
    : sendRecoveryViaSdr(rec);
}

// SEM CHAMADORES desde que a recuperação deixou de ser template. Mantida para
// o caso de RECOVERY_CANAL=template voltar a ser usado com registro no Hub.
async function registerRecoveryTemplateInHub(rec, provider) {
  const HUB_URL = process.env.HUB_TEMPLATE_SENT_URL
    || 'https://crm.tableclinic.com.br/webhook/whatsapp-template-sent';
  const HUB_SECRET = process.env.HUB_WEBHOOK_SECRET || process.env.INTERNAL_WEBHOOK_SECRET;
  if (!HUB_SECRET) {
    console.warn('[Recovery] HUB_WEBHOOK_SECRET não configurado — registro no Hub ignorado');
    return null;
  }

  const templateName = recoveryTemplateName(rec);

  const payload = {
    phone: rec.phone,
    nome: rec.name || 'Lead',
    template_name: templateName,
    params: [firstName(rec.name) || 'querida'],
    provider,
    provider_message_id: provider?.messages?.[0]?.id || null,
    source: 'checkout_recovery',
    tier: null,
    funnel: 'quiz',
    body_text: templateName,
  };

  try {
    const res = await fetch(HUB_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': HUB_SECRET },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.warn(`[Recovery] Hub registro falhou (${res.status}): ${text}`);
      return null;
    }
    return await res.json().catch(() => ({}));
  } catch (err) {
    console.warn('[Recovery] Hub registro falhou:', err.message);
    return null;
  }
}

// Janela de horário p/ envios proativos de WhatsApp (recuperação e sequência
// pós-quiz) — espelha dentroDoHorario() do disparo de dossiê no sdr-table:
// dia útil 8h-21h, fim de semana 8h-17h, horário de Brasília. Pendência que
// vence fora da janela fica no Redis (TTL já cobre a espera) e é enviada no
// próximo sweep dentro do horário — sem recalcular due_at.
function dentroDoHorarioEnvio() {
  const brasilia = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  const dia = brasilia.getDay();
  const hora = brasilia.getHours();
  const fds = dia === 0 || dia === 6;
  return fds ? (hora >= 8 && hora < 17) : (hora >= 8 && hora < 21);
}

async function recoverySweep() {
  const redis = getRedis();
  let keys = [];
  try { keys = await redis.keys('recovery:pending:*'); } catch { return; }
  if (!dentroDoHorarioEnvio()) return; // fora do horário — tenta de novo no próximo sweep

  for (const key of keys) {
    let rec = null;
    try {
      const raw = await redis.get(key);
      if (!raw) continue;
      rec = JSON.parse(raw);
      if (Date.now() < rec.due_at) continue;

      // Blocklist (lead respondeu SAIR): descarta a pendência sem enviar
      if (await redis.get(`recovery:optout:${rec.phone}`)) {
        await redis.del(key);
        console.log(`[Recovery] Descartada (optout): ${rec.phone}`);
        continue;
      }

      const sendingLock = await redis.set(`recovery:sending:${rec.phone}`, rec.stage, 'EX', 5 * 60, 'NX');
      if (!sendingLock) continue;

      const provider = await sendRecoveryMessage(rec);
      if (provider?.shadow) {
        await redis.del(`recovery:sending:${rec.phone}`);
        continue;
      }

      // Pix com 2º toque ainda pendente e dentro da validade → reagenda em vez
      // de finalizar. NÃO seta o lock de 24h aqui, senão o toque 2 (mesmo
      // telefone) seria bloqueado.
      if (rec.stage === 'waiting_payment' && (rec.touch_no || 1) === 1 && rec.touch2_at && rec.touch2_at > Date.now()) {
        rec.touch_no = 2;
        rec.due_at = rec.touch2_at;
        await redis.set(key, JSON.stringify(rec), 'EX', RECOVERY_TTL_PENDING);
        await redis.del(`recovery:sending:${rec.phone}`);
        await redisIncrStats(`recovery_sent_${rec.stage}_t1`);
        console.log(`[Recovery] Toque 1 enviado; toque 2 agendado (${rec.stage}): ${rec.phone} para ${new Date(rec.due_at).toISOString()}`);
        continue;
      }

      const sentLock = await redis.set(`recovery:sent:${rec.phone}`, rec.stage, 'EX', RECOVERY_TTL_SENT, 'NX');
      await redis.del(`recovery:sending:${rec.phone}`);
      if (!sentLock) continue;

      await redis.del(key);
      await redisIncrStats(`recovery_sent_${rec.stage}`);
      metricsIncr('recovery_sent').catch(() => {});
      console.log(`[Recovery] Enviada (${rec.stage} toque ${rec.touch_no || 1}): ${rec.phone}`);
    } catch (e) {
      console.error('[Recovery] Erro no envio:', e.message);
      await redisIncrStats('recovery_errors');
      // Diagnóstico sem log: último erro visível no /api/webhooks/ticto/health
      await redisSet('ticto:stats:recovery_last_error', JSON.stringify({
        at: new Date().toISOString(), phone: rec?.phone, stage: rec?.stage,
        attempts: (rec?.attempts || 0) + 1, error: String(e.message).slice(0, 300),
      })).catch(() => {});
      // Orçamento de tentativas: erro permanente (ex.: telefone inválido da
      // Ticto) não pode re-tentar a cada sweep até o TTL — após 5 falhas a
      // pendência é descartada e contada em recovery_dropped.
      try {
        if (rec && key) {
          rec.attempts = (rec.attempts || 0) + 1;
          await redis.del(`recovery:sending:${rec.phone}`);
          if (rec.attempts >= 5) {
            await redis.del(key);
            await redisIncrStats('recovery_dropped');
            console.warn(`[Recovery] Descartada após ${rec.attempts} falhas: ${rec.phone}`);
          } else {
            await redis.set(key, JSON.stringify(rec), 'KEEPTTL');
          }
        }
      } catch {}
    }
  }
}

// ─── Dossiê da Primeira Ruptura: envio ───────────────────────────────────────
// Lógica em src/dossieRuptura.js; aqui só as dependências reais. Mesmo número
// e mesmo token da recuperação (Cloud API). Sombra até RADAR_DOSSIE_ENABLED=true.
async function enviarTemplateCloud(payload) {
  const TOKEN    = process.env.WHATSAPP_CLOUD_TOKEN || process.env.WHATSAPP_ACCESS_TOKEN;
  const PHONE_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!TOKEN || !PHONE_ID) throw new Error('WHATSAPP_ACCESS_TOKEN/WHATSAPP_PHONE_NUMBER_ID ausentes');
  const resp = await fetch(`https://graph.facebook.com/v21.0/${PHONE_ID}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(payload),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`WhatsApp API ${resp.status}: ${JSON.stringify(json.error || json)}`);
  return json;
}

// Registro no Hub de um template enviado daqui. O nome começa com dossie_, e o
// infraHealth do Hub já agrupa isso no canal "Dossiê" sem mudança lá.
async function registrarTemplateNoHub(payload) {
  const HUB_URL = process.env.HUB_TEMPLATE_SENT_URL
    || 'https://crm.tableclinic.com.br/webhook/whatsapp-template-sent';
  const HUB_SECRET = process.env.HUB_WEBHOOK_SECRET || process.env.INTERNAL_WEBHOOK_SECRET;
  if (!HUB_SECRET) return null;
  try {
    const r = await fetch(HUB_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': HUB_SECRET },
      body: JSON.stringify({ tier: null, ...payload }),
    });
    if (!r.ok) console.warn(`[dossie-pr] Hub registro falhou (${r.status})`);
  } catch (e) {
    console.warn('[dossie-pr] Hub registro falhou:', e.message);
  }
  return null;
}

async function dossieRupturaSweep() {
  let redis;
  try { redis = await ensureRedisReady(); } catch { return; }
  const r = await dossieRuptura.varrerDossies({
    redis,
    enviar: enviarTemplateCloud,
    registrarNoHub: registrarTemplateNoHub,
    dentroDoHorario: dentroDoHorarioEnvio,
    ativo: dossieRuptura.dossieAtivo(),
    template: process.env.RADAR_DOSSIE_TEMPLATE || dossieRuptura.TEMPLATE_PADRAO,
  });
  // redisIncrStats soma 1 por chamada e nunca rejeita.
  for (let i = 0; i < r.enviados; i++) await redisIncrStats('dossie_ruptura_sent');
  for (let i = 0; i < r.sombra; i++)   await redisIncrStats('dossie_ruptura_shadow');
  for (let i = 0; i < r.erros; i++)    await redisIncrStats('dossie_ruptura_errors');
}

// ─── Sequência pós-quiz (fase 1: mensagem de 4h) ─────────────────────────────
//
// Leads que completam o quiz e NÃO iniciam checkout recebem uma mensagem
// ~4h depois apontando de volta pro dossiê (template recuperacao_4h).
// Regras de parada — a pendência é descartada se, até a hora do envio:
//   - a lead comprou (authorized cancela via cancelQuizSequence)
//   - iniciou checkout (recovery:pending/sent presente — a recuperação assume)
//   - respondeu qualquer coisa no WhatsApp (webhook de inbound cancela)
//   - pediu SAIR (blocklist compartilhada com a recuperação)
// Medição (3 degraus): seq_sent_4h (envio), seq_dossie_reopen_4h (reabertura
// do dossiê via &via=seq4h na URL do botão), seq_converted_4h + receita
// (compra em até 24h, last-touch: recuperação tem prioridade na atribuição).
//
// Env vars:
//   SEQ_ENABLED          → 'true' ativa envio real (padrão: SOMBRA, só loga)
//   SEQ_TEMPLATE_4H      → nome do modelo aprovado (padrão: recuperacao_4h)
//   SEQ_DELAY_4H_MIN     → atraso do envio (padrão: 240 min)

const SEQ_PERFIL_SLUG = { E: 'emocional', R: 'restritiva', S: 'sobrevivencia', A: 'desconectada' };

function seqDelayMs() {
  return (Number(process.env.SEQ_DELAY_4H_MIN) || 240) * 60 * 1000;
}

// ── PAUSA da sequência 4h (16/07/2026) ──────────────────────────────────────
// Decisão do Felipe: 260 envios → 4,2% de reabertura de dossiê não paga o
// custo do template, e a qualidade do número na Meta caiu para média.
// Para RETOMAR: trocar SEQ_HARD_PAUSED para false (o kill switch por env
// SEQ_ENABLED=false continua valendo por cima quando despausada).
const SEQ_HARD_PAUSED = true;

function seqEnabled() {
  return !SEQ_HARD_PAUSED && process.env.SEQ_ENABLED !== 'false';
}

async function scheduleQuizSequence(body) {
  if (!seqEnabled()) return; // pausada: nem agenda (evita pendências órfãs no Redis)
  const phoneNorm = normalizePhone(body.whats || '');
  const perfil = String(body.perfil || '').trim().toUpperCase();
  if (!phoneNorm || !SEQ_PERFIL_SLUG[perfil]) return;
  try {
    const redis = getRedis();
    if (await redis.get(`recovery:optout:${phoneNorm}`)) return;
    if (await redis.get(`seq:done:${phoneNorm}`)) return;   // já passou pela sequência (60d)
    const record = {
      phone:      phoneNorm,
      name:       body.nome || null,
      perfil,
      lid:        body.quiz_lead_event_id || body.lead_event_id || null,
      due_at:     Date.now() + seqDelayMs(),
      created_at: new Date().toISOString(),
    };
    await redis.set(`seq:pending:${phoneNorm}`, JSON.stringify(record), 'EX', 60 * 60 * 48);
    console.log(`[Seq] Agendada 4h: ${phoneNorm} (${perfil}) para ${new Date(record.due_at).toISOString()}`);
  } catch (e) {
    console.error('[Seq] Erro ao agendar:', e.message);
  }
}

async function cancelQuizSequence(phone, reason) {
  const phoneNorm = normalizePhone(phone);
  if (!phoneNorm) return;
  try {
    const removed = await getRedis().del(`seq:pending:${phoneNorm}`);
    if (removed) console.log(`[Seq] Cancelada (${reason}): ${phoneNorm}`);
  } catch {}
}

async function sendSeqMessage(rec) {
  const TOKEN    = process.env.WHATSAPP_CLOUD_TOKEN || process.env.WHATSAPP_ACCESS_TOKEN;
  const PHONE_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const TEMPLATE = process.env.SEQ_TEMPLATE_4H || 'recuperacao_4h';
  const ENABLED  = seqEnabled();

  // Botão → dossiê do perfil, com lid (identidade/EMQ) e marcador de origem
  const slug = SEQ_PERFIL_SLUG[rec.perfil] || 'emocional';
  const params = new URLSearchParams();
  if (rec.lid) params.set('lid', rec.lid);
  params.set('via', 'seq4h');
  const suffix = `d/${slug}?${params.toString()}`;

  const payload = {
    messaging_product: 'whatsapp',
    to: rec.phone,
    type: 'template',
    template: {
      name: TEMPLATE,
      language: { code: 'pt_BR' },
      components: [
        { type: 'body',   parameters: [{ type: 'text', text: firstName(rec.name) || 'querida' }] },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: suffix }] },
      ],
    },
  };

  if (!ENABLED || !TOKEN || !PHONE_ID) {
    console.log('[Seq] SOMBRA — payload WhatsApp:', JSON.stringify(payload));
    return { shadow: true };
  }

  const resp = await fetch(`https://graph.facebook.com/v21.0/${PHONE_ID}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(payload),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`WhatsApp API ${resp.status}: ${JSON.stringify(json.error || json)}`);
  return json;
}

async function seqSweep() {
  if (!seqEnabled()) return; // pausada: pendências existentes expiram pelo TTL (48h)
  const redis = getRedis();
  let keys = [];
  try { keys = await redis.keys('seq:pending:*'); } catch { return; }
  if (!dentroDoHorarioEnvio()) return; // fora do horário — tenta de novo no próximo sweep

  // Teto por varredura: protege contra rajada quando há backlog (ex.: ao ligar
  // SEQ_ENABLED com centenas de pendentes). O restante sai nos próximos sweeps.
  const MAX_PER_SWEEP = Number(process.env.SEQ_MAX_PER_SWEEP) || 30;
  let sentThisSweep = 0;

  for (const key of keys) {
    if (sentThisSweep >= MAX_PER_SWEEP) {
      console.log(`[Seq] Teto de ${MAX_PER_SWEEP} envios nesta varredura atingido — restante no próximo sweep`);
      break;
    }
    let rec = null;
    try {
      const raw = await redis.get(key);
      if (!raw) continue;
      rec = JSON.parse(raw);
      if (Date.now() < rec.due_at) continue;

      // Regras de parada na hora do envio
      if (await redis.get(`recovery:optout:${rec.phone}`)) {
        await redis.del(key);
        continue;
      }
      // Iniciou checkout → a recuperação assume; a sequência sai de cena
      const [recPending, recSent] = await Promise.all([
        redis.get(`recovery:pending:${rec.phone}`),
        redis.get(`recovery:sent:${rec.phone}`),
      ]);
      if (recPending || recSent) {
        await redis.del(key);
        console.log(`[Seq] Descartada (lead no fluxo de checkout): ${rec.phone}`);
        continue;
      }

      const sendingLock = await redis.set(`seq:sending:${rec.phone}`, '4h', 'EX', 5 * 60, 'NX');
      if (!sendingLock) continue;

      const provider = await sendSeqMessage(rec);
      if (provider?.shadow) {
        await redis.del(`seq:sending:${rec.phone}`);
        continue;
      }

      await redis.del(key);
      await redis.del(`seq:sending:${rec.phone}`);
      // Janela de atribuição (24h) + anti-reentrada (60d)
      await redis.set(`seq:conv:4h:${rec.phone}`, new Date().toISOString(), 'EX', 60 * 60 * 24);
      await redis.set(`seq:done:${rec.phone}`, '4h', 'EX', 60 * 60 * 24 * 60);
      await redisIncrStats('seq_sent_4h');
      metricsIncr('seq_sent_4h').catch(() => {});
      sentThisSweep++;
      console.log(`[Seq] Enviada 4h: ${rec.phone} (${rec.perfil})`);
    } catch (e) {
      console.error('[Seq] Erro no envio:', e.message);
      await redisIncrStats('seq_errors');
      await redisSet('ticto:stats:seq_last_error', JSON.stringify({
        at: new Date().toISOString(), phone: rec?.phone,
        attempts: (rec?.attempts || 0) + 1, error: String(e.message).slice(0, 300),
      })).catch(() => {});
      // Orçamento de tentativas (mesmo padrão da recuperação): após 5 falhas
      // a pendência é descartada e contada em seq_dropped.
      try {
        if (rec && key) {
          rec.attempts = (rec.attempts || 0) + 1;
          await redis.del(`seq:sending:${rec.phone}`);
          if (rec.attempts >= 5) {
            await redis.del(key);
            await redisIncrStats('seq_dropped');
            console.warn(`[Seq] Descartada após ${rec.attempts} falhas: ${rec.phone}`);
          } else {
            await redis.set(key, JSON.stringify(rec), 'KEEPTTL');
          }
        }
      } catch {}
    }
  }
}

// ─── Webhook WhatsApp Cloud API (mensagens recebidas) ────────────────────────
//
// Processa respostas das leads no número da recuperação:
//   - SAIR/PARAR/STOP/CANCELAR → blocklist permanente (recovery:optout:{phone})
//     + confirmação em texto livre (permitido: janela de 24h aberta pela lead)
//   - Demais mensagens → apenas logadas (Felipe responde manualmente)
//
// Configurar no painel do app Meta (WhatsApp → Configuration → Webhook):
//   Callback URL: https://<dominio>/api/webhooks/whatsapp
//   Verify token: valor de WHATSAPP_VERIFY_TOKEN
//   Campo assinado: messages

// Verificação do webhook (chamada única do Meta ao cadastrar a URL)
app.get('/api/webhooks/whatsapp', (req, res) => {
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === verifyToken) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  return res.sendStatus(403);
});

// Palavras que ativam o opt-out (comparação sem acentos/pontuação, minúsculas)
const OPTOUT_WORDS = new Set(['sair', 'parar', 'stop', 'cancelar', 'pare']);

function isOptOutText(text) {
  if (!text) return false;
  const t = String(text)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')  // remove acentos
    .toLowerCase().replace(/[^a-z\s]/g, '').trim();
  return OPTOUT_WORDS.has(t);
}

async function sendWhatsAppText(to, bodyText) {
  const TOKEN    = process.env.WHATSAPP_CLOUD_TOKEN;
  const PHONE_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!TOKEN || !PHONE_ID) return;
  const resp = await fetch(`https://graph.facebook.com/v21.0/${PHONE_ID}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: bodyText } }),
  });
  if (!resp.ok) {
    const j = await resp.json().catch(() => ({}));
    throw new Error(`WhatsApp API ${resp.status}: ${JSON.stringify(j.error || j)}`);
  }
}

app.post('/api/webhooks/whatsapp', async (req, res) => {
  res.sendStatus(200); // Meta exige resposta rápida; reenvios são deduplicados pelo id da msg

  try {
    const entries = req.body?.entry || [];
    for (const entry of entries) {
      for (const change of entry.changes || []) {
        // Ignora recibos de entrega/leitura (value.statuses) — só interessa messages
        const messages = change.value?.messages || [];
        for (const msg of messages) {
          const from = normalizePhone(msg.from);
          const text = msg.text?.body || msg.button?.text || null;
          if (!from) continue;

          if (isOptOutText(text)) {
            // Blocklist permanente (sem TTL) + limpa pendências se houver
            await redisSet(`recovery:optout:${from}`, new Date().toISOString());
            hubSync.enviarOptOut(getRedis, from); // vale também para os disparos do Hub
            await redisDel(`recovery:pending:${from}`);
            await redisDel(`seq:pending:${from}`);
            await redisDel(`radar:dossie:pending:${from}`);
            await redisIncrStats('recovery_optout');
            console.log(`[WhatsApp] Opt-out registrado: ${from}`);
            await sendWhatsAppText(from,
              'Pronto! Você não vai mais receber mensagens automáticas por aqui. Se mudar de ideia ou precisar de algo, é só me chamar 💚'
            ).catch(e => console.error('[WhatsApp] Erro na confirmação de opt-out:', e.message));
          } else if (text) {
            // Resposta comum — loga para visibilidade (atendimento manual)
            // e tira a lead da sequência automática: virou conversa
            await cancelQuizSequence(from, 'respondeu');
            console.log(`[WhatsApp] Mensagem recebida de ${from}: ${String(text).slice(0, 200)}`);
          }
        }
      }
    }
  } catch (e) {
    console.error('[WhatsApp] Erro no processamento do webhook:', e.message);
  }
});


app.post('/api/webhooks/ticto', async (req, res) => {
  // Responde 200 imediatamente — Ticto exige resposta rápida (inclusive no ping de validação)
  res.sendStatus(200);

  const body = req.body || {};

  // Blindagem: qualquer erro não previsto (payload de evento novo/inesperado,
  // ex. assinatura) fica contido aqui — sem isso, uma exceção não capturada
  // dentro de um handler async vira unhandled rejection e derruba o processo
  // inteiro (Node 15+), tirando do ar CAPI e formulários junto com a Ticto.
  try {

  console.log('[Ticto] Payload recebido:', JSON.stringify(body, null, 2));

  // Ping de validação do cadastro: body vazio ou sem order
  // (abandoned_cart é o único evento legítimo sem body.order — payload v2 flat)
  if (!body.order && body.status !== 'abandoned_cart') {
    console.log('[Ticto] Ping de validação — sem order, ignorado.');
    return;
  }

  // Validação do token: token é fixo por integração (confirmado — dois payloads distintos, mesmo token).
  // Setar TICTO_WEBHOOK_SECRET no Railway com o valor do campo body.token.
  const secret = process.env.TICTO_WEBHOOK_SECRET;
  if (secret && body.token !== secret) {
    console.warn('[Ticto] Token inválido — payload rejeitado.');
    return; // já respondeu 200; Ticto não reenvia
  }

  // ── Abandono de checkout: agenda recuperação e encerra ──────────────────────
  // Payload v2 flat: status, email, phone, name (nome do CLIENTE, confirmado em
  // teste real — não é o nome da oferta), checkout_url, tracking.src (opcional).
  //
  // checkout_url neste evento é a URL BASE da oferta (ex: .../O3EB65FBD), sem
  // query params — confirmado em teste real. Não é um link de sessão que
  // resume o carrinho especificamente, então não usamos: nosso próprio link
  // (via buildCheckoutSuffix, no envio) é estritamente melhor porque leva
  // email/telefone/nome para pré-preencher o checkout.
  if (body.status === 'abandoned_cart') {
    await redisIncrStats('abandoned_cart');
    metricsIncr('abandoned_cart').catch(() => {});
    const abandonSrc = (body.tracking?.src && body.tracking.src !== 'Não Informado') ? body.tracking.src : null;
    await scheduleCheckoutRecovery({
      phone: body.phone,
      email: body.email || null,
      name:  body.name  || null,
      lid:   abandonSrc,
      stage: 'abandoned_cart',
    });
    return;
  }

  const transactionId = body.order?.hash;
  // status: top-level no payload real da Ticto (body.status); order.status como fallback
  const status        = body.order?.status || body.status;

  if (!transactionId) {
    console.warn('[Ticto] order.hash ausente — não é possível garantir idempotência. Ignorado.');
    return;
  }

  // ── Pix gerado / aguardando pagamento: lead clicou em comprar e não pagou ──
  // Agenda recuperação (mesmo template; se pagar antes, authorized cancela).
  //
  // transaction.payment_method diz o meio (bank_slip | pix | credit_card).
  // Para boleto, a Ticto manda o PDF e a linha digitável da MESMA transação
  // (transaction.bank_slip_url / bank_slip_code) — melhor que mandar a lead
  // de volta pro checkout, pois reativa o pagamento já gerado, sem novo boleto.
  // Campos equivalentes de Pix (pix_code/qr_code) ainda não confirmados em
  // payload real — capturados abaixo com nomes candidatos; checar no log
  // quando um teste de Pix chegar e ajustar se o nome vier diferente.
  // Guardado no registro por ora (não usado no envio ainda: o botão do
  // template WhatsApp tem URL base fixa checkout.ticto.app, não aceita domínio
  // diferente — enviar o boleto por link exigiria template próprio ou texto
  // no corpo da mensagem; ver com o Felipe antes de linkar isso ao envio).
  if (status === 'waiting_payment' || status === 'pix_created') {
    await redisIncrStats(status);
    metricsIncr('waiting_payment').catch(() => {});
    const wpSrc = (body.tracking?.src && body.tracking.src !== 'Não Informado') ? body.tracking.src : null;
    const wpPhoneObj = body.customer?.phone;
    const wpPhone = body.telefone
      || body.phone_number_customer
      || (wpPhoneObj && typeof wpPhoneObj === 'object'
          ? `${(wpPhoneObj.ddi || '+55').replace('+', '')}${wpPhoneObj.ddd || ''}${wpPhoneObj.number || ''}`
          : wpPhoneObj)
      || null;
    const paymentMethod  = body.transaction?.payment_method || null;
    const bankSlipUrl    = body.transaction?.bank_slip_url  || null;
    const bankSlipCode   = body.transaction?.bank_slip_code || null;
    // Nomes candidatos p/ Pix — não confirmados, ajustar após ver payload real
    const pixCode        = body.transaction?.pix_code || body.transaction?.pix_qr_code || body.transaction?.qr_code || null;
    const pixUrl          = body.transaction?.pix_url || body.transaction?.qr_code_url || null;
    if (paymentMethod) {
      console.log(`[Ticto] waiting_payment método=${paymentMethod} bank_slip_url=${bankSlipUrl || 'n/a'} pix_code=${pixCode ? 'presente' : 'n/a'}`);
    }
    await scheduleCheckoutRecovery({
      phone: wpPhone,
      email: body.customer?.email || null,
      name:  body.customer?.name  || null,
      lid:   wpSrc,
      stage: 'waiting_payment',
      paymentMethod,
      bankSlipUrl,
      bankSlipCode,
      pixCode,
      pixUrl,
    });
    return;
  }

  // Filtro de status relevantes
  const RELEVANT = ['authorized', 'refunded', 'chargeback'];
  if (!RELEVANT.includes(status)) {
    console.log(`[Ticto] Status "${status}" não relevante — ignorado.`);
    return;
  }

  // Idempotência: rejeita duplicatas do mesmo hash + status
  const existing = await redisPurchaseGet(transactionId);
  if (existing && existing.status === status) {
    console.log(`[Ticto] Duplicata detectada: ${transactionId} / ${status} — no-op.`);
    return;
  }

  // Extração dos campos para CAPI
  const customerEmail = body.customer?.email || null;
  const customerCpf   = body.customer?.cpf   || null;

  // Phone: Ticto retorna objeto aninhado {ddi, ddd, number} em customer.phone
  // e também como string flat em body.telefone — usar flat como primário
  const phoneObj      = body.customer?.phone;
  const customerPhone = body.telefone
    || body.phone_number_customer
    || (phoneObj && typeof phoneObj === 'object'
        ? `${(phoneObj.ddi || '+55').replace('+', '')}${phoneObj.ddd || ''}${phoneObj.number || ''}`
        : phoneObj)
    || null;

  const paidAmount = body.order?.paid_amount; // centavos
  const value      = typeof paidAmount === 'number' ? paidAmount / 100 : null;

  const fbclid = body.query_params?.fbclid || null;
  const fbp    = body.query_params?.fbp    || null;
  const fbc    = body.query_params?.fbc    || (fbclid ? `fb.1.${Date.now()}.${fbclid}` : null);

  // tracking.src: join key = _leadEventId do quiz. "Não Informado" = compra fora do funil.
  const rawSrc    = body.tracking?.src;
  const srcLeadId = (rawSrc && rawSrc !== 'Não Informado') ? rawSrc : null;

  const productName = body.item?.product_name || null;
  const offerId     = body.item?.offer_id     || null;

  // Persiste o evento (inclui raw payload para debug e auditing)
  const record = {
    transaction_id: transactionId,
    status,
    value,
    email: customerEmail,
    phone: customerPhone,
    src_lead_id: srcLeadId,
    fbc,
    fbp,
    fbclid,
    product_name: productName,
    offer_id: offerId,
    capi_sent_at: null,
    raw_payload: body,
    created_at: new Date().toISOString(),
  };
  await redisPurchaseSet(transactionId, record);

  // Registro permanente no Hub (fire-and-forget, não afeta nada abaixo)
  hubSync.notificarCompra(getRedis, 'ticto', record, {
    name: body.customer?.name || body.name || null,
    evelyn_product: isEvelynCheckoutProduct(offerId, productName),
  });

  // Atualiza estatísticas
  await redisIncrStats('total');
  await redisSetLastEvent(new Date().toISOString());
  if (status === 'authorized') await redisIncrStats('authorized');
  if (fbc) await redisIncrStats('fbc_present');

  console.log(`[Ticto] Evento registrado: ${transactionId} / ${status} / R$ ${value}`);
  console.log(`[Ticto] src_lead_id: ${srcLeadId} | fbc: ${fbc} | email: ${customerEmail}`);

  if (status === 'authorized') {
    // Compra confirmada → cancela recuperação pendente do telefone
    await cancelCheckoutRecovery(customerPhone, 'authorized');

    // O provedor/ID ainda é configurável. Só marca a venda premium quando há
    // correspondência explícita, evitando classificar uma venda Table como Evelyn.
    if (isEvelynCheckoutProduct(offerId, productName)) {
      notifyEvelynCommercialEvent({
        eventId: `checkout:${transactionId}:authorized`,
        eventType: 'evelyn_won',
        phone: customerPhone,
        name: body.customer?.name || body.name || null,
        payload: { revenue_cents: Number.isInteger(paidAmount) ? paidAmount : null, product_id: offerId, transaction_id: transactionId },
      }).catch(e => console.error('[Evelyn] falha ao registrar venda no Hub:', e.message));
    }

    // Série diária p/ dashboard (fire-and-forget) — pós-checagem de
    // idempotência acima, então retries da Ticto não contam duas vezes
    metricsIncr('purchases').catch(() => {});
    if (typeof paidAmount === 'number') metricsIncr('revenue_cents', paidAmount).catch(() => {});

    // Compra por perfil: a Ticto não manda o perfil, então recuperamos pelo
    // telefone (gravado no CompleteRegistration do quiz). É o que permite
    // responder "qual perfil mais compra", e não só qual mais entra no funil.
    try {
      const raw = await redisGet(`quiz:perfil:${customerPhone}`);
      const letra = raw ? perfilLetra(JSON.parse(raw)?.perfil) : null;
      if (letra) {
        metricsIncr(`purchases_${letra}`).catch(() => {});
        if (typeof paidAmount === 'number') {
          metricsIncr(`revenue_cents_${letra}`, paidAmount).catch(() => {});
        }
        // grava no registro p/ o inventário e para auditoria posterior
        await redisPurchaseSet(transactionId, { ...record, perfil: letra });
      }
    } catch (e) {
      console.warn('[Ticto] perfil da compra indisponível:', e.message);
    }

    // Atribuição de recuperação: se este telefone recebeu mensagem de
    // recuperação nas últimas 24h (TTL do marcador recovery:sent), conta a
    // compra como recuperada — métrica que justifica o sistema. Janela de
    // 24h = mesma da dedupe; valor somado em centavos p/ receita recuperada.
    const buyerPhoneNorm = normalizePhone(customerPhone);
    if (buyerPhoneNorm) {
      const sentStage = await redisGet(`recovery:sent:${buyerPhoneNorm}`);
      if (sentStage) {
        await redisIncrStats('recovery_converted');
        await redisIncrStats(`recovery_converted_${sentStage}`);
        metricsIncr('recovery_converted').catch(() => {});
        if (typeof paidAmount === 'number') {
          try { await getRedis().incrby('ticto:stats:recovery_converted_cents', paidAmount); } catch {}
          metricsIncr('recovery_revenue_cents', paidAmount).catch(() => {});
        }
        console.log(`[Recovery] CONVERTIDA (${sentStage}): ${buyerPhoneNorm} — R$ ${value}`);
      }
    }

    // Sequência pós-quiz: compra cancela pendência; atribuição last-touch
    // (recuperação tem prioridade — só credita a sequência se a recuperação
    // não enviou nada nas últimas 24h)
    if (buyerPhoneNorm) {
      await cancelQuizSequence(buyerPhoneNorm, 'authorized');
      try {
        const [seqTouch, recTouch] = await Promise.all([
          getRedis().get(`seq:conv:4h:${buyerPhoneNorm}`),
          getRedis().get(`recovery:sent:${buyerPhoneNorm}`),
        ]);
        if (seqTouch && !recTouch) {
          await redisIncrStats('seq_converted_4h');
          metricsIncr('seq_converted_4h').catch(() => {});
          if (typeof paidAmount === 'number') {
            try { await getRedis().incrby('ticto:stats:seq_revenue_cents', paidAmount); } catch {}
            metricsIncr('seq_revenue_cents', paidAmount).catch(() => {});
          }
          console.log(`[Seq] CONVERTIDA (4h): ${buyerPhoneNorm} — R$ ${value}`);
        }
      } catch {}
    }

    // Fase 2 — lookup do lead no Redis para enriquecimento do Purchase
    // Ordem: src_lead_id (join key exato) → email → sem match
    let leadData = null;
    if (srcLeadId) {
      try {
        const raw = await getRedis().get(`lead:${srcLeadId}`);
        if (raw) { leadData = JSON.parse(raw); console.log(`[Ticto] Lead enriquecido via src: ${srcLeadId}`); }
      } catch {}
    }
    if (!leadData && customerEmail) {
      // Fallback: scan por email (O(n) — só executa se src falhar)
      try {
        const keys = await getRedis().keys('lead:*');
        for (const k of keys) {
          const raw = await getRedis().get(k);
          if (!raw) continue;
          const l = JSON.parse(raw);
          if (l.email === customerEmail) { leadData = l; console.log(`[Ticto] Lead enriquecido via email: ${customerEmail}`); break; }
        }
      } catch {}
    }

    // fbc/fbp: preferir dado do lead (capturado no quiz, mais confiável) sobre o do checkout
    const enrichedFbc        = leadData?.fbc || fbc || null;
    const enrichedFbp        = leadData?.fbp || fbp || body.query_params?.fbp || null;
    const enrichedExternalId = leadData?.external_id || sha256(customerEmail);
    const enrichedPerfil     = leadData?.perfil || null;
    const enrichedTier       = leadData?.tier   || null;

    // Monta payload CAPI Purchase
    const capiPreview = {
      event_name:       'Purchase',
      event_time:       Math.floor(Date.now() / 1000),
      action_source:    'website',
      event_id:         transactionId,
      event_source_url: 'https://www.evelynliu.com.br/raiz',
      user_data: {
        em:          sha256(customerEmail),
        ph:          sha256(normalizePhone(customerPhone || '')),
        external_id: enrichedExternalId,
        fbc:         enrichedFbc  || undefined,
        fbp:         enrichedFbp  || undefined,
        // Do COMPRADOR, nao do req: aqui o req e o servidor da Ticto batendo no
        // webhook. Mandar o IP/UA dele para a Meta e pior do que nao mandar,
        // porque e dado real e errado. Leads salvos antes desta mudanca nao tem
        // os campos: aí vai sem, que e o comportamento honesto.
        client_ip_address: leadData?.client_ip || null,
        client_user_agent: leadData?.client_ua || null,
      },
      custom_data: {
        value,
        // perfil e tier: dados psicológicos sensíveis — ficam no Redis/Make, não vão à Meta
        currency:     'BRL',
        content_name: productName,
        content_ids:  offerId ? [offerId] : undefined,
      },
    };
    // Remove nulls/undefined do user_data
    Object.keys(capiPreview.user_data).forEach(k => {
      if (!capiPreview.user_data[k]) delete capiPreview.user_data[k];
    });

    const PURCHASE_ENABLED = process.env.PURCHASE_CAPI_ENABLED === 'true';

    if (PURCHASE_ENABLED) {
      // Fase 4 — envio real à Meta (só ativar com autorização explícita)
      const PIXEL_ID   = process.env.META_PIXEL_ID;
      const CAPI_TOKEN = process.env.META_CAPI_TOKEN;
      if (PIXEL_ID && CAPI_TOKEN) {
        const metaPayload = { data: [capiPreview] };
        const TEST_CODE = process.env.META_TEST_EVENT_CODE;
        if (TEST_CODE) metaPayload.test_event_code = TEST_CODE;
        fetch(`https://graph.facebook.com/v21.0/${PIXEL_ID}/events?access_token=${CAPI_TOKEN}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(metaPayload),
        })
        .then(r => r.json())
        .then(j => console.log('[Ticto] Purchase CAPI enviado. fbtrace_id:', j.fbtrace_id))
        .catch(e => console.error('[Ticto] Purchase CAPI erro:', e.message));
      }
      // Atualiza registro com capi_sent_at
      await redisPurchaseSet(transactionId, { ...record, capi_sent_at: new Date().toISOString(), capi_preview: capiPreview });
    } else {
      // MODO SOMBRA: loga preview, não envia à Meta
      console.log('[Ticto] SOMBRA — Purchase CAPI preview:', JSON.stringify(capiPreview, null, 2));
      // Atualiza registro com preview para inspeção via /health
      const updated = { ...record, capi_preview: capiPreview };
      await redisPurchaseSet(transactionId, updated);
    }
  }

  if (status === 'refunded' || status === 'chargeback') {
    // TODO: reverter/marcar na tabela de leads; não enviar nada à Meta por ora
    metricsIncr('refunds').catch(() => {});
    console.log(`[Ticto] ${status.toUpperCase()} registrado para ${transactionId} — nenhuma ação na Meta.`);
  }

  } catch (e) {
    console.error('[Ticto] Erro não tratado no processamento do webhook:', e.message, e.stack);
    await redisIncrStats('webhook_unhandled_errors');
  }
});

// ─── Ticto Health ─────────────────────────────────────────────────────────────
// Autenticado por HEALTH_TOKEN (env var simples)

app.get('/api/webhooks/ticto/health', async (req, res) => {
  const token = process.env.HEALTH_TOKEN;
  if (token && req.headers['x-health-token'] !== token) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const stats = await redisGetStats();
  const fbcRate = stats.authorized > 0
    ? Math.round((stats.fbc_present / stats.authorized) * 100) + '%'
    : 'n/a';

  // Estatísticas de recuperação de checkout
  let recovery = {};
  try {
    const redis = getRedis();
    const [pendingKeys, sentIc, sentAb, sentWp, errors, optouts, converted, convertedCents, dropped, lastError] = await Promise.all([
      redis.keys('recovery:pending:*'),
      redis.get('ticto:stats:recovery_sent_ic'),
      redis.get('ticto:stats:recovery_sent_abandoned_cart'),
      redis.get('ticto:stats:recovery_sent_waiting_payment'),
      redis.get('ticto:stats:recovery_errors'),
      redis.keys('recovery:optout:*').then(k => k.length),
      redis.get('ticto:stats:recovery_converted'),
      redis.get('ticto:stats:recovery_converted_cents'),
      redis.get('ticto:stats:recovery_dropped'),
      redis.get('ticto:stats:recovery_last_error'),
    ]);
    const totalSent = (Number(sentIc) || 0) + (Number(sentAb) || 0) + (Number(sentWp) || 0);

    // Dump da fila (mascarado) para diagnóstico: o que são as pendências e se
    // estão vencidas (deviam ter saído no último sweep) ou agendadas p/ o futuro.
    const now = Date.now();
    const maskPhone = (p) => String(p || '').replace(/^(\d{2,4}).*(\d{4})$/, '$1***$2');
    const pendingRaw = pendingKeys.length
      ? await redis.mget(pendingKeys)
      : [];
    const pendingItems = pendingRaw.map((raw, idx) => {
      let r = null;
      try { r = JSON.parse(raw); } catch {}
      return { r, ttl: null, key: pendingKeys[idx] };
    }).filter(x => x.r);
    // TTL de cada chave (detecta entradas velhas prestes a expirar)
    await Promise.all(pendingItems.map(async (x) => {
      try { x.ttl = await redis.ttl(x.key); } catch {}
    }));
    const pendingDetail = pendingItems.map(({ r, ttl }) => ({
      phone:     maskPhone(r.phone),
      stage:     r.stage || null,
      provider:  r.provider || null,
      touch_no:  r.touch_no || 1,
      attempts:  r.attempts || 0,
      overdue:   typeof r.due_at === 'number' ? (r.due_at <= now) : null,
      due_in_min:   typeof r.due_at === 'number' ? Math.round((r.due_at - now) / 60000) : null,
      age_h:        r.created_at ? Math.round((now - new Date(r.created_at).getTime()) / 3600000 * 10) / 10 : null,
      ttl_h:        typeof ttl === 'number' && ttl >= 0 ? Math.round(ttl / 3600 * 10) / 10 : null,
    })).sort((a, b) => (a.due_in_min ?? 0) - (b.due_in_min ?? 0));
    const breakdown = pendingDetail.reduce((acc, it) => {
      const k = `${it.stage || 'unknown'}${it.overdue ? '_overdue' : '_scheduled'}`;
      acc[k] = (acc[k] || 0) + 1;
      return acc;
    }, {});

    // Diagnóstico do canal de envio: sem token/phone id da Cloud API o
    // sendRecoveryMessage cai em modo SOMBRA e a fila nunca drena (attempts 0).
    // O que torna o envio possível depende do canal: pelo SDR é a URL + token
    // do sdr-table; por template é o token + phone id da Cloud API. Mostrar o
    // par errado foi o que escondeu 30 dias de 404 — agora o /health segue o
    // canal que está realmente em uso.
    const canal = recoveryCanal();
    const sdrToken = !!(process.env.SDR_RECOVERY_TOKEN || process.env.RECOVERY_TOKEN);
    const cloudOk = !!(process.env.WHATSAPP_CLOUD_TOKEN || process.env.WHATSAPP_ACCESS_TOKEN)
      && !!process.env.WHATSAPP_PHONE_NUMBER_ID;
    const sendReady = recoveryEnabled() && (canal === 'template' ? cloudOk : sdrToken);
    recovery = {
      enabled: recoveryEnabled(),
      send_mode: sendReady ? 'live' : 'shadow',
      send_channel: canal === 'template'
        ? {
          canal:               'template',
          transport:           'whatsapp_cloud_api',
          token_configured:    !!(process.env.WHATSAPP_CLOUD_TOKEN || process.env.WHATSAPP_ACCESS_TOKEN),
          phone_id_configured: !!process.env.WHATSAPP_PHONE_NUMBER_ID,
          template_cakto:      process.env.WHATSAPP_RECOVERY_TEMPLATE_CAKTO || 'recuperacao_checkout_cakto',
          url_base:            RECOVERY_CHANNELS.cakto.urlBase(),
        }
        : {
          canal:            'sdr',
          transport:        'zapi_agente',
          url:              SDR_RECOVERY_URL,
          token_configured: sdrToken,
          url_base:         RECOVERY_CHANNELS.cakto.urlBase(),
        },
      pending: pendingKeys.length,
      pending_breakdown: breakdown,
      pending_detail:    pendingDetail,
      sent_ic:              Number(sentIc) || 0,
      sent_abandoned_cart:  Number(sentAb) || 0,
      sent_waiting_payment: Number(sentWp) || 0,
      converted:            Number(converted) || 0,
      conversion_rate:      totalSent > 0 ? Math.round(((Number(converted) || 0) / totalSent) * 1000) / 10 + '%' : 'n/a',
      recovered_revenue:    'R$ ' + (((Number(convertedCents) || 0) / 100).toFixed(2)),
      errors:               Number(errors) || 0,
      dropped:              Number(dropped) || 0,
      last_error:           lastError ? JSON.parse(lastError) : null,
      optouts,
    };
  } catch {}

  // Estatísticas da sequência pós-quiz (fase 1: mensagem de 4h)
  let sequence = {};
  try {
    const redis = getRedis();
    const [pending, sent, reopens, converted, revenueCents, errors, seqDropped, seqLastError] = await Promise.all([
      redis.keys('seq:pending:*').then(k => k.length),
      redis.get('ticto:stats:seq_sent_4h'),
      redis.get('ticto:stats:seq_dossie_reopen_4h'),
      redis.get('ticto:stats:seq_converted_4h'),
      redis.get('ticto:stats:seq_revenue_cents'),
      redis.get('ticto:stats:seq_errors'),
      redis.get('ticto:stats:seq_dropped'),
      redis.get('ticto:stats:seq_last_error'),
    ]);
    const sentN = Number(sent) || 0;
    sequence = {
      enabled: seqEnabled(),
      pending,
      sent_4h:          sentN,
      dossie_reopens:   Number(reopens) || 0,
      reopen_rate:      sentN > 0 ? Math.round(((Number(reopens) || 0) / sentN) * 1000) / 10 + '%' : 'n/a',
      converted:        Number(converted) || 0,
      conversion_rate:  sentN > 0 ? Math.round(((Number(converted) || 0) / sentN) * 1000) / 10 + '%' : 'n/a',
      revenue:          'R$ ' + (((Number(revenueCents) || 0) / 100).toFixed(2)),
      errors:           Number(errors) || 0,
      dropped:          Number(seqDropped) || 0,
      last_error:       seqLastError ? JSON.parse(seqLastError) : null,
    };
  } catch {}

  return res.json({
    status: 'ok',
    purchase_capi_enabled: process.env.PURCHASE_CAPI_ENABLED === 'true',
    total_events_received: stats.total,
    authorized_count:      stats.authorized,
    last_event_at:         stats.lastAt || null,
    fbc_match_rate:        fbcRate,
    recovery,
    sequence,
  });
});

// ─── Webhook Cakto (pay.cakto.com.br) — MIGRAÇÃO GRADUAL, fase captura ─────────
//
// Nova plataforma de pagamento rodando em PARALELO ao Ticto (teste A/B no slug
// /raiz-cacto). Este handler é ISOLADO do Ticto de propósito:
//   - persiste todo payload cru em cakto:raw:<id> (p/ descobrir os outros eventos:
//     reembolso, chargeback, pix, abandono — só temos o purchase_approved por ora)
//   - registra a compra em cakto:purchase:<id> (prefixo próprio → não polui o
//     dashboard Ticto até a dimensão de provider ser ligada, passo #5 do plano)
//   - NÃO incrementa os contadores do funil nem dispara Purchase CAPI ainda:
//     fase de captura/validação primeiro
//
// Campos do payload Cakto (confirmados pelo exemplo do Felipe, jul/2026):
//   secret            → autenticação (fixa no corpo, como o token do Ticto)
//   event             → purchase_approved | (refund/chargeback/pix/abandono: ver no teste)
//   data.id           → id da transação (idempotência)
//   data.amount       → valor pago em REAIS (não centavos!) — já com desconto
//   data.fees         → taxa da Cakto em reais → líquido exato = amount - fees
//   data.offer.id     → oferta (atribuição por canal)
//   data.customer     → name/email/phone (phone = DDD+numero, sem 55)
//   data.fbc/fbp      → capturados pela Cakto (bom p/ o Purchase CAPI depois)
//   data.sck / utm_*  → candidatos à JOIN KEY (o _leadEventId que o quiz manda).
// JOIN KEY do Cakto — SÓ o `sck`. É o único campo que NÓS injetamos no checkout
// do /raiz-cakto (goOffer seta ?sck=<_leadEventId>). utm_content/utm_term/refId
// NÃO entram: refId é ref interna do Cakto (sempre existe) e os utm vêm do
// anúncio/Cakto — no payload de teste utm_content veio "example" e virou um
// join key falso que nunca casaria com lead:{_leadEventId}. Confirmado no 1º
// teste real (b6f6325f): sck=null, utm_content="example" → src saía "example".
// Fallback robusto: se a Cakto não copiar o sck para data.sck, ele ainda vive na
// query string de data.checkoutUrl (a Cakto ecoa a URL de checkout com os params).
const CAKTO_SRC_CANDIDATES = ['sck', 'utm_content', 'utm_term']; // só p/ auditoria (raw_tracking)

/**
 * Produtos vendidos pela Cakto, por slug do checkout.
 *
 * O nome do produto no Purchase vinha com fallback fixo em 'Protocolo Raiz':
 * qualquer venda sem product_name no payload — inclusive a Sessão Raiz —
 * chegava à Meta rotulada como PR, misturando dois produtos de preço e
 * margem diferentes no mesmo sinal de conversão.
 */
const PRODUTOS_CAKTO = [
  { slug: 'ak63ytv',  nome: 'Sessão Raiz' },
  { slug: 'vuq4djv',  nome: 'Protocolo Raiz' },
  // Checkout do /raiz-radar, R$ 127. Sem esta linha a compra caia no fallback
  // e chegava à Meta com o nome de outro produto, misturando preço e margem
  // no mesmo sinal — o mesmo bug que a Sessão Raiz já teve.
  { slug: '3azm4o3',  nome: 'A Primeira Ruptura' },
];

/** Nome do produto, do mais confiável (slug do checkout) ao mais frouxo. */
function produtoDaCompra(d = {}, record = {}) {
  const url = String(d.checkoutUrl || '');
  const porSlug = PRODUTOS_CAKTO.find((p) => url.includes(p.slug));
  if (porSlug) return porSlug.nome;
  return record.product_name || record.offer_name || d.product?.name || d.offer?.name || 'Produto Table';
}

function extractCaktoJoinKey(d) {
  const direct = d.sck && d.sck !== 'Não Informado' ? String(d.sck) : null;
  if (direct) return direct;
  if (d.checkoutUrl) {
    try {
      const s = new URL(d.checkoutUrl).searchParams.get('sck');
      if (s && s !== 'Não Informado') return s;
    } catch { /* checkoutUrl malformada — ignora */ }
  }
  return null;
}

/**
 * Cria o mapa da compradora e tenta entregar por WhatsApp.
 *
 * O token e sorteado aqui e e a unica chave do entregavel. Guardamos os dois
 * sentidos: `pr:mapa:<token>` para abrir a pagina, e `pr:mapa:lead:<radarId>`
 * para a pagina de obrigado achar o mapa sem depender do WhatsApp.
 *
 * A segunda via existe porque envio nao e garantido: numero errado, instancia
 * Z-API fora do ar, compra sem telefone. A pagina de obrigado entrega o link na
 * hora, dentro da sessao em que ela ainda esta, e o WhatsApp vira redundancia
 * em vez de ser o unico caminho ate o que ela pagou.
 */
async function entregarMapaPrimeiraRuptura(record, d = {}) {
  const token   = crypto.randomBytes(16).toString('hex');
  const radarId = record.src_lead_id || null;
  const nome    = d.customer?.name || null;

  const ref = { radar_id: radarId, nome, phone: record.phone || null, at: new Date().toISOString() };
  // Um ano: a cliente volta ao mapa durante os sete dias e depois da sessao.
  await redisSet(`pr:mapa:${token}`, JSON.stringify(ref), 'EX', 60 * 60 * 24 * 365);
  if (radarId) await redisSet(`pr:mapa:lead:${radarId}`, token, 'EX', 60 * 60 * 24 * 365);

  const base     = 'https://www.evelynliu.com.br';
  const urlMapa  = `${base}/mapa-primeira-ruptura?t=${token}`;
  const urlObrig = `${base}/obrigado-primeira-ruptura`;
  console.log(`[pr-mapa] token criado: ${token} | radar=${radarId || '(sem join key)'} | ${urlMapa}`);

  if (!record.phone) {
    console.warn('[pr-mapa] compra sem telefone — mapa existe, entrega por WhatsApp impossivel');
    await marcarEntrega(token, { envio: 'sem_telefone' });
    return { token, urlMapa, sem_telefone: true };
  }

  // O resultado do envio fica GRAVADO no proprio registro. Antes ele so existia
  // no log do Railway, que e onde a gente nao consegue olhar quando a pergunta
  // aparece dias depois ("as tres vendas entregaram?"). Sem isto, falha de
  // entrega e indistinguivel de entrega que ninguem conferiu.
  try {
    const r = await enviarMapaPorWhatsapp({ phone: record.phone, nome, urlMapa, urlObrig });
    await marcarEntrega(token, { envio: r?.shadow ? 'sombra' : 'enviado', faltando: r?.faltando || null });
  } catch (e) {
    await marcarEntrega(token, { envio: 'erro', erro: e.message.slice(0, 300) });
    throw e;
  }
  return { token, urlMapa };
}

/** Anota o desfecho da entrega sem perder o resto do registro. */
async function marcarEntrega(token, patch) {
  try {
    const cru = await redisGet(`pr:mapa:${token}`);
    if (!cru) return;
    const ref = JSON.parse(cru);
    await redisSet(`pr:mapa:${token}`, JSON.stringify({ ...ref, ...patch, envio_em: new Date().toISOString() }),
      'EX', 60 * 60 * 24 * 365);
  } catch (e) { console.error('[pr-mapa] marcarEntrega:', e.message); }
}

/**
 * Mensagem do mapa pela Z-API da PESQUISA DE SATISFACAO
 * (ZAPI_SATISFACAO_INSTANCE_ID / _TOKEN / _CLIENT_TOKEN).
 *
 * E uma instancia separada da Karina desde 30/09/2026, de proposito: mantem
 * este trafego sem ligacao com a conta de anuncios e nao arrisca a instancia
 * que ja esta de pe. NAO existe fallback para o ZAPI_* puro: cair na instancia
 * da Karina em silencio desfaria essa separacao sem ninguem perceber.
 *
 * Z-API manda texto livre e nao conhece janela de 24h, entao os dois links
 * cabem na mesma mensagem sem depender de template aprovado na Meta. Era esse
 * o impedimento: a compradora acabou de pagar e nunca nos escreveu.
 *
 * As credenciais ficam AQUI e nao num salto para o Hub de proposito. Worker
 * novo que depende de resolver URL e segredo de outro servico ja passou quatro
 * dias enviando zero sem ninguem ver, porque falha de envio nao grita.
 */
async function enviarMapaPorWhatsapp({ phone, nome, urlMapa, urlObrig }) {
  const base        = process.env.ZAPI_SATISFACAO_BASE_URL || process.env.ZAPI_BASE_URL || 'https://api.z-api.io';
  const instanceId  = process.env.ZAPI_SATISFACAO_INSTANCE_ID;
  const token       = process.env.ZAPI_SATISFACAO_TOKEN;
  const clientToken = process.env.ZAPI_SATISFACAO_CLIENT_TOKEN;

  const primeiro = firstName(nome);
  const mensagem = [
    `${primeiro ? 'Oi, ' + primeiro + '!' : 'Oi!'} Aqui é a Table.`,
    '',
    'Seu mapa da Primeira Ruptura está pronto. São sete dias, com um áudio e uma prática por dia, e os áudios foram escolhidos pelo ponto em que a sua rotina aperta:',
    urlMapa,
    '',
    'A sua conversa individual com a nutricionista já pode ser marcada. Não precisa esperar terminar os sete dias, e chegar nela com alguma coisa testada muda o que dá para fazer ali:',
    urlObrig,
    '',
    'Qualquer dúvida, é só responder por aqui.',
  ].join('\n');

  const faltando = [
    !instanceId  && 'ZAPI_SATISFACAO_INSTANCE_ID',
    !token       && 'ZAPI_SATISFACAO_TOKEN',
    !clientToken && 'ZAPI_SATISFACAO_CLIENT_TOKEN',
  ].filter(Boolean);

  if (faltando.length) {
    console.log(`[pr-mapa] SOMBRA — nao enviado, falta ${faltando.join(', ')}. destino=${phone} mapa=${urlMapa}`);
    return { shadow: true, faltando };
  }

  const resp = await fetch(`${base}/instances/${instanceId}/token/${token}/send-text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Client-Token': clientToken },
    body: JSON.stringify({ phone, message: mensagem }),
  });
  const corpo = await resp.text();
  if (!resp.ok) throw new Error(`Z-API ${resp.status}: ${corpo.slice(0, 200)}`);
  console.log(`[pr-mapa] enviado para ${phone} | ${corpo.slice(0, 120)}`);
  return { ok: true };
}

app.post('/api/webhooks/cakto', async (req, res) => {
  res.sendStatus(200); // responde já; processa depois (async não pode rejeitar aqui)
  try {
    const body = req.body || {};

    // Auth: se CAKTO_WEBHOOK_SECRET estiver definido, exige bater. Sem env
    // (primeiro teste), captura mesmo assim mas avisa.
    const expected = process.env.CAKTO_WEBHOOK_SECRET;
    if (expected && body.secret !== expected) {
      console.warn('[Cakto] secret inválido — payload rejeitado.');
      return;
    }
    if (!expected) console.warn('[Cakto] CAKTO_WEBHOOK_SECRET não configurado — capturando sem validar.');

    const d = body.data || {};
    const id = d.id || d.refId;
    const event = body.event || d.status || 'desconhecido';
    if (!id) {
      console.warn('[Cakto] payload sem data.id — não dá p/ garantir idempotência. Ignorado.', JSON.stringify(body).slice(0, 300));
      return;
    }

    // 1) Persiste o cru de QUALQUER evento (descoberta de schema)
    await redisSet(`cakto:raw:${id}`, JSON.stringify(body), 'EX', 60 * 60 * 24 * 30);

    // Loga os candidatos a join key — é o que precisamos confirmar no 1º teste.
    // refId vai junto no log (só p/ referência), mas NÃO é usado como src.
    const srcCand = Object.fromEntries(CAKTO_SRC_CANDIDATES.map(k => [k, d[k] ?? null]));
    console.log(`[Cakto] evento=${event} id=${id} amount=${d.amount} fees=${d.fees} offer=${d.offer?.id} joinKeyCandidatos=${JSON.stringify(srcCand)} refId=${d.refId ?? null}`);

    // A Ruptura: fora do fluxo do PR (sem Purchase no pixel principal, sem
    // recuperação de Pix do Protocolo). Ver src/ruptura.js.
    // O Hub recebe a compra e o reembolso com product_name 'A Ruptura': lá ela
    // não conta como PR (is_pr = false) e serve para tirar quem comprou das
    // reativações da Ruptura.
    if (ehRuptura(d)) {
      const statusHub = event === 'purchase_approved' ? 'purchase_approved'
        : /chargeback/i.test(String(event)) ? 'chargeback'
        : /refund|reembols|estorn/i.test(String(event)) ? 'refunded' : null;
      if (statusHub) {
        hubSync.notificarCompra(getRedis, 'cakto', {
          transaction_id: id,
          status: statusHub,
          phone: normalizePhone(d.customer?.phone || ''),
          email: d.customer?.email || null,
          src_lead_id: extractCaktoJoinKey(d),
          offer_id: d.offer?.id || null, offer_name: d.offer?.name || null,
          product_name: 'A Ruptura',
          value: typeof d.amount === 'number' ? d.amount : Number(d.amount) || null,
          created_at: d.paidAt || d.createdAt || null,
        }, { name: d.customer?.name || null });
      }
      if (event === 'purchase_approved') {
        const phone = normalizePhone(d.customer?.phone || '');
        await redisSet(`cakto:ruptura:${id}`, JSON.stringify({
          transaction_id: id, value: typeof d.amount === 'number' ? d.amount : Number(d.amount) || null,
          email: d.customer?.email || null, phone, offer_id: d.offer?.id || null,
          coupon: d.coupon || d.couponCode || null, created_at: d.paidAt || d.createdAt || new Date().toISOString(),
        }), 'EX', 60 * 60 * 24 * 365);
        if (phone) cancelCheckoutRecovery(phone, 'compra Ruptura').catch(() => {});
        if (phone) hubSync.cancelarCadenciaQuiz(phone).catch(() => {});
        console.log(`[Cakto] compra da Ruptura registrada fora do fluxo do PR: ${id} | R$${d.amount}`);
      } else {
        console.log(`[Cakto] evento ${event} da Ruptura ignorado no fluxo do PR: ${id}`);
      }
      return;
    }

    // 2) Compra aprovada → registra normalizado (isolado, prefixo cakto:)
    // Só o event 'purchase_approved' conta como venda. NÃO confiar em
    // d.status === 'paid': o payload-teste da Cakto e o pix_gerado chegam com
    // status 'paid'/'waiting_payment' e causariam Purchase CAPI falso.
    const aprovado = event === 'purchase_approved';
    if (aprovado) {
      const srcLeadId = extractCaktoJoinKey(d); // só sck (direto ou via checkoutUrl)
      const value = typeof d.amount === 'number' ? d.amount : Number(d.amount) || null; // REAIS
      const fees  = typeof d.fees === 'number' ? d.fees : Number(d.fees) || 0;
      const record = {
        provider:       'cakto',
        transaction_id: id,
        status:         d.status || 'paid',
        value,                                   // reais
        fees,                                    // reais
        net_value:      value != null ? Math.round((value - fees) * 100) / 100 : null, // líquido exato
        email:          d.customer?.email || null,
        phone:          normalizePhone(d.customer?.phone || ''),
        src_lead_id:    srcLeadId,               // join key (a confirmar qual campo)
        fbc:            d.fbc || null,
        fbp:            d.fbp || null,
        offer_id:       d.offer?.id || null,
        offer_name:     d.offer?.name || null,
        product_name:   d.product?.name || null,
        payment_method: d.paymentMethod || null,
        raw_tracking:   srcCand,                 // guarda todos p/ auditoria
        capi_sent_at:   null,                    // preenchido abaixo se o Purchase CAPI disparar
        created_at:     d.paidAt || d.createdAt || new Date().toISOString(),
      };
      await redisSet(`cakto:purchase:${id}`, JSON.stringify(record), 'EX', 60 * 60 * 24 * 90);
      // Registro permanente no Hub (fire-and-forget, não afeta nada abaixo)
      hubSync.notificarCompra(getRedis, 'cakto', { ...record, status: 'purchase_approved' }, { name: d.customer?.name || null });
      console.log(`[Cakto] compra registrada: ${id} | R$${value} (líq R$${record.net_value}) | src=${srcLeadId || '(sem join key!)'} | offer=${record.offer_id}`);

      // Comprou → cancela a recuperação de checkout pendente desse telefone
      // (senão o sweep manda o WhatsApp de recuperação pra quem já pagou).
      if (record.phone) cancelCheckoutRecovery(record.phone, 'compra Cakto').catch(() => {});
      // ...e também a cadência pós-quiz no sdr-table (D+1/D+3/D+5).
      if (record.phone) hubSync.cancelarCadenciaQuiz(record.phone).catch(() => {});
      // ...e o dossiê da Primeira Ruptura, se ainda não saiu.
      if (record.phone) dossieRuptura.cancelarDossie(getRedis(), record.phone).catch(() => {});

      // Comprou A Primeira Ruptura → nasce o mapa dela.
      if (produtoDaCompra(d, record) === 'A Primeira Ruptura') {
        entregarMapaPrimeiraRuptura(record, d).catch(e => console.error('[pr-mapa] entrega:', e.message));
      }

      // Purchase CAPI (A/B Cakto): sem pixel na Cakto, a compra vai ao Meta SÓ
      // por aqui. event_id = id da transação → o Meta deduplica retries do
      // webhook (mesma ideia do order.hash do Ticto). Enriquece pelo join key
      // (lead:{sck}) p/ fbc/fbp/external_id — é o que dá EMQ alto. Sem perfil/
      // tier no payload (dado psicológico fica só no Redis).
      const CAKTO_PURCHASE_CAPI = process.env.CAKTO_PURCHASE_CAPI_ENABLED === 'true';
      // Isolamento: vendas do funil TikTok NÃO vão pro Meta (têm webhook próprio,
      // /api/webhooks/cakto-tiktok). Guard só age quando o lead é channel:'tiktok'.
      let _leadChannel = null;
      let _leadFunnel = null;
      try {
        const _lr = await getRedis().get('lead:' + srcLeadId);
        if (_lr) { const _l = JSON.parse(_lr); _leadChannel = _l.channel || null; _leadFunnel = _l.funnel || null; }
      } catch {}
      const _isolatedChannel = ['tiktok', 'google'].includes(_leadChannel);
      if (_isolatedChannel) console.log('[Cakto] venda do funil ' + _leadChannel + ' — Purchase Meta pulado (isolado).');
      // Pixel do funil que originou a venda. O Radar (/raiz-v2) roda na conta
      // da LIA com pixel próprio: mandar a venda dele para o pixel principal
      // desfaz justamente a separação que o funil existe para manter.
      const credCompra = credenciaisCapi({ funnel: _leadFunnel });
      const produto = produtoDaCompra(d, record);
      if (CAKTO_PURCHASE_CAPI && value != null && !_isolatedChannel && credCompra.v2 && !credCompra.accessToken) {
        console.warn(`[Cakto] venda do /raiz-v2 sem RAIZ_V2_CAPI_TOKEN — Purchase NÃO enviado: ${id} | ${produto} | R$${value}`);
      } else if (CAKTO_PURCHASE_CAPI && value != null && !_isolatedChannel) {
        const enr = await enrichFromLid(srcLeadId, {
          phone: record.phone, em: record.email, fbc: record.fbc, fbp: record.fbp,
        });
        sendCapiEvent({
          eventName: 'Purchase',
          phone: enr.phone, em: enr.em, fbc: enr.fbc, fbp: enr.fbp, fn: enr.fn,
          external_id: enr.external_id || (record.email ? sha256(record.email) : undefined),
          customData: {
            value,
            currency: 'BRL',
            content_name: produto,
            content_ids: record.offer_id ? [record.offer_id] : undefined,
          },
          clientIp: enr.client_ip, clientUserAgent: enr.client_ua,
          eventSourceUrl: produto === 'Sessão Raiz'
            ? 'https://www.evelynliu.com.br/sessao-raiz'
            : 'https://www.evelynliu.com.br/raiz-cakto',
          eventId: id,
          pixelId: credCompra.pixelId, accessToken: credCompra.accessToken,
        }).catch((e) => console.error('[Cakto] Purchase CAPI erro:', e.message));
        await redisSet(`cakto:purchase:${id}`, JSON.stringify({ ...record, produto, capi_sent_at: new Date().toISOString(), capi_pixel: credCompra.pixelId }), 'EX', 60 * 60 * 24 * 90);
        console.log(`[Cakto] Purchase CAPI enviado: ${id} | ${produto} | R$${value} | pixel=${credCompra.pixelId} | src=${srcLeadId || '(sem join key)'}`);
      } else if (!CAKTO_PURCHASE_CAPI) {
        console.log(`[Cakto] Purchase CAPI desligado (CAKTO_PURCHASE_CAPI_ENABLED != true) — ${id} só registrado.`);
      }
    }

    // 2b) Reembolso/chargeback → só avisa o Hub, que tira a compra do
    // "comprou o PR". Nada mais do fluxo Cakto muda.
    if (/refund|chargeback|reembols|estorn/i.test(String(event))) {
      hubSync.notificarCompra(getRedis, 'cakto', {
        transaction_id: id,
        status: /chargeback/i.test(String(event)) ? 'chargeback' : 'refunded',
        phone: normalizePhone(d.customer?.phone || ''),
        email: d.customer?.email || null,
        src_lead_id: extractCaktoJoinKey(d),
        offer_id: d.offer?.id || null, offer_name: d.offer?.name || null,
        product_name: d.product?.name || null,
        value: typeof d.amount === 'number' ? d.amount : Number(d.amount) || null,
      }, { name: d.customer?.name || null });
    }

    // 3) Pix gerado e NÃO pago (status waiting_payment) → recuperação de
    // checkout com 2 toques: t+15min e ~10min antes do pix expirar. O
    // purchase_approved posterior cancela a pendência (não manda se pagar).
    if (event === 'pix_gerado' && d.status === 'waiting_payment') {
      const phone   = normalizePhone(d.customer?.phone || '');
      const pixCode = d.pix?.qrCode || null;
      const srcLeadId = extractCaktoJoinKey(d);
      // expirationDate vem "YYYY-MM-DD HH:MM:SS.ffffff+00:00" (UTC) → Date
      const expMs = d.pix?.expirationDate
        ? new Date(String(d.pix.expirationDate).replace(' ', 'T')).getTime()
        : null;
      if (phone && pixCode) {
        const t1 = Date.now() + 15 * 60 * 1000;                              // toque 1
        const t2 = (expMs && !isNaN(expMs) && (expMs - 10 * 60 * 1000) > t1) // toque 2
          ? (expMs - 10 * 60 * 1000) : null;
        await scheduleCheckoutRecovery({
          phone,
          email: d.customer?.email || null,
          name:  d.customer?.name  || null,
          lid:   srcLeadId,
          stage: 'waiting_payment',
          // Pix do checkout do Radar recupera com o modelo da Primeira Ruptura.
          provider: String(d.checkoutUrl || '').includes(RADAR_CAKTO_PATH.split('_')[0]) ? 'radar' : 'cakto',
          paymentMethod: 'pix',
          pixCode,
          pixUrl: d.checkoutUrl || null,
          dueAt: t1,
          touch2At: t2,
          pixExpiration: d.pix?.expirationDate || null,
        });
        console.log(`[Cakto] pix_gerado não pago → recuperação agendada: ${phone} | t1=${new Date(t1).toISOString()} | t2=${t2 ? new Date(t2).toISOString() : '(sem)'}`);
      }
    }
  } catch (err) {
    console.error('[Cakto] erro ao processar webhook:', err.message);
  }
});

// ─── Webhook Cakto → TikTok (CompletePayment) ────────────────────────────────
// Endpoint DEDICADO ao funil TikTok. Crie um webhook novo na Cakto apontando pra
// cá. Recebe as vendas e só dispara CompletePayment no TikTok quando a venda veio
// do canal TikTok (lead:{sck}.channel === 'tiktok'). Isolado do Meta.
// VALIDAR com Cakto (modo teste) + TikTok Test Events antes de confiar.
app.post('/api/webhooks/cakto-tiktok', async (req, res) => {
  res.sendStatus(200);
  try {
    const body = req.body || {};
    const expected = process.env.CAKTO_WEBHOOK_SECRET;
    if (expected && body.secret !== expected) { console.warn('[Cakto-TT] secret inválido — ignorado.'); return; }

    const d = body.data || {};
    const id = d.id || d.refId;
    const aprovado = (body.event || d.status) === 'purchase_approved' || d.status === 'paid';
    if (!id || !aprovado) return;

    const srcLeadId = extractCaktoJoinKey(d);
    if (!srcLeadId) { console.warn('[Cakto-TT] venda sem join key (sck) — não atribui.'); return; }

    // Só age se o lead veio do funil TikTok
    let lead = null;
    try { const lr = await getRedis().get('lead:' + srcLeadId); if (lr) lead = JSON.parse(lr); } catch {}
    if (!lead || lead.channel !== 'tiktok') {
      console.log('[Cakto-TT] venda não-TikTok (' + (lead?.channel || 'sem lead') + ') — ignorada.');
      return;
    }

    const TOKEN = process.env.TIKTOK_CAPI_TOKEN;
    const PIXEL = process.env.TIKTOK_PIXEL_ID || 'D9KG3FBC77U751E5R0AG';
    if (!TOKEN) { console.error('[Cakto-TT] TIKTOK_CAPI_TOKEN ausente — evento não enviado.'); return; }

    const value = typeof d.amount === 'number' ? d.amount : Number(d.amount) || null;
    const email = d.customer?.email || lead.email || null;
    const phone = normalizePhone(d.customer?.phone || lead.phone || '');

    const user = {};
    if (email)            user.email = sha256(String(email).toLowerCase().trim());
    if (phone)            user.phone = sha256('+' + phone);
    if (lead.external_id) user.external_id = lead.external_id;
    if (lead.ttclid)      user.ttclid = lead.ttclid;
    if (lead.ttp)         user.ttp = lead.ttp;

    const payload = {
      event_source: 'web',
      event_source_id: PIXEL,
      data: [{
        event:      'CompletePayment',
        event_time: Math.floor(Date.now() / 1000),
        event_id:   String(id),   // dedup por transação (retries do webhook)
        user,
        page:       { url: 'https://www.evelynliu.com.br/raiz-tiktok' },
        properties: {
          value:    value != null ? value : undefined,
          currency: 'BRL',
          contents: [{ content_id: 'protocolo-raiz', content_type: 'product', content_name: d.product?.name || 'Protocolo Raiz' }],
        },
      }],
    };

    const r = await fetch('https://business-api.tiktok.com/open_api/v1.3/event/track/', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'Access-Token': TOKEN },
      body:    JSON.stringify(payload),
    });
    const j = await r.json();
    if (j.code !== 0) console.error('[Cakto-TT] Erro TikTok:', JSON.stringify(j));
    else console.log('[Cakto-TT] CompletePayment TikTok enviado:', id, '· R$' + value);
  } catch (err) {
    console.error('[Cakto-TT] erro:', err.message);
  }
});

// ─── Webhook Cakto → Google Ads (offline click conversion) ───────────────────
// Endpoint DEDICADO ao funil Google. Só sobe a conversão de compra pro Google Ads
// quando a venda veio do canal Google (lead:{sck}.channel === 'google') e tem gclid.
// Isolado de Meta/TikTok. Usa a Google Ads API (uploadClickConversions) — precisa
// das credenciais GOOGLE_ADS_* (só quando a conta estiver ATIVA; developer token
// exige aprovação). VALIDAR com o diagnóstico de conversões do Google Ads.
app.post('/api/webhooks/cakto-google', async (req, res) => {
  res.sendStatus(200);
  try {
    const body = req.body || {};
    const expected = process.env.CAKTO_WEBHOOK_SECRET;
    if (expected && body.secret !== expected) { console.warn('[Cakto-GG] secret inválido — ignorado.'); return; }

    const d = body.data || {};
    const id = d.id || d.refId;
    const aprovado = (body.event || d.status) === 'purchase_approved' || d.status === 'paid';
    if (!id || !aprovado) return;

    const srcLeadId = extractCaktoJoinKey(d);
    if (!srcLeadId) { console.warn('[Cakto-GG] venda sem join key (sck) — não atribui.'); return; }

    let lead = null;
    try { const lr = await getRedis().get('lead:' + srcLeadId); if (lr) lead = JSON.parse(lr); } catch {}
    if (!lead || lead.channel !== 'google') { console.log('[Cakto-GG] venda não-Google (' + (lead?.channel || 'sem lead') + ') — ignorada.'); return; }
    if (!lead.gclid) { console.warn('[Cakto-GG] lead Google sem gclid — não dá p/ atribuir ao clique.'); return; }

    const DEV_TOKEN   = process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
    const CLIENT_ID   = process.env.GOOGLE_ADS_CLIENT_ID;
    const CLIENT_SEC  = process.env.GOOGLE_ADS_CLIENT_SECRET;
    const REFRESH     = process.env.GOOGLE_ADS_REFRESH_TOKEN;
    const CUSTOMER_ID = (process.env.GOOGLE_ADS_CUSTOMER_ID || '').replace(/-/g, '');
    const LOGIN_CID   = (process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || '').replace(/-/g, '');
    const ACTION_ID   = process.env.GOOGLE_ADS_PURCHASE_ACTION_ID; // id numérico da conversion action de importação
    if (!DEV_TOKEN || !CLIENT_ID || !CLIENT_SEC || !REFRESH || !CUSTOMER_ID || !ACTION_ID) {
      console.error('[Cakto-GG] credenciais Google Ads ausentes — conversão não enviada. Configure GOOGLE_ADS_* no Railway.');
      return;
    }

    const value = typeof d.amount === 'number' ? d.amount : Number(d.amount) || null;

    // 1) OAuth: refresh_token → access_token
    const tokRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SEC, refresh_token: REFRESH, grant_type: 'refresh_token' }),
    });
    const tok = await tokRes.json();
    if (!tok.access_token) { console.error('[Cakto-GG] OAuth falhou:', JSON.stringify(tok)); return; }

    // 2) conversionDateTime no formato 'yyyy-mm-dd hh:mm:ss+00:00' (UTC)
    const dt = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '+00:00');

    // 3) upload da click conversion
    const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + tok.access_token, 'developer-token': DEV_TOKEN };
    if (LOGIN_CID) headers['login-customer-id'] = LOGIN_CID;

    const payload = {
      conversions: [{
        gclid: lead.gclid,
        conversionAction: `customers/${CUSTOMER_ID}/conversionActions/${ACTION_ID}`,
        conversionDateTime: dt,
        conversionValue: value != null ? value : undefined,
        currencyCode: 'BRL',
        orderId: String(id), // dedup por transação
      }],
      partialFailure: true,
    };

    const url = `https://googleads.googleapis.com/v17/customers/${CUSTOMER_ID}:uploadClickConversions`;
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
    const j = await r.json();
    if (j.partialFailureError || !r.ok) console.error('[Cakto-GG] Erro Google Ads:', JSON.stringify(j));
    else console.log('[Cakto-GG] Conversão Google enviada:', id, '· R$' + value);
  } catch (err) {
    console.error('[Cakto-GG] erro:', err.message);
  }
});

// Health/debug do Cakto: últimos payloads capturados, p/ validar sem acesso ao Redis
app.get('/api/webhooks/cakto/health', async (req, res) => {
  const token = process.env.HEALTH_TOKEN;
  if (token && req.headers['x-health-token'] !== token) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const redis = getRedis();

    // ?id=<transaction_id> → dump do payload cru + registro normalizado.
    // É o que uso p/ confirmar o campo do join key (sck) e descobrir o schema
    // dos eventos que ainda não conhecemos (refund/chargeback/abandono).
    const lookupId = (req.query.id || '').trim();
    if (lookupId) {
      const raw = await redis.get(`cakto:raw:${lookupId}`);
      const pur = await redis.get(`cakto:purchase:${lookupId}`);
      return res.json({
        id: lookupId,
        encontrado: !!raw,
        raw: raw ? JSON.parse(raw) : null,
        registro_normalizado: pur ? JSON.parse(pur) : null,
      });
    }

    const rawKeys = await redis.keys('cakto:raw:*');
    const purKeys = await redis.keys('cakto:purchase:*');
    const ultimos = [];
    for (const k of rawKeys.slice(-5)) {
      const raw = await redis.get(k);
      if (raw) { try { const b = JSON.parse(raw); ultimos.push({ id: b.data?.id, event: b.event, amount: b.data?.amount, sck: b.data?.sck, utm_content: b.data?.utm_content }); } catch {} }
    }
    res.json({
      secret_configurado: !!process.env.CAKTO_WEBHOOK_SECRET,
      payloads_capturados: rawKeys.length,
      compras_registradas: purKeys.length,
      ultimos_eventos: ultimos,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── /tictovscakto — comparativo A/B dos checkouts (PÚBLICO, sem token) ───────
//
// Simples de propósito: quantitativos + conversão de cada checkout. Maçã com
// maçã: lado Ticto = compras do checkout do /raiz (offer primário) ÷ IC do
// /raiz (evt_ic_raiz); lado Cakto = compras Cakto ÷ IC do /raiz-cakto
// (evt_ic_cakto). Contado a partir do início do teste (?since=YYYY-MM-DD ou env
// AB_START_DATE; default = hoje, já que os contadores por slug nascem agora).
async function abSumIc(redis, name, since) {
  const keys = await redis.keys(`metrics:*:${name}`);
  if (!keys.length) return 0;
  const vals = await redis.mget(keys);
  let total = 0;
  keys.forEach((k, i) => {
    const date = k.split(':')[1]; // metrics:{YYYY-MM-DD}:{name}
    if (date >= since) total += Number(vals[i]) || 0;
  });
  return total;
}
async function abSumPurchases(redis, prefix, since, offerFilter) {
  const keys = await redis.keys(`${prefix}:*`);
  let count = 0, gross = 0;
  if (keys.length) {
    const vals = await redis.mget(keys);
    for (const v of vals) {
      if (!v) continue;
      let r; try { r = JSON.parse(v); } catch { continue; }
      const day = String(r.created_at || '').slice(0, 10);
      if (day && day < since) continue;
      const st = String(r.status || '');
      if (st === 'refunded' || st === 'chargeback') continue;
      if (offerFilter && offerFilter.length && !offerFilter.includes(String(r.offer_id || ''))) continue;
      count++;
      gross += Number(r.value) || 0;
    }
  }
  return { count, gross };
}

app.get('/tictovscakto', async (req, res) => {
  try {
    const redis = await ensureRedisReady();
    const since = String(req.query.since || process.env.AB_START_DATE || spDate());
    const primario = (process.env.OFFER_IDS_PRIMARIO || '156277').split(',').map(s => s.trim()).filter(Boolean);
    const [ticIc, cakIc, viIc, qcCakto, qcVi, tic, cak] = await Promise.all([
      abSumIc(redis, 'evt_ic_raiz', since),
      abSumIc(redis, 'evt_ic_cakto', since),
      abSumIc(redis, 'evt_ic_vi', since),
      abSumIc(redis, 'evt_qc_cakto', since),
      abSumIc(redis, 'evt_qc_vi', since),
      abSumPurchases(redis, 'ticto:purchase', since, primario),
      abSumPurchases(redis, 'cakto:purchase', since, null),
    ]);
    // O checkout Cakto recebe tráfego de /raiz-cakto E /raiz-vi (mesma oferta),
    // então o denominador do teste de checkout soma os dois — casa com as compras
    // Cakto, que também vêm dos dois (o webhook não distingue slug).
    const cakIcTotal = cakIc + viIc;
    const brl = (n) => 'R$ ' + Number(n || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const pct = (c, ic) => ic > 0 ? (Math.round((c / ic) * 1000) / 10).toLocaleString('pt-BR') + '%' : '—';
    const ticket = (g, c) => c > 0 ? brl(g / c) : '—';
    const col = (label, ic, p) => `
      <div class="card">
        <h2>${label}</h2>
        <div class="big">${pct(p.count, ic)}</div>
        <div class="lbl">conversão (compras ÷ checkout iniciado)</div>
        <table>
          <tr><td>Checkout iniciado</td><td>${ic.toLocaleString('pt-BR')}</td></tr>
          <tr><td>Compras</td><td>${p.count.toLocaleString('pt-BR')}</td></tr>
          <tr><td>Receita bruta</td><td>${brl(p.gross)}</td></tr>
          <tr><td>Ticket médio</td><td>${ticket(p.gross, p.count)}</td></tr>
        </table>
      </div>`;
    const colVsl = (label, qc, ic) => `
      <div class="card">
        <h2>${label}</h2>
        <div class="big">${pct(ic, qc)}</div>
        <div class="lbl">QuizComplete → checkout iniciado</div>
        <table>
          <tr><td>QuizComplete</td><td>${qc.toLocaleString('pt-BR')}</td></tr>
          <tr><td>Checkout iniciado</td><td>${ic.toLocaleString('pt-BR')}</td></tr>
        </table>
      </div>`;
    res.set('Content-Type', 'text/html; charset=utf-8').send(`<!doctype html><html lang="pt-BR"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ticto vs Cakto</title>
<style>
  body{font-family:system-ui,-apple-system,sans-serif;background:#f4f1ec;color:#2c2018;margin:0;padding:32px 16px}
  h1{text-align:center;font-weight:600;font-size:22px;margin:0 0 4px}
  h2.sec{text-align:center;font-weight:600;font-size:16px;margin:36px 0 4px;color:#2c2018}
  .since{text-align:center;color:#8a7d6f;font-size:13px;margin-bottom:20px}
  .subtitle{text-align:center;color:#8a7d6f;font-size:13px;margin:0 0 18px}
  .wrap{display:flex;gap:20px;max-width:720px;margin:0 auto;flex-wrap:wrap;justify-content:center}
  .card{background:#fff;border-radius:12px;padding:28px 24px;box-shadow:0 2px 20px rgba(44,32,24,.07);flex:1;min-width:260px}
  .card h2{margin:0 0 14px;font-size:15px;letter-spacing:.04em;text-transform:uppercase;color:#b97040}
  .big{font-size:44px;font-weight:600;line-height:1}
  .lbl{color:#8a7d6f;font-size:12px;margin:6px 0 18px}
  table{width:100%;border-collapse:collapse;font-size:14px}
  td{padding:8px 0;border-top:1px solid #eee}
  td:last-child{text-align:right;font-weight:600}
</style></head><body>
  <h1>Testes A/B — Raiz</h1>
  <div class="since">desde ${since} · atualiza a cada refresh</div>

  <h2 class="sec">Checkout — Ticto vs Cakto</h2>
  <div class="subtitle">quem inicia o checkout, quanto compra</div>
  <div class="wrap">
    ${col('Ticto (/raiz)', ticIc, tic)}
    ${col('Cakto (/raiz-cakto + /raiz-vi)', cakIcTotal, cak)}
  </div>

  <h2 class="sec">VSL — única vs por perfil</h2>
  <div class="subtitle">quem completa o quiz, quanto vai pro checkout</div>
  <div class="wrap">
    ${colVsl('VSL única (/raiz-cakto)', qcCakto, cakIc)}
    ${colVsl('VSL por perfil (/raiz-vi)', qcVi, viIc)}
  </div>
</body></html>`);
  } catch (e) {
    res.status(500).send('Erro: ' + e.message);
  }
});

// Reset do A/B (protegido por token) — zera SÓ os dados de teste do Cakto e os
// contadores de IC por slug. NÃO toca em ticto:* nem nos contadores do /dash.
// Uso: POST /api/tictovscakto/reset?token=SEU_DASH_TOKEN&confirm=1
app.post('/api/tictovscakto/reset', requireDashToken, async (req, res) => {
  if (req.query.confirm !== '1') {
    return res.status(400).json({
      error: 'Faltou &confirm=1. Isto apaga cakto:raw:*, cakto:purchase:* e os contadores do A/B (evt_ic_raiz/cakto/vi, evt_qc_cakto/vi). Ticto e o funil principal (/dash) não são tocados.',
    });
  }
  try {
    const redis = await ensureRedisReady();
    const patterns = [
      'cakto:raw:*', 'cakto:purchase:*',
      'metrics:*:evt_ic_raiz', 'metrics:*:evt_ic_cakto', 'metrics:*:evt_ic_vi',
      'metrics:*:evt_qc_cakto', 'metrics:*:evt_qc_vi',
    ];
    const detail = {};
    let deleted = 0;
    for (const p of patterns) {
      const keys = await redis.keys(p);
      detail[p] = keys.length;
      if (keys.length) { await redis.del(...keys); deleted += keys.length; }
    }
    console.log(`[A/B reset] apagados ${deleted} keys:`, JSON.stringify(detail));
    res.json({ ok: true, deleted, detail });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Dashboard /dash — funil, faturamento e recuperação ──────────────────────
//
// Série temporal vem dos contadores metrics:{date}:{nome} (a partir de jul/2026)
// + backfill de vendas/faturamento dos registros ticto:purchase:* (TTL 90d).
// Protegido por requireDashToken (aplicado no app.use lá em cima).

// ─── Atribuição de compra por canal ──────────────────────────────────────────
// Cada canal manda para uma oferta diferente no checkout da Ticto — isolamento
// concluído em 21/07/2026, quando o remarketing ganhou link próprio (antes
// dividia o da bio) e a compra passou a ser atribuível por canal:
//   primário (quiz)      → O3EB65FBD   /raiz
//   dossiê               → O9E1D1B1F   dossiês disparados pelo sdr-table
//   SDR conversa         → OBEF2D02E   link que o agente manda no WhatsApp
//   remarketing          → O0704BE5A   /proximo-passo
//   bio (via /links)     → O972A923C   /protocolo-raiz
// OBEF2D02E ficou no SDR de propósito: as vendas históricas nesse link vieram
// de conversa com o agente, então o histórico segue coerente com a atribuição.
// O webhook da Ticto traz item.offer_id, que já gravamos em cada compra. Como o
// offer_id da Ticto é um identificador interno (não o código do link), o mapa
// vive em env para ser ajustado sem deploy:
//   OFFER_IDS_PRIMARIO / OFFER_IDS_DOSSIE / OFFER_IDS_SDR / OFFER_IDS_RMKT /
//   OFFER_IDS_BIO  (listas por vírgula)
// Sem mapa configurado tudo cai em "nao_mapeado" — e o /api/dash/data devolve o
// inventário de ofertas vistas para preencher o mapa com dado real.
// offer_ids identificados em 22/07/2026 cruzando o inventário de compras com o
// volume conhecido por canal + compras teste do Felipe (rmkt e bio). Ficam como
// padrão para o relatório já nascer certo; a env correspondente sobrescreve
// quando precisar (canal novo, oferta trocada).
//   156277 → quiz (100 compras, o mais antigo)
//   164501 → dossiê (21)
//   164550 → SDR conversa (15, link OBEF2D02E)
//   171930 → remarketing (O0704BE5A) — compra teste 22/07; checkout criado 21/07,
//            então o id estreou junto: não há como ser outro canal
//   165506 → bio (O972A923C) — compra teste 22/07. Atenção: a venda de 02/07
//            nesse id foi de quando O972A923C era o link do prompt SDR; ela
//            aparece retroativamente como "bio" (1 venda, R$97) — distorção
//            conhecida e aceita, o corte por canal vale de 21/07 em diante.
const OFFER_IDS_PADRAO = {
  OFFER_IDS_PRIMARIO: ['156277'],
  OFFER_IDS_DOSSIE:   ['164501'],
  OFFER_IDS_SDR:      ['164550'],
  OFFER_IDS_RMKT:     ['171930'],
  OFFER_IDS_BIO:      ['165506'],
};
// ─── Perfil do quiz: normalização ────────────────────────────────────────────
// O quiz manda a letra (E/R/S/A) e o dossiê manda por extenso (emocional...).
// Tudo vira letra — mesmo alfabeto de leads.profile no Hub, que já usa o CHECK
// IN ('E','R','S','A'). Retorna null quando não reconhece, e aí a métrica
// segmentada simplesmente não é contada (melhor não medir do que medir errado).
const PERFIL_LETRAS = ['E', 'R', 'S', 'A'];
const PERFIL_POR_EXTENSO = {
  emocional: 'E',
  restritiva: 'R',
  sobrevivencia: 'S',
  desconectada: 'A',
};
function perfilLetra(valor) {
  const v = String(valor || '').trim();
  if (!v) return null;
  const upper = v.toUpperCase();
  if (PERFIL_LETRAS.includes(upper)) return upper;
  const semAcento = v.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return PERFIL_POR_EXTENSO[semAcento] || null;
}
// Incrementa a métrica base e, quando o perfil é conhecido, a fatia dele.
function metricsIncrPerfil(base, perfil) {
  metricsIncr(base).catch(() => {});
  const letra = perfilLetra(perfil);
  if (letra) metricsIncr(`${base}_${letra}`).catch(() => {});
}

function offerIdsDoEnv(nome) {
  const bruto = String(process.env[nome] || '').trim();
  if (!bruto) return OFFER_IDS_PADRAO[nome] || [];
  return bruto.split(',').map(s => s.trim()).filter(Boolean);
}
function canalDaOferta(offerId) {
  const id = String(offerId || '').trim();
  if (!id) return 'sem_offer_id';
  if (offerIdsDoEnv('OFFER_IDS_PRIMARIO').includes(id)) return 'primario';
  if (offerIdsDoEnv('OFFER_IDS_DOSSIE').includes(id))   return 'dossie';
  if (offerIdsDoEnv('OFFER_IDS_SDR').includes(id))      return 'sdr_conversa';
  if (offerIdsDoEnv('OFFER_IDS_RMKT').includes(id))     return 'remarketing';
  if (offerIdsDoEnv('OFFER_IDS_BIO').includes(id))      return 'bio';
  return 'nao_mapeado';
}

const DASH_METRICS = [
  'evt_PageView', 'evt_QuizView', 'evt_QuizStart', 'evt_QuizProgress', 'evt_ViewContent', 'evt_Lead', 'evt_CompleteRegistration',
  'evt_DossieView', 'evt_DossieCTA', 'evt_InitiateCheckout',
  'evt_RmktPageView', 'evt_RmktCTA',
  // fatias por perfil do quiz (E=emocional, R=restritiva, S=sobrevivencia, A=desconectada)
  ...['E','R','S','A'].flatMap(p => [
    `evt_CompleteRegistration_${p}`, `evt_DossieView_${p}`, `evt_DossieCTA_${p}`,
    `purchases_${p}`, `revenue_cents_${p}`,
  ]),
  // Leads do /conversa (pré-consulta). Contador próprio: o evt_Lead é
  // compartilhado com o quiz e não separa os dois funis.
  'conversa_lead',
  // Página de perguntas da bio (/comece), desde 06/12/2026.
  'comece_view', 'comece_inicio', 'comece_completo', 'comece_whatsapp', 'comece_lead', 'comece_lead_falha',
  // Página da primeira consulta com a Evelyn (/consulta-evelyn), desde dez/2026.
  'consulta_evelyn_view', 'consulta_evelyn_inicio', 'consulta_evelyn_completo', 'consulta_evelyn_whatsapp',
  'consulta_evelyn_lead', 'consulta_evelyn_lead_falha',
  'abandoned_cart', 'waiting_payment',
  'purchases', 'revenue_cents', 'refunds',
  'recovery_sent', 'recovery_converted', 'recovery_revenue_cents',
  'seq_sent_4h', 'seq_dossie_reopen_4h', 'seq_converted_4h', 'seq_revenue_cents',
];

// PR V1 x V2 (Radar /raiz-v2, lançado 21/09/2026). A V2 tem oferta própria na
// Cakto; o nome da oferta traz "V2". PR_V2_OFFER_IDS (ids separados por
// vírgula) é o plano B caso o nome mude. Ticto e qualquer outra oferta = V1.
function versaoPr(rec) {
  const ids = (process.env.PR_V2_OFFER_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (rec.offer_id != null && ids.includes(String(rec.offer_id))) return 'v2';
  const nome = `${rec.offer_name || ''} ${rec.product_name || ''}`;
  return /v2(?!\d)/i.test(nome) ? 'v2' : 'v1';
}

// ─── Atribuição por anúncio (lookup em lote) ─────────────────────────────────
//
// Devolve, para cada lead_event_id pedido, de qual anúncio aquela lead veio.
// Existe porque o Meta só entrega último toque dentro da janela e não mostra
// anúncio que ajudou sem levar o crédito. Quem consome é o Hub, que tem as
// compras em pr_purchases com a coluna `sck` — e sck É o lead_event_id, então
// o join fecha: compra → lead → anúncio de primeiro e de último toque.
//
// Leitura pura: MGET em cima das chaves que o /api/capi já grava. Não varre o
// Redis (nada de KEYS em produção) — o chamador diz quais ids quer.
app.post('/api/dash/attribution', requireDashToken, async (req, res) => {
  const ids = Array.isArray(req.body?.lead_event_ids) ? req.body.lead_event_ids : [];
  if (!ids.length) return res.json({ attribution: {}, found: 0, requested: 0 });
  // Teto por chamada: o Hub pagina. Protege contra um MGET gigante.
  const LIMITE = 500;
  const pedidos = [...new Set(ids.filter(x => typeof x === 'string' && x))].slice(0, LIMITE);
  if (!pedidos.length) return res.json({ attribution: {}, found: 0, requested: 0 });
  try {
    const brutos = await getRedis().mget(pedidos.map(id => `lead:${id}`));
    const out = {};
    pedidos.forEach((id, i) => {
      if (!brutos[i]) return;
      let rec = null;
      try { rec = JSON.parse(brutos[i]); } catch { return; }
      // `attribution` só existe em leads capturadas depois de 12/10/2026 E com
      // UTM no link do anúncio. Lead antiga devolve a chave ausente, que o Hub
      // mostra como "sem atribuição" — nunca como se fosse tráfego direto.
      if (!rec || !rec.attribution) return;
      out[id] = {
        first:  rec.attribution.first  || {},
        latest: rec.attribution.latest || {},
        funnel: rec.funnel || null,
        saved_at: rec.saved_at || null,
      };
    });
    res.json({ attribution: out, found: Object.keys(out).length, requested: pedidos.length });
  } catch (e) {
    console.error('[dash/attribution]', e.message);
    res.status(500).json({ error: 'Falha ao ler atribuição' });
  }
});

app.get('/api/dash/data', async (req, res) => {
  try {
    const daysN = Math.min(Math.max(Number(req.query.days) || 30, 1), 90);
    const redis = getRedis();

    // Datas (fuso SP), da mais antiga até hoje
    const dates = [];
    for (let i = daysN - 1; i >= 0; i--) dates.push(spDate(Date.now() - i * 86400000));

    // Contadores diários em um único MGET
    const keys = [];
    for (const d of dates) for (const m of DASH_METRICS) keys.push(`metrics:${d}:${m}`);
    const values = await redis.mget(keys);
    const days = dates.map((date, di) => {
      const row = { date };
      DASH_METRICS.forEach((m, mi) => { row[m] = Number(values[di * DASH_METRICS.length + mi]) || 0; });
      return row;
    });
    const byDate = Object.fromEntries(days.map(r => [r.date, r]));

    // Backfill de vendas a partir dos registros individuais (cobre o período
    // anterior ao início dos contadores). Usa o MAIOR entre as duas fontes por
    // dia para não dobrar contagem no período de transição.
    const backfill = {};
    // Atribuição de compra por canal: cada canal tem sua própria oferta no
    // checkout da Ticto, e o payload traz item.offer_id — que já gravamos em
    // cada registro. Como os registros ficam 90 dias, isto vale retroativamente.
    const porCanal = {};
    // Vendas do funil /conversa (pré-consulta) por dia. O canal sdr_conversa é
    // a oferta que o agente manda no WhatsApp: a venda fecha dias depois da
    // captação, então só o corte por dia permite ler no relatório diário.
    const conversaPorDia = {};
    const ofertasVistas = {};
    // Vendas válidas por dia e por versão do PR (ver versaoPr).
    const porVersaoDia = {};
    // Ticto E Cakto. O contador diário 'purchases' só é incrementado no webhook
    // da Ticto; desde que /raiz passou a servir o checkout Cakto, a maior parte
    // das vendas do funil vive só em cakto:purchase:* — sem somar as duas aqui,
    // o dash (e o relatório diário que o lê) subconta o faturamento do PR.
    // A regra do "maior entre as duas fontes" logo abaixo continua valendo: o
    // backfill agora é o superconjunto, então ele vence o contador.
    const purchaseKeys = [
      ...await redis.keys('ticto:purchase:*'),
      ...await redis.keys('cakto:purchase:*'),
    ];
    for (const k of purchaseKeys) {
      try {
        const raw = await redis.get(k);
        if (!raw) continue;
        const rec = JSON.parse(raw);
        if (!rec?.created_at) continue;
        const d = spDate(new Date(rec.created_at).getTime());
        if (!byDate[d]) continue;
        backfill[d] = backfill[d] || { purchases: 0, revenue_cents: 0, refunds: 0 };
        backfill[d].purchases += 1;
        backfill[d].revenue_cents += Math.round((rec.value || 0) * 100);
        if (rec.status === 'refunded' || rec.status === 'chargeback') backfill[d].refunds += 1;

        // Inventário de ofertas: registra TODA transação, inclusive reembolsada.
        // É o que permite descobrir o offer_id de um canal novo com uma compra
        // de teste que depois é estornada — o mapeamento não pode depender de
        // a venda continuar de pé.
        {
          // Prefixo do provider: os offer_ids da Cakto são de outro espaço de
          // numeração e colidiriam com os da Ticto no inventário.
          const oid = (rec.provider === 'cakto' ? 'cakto:' : '') + String(rec.offer_id || 'sem_offer_id');
          const estorno = rec.status === 'refunded' || rec.status === 'chargeback';
          const inv = ofertasVistas[oid] = ofertasVistas[oid] ||
            { compras: 0, estornos: 0,
              canal: rec.provider === 'cakto' ? 'cakto' : canalDaOferta(rec.offer_id),
              provider: rec.provider || 'ticto',
              produto: rec.product_name || null, primeira: d, ultima: d, por_dia: {} };
          if (estorno) inv.estornos += 1;
          if (d < inv.primeira) inv.primeira = d;
          if (d > inv.ultima)   inv.ultima = d;
        }

        // agrega por canal (só compras válidas) e, dentro dele, por perfil —
        // permite cruzar as duas dimensões: qual perfil compra em qual canal
        if (rec.status !== 'refunded' && rec.status !== 'chargeback') {
          const canal = rec.provider === 'cakto' ? 'cakto' : canalDaOferta(rec.offer_id);
          const v = versaoPr(rec);
          const pv = porVersaoDia[d] = porVersaoDia[d] || { v1: { compras: 0, receita_cents: 0 }, v2: { compras: 0, receita_cents: 0 } };
          pv[v].compras += 1;
          pv[v].receita_cents += Math.round((rec.value || 0) * 100);
          if (canal === 'sdr_conversa') {
            conversaPorDia[d] = conversaPorDia[d] || { compras: 0, receita_cents: 0 };
            conversaPorDia[d].compras += 1;
            conversaPorDia[d].receita_cents += Math.round((rec.value || 0) * 100);
          }
          porCanal[canal] = porCanal[canal] || { compras: 0, receita_cents: 0, por_perfil: {} };
          porCanal[canal].compras += 1;
          porCanal[canal].receita_cents += Math.round((rec.value || 0) * 100);
          const letraCompra = perfilLetra(rec.perfil);
          if (letraCompra) {
            porCanal[canal].por_perfil[letraCompra] =
              (porCanal[canal].por_perfil[letraCompra] || 0) + 1;
          }
          // compras válidas no inventário (o registro da oferta em si já foi
          // feito acima, cobrindo também as estornadas)
          const inv = ofertasVistas[(rec.provider === 'cakto' ? 'cakto:' : '') + String(rec.offer_id || 'sem_offer_id')];
          if (inv) {
            inv.compras += 1;
            inv.por_dia[d] = (inv.por_dia[d] || 0) + 1;
          }
        }
      } catch {}
    }
    for (const [d, b] of Object.entries(backfill)) {
      const row = byDate[d];
      if (b.purchases > row.purchases) {
        row.purchases = b.purchases;
        row.revenue_cents = b.revenue_cents;
      }
      if (b.refunds > row.refunds) row.refunds = b.refunds;
    }

    // Totais por janela (dias corridos até hoje, dentro da janela pedida)
    function windowTotals(n) {
      const slice = days.slice(-n);
      const sum = (f) => slice.reduce((a, r) => a + r[f], 0);
      const ic = sum('evt_InitiateCheckout'), purch = sum('purchases');
      const recSent = sum('recovery_sent'), recConv = sum('recovery_converted');
      return {
        page_views:         sum('evt_PageView'),
        view_content:       sum('evt_ViewContent'),
        leads:              sum('evt_Lead'),
        registrations:      sum('evt_CompleteRegistration'),
        dossie_views:       sum('evt_DossieView'),
        initiate_checkout:  ic,
        abandoned_cart:     sum('abandoned_cart'),
        purchases:          purch,
        revenue:            sum('revenue_cents') / 100,
        refunds:            sum('refunds'),
        ic_to_purchase:     ic > 0 ? Math.round((purch / ic) * 1000) / 10 : null,
        recovery_sent:      recSent,
        recovery_converted: recConv,
        // Taxa DO PERÍODO selecionado — distinta de recovery_lifetime.rate
        // (que é desde que o sistema foi ligado). É esta que responde
        // "qual a eficiência dos últimos 7 dias".
        recovery_rate:      recSent > 0 ? Math.round((recConv / recSent) * 1000) / 10 : null,
        recovery_revenue:   sum('recovery_revenue_cents') / 100,
      };
    }

    // Recuperação — acumulado desde o início (contadores globais)
    const [rcSentIc, rcSentAb, rcSentWp, rcConv, rcCents, rcErr] = await Promise.all([
      redis.get('ticto:stats:recovery_sent_ic'),
      redis.get('ticto:stats:recovery_sent_abandoned_cart'),
      redis.get('ticto:stats:recovery_sent_waiting_payment'),
      redis.get('ticto:stats:recovery_converted'),
      redis.get('ticto:stats:recovery_converted_cents'),
      redis.get('ticto:stats:recovery_errors'),
    ]);
    const rcSent = (Number(rcSentIc) || 0) + (Number(rcSentAb) || 0) + (Number(rcSentWp) || 0);

    // Topo do funil (Meta) alinhado à janela pedida — impressões/cliques/CTR.
    // Só com ?meta=1: o Hub (/admin/funil) já busca a Meta por conta própria e
    // não deve pagar por uma segunda chamada aqui.
    const meta = req.query.meta === '1'
      ? await fetchMetaFunnelTop(dates[0], dates[dates.length - 1])
      : null;

    return res.json({
      generated_at: new Date().toISOString(),
      timezone: 'America/Sao_Paulo',
      days,
      meta,
      // Compras atribuídas por canal (via item.offer_id da Ticto) + inventário
      // das ofertas encontradas, para mapear novos checkouts sem adivinhação.
      compras_por_canal: porCanal,
      ofertas_vistas: ofertasVistas,
      // { 'YYYY-MM-DD': { v1: {compras, receita_cents}, v2: {...} } } — só
      // vendas válidas, a partir dos registros individuais (Ticto + Cakto).
      pr_por_versao_dia: porVersaoDia,
      // { 'YYYY-MM-DD': { compras, receita_cents } } — vendas do canal
      // sdr_conversa (funil /conversa). Leads do mesmo funil vêm na linha
      // diária como `conversa_lead`.
      conversa_por_dia: conversaPorDia,
      totals: { today: windowTotals(1), d7: windowTotals(7), d30: windowTotals(Math.min(30, daysN)) },
      recovery_lifetime: {
        enabled:   recoveryEnabled(),
        sent:      rcSent,
        converted: Number(rcConv) || 0,
        rate:      rcSent > 0 ? Math.round(((Number(rcConv) || 0) / rcSent) * 1000) / 10 : null,
        revenue:   (Number(rcCents) || 0) / 100,
        errors:    Number(rcErr) || 0,
      },
    });
  } catch (e) {
    console.error('[Dash] Erro:', e.message);
    return res.status(500).json({ error: 'Erro ao montar dados do dashboard.' });
  }
});

app.get('/dash', (req, res) => res.sendFile(path.join(__dirname, 'dash.html')));

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`Servidor rodando na porta ${PORT}`);
  // Reprocessa formulários pré-sessão pendentes a cada 10 min.
  setInterval(() => { drainFailedPreSessao().catch(() => {}); }, 10 * 60 * 1000);
  setTimeout(() => { drainFailedPreSessao().catch(() => {}); }, 30 * 1000);
  // Reprocessa leads de captação pendentes a cada 10 min.
  setInterval(() => { drainFailedCaptacao().catch(() => {}); }, 10 * 60 * 1000);
  setTimeout(() => { drainFailedCaptacao().catch(() => {}); }, 45 * 1000);
  // Recuperação de checkout: verifica pendências vencidas a cada 5 min.
  setInterval(() => { recoverySweep().catch(() => {}); }, 5 * 60 * 1000);
  setTimeout(() => { recoverySweep().catch(() => {}); }, 60 * 1000);
  // Sequência pós-quiz: verifica pendências vencidas a cada 5 min.
  setInterval(() => { seqSweep().catch(() => {}); }, 5 * 60 * 1000);
  setTimeout(() => { seqSweep().catch(() => {}); }, 90 * 1000);
  // Dossiê da Primeira Ruptura: pendências de 15 min do /raiz-radar.
  setInterval(() => { dossieRupturaSweep().catch(() => {}); }, 60 * 1000);
  setTimeout(() => { dossieRupturaSweep().catch(() => {}); }, 75 * 1000);
  // Hub: reenvio do que falhou e carga única das compras que estão no Redis.
  setInterval(() => { hubSync.drenarRetry(getRedis).catch(() => {}); }, 10 * 60 * 1000);
  setTimeout(() => { hubSync.backfillCompras(getRedis, { isEvelyn: isEvelynCheckoutProduct }).catch(() => {}); }, 2 * 60 * 1000);
  setTimeout(() => { hubSync.backfillOptOuts(getRedis).catch(() => {}); }, 3 * 60 * 1000);
});
