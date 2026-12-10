// A Ruptura (turma de 8 semanas com a Evelyn, dez/26) é vendida na mesma conta
// da Cakto que o Protocolo Raiz e chega no mesmo webhook. Ela NÃO pode seguir o
// fluxo do PR: o Purchase iria para o pixel principal (que otimiza a compra de
// R$ 97), o Hub contaria a compradora como "comprou o PR" e abriria a
// pré-consulta, e a recuperação de Pix mandaria a mensagem do Protocolo.
// A Primeira Ruptura (slug 3azm4o3) é outro produto e segue o fluxo normal.

const SLUG_PRIMEIRA_RUPTURA = '3azm4o3';
const SLUG_RUPTURA = 'o3jndae'; // checkout pay.cakto.com.br/o3jndae_1443130

function ehRuptura(d = {}) {
  const url = String(d.checkoutUrl || '');
  if (url.includes(SLUG_PRIMEIRA_RUPTURA)) return false;
  if (url.includes(SLUG_RUPTURA)) return true;
  const slug = process.env.CAKTO_RUPTURA_SLUG;
  if (slug && url.includes(slug)) return true;
  const nome = [d.product && d.product.name, d.offer && d.offer.name].filter(Boolean).join(' ');
  return /\bruptura\b/i.test(nome) && !/primeira/i.test(nome);
}

module.exports = { ehRuptura };
