// Motor de migração de grupo/modalidade tarifária em qualquer sentido (B3, optante B, subgrupos A
// em Verde ou Azul). Regras da REN ANEEL 1.000/2021 (texto compilado, conferido em 12/2026):
// art. 220 (modalidades por tensão), art. 148 (mínimo de 30 kW), art. 294 (demanda faturada =
// maior entre medida e contratada), art. 301 (ultrapassagem acima de 5%, cobrada a 2x a tarifa),
// arts. 303/304 (reativo), art. 292 (optante B). Demanda contratada e não utilizada não paga ICMS
// (STF Tema 176, STJ Súmula 391).
// Todas as tarifas entram COM impostos, na mesma convenção do resto do simulador:
// com = sem / ((1 - ICMS) * (1 - PIS/COFINS)).

export const DEMANDA_MINIMA_KW = 30;
export const TOLERANCIA_ULTRAPASSAGEM = 0.05;

export const SUBGRUPOS = {
  B3: { nome: "B3 — baixa tensão (comércio, indústria e outros)", modalidades: ["Convencional"] },
  A1: { nome: "A1 — 230 kV ou mais", modalidades: ["Azul"] },
  A2: { nome: "A2 — 88 a 138 kV", modalidades: ["Azul"] },
  A3: { nome: "A3 — 69 kV", modalidades: ["Azul"] },
  A3a: { nome: "A3a — 30 a 44 kV", modalidades: ["Verde", "Azul", "Optante B"] },
  A4: { nome: "A4 — 2,3 a 25 kV", modalidades: ["Verde", "Azul", "Optante B"] },
  AS: { nome: "AS — subterrâneo, abaixo de 2,3 kV", modalidades: ["Verde", "Azul", "Optante B"] },
};

const ALTA_TENSAO_69 = ["A1", "A2", "A3"];

/** Faturado pela tarifa do Grupo B (B3 nativo ou Grupo A optante B): sem demanda. */
export const faturaComoB = (e) => e.subgrupo === "B3" || e.modalidade === "Optante B";
/** Grupo B nativo não paga reativo excedente (art. 303); Grupo A e optante B pagam (art. 304). */
export const cobraReativo = (e) => e.subgrupo !== "B3";
export const podeMercadoLivre = (e) => !faturaComoB(e);
export const rotulo = (e) => (e.subgrupo === "B3" ? "Grupo B3" : e.modalidade === "Optante B" ? `${e.subgrupo} optante B` : `${e.subgrupo} ${e.modalidade}`);
export const mesmoEnquadramento = (a, b) => a.subgrupo === b.subgrupo && a.modalidade === b.modalidade;

/**
 * Desconto de fonte incentivada (Mercado Livre). Incide sobre a demanda e, na Verde, também sobre a
 * parcela de fio embutida na TUSD ponta (TUSD ponta - TUSD fora ponta). O ICMS sobre o valor
 * descontado continua sendo pago. Conferido em faturas de 10/2026, de duas formas de lançamento:
 *  "icms": tarifa já com desconto e ICMS sobre a subvenção CDE cobrado à parte (Cosern);
 *  "credito": tarifa cheia com impostos e crédito do desconto sem imposto nenhum (Energisa RO),
 *             que por isso também mantém o PIS/COFINS.
 */
export const fatorDoCredito = (modo, pisCofins) => (modo === "credito" ? 1 - pisCofins : 1);

/**
 * Valor a abater por kWh de ponta na Verde: desconto sobre a parcela de fio da TUSD ponta, sem o
 * ICMS (que continua devido). TUSDs em R$/kWh com impostos. Na Azul as duas TUSDs são iguais.
 */
export const descontoPontaVerdePorKwh = (tusdPonta, tusdForaPonta, icms, desconto, fatorCredito = 1) =>
  desconto * Math.max(0, (tusdPonta ?? 0) - (tusdForaPonta ?? 0)) * (1 - icms) * fatorCredito;

/**
 * Cobrança de demanda de um posto, média mensal sobre os meses medidos.
 * @param {number} contratadaKw
 * @param {number[]} medidasKw - maior demanda medida de cada mês
 * @param {number} tarifa - R$/kW com impostos
 * @param {number} icms - fração
 * @param {number} [desconto] - fração (fonte incentivada); não reduz a ultrapassagem
 * @param {number} [fatorCredito] - ver fatorDoCredito
 * @returns utilizada e naoUtilizada cheias; descontoUtilizada e descontoNaoUtilizada a abater
 */
export function custoDemandaPosto(contratadaKw, medidasKw, tarifa, icms, desconto = 0, fatorCredito = 1) {
  let utilizada = 0;
  let naoUtilizada = 0;
  let ultrapassagem = 0;
  let mesesComUltrapassagem = 0;
  for (const medida of medidasKw) {
    utilizada += medida * tarifa;
    naoUtilizada += Math.max(0, contratadaKw - medida) * tarifa * (1 - icms);
    if (medida > contratadaKw * (1 + TOLERANCIA_ULTRAPASSAGEM) + 1e-9) {
      ultrapassagem += (medida - contratadaKw) * 2 * tarifa;
      mesesComUltrapassagem++;
    }
  }
  const n = medidasKw.length || 1;
  return {
    utilizada: utilizada / n,
    naoUtilizada: naoUtilizada / n,
    ultrapassagem: ultrapassagem / n,
    descontoUtilizada: (desconto * utilizada * (1 - icms) * fatorCredito) / n,
    descontoNaoUtilizada: (desconto * naoUtilizada * fatorCredito) / n,
    mesesComUltrapassagem,
  };
}

/**
 * Demanda contratada (kW inteiros) de menor custo para os meses medidos. Não depende do valor da
 * tarifa (todas as parcelas são proporcionais a ela). Em empate fica a maior, que dá mais folga.
 */
export function demandaDeMenorCusto(medidasKw, icms, desconto = 0, fatorCredito = 1) {
  if (!medidasKw.length) return 0;
  const teto = Math.ceil(Math.max(...medidasKw));
  let melhor = 0;
  let menor = Infinity;
  for (let d = 0; d <= teto; d++) {
    const c = custoDemandaPosto(d, medidasKw, 1, icms, desconto, fatorCredito);
    const total = c.utilizada + c.naoUtilizada + c.ultrapassagem - c.descontoUtilizada - c.descontoNaoUtilizada;
    if (total <= menor + 1e-9) {
      menor = Math.min(menor, total);
      melhor = d;
    }
  }
  return melhor;
}

const medidasVerde = (demandas) => demandas.map((m) => Math.max(m.ponta, m.foraPonta));

/**
 * Contratos sugeridos para uma modalidade, respeitando o mínimo de 30 kW em ao menos um posto.
 * @param {"Verde"|"Azul"} modalidade
 * @param {{ponta:number, foraPonta:number}[]} demandas - um item por mês
 * @returns {{contratadaKw:number, contratadaPontaKw:number}} na Verde, contratadaPontaKw = 0
 */
export function sugerirDemanda(modalidade, demandas, icms, desconto = 0, fatorCredito = 1) {
  const menor = (medidas) => demandaDeMenorCusto(medidas, icms, desconto, fatorCredito);
  if (modalidade === "Verde") {
    return { contratadaKw: Math.max(DEMANDA_MINIMA_KW, menor(medidasVerde(demandas))), contratadaPontaKw: 0 };
  }
  let contratadaKw = menor(demandas.map((m) => m.foraPonta));
  const contratadaPontaKw = menor(demandas.map((m) => m.ponta));
  if (contratadaKw < DEMANDA_MINIMA_KW && contratadaPontaKw < DEMANDA_MINIMA_KW) contratadaKw = DEMANDA_MINIMA_KW;
  return { contratadaKw, contratadaPontaKw };
}

/**
 * Conta mensal de um cenário.
 * @param {object} c - cenário
 * @param {{subgrupo:string, modalidade:string}} c.enquadramento
 * @param {object} c.tarifas - R$/kWh e R$/kW com impostos: grupoB; ponta, foraPonta (TE+TUSD);
 *   tusdPonta, tusdForaPonta; demanda (única, ou fora ponta na Azul); demandaPonta (Azul)
 * @param {number} [c.contratadaKw] - única (Verde) ou fora ponta (Azul)
 * @param {number} [c.contratadaPontaKw] - só Azul
 * @param {boolean} [c.mercadoLivre]
 * @param {number} [c.teMl] - R$/kWh com impostos
 * @param {number} [c.perdasMl] - fração acrescida ao volume comprado no ML
 * @param {number} [c.descontoDemanda] - fração do desconto de fonte incentivada; tarifas entram cheias
 * @param {"icms"|"credito"} [c.descontoModo] - como a distribuidora lança o desconto
 * @param {number} [c.reativo] @param {number} [c.iluminacao] @param {number} [c.outros] - R$/mês
 * @param {{energiaPontaKwh:number, energiaForaPontaKwh:number, demandas:{ponta:number, foraPonta:number}[]}} consumo
 * @param {{icms:number, pisCofins:number}} impostos - frações
 * @param {number} [fator] - multiplicador das tarifas (reajuste acumulado)
 */
export function calcularConta(c, consumo, impostos, fator = 1) {
  const e = c.enquadramento;
  const t = c.tarifas;
  const comoB = faturaComoB(e);
  const mercadoLivre = !!c.mercadoLivre && podeMercadoLivre(e);
  const { energiaPontaKwh: ep, energiaForaPontaKwh: efp, demandas } = consumo;
  const itens = {
    energiaPonta: 0,
    energiaForaPonta: 0,
    energiaMl: 0,
    demandaPonta: 0,
    demanda: 0,
    demandaNaoUtilizada: 0,
    ultrapassagem: 0,
    descontoIncentivada: 0,
    reativo: cobraReativo(e) ? c.reativo ?? 0 : 0,
    iluminacao: c.iluminacao ?? 0,
    outros: c.outros ?? 0,
  };
  let mesesComUltrapassagem = 0;
  // parcela do desconto que cabe a cada item (valores positivos)
  const abatimento = { energiaPonta: 0, demandaPonta: 0, demanda: 0, demandaNaoUtilizada: 0 };
  const desconto = comoB ? 0 : c.descontoDemanda ?? 0;
  const fatorCredito = fatorDoCredito(c.descontoModo, impostos.pisCofins);

  if (comoB) {
    itens.energiaPonta = ep * t.grupoB * fator;
    itens.energiaForaPonta = efp * t.grupoB * fator;
  } else {
    if (mercadoLivre) {
      itens.energiaMl = (ep + efp) * (1 + (c.perdasMl ?? 0)) * (c.teMl ?? 0) * fator;
      itens.energiaPonta = ep * t.tusdPonta * fator;
      itens.energiaForaPonta = efp * t.tusdForaPonta * fator;
    } else {
      itens.energiaPonta = ep * t.ponta * fator;
      itens.energiaForaPonta = efp * t.foraPonta * fator;
    }
    if (e.modalidade === "Verde") abatimento.energiaPonta = ep * descontoPontaVerdePorKwh(t.tusdPonta, t.tusdForaPonta, impostos.icms, desconto, fatorCredito) * fator;
    const principal = custoDemandaPosto(c.contratadaKw ?? 0, e.modalidade === "Azul" ? demandas.map((m) => m.foraPonta) : medidasVerde(demandas), t.demanda * fator, impostos.icms, desconto, fatorCredito);
    abatimento.demanda = principal.descontoUtilizada;
    abatimento.demandaNaoUtilizada = principal.descontoNaoUtilizada;
    itens.demanda = principal.utilizada;
    itens.demandaNaoUtilizada = principal.naoUtilizada;
    itens.ultrapassagem = principal.ultrapassagem;
    mesesComUltrapassagem = principal.mesesComUltrapassagem;
    if (e.modalidade === "Azul") {
      const ponta = custoDemandaPosto(c.contratadaPontaKw ?? 0, demandas.map((m) => m.ponta), t.demandaPonta * fator, impostos.icms, desconto, fatorCredito);
      abatimento.demandaPonta = ponta.descontoUtilizada;
      abatimento.demandaNaoUtilizada += ponta.descontoNaoUtilizada;
      itens.demandaPonta = ponta.utilizada;
      itens.demandaNaoUtilizada += ponta.naoUtilizada;
      itens.ultrapassagem += ponta.ultrapassagem;
      mesesComUltrapassagem = Math.max(mesesComUltrapassagem, ponta.mesesComUltrapassagem);
    }
  }

  const totalDesconto = Object.values(abatimento).reduce((a, b) => a + b, 0);
  itens.descontoIncentivada = -totalDesconto;
  const total = Object.values(itens).reduce((a, b) => a + b, 0);
  // tributos embutidos em energia e demanda (reativo, iluminação e outros entram como vieram)
  const baseComIcms = itens.energiaPonta + itens.energiaForaPonta + itens.energiaMl + itens.demandaPonta + itens.demanda + itens.ultrapassagem;
  const icms = baseComIcms * impostos.icms;
  // no lançamento "icms" o PIS/COFINS não incide sobre a parte subvencionada
  const pisCofins = (baseComIcms * (1 - impostos.icms) + itens.demandaNaoUtilizada - (c.descontoModo === "credito" ? 0 : totalDesconto)) * impostos.pisCofins;

  return { itens, abatimento, total, icms, pisCofins, mercadoLivre, mesesComUltrapassagem };
}

/**
 * Compara a conta atual com a conta no destino, no mesmo consumo.
 * @param {object} p
 * @param {object} p.atual - cenário (ver calcularConta)
 * @param {object} p.destino - cenário; contratadaKw/contratadaPontaKw nulos = usar a sugestão
 * @param {object} p.consumo @param {object} p.impostos
 * @param {number} [p.investimento] - R$
 * @param {number} [p.horizonteAnos]
 * @param {number} [p.reajuste] - fração ao ano, aplicada às tarifas dos dois lados
 */
export function calcularMigracaoTarifaria(p) {
  const { atual, consumo, impostos } = p;
  const sugestoes = {};
  const sugerir = (modalidade, cenario) => sugerirDemanda(modalidade, consumo.demandas, impostos.icms, cenario.descontoDemanda ?? 0, fatorDoCredito(cenario.descontoModo, impostos.pisCofins));
  for (const modalidade of ["Verde", "Azul"]) sugestoes[modalidade] = sugerir(modalidade, p.destino);

  const destino = { ...p.destino };
  if (!faturaComoB(destino.enquadramento)) {
    const s = sugestoes[destino.enquadramento.modalidade];
    destino.contratadaKw = destino.contratadaKw ?? s.contratadaKw;
    destino.contratadaPontaKw = destino.enquadramento.modalidade === "Azul" ? destino.contratadaPontaKw ?? s.contratadaPontaKw : 0;
  }

  // Quanto se economizaria só ajustando a demanda, sem mudar nada no enquadramento atual.
  let ajusteSemMigrar = null;
  if (!faturaComoB(atual.enquadramento)) {
    const s = sugerir(atual.enquadramento.modalidade, atual);
    const economia = calcularConta(atual, consumo, impostos).total - calcularConta({ ...atual, ...s }, consumo, impostos).total;
    ajusteSemMigrar = { ...s, economiaMensal: Math.max(0, economia) };
  }

  const horizonte = Math.max(1, Math.round(p.horizonteAnos ?? 10));
  const reajuste = p.reajuste ?? 0.08;
  const linhas = [];
  let acumulada = 0;
  for (let i = 0; i < horizonte; i++) {
    const fator = (1 + reajuste) ** i;
    const contaAtual = calcularConta(atual, consumo, impostos, fator).total;
    const contaDestino = calcularConta(destino, consumo, impostos, fator).total;
    acumulada += (contaAtual - contaDestino) * 12;
    linhas.push({ ano: i + 1, contaAtual, contaDestino, economiaAnual: (contaAtual - contaDestino) * 12, economiaAcumulada: acumulada });
  }

  const contaAtual = calcularConta(atual, consumo, impostos);
  const contaDestino = calcularConta(destino, consumo, impostos);
  const economiaMensal = contaAtual.total - contaDestino.total;
  const investimento = p.investimento ?? 0;

  return {
    atual: contaAtual,
    destino: contaDestino,
    cenarioDestino: destino,
    sugestoes,
    ajusteSemMigrar,
    economiaMensal,
    economiaAnual: economiaMensal * 12,
    investimento,
    paybackMeses: investimento > 0 && economiaMensal > 0 ? investimento / economiaMensal : null,
    linhas,
    economiaTotalHorizonte: acumulada,
  };
}

/**
 * Condições, prazos e alertas regulatórios da mudança pedida.
 * @returns {{alerta:boolean, texto:string}[]} alerta = precisa de conferência antes de propor
 */
export function regrasDaMigracao({ atual, destino, transformadoresKva = 0 }) {
  const a = atual.enquadramento;
  const d = destino.enquadramento;
  const regras = [];
  const nota = (texto) => regras.push({ alerta: false, texto });
  const alerta = (texto) => regras.push({ alerta: true, texto });
  const mudaTensao = a.subgrupo !== d.subgrupo;
  const maiorContrato = (c) => Math.max(c.contratadaKw ?? 0, c.contratadaPontaKw ?? 0);

  if (mesmoEnquadramento(a, d)) nota(`Mesmo enquadramento (${rotulo(a)}): a comparação mostra apenas o efeito de demanda, mercado ou demais itens informados.`);
  if (ALTA_TENSAO_69.includes(d.subgrupo)) nota("Em 69 kV ou mais só existe a modalidade horária Azul (REN 1.000/2021, art. 220, I).");

  if (mudaTensao) {
    nota("Mudança de subgrupo é mudança de tensão de conexão: depende de estudo de viabilidade e orçamento da distribuidora (art. 23, § 4º). Sem aumento da demanda contratada, o custo da mudança é do consumidor (art. 98, § 3º).");
    if (d.subgrupo === "B3") alerta("Voltar para baixa tensão só é o enquadramento regular com carga instalada de até 75 kW (art. 23, I). Confira a carga da unidade.");
    if (a.subgrupo === "B3" && !faturaComoB(d)) nota("O enquadramento regular no Grupo A exige carga acima de 75 kW (art. 23, I); entre 50 e 75 kW, ou abaixo disso por pedido do consumidor, depende de estudo da distribuidora (art. 23, §§ 1º e 4º).");
  }

  if (!faturaComoB(d)) {
    const demanda = maiorContrato(destino);
    if (demanda < DEMANDA_MINIMA_KW) alerta(`A demanda contratada precisa ser de pelo menos ${DEMANDA_MINIMA_KW} kW em um dos postos (art. 148, III).`);
    if (ALTA_TENSAO_69.includes(d.subgrupo) && demanda <= 2500) alerta("A conexão em 69 kV ou mais é a regra para demanda acima de 2.500 kW (art. 23, I). Abaixo disso, só por pedido, com estudo de viabilidade e custos (art. 23, § 4º).");
    if (!ALTA_TENSAO_69.includes(d.subgrupo) && demanda > 2500) alerta("Acima de 2.500 kW a regra é conexão em 69 kV ou mais (art. 23, I). Confirme com a distribuidora.");
  }

  if (d.modalidade === "Optante B") {
    nota("Optante B (art. 292): vale para transformadores somando até 112,5 kVA; até 1.125 kVA em cooperativa de eletrificação rural; hotel ou pousada em área turística; ou iluminação esportiva/de exposição com pelo menos 2/3 da carga. A aplicação ocorre até o 2º ciclo de faturamento após o pedido.");
    nota("Com microgeração ou minigeração, a opção exige geração na própria unidade, transformadores até 112,5 kVA e nenhum envio de excedente a outra unidade (art. 292, § 3º).");
    if (transformadoresKva > 112.5) alerta(`Transformadores informados somam ${transformadoresKva.toLocaleString("pt-BR")} kVA, acima de 112,5 kVA: só é possível se a unidade se encaixar em uma das exceções do art. 292.`);
  }

  if (!mudaTensao && !mesmoEnquadramento(a, d) && !faturaComoB(a) && !faturaComoB(d)) {
    nota("Troca de modalidade a pedido: permitida se não houve troca nos últimos 12 ciclos de faturamento, ou em até 3 ciclos após a revisão tarifária da distribuidora, ou quando uma alteração de demanda, tensão ou opção de faturamento exigir novo enquadramento (art. 221).");
  }

  if (!faturaComoB(d)) {
    if (d.modalidade === "Azul" && a.modalidade !== "Azul") nota("Entrada na Azul tem período de testes de 3 ciclos, só para a demanda de ponta (arts. 311 e 312).");
    if (a.modalidade === "Optante B") nota("Retorno do faturamento optante B ao Grupo A: período de testes de 3 ciclos para ajustar demanda e modalidade (arts. 311, II, e 312); o retorno ocorre até o 2º ciclo após o pedido (art. 292, § 2º).");
  }

  if (!faturaComoB(a) && !faturaComoB(d)) {
    const reduz = (destino.contratadaKw ?? 0) < (atual.contratadaKw ?? 0) || (a.modalidade === "Azul" && d.modalidade === "Azul" && (destino.contratadaPontaKw ?? 0) < (atual.contratadaPontaKw ?? 0));
    const aumenta = (destino.contratadaKw ?? 0) > (atual.contratadaKw ?? 0) * 1.05;
    if (reduz) nota(`Redução de demanda: pedido com antecedência de ${["A4", "AS"].includes(a.subgrupo) ? "90" : "180"} dias e no máximo uma redução a cada 12 meses (art. 155).`);
    if (aumenta) nota("Aumento de demanda acima de 5% tem período de testes de 3 ciclos (arts. 311, IV, e 312) e depende de disponibilidade da rede.");
  }

  if (destino.mercadoLivre && podeMercadoLivre(d)) {
    nota("Mercado Livre: aberto a todo o Grupo A desde 01/2024; carga abaixo de 500 kW é representada por comercializador varejista (Portaria MME 50/2022). A TUSD e a demanda continuam sendo pagas à distribuidora.");
  }
  if (!faturaComoB(d) && destino.descontoDemanda > 0) nota("Desconto de fonte incentivada: o percentual depende do contrato de energia e pode variar de um mês para outro; confirme na fatura. Na Verde ele alcança também a parcela de fio da TUSD ponta, e o ICMS sobre o valor descontado continua sendo pago.");
  if (!cobraReativo(a) && cobraReativo(d)) nota("O Grupo B não paga reativo excedente; no destino passa a pagar quando o fator de potência ficar abaixo de 0,92 (arts. 302 a 304).");

  return regras;
}
