// Mensagem que a página /comece monta e a lead envia no WhatsApp.
//
// CONTRATO com o agente de inbound do sdr-table (src/inbound/entry.js,
// extrairRespostasDaPagina). O agente lê os rótulos antes dos dois pontos e os
// textos das opções. Mudou aqui, muda lá: o teste tests/comecePagina.test.js e
// o tests/paginaBio.test.js do sdr-table usam o MESMO texto de exemplo.
//
// A frase de entrada vai no topo e não pode mudar: é ela que faz o número do
// inbound reconhecer a lead e marcar a origem (bio, site ou blog).
//
// O servidor usa este mesmo arquivo (POST /api/comece/lead) para montar a
// mensagem que vai ao resgate do sdr-table: o texto que a lead vê e o que o
// agente recebe no resgate são, por construção, o mesmo.
//
// Horário NÃO é pergunta da página (06/12/2026): turno e dias saem da conversa
// com o agente, quando ela aceitar a pré-consulta.
(function (raiz) {
  // A origem vem do link (/comece?de=site). Só as que o agente já reconhece
  // (sdr-table, ORIGENS em src/inbound/entry.js): origem nova aqui sem par lá
  // vira 'direto' em silêncio. Sem ?de, ou com valor desconhecido, é bio.
  var ORIGENS = { bio: 'Vim pela bio', site: 'Vim pelo site', blog: 'Vim pelo blog' };
  var NUCLEO = 'e quero saber mais sobre o acompanhamento da Table Clinic.';
  // Funil da primeira consulta com a Evelyn (/consulta-evelyn, dez/2026): frase
  // própria, sem a da Table. O agente casa "primeira consulta com a Evelyn"
  // (sdr-table, NUCLEO_EVELYN em src/inbound/entry.js) e entra no modo
  // consulta_evelyn. As perguntas e os rótulos são os mesmos da bio.
  var FRASE_EVELYN = 'Quero saber mais sobre a primeira consulta com a Evelyn Liu.';
  function origem(de) {
    if (de === 'evelyn') return 'evelyn';
    return Object.prototype.hasOwnProperty.call(ORIGENS, de) ? de : 'bio';
  }
  function fraseDeEntrada(de) {
    var o = origem(de);
    return o === 'evelyn' ? FRASE_EVELYN : ORIGENS[o] + ' ' + NUCLEO;
  }

  var TENTATIVAS = [
    ['dieta', 'Dieta ou cortar carboidrato'],
    ['jejum', 'Jejum'],
    ['nutri', 'Nutricionista'],
    ['psi', 'Terapia ou psiquiatra'],
    ['remedio', 'Medicação para emagrecer'],
    ['coach', 'Programa online ou coach'],
    ['nenhum', 'Ainda não tentei nada'],
  ];

  var PESOS = [
    ['escape', 'Como por ansiedade ou estresse'],
    ['ciclo', 'Fecho a boca e depois perco o controle'],
    ['culpa', 'Sinto culpa depois de comer'],
    ['autoestima', 'Não me reconheço no meu corpo'],
    ['rotina', 'A rotina e o cansaço falam mais alto'],
    ['saude', 'Preciso cuidar da saúde por causa de um exame ou diagnóstico'],
  ];

  function rotulo(lista, codigo) {
    for (var k = 0; k < lista.length; k++) if (lista[k][0] === codigo) return lista[k][1];
    return '';
  }
  function emOrdem(lista, escolhidos) {
    return lista.filter(function (x) { return escolhidos.indexOf(x[0]) >= 0; }).map(function (x) { return x[0]; });
  }
  function minusculaInicial(s) { return s.charAt(0).toLowerCase() + s.slice(1); }

  function limparNome(nome) {
    return String(nome || '').replace(/[^\p{L}\s'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  }
  function limparRelato(texto) {
    var t = String(texto || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    if (t && !/[.!?…]$/.test(t)) t += '.';
    return t;
  }

  // WhatsApp com DDI 55, só dígitos. Celular BR: DDD (11-99) + 8 ou 9 dígitos.
  // Mesma régua do whatsappPlausivel do servidor.
  function limparWhatsapp(raw) {
    var d = String(raw || '').replace(/\D/g, '');
    if (d.length <= 11) d = '55' + d;
    return d;
  }
  function whatsappValido(raw) {
    var d = limparWhatsapp(raw);
    if (d.length !== 12 && d.length !== 13) return false;
    var ddd = Number(d.slice(2, 4));
    return ddd >= 11 && ddd <= 99;
  }

  /** Está pronta para enviar? Ao menos uma tentativa, o que pesa, nome e WhatsApp. */
  function completa(st) {
    return !!(limparNome(st.nome) && st.tentativas.length && st.padrao && whatsappValido(st.whatsapp));
  }

  function montarMensagem(st) {
    var nome = limparNome(st.nome);
    var frase = fraseDeEntrada(st.de);
    var linhas = [(nome ? 'Oi! Meu nome é ' + nome + '. ' : 'Oi! ') + frase, ''];

    var tent = emOrdem(TENTATIVAS, st.tentativas).map(function (c) { return minusculaInicial(rotulo(TENTATIVAS, c)); });
    if (tent.length) linhas.push('Já tentei: ' + tent.join(', ') + '.');
    if (st.padrao) linhas.push('O que mais pesa: ' + minusculaInicial(rotulo(PESOS, st.padrao)) + '.');
    var relato = limparRelato(st.relato);
    if (relato) linhas.push('Com minhas palavras: ' + relato);
    return linhas.join('\n');
  }

  var api = {
    TENTATIVAS: TENTATIVAS, PESOS: PESOS, ORIGENS: ORIGENS, origem: origem, FRASE_EVELYN: FRASE_EVELYN,
    montarMensagem: montarMensagem, completa: completa,
    limparNome: limparNome, limparWhatsapp: limparWhatsapp, whatsappValido: whatsappValido,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else raiz.ComeceMensagem = api;
})(typeof window !== 'undefined' ? window : this);
