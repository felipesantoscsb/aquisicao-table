// Mensagem que a página /comece monta e a lead envia no WhatsApp.
//
// CONTRATO com o agente de inbound do sdr-table (src/inbound/entry.js,
// extrairRespostasDaPagina). O agente lê os rótulos antes dos dois pontos e os
// textos das opções. Mudou aqui, muda lá: o teste tests/comecePagina.test.js e
// o tests/paginaBio.test.js do sdr-table usam o MESMO texto de exemplo.
//
// A frase da bio vai no topo e não pode mudar: é ela que faz o número do
// inbound reconhecer a lead e marcar a origem como "bio".
(function (raiz) {
  var NUCLEO = 'Vim pela bio e quero saber mais sobre o acompanhamento da Table Clinic.';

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

  var TURNOS = [['manha', 'Manhã'], ['tarde', 'Tarde'], ['noite', 'Noite']];

  var DIAS = [
    ['seg', 'Seg', 'segunda'], ['ter', 'Ter', 'terça'], ['qua', 'Qua', 'quarta'],
    ['qui', 'Qui', 'quinta'], ['sex', 'Sex', 'sexta'], ['sab', 'Sáb', 'sábado'],
    ['qualquer', 'Qualquer dia', 'qualquer dia'],
  ];

  function rotulo(lista, codigo, i) {
    for (var k = 0; k < lista.length; k++) if (lista[k][0] === codigo) return lista[k][i || 1];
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

  /** Está pronta para enviar? Nome, ao menos uma tentativa, o que pesa, turno e dia. */
  function completa(st) {
    return !!(limparNome(st.nome) && st.tentativas.length && st.padrao && st.turnos.length && st.dias.length);
  }

  function montarMensagem(st) {
    var nome = limparNome(st.nome);
    var linhas = [(nome ? 'Oi! Meu nome é ' + nome + '. ' : 'Oi! ') + NUCLEO, ''];

    var tent = emOrdem(TENTATIVAS, st.tentativas).map(function (c) { return minusculaInicial(rotulo(TENTATIVAS, c)); });
    if (tent.length) linhas.push('Já tentei: ' + tent.join(', ') + '.');
    if (st.padrao) linhas.push('O que mais pesa: ' + minusculaInicial(rotulo(PESOS, st.padrao)) + '.');
    var relato = limparRelato(st.relato);
    if (relato) linhas.push('Com minhas palavras: ' + relato);

    var turnos = emOrdem(TURNOS, st.turnos).map(function (c) { return minusculaInicial(rotulo(TURNOS, c)); });
    var dias = st.dias.indexOf('qualquer') >= 0
      ? ['qualquer dia']
      : emOrdem(DIAS, st.dias).map(function (c) { return rotulo(DIAS, c, 2); });
    if (turnos.length || dias.length) {
      linhas.push('Melhor horário: ' + turnos.join(' ou ') + (dias.length ? ', nos dias: ' + dias.join(', ') : '') + '.');
    }
    return linhas.join('\n');
  }

  var api = {
    TENTATIVAS: TENTATIVAS, PESOS: PESOS, TURNOS: TURNOS, DIAS: DIAS,
    montarMensagem: montarMensagem, completa: completa,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else raiz.ComeceMensagem = api;
})(typeof window !== 'undefined' ? window : this);
