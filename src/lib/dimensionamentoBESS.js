// Motor de cálculo para clientes Grupo A (alta tensão, tarifa binômia com demanda contratada):
// dimensionamento de BESS (peak shaving) e comparação de cenários de conta de energia.
// Portado das planilhas de referência Italac (RO) e Caio (MG) — "Usinas sem Capex".

import { custoDemandaPosto, TOLERANCIA_ULTRAPASSAGEM } from "./migracaoTarifaria.js";

// Curva de efetividade do BESS em cobrir a energia de ponta ao longo dos anos (degradação da bateria).
// Ano 1 = 100% da energia de ponta é coberta pela bateria; cai progressivamente até ~80% no ano 11.
// Fonte: planilha Italac, aba "10 anos In-Volt" (percentuais ano a ano hardcoded pelo fabricante do BESS).
export const CURVA_EFETIVIDADE_BESS = [1, 0.971, 0.948, 0.927, 0.907, 0.888, 0.87, 0.852, 0.834, 0.817, 0.799];

export function efetividadeBessNoAno(anoRelativo) {
  const idx = anoRelativo - 1;
  if (idx < CURVA_EFETIVIDADE_BESS.length) return CURVA_EFETIVIDADE_BESS[idx];
  return CURVA_EFETIVIDADE_BESS[CURVA_EFETIVIDADE_BESS.length - 1];
}

/**
 * Dimensionamento do banco de baterias (aba "Dimensionamento BESS").
 * @param {object} p
 * @param {number} p.consumoPontaMensal - kWh consumidos na janela de ponta, por mês
 * @param {number} p.diasUteis - default 21
 * @param {number} p.horasPonta - duração da janela de ponta (h/dia), default 3
 * @param {number} p.margemPotencia - default 0.2
 * @param {number} p.rte - round-trip efficiency, default 0.9
 * @param {number} p.dod - depth of discharge, default 0.9
 * @param {number} p.margemCapacidade - reserva para envelhecimento, default 0.15
 */
export function calcularBESS(p) {
  const diasUteis = p.diasUteis ?? 21;
  const horasPonta = p.horasPonta ?? 3;
  const margemPotencia = p.margemPotencia ?? 0.2;
  const rte = p.rte ?? 0.9;
  const dod = p.dod ?? 0.9;
  const margemCapacidade = p.margemCapacidade ?? 0.15;

  const consumoDiario = p.consumoPontaMensal / diasUteis;
  const potenciaMedia = consumoDiario / horasPonta;
  const potenciaRecomendadaKw = potenciaMedia * (1 + margemPotencia);
  const energiaRecargaDiaria = consumoDiario / rte;
  const capacidadeNominalKwh = consumoDiario / dod;
  const capacidadeFinalKwh = capacidadeNominalKwh * (1 + margemCapacidade);

  return {
    consumoDiario,
    potenciaMedia,
    potenciaRecomendadaKw,
    energiaRecargaDiaria,
    capacidadeNominalKwh,
    capacidadeFinalKwh,
  };
}

/**
 * Demanda medida depois do BESS. Se o contrato não muda, a medida também não (a conta de demanda
 * fica igual). Se o contrato cai, ou se hoje há ultrapassagem, o BESS segura o pico no contrato novo.
 * @returns {number|null} null = medida não informada (a conta usa a própria contratada)
 */
export function demandaMedidaPosBess(medidaKw, contratadaKw, contratadaPosKw) {
  if (medidaKw == null) return null;
  const segura = contratadaPosKw < contratadaKw || medidaKw > contratadaPosKw * (1 + TOLERANCIA_ULTRAPASSAGEM);
  return segura ? Math.min(medidaKw, contratadaPosKw) : medidaKw;
}

/**
 * Valor mensal da demanda de um posto, já com o desconto de fonte incentivada e sem a
 * ultrapassagem (essa entra como multa). Mesma cobrança do simulador de migração tarifária:
 * o que não foi usado não paga ICMS e o ICMS sobre o valor descontado continua devido.
 */
export function valorDemandaPosto(contratadaKw, medidaKw, tarifa, { icms = 0, desconto = 0, fatorCredito = 1 } = {}) {
  const d = custoDemandaPosto(contratadaKw, [medidaKw ?? contratadaKw], tarifa, icms, desconto, fatorCredito);
  return d.utilizada + d.naoUtilizada - d.descontoUtilizada - d.descontoNaoUtilizada;
}

/**
 * Conta de energia Grupo A para um cenário específico em um dado ano.
 * @param {object} c - componentes da conta
 * @param {number} c.energiaPontaKwh
 * @param {number} c.energiaForaPontaKwh
 * @param {number} c.tarifaPonta - R$/kWh
 * @param {number} c.tarifaForaPonta - R$/kWh
 * @param {number} c.demandaContratadaKw
 * @param {number} c.tarifaDemanda - R$/kW cheia, com impostos (na modalidade Azul: a de FORA PONTA)
 * @param {number} [c.demandaPontaKw] - só modalidade Azul: demanda contratada NA PONTA (kW); 0/ausente nas demais
 * @param {number} [c.tarifaDemandaPonta] - só modalidade Azul: R$/kW da demanda na ponta
 * @param {number|null} [c.demandaMedidaKw] - maior demanda medida no mês (na Azul: fora ponta); ausente = igual à contratada
 * @param {number|null} [c.demandaMedidaPontaKw] - só Azul
 * @param {{icms?:number, desconto?:number, fatorCredito?:number}} [c.fiscal] - frações; desconto de
 *   fonte incentivada na demanda (o da TUSD ponta, na Verde, já vem abatido em tarifaPonta)
 * @param {number} c.reativoExcedente - R$/mês (opcional)
 * @param {number} c.iluminacaoPublica - R$/mês
 * @param {number} c.outros - R$/mês
 * @param {boolean} c.mercadoLivre - se true, usa tarifaMercadoLivre em vez das tarifas ponta/fora ponta
 * @param {number} c.tarifaMercadoLivre - R$/kWh (só a energia/TE negociada no Mercado Livre)
 * @param {number} c.tarifaTusd - R$/kWh (TUSD FORA PONTA — fio, sempre pago à distribuidora local, mesmo no Mercado Livre)
 * @param {number} [c.tarifaTusdPonta] - R$/kWh (TUSD PONTA — costuma ser bem maior que a fora ponta; se ausente/0, cai no tarifaTusd, que era o comportamento antigo)
 * @param {number} [c.multaUltrapassagem] - R$/mês, multa por ultrapassagem de demanda (medida acima da contratada)
 */
export function calcularContaGrupoA(c) {
  const energiaTotal = c.energiaPontaKwh + c.energiaForaPontaKwh;
  // No Mercado Livre só a energia (TE) é negociada livremente; o TUSD continua sendo pago à
  // distribuidora local independente de onde a energia é comprada — e o TUSD tem valor
  // DIFERENTE por posto horário (ponta é bem mais caro), então cobra cada parcela de energia
  // com o TUSD do seu próprio posto, não um TUSD único em cima de toda a energia.
  const tusdForaPonta = c.tarifaTusd ?? 0;
  const tusdPonta = c.tarifaTusdPonta > 0 ? c.tarifaTusdPonta : tusdForaPonta;
  const custoEnergia = c.mercadoLivre
    ? energiaTotal * c.tarifaMercadoLivre + c.energiaPontaKwh * tusdPonta + c.energiaForaPontaKwh * tusdForaPonta
    : c.energiaPontaKwh * c.tarifaPonta + c.energiaForaPontaKwh * c.tarifaForaPonta;
  // Azul cobra duas demandas (ponta e fora ponta, cada uma com a sua tarifa); Verde/Convencional
  // têm uma só — demandaPontaKw fica 0 e a conta é a mesma de antes.
  const custoDemanda =
    valorDemandaPosto(c.demandaContratadaKw, c.demandaMedidaKw, c.tarifaDemanda, c.fiscal) +
    valorDemandaPosto(c.demandaPontaKw || 0, c.demandaMedidaPontaKw, c.tarifaDemandaPonta || 0, c.fiscal);
  const total = custoEnergia + custoDemanda + (c.reativoExcedente ?? 0) + (c.multaUltrapassagem ?? 0) + (c.iluminacaoPublica ?? 0) + (c.outros ?? 0);
  return { custoEnergia, custoDemanda, total };
}

/**
 * Compara os cenários "Atual" vs "Com BESS" (vs "Com BESS + Mercado Livre" opcional) ao longo do horizonte,
 * aplicando reajuste tarifário anual e a curva de efetividade do BESS.
 * @param {object} p - ver campos abaixo
 */
export function calcularCenariosGrupoA(p) {
  const horizonte = p.horizonteAnos ?? 10;
  const reajusteTarifario = p.reajusteTarifario ?? 0.125; // +12,5% a.a. observado nas planilhas de referência
  const ipca = p.ipca ?? 0.0514;
  const usarMercadoLivre = !!(p.usarMercadoLivre && p.tarifaMercadoLivre != null);
  // O BESS não é 100% eficiente: pra descarregar X kWh na ponta, ele precisa CARREGAR X/rte kWh
  // antes (a perda de round-trip vira calor, não desaparece) — e essa recarga é puxada da rede
  // fora de ponta (mesma lógica de "energiaRecargaDiaria" já usada no dimensionamento de
  // potência/capacidade em calcularBESS, só que aqui aplicada ao IMPACTO NA CONTA, que antes
  // não considerava essa energia extra nenhuma).
  const rte = p.rte > 0 ? p.rte : 0.9;
  // Desliga TODO efeito atribuível ao BESS (peak shaving, ajuste de demanda, multa, e a
  // correção de reativo — que também depende do inversor do BESS) sem desligar solar/ML, que
  // são alavancas independentes. Serve pra simular uma proposta só de solar/Mercado Livre.
  const considerarBess = p.considerarBess !== false;
  // o banco de capacitores corrige o reativo mesmo sem BESS; o inversor, só com ele
  const corrigirReativo = !!p.corrigirReativo && (considerarBess || !!p.reativoPorCapacitor);
  const geracaoSolarMensalKwh = p.geracaoSolarMensalKwh ?? 0;

  const base = {
    energiaPontaKwh: p.energiaPontaKwh,
    energiaForaPontaKwh: p.energiaForaPontaKwh,
    demandaContratadaKw: p.demandaContratadaKw,
    tarifaDemanda: p.tarifaDemanda,
    demandaPontaKw: p.demandaPontaKw ?? 0,
    tarifaDemandaPonta: p.tarifaDemandaPonta ?? 0,
    demandaMedidaKw: p.demandaMedidaKw ?? null,
    demandaMedidaPontaKw: p.demandaMedidaPontaKw ?? null,
    fiscal: p.fiscal,
    reativoExcedente: p.reativoExcedente ?? 0,
    multaUltrapassagem: p.multaUltrapassagem ?? 0,
    iluminacaoPublica: p.iluminacaoPublica ?? 0,
    outros: p.outros ?? 0,
  };
  const contratadaPos = considerarBess ? p.demandaContratadaKwPosBess ?? base.demandaContratadaKw : base.demandaContratadaKw;
  const contratadaPontaPos = considerarBess ? p.demandaPontaKwPosBess ?? base.demandaPontaKw : base.demandaPontaKw;
  const medidaPos = considerarBess ? demandaMedidaPosBess(base.demandaMedidaKw, base.demandaContratadaKw, contratadaPos) : base.demandaMedidaKw;
  const medidaPontaPos = considerarBess ? demandaMedidaPosBess(base.demandaMedidaPontaKw, base.demandaPontaKw, contratadaPontaPos) : base.demandaMedidaPontaKw;

  // Crédito tributário sobre a mensalidade EaaS para clientes no regime Lucro Real:
  // a mensalidade é uma despesa operacional dedutível, então parte do valor pago
  // retorna como crédito de PIS/COFINS e de IRPJ+CSLL. Só se aplica ao modo EaaS.
  const lucroReal = !!p.lucroReal;
  const creditoPisCofins = p.creditoPisCofinsPercent ?? 0.0925;
  const creditoIrpjCsll = p.creditoIrpjCsllPercent ?? 0.34;
  const fatorCreditoTributario = lucroReal ? 1 - creditoPisCofins - creditoIrpjCsll : 1;

  const linhas = [];
  let tarifaPonta = p.tarifaPonta;
  let tarifaForaPonta = p.tarifaForaPonta;
  let tarifaMercadoLivre = p.tarifaMercadoLivre ?? null;
  let tarifaTusd = p.tarifaTusd ?? 0;
  let tarifaTusdPonta = p.tarifaTusdPonta > 0 ? p.tarifaTusdPonta : tarifaTusd;
  let mensalidadeEaas = p.mensalidadeEaasInicial ?? 0;

  for (let i = 0; i < horizonte; i++) {
    const anoRelativo = i + 1;
    if (i > 0) {
      tarifaPonta *= 1 + reajusteTarifario;
      tarifaForaPonta *= 1 + reajusteTarifario;
      if (tarifaMercadoLivre != null) tarifaMercadoLivre *= 1 + reajusteTarifario;
      tarifaTusd *= 1 + reajusteTarifario; // TUSD é regulado, reajusta junto com as demais tarifas de rede
      tarifaTusdPonta *= 1 + reajusteTarifario;
      mensalidadeEaas *= 1 + ipca;
    }

    const atual = calcularContaGrupoA({
      ...base,
      tarifaPonta,
      tarifaForaPonta,
      mercadoLivre: false,
    });

    const efetividade = considerarBess ? efetividadeBessNoAno(anoRelativo) : 0;
    const energiaDeslocadaPeloBess = base.energiaPontaKwh * efetividade;
    const energiaCargaBess = energiaDeslocadaPeloBess / rte;
    // Energia fora ponta com BESS = a que já era consumida + a recarga do BESS (puxada fora de
    // ponta, mais barata) − a geração solar do mês (compensação líquida, sem passar de zero).
    const energiaForaPontaComBess = Math.max(0, base.energiaForaPontaKwh + energiaCargaBess - geracaoSolarMensalKwh);
    // Cenário "com BESS": se a migração para Mercado Livre está marcada, ela é
    // aplicada aqui (substitui as tarifas ponta/fora ponta reguladas pela tarifa
    // ML sobre toda a energia) — não é um "pega o mais barato" automático, é a
    // combinação que o usuário escolheu modelar.
    const comBess = calcularContaGrupoA({
      ...base,
      energiaPontaKwh: base.energiaPontaKwh - energiaDeslocadaPeloBess,
      energiaForaPontaKwh: energiaForaPontaComBess,
      demandaContratadaKw: contratadaPos,
      demandaPontaKw: contratadaPontaPos,
      demandaMedidaKw: medidaPos,
      demandaMedidaPontaKw: medidaPontaPos,
      reativoExcedente: corrigirReativo ? 0 : base.reativoExcedente,
      // Multa de ultrapassagem some no cenário "com BESS": é o peak shaving em si que evita
      // passar da demanda contratada, não uma correção independente que precise de flag própria
      // (o valor contratado pode até ficar igual — o que muda é nunca mais ultrapassá-lo). Só
      // some se o BESS estiver sendo considerado — sem ele, nada evita a ultrapassagem de fato.
      multaUltrapassagem: considerarBess ? 0 : base.multaUltrapassagem,
      tarifaPonta,
      tarifaForaPonta,
      tarifaMercadoLivre,
      tarifaTusd,
      tarifaTusdPonta,
      mercadoLivre: usarMercadoLivre,
    });

    const mensalidadeEaasLiquida = mensalidadeEaas * fatorCreditoTributario;
    const custoAquisicaoMensal = p.modoAquisicao === "eaas" ? mensalidadeEaasLiquida : 0;
    const custoComBessTotal = comBess.total + custoAquisicaoMensal;

    // Economia de energia (efeito do BESS/ML na conta) — sempre a mesma, não depende
    // de como o cliente paga o equipamento. O resultado líquido é que muda: no CAPEX
    // o financiamento não entra na conta mensal (é o investimento, tratado à parte no
    // payback); no EaaS a mensalidade é descontada da economia mês a mês.
    const economiaEnergiaMensal = atual.total - comBess.total;
    const resultadoLiquidoMensal = atual.total - custoComBessTotal;

    linhas.push({
      ano: (p.anoInicial ?? new Date().getFullYear()) + i,
      anoRelativo,
      efetividadeBess: efetividade,
      contaAtual: atual.total,
      contaComBess: custoComBessTotal,
      usouMercadoLivre: usarMercadoLivre,
      mensalidadeEaasNominal: p.modoAquisicao === "eaas" ? mensalidadeEaas : 0,
      mensalidadeEaasLiquida: p.modoAquisicao === "eaas" ? mensalidadeEaasLiquida : 0,
      economiaEnergiaMensal,
      economiaEnergiaAnual: economiaEnergiaMensal * 12,
      resultadoLiquidoMensal,
      resultadoLiquidoAnual: resultadoLiquidoMensal * 12,
    });
  }

  const economiaEnergiaMensalAno1 = linhas[0].economiaEnergiaMensal;
  const resultadoLiquidoMensalAno1 = linhas[0].resultadoLiquidoMensal;
  // A usina solar é sempre um investimento à parte (CAPEX), mesmo quando o BESS em si é
  // contratado como EaaS — por isso soma independente do modoAquisicao, diferente do
  // investimento do BESS (que só entra aqui se for CAPEX; em EaaS ele vira mensalidade).
  const investimentoBess = considerarBess && p.modoAquisicao !== "eaas" ? p.investimentoBess ?? 0 : 0;
  const investimentoSolar = p.investimentoSolar ?? 0;
  const investimentoCapacitor = corrigirReativo && p.reativoPorCapacitor ? p.investimentoCapacitor ?? 0 : 0;
  const investimento = investimentoBess + investimentoSolar + investimentoCapacitor;
  const paybackMeses = investimento > 0 && economiaEnergiaMensalAno1 > 0 ? investimento / economiaEnergiaMensalAno1 : null;
  const economiaEnergiaTotalHorizonte = linhas.reduce((acc, l) => acc + l.economiaEnergiaAnual, 0);
  const resultadoLiquidoTotalHorizonte = linhas.reduce((acc, l) => acc + l.resultadoLiquidoAnual, 0);

  return {
    linhas,
    economiaEnergiaMensalAno1,
    resultadoLiquidoMensalAno1,
    investimento,
    investimentoBess,
    investimentoSolar,
    investimentoCapacitor,
    paybackMeses,
    economiaEnergiaTotalHorizonte,
    resultadoLiquidoTotalHorizonte,
    usarMercadoLivre,
    lucroReal,
    fatorCreditoTributario,
  };
}

/**
 * Decompõe a economia do Grupo A em passos sucessivos ("escadinha"), na ordem em que as
 * reduções normalmente acontecem no projeto: 1) ajuste da demanda contratada (peak shaving
 * reduz o pico, permitindo contratar uma demanda menor); 2) zerar o consumo de energia
 * comprado da distribuidora no horário de ponta (líquido da recarga do BESS, que é puxada
 * fora de ponta com perda de round-trip — ver `rte` abaixo); 3) correção do fator de potência,
 * se marcada (o mesmo inversor do BESS costuma eliminar o reativo excedente); 4) geração
 * solar, se informada (compensa energia fora ponta); 5) migração para o Mercado Livre, se
 * marcada. Passos 3-5 só entram na lista se o respectivo dado for informado/marcado — a lista
 * de passos é dinâmica, não fixa. Cada passo usa as tarifas do ano 1 (sem reajuste), pra bater
 * com contaAtual/contaComBess de linhas[0] em calcularCenariosGrupoA — é só outra forma de
 * olhar pro mesmo número, não um cálculo paralelo.
 * @param {number} [p.rte] - round-trip efficiency do BESS (fração, ex.: 0.9) usada pra achar a
 *   energia extra puxada da rede pra recarregar a bateria (energiaPontaKwh / rte)
 * @param {boolean} [p.corrigirReativo] - se true, zera o reativo excedente a partir do passo 2
 * @param {number} [p.geracaoSolarMensalKwh] - geração solar estimada do mês, abate energiaForaPontaKwh
 * @param {boolean} [p.considerarBess] - default true; se false, remove os passos "Ajuste de
 *   demanda" e "Zerar consumo na ponta" (e desativa corrigirReativo) — simula uma proposta sem
 *   BESS, só com as alavancas independentes (solar/ML) que estiverem ativas
 */
export function calcularEscadaReducoesGrupoA(p) {
  const baseFixo = {
    tarifaDemanda: p.tarifaDemanda,
    tarifaDemandaPonta: p.tarifaDemandaPonta ?? 0,
    fiscal: p.fiscal,
    iluminacaoPublica: p.iluminacaoPublica ?? 0,
    outros: p.outros ?? 0,
  };
  const usarMercadoLivre = !!(p.usarMercadoLivre && p.tarifaMercadoLivre != null);
  const demandaPosBess = p.demandaContratadaKwPosBess ?? p.demandaContratadaKw;
  const demandaPontaPosBess = p.demandaPontaKwPosBess ?? p.demandaPontaKw ?? 0;
  const rte = p.rte > 0 ? p.rte : 0.9;
  const considerarBess = p.considerarBess !== false;
  const corrigirReativo = !!p.corrigirReativo && (considerarBess || !!p.reativoPorCapacitor);
  const geracaoSolarMensalKwh = p.geracaoSolarMensalKwh ?? 0;

  let estado = {
    demandaContratadaKw: p.demandaContratadaKw,
    demandaPontaKw: p.demandaPontaKw ?? 0,
    demandaMedidaKw: p.demandaMedidaKw ?? null,
    demandaMedidaPontaKw: p.demandaMedidaPontaKw ?? null,
    energiaPontaKwh: p.energiaPontaKwh,
    energiaForaPontaKwh: p.energiaForaPontaKwh,
    reativoExcedente: p.reativoExcedente ?? 0,
    multaUltrapassagem: p.multaUltrapassagem ?? 0,
    mercadoLivre: false,
  };
  const calcularTotal = () =>
    calcularContaGrupoA({
      ...baseFixo,
      ...estado,
      tarifaPonta: p.tarifaPonta,
      tarifaForaPonta: p.tarifaForaPonta,
      tarifaMercadoLivre: p.tarifaMercadoLivre,
      tarifaTusd: p.tarifaTusd ?? 0,
      tarifaTusdPonta: p.tarifaTusdPonta,
    }).total;

  const passos = [{ label: "Atual", total: calcularTotal() }];
  // Um passo sem efeito prático (ex.: "Ajuste de demanda" quando a demanda pós-BESS informada é
  // igual à atual) só polui a escadinha sem agregar informação — pula em vez de mostrar "− R$ 0".
  const passo = (label) => {
    const total = calcularTotal();
    const reducao = passos[passos.length - 1].total - total;
    if (Math.abs(reducao) < 0.01) return;
    passos.push({ label, total, reducao });
  };

  // Ajuste de demanda e zerar-ponta são efeitos do BESS (peak shaving) — sem ele, nem a demanda
  // pós-BESS nem a multa de ultrapassagem fazem sentido de aplicar, então esses dois passos
  // simplesmente não entram na escadinha (fica só solar/reativo/ML, o que estiver ativo).
  if (considerarBess) {
    estado = {
      ...estado,
      demandaContratadaKw: demandaPosBess,
      demandaPontaKw: demandaPontaPosBess,
      demandaMedidaKw: demandaMedidaPosBess(estado.demandaMedidaKw, estado.demandaContratadaKw, demandaPosBess),
      demandaMedidaPontaKw: demandaMedidaPosBess(estado.demandaMedidaPontaKw, estado.demandaPontaKw, demandaPontaPosBess),
    };
    passo("Ajuste de demanda");

    // A multa de ultrapassagem some aqui, não no ajuste de demanda acima: quem evita passar da
    // demanda contratada é o PEAK SHAVING do BESS entrando em ação (este passo), não o valor
    // contratado em si — a multa pode desaparecer mesmo sem editar a demanda contratada (ex.:
    // contratada já correta, só faltava o BESS pra nunca ultrapassá-la na prática).
    estado = { ...estado, energiaPontaKwh: 0, multaUltrapassagem: 0 };
    passo("Zerar consumo na ponta");

    // A recarga é feita FORA de ponta (com a perda de round-trip) e aparece como passo próprio,
    // pra ficar visível quanto sai da ponta e quanto volta na fora ponta.
    estado = { ...estado, energiaForaPontaKwh: estado.energiaForaPontaKwh + p.energiaPontaKwh / rte };
    passo("Recarga do BESS (fora ponta)");
  }

  if (corrigirReativo && estado.reativoExcedente > 0) {
    estado = { ...estado, reativoExcedente: 0 };
    passo(p.reativoPorCapacitor ? "Banco de capacitores" : "Correção do fator de potência");
  }

  if (geracaoSolarMensalKwh > 0) {
    estado = { ...estado, energiaForaPontaKwh: Math.max(0, estado.energiaForaPontaKwh - geracaoSolarMensalKwh) };
    passo("Geração solar");
  }

  if (usarMercadoLivre) {
    estado = { ...estado, mercadoLivre: true };
    passo("Migração para o Mercado Livre");
  }

  const final = passos[passos.length - 1];
  passos.push({ label: "Final", total: final.total });

  return { passos, usarMercadoLivre, reducaoTotal: passos[0].total - final.total };
}

/**
 * Comparação de formas de aquisição (aba "Table Data"): à vista, leasing, leasing com benefício tributário.
 * @param {number} investimentoAVista - R$
 * @param {number} economiaMensalBruta - R$/mês
 * @param {object} leasing - { parcelaMensal, parcelaComBeneficio, meses }
 */
export function compararFormasAquisicao(investimentoAVista, economiaMensalBruta, leasing) {
  const aVista = {
    tipo: "à vista",
    investimento: investimentoAVista,
    paybackMeses: investimentoAVista / economiaMensalBruta,
  };
  const leasingPadrao = {
    tipo: "leasing",
    parcelaMensal: leasing.parcelaMensal,
    meses: leasing.meses,
    resultadoMensal: economiaMensalBruta - leasing.parcelaMensal,
  };
  const leasingBeneficio = leasing.parcelaComBeneficio
    ? {
        tipo: "leasing com benefício tributário",
        parcelaMensal: leasing.parcelaComBeneficio,
        meses: leasing.meses,
        resultadoMensal: economiaMensalBruta - leasing.parcelaComBeneficio,
      }
    : null;
  return { aVista, leasingPadrao, leasingBeneficio };
}
