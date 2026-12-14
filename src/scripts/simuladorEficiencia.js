import { MESES, calcularDimensionamento, calcularAreaModulos, calcularModulosQueCabem, calcularCapex, calcularContaMes1, calcularPayback } from "../lib/dimensionamentoSolar.js";
import { calcularBESS, calcularCenariosGrupoA, calcularEscadaReducoesGrupoA, valorDemandaPosto } from "../lib/dimensionamentoBESS.js";
import { custoDemandaPosto, fatorDoCredito, descontoPontaVerdePorKwh } from "../lib/migracaoTarifaria.js";
import { calcularInvestimentoMigracao, calcularCenariosMigracao } from "../lib/migracaoGrupoA.js";
import { calcularDimensionamentoEletrico, MATERIAIS_CONDUTOR as MATERIAIS_CONDUTOR_LABEL } from "../lib/dimensionamentoEletrico.js";
import { gerarPropostaPdf, gerarDatasheetPdf } from "./pdfProposta.js";
import { criarMigracaoTarifaria } from "./migracaoTarifariaUI.js";
import { dimensionarBancoCapacitores, coberturaDoDia, cargasPontaPorDia, lerLinhasXlsx, lerLinhasCsv, extrairIntervalos, resumirMemoria, verificarRecarga, estimarAutoconsumo } from "../lib/memoriaMassa.js";

const $ = (id) => document.getElementById(id);
const brl = (n) => (Number(n) || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
const brl2 = (n) => (Number(n) || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 2 });
const pct = (n) => (Number(n) * 100 || 0).toLocaleString("pt-BR", { maximumFractionDigits: 1 }) + "%";
const num = (n, casas = 1) => (Number(n) || 0).toLocaleString("pt-BR", { maximumFractionDigits: casas });
// Número da proposta: MAIA-<produto>-<AAAAMMDD>-<nº sequencial de 4 dígitos>, ex. MAIA-SOL-20261201-0042.
// O sequencial vem do banco (id da oferta) e é atribuído pelo worker no primeiro salvamento — por
// isso o PDF é gerado depois de salvar. Código digitado à mão é respeitado.
const CAMPO_CODIGO = { solar: "s-proposta-codigo", bess: "b-proposta-codigo", migracao: "m-proposta-codigo", carregador: "c-ficha-codigo", tarifaria: "t-proposta-codigo" };
const SIGLA_PRODUTO = { solar: "SOL", bess: "BESS", migracao: "MIG", carregador: "EVSE", tarifaria: "TAR" };
// Só se o banco estiver fora do ar: número provisório, marcado como tal.
const codigoProvisorio = (tipo) => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `MAIA-${SIGLA_PRODUTO[tipo]}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-PROV${p(d.getHours())}${p(d.getMinutes())}`;
};

// ---------- Tarifas homologadas ANEEL (Grupo A) ----------
let distribuidorasAneelCache = null;
const datalistsDistribuidorasPreenchidos = new Set();

async function carregarDistribuidorasAneel(datalistId) {
  if (datalistsDistribuidorasPreenchidos.has(datalistId)) return;
  datalistsDistribuidorasPreenchidos.add(datalistId);
  try {
    if (!distribuidorasAneelCache) {
      const res = await fetch("/interno/api/aneel-distribuidoras");
      const data = await res.json();
      distribuidorasAneelCache = data.distribuidoras ?? [];
    }
    const datalist = $(datalistId);
    const frag = document.createDocumentFragment();
    distribuidorasAneelCache.forEach((d) => {
      const opt = document.createElement("option");
      opt.value = d;
      frag.appendChild(opt);
    });
    datalist.appendChild(frag);
  } catch {
    // Lista de distribuidoras é só conveniência (autocomplete) — falha aqui não deve travar nada.
  }
}

// Alíquota de ICMS sobre energia elétrica por UF — valores de REFERÊNCIA (base geral não
// residencial), não uma fonte oficial em tempo real. Varia por classe de consumo e alguns
// estados somam um adicional de fundo de combate à pobreza — sempre confirmar na SEFAZ do
// estado antes de usar em proposta. Onde a alíquota é progressiva por faixa, usei o teto
// (mais representativo de um consumidor Grupo A, que não fica na faixa mais baixa).
const ICMS_REFERENCIA_POR_UF = {
  AC: 19, AL: 20.5, AP: 18, AM: 20, BA: 20.5, CE: 20, DF: 20, ES: 17,
  GO: 19, MA: 20, MT: 17, MS: 17, MG: 18, PA: 19, PB: 20, PR: 19,
  PE: 20.5, PI: 22.5, RJ: 22, RN: 20, RS: 17, RO: 19.5, RR: 20, SC: 17,
  SP: 18, SE: 20, TO: 20,
};

// Modalidade Azul: demanda cobrada separada na ponta e fora ponta. O select de modalidade da busca
// ANEEL é o que define a modalidade do painel ("b" = BESS, "m" = Migração).
const ehAzul = (p) => $(`${p}-aneel-modalidade`).value === "Azul";
function atualizarCamposModalidade(p) {
  const azul = ehAzul(p);
  document.querySelectorAll(`[data-azul="${p}"], [data-azul-fp="${p}"]`).forEach((el) => el.classList.toggle("hidden", !azul));
}
// "230 kW" ou, na Azul, "80 kW na ponta e 230 kW fora ponta" (para diagnóstico/escopo do PDF)
function textoDemanda(p, foraPontaId, pontaId) {
  const fp = `${num(Number($(foraPontaId).value), 0)} kW`;
  return ehAzul(p) ? `${num(Number($(pontaId).value), 0)} kW na ponta e ${fp} fora ponta` : fp;
}

// Demanda pós-BESS em branco significa "não muda" — tratar como 0 kW apagaria a demanda inteira
// da conta e inflaria a economia sem ninguém ter pedido. Zero só quando digitado.
const demandaPosBess = (posId, atualId) => Number($($(posId).value.trim() === "" ? atualId : posId).value) || 0;

// Um passo da escadinha pode AUMENTAR o custo (ex.: recarga do BESS com ponta e fora ponta ao
// mesmo preço) — nesse caso a "redução" é negativa e precisa aparecer como acréscimo.
const textoVariacao = (reducao, formatar) => (reducao < 0 ? `+ ${formatar(-reducao)}` : `− ${formatar(reducao)}`);

const ultimasTarifasBrutasAneel = new Map(); // statusId -> {tarifaPonta, tarifaForaPonta, tarifaDemanda, tePonta, tusdPonta, teForaPonta, tusdForaPonta} sem imposto

// Reabrir uma simulação salva dispara os mesmos eventos de uma digitação; sem esta trava, os
// campos ANEEL buscariam a tarifa de novo (com a modalidade ainda no padrão, no meio da
// restauração) e sobrescreveriam as tarifas salvas.
let restaurandoSimulacao = false;
const pedidosAneel = new Map(); // statusId -> nº do pedido mais recente

function aplicarImpostoTarifaAneel({
  statusId,
  ufId,
  icmsId,
  pisCofinsId,
  tarifaPontaId,
  tarifaForaPontaId,
  tarifaDemandaId,
  tarifaDemandaPontaId,
  tarifaTusdId,
  tarifaTusdPontaId,
  tePontaId,
  tusdPontaId,
  teForaPontaId,
  tusdForaPontaId,
}) {
  const bruta = ultimasTarifasBrutasAneel.get(statusId);
  if (!bruta || restaurandoSimulacao) return;
  const icmsPercent = Number($(icmsId).value) / 100 || 0;
  const pisCofinsPercent = Number($(pisCofinsId).value) / 100 || 0;
  const fatorGrossUp = (1 - icmsPercent) * (1 - pisCofinsPercent);
  if (fatorGrossUp <= 0) return;
  $(tarifaPontaId).value = (bruta.tarifaPonta / fatorGrossUp).toFixed(4);
  $(tarifaForaPontaId).value = (bruta.tarifaForaPonta / fatorGrossUp).toFixed(4);
  if (bruta.tarifaDemanda != null) $(tarifaDemandaId).value = (bruta.tarifaDemanda / fatorGrossUp).toFixed(2);
  // Azul: demanda de ponta separada (a de cima vira a de fora ponta)
  if (tarifaDemandaPontaId && $(tarifaDemandaPontaId) && bruta.tarifaDemandaPonta != null) $(tarifaDemandaPontaId).value = (bruta.tarifaDemandaPonta / fatorGrossUp).toFixed(2);
  if (tarifaTusdId && $(tarifaTusdId) && bruta.tarifaTusd != null) $(tarifaTusdId).value = (bruta.tarifaTusd / fatorGrossUp).toFixed(4);
  if (tarifaTusdPontaId && $(tarifaTusdPontaId) && bruta.tusdPonta != null) $(tarifaTusdPontaId).value = (bruta.tusdPonta / fatorGrossUp).toFixed(4);
  if (tePontaId && $(tePontaId) && bruta.tePonta != null) $(tePontaId).value = (bruta.tePonta / fatorGrossUp).toFixed(4);
  if (tusdPontaId && $(tusdPontaId) && bruta.tusdPonta != null) $(tusdPontaId).value = (bruta.tusdPonta / fatorGrossUp).toFixed(4);
  if (teForaPontaId && $(teForaPontaId) && bruta.teForaPonta != null) $(teForaPontaId).value = (bruta.teForaPonta / fatorGrossUp).toFixed(4);
  if (tusdForaPontaId && $(tusdForaPontaId) && bruta.tusdForaPonta != null) $(tusdForaPontaId).value = (bruta.tusdForaPonta / fatorGrossUp).toFixed(4);
}

async function buscarTarifaAneel({
  distribuidoraId,
  subgrupoId,
  modalidadeId,
  statusId,
  ufId,
  icmsId,
  pisCofinsId,
  tarifaPontaId,
  tarifaForaPontaId,
  tarifaDemandaId,
  tarifaDemandaPontaId,
  tarifaTusdId,
  tarifaTusdPontaId,
  tePontaId,
  tusdPontaId,
  teForaPontaId,
  tusdForaPontaId,
  onDone,
}) {
  const distribuidora = $(distribuidoraId).value.trim();
  const subgrupo = $(subgrupoId).value;
  const modalidade = $(modalidadeId).value;
  const status = $(statusId);
  if (restaurandoSimulacao || !distribuidora || !subgrupo || !modalidade) return;

  // Trocar subgrupo/modalidade rápido gera buscas concorrentes: só a resposta da última vale.
  const pedido = (pedidosAneel.get(statusId) ?? 0) + 1;
  pedidosAneel.set(statusId, pedido);
  const superado = () => pedidosAneel.get(statusId) !== pedido;

  status.textContent = "Buscando na ANEEL...";
  try {
    // cache: "no-store" — essa chamada muda de formato conforme o simulador evolui; sem isso,
    // o navegador de quem já buscou essa combinação antes guardaria a resposta antiga por até
    // 1h (o Cache-Control do endpoint) e nunca veria os campos novos até o cache expirar.
    const res = await fetch(`/interno/api/aneel-tarifas?distribuidora=${encodeURIComponent(distribuidora)}&subgrupo=${encodeURIComponent(subgrupo)}&modalidade=${encodeURIComponent(modalidade)}`, {
      cache: "no-store",
    });
    const data = await res.json();
    if (superado()) return;
    if (!res.ok) {
      status.textContent = `Não encontrado — confira o nome da distribuidora (${data.error ?? "erro"}).`;
      return;
    }
    ultimasTarifasBrutasAneel.set(statusId, {
      tarifaPonta: data.tarifaPonta,
      tarifaForaPonta: data.tarifaForaPonta,
      tarifaDemanda: data.tarifaDemanda,
      tarifaDemandaPonta: data.tarifaDemandaPonta ?? null,
      tarifaTusd: data.tarifaTusd,
      tePonta: data.tePonta,
      tusdPonta: data.tusdPonta,
      teForaPonta: data.teForaPonta,
      tusdForaPonta: data.tusdForaPonta,
    });
    aplicarImpostoTarifaAneel({ statusId, ufId, icmsId, pisCofinsId, tarifaPontaId, tarifaForaPontaId, tarifaDemandaId, tarifaDemandaPontaId, tarifaTusdId, tarifaTusdPontaId, tePontaId, tusdPontaId, teForaPontaId, tusdForaPontaId });
    const vigInicio = new Date(data.vigenciaInicio + "T00:00:00").toLocaleDateString("pt-BR");
    const vigFim = new Date(data.vigenciaFim + "T00:00:00").toLocaleDateString("pt-BR");
    status.innerHTML = `<span class="text-emerald-600 font-semibold">✓</span> ${data.fonte} — vigência ${vigInicio} a ${vigFim} (valores sem imposto; ICMS/PIS-COFINS aplicados acima).`;
    onDone?.();
  } catch {
    if (!superado()) status.textContent = "Erro ao buscar na ANEEL — preencha manualmente.";
  }
}

// Mantém "Total = TUSD + TE" sempre que um dos dois componentes é editado — o total continua
// sendo o campo que os cálculos de fato usam (e continua editável direto, pra quem só tem o
// valor total, ex. vindo de uma conta escaneada, sem o detalhamento por componente).
function ligarSomaTusdTe(tusdId, teId, totalId) {
  const atualizar = () => {
    const tusd = Number($(tusdId).value) || 0;
    const te = Number($(teId).value) || 0;
    $(totalId).value = (tusd + te).toFixed(4);
  };
  $(tusdId).addEventListener("input", atualizar);
  $(teId).addEventListener("input", atualizar);
}

// Total do reativo excedente = quantidade (kVArh) × preço. Sem quantidade ou preço, o total
// digitado direto é preservado.
function ligarReativoPorQuantidade() {
  const pares = [["b-reativo-qtd-ponta", "b-reativo-ponta"], ["b-reativo-qtd-fora", "b-reativo"]];
  const atualizar = ([qtdId, totalId]) => {
    const preco = Number($("b-reativo-preco").value) || 0;
    if (preco > 0 && $(qtdId).value.trim() !== "") $(totalId).value = ((Number($(qtdId).value) || 0) * preco).toFixed(2);
  };
  pares.forEach((par) => $(par[0]).addEventListener("input", () => atualizar(par)));
  $("b-reativo-preco").addEventListener("input", () => pares.forEach(atualizar));
}

// A TUSD do Mercado Livre é a MESMA TUSD da tarifa regulada de cada posto (só a TE é
// negociada) — então editar a TUSD regulada atualiza a do ML, evitando duas fontes do mesmo
// número divergindo. O campo do ML continua editável direto (ex.: pra simular outro cenário).
function espelharCampo(origemId, destinoId) {
  $(origemId).addEventListener("input", () => {
    $(destinoId).value = $(origemId).value;
  });
}

// Tarifa buscada para um enquadramento que já não é o da tela: não pode ser reaplicada.
function esquecerTarifaAneel(statusId) {
  ultimasTarifasBrutasAneel.delete(statusId);
  pedidosAneel.set(statusId, (pedidosAneel.get(statusId) ?? 0) + 1);
}

// ---------- Migração tarifária (qualquer grupo/modalidade) — painel em migracaoTarifariaUI.js ----------
const tarifaria = criarMigracaoTarifaria({
  $,
  brl,
  brl2,
  num,
  cardHtml,
  icmsPorUf: ICMS_REFERENCIA_POR_UF,
  restaurando: () => restaurandoSimulacao,
  buscarTarifaAneel,
  aplicarImpostoTarifaAneel,
  esquecerTarifaAneel,
  carregarDistribuidorasAneel,
  imagensDaConta: async (arquivo) => (arquivo.type === "application/pdf" ? pdfContaDetalhadaBase64(arquivo) : [await imagemArquivoParaBase64(arquivo)]),
  salvar: () => salvarSimulacao("tarifaria", "painel-tarifaria", "t-cliente", "t-salvar-status"),
  exportar: (exportar, resultado) => exportarERegistrar(exportar, resultado, "tarifaria", "painel-tarifaria", "t-cliente", "t-salvar-status"),
});

// ---------- Seleção de grupo tarifário ----------
document.querySelectorAll(".grupo-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("grupo-selector").classList.add("hidden");
    $("simulacoes-salvas-wrap").classList.add("hidden");
    if (btn.dataset.grupo === "B") abrirPainel("painel-solar", initSolar);
    else if (btn.dataset.grupo === "A") abrirPainel("painel-bess", initBess);
    else if (btn.dataset.grupo === "Carregador") abrirPainel("painel-carregador", initCarregador);
    else if (btn.dataset.grupo === "Tarifaria") abrirPainel("painel-tarifaria", tarifaria.init);
    else abrirPainel("painel-migracao", initMigracao);
  });
});
document.querySelectorAll(".voltar-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("painel-solar").classList.add("hidden");
    $("painel-bess").classList.add("hidden");
    $("painel-migracao").classList.add("hidden");
    $("painel-carregador").classList.add("hidden");
    $("painel-tarifaria").classList.add("hidden");
    $("grupo-selector").classList.remove("hidden");
    $("simulacoes-salvas-wrap").classList.remove("hidden");
  });
});

// ---------- Simulações salvas (banco compartilhado, /interno/api/simulacoes) ----------
function coletarCamposPainel(painelId) {
  const painel = document.getElementById(painelId);
  const dados = {};
  // type=file fica de fora: quando um arquivo está selecionado, .value devolve um caminho
  // fictício tipo "C:\fakepath\conta.pdf" (nunca o arquivo em si, por segurança do navegador) —
  // não serve pra nada restaurado depois, e pior: tentar reatribuir esse valor a um input file
  // no aplicarCamposPainel() JOGA EXCEÇÃO (só aceita string vazia), o que interrompia o loop de
  // restauração e fazia TODO campo seguinte no DOM ficar sem ser preenchido.
  painel.querySelectorAll("input[id]:not([type=file]), select[id], textarea[id]").forEach((el) => {
    dados[el.id] = el.type === "checkbox" ? el.checked : el.value;
  });
  return dados;
}

function aplicarCamposPainel(painelId, dados) {
  const painel = document.getElementById(painelId);
  const campos = Object.entries(dados || {})
    .map(([id, value]) => [painel.querySelector(`#${CSS.escape(id)}`), value])
    // Ver nota em coletarCamposPainel: nunca reatribuir type=file (lança exceção com valor não
    // vazio) — defensivo aqui também, pra não quebrar a restauração de simulações salvas antes
    // desse fix, que podem ter um caminho fictício gravado nesse campo.
    .filter(([el]) => el && el.type !== "file");
  const atribuir = (el, value) => {
    if (el.type === "checkbox") el.checked = !!value;
    else el.value = value;
  };

  restaurandoSimulacao = true;
  ultimasTarifasBrutasAneel.clear(); // tarifas buscadas pra outro cliente não valem pra esta
  pedidosAneel.forEach((n, chave) => pedidosAneel.set(chave, n + 1)); // descarta buscas pendentes
  try {
    // 1ª passada: com eventos, pra mostrar/esconder os blocos condicionais
    campos.forEach(([el, value]) => {
      atribuir(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // 2ª passada: sem eventos — os valores salvos prevalecem sobre qualquer campo calculado
    // automaticamente (somas, espelhos, quantidade × potência) durante a 1ª passada.
    campos.forEach(([el, value]) => atribuir(el, value));
  } finally {
    restaurandoSimulacao = false;
  }
}

// Oferta aberta no simulador (salva ou carregada): salvar de novo / gerar PDF atualiza a mesma
// linha em vez de criar duplicatas no dashboard. Zera ao trocar de grupo tarifário.
let ofertaAtual = null; // { id, tipo }

const valorCampo = (id) => Number(document.getElementById(id)?.value) || 0;
const textoCampo = (id) => (document.getElementById(id)?.value || "").trim();

// Resumo da oferta para o dashboard (valor, economia, payback, potência) — tirado do último cálculo
// de cada painel, os mesmos números que vão no PDF.
function resumoOferta(tipo) {
  const prefixo = { solar: "s", bess: "b", migracao: "m", carregador: "c", tarifaria: "t" }[tipo];
  const r = {
    codigo: textoCampo(CAMPO_CODIGO[tipo]) || null,
    responsavel: textoCampo(`${prefixo}-responsavel-nome`) || null,
    cidade: textoCampo(`${prefixo}-cidade`) || null,
  };
  try {
    if (tipo === "solar" && ultimoResultadoSolar) {
      const { dim, capex, conta, payback } = ultimoResultadoSolar;
      r.investimento = capex.valorFinalCliente;
      r.economiaAnual = conta.economiaAnual;
      r.paybackMeses = Number.isFinite(payback.paybackSimples) ? payback.paybackSimples * 12 : null;
      r.potencia = `${num(dim.potenciaEscolhidaKwp, 2)} kWp`;
    } else if (tipo === "bess" && ultimoResultadoBess) {
      const { bess, cenarios, modoAquisicao } = ultimoResultadoBess;
      const considerarBess = $("b-considerar-bess").checked;
      const usarSolar = $("b-usar-solar").checked;
      r.investimento = (considerarBess ? valorCampo("b-investimento") : 0) + (usarSolar ? valorCampo("b-solar-investimento") : 0) + investimentoCapacitorDigitado();
      r.economiaAnual = cenarios.linhas[0].economiaEnergiaAnual;
      r.paybackMeses = cenarios.paybackMeses || null;
      r.potencia = considerarBess ? `${num(bess.potenciaRecomendadaKw, 0)} kW / ${num(bess.capacidadeFinalKwh, 0)} kWh` : usarSolar ? "Solar" : null;
      r.modo = modoAquisicao;
      if (modoAquisicao === "eaas") r.mensalidade = cenarios.linhas[0].mensalidadeEaasNominal;
      r.mercadoLivre = !!cenarios.usarMercadoLivre;
    } else if (tipo === "migracao" && ultimoResultadoMigracao) {
      const { investimento, cenarios } = ultimoResultadoMigracao;
      r.investimento = investimento.total;
      r.economiaAnual = cenarios.linhas[0].economiaMensal * 12;
      r.paybackMeses = cenarios.paybackMeses || null;
      r.potencia = ehAzul("m") ? `${num(valorCampo("m-demanda-ponta"), 0)}/${num(valorCampo("m-demanda"), 0)} kW demanda P/FP` : `${num(valorCampo("m-demanda"), 0)} kW demanda`;
      r.mercadoLivre = !!cenarios.usarMercadoLivre;
    } else if (tipo === "tarifaria") {
      Object.assign(r, tarifaria.resumo());
    } else if (tipo === "carregador") {
      r.potencia = valorCampo("c-potencia") ? `${num(valorCampo("c-potencia"), 1)} kW` : null;
    }
  } catch {
    // resumo é só para o dashboard — nunca impede de salvar a simulação
  }
  return r;
}

async function salvarSimulacao(tipo, painelId, clienteFieldId, statusElId, { enviada = false } = {}) {
  const status = $(statusElId);
  status.textContent = "Salvando...";
  try {
    const dados = coletarCamposPainel(painelId);
    const cliente = $(clienteFieldId).value || null;
    const resumo = resumoOferta(tipo);
    const mesma = ofertaAtual && ofertaAtual.tipo === tipo;
    const campoCodigo = CAMPO_CODIGO[tipo];
    let res = await fetch(mesma ? `/interno/api/simulacoes/${ofertaAtual.id}` : "/interno/api/simulacoes", {
      method: mesma ? "PUT" : "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tipo, cliente, dados, resumo, enviada, campoCodigo }),
    });
    if (mesma && res.status === 404) {
      // a oferta foi excluída no dashboard enquanto estava aberta: salva como nova
      res = await fetch("/interno/api/simulacoes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tipo, cliente, dados, resumo, enviada, campoCodigo }),
      });
    }
    if (res.status === 500) {
      const body = await res.json().catch(() => null);
      if (body?.error?.includes("D1_ERROR") && body.error.includes("limit")) {
        status.textContent = "Banco no limite diário de escrita — tente novamente mais tarde ou amanhã.";
        return;
      }
    }
    if (!res.ok) throw new Error("falha ao salvar");
    const salvo = await res.json().catch(() => ({}));
    if (salvo.id) ofertaAtual = { id: salvo.id, tipo };
    // o worker só devolve `codigo` quando acabou de numerar (campo vazio ou provisório)
    if (salvo.codigo) $(campoCodigo).value = salvo.codigo;
    $("aviso-copia")?.remove();
    status.textContent = enviada ? "Proposta registrada no dashboard de ofertas." : "Simulação salva.";
    carregarListaSimulacoes();
    setTimeout(() => (status.textContent = ""), 4000);
  } catch {
    status.textContent = "Erro ao salvar — tente novamente.";
  }
}

// Uma simulação salva só traz os campos que existiam quando foi gravada. Sem voltar a tela ao
// estado de recém-aberta, os demais herdavam o que estava nela (ex.: "já no Mercado Livre" ou a
// usina solar de outro cliente) e o resultado mudava.
const padraoPaineis = {};
function abrirPainel(painelId, init) {
  $(painelId).classList.remove("hidden");
  init();
  padraoPaineis[painelId] ??= coletarCamposPainel(painelId); // só na primeira vez, antes de qualquer digitação
}
function voltarAoPadrao(painelId) {
  const painel = $(painelId);
  aplicarCamposPainel(painelId, padraoPaineis[painelId]);
  painel.querySelectorAll("[data-touched]").forEach((el) => delete el.dataset.touched);
  painel.querySelectorAll('[id$="-aneel-status"], [id$="-scan-conta-status"], [id$="-salvar-status"]').forEach((el) => (el.textContent = ""));
}

async function carregarSimulacao(id) {
  const res = await fetch(`/interno/api/simulacoes/${id}`);
  if (!res.ok) return;
  const row = await res.json();
  const tipo = row.tipo;
  ofertaAtual = { id: row.id, tipo };
  $("grupo-selector").classList.add("hidden");
  $("simulacoes-salvas-wrap").classList.add("hidden");
  if (tipo === "solar") {
    abrirPainel("painel-solar", initSolar);
    voltarAoPadrao("painel-solar");
    // salva antes da grade "mais recente primeiro": os 12 valores estão em ordem crescente
    aplicarCamposPainel("painel-solar", { "s-ordem-meses": "crescente", ...row.dados });
    computeSolar();
  } else if (tipo === "bess") {
    abrirPainel("painel-bess", initBess);
    voltarAoPadrao("painel-bess");
    // simulações salvas antes destes campos: não herdar o valor da que estava aberta
    limparMemoria();
    potenciaAntesDaTroca = null;
    aplicarCamposPainel("painel-bess", { "b-desconto-demanda": "0", "b-desconto-modo": "icms", "b-demanda-medida": "", "b-demanda-medida-ponta": "", "b-ml-volume": "", "b-mm-pico": "", "b-mm-energia-dia": "", "b-mm-excluidos": "", "b-mm-fora": "", "b-mm-desvio": "20", "b-mm-fator": "1", "b-mm-inicio": "17:30", "b-mm-info": "", "b-reativo-kvar": "", "b-reativo-meio": "inversor", "b-cap-fp": "0.95", "b-cap-kvar": "", "b-cap-investimento": "0", "b-cap-sugerido": "", "b-reativo-qtd-ponta": "", "b-reativo-qtd-fora": "", "b-reativo-preco": "", ...usinaBessPadrao(), ...row.dados });
    computeBess();
  } else if (tipo === "migracao") {
    abrirPainel("painel-migracao", initMigracao);
    voltarAoPadrao("painel-migracao");
    aplicarCamposPainel("painel-migracao", row.dados);
    computeMigracao();
  } else if (tipo === "tarifaria") {
    abrirPainel("painel-tarifaria", tarifaria.init);
    tarifaria.aoCarregar();
    voltarAoPadrao("painel-tarifaria");
    aplicarCamposPainel("painel-tarifaria", row.dados);
    tarifaria.calcular();
  } else {
    abrirPainel("painel-carregador", initCarregador);
    voltarAoPadrao("painel-carregador");
    aplicarCamposPainel("painel-carregador", row.dados);
    computeCarregador();
  }
}

async function excluirSimulacao(id) {
  if (!confirm("Excluir esta simulação salva? Essa ação não pode ser desfeita.")) return;
  try {
    const res = await fetch(`/interno/api/simulacoes/${id}`, { method: "DELETE" });
    if (!res.ok) throw new Error("falha ao excluir");
    carregarListaSimulacoes();
  } catch {
    alert("Não foi possível excluir agora (o banco pode estar no limite diário de escrita). Tente novamente mais tarde.");
  }
}

async function carregarListaSimulacoes() {
  const container = $("simulacoes-salvas-lista");
  try {
    const res = await fetch("/interno/api/simulacoes");
    const { results } = await res.json();
    if (!results || !results.length) {
      container.innerHTML = '<p class="p-4 text-slate-400">Nenhuma simulação salva ainda.</p>';
      return;
    }
    container.innerHTML = results
      .map(
        (r) => `
      <div class="flex items-center justify-between p-3 gap-3">
        <div class="min-w-0">
          <span class="text-[10px] font-bold uppercase tracking-wide ${r.tipo === "solar" ? "text-maia-blue-dark" : r.tipo === "bess" ? "text-maia-orange-dark" : r.tipo === "migracao" ? "text-maia-green" : r.tipo === "tarifaria" ? "text-maia-navy" : "text-slate-500"}">${r.tipo === "solar" ? "Grupo B · Solar" : r.tipo === "bess" ? "Grupo A · BESS" : r.tipo === "migracao" ? "Grupo B → A · Migração" : r.tipo === "tarifaria" ? "Migração tarifária" : "Elétrico · Carregador"}</span>
          <p class="font-semibold text-maia-navy truncate">${r.cliente || "(sem nome)"}</p>
          <p class="text-[11px] text-slate-400">${new Date(r.criado_em).toLocaleString("pt-BR")} · ${{ rascunho: "Rascunho", enviada: "Enviada", negociacao: "Em negociação", ganha: "Ganha", perdida: "Perdida" }[r.status] || "Rascunho"}</p>
        </div>
        <div class="flex gap-3 shrink-0">
          <button data-carregar="${r.id}" data-tipo="${r.tipo}" class="text-xs font-semibold text-maia-blue-dark whitespace-nowrap">Carregar</button>
          <button data-excluir="${r.id}" class="text-xs font-semibold text-red-600 whitespace-nowrap">Excluir</button>
        </div>
      </div>`
      )
      .join("");
    container.querySelectorAll("[data-carregar]").forEach((btn) => btn.addEventListener("click", () => carregarSimulacao(btn.dataset.carregar)));
    container.querySelectorAll("[data-excluir]").forEach((btn) => btn.addEventListener("click", () => excluirSimulacao(btn.dataset.excluir)));
  } catch {
    container.innerHTML = '<p class="p-4 text-red-500">Erro ao carregar simulações salvas.</p>';
  }
}

carregarListaSimulacoes();

// ============================================================
// GRUPO B — SOLAR
// ============================================================
let solarInited = false;
let cidades = null;
let chartGeracao, chartPayback;
// Irradiação (índice de sol pleno) por mês do CALENDÁRIO, não por posição na grade —
// a grade pode começar em qualquer mês (histórico de consumo nem sempre começa em janeiro).
// Fallback (São Paulo) usado até a busca automática via NASA POWER responder, ou se falhar.
let irradiacaoPorMesCalendario = [4.7, 5.25, 4.82, 4.7, 4.21, 4.13, 4.15, 4.99, 4.46, 4.6, 4.66, 5.01];
let mesesRotacionados = MESES;

// Mês do calendário (0=JAN) de cada posição da grade. Padrão: a 1ª coluna é o mês mais recente e
// as seguintes voltam no tempo (SET, AGO, JUL…), na mesma ordem do histórico impresso na conta.
// Simulações salvas antes disso usam a ordem antiga, crescente (SET, OUT, NOV…).
function mesDaPosicao(i) {
  const mesInicial = Number($("s-mes-inicial").value) || 0;
  const decrescente = $("s-ordem-meses").value !== "crescente";
  return decrescente ? (mesInicial - i + 12) % 12 : (mesInicial + i) % 12;
}

function atualizarLabelsMeses() {
  mesesRotacionados = MESES.map((_, i) => MESES[mesDaPosicao(i)]);
  mesesRotacionados.forEach((mes, i) => {
    const consumoInput = $(`s-consumo-${i}`);
    const irrInput = $(`s-irr-${i}`);
    if (consumoInput) consumoInput.previousElementSibling.textContent = mes;
    if (irrInput) {
      irrInput.previousElementSibling.textContent = mes;
      irrInput.value = irradiacaoPorMesCalendario[mesDaPosicao(i)];
    }
  });
}

async function carregarCidades() {
  if (cidades) return cidades;
  const res = await fetch("/data/bd-cidades.json");
  cidades = await res.json();
  cidades.forEach((c) => (c.chave = normalizarCidade(c.municipio)));
  return cidades;
}

// "São Paulo", "sao paulo", " SÃO  PAULO " → "SAO PAULO" (mesmo formato da base bd-cidades.json)
function normalizarCidade(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/['´`]/g, "")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();
}

// Separa nome e UF: "São Paulo - SP", "sao paulo/sp", "São Paulo, SP", "São Paulo (SP)" ou só o nome.
function separarCidadeUf(valor) {
  const n = normalizarCidade(valor).replace(/[()]/g, " ").replace(/\s+/g, " ").trim();
  const m = n.match(/^(.*?)\s*(?:[-/,]\s*|\s)([A-Z]{2})$/);
  if (m && UFS_BR.has(m[2])) return { nome: m[1].trim(), uf: m[2] };
  return { nome: n.replace(/\s*[-/,]\s*$/, ""), uf: null };
}
const UFS_BR = new Set("AC AL AM AP BA CE DF ES GO MA MG MS MT PA PB PE PI PR RJ RN RO RR RS SC SE SP TO".split(" "));

// Cidade exata a partir do que está no campo (digitado, escolhido na lista, lido da conta ou de
// uma simulação salva). Sem UF, só vale se o nome for único no Brasil.
function encontrarCidade(valor) {
  if (!cidades || !valor) return null;
  const { nome, uf } = separarCidadeUf(valor);
  const candidatas = cidades.filter((c) => c.chave === nome && (!uf || c.uf === uf));
  return candidatas.length === 1 ? candidatas[0] : null;
}

// Sugestões: começa com o texto > contém o texto; empate → SP primeiro (base da Maia), depois A-Z.
function sugerirCidades(valor, limite = 10) {
  if (!cidades) return [];
  // Texto inteiro primeiro: no meio da digitação "SÃO PA" (São Paulo) parece "SÃO" + UF PA.
  // Só lê como "cidade + UF" se o texto inteiro não achar nada, ou se houver separador (- / , ( ).
  const sep = separarCidadeUf(valor);
  const temSeparador = /[-/,(]/.test(valor);
  if (sep.uf && temSeparador) return filtrarCidades(sep.nome, sep.uf, limite);
  const inteiro = filtrarCidades(normalizarCidade(valor).replace(/[-/,()]/g, " ").replace(/\s+/g, " ").trim(), null, limite);
  return inteiro.length || !sep.uf ? inteiro : filtrarCidades(sep.nome, sep.uf, limite);
}

function filtrarCidades(nome, uf, limite) {
  if (nome.length < 2) return [];
  const peso = (c) => (c.chave === nome ? 0 : c.chave.startsWith(nome) ? 1 : c.chave.split(" ").some((p) => p.startsWith(nome)) ? 2 : 3);
  return cidades
    .filter((c) => c.chave.includes(nome) && (!uf || c.uf === uf))
    .sort((a, b) => peso(a) - peso(b) || (a.uf === "SP" ? 0 : 1) - (b.uf === "SP" ? 0 : 1) || a.chave.localeCompare(b.chave))
    .slice(0, limite);
}

function ligarAutocompleteCidade(inputId, listaId) {
  const input = $(inputId);
  const lista = $(listaId);
  let itens = [];
  let ativo = -1;

  const fechar = () => {
    lista.classList.add("hidden");
    input.setAttribute("aria-expanded", "false");
    ativo = -1;
  };
  const escolher = (c) => {
    input.value = `${c.municipio} - ${c.uf}`;
    fechar();
    input.dispatchEvent(new Event("input", { bubbles: true }));
    fechar();
  };
  const destacar = () => {
    [...lista.children].forEach((li, i) => li.classList.toggle("bg-slate-100", i === ativo));
    lista.children[ativo]?.scrollIntoView({ block: "nearest" });
  };
  const abrir = () => {
    itens = sugerirCidades(input.value);
    // já escolhida exatamente: não reabre a lista em cima do campo
    if (!itens.length || (itens.length === 1 && encontrarCidade(input.value) === itens[0])) return fechar();
    lista.innerHTML = itens
      .map((c, i) => `<li role="option" data-i="${i}" class="cursor-pointer px-3 py-2 hover:bg-slate-100"><span class="font-medium text-maia-navy">${c.municipio}</span> <span class="text-slate-400">- ${c.uf}</span></li>`)
      .join("");
    ativo = -1;
    lista.classList.remove("hidden");
    input.setAttribute("aria-expanded", "true");
  };

  input.addEventListener("input", abrir);
  input.addEventListener("focus", abrir);
  input.addEventListener("blur", () => setTimeout(fechar, 150));
  // mousedown (não click): dispara antes do blur fechar a lista
  lista.addEventListener("mousedown", (e) => {
    const li = e.target.closest("li[data-i]");
    if (!li) return;
    e.preventDefault();
    escolher(itens[Number(li.dataset.i)]);
  });
  input.addEventListener("keydown", (e) => {
    if (lista.classList.contains("hidden")) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      ativo = (ativo + (e.key === "ArrowDown" ? 1 : -1) + itens.length) % itens.length;
      destacar();
    } else if (e.key === "Enter") {
      e.preventDefault();
      escolher(itens[Math.max(ativo, 0)]);
    } else if (e.key === "Escape") {
      fechar();
    }
  });
}

function initSolar() {
  if (solarInited) return;
  solarInited = true;

  $("s-ano-inicial").value = new Date().getFullYear();
  $("s-proposta-codigo").placeholder = "Gerado ao salvar ou gerar o PDF";

  // Grids de consumo e irradiação (labels iniciais em JAN..DEZ; ajustadas se o mês inicial mudar)
  const consumoGrid = $("s-consumo-grid");
  const irradiacaoGrid = $("s-irradiacao-grid");
  MESES.forEach((mes, i) => {
    consumoGrid.insertAdjacentHTML(
      "beforeend",
      `<div><label class="block text-[10px] text-slate-400">${mes}</label><input id="s-consumo-${i}" data-consumo-idx="${i}" type="number" value="0" class="w-full rounded border border-slate-300 px-1.5 py-1 text-xs" /></div>`
    );
    irradiacaoGrid.insertAdjacentHTML(
      "beforeend",
      `<div><label class="block text-[10px] text-slate-400">${mes}</label><input id="s-irr-${i}" data-irr-idx="${i}" type="number" step="0.01" value="${irradiacaoPorMesCalendario[i]}" class="w-full rounded border border-slate-300 px-1.5 py-1 text-xs" /></div>`
    );
  });
  // Padrão: mês passado como o mais recente (a conta do mês corrente normalmente ainda não fechou)
  $("s-mes-inicial").value = String((new Date().getMonth() + 11) % 12);
  atualizarLabelsMeses();

  $("s-mes-inicial").addEventListener("change", () => {
    atualizarLabelsMeses();
    computeSolar();
  });

  $("s-consumo-aplicar").addEventListener("click", () => {
    const v = Number($("s-consumo-media").value) || 0;
    document.querySelectorAll("[data-consumo-idx]").forEach((el) => (el.value = v));
    computeSolar();
  });

  // Autocomplete de cidade (próprio, não <datalist>): a base vem sem acento ("SAO PAULO") e o
  // datalist nativo compara acento a acento — "São Paulo" não achava nada — e, com o campo vazio,
  // listava as 5.509 cidades em ordem alfabética (só aparecia A/B).
  carregarCidades().then(() => {
    if ($("s-cidade").value) $("s-cidade").dispatchEvent(new Event("input", { bubbles: true }));
  });
  ligarAutocompleteCidade("s-cidade", "s-cidade-sugestoes");
  let ultimaCidadeBuscada = null;
  $("s-cidade").addEventListener("input", () => {
    const match = encontrarCidade($("s-cidade").value);
    if (!match) {
      $("s-cidade-info").textContent = "";
      ultimaCidadeBuscada = null; // descarta busca de irradiação ainda em andamento
      return;
    }
    const infoBase = `Lat ${match.lat.toFixed(2)}° · Long ${match.lng.toFixed(2)}° · Inclinação ideal sugerida: ${Math.abs(match.lat).toFixed(0)}°`;
    $("s-cidade-info").textContent = infoBase;
    const chave = `${match.municipio}|${match.uf}`;
    if (chave === ultimaCidadeBuscada) return;
    ultimaCidadeBuscada = chave;
    buscarIrradiacaoAutomatica(match, infoBase);
  });

  $("s-simultaneidade").addEventListener("input", () => {
    $("s-simultaneidade-out").textContent = pct($("s-simultaneidade").value);
    computeSolar();
  });

  async function buscarIrradiacaoAutomatica(match, infoBase) {
    $("s-cidade-info").textContent = `${infoBase} · Buscando irradiação (NASA POWER)...`;
    // Resposta de uma cidade escolhida antes (que chegou atrasada) não pode sobrescrever a atual.
    const chave = `${match.municipio}|${match.uf}`;
    const atual = () => chave === ultimaCidadeBuscada;
    try {
      const res = await fetch(`/interno/api/irradiacao?lat=${match.lat}&lng=${match.lng}`);
      if (!res.ok) throw new Error("falha na busca");
      const { mensal } = await res.json();
      if (!atual()) return;
      if (!Array.isArray(mensal) || mensal.length !== 12 || mensal.some((v) => typeof v !== "number")) throw new Error("resposta inválida");
      irradiacaoPorMesCalendario = mensal;
      atualizarLabelsMeses();
      computeSolar();
      $("s-cidade-info").textContent = `${infoBase} · Irradiação preenchida automaticamente (NASA POWER) — pode ajustar manualmente.`;
    } catch {
      if (!atual()) return;
      $("s-cidade-info").textContent = `${infoBase} · Não foi possível buscar a irradiação automaticamente — confira/ajuste manualmente abaixo.`;
    }
  }

  // Precisa ser registrado ANTES do listener genérico abaixo (mesmo motivo do ligarSomaTusdTe
  // no BESS/Migração): se a potência escolhida fosse recalculada DEPOIS do computeSolar() já ter
  // rodado neste mesmo evento, a tela ficaria um clique atrasada.
  const atualizarPotenciaPorQuantidade = () => {
    const qtd = Number($("s-modulo-qtd").value) || 0;
    if (qtd <= 0) return; // campo vazio/zero: não mexe na potência escolhida, comportamento normal
    const moduloWp = Number($("s-modulo-wp").value) || 0;
    $("s-potencia-escolhida").value = ((moduloWp * qtd) / 1000).toFixed(2);
  };
  $("s-modulo-wp").addEventListener("input", atualizarPotenciaPorQuantidade);
  $("s-modulo-qtd").addEventListener("input", atualizarPotenciaPorQuantidade);

  document.querySelectorAll("#painel-solar input, #painel-solar select").forEach((el) => {
    el.addEventListener("input", computeSolar);
  });

  $("s-export-pdf").addEventListener("click", () => exportarERegistrar(exportarPdfSolar, () => ultimoResultadoSolar, "solar", "painel-solar", "s-cliente", "s-salvar-status"));
  $("s-salvar").addEventListener("click", () => salvarSimulacao("solar", "painel-solar", "s-cliente", "s-salvar-status"));
  $("s-scan-conta-btn").addEventListener("click", escanearContaEnergia);

  computeSolar();
}

function arquivoParaDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// Redesenha num canvas limitado a maxDim (maior lado) e reexporta como JPEG. O limite não é
// mais sobre a Cloudflare (a chamada à OpenAI agora sai pela Vercel), mas a própria Vercel tem
// um teto RÍGIDO de 4,5MB por requisição pras Functions (não dá pra configurar/aumentar) — com
// até 3 imagens por conta, cada uma precisa ficar bem abaixo de ~1,3MB em base64 pra não estourar
// esse teto somadas. 1600px/0.85 é o equilíbrio entre nitidez de texto pequeno e esse limite.
function redimensionarImagem(img, maxDim = 1600, quality = 0.85) {
  const escala = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.naturalWidth * escala);
  canvas.height = Math.round(img.naturalHeight * escala);
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", quality).split(",")[1];
}

async function imagemArquivoParaBase64(file) {
  const dataUrl = await arquivoParaDataUrl(file);
  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = reject;
    el.src = dataUrl;
  });
  return redimensionarImagem(img);
}

// Descoberta ao testar contra uma conta real: aumentar a resolução da página inteira não
// ajudava a leitura da tabela de consumo, porque a própria OpenAI reduz a imagem internamente
// pra uma resolução fixa antes de processar (mesmo com detail:"high") — então uma tabela que
// ocupa só uma fatia da página (a "Histórico de consumo"/"Consumo kWh" das contas brasileiras
// fica tipicamente numa coluna à direita) acaba renderizada pequena demais nesse orçamento fixo
// de pixels, não importa a resolução original enviada. A saída é RECORTAR essa região e mandar
// como imagem separada em alta resolução, além da página inteira (pro resto dos campos:
// cliente, endereço, tarifas). É um recorte heurístico (não é garantido que toda conta tenha
// esse layout), mas é o padrão mais comum o bastante pra valer a pena por padrão.
async function paginaParaBase64(canvas) {
  const png = canvas.toDataURL("image/png").split(",")[1];
  if (png.length <= 0.9 * 1024 * 1024) return png;
  return canvas.toDataURL("image/jpeg", 0.92).split(",")[1];
}

function recortarCanvas(origem, xFrac, yFrac, wFrac, hFrac, escalaExtra = 1.8) {
  const sx = origem.width * xFrac;
  const sy = origem.height * yFrac;
  const sw = origem.width * wFrac;
  const sh = origem.height * hFrac;
  const recorte = document.createElement("canvas");
  recorte.width = sw * escalaExtra;
  recorte.height = sh * escalaExtra;
  recorte.getContext("2d").drawImage(origem, sx, sy, sw, sh, 0, 0, recorte.width, recorte.height);
  return recorte;
}

async function pdfArquivoParaImagensBase64(file, maxPaginas = 2) {
  const buffer = await file.arrayBuffer();
  const pdf = await window.pdfjsLib.getDocument({ data: buffer }).promise;
  const imagens = [];
  const totalPaginas = Math.min(pdf.numPages, maxPaginas);
  for (let i = 1; i <= totalPaginas; i++) {
    const page = await pdf.getPage(i);
    const viewportBase = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 1600 / Math.max(viewportBase.width, viewportBase.height) });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
    imagens.push(await paginaParaBase64(canvas));
    // Recorte em alta resolução do quadrante inferior-direito da página — não só a faixa
    // direita inteira (de cima a baixo): o topo dessa faixa geralmente é logo/QR/dados do
    // cliente, não a tabela de consumo, e incluir isso só dilui a resolução disponível pra
    // tabela em si. Margem generosa (38%-96% da altura) pra não cortar a tabela se o layout
    // variar um pouco de uma conta pra outra.
    imagens.push(await paginaParaBase64(recortarCanvas(canvas, 0.52, 0.38, 0.48, 0.58, 2.2)));
  }
  return imagens;
}

// Conta com tabela densa (B3 ou grupo A, painel Migração tarifária): primeira página inteira e em
// duas metades ampliadas, mais a segunda página. Quatro imagens é o limite da rota.
async function pdfContaDetalhadaBase64(file) {
  const pdf = await window.pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
  const renderizar = async (numero, ladoMaior) => {
    const page = await pdf.getPage(numero);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: ladoMaior / Math.max(base.width, base.height) });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
    return canvas;
  };
  const primeira = await renderizar(1, 2400);
  const partes = [recortarCanvas(primeira, 0, 0, 1, 1, 2 / 3), recortarCanvas(primeira, 0, 0, 1, 0.55, 0.85), recortarCanvas(primeira, 0, 0.45, 1, 0.55, 0.85)];
  if (pdf.numPages > 1) partes.push(await renderizar(2, 1600));
  const imagens = [];
  for (const canvas of partes) imagens.push(await paginaParaBase64(canvas));
  return imagens;
}

async function escanearContaEnergia() {
  const arquivo = $("s-scan-conta-arquivo").files?.[0];
  const status = $("s-scan-conta-status");
  if (!arquivo) {
    status.textContent = "Selecione uma imagem ou PDF da conta primeiro.";
    return;
  }
  status.textContent = "Lendo a conta (pode levar alguns segundos)...";
  try {
    const imagesBase64 = arquivo.type === "application/pdf" ? await pdfArquivoParaImagensBase64(arquivo) : [await imagemArquivoParaBase64(arquivo)];
    const res = await fetch("/interno/api/scan-conta", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ images: imagesBase64.map((base64) => ({ base64, mimeType: "image/jpeg" })) }),
    });
    const data = await res.json();
    if (!res.ok) {
      status.textContent = `Não foi possível ler a conta — ${data.error ?? "erro desconhecido"}.`;
      return;
    }

    const preenchidos = [];
    if (data.cliente && !$("s-cliente").value) {
      $("s-cliente").value = data.cliente;
      preenchidos.push("cliente");
    }
    if (data.cidade && !$("s-cidade").value) {
      $("s-cidade").value = data.uf ? `${data.cidade} - ${data.uf}` : data.cidade;
      $("s-cidade").dispatchEvent(new Event("input", { bubbles: true }));
      preenchidos.push("cidade");
    }
    if (data.tipo_rede && ["Monofásica", "Bifásica", "Trifásica"].includes(data.tipo_rede)) {
      $("s-rede").value = data.tipo_rede;
      preenchidos.push("tipo de rede");
    }

    const historico = Array.isArray(data.historico_consumo) ? data.historico_consumo.filter((h) => MESES.includes(h?.mes) && Number.isFinite(h?.kwh)) : [];
    if (historico.length) {
      // A grade é "mais recente primeiro". A conta normalmente imprime assim, mas se a leitura
      // vier em ordem cronológica (2º mês = 1º + 1), inverte para começar pelo mais recente.
      const idx = (h) => MESES.indexOf(h.mes);
      if (historico.length > 1 && (idx(historico[0]) + 1) % 12 === idx(historico[1])) historico.reverse();
      $("s-ordem-meses").value = "decrescente";
      $("s-mes-inicial").value = String(idx(historico[0]));
      atualizarLabelsMeses();
      historico.slice(0, 12).forEach((h, i) => {
        const el = $(`s-consumo-${i}`);
        if (el) el.value = h.kwh;
      });
      preenchidos.push(`${historico.length} meses de consumo`);
    }

    // Tarifas: a conta mostra o valor JÁ com imposto (é o que o cliente paga). Se a conta também
    // trouxer as alíquotas de ICMS/PIS-COFINS, dá pra "tirar o imposto" (mesma lógica inversa do
    // gross-up usado no lookup da ANEEL) e preencher também os campos "sem imposto"; sem as
    // alíquotas, só dá pra preencher o valor com imposto com segurança.
    if (Number.isFinite(data.icms_percent)) {
      $("s-icms").value = data.icms_percent;
      preenchidos.push("ICMS");
    }
    if (Number.isFinite(data.pis_cofins_percent)) {
      $("s-piscofins").value = data.pis_cofins_percent;
      preenchidos.push("PIS/COFINS");
    }
    const fatorGrossUp = (1 - (Number(data.icms_percent) || 0) / 100) * (1 - (Number(data.pis_cofins_percent) || 0) / 100);
    const temAliquotas = Number.isFinite(data.icms_percent) && Number.isFinite(data.pis_cofins_percent);
    if (Number.isFinite(data.te_com_imposto)) {
      $("s-te-com").value = data.te_com_imposto.toFixed(5);
      if (temAliquotas) $("s-te-sem").value = (data.te_com_imposto * fatorGrossUp).toFixed(5);
      preenchidos.push("TE");
    }
    if (Number.isFinite(data.tusd_com_imposto)) {
      $("s-tusd-com").value = data.tusd_com_imposto.toFixed(5);
      if (temAliquotas) $("s-tusd-sem").value = (data.tusd_com_imposto * fatorGrossUp).toFixed(5);
      preenchidos.push("TUSD");
    }
    if (Number.isFinite(data.iluminacao_publica)) {
      $("s-iluminacao").value = data.iluminacao_publica;
      preenchidos.push("iluminação pública");
    }

    if (!preenchidos.length) {
      status.textContent = "Não consegui identificar dados nessa imagem — confira se é uma foto legível da conta, ou preencha manualmente.";
      return;
    }
    status.innerHTML = `<span class="text-emerald-600 font-semibold">✓</span> Preenchido automaticamente: ${preenchidos.join(", ")}. <strong>Confira os valores antes de calcular.</strong>`;
    computeSolar();
  } catch {
    status.textContent = "Erro ao processar a imagem — tente novamente ou preencha manualmente.";
  }
}

function lerConsumoMensal() {
  return Array.from(document.querySelectorAll("[data-consumo-idx]"))
    .sort((a, b) => a.dataset.consumoIdx - b.dataset.consumoIdx)
    .map((el) => Number(el.value) || 0);
}
function lerIrradiacaoMensal() {
  return Array.from(document.querySelectorAll("[data-irr-idx]"))
    .sort((a, b) => a.dataset.irrIdx - b.dataset.irrIdx)
    .map((el) => Number(el.value) || 0);
}

let ultimoResultadoSolar = null;

function computeSolar() {
  const consumoMensal = lerConsumoMensal();
  if (consumoMensal.every((v) => v === 0)) {
    // Sem consumo preenchido não dá pra calcular nada — mas isso precisa ficar visível
    // pro usuário, em vez de simplesmente não atualizar a tela sem explicação (o que
    // parece a ferramenta ter travado quando na verdade só falta preencher o consumo).
    $("s-result-cards").innerHTML = `<div class="sm:col-span-2 lg:col-span-4 rounded-xl bg-amber-50 border border-amber-200 p-4 text-sm text-amber-800">
      ⚠ Preencha o consumo mensal (kWh) acima para calcular os resultados — todos os campos de "Consumo mensal" estão em 0.
    </div>`;
    return;
  }

  const rede = $("s-rede").value;
  const irradiacaoMensal = lerIrradiacaoMensal();
  const perdas = Number($("s-perdas").value) / 100;
  const perdasAdicionais = Number($("s-perdas-adicionais").value) / 100;
  const potenciaOverride = $("s-potencia-escolhida").value === "" ? null : Number($("s-potencia-escolhida").value);

  let dim = calcularDimensionamento({
    consumoMensal,
    rede,
    irradiacaoMensal,
    perdas,
    perdasAdicionais,
    potenciaEscolhidaKwp: potenciaOverride,
  });

  $("s-out-potencia-sugerida").textContent = `${num(dim.potenciaSugeridaKwp, 2)} kWp`;
  if (!$("s-potencia-escolhida").dataset.touched) {
    $("s-potencia-escolhida").placeholder = `Sugerida: ${num(dim.potenciaSugeridaKwp, 2)} kWp`;
  }

  const moduloParams = {
    moduloWp: Number($("s-modulo-wp").value) || 650,
    moduloAreaM2: Number($("s-modulo-area").value) || 3.055,
  };
  const tipoInstalacao = $("s-tipo-instalacao").value;
  const areaDisponivel = Number($("s-area-disponivel").value) || 0;
  const potenciaTravada = $("s-potencia-travada").value === "" ? null : Number($("s-potencia-travada").value);
  let limitadoPorArea = false;
  const potenciaDesejadaKwp = dim.potenciaEscolhidaKwp;

  // "Potência travada": o usuário já sabe o kWp real (projeto pronto, layout medido em
  // campo, etc.) e quer que TUDO — inclusive a checagem de área — use esse valor direto,
  // sem a sugestão por consumo nem o ajuste automático por área tentando decidir por ele.
  if (potenciaTravada != null) {
    dim = calcularDimensionamento({
      consumoMensal,
      rede,
      irradiacaoMensal,
      perdas,
      perdasAdicionais,
      potenciaEscolhidaKwp: potenciaTravada,
    });
  }

  let area = calcularAreaModulos(dim.potenciaEscolhidaKwp, moduloParams);

  if (areaDisponivel > 0) {
    const areaNecessariaEscolhida = tipoInstalacao === "solo" ? area.areaNecessariaSolo : area.areaNecessariaTelhado;
    const cabe = areaDisponivel >= areaNecessariaEscolhida;
    if (cabe) {
      $("s-area-comparacao").innerHTML = `<span class="text-emerald-600 font-semibold">✓ Cabe</span> — sobram ${num(areaDisponivel - areaNecessariaEscolhida, 0)} m² de folga.`;
    } else if (potenciaTravada != null) {
      // Potência travada não cabe na área informada — avisa, mas respeita a escolha do
      // usuário em vez de reduzir a potência automaticamente.
      $("s-area-comparacao").innerHTML =
        `<span class="text-red-600 font-semibold">✗ Não cabe</span> — faltam ${num(areaNecessariaEscolhida - areaDisponivel, 0)} m² (considerando ${tipoInstalacao}) para os ${num(potenciaTravada, 2)} kWp travados. ` +
        `<strong>Mantendo a potência travada mesmo assim — os cálculos abaixo usam ${num(potenciaTravada, 2)} kWp.</strong>`;
    } else {
      const possivel = calcularModulosQueCabem(areaDisponivel, tipoInstalacao, moduloParams);
      limitadoPorArea = true;
      // A área disponível não comporta a potência desejada — o dimensionamento e
      // toda a viabilidade financeira abaixo passam a usar a potência REAL que
      // cabe no local, não a que foi digitada em "Potência escolhida".
      dim = calcularDimensionamento({
        consumoMensal,
        rede,
        irradiacaoMensal,
        perdas,
        perdasAdicionais,
        potenciaEscolhidaKwp: possivel.potenciaMaximaKwp,
      });
      area = calcularAreaModulos(dim.potenciaEscolhidaKwp, moduloParams);
      $("s-area-comparacao").innerHTML =
        `<span class="text-red-600 font-semibold">✗ Não cabe</span> — faltam ${num(areaNecessariaEscolhida - areaDisponivel, 0)} m² (considerando ${tipoInstalacao}) para os ${num(potenciaDesejadaKwp, 2)} kWp desejados. ` +
        `Nessa área cabem aproximadamente <strong>${possivel.numeroModulos} módulos (${num(possivel.potenciaMaximaKwp, 2)} kWp)</strong> — ` +
        `<strong>os cálculos abaixo já foram recalculados usando essa potência real.</strong>`;
    }
  } else {
    $("s-area-comparacao").textContent = "";
  }
  $("s-out-num-modulos").textContent = `${area.numeroModulos}`;
  $("s-out-area-telhado").textContent = `${num(area.areaNecessariaTelhado, 0)} m²`;
  $("s-out-area-solo").textContent = `${num(area.areaNecessariaSolo, 0)} m²`;

  const capex = calcularCapex({
    valorKit: Number($("s-kit").value) || 0,
    lucroEquipamentoPercent: Number($("s-lucro-equip").value) / 100,
    materialInstalacaoAc: Number($("s-instal-ac").value) || 0,
    projetoArt: Number($("s-projeto-art").value) || 0,
    instalacao: Number($("s-instalacao").value) || 0,
    frete: Number($("s-frete").value) || 0,
    outros: Number($("s-outros").value) || 0,
    margemPercent: Number($("s-margem").value) / 100,
    impostoMaoDeObraPercent: Number($("s-imposto-mo").value) / 100,
  });

  const tarifas = {
    teSemImposto: Number($("s-te-sem").value) || 0,
    teComImposto: Number($("s-te-com").value) || 0,
    tusdSemImposto: Number($("s-tusd-sem").value) || 0,
    tusdComImposto: Number($("s-tusd-com").value) || 0,
    fioBRate: Number($("s-fiob").value) || 0,
    iluminacaoPublica: Number($("s-iluminacao").value) || 0,
    icmsPercent: Number($("s-icms").value) / 100,
    pisCofinsPercent: Number($("s-piscofins").value) / 100,
    simultaneidadePercent: Number($("s-simultaneidade").value) || 0.6,
  };

  const anoInicial = Number($("s-ano-inicial").value) || new Date().getFullYear();
  const conta = calcularContaMes1(dim, tarifas, anoInicial);
  const payback = calcularPayback(dim, tarifas, capex, anoInicial, {
    horizonteAnos: Number($("s-horizonte").value) || 25,
    taxaInflacaoEnergia: Number($("s-inflacao").value) / 100,
    tma: Number($("s-tma").value) / 100,
  });

  ultimoResultadoSolar = { dim, area, tipoInstalacao, limitadoPorArea, potenciaTravada, potenciaDesejadaKwp, capex, tarifas, conta, payback, anoInicial, consumoMensal, irradiacaoMensal };

  const potenciaLabel = potenciaTravada != null ? "Potência travada (manual)" : limitadoPorArea ? "Potência real (limitada pela área)" : "Potência escolhida";
  $("s-result-cards").innerHTML = `
    ${cardHtml(potenciaLabel, `${num(dim.potenciaEscolhidaKwp, 2)} kWp`)}
    ${cardHtml("Geração média mensal", `${num(dim.geracaoMedia, 0)} kWh`)}
    ${cardHtml("Autonomia do sistema", pct(dim.autonomiaPercent))}
    ${cardHtml("Valor final do sistema", brl(capex.valorFinalCliente))}
  `;

  $("s-conta-mes1").innerHTML = `
    ${linhaHtml("Consumo médio usado no cálculo", `${num(dim.consumoMedioMensal, 0)} kWh/mês`)}
    ${linhaHtml("Conta sem solar", brl2(conta.contaSemSolar))}
    ${linhaHtml("Conta com solar", brl2(conta.contaComSolar))}
    ${linhaHtml(`<span class="pl-3 text-xs">↳ Tarifa mínima (${num(dim.taxaDisp, 0)} kWh × TE+TUSD)</span>`, `<span class="text-xs">${brl2(conta.componentesComSolar.tarifaMinima)}</span>`)}
    ${linhaHtml(`<span class="pl-3 text-xs">↳ Fio B — ${num(conta.kwhInjetadoFioB, 0)} kWh injetados × ${pct(conta.fioBPercentAno)} do Fio B</span>`, `<span class="text-xs">${brl2(conta.componentesComSolar.fioB)}</span>`)}
    ${linhaHtml(`<span class="pl-3 text-xs">↳ ICMS s/ TUSD dos créditos</span>`, `<span class="text-xs">${brl2(conta.componentesComSolar.icmsSobreTusdCredito)}</span>`)}
    ${linhaHtml(`<span class="pl-3 text-xs">↳ Iluminação pública</span>`, `<span class="text-xs">${brl2(conta.componentesComSolar.iluminacaoPublica)}</span>`)}
    ${conta.componentesComSolar.custoNaoCompensado > 0 ? linhaHtml(`<span class="pl-3 text-xs">↳ Energia não compensada (${num(conta.consumoNaoCompensado, 0)} kWh a tarifa cheia)</span>`, `<span class="text-xs">${brl2(conta.componentesComSolar.custoNaoCompensado)}</span>`) : ""}
    ${linhaHtml("Desconto mensal", `${brl2(conta.descontoReais)} (${pct(conta.descontoPercent)})`)}
    ${linhaHtml("Economia anual (ano 1)", brl(conta.economiaAnual))}
  `;

  $("s-viabilidade").innerHTML = `
    ${linhaHtml("Investimento", brl(payback.investimento))}
    ${linhaHtml("Payback simples", `${num(payback.paybackSimples, 1)} anos`)}
    ${linhaHtml("Payback descontado", payback.anoPaybackDescontado ? `${payback.anoPaybackDescontado} anos` : "—")}
    ${linhaHtml("ROI", pct(payback.roi))}
    ${linhaHtml("TIR", payback.irr != null ? pct(payback.irr) : "—")}
    ${linhaHtml("VPL", brl(payback.vpl))}
  `;

  renderChartGeracao(dim.geracaoMensal);
  renderChartPayback(payback.linhas);
  renderTabelaSazonal(mesesRotacionados, irradiacaoMensal, dim.geracaoMensal, consumoMensal);
}

function calcularLinhasSazonais(meses, irradiacaoMensal, geracaoMensal, consumoMensal) {
  return meses.map((mes, i) => {
    const saldo = geracaoMensal[i] - consumoMensal[i];
    return { mes, irr: irradiacaoMensal[i], geracao: geracaoMensal[i], consumo: consumoMensal[i], saldo };
  });
}

function renderTabelaSazonal(meses, irradiacaoMensal, geracaoMensal, consumoMensal) {
  const linhas = calcularLinhasSazonais(meses, irradiacaoMensal, geracaoMensal, consumoMensal);
  const somaGeracao = linhas.reduce((a, l) => a + l.geracao, 0);
  const somaConsumo = linhas.reduce((a, l) => a + l.consumo, 0);
  const irrMedia = linhas.reduce((a, l) => a + l.irr, 0) / linhas.length;

  $("s-sazonal-tabela").innerHTML =
    linhas
      .map(
        (l) => `
      <tr class="border-b border-slate-100">
        <td class="py-1.5 pr-2 font-semibold text-maia-navy">${l.mes}</td>
        <td class="py-1.5 px-2 text-right text-slate-500">${num(l.irr, 4)}</td>
        <td class="py-1.5 px-2 text-right text-slate-500">${num(l.consumo, 0)}</td>
        <td class="py-1.5 px-2 text-right text-slate-500">${num(l.geracao, 0)}</td>
        <td class="py-1.5 pl-2 text-right font-semibold ${l.saldo >= 0 ? "text-emerald-600" : "text-amber-600"}">
          ${l.saldo >= 0 ? "+" : ""}${num(l.saldo, 0)} <span class="font-normal text-[10px]">(${l.saldo >= 0 ? "crédito" : "usa crédito"})</span>
        </td>
      </tr>`
      )
      .join("") +
    `<tr class="font-semibold text-maia-navy">
      <td class="py-2 pr-2">Total / Média</td>
      <td class="py-2 px-2 text-right">${num(irrMedia, 4)}</td>
      <td class="py-2 px-2 text-right">${num(somaConsumo, 0)}</td>
      <td class="py-2 px-2 text-right">${num(somaGeracao, 0)} <span class="font-normal text-[10px] text-slate-400">(${num(somaGeracao / 12, 0)}/mês)</span></td>
      <td class="py-2 pl-2 text-right">${num(somaGeracao - somaConsumo, 0)}</td>
    </tr>`;
}

function cardHtml(label, value) {
  return `<div class="rounded-xl bg-white border border-slate-200 p-4">
    <p class="text-[11px] font-semibold text-slate-400 uppercase tracking-wide">${label}</p>
    <p class="text-xl font-bold text-maia-navy mt-1">${value}</p>
  </div>`;
}
function linhaHtml(label, value) {
  return `<div class="flex justify-between border-b border-slate-100 pb-1.5"><dt class="text-slate-500">${label}</dt><dd class="font-semibold text-maia-navy">${value}</dd></div>`;
}

function renderChartGeracao(geracaoMensal) {
  const ctx = $("s-chart-geracao");
  if (chartGeracao) chartGeracao.destroy();
  chartGeracao = new Chart(ctx, {
    type: "bar",
    data: {
      labels: mesesRotacionados,
      datasets: [{ label: "Geração (kWh)", data: geracaoMensal, backgroundColor: "#1c75bc" }],
    },
    options: { responsive: true, plugins: { legend: { display: false } } },
  });
}

function renderChartPayback(linhas) {
  const ctx = $("s-chart-payback");
  if (chartPayback) chartPayback.destroy();
  chartPayback = new Chart(ctx, {
    type: "line",
    data: {
      labels: linhas.map((l) => `Ano ${l.anoRelativo}`),
      datasets: [
        { label: "Economia acumulada descontada", data: linhas.map((l) => l.economiaAcumuladaDescontada), borderColor: "#5fa746", tension: 0.2 },
        { label: "Investimento", data: linhas.map(() => ultimoResultadoSolar.payback.investimento), borderColor: "#f5a623", borderDash: [6, 4], pointRadius: 0 },
      ],
    },
    options: { responsive: true },
  });
}

async function exportarPdfSolar() {
  if (!ultimoResultadoSolar) return;
  const { dim, area, tipoInstalacao, limitadoPorArea, potenciaDesejadaKwp, capex, conta, payback, consumoMensal, irradiacaoMensal } = ultimoResultadoSolar;
  const cliente = $("s-cliente").value || "Cliente";
  const cidade = $("s-cidade").value || "";
  const rede = $("s-rede").value;

  const diagnostico = [
    `Consumo médio mensal atual: ${num(dim.consumoMedioMensal, 0)} kWh, em ligação ${rede.toLowerCase()}${cidade ? `, na cidade de ${cidade}` : ""}.`,
    `Sem geração própria, 100% da energia consumida é comprada da distribuidora à tarifa cheia (R$ ${num(conta.contaSemSolar / dim.consumoMedioMensal || 0, 3)}/kWh equivalente).`,
    `Taxa de disponibilidade (conta mínima): ${num(dim.taxaDisp, 0)} kWh/mês, cobrados independente da geração.`,
  ];

  const moduloWp = Number($("s-modulo-wp").value) || 0;
  const inversorKw = Number($("s-inversor-kw").value) || 0;
  const inversorQtd = Number($("s-inversor-qtd").value) || 0;
  const areaEscolhida = tipoInstalacao === "solo" ? area.areaNecessariaSolo : area.areaNecessariaTelhado;
  const escopo = [
    `Instalação de sistema fotovoltaico de ${num(dim.potenciaEscolhidaKwp, 2)} kWp, projetado para a irradiação solar local (${num(dim.irradiacaoMedia, 2)} kWh/m².dia em média).`,
    `Geração média estimada de ${num(dim.geracaoMedia, 0)} kWh/mês, cobrindo ${pct(dim.autonomiaPercent)} do consumo (autonomia do sistema).`,
    `${area.numeroModulos} módulos${moduloWp > 0 ? ` de ${num(moduloWp, 0)} Wp` : ""}, ocupando ${num(areaEscolhida, 0)} m² de área (instalação em ${tipoInstalacao}).`,
    inversorQtd > 0 ? `${inversorQtd} inversor${inversorQtd > 1 ? "es" : ""}${inversorKw > 0 ? ` de ${num(inversorKw, 1)} kW` : ""}.` : null,
    limitadoPorArea
      ? `Potência limitada pela área real disponível no local: o ideal seria ${num(potenciaDesejadaKwp, 2)} kWp, mas o espaço comporta ${num(dim.potenciaEscolhidaKwp, 2)} kWp — todos os valores desta proposta já refletem essa potência real.`
      : null,
    "Projeto elétrico, ART, instalação completa, materiais e homologação junto à distribuidora inclusos no valor do investimento.",
    "Compensação de créditos de energia conforme a Lei 14.300/2022 (Marco Legal da Geração Distribuída).",
  ].filter(Boolean);

  const tabelaFinanceira = [
    ["Consumo médio atual (mensal)", brl(dim.consumoMedioMensal) + " kWh"],
    ["Conta de energia sem o sistema (mensal)", brl2(conta.contaSemSolar)],
    ["Conta de energia com o sistema (mensal)", brl2(conta.contaComSolar)],
    ["Economia mensal estimada", `${brl2(conta.descontoReais)} (${pct(conta.descontoPercent)} de redução)`],
    ["Economia anual acumulada (ano 1)", brl(conta.economiaAnual)],
    ["Tempo de retorno (payback simples)", `${num(payback.paybackSimples, 1)} anos`],
  ];

  const linhasSazonais = calcularLinhasSazonais(mesesRotacionados, irradiacaoMensal, dim.geracaoMensal, consumoMensal);
  const tabelaSazonalPdf = linhasSazonais.map((l) => [
    l.mes,
    num(l.irr, 4),
    `${num(l.consumo, 0)} kWh`,
    `${num(l.geracao, 0)} kWh`,
    `${l.saldo >= 0 ? "+" : ""}${num(l.saldo, 0)} kWh (${l.saldo >= 0 ? "crédito" : "usa crédito"})`,
  ]);

  await gerarPropostaPdf({
    subtitulo: "Projeto de Energia Solar Fotovoltaica",
    codigoProposta: $("s-proposta-codigo").value || "—",
    cliente,
    responsavelNome: $("s-responsavel-nome").value,
    responsavelCargo: $("s-responsavel-cargo").value,
    email: $("s-email").value,
    resumoExecutivo: `Esta proposta apresenta a solução de geração de energia solar fotovoltaica para as instalações de ${cliente}. Nosso objetivo é reduzir os custos com energia elétrica em até ${pct(conta.descontoPercent)}, gerando energia limpa e previsível pelos próximos 25 anos.`,
    diagnostico,
    escopo,
    tabelaFinanceira,
    graficoCanvas: $("s-chart-payback"),
    graficoSecundario: $("s-chart-geracao"),
    tabelaSecundaria: {
      titulo: "Comportamento sazonal da geração — a irradiação varia ao longo do ano, então a geração mensal não é fixa; o saldo é compensado pelo sistema de créditos da Lei 14.300:",
      head: ["Mês", "Irradiação (kWh/m².dia)", "Consumo", "Geração estimada", "Saldo do mês"],
      body: tabelaSazonalPdf,
    },
    investimentoTotal: capex.valorFinalCliente,
    formaPagamento: $("s-forma-pagamento").value,
    prazoExecucaoDias: $("s-prazo-execucao").value || "—",
    validadeDias: $("s-validade-proposta").value || "—",
    observacoes: $("s-observacoes").value,
    cronograma: [
      "Etapa 1: engenharia de detalhamento, compra de materiais e solicitação de acesso à distribuidora.",
      "Etapa 2: instalação física dos módulos, inversor e estrutura de fixação.",
      "Etapa 3: comissionamento, testes, troca do relógio de energia e vistoria da distribuidora.",
      "Etapa 4: sistema em operação e monitoramento de geração.",
    ],
    notaRodape:
      "Estimativas de geração baseadas em índices de irradiação da região (CRESESB/NASA) e no consumo informado pelo cliente; a geração real varia mês a mês por fatores meteorológicos. ROI, TIR e VPL consideram um horizonte de 25 anos, reajuste de energia e TMA informados na simulação. Não substitui análise técnica de campo.",
    fileName: `proposta-solar-${(cliente || "cliente").replace(/\s+/g, "-").toLowerCase()}.pdf`,
  });
}

// ============================================================
// GRUPO A — BESS / EFICIÊNCIA
// ============================================================
const jaNoMercadoLivre = () => $("b-ja-ml").checked;

// Cliente que já está no Mercado Livre: a TE é a do contrato dele (não a homologada da ANEEL) e
// a distribuidora segue cobrando TUSD e demanda — então o total de cada posto é TUSD + TE do
// contrato, e o motor de cálculo não precisa de nenhum caso especial.
function aplicarTeMlAtual() {
  if (!jaNoMercadoLivre()) return;
  const te = Number($("b-te-ml-atual").value) || 0;
  if (te <= 0) return;
  ["ponta", "fora-ponta"].forEach((posto) => {
    $(`b-tarifa-${posto}-te`).value = te.toFixed(4);
    $(`b-tarifa-${posto}`).value = ((Number($(`b-tarifa-${posto}-tusd`).value) || 0) + te).toFixed(4);
  });
}
// ---------- Usina solar dimensionada dentro do BESS (mesmo motor do módulo Solar) ----------
const IRRADIACAO_REFERENCIA = [4.7, 5.25, 4.82, 4.7, 4.21, 4.13, 4.15, 4.99, 4.46, 4.6, 4.66, 5.01]; // São Paulo, JAN..DEZ
let usinaBess = null; // último dimensionamento; null = geração digitada à mão
let autoconsumoBess = null; // estimativa pela memória de massa
let statusIrradiacaoBess = null; // null | "buscando" | "erro"

// Simulações salvas antes do dimensionamento da usina dentro do BESS: geração digitada à mão.
function usinaBessPadrao() {
  return {
    "b-solar-dimensionar": false, "b-solar-irr-origem": "", "b-solar-cidade": "", "b-solar-potencia": "", "b-solar-area-disponivel": "",
    "b-solar-perdas": "23", "b-solar-perdas-adic": "0", "b-solar-cobertura": "100", "b-solar-modulo-area": "3.055", "b-solar-tipo-instalacao": "telhado",
    "b-solar-kit": "0", "b-solar-lucro-equip": "0", "b-solar-margem": "37", "b-solar-instal-ac": "0", "b-solar-projeto-art": "0",
    "b-solar-instalacao": "0", "b-solar-frete": "0", "b-solar-outros": "0", "b-solar-imposto-mo": "6",
    "b-solar-auto": false, "b-solar-aprov-memoria": "", "b-solar-aprov-direto": "", "b-solar-aprov-kwp": "", "b-solar-ideal": "", "b-solar-meta": "95", "b-solar-rswp": "",
    ...Object.fromEntries(IRRADIACAO_REFERENCIA.map((v, i) => [`b-solar-irr-${i}`, String(v)])),
  };
}

const irradiacaoUsinaBess = () => MESES.map((_, i) => Number($(`b-solar-irr-${i}`).value) || 0);
const cidadeUsinaBess = () => {
  const c = encontrarCidade($("b-solar-cidade").value);
  return c ? { ...c, chave: `${c.municipio} - ${c.uf}` } : null;
};

async function buscarIrradiacaoUsinaBess() {
  statusIrradiacaoBess = null;
  const cidade = cidadeUsinaBess();
  // irradiação já é desta cidade (pode ter ajuste manual): não busca de novo
  if (!cidade || $("b-solar-irr-origem").value === cidade.chave) return computeBess();
  statusIrradiacaoBess = "buscando";
  computeBess();
  const aindaAtual = () => cidadeUsinaBess()?.chave === cidade.chave;
  try {
    const res = await fetch(`/interno/api/irradiacao?lat=${cidade.lat}&lng=${cidade.lng}`);
    if (!res.ok) throw new Error("falha na busca");
    const { mensal } = await res.json();
    if (!aindaAtual()) return;
    if (!Array.isArray(mensal) || mensal.length !== 12 || mensal.some((v) => typeof v !== "number")) throw new Error("resposta inválida");
    mensal.forEach((v, i) => ($(`b-solar-irr-${i}`).value = v));
    $("b-solar-irr-origem").value = cidade.chave;
    statusIrradiacaoBess = null;
  } catch {
    if (!aindaAtual()) return;
    statusIrradiacaoBess = "erro";
  }
  computeBess();
}

// Trocar o modo recalcula o tamanho. O que estava fixado fica guardado pra desfazer em um clique.
let potenciaAntesDaTroca = null; // { potencia, quantidade }
function recalcularPotenciaPorTrocaDeModo() {
  const potencia = $("b-solar-potencia").value;
  const quantidade = $("b-solar-modulo-qtd").value;
  if (restaurandoSimulacao || !$("b-solar-dimensionar").checked || (potencia === "" && quantidade === "")) return;
  potenciaAntesDaTroca = { potencia, quantidade };
  $("b-solar-potencia").value = "";
  $("b-solar-modulo-qtd").value = "";
}

function mostrarPotenciaTrocada() {
  const aviso = $("b-solar-potencia-trocada");
  // some assim que a potência volta a ser fixada (ou se não houve troca)
  if ($("b-solar-potencia").value !== "") potenciaAntesDaTroca = null;
  aviso.classList.toggle("hidden", !potenciaAntesDaTroca);
  if (!potenciaAntesDaTroca) return;
  const antes = potenciaAntesDaTroca.potencia !== "" ? `${num(Number(potenciaAntesDaTroca.potencia), 1)} kWp` : `${num(Number(potenciaAntesDaTroca.quantidade), 0)} módulos`;
  aviso.querySelector("span").textContent = `Recalculada para este modo (antes: ${antes}).${Number($("b-solar-investimento").value) > 0 ? " Confira o investimento solar, que não muda junto." : ""}`;
  aviso.querySelector("button").textContent = `Manter ${antes}`;
}

// Precisa rodar ANTES do listener genérico do painel (cria campos e preenche potência por quantidade).
function initUsinaBess() {
  MESES.forEach((mes, i) => {
    $("b-solar-irr-grid").insertAdjacentHTML(
      "beforeend",
      `<div><label class="block text-[10px] text-slate-400">${mes}</label><input id="b-solar-irr-${i}" type="number" step="0.01" value="${IRRADIACAO_REFERENCIA[i]}" class="w-full rounded border border-slate-300 px-1.5 py-1 text-xs" /></div>`
    );
  });
  carregarCidades().then(() => computeBess());
  ligarAutocompleteCidade("b-solar-cidade", "b-solar-cidade-sugestoes");
  // espera a base de cidades: texto digitado antes dela carregar também precisa buscar
  $("b-solar-cidade").addEventListener("input", () => {
    statusIrradiacaoBess = null;
    if (!restaurandoSimulacao) carregarCidades().then(buscarIrradiacaoUsinaBess); // reabrir salva não busca
  });

  const porQuantidade = (e) => {
    const qtd = Number($("b-solar-modulo-qtd").value) || 0;
    const kwp = ((Number($("b-solar-modulo-wp").value) || 0) * qtd) / 1000;
    if (qtd <= 0) {
      if (e.target.id === "b-solar-modulo-qtd") $("b-solar-potencia").value = ""; // volta pra sugerida
      return;
    }
    $("b-solar-potencia").value = Number(kwp.toFixed(3));
    // modo manual: geração = potência × geração específica (dimensionando, o computeBess recalcula)
    $("b-solar-geracao").value = Math.round(kwp * (Number($("b-solar-geracao-especifica").value) || 0));
  };
  ["b-solar-modulo-wp", "b-solar-modulo-qtd", "b-solar-geracao-especifica"].forEach((id) => $(id).addEventListener("input", porQuantidade));

  $("b-solar-mm-abrir").addEventListener("click", () => $("b-mm-arquivo").click());
  $("b-solar-potencia-trocada").querySelector("button").addEventListener("click", () => {
    if (!potenciaAntesDaTroca) return;
    $("b-solar-potencia").value = potenciaAntesDaTroca.potencia;
    $("b-solar-modulo-qtd").value = potenciaAntesDaTroca.quantidade;
    computeBess();
  });
  // botão do aviso "Não cabe": fixa a potência no máximo que a área comporta
  $("b-solar-area-msg").addEventListener("click", (e) => {
    const botao = e.target.closest("button[data-cabe-kwp]");
    if (!botao) return;
    const kwp = Number(botao.dataset.cabeKwp);
    $("b-solar-modulo-qtd").value = "";
    $("b-solar-potencia").value = Number(kwp.toFixed(3));
    const rswp = Number($("b-solar-rswp").value) || 0;
    if (rswp > 0 && !$("b-solar-investimento").readOnly) $("b-solar-investimento").value = Math.round(kwp * 1000 * rswp);
    computeBess();
  });
  $("b-solar-potencia-limpar").addEventListener("click", () => {
    $("b-solar-potencia").value = "";
    $("b-solar-modulo-qtd").value = "";
    computeBess();
  });
  $("b-solar-tamanhos").addEventListener("click", (e) => {
    const botao = e.target.closest("button[data-kwp]");
    if (!botao) return;
    const kwp = Number(botao.dataset.kwp);
    $("b-solar-modulo-qtd").value = "";
    $("b-solar-potencia").value = kwp;
    const rswp = Number($("b-solar-rswp").value) || 0;
    if (rswp > 0 && !$("b-solar-investimento").readOnly) $("b-solar-investimento").value = Math.round(kwp * 1000 * rswp);
    computeBess();
  });
}

// Fração da geração solar que conta na economia. Calculada pela curva de carga quando marcado; sem o
// arquivo carregado (simulação reaberta) vale o último cálculo salvo.
// Grid Zero: consumo na hora + o que o BESS guarda. Simultaneidade: só o consumo na hora (o resto
// vai pra rede).
const campoAproveitamento = () => ($("b-solar-modo").value === "zero-grid" ? "b-solar-aprov-memoria" : "b-solar-aprov-direto");
const usaAproveitamentoCalculado = () => $("b-solar-auto").checked && $(campoAproveitamento()).value !== "";
function fracaoSolarContada() {
  if (usaAproveitamentoCalculado()) return Number($(campoAproveitamento()).value) / 100;
  if ($("b-solar-modo").value === "zero-grid") return 1;
  const v = $("b-solar-simultaneidade").value;
  return v === "" ? 0.6 : Number(v) / 100;
}

function precoUsinaBess() {
  const v = (id) => Number($(id).value) || 0;
  const custos = {
    valorKit: v("b-solar-kit"),
    materialInstalacaoAc: v("b-solar-instal-ac"),
    projetoArt: v("b-solar-projeto-art"),
    instalacao: v("b-solar-instalacao"),
    frete: v("b-solar-frete"),
    outros: v("b-solar-outros"),
  };
  const temCusto = $("b-usar-solar").checked && Object.values(custos).some((x) => x > 0);
  const campo = $("b-solar-investimento");
  campo.readOnly = temCusto;
  campo.classList.toggle("bg-slate-50", temCusto);
  if (!temCusto) return null;
  const capex = calcularCapex({
    ...custos,
    lucroEquipamentoPercent: v("b-solar-lucro-equip") / 100,
    margemPercent: v("b-solar-margem") / 100,
    impostoMaoDeObraPercent: v("b-solar-imposto-mo") / 100,
  });
  campo.value = capex.valorFinalCliente.toFixed(2);
  return capex.valorFinalCliente;
}

function atualizarUsinaBess() {
  const usar = $("b-usar-solar").checked;
  const dimensionar = $("b-solar-dimensionar").checked;
  $("b-solar-atalho").classList.toggle("hidden", !usar);
  document.querySelectorAll('[data-usina="dim"]').forEach((el) => el.classList.toggle("hidden", !dimensionar));
  document.querySelectorAll('[data-usina="manual"]').forEach((el) => el.classList.toggle("hidden", dimensionar));
  $("b-solar-geracao").readOnly = dimensionar;
  $("b-solar-geracao").classList.toggle("bg-slate-50", dimensionar);
  $("b-solar-ideal-wrap").classList.toggle("hidden", !(usar && dimensionar && memoria));
  usinaBess = null;
  baseUsinaBess = null;
  autoconsumoBess = null;
  const preco = precoUsinaBess();
  if (!usar) return;

  $("b-solar-aviso-ml").classList.toggle("hidden", !(jaNoMercadoLivre() || $("b-usar-ml").checked));
  const considerarBess = $("b-considerar-bess").checked;
  const rte = Number($("b-rte").value) / 100 || 0.9;

  if (dimensionar) dimensionarUsinaBess(considerarBess, rte);

  const kwp = usinaBess?.dim.potenciaEscolhidaKwp;
  $("b-solar-capex-out").textContent = preco
    ? `Preço da usina: ${brl2(preco)}${kwp > 0 ? ` (${brl2(preco / (kwp * 1000))}/Wp)` : ""} — já preenche "Investimento Solar".`
    : 'Sem custos preenchidos aqui: digite o preço direto em "Investimento Solar".';

  mostrarPotenciaTrocada();
  atualizarAproveitamentoBess(considerarBess, rte);
}

function atualizarAproveitamentoBess(considerarBess, rte) {
  const geracao = Number($("b-solar-geracao").value) || 0;
  const gridZero = $("b-solar-modo").value === "zero-grid";
  const texto = $("b-solar-autoconsumo");
  texto.className = "text-[11px] text-slate-500 mt-2";
  texto.textContent = "";
  $("b-solar-mm-abrir").classList.toggle("hidden", !!memoria);
  if (memoria && geracao > 0) {
    const p = parametrosMemoria();
    const { energiaPontaDia } = resumirMemoria(memoria.intervalos, p);
    autoconsumoBess = estimarAutoconsumo(memoria.intervalos, energiaPontaDia, {
      ...p,
      rte,
      comBess: considerarBess,
      potenciaBessKw: dimensionarBessAtual().potenciaRecomendadaKw,
      geracaoMensalKwh: usinaBess ? usinaBess.dim.geracaoMensal : MESES.map(() => geracao),
    });
    if (autoconsumoBess) {
      $("b-solar-aprov-memoria").value = (autoconsumoBess.aproveitado * 100).toFixed(1);
      $("b-solar-aprov-direto").value = (autoconsumoBess.direto * 100).toFixed(1);
      $("b-solar-aprov-kwp").value = usinaBess ? usinaBess.dim.potenciaEscolhidaKwp.toFixed(1) : "";
    }
  }
  const automatico = usaAproveitamentoCalculado();
  const campo = $("b-solar-simultaneidade");
  campo.readOnly = automatico;
  campo.classList.toggle("bg-slate-50", automatico);
  if (automatico && !gridZero) campo.value = $("b-solar-aprov-direto").value;
  if (!(geracao > 0)) return;
  const contado = fracaoSolarContada();

  if (!autoconsumoBess) {
    const semBase = gridZero && !automatico;
    texto.className = `text-[11px] mt-2 ${automatico || semBase ? "text-amber-700" : "text-slate-500"}`;
    const kwpDoCalculo = Number($("b-solar-aprov-kwp").value) || 0;
    const kwpAtual = usinaBess?.dim.potenciaEscolhidaKwp || 0;
    const outroTamanho = kwpDoCalculo > 0 && kwpAtual > 0 && Math.abs(kwpAtual - kwpDoCalculo) > 1;
    texto.textContent = automatico
      ? `⚠ Memória de massa não carregada nesta sessão: usando o último cálculo (${pct(contado)})${outroTamanho ? `, que foi feito para ${num(kwpDoCalculo, 1)} kWp e não vale para os ${num(kwpAtual, 1)} kWp atuais` : ""}. Carregue o arquivo de novo para recalcular.`
      : `⚠ Memória de massa não carregada: sem ela o tamanho da usina não muda entre Grid Zero e simultaneidade, nem há tamanho ideal. O arquivo não fica salvo: carregue de novo depois de atualizar a página ou abrir uma simulação.${semBase ? " Por enquanto o Grid Zero está contando 100% da geração." : ""}`;
    if (!automatico) texto.className = "text-[11px] mt-2 text-amber-700";
    return;
  }
  const calculado = gridZero ? autoconsumoBess.aproveitado : autoconsumoBess.direto;
  const otimista = contado - calculado > 0.05;
  const noMercadoLivre = jaNoMercadoLivre() || $("b-usar-ml").checked;
  texto.className = `text-[11px] mt-2 ${otimista ? "text-amber-700" : "text-emerald-600"}`;
  texto.textContent =
    `${otimista ? "⚠" : "✓"} Pela memória de massa, ${pct(autoconsumoBess.direto)} da geração seria consumida na hora` +
    (gridZero
      ? (considerarBess ? ` e ${pct(autoconsumoBess.aproveitado)} contando a carga do BESS (o sol faz ${pct(autoconsumoBess.recargaPeloSol)} da recarga dele)` : "") +
        `; seriam cortados cerca de ${num(geracao * (1 - autoconsumoBess.aproveitado), 0)} kWh/mês.`
      : `; cerca de ${num(geracao * (1 - autoconsumoBess.direto), 0)} kWh/mês vão pra rede ${noMercadoLivre ? "sem virar crédito" : "(crédito não valorado nesta simulação)"}` +
        (considerarBess ? `, e o BESS carrega pela rede. No Grid Zero, guardando o excedente nele, o aproveitamento seria ${pct(autoconsumoBess.aproveitado)}.` : ".")) +
    ` A simulação está contando ${pct(contado)}. Estimativa com dia solar médio.`;
}

// Tamanhos de usina pela curva de carga. O aproveitamento cai conforme a usina cresce, então a maior
// usina que atinge cada meta sai por bisseção. Guardado em cache: varre o ano inteiro a cada passo.
const cacheTamanhos = new Map(); // um por modo (a comparação avalia os dois)
function tamanhosPelaMemoria(base, { considerarBess, gridZero, rte, meta, moduloWp, sugerida }) {
  const p = parametrosMemoria();
  const potenciaBessKw = considerarBess ? dimensionarBessAtual().potenciaRecomendadaKw : 0;
  const chave = JSON.stringify([memoria.intervalos.length, memoria.intervalos[0].t, p, rte, considerarBess, gridZero, potenciaBessKw, meta, moduloWp, base.irradiacaoMensal, base.perdas, base.perdasAdicionais]);
  const guardado = cacheTamanhos.get(gridZero);
  if (guardado?.chave === chave && guardado.memoria === memoria) return guardado.linhas;
  const resumo = resumirMemoria(memoria.intervalos, p);
  const avaliar = (kwp) => {
    const dim = calcularDimensionamento({ ...base, potenciaEscolhidaKwp: kwp });
    const a = estimarAutoconsumo(memoria.intervalos, resumo.energiaPontaDia, { ...p, rte, comBess: considerarBess, potenciaBessKw, geracaoMensalKwh: dim.geracaoMensal });
    return a && { kwp, geracao: dim.geracaoMedia, ...a, contado: gridZero ? a.aproveitado : a.direto };
  };
  const teto = Math.max(sugerida * 2, resumo.picoForaPontaKw * 4, 10);
  const metas = [...new Set([99, meta, 90, 80])].filter((m) => m > 0 && m <= 100).sort((a, b) => b - a);
  // maior (ou menor) potência em que a condição ainda vale, arredondada pra módulos inteiros
  const procurar = (vale) => {
    let menor = 0;
    let maior = teto;
    for (let i = 0; i < 18; i++) {
      const meio = (menor + maior) / 2;
      const r = avaliar(meio);
      if (r && vale(r)) menor = meio;
      else maior = meio;
    }
    return menor;
  };
  const emModulos = (kwp) => Number(((Math.floor((kwp * 1000) / moduloWp) * moduloWp) / 1000).toFixed(3));
  const linhas = metas.flatMap((m) => {
    const kwp = emModulos(procurar((r) => r.contado >= m / 100));
    const r = kwp > 0 ? avaliar(kwp) : null;
    return r ? [{ ...r, meta: m }] : [];
  });
  // com BESS: a menor usina em que o sol já faz quase toda a recarga dele
  if (gridZero && considerarBess && avaliar(teto)?.recargaPeloSol >= 0.9) {
    const r = avaliar(emModulos(procurar((x) => x.recargaPeloSol < 0.9) + moduloWp / 1000));
    if (r) linhas.push({ ...r, meta: null });
  }
  linhas.sort((a, b) => a.kwp - b.kwp);
  cacheTamanhos.set(gridZero, { chave, memoria, linhas, avaliar });
  return linhas;
}

function mostrarTamanhosBess(linhas, meta, potenciaAtual, considerarBess) {
  const gridZero = $("b-solar-modo").value === "zero-grid";
  const bessNoSol = gridZero && considerarBess;
  const usarML = $("b-usar-ml").checked && !jaNoMercadoLivre();
  const precoKwh = usarML ? (Number($("b-tarifa-ml").value) || 0) + (Number($("b-tarifa-tusd").value) || 0) : ajustesTarifaBess().tarifaForaPonta;
  const rswp = Number($("b-solar-rswp").value) || 0;
  const th = (t) => `<th class="text-left font-semibold px-2 py-1">${t}</th>`;
  const td = (t) => `<td class="px-2 py-1">${t}</td>`;
  const cabecalho = [
    "Aproveitamento",
    "Usina (kWp)",
    "Geração (kWh/mês)",
    "Consumido na hora (kWh/mês)",
    ...(bessNoSol ? ["Carga do BESS pelo sol (kWh/mês)"] : []),
    gridZero ? "Cortado (kWh/mês)" : "Vai pra rede (kWh/mês)",
    "Economia solar (R$/mês)",
    ...(rswp > 0 ? ["Payback (anos)"] : []),
    "",
  ];
  const corpo = linhas.map((l) => {
    const economia = l.geracao * l.contado * precoKwh;
    const ideal = l.meta === meta;
    const rotulo = l.atual ? `${pct(l.contado)} — tamanho atual` : l.meta == null ? `${pct(l.contado)} — sol faz 90% da recarga` : `${pct(l.contado)}${ideal ? (gridZero ? " — ideal" : " — meta") : ""}`;
    const celulas = [
      rotulo,
      num(l.kwp, 1),
      num(l.geracao, 0),
      num(l.geracao * l.direto, 0),
      ...(bessNoSol ? [`${num(l.geracao * (l.aproveitado - l.direto), 0)} <span class="text-slate-400">(${pct(l.recargaPeloSol)} da recarga)</span>`] : []),
      num(l.geracao * (1 - l.contado), 0),
      brl(economia),
      ...(rswp > 0 ? [economia > 0 ? num((l.kwp * 1000 * rswp) / (economia * 12), 1) : "—"] : []),
      Math.abs(l.kwp - potenciaAtual) < 0.05 ? '<span class="text-emerald-600">em uso</span>' : `<button type="button" data-kwp="${l.kwp}" class="font-semibold text-maia-blue-dark">Usar</button>`,
    ];
    return `<tr class="border-t border-slate-100 ${ideal ? "bg-emerald-50 font-semibold" : l.atual ? "bg-amber-50" : ""}">${celulas.map(td).join("")}</tr>`;
  });
  $("b-solar-tamanhos").innerHTML = linhas.length
    ? `<table class="w-full text-xs"><thead class="text-slate-500"><tr>${cabecalho.map(th).join("")}</tr></thead><tbody>${corpo.join("")}</tbody></table>`
    : '<p class="text-[11px] text-slate-500">Não foi possível calcular um tamanho com esse aproveitamento.</p>';
}

function dimensionarUsinaBess(considerarBess, rte) {
  const v = (id) => Number($(id).value) || 0;
  const origem = $("b-solar-irr-origem").value;
  $("b-solar-cidade-info").textContent =
    statusIrradiacaoBess === "buscando"
      ? "Buscando irradiação (NASA POWER)..."
      : statusIrradiacaoBess === "erro"
        ? "Não foi possível buscar a irradiação — confira/ajuste os valores abaixo."
        : origem
          ? `Irradiação de ${origem} (NASA POWER) — pode ajustar.`
          : "⚠ Sem cidade: usando a irradiação de referência de São Paulo.";

  const recargaKwh = considerarBess ? v("b-energia-ponta") / rte : 0;
  const alvoKwh = (v("b-energia-fora-ponta") + recargaKwh) * (v("b-solar-cobertura") / 100);
  const irradiacaoMensal = irradiacaoUsinaBess();
  const base = {
    consumoMensal: [alvoKwh],
    taxaDispKwh: 0,
    irradiacaoMensal,
    perdas: v("b-solar-perdas") / 100,
    perdasAdicionais: v("b-solar-perdas-adic") / 100,
  };
  const sugerida = calcularDimensionamento({ ...base, potenciaEscolhidaKwp: null }).potenciaSugeridaKwp;
  if (!Number.isFinite(sugerida)) return;
  const digitada = $("b-solar-potencia").value === "" ? null : v("b-solar-potencia");
  const moduloParams = { moduloWp: v("b-solar-modulo-wp") || 650, moduloAreaM2: v("b-solar-modulo-area") || 3.055 };
  const tipo = $("b-solar-tipo-instalacao").value;
  const areaDisponivel = v("b-solar-area-disponivel");
  const areaDe = (a) => (tipo === "solo" ? a.areaNecessariaSolo : a.areaNecessariaTelhado);

  // Com a curva de carga: tamanho ideal (maior usina que atinge o aproveitamento mínimo). O valor
  // fica salvo, pra simulação reaberta sem o arquivo continuar igual.
  const meta = v("b-solar-meta") || 95;
  const gridZero = $("b-solar-modo").value === "zero-grid";
  let tamanhos = null;
  baseUsinaBess = { base, opcoes: { considerarBess, rte, meta, moduloWp: moduloParams.moduloWp, sugerida } };
  if (memoria) {
    tamanhos = tamanhosPelaMemoria(base, { considerarBess, gridZero, rte, meta, moduloWp: moduloParams.moduloWp, sugerida });
    // o ideal guardado é o do Grid Zero (é o único modo que o aplica sozinho)
    if (gridZero) $("b-solar-ideal").value = tamanhos.find((t) => t.meta === meta)?.kwp ?? "";
  }
  const ideal = $("b-solar-auto").checked && gridZero ? v("b-solar-ideal") || null : null;

  // A potência digitada é respeitada (só avisa se não couber); a calculada é limitada pela área.
  let potencia = digitada ?? ideal ?? sugerida;
  let mensagem = "";
  if (areaDisponivel > 0) {
    const necessaria = areaDe(calcularAreaModulos(potencia, moduloParams));
    if (areaDisponivel >= necessaria) {
      mensagem = `<span class="text-emerald-600 font-semibold">✓ Cabe</span> — sobram ${num(areaDisponivel - necessaria, 0)} m².`;
    } else {
      const cabe = calcularModulosQueCabem(areaDisponivel, tipo, moduloParams);
      mensagem = `<span class="text-red-600 font-semibold">✗ Não cabe</span> — faltam ${num(necessaria - areaDisponivel, 0)} m² para ${num(potencia, 1)} kWp. Cabem cerca de ${num(cabe.numeroModulos, 0)} módulos (${num(cabe.potenciaMaximaKwp, 1)} kWp)`;
      mensagem += digitada == null ? " — <strong>usando essa potência.</strong>" : "; mantida a potência digitada.";
      if (digitada != null) mensagem += ` <button type="button" data-cabe-kwp="${cabe.potenciaMaximaKwp}" class="block mt-1 rounded-lg bg-maia-blue-dark hover:bg-maia-navy text-white font-semibold px-3 py-1.5 text-xs">Usar o que cabe (${num(cabe.potenciaMaximaKwp, 1)} kWp)</button>`;
      if (digitada == null) potencia = cabe.potenciaMaximaKwp;
    }
  }
  $("b-solar-area-msg").innerHTML = mensagem;
  $("b-solar-potencia-limpar").classList.toggle("hidden", digitada == null);
  $("b-solar-potencia-info").className = `text-[10px] mt-1 ${digitada == null ? "text-slate-400" : "text-amber-700"}`;
  $("b-solar-potencia-info").textContent =
    digitada != null
      ? "Potência fixada por você: trocar o modo não muda o tamanho."
      : gridZero
        ? ideal
          ? "Em branco no Grid Zero: usando o ideal pela memória."
          : "Em branco: usando o tamanho para cobrir o consumo (sem cálculo ideal)."
        : "Em branco na simultaneidade: usando o tamanho para cobrir o consumo.";

  const dim = calcularDimensionamento({ ...base, potenciaEscolhidaKwp: potencia });
  const area = calcularAreaModulos(potencia, moduloParams);
  $("b-solar-geracao").value = Math.round(dim.geracaoMedia);
  usinaBess = { dim, area, tipo, irradiacaoMensal, moduloWp: moduloParams.moduloWp, cidade: origem };

  const inversores = v("b-solar-inversor-kw") * v("b-solar-inversor-qtd");
  const linha = (rotulo, valor) => `<div class="flex justify-between gap-2"><dt class="text-slate-500">${rotulo}</dt><dd class="font-semibold text-right">${valor}</dd></div>`;
  $("b-solar-out").innerHTML =
    linha(`Consumo a cobrir${recargaKwh > 0 ? " (com recarga)" : ""}`, `${num(alvoKwh, 0)} kWh/mês`) +
    linha("Para cobrir o consumo", `${num(sugerida, 1)} kWp`) +
    (gridZero && v("b-solar-ideal") > 0 ? linha(`Ideal pela memória (≥ ${num(meta, 0)}%)`, `${num(v("b-solar-ideal"), 1)} kWp`) : "") +
    linha("Potência usada", `${num(potencia, 1)} kWp`) +
    linha("Geração média", `${num(dim.geracaoMedia, 0)} kWh/mês`) +
    linha("Módulos", num(area.numeroModulos, 0)) +
    linha("Área em telhado / solo", `${num(area.areaNecessariaTelhado, 0)} / ${num(area.areaNecessariaSolo, 0)} m²`) +
    (inversores > 0 ? linha("Inversores / relação CC/CA", `${num(inversores, 0)} kW / ${num(potencia / inversores, 2)}`) : "");

  $("b-solar-mensal").innerHTML = MESES.map(
    (mes, i) => `<div class="rounded bg-slate-50 p-1.5 text-center"><p class="text-[10px] text-slate-400">${mes}</p><p class="font-semibold text-maia-navy">${num(dim.geracaoMensal[i], 0)}</p></div>`
  ).join("");
  if (tamanhos) {
    // o tamanho em uso aparece sempre na tabela, mesmo quando não é um dos calculados
    const naLista = tamanhos.some((t) => Math.abs(t.kwp - potencia) < 0.05);
    const atual = !naLista && potencia > 0 ? cacheTamanhos.get(gridZero).avaliar(potencia) : null;
    const linhas = atual ? [...tamanhos, { ...atual, atual: true }].sort((a, b) => a.kwp - b.kwp) : tamanhos;
    mostrarTamanhosBess(linhas, meta, potencia, considerarBess);
  }
}

// ---------- Grid Zero × simultaneidade parcial ----------
let baseUsinaBess = null; // parâmetros do último dimensionamento, pra avaliar os dois modos

// Para cada modo, a maior usina que a memória de massa comporta (mantendo o aproveitamento mínimo).
function compararModosSolar(camposComuns, considerarBess) {
  if (!$("b-usar-solar").checked || !memoria || !baseUsinaBess) return null;
  const meta = Number($("b-solar-meta").value) || 95;
  const maximos = [true, false].map((gridZero) => {
    const t = tamanhosPelaMemoria(baseUsinaBess.base, { ...baseUsinaBess.opcoes, gridZero }).find((x) => x.meta === meta);
    return t && { ...t, gridZero };
  });
  if (!maximos.every(Boolean)) return null;

  const economiaCom = (geracaoSolarMensalKwh) => calcularCenariosGrupoA({ ...camposComuns, geracaoSolarMensalKwh }).economiaEnergiaMensalAno1;
  const semSolar = economiaCom(0);
  const rswp = Number($("b-solar-rswp").value) || 0;
  const investimentoDigitado = Number($("b-solar-investimento").value) || 0;
  const modulo = { moduloWp: Number($("b-solar-modulo-wp").value) || 650, moduloAreaM2: Number($("b-solar-modulo-area").value) || 3.055 };
  const gridZeroEmUso = $("b-solar-modo").value === "zero-grid";
  const kwpProposta = usinaBess?.dim.potenciaEscolhidaKwp ?? 0;
  // os mesmos números da escadinha e dos cartões
  const geracaoAdotada = Number($("b-solar-geracao").value) || 0;
  const adotada = kwpProposta > 0 && {
    adotada: true,
    gridZero: gridZeroEmUso,
    kwp: kwpProposta,
    geracao: geracaoAdotada,
    contado: fracaoSolarContada(),
    economia: economiaCom(geracaoAdotada * fracaoSolarContada()) - semSolar,
    investimento: investimentoDigitado > 0 ? investimentoDigitado : rswp > 0 ? kwpProposta * 1000 * rswp : 0,
    area: calcularAreaModulos(kwpProposta, modulo),
  };
  return {
    meta,
    considerarBess,
    gridZeroEmUso,
    kwpProposta,
    contadoProposta: fracaoSolarContada(),
    colunas: [...maximos.map((c) => {
      const daProposta = c.gridZero === gridZeroEmUso && Math.abs(c.kwp - kwpProposta) < 1;
      // na usina da proposta, os mesmos números arredondados dela, pra bater centavo a centavo
      const geracao = daProposta ? Number($("b-solar-geracao").value) || c.geracao : c.geracao;
      const contado = daProposta && usaAproveitamentoCalculado() ? fracaoSolarContada() : c.contado;
      return {
        ...c,
        geracao,
        contado,
        daProposta,
        economia: economiaCom(geracao * contado) - semSolar,
        investimento: daProposta && investimentoDigitado > 0 ? investimentoDigitado : rswp > 0 ? c.kwp * 1000 * rswp : 0,
        area: calcularAreaModulos(c.kwp, modulo),
      };
    }), ...(adotada ? [adotada] : [])],
  };
}

// mesma tabela na tela e na proposta
function tabelaComparacao(comp) {
  const titulo = (c) => `${c.gridZero ? "Grid Zero" : "Simultaneidade parcial"}${c.adotada ? " adotado" : " (máximo)"}`;
  const linha = (rotulo, valor) => [rotulo, ...comp.colunas.map(valor)];
  const temInvestimento = comp.colunas.some((c) => c.investimento > 0);
  const body = [
    linha("Tamanho da usina (kWp)", (c) => num(c.kwp, 1)),
    linha("Módulos", (c) => num(c.area.numeroModulos, 0)),
    linha("Área em telhado (m²)", (c) => num(c.area.areaNecessariaTelhado, 0)),
    linha("Geração média (kWh/mês)", (c) => num(c.geracao, 0)),
    linha("Aproveitamento da geração", (c) => pct(c.contado)),
    linha("Economia da usina (R$/mês)", (c) => brl(c.economia)),
    linha("Economia da usina (R$/ano, ano 1)", (c) => brl(c.economia * 12)),
    temInvestimento ? linha("Investimento solar", (c) => (c.investimento > 0 ? brl(c.investimento) : "—")) : null,
    temInvestimento ? linha("Retorno da usina (anos)", (c) => (c.investimento > 0 && c.economia > 0 ? num(c.investimento / (c.economia * 12), 1) : "—")) : null,
  ].filter(Boolean);
  return { head: ["", ...comp.colunas.map(titulo)], body };
}

// quando a usina da proposta não é o máximo do modo escolhido, dizer qual é a diferença
function textoUsinaProposta(comp) {
  if (!(comp.kwpProposta > 0) || comp.colunas.some((c) => c.daProposta)) return "";
  const maximo = comp.colunas.find((c) => c.gridZero === comp.gridZeroEmUso);
  const modo = comp.gridZeroEmUso ? "Grid Zero" : "simultaneidade parcial";
  return `A usina desta proposta tem ${num(comp.kwpProposta, 1)} kWp em ${modo}, ${comp.kwpProposta > maximo.kwp ? "acima" : "abaixo"} do máximo desse modo (${num(maximo.kwp, 1)} kWp), e aproveita ${pct(comp.contadoProposta)} da geração.`;
}

function mostrarComparacaoModos(comp) {
  const usar = $("b-usar-solar").checked && $("b-solar-dimensionar").checked && Number($("b-solar-geracao").value) > 0;
  $("b-solar-comparacao-wrap").classList.toggle("hidden", !usar);
  if (!usar) return;
  const nota = $("b-solar-comparacao-nota");
  if (!comp) {
    $("b-solar-comparacao").innerHTML = "";
    nota.textContent = memoria
      ? "Não há tamanho que atinja esse aproveitamento mínimo nos dois modos. Reduza o percentual."
      : "Carregue a memória de massa para ver o tamanho máximo em cada modo. Sem ela, a comparação não entra na proposta.";
    return;
  }
  const { head, body } = tabelaComparacao(comp);
  const celulas = (itens, tag) => itens.map((x, i) => `<${tag} class="text-left px-2 py-1 ${i > 0 && comp.colunas[i - 1].adotada ? "bg-emerald-50" : ""}">${x}</${tag}>`).join("");
  $("b-solar-comparacao").innerHTML = `<table class="w-full text-xs"><thead class="text-slate-500"><tr>${celulas(head, "th")}</tr></thead><tbody>${body.map((l) => `<tr class="border-t border-slate-100">${celulas(l, "td")}</tr>`).join("")}</tbody></table>`;
  nota.textContent = `Máximo = maior usina que ainda aproveita pelo menos ${num(comp.meta, 0)}% da geração. ${textoUsinaProposta(comp)} Esta tabela entra na proposta em PDF.`;
}

// o que a proposta pode afirmar sobre a memória de massa
function descricaoMemoria() {
  let info = null;
  try {
    info = JSON.parse($("b-mm-info").value || "null");
  } catch {
    info = null;
  }
  if (!info) return "";
  const data = (t) => new Date(t).toLocaleDateString("pt-BR", { timeZone: "UTC" });
  return `: ${num(info.medicoes, 0)} medições de ${num(info.minutos, 0)} minutos, de ${data(info.de)} a ${data(info.ate)}`;
}

let bessInited = false;
let chartConta;
let chartEscada;
let ultimoResultadoBess = null;

function initBess() {
  if (bessInited) return;
  bessInited = true;

  $("b-proposta-codigo").placeholder = "Gerado ao salvar ou gerar o PDF";

  $("b-usar-ml").addEventListener("change", () => {
    $("b-ml-fields").classList.toggle("hidden", !$("b-usar-ml").checked);
    computeBess();
  });
  $("b-usar-solar").addEventListener("change", () => {
    $("b-solar-fields").classList.toggle("hidden", !$("b-usar-solar").checked);
    $("b-solar-investimento-wrap").classList.toggle("hidden", !$("b-usar-solar").checked);
    computeBess();
  });
  $("b-solar-modo").addEventListener("change", () => {
    recalcularPotenciaPorTrocaDeModo();
    $("b-solar-simultaneidade-wrap").classList.toggle("hidden", $("b-solar-modo").value !== "simultaneidade");
    computeBess();
  });
  $("b-modo-aquisicao").addEventListener("change", () => {
    const eaas = $("b-modo-aquisicao").value === "eaas";
    $("b-eaas-fields").classList.toggle("hidden", !eaas);
    computeBess();
  });
  $("b-considerar-bess").addEventListener("change", () => {
    const considerar = $("b-considerar-bess").checked;
    $("b-investimento-bess-wrap").classList.toggle("hidden", !considerar);
    $("b-investimento-bess-nota").classList.toggle("hidden", !considerar);
    computeBess();
  });
  $("b-lucro-real").addEventListener("change", () => {
    $("b-lucro-real-fields").classList.toggle("hidden", !$("b-lucro-real").checked);
    computeBess();
  });

  // Precisa ser registrado ANTES do listener genérico abaixo: no mesmo evento de input, os
  // listeners disparam na ordem de registro — se o recálculo genérico rodasse primeiro, ele
  // leria o campo "total" ainda com o valor antigo (só ficaria correto depois do próximo evento).
  ligarSomaTusdTe("b-tarifa-ponta-tusd", "b-tarifa-ponta-te", "b-tarifa-ponta");
  ligarSomaTusdTe("b-tarifa-fora-ponta-tusd", "b-tarifa-fora-ponta-te", "b-tarifa-fora-ponta");
  espelharCampo("b-tarifa-ponta-tusd", "b-tarifa-tusd-ponta");
  espelharCampo("b-tarifa-fora-ponta-tusd", "b-tarifa-tusd");
  ligarReativoPorQuantidade(); // também antes do listener genérico
  $("b-cap-usar-erex").addEventListener("click", usarReativoDaMemoria);
  $("b-te-ml-atual").addEventListener("input", aplicarTeMlAtual);

  initUsinaBess(); // também antes do listener genérico

  document.querySelectorAll("#painel-bess input, #painel-bess select").forEach((el) => {
    el.addEventListener("input", computeBess);
  });

  carregarDistribuidorasAneel("lista-distribuidoras-aneel");
  const camposAneelBess = {
    statusId: "b-aneel-status",
    ufId: "b-aneel-uf",
    icmsId: "b-aneel-icms",
    pisCofinsId: "b-aneel-piscofins",
    tarifaPontaId: "b-tarifa-ponta",
    tarifaForaPontaId: "b-tarifa-fora-ponta",
    tarifaDemandaId: "b-tarifa-demanda",
    tarifaDemandaPontaId: "b-tarifa-demanda-ponta",
    tarifaTusdId: "b-tarifa-tusd",
    tarifaTusdPontaId: "b-tarifa-tusd-ponta",
    tePontaId: "b-tarifa-ponta-te",
    tusdPontaId: "b-tarifa-ponta-tusd",
    teForaPontaId: "b-tarifa-fora-ponta-te",
    tusdForaPontaId: "b-tarifa-fora-ponta-tusd",
  };
  const buscarTarifaBessAneel = () =>
    buscarTarifaAneel({
      distribuidoraId: "b-aneel-distribuidora",
      subgrupoId: "b-aneel-subgrupo",
      modalidadeId: "b-aneel-modalidade",
      ...camposAneelBess,
      onDone: () => {
        aplicarTeMlAtual();
        computeBess();
      },
    });
  $("b-ja-ml").addEventListener("change", () => {
    const jaMl = jaNoMercadoLivre();
    $("b-ja-ml-fields").classList.toggle("hidden", !jaMl);
    // quem já está no Mercado Livre não tem "migração" a considerar
    $("b-usar-ml-wrap").classList.toggle("hidden", jaMl);
    $("b-ml-fields").classList.toggle("hidden", jaMl || !$("b-usar-ml").checked);
    if (jaMl) aplicarTeMlAtual();
    else aplicarImpostoTarifaAneel(camposAneelBess); // volta a TE regulada, se já houve busca ANEEL
    computeBess();
  });
  ["b-aneel-distribuidora", "b-aneel-subgrupo", "b-aneel-modalidade"].forEach((id) => {
    $(id).addEventListener("change", buscarTarifaBessAneel);
  });
  $("b-aneel-modalidade").addEventListener("change", () => {
    atualizarCamposModalidade("b");
    computeBess();
  });
  atualizarCamposModalidade("b");
  $("b-aneel-uf").addEventListener("change", () => {
    if (!$("b-aneel-icms").dataset.touched) {
      $("b-aneel-icms").value = ICMS_REFERENCIA_POR_UF[$("b-aneel-uf").value] ?? "";
    }
    aplicarImpostoTarifaAneel(camposAneelBess);
    aplicarTeMlAtual();
    computeBess();
  });
  ["b-aneel-icms", "b-aneel-piscofins"].forEach((id) => {
    $(id).addEventListener("input", () => {
      $(id).dataset.touched = "1";
      aplicarImpostoTarifaAneel(camposAneelBess);
      aplicarTeMlAtual();
      computeBess();
    });
  });

  $("b-export-pdf").addEventListener("click", () => exportarERegistrar(exportarPdfBess, () => ultimoResultadoBess, "bess", "painel-bess", "b-cliente", "b-salvar-status"));
  $("b-salvar").addEventListener("click", () => salvarSimulacao("bess", "painel-bess", "b-cliente", "b-salvar-status"));
  $("b-scan-conta-btn").addEventListener("click", escanearContaEnergiaBess);
  $("b-mm-arquivo").addEventListener("change", lerMemoria);
  $("b-mm-calibrar").addEventListener("click", calibrarFatorMemoria);
  $("b-mm-usar").addEventListener("click", usarMemoriaNaSimulacao);
  $("b-mm-marcar").addEventListener("click", marcarDiasComDesvio);
  $("b-mm-tipico-usar").addEventListener("click", (ev) => {
    $("b-mm-energia-dia").value = ev.currentTarget.dataset.kwh;
    computeBess();
  });
  $("b-mm-desmarcar").addEventListener("click", () => excluirDias(new Set()));
  $("b-mm-dias").addEventListener("input", (ev) => {
    const dia = ev.target.dataset?.dia;
    if (!dia) return;
    ev.stopPropagation();
    const datas = new Set(lerExcluidos().map((x) => x.d));
    if (ev.target.checked) datas.add(dia);
    else datas.delete(dia);
    excluirDias(datas);
  });

  computeBess();
}

// Mesmo pipeline de imagem (recorte em alta resolução + limites de tamanho pra Vercel) usado no
// scan do Grupo B, mas com um prompt/schema diferente (PROMPT_SCAN_CONTA_BESS no worker, via
// tipo:"bess") porque a conta de Grupo A tem outro layout: detalhamento de UM mês por posto
// horário (ponta/fora ponta) e demanda contratada, não um histórico de 12 meses.
async function escanearContaEnergiaBess() {
  const arquivo = $("b-scan-conta-arquivo").files?.[0];
  const status = $("b-scan-conta-status");
  if (!arquivo) {
    status.textContent = "Selecione uma imagem ou PDF da conta primeiro.";
    return;
  }
  status.textContent = "Lendo a conta (pode levar alguns segundos)...";
  try {
    const imagesBase64 = arquivo.type === "application/pdf" ? await pdfArquivoParaImagensBase64(arquivo) : [await imagemArquivoParaBase64(arquivo)];
    const res = await fetch("/interno/api/scan-conta", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tipo: "bess", images: imagesBase64.map((base64) => ({ base64, mimeType: "image/jpeg" })) }),
    });
    const data = await res.json();
    if (!res.ok) {
      status.textContent = `Não foi possível ler a conta — ${data.error ?? "erro desconhecido"}.`;
      return;
    }

    // Só preenche campo vazio (nunca sobrescreve o que o usuário já digitou) e nunca dispara
    // eventos de "change" nos campos de busca ANEEL (distribuidora/subgrupo/modalidade/ICMS) —
    // isso acionaria a busca de tarifa homologada e SOBRESCREVERIA as tarifas reais da conta
    // escaneada por uma aproximação genérica. ICMS/PIS-COFINS aqui são só informativos.
    const preenchidos = [];
    if (data.cliente && !$("b-cliente").value) {
      $("b-cliente").value = data.cliente;
      preenchidos.push("cliente");
    }
    if (Number.isFinite(data.energia_ponta_kwh)) {
      $("b-energia-ponta").value = data.energia_ponta_kwh;
      preenchidos.push("energia ponta");
    }
    if (Number.isFinite(data.energia_fora_ponta_kwh)) {
      $("b-energia-fora-ponta").value = data.energia_fora_ponta_kwh;
      preenchidos.push("energia fora ponta");
    }
    if (Number.isFinite(data.demanda_contratada_kw)) {
      $("b-demanda").value = data.demanda_contratada_kw;
      preenchidos.push("demanda contratada");
    }
    // Conta Azul: duas demandas. Marca a modalidade só com .value (sem disparar "change"), pelo
    // mesmo motivo da distribuidora/subgrupo: não chamar a busca ANEEL, que trocaria as tarifas
    // lidas da conta por tarifas genéricas.
    if (data.modalidade === "Azul" || Number.isFinite(data.demanda_contratada_ponta_kw)) {
      $("b-aneel-modalidade").value = "Azul";
      atualizarCamposModalidade("b");
      if (Number.isFinite(data.demanda_contratada_ponta_kw)) {
        $("b-demanda-ponta").value = data.demanda_contratada_ponta_kw;
        preenchidos.push("demanda contratada ponta");
      }
      if (Number.isFinite(data.tarifa_demanda_ponta_com_imposto)) {
        $("b-tarifa-demanda-ponta").value = data.tarifa_demanda_ponta_com_imposto.toFixed(2);
        preenchidos.push("tarifa demanda ponta");
      }
    }
    if (Number.isFinite(data.tarifa_ponta_com_imposto)) {
      $("b-tarifa-ponta").value = data.tarifa_ponta_com_imposto.toFixed(4);
      preenchidos.push("tarifa ponta");
    }
    if (Number.isFinite(data.tarifa_fora_ponta_com_imposto)) {
      $("b-tarifa-fora-ponta").value = data.tarifa_fora_ponta_com_imposto.toFixed(4);
      preenchidos.push("tarifa fora ponta");
    }
    if (Number.isFinite(data.tarifa_demanda_com_imposto)) {
      $("b-tarifa-demanda").value = data.tarifa_demanda_com_imposto.toFixed(2);
      preenchidos.push("tarifa demanda");
    }
    if (Number.isFinite(data.reativo_excedente_ponta) || Number.isFinite(data.reativo_excedente_fora_ponta)) {
      $("b-reativo-ponta").value = Number(data.reativo_excedente_ponta) || 0;
      $("b-reativo").value = Number(data.reativo_excedente_fora_ponta) || 0;
      preenchidos.push("reativo excedente (ponta e fora ponta)");
    } else if (Number.isFinite(data.reativo_excedente)) {
      // conta sem separação por posto: o total vai no fora ponta (o que entra na conta é a soma)
      $("b-reativo-ponta").value = 0;
      $("b-reativo").value = data.reativo_excedente;
      preenchidos.push("reativo excedente");
    }
    if (Number.isFinite(data.iluminacao_publica)) {
      $("b-iluminacao").value = data.iluminacao_publica;
      preenchidos.push("iluminação pública");
    }
    if (Number.isFinite(data.icms_percent)) {
      $("b-aneel-icms").value = data.icms_percent;
      preenchidos.push("ICMS (referência)");
    }
    if (Number.isFinite(data.pis_cofins_percent)) {
      $("b-aneel-piscofins").value = data.pis_cofins_percent;
      preenchidos.push("PIS/COFINS (referência)");
    }

    if (!preenchidos.length) {
      status.textContent = "Não consegui identificar dados nessa imagem — confira se é uma foto legível da conta, ou preencha manualmente.";
      return;
    }
    status.innerHTML = `<span class="text-emerald-600 font-semibold">✓</span> Preenchido automaticamente: ${preenchidos.join(", ")}. <strong>Confira os valores antes de calcular.</strong>`;
    computeBess();
  } catch {
    status.textContent = "Erro ao processar a imagem — tente novamente ou preencha manualmente.";
  }
}

// campo opcional: em branco é "não informado", diferente de zero
const numeroOuNulo = (id) => ($(id).value.trim() === "" ? null : Number($(id).value) || 0);

// Tarifas que entram no cálculo: os campos guardam a tarifa "cheia" e o que o cliente paga
// ajusta em cima — desconto de fonte incentivada (na demanda e, na Verde, também na parcela de
// fio da TUSD ponta; ver migracaoTarifaria.js) e, para quem já está no Mercado Livre, o volume
// faturado acima do consumido (perdas/contrato), que encarece a TE por kWh.
function ajustesTarifaBess() {
  const desconto = Math.min(100, Math.max(0, Number($("b-desconto-demanda").value) || 0));
  const icms = (Number($("b-aneel-icms").value) || 0) / 100;
  const pisCofins = (Number($("b-aneel-piscofins").value) || 0) / 100;
  const fiscal = { icms, desconto: desconto / 100, fatorCredito: fatorDoCredito($("b-desconto-modo").value, pisCofins) };
  const descontoNaPonta = desconto > 0 && !ehAzul("b") && jaNoMercadoLivre();
  const tusdPonta = Number($("b-tarifa-ponta-tusd").value) || 0;
  const tusdForaPonta = Number($("b-tarifa-fora-ponta-tusd").value) || 0;
  const faltaTusd = descontoNaPonta && !(tusdPonta > 0 && tusdForaPonta > 0);
  const abatimentoPonta = descontoNaPonta && !faltaTusd ? descontoPontaVerdePorKwh(tusdPonta, tusdForaPonta, icms, fiscal.desconto, fiscal.fatorCredito) : 0;
  const tarifaDemanda = Number($("b-tarifa-demanda").value) || 0;
  const tarifaDemandaPonta = ehAzul("b") ? Number($("b-tarifa-demanda-ponta").value) || 0 : 0;

  const demandaMedidaKw = numeroOuNulo("b-demanda-medida");
  const demandaMedidaPontaKw = ehAzul("b") ? numeroOuNulo("b-demanda-medida-ponta") : null;
  const postos = [
    { contratada: Number($("b-demanda").value) || 0, medida: demandaMedidaKw, tarifa: tarifaDemanda },
    { contratada: ehAzul("b") ? Number($("b-demanda-ponta").value) || 0 : 0, medida: demandaMedidaPontaKw, tarifa: tarifaDemandaPonta },
  ].filter((p) => p.medida != null);
  const naoUtilizadaKw = postos.reduce((s, p) => s + Math.max(0, p.contratada - p.medida), 0);
  // a ultrapassagem não tem desconto; o valor digitado da fatura prevalece sobre a estimativa
  const ultrapassagemEstimada = postos.reduce((s, p) => s + custoDemandaPosto(p.contratada, [p.medida], p.tarifa, icms).ultrapassagem, 0);
  const multaDigitada = Number($("b-multa-ultrapassagem").value) || 0;

  const consumo = (Number($("b-energia-ponta").value) || 0) + (Number($("b-energia-fora-ponta").value) || 0);
  const volumeMwh = jaNoMercadoLivre() ? Number($("b-ml-volume").value) || 0 : 0;
  let fatorVolume = volumeMwh > 0 && consumo > 0 ? (volumeMwh * 1000) / consumo : 1;
  // fora dessa faixa quase certamente é unidade trocada (kWh no campo de MWh) ou mês diferente
  const volumeSuspeito = fatorVolume < 0.7 || fatorVolume > 1.5;
  if (volumeSuspeito) fatorVolume = 1;
  const tarifaPosto = (posto) => (Number($(`b-tarifa-${posto}`).value) || 0) + (Number($(`b-tarifa-${posto}-te`).value) || 0) * (fatorVolume - 1);
  return {
    desconto,
    volumeMwh,
    fatorVolume,
    volumeSuspeito,
    tarifaPonta: tarifaPosto("ponta") - abatimentoPonta,
    tarifaForaPonta: tarifaPosto("fora-ponta"),
    tarifaDemanda,
    tarifaDemandaPonta,
    fiscal,
    descontoNaPonta,
    faltaTusd,
    abatimentoPonta,
    demandaMedidaKw,
    demandaMedidaPontaKw,
    naoUtilizadaKw,
    ultrapassagemEstimada,
    multaUltrapassagem: multaDigitada > 0 ? multaDigitada : ultrapassagemEstimada,
    multaEstimada: !(multaDigitada > 0) && ultrapassagemEstimada > 0,
  };
}

function mostrarAjustesTarifaBess(a) {
  $("b-desconto-modo-wrap").classList.toggle("hidden", !(a.desconto > 0));
  const semIcms = !(a.fiscal.icms > 0);
  const liquida = (tarifa) => valorDemandaPosto(1, null, tarifa, a.fiscal);
  const avisos = [];
  if (a.desconto > 0) {
    avisos.push(`Demanda utilizada no cálculo: ${ehAzul("b") ? `ponta ${brl2(liquida(a.tarifaDemandaPonta))}/kW e fora ponta ` : ""}${brl2(liquida(a.tarifaDemanda))}/kW (o ICMS sobre o valor descontado continua sendo pago).`);
    if (a.faltaTusd) avisos.push("⚠ Preencha a TUSD ponta e a TUSD fora ponta: na Verde o desconto também abate a TUSD de ponta, e sem isso a economia do BESS fica superestimada.");
    else if (a.abatimentoPonta > 0) avisos.push(`Na Verde, o desconto também abate R$ ${num(a.abatimentoPonta, 4)}/kWh da ponta: ela entra a R$ ${num(a.tarifaPonta, 4)}/kWh.`);
    else if (!ehAzul("b") && !jaNoMercadoLivre()) avisos.push("⚠ Na Verde, o desconto na TUSD ponta só é aplicado marcando que o cliente já está no Mercado Livre.");
    if (semIcms) avisos.push("⚠ Informe o ICMS (card Tarifas): sem ele o desconto fica superestimado.");
  }
  const info = $("b-desconto-demanda-info");
  info.className = `text-[10px] mt-1 ${avisos.some((t) => t.startsWith("⚠")) ? "text-amber-700" : "text-slate-400"}`;
  info.textContent = avisos.length
    ? avisos.join(" ")
    : "Deixe demanda e TUSD cheias (como vêm da ANEEL) e informe o desconto que aparece na fatura (ex.: 50).";

  const medida = [];
  if (a.demandaMedidaKw != null || a.demandaMedidaPontaKw != null) {
    if (a.naoUtilizadaKw > 0) medida.push(`Contratada e não utilizada: ${num(a.naoUtilizadaKw, 2)} kW, cobrada sem ICMS.${semIcms ? " ⚠ Informe o ICMS no card Tarifas." : ""}`);
    if (a.ultrapassagemEstimada > 0) medida.push(a.multaEstimada ? `⚠ Medida acima da contratada + 5%: ultrapassagem estimada em ${brl2(a.ultrapassagemEstimada)}/mês, já somada à conta.` : `Ultrapassagem: vale o valor digitado no campo de multa (estimativa pela medida: ${brl2(a.ultrapassagemEstimada)}/mês).`);
    if (!medida.length) medida.push("Contratada toda utilizada.");
  }
  $("b-demanda-medida-info").textContent = medida.join(" ") || "Maior demanda do mês na fatura. Em branco = igual à contratada. O que sobra do contrato não paga ICMS.";

  $("b-ml-volume-info").textContent = a.volumeSuspeito
    ? "⚠ Volume muito diferente do consumo informado — confira se está em MWh (ex.: 616,959). Não foi aplicado."
    : a.volumeMwh > 0
      ? `Volume faturado ${a.fatorVolume >= 1 ? `${num((a.fatorVolume - 1) * 100, 1)}% acima` : `${num((1 - a.fatorVolume) * 100, 1)}% abaixo`} do consumo. No cálculo: ponta ${num(a.tarifaPonta, 4)} e fora ponta ${num(a.tarifaForaPonta, 4)} R$/kWh.`
      : "Quando a comercializadora fatura mais energia do que o medido (perdas, contrato), a diferença encarece cada kWh consumido — inclusive a recarga do BESS.";
}

// ---------- Memória de massa ----------
let memoria = null; // { intervalos, passoMs } — fica só na sessão; salvos ficam o pico e a energia/dia
const nomeMes = (chave) => `${chave.slice(5)}/${chave.slice(0, 4)}`;

function limparMemoria() {
  memoria = null;
  if (!document.getElementById("b-mm-resultado")) return;
  $("b-mm-resultado").classList.add("hidden");
  $("b-mm-status").textContent = "";
  $("b-mm-arquivo").value = "";
}

function parametrosMemoria() {
  const [h, m] = ($("b-mm-inicio").value || "17:30").split(":").map(Number);
  return { passoMs: memoria.passoMs, inicioPontaMin: h * 60 + m, horasPonta: Number($("b-horas-ponta").value) || 3, fator: Number($("b-mm-fator").value) || 1, excluidos: new Set(lerExcluidos().map((x) => x.d)) };
}

// ---------- dias fora do padrão, que não entram no dimensionamento do BESS ----------
// guardados no campo escondido (salvo com a simulação): [{d, e, p, f, r, k}]
function lerExcluidos() {
  try {
    const lista = JSON.parse($("b-mm-excluidos").value || "[]");
    return Array.isArray(lista) ? lista : [];
  } catch {
    return [];
  }
}

const dataBr = (d) => d.split("-").reverse().join("/");
const mediana = (valores) => [...valores].sort((a, b) => a - b)[Math.floor(valores.length / 2)] ?? 0;

// quanto cada dia passa do dia típico, no que for pior: energia na ponta ou pico
function diasComDesvio(diasPonta) {
  const validos = diasPonta.filter((x) => x.e > 0);
  const tipico = { e: mediana(validos.map((x) => x.e)), p: mediana(validos.map((x) => x.p)) };
  return { tipico, dias: validos.map((x) => ({ ...x, desvio: Math.max(x.e / tipico.e, x.p / tipico.p) - 1 })).sort((a, b) => b.desvio - a.desvio) };
}

function mostrarDiasMemoria(r) {
  const { tipico, dias } = diasComDesvio(r.diasPonta);
  const excluidos = new Set(lerExcluidos().map((x) => x.d));
  const mostrados = dias.filter((x, i) => i < 15 || excluidos.has(x.d));
  const caixa = $("b-mm-dias");
  const rolagem = caixa.scrollTop;
  $("b-mm-tipico").textContent = `Dia típico (mediana de ${dias.length} dias úteis): ${num(tipico.e, 0)} kWh e pico de ${num(tipico.p, 0)} kW na ponta. Abaixo, os maiores; marque os que não devem entrar.`;
  caixa.innerHTML = `<table class="w-full text-xs"><thead class="text-slate-500"><tr><th class="text-left font-semibold py-1">Não considerar</th><th class="text-right font-semibold">kWh na ponta</th><th class="text-right font-semibold">Pico (kW)</th><th class="text-right font-semibold">Acima do típico</th></tr></thead><tbody>${mostrados
    .map((x) => `<tr class="border-t border-slate-100 ${excluidos.has(x.d) ? "bg-amber-50" : ""}"><td class="py-1"><label class="flex items-center gap-2"><input type="checkbox" data-dia="${x.d}" ${excluidos.has(x.d) ? "checked" : ""} />${dataBr(x.d)}</label></td><td class="text-right">${num(x.e, 0)}</td><td class="text-right">${num(x.p, 0)}</td><td class="text-right">${x.desvio > 0 ? `+${num(x.desvio * 100, 0)}%` : "—"}</td></tr>`)
    .join("")}</tbody></table>`;
  caixa.scrollTop = rolagem;
}

// grava a escolha e refaz o pico e a maior energia do dia sem eles
function excluirDias(datas) {
  if (!memoria) return;
  const r = resumirMemoria(memoria.intervalos, { ...parametrosMemoria(), excluidos: datas });
  const lista = r.diasPonta.filter((x) => datas.has(x.d)).map((x) => ({ d: x.d, e: Math.round(x.e), p: Math.round(x.p) }));
  $("b-mm-excluidos").value = lista.length ? JSON.stringify(lista) : "";
  $("b-mm-pico").value = Math.ceil(r.picoPontaKw);
  $("b-mm-energia-dia").value = Math.ceil(r.maiorEnergiaDiaKwh);
  computeBess();
}

function marcarDiasComDesvio() {
  if (!memoria) return;
  const limite = (Number($("b-mm-desvio").value) || 0) / 100;
  const { dias } = diasComDesvio(resumirMemoria(memoria.intervalos, parametrosMemoria()).diasPonta);
  const datas = new Set(dias.filter((x) => x.desvio > limite).map((x) => x.d));
  $("b-mm-status").textContent = datas.size
    ? `✓ ${datas.size} de ${dias.length} dias marcados e fora do dimensionamento.`
    : `Nenhum dia passa de ${num(limite * 100, 0)}% do dia típico.`;
  excluirDias(datas);
}

// Dias que ficam fora do dimensionamento: os marcados na lista e os que a bateria escolhida não
// atende por inteiro. Sem a memória carregada, vale o último cálculo feito com a mesma bateria.
function diasDesconsiderados(bess) {
  const vazio = { dias: [], calculado: false };
  const medido = Number($("b-mm-pico").value) > 0 || Number($("b-mm-energia-dia").value) > 0;
  if (!medido || !$("b-considerar-bess").checked) return vazio;
  const chave = `${Math.round(bess.potenciaRecomendadaKw)}|${Math.round(bess.capacidadeFinalKwh)}|${$("b-dod").value}`;
  if (memoria) {
    const p = parametrosMemoria();
    const energiaUtil = bess.capacidadeFinalKwh * (Number($("b-dod").value) / 100 || 0.9);
    const cargas = cargasPontaPorDia(memoria.intervalos, p);
    let comprado = 0;
    let total = 0;
    const dias = [];
    for (const x of resumirMemoria(memoria.intervalos, p).diasPonta) {
      if (!(x.e > 0)) continue;
      total++;
      const cob = coberturaDoDia(cargas.get(x.dia), p.passoMs / 3600000, bess.potenciaRecomendadaKw, energiaUtil);
      comprado += cob.faltaKwh;
      if (cob.faltaKwh >= 1 || p.excluidos.has(x.d)) dias.push({ d: x.d, e: Math.round(x.e), p: Math.round(x.p), f: Math.round(cob.faltaKwh), r: Math.round(cob.sobraKw) });
    }
    const res = { k: chave, total, mes: total ? Math.round((comprado / total) * 21) : 0, dias };
    $("b-mm-fora").value = dias.length ? JSON.stringify(res) : "";
    return { ...res, calculado: true };
  }
  try {
    const res = JSON.parse($("b-mm-fora").value);
    if (res.k === chave) return { ...res, calculado: true };
  } catch { /* nunca calculado */ }
  return { dias: lerExcluidos(), calculado: false };
}

function mostrarDiasDesconsiderados(bess) {
  const botao = $("b-mm-tipico-usar");
  botao.classList.toggle("hidden", !memoria);
  if (memoria) {
    const { tipico } = diasComDesvio(resumirMemoria(memoria.intervalos, parametrosMemoria()).diasPonta);
    botao.textContent = `Usar o dia típico (${num(tipico.e, 0)} kWh)`;
    botao.dataset.kwh = Math.round(tipico.e);
  }
  const aviso = $("b-mm-excluidos-aviso");
  const { dias, calculado, total, mes } = diasDesconsiderados(bess);
  if (!dias.length) {
    aviso.textContent = "";
    return;
  }
  const falta = calculado ? Math.max(0, ...dias.map((x) => x.f)) : 0;
  const sobra = calculado ? Math.max(0, ...dias.map((x) => x.r)) : 0;
  const azul = ehAzul("b");
  const contratada = azul ? demandaPosBess("b-demanda-ponta-pos", "b-demanda-ponta") : demandaPosBess("b-demanda-pos", "b-demanda");
  const efeito = !calculado
    ? " Carregue a memória de massa para ver quanto a bateria deixa de atender."
    : sobra < 1
      ? " Mesmo assim, com as margens de projeto a bateria nova atende esses dias inteiros."
      : ` Nos dias que a bateria não atende por inteiro ainda viriam da distribuidora até ${num(falta, 0)} kWh por dia, com demanda de até ${num(sobra, 0)} kW na ponta (supondo um controle que reparte a descarga pelas horas de ponta). Em média ${num(mes, 0)} kWh/mês, que a economia calculada não desconta.${contratada > 0 && sobra > contratada ? ` A demanda ${azul ? "de ponta " : ""}pós-BESS informada (${num(contratada, 0)} kW) é menor que isso: haveria ultrapassagem.` : ""}`;
  const muitos = total > 0 && dias.length > 0.1 * total;
  aviso.className = `text-[11px] mt-2 ${sobra >= 1 ? "text-amber-700" : "text-slate-600"}`;
  aviso.textContent = `Fora do dimensionamento do BESS: ${dias.length}${total ? ` de ${total} dias úteis` : ""}: ${dias.map((x) => dataBr(x.d)).join(", ")}.${efeito}${muitos ? " São mais de 10% dos dias: não é desvio isolado." : ""}`;
}

async function lerMemoria() {
  const arquivo = $("b-mm-arquivo").files?.[0];
  if (!arquivo) return;
  const status = $("b-mm-status");
  status.textContent = "Lendo o arquivo...";
  try {
    const linhas = /\.csv$/i.test(arquivo.name) ? lerLinhasCsv(await arquivo.text()) : await lerLinhasXlsx(await arquivo.arrayBuffer());
    memoria = extrairIntervalos(linhas);
    $("b-cap-sugerido").value = ""; // sugestão de outra curva não vale pra esta
    // dias marcados só continuam valendo se for o mesmo arquivo (simulação reaberta)
    const assinatura = JSON.stringify({ medicoes: memoria.intervalos.length, minutos: memoria.passoMs / 60000, de: memoria.intervalos[0].t, ate: memoria.intervalos.at(-1).t });
    let anterior = null;
    try {
      const a = JSON.parse($("b-mm-info").value);
      anterior = JSON.stringify({ medicoes: a.medicoes, minutos: a.minutos, de: a.de, ate: a.ate });
    } catch { /* primeira memória desta simulação */ }
    if (assinatura !== anterior) {
      $("b-mm-excluidos").value = "";
      $("b-mm-fora").value = "";
    }
    const { meses } = resumirMemoria(memoria.intervalos, parametrosMemoria());
    $("b-mm-mes").innerHTML = meses.map((x) => `<option value="${x.mes}">${nomeMes(x.mes)}${x.dias < 28 ? ` (${x.dias} dias)` : ""}</option>`).join("");
    $("b-mm-mes").value = (meses.filter((x) => x.dias >= 28).at(-1) ?? meses.at(-1)).mes;
    $("b-mm-resultado").classList.remove("hidden");
    status.textContent = `✓ ${num(memoria.intervalos.length, 0)} medições de ${num(memoria.passoMs / 60000, 0)} minutos, ${meses.length} meses.`;
    const lidos = memoria.intervalos;
    $("b-mm-info").value = JSON.stringify({ medicoes: lidos.length, minutos: memoria.passoMs / 60000, meses: meses.length, de: lidos[0].t, ate: lidos.at(-1).t });
    $("b-solar-auto").checked = true; // com a curva de carga em mãos, o aproveitamento solar sai dela
    computeBess();
  } catch (err) {
    limparMemoria();
    status.textContent = `Não foi possível ler a memória de massa — ${err.message}.`;
    computeBess();
  }
}

function atualizarMemoria() {
  if (!memoria) return;
  const p = parametrosMemoria();
  const r = resumirMemoria(memoria.intervalos, p);
  const m = r.meses.find((x) => x.mes === $("b-mm-mes").value) ?? r.meses.at(-1);
  const item = (rotulo, valor) => `<div><dt class="text-slate-500">${rotulo}</dt><dd class="font-semibold text-maia-navy">${valor}</dd></div>`;
  $("b-mm-resumo").innerHTML =
    item(`Energia ponta (${nomeMes(m.mes)})`, `${num(m.energiaPontaKwh, 0)} kWh`) +
    item(`Energia fora ponta (${nomeMes(m.mes)})`, `${num(m.energiaForaPontaKwh, 0)} kWh`) +
    item("Demanda máx. ponta (mês)", `${num(m.demandaPontaKw, 0)} kW`) +
    item("Demanda máx. fora ponta (mês)", `${num(m.demandaForaPontaKw, 0)} kW`) +
    item(`Pico na ponta (${p.excluidos.size ? "sem os dias marcados" : "todo o período"})`, `${num(r.picoPontaKw, 0)} kW`) +
    item(`Maior energia na ponta em um dia${p.excluidos.size ? " (sem os marcados)" : ""}`, `${num(r.maiorEnergiaDiaKwh, 0)} kWh`) +
    item("Pico fora ponta (todo o período)", `${num(r.picoForaPontaKw, 0)} kW`) +
    item("Início da ponta considerado", `${$("b-mm-inicio").value} (${num(p.horasPonta, 1)} h)`);
  mostrarDiasMemoria(r);

  const contratada = Number($("b-demanda").value) || 0;
  if (!contratada) {
    $("b-mm-recarga").textContent = "";
    return;
  }
  const limiteKw = contratada * 1.05;
  const potenciaKw = r.picoPontaKw * (1 + (Number($("b-margem-potencia").value) || 0) / 100);
  const v = verificarRecarga(memoria.intervalos, r.energiaPontaDia, { ...p, rte: Number($("b-rte").value) / 100 || 0.9, limiteKw, potenciaKw });
  const acima = r.meses.filter((x) => x.demandaForaPontaKw > limiteKw).map((x) => nomeMes(x.mes));
  const textoRecarga = v.semFolga.length
    ? `⚠ Recarga: em ${v.semFolga.length} de ${v.avaliados} dias a folga fora ponta até ${num(limiteKw, 0)} kW (contratada + 5%) não comporta a recarga (faltam até ${num(Math.max(...v.semFolga.map((x) => x.faltaKwh)), 0)} kWh).`
    : `✓ Recarga: em todos os ${v.avaliados} dias avaliados ela cabe fora ponta sem passar de ${num(limiteKw, 0)} kW (com controle de carga).`;
  $("b-mm-recarga").className = `text-[11px] mt-2 ${v.semFolga.length || acima.length ? "text-amber-700" : "text-emerald-600"}`;
  $("b-mm-recarga").textContent = textoRecarga + (acima.length ? ` A demanda fora ponta medida já passa desse limite sem o BESS em ${acima.join(", ")}.` : "");
}

function calibrarFatorMemoria() {
  if (!memoria) return;
  const p = parametrosMemoria();
  const m = resumirMemoria(memoria.intervalos, { ...p, fator: 1 }).meses.find((x) => x.mes === $("b-mm-mes").value);
  const digitado = (Number($("b-energia-ponta").value) || 0) + (Number($("b-energia-fora-ponta").value) || 0);
  const fator = m ? digitado / (m.energiaPontaKwh + m.energiaForaPontaKwh) : 0;
  if (!(fator > 0.8 && fator < 1.2)) {
    $("b-mm-status").textContent = "O consumo digitado não parece ser da fatura deste mês (diferença acima de 20%) — fator não alterado.";
    return;
  }
  $("b-mm-fator").value = fator.toFixed(4);
  $("b-mm-status").textContent = `✓ Fator ${num(fator, 4)} calibrado pela fatura de ${nomeMes(m.mes)}.`;
  computeBess();
}

function usarMemoriaNaSimulacao() {
  if (!memoria) return;
  const r = resumirMemoria(memoria.intervalos, parametrosMemoria());
  const m = r.meses.find((x) => x.mes === $("b-mm-mes").value);
  if (!m) return;
  $("b-energia-ponta").value = Math.round(m.energiaPontaKwh);
  $("b-energia-fora-ponta").value = Math.round(m.energiaForaPontaKwh);
  $("b-mm-pico").value = Math.ceil(r.picoPontaKw);
  $("b-mm-energia-dia").value = Math.ceil(r.maiorEnergiaDiaKwh);
  $("b-mm-status").textContent = `✓ Consumo de ${nomeMes(m.mes)} e dimensionamento medido aplicados à simulação.`;
  computeBess();
}

// ---------- banco de capacitores ----------
const corrigePorCapacitor = () => $("b-corrigir-reativo").checked && $("b-reativo-meio").value === "capacitor";
const kvarDoBanco = () => Number($("b-cap-kvar").value) || Number($("b-cap-sugerido").value) || 0;
const kvarDoInversor = () => Number($("b-reativo-kvar").value) || Number($("b-cap-sugerido").value) || 0;
const investimentoCapacitorDigitado = () => (corrigePorCapacitor() ? Number($("b-cap-investimento").value) || 0 : 0);

function atualizarBancoCapacitores() {
  const corrigir = $("b-corrigir-reativo").checked;
  const capacitor = corrigePorCapacitor();
  const comBess = $("b-considerar-bess").checked;
  const inversor = corrigir && !capacitor && comBess;
  $("b-reativo-meio-wrap").classList.toggle("hidden", !corrigir);
  $("b-cap-wrap").classList.toggle("hidden", !capacitor);
  $("b-reativo-kvar-wrap").classList.toggle("hidden", !inversor);
  $("b-cap-usar-erex").classList.toggle("hidden", !(corrigir && memoria?.intervalos.some((x) => x.erex != null)));
  $("b-reativo-kvar-info").innerHTML = "";
  if (!capacitor && !inversor) return;

  const info = $(capacitor ? "b-cap-info" : "b-reativo-kvar-info");
  const temReativo = memoria?.intervalos.some((x) => x.kvar != null);
  const fpAlvo = Math.min(1, Math.max(0.92, Number($("b-cap-fp").value) || 0.95));
  const geracao = Number($("b-solar-geracao").value) || 0;
  const geracaoMensalKwh = !$("b-usar-solar").checked ? Array(12).fill(0) : usinaBess ? usinaBess.dim.geracaoMensal : Array(12).fill(geracao);
  const r = temReativo ? dimensionarBancoCapacitores(memoria.intervalos, { ...parametrosMemoria(), fpAlvo, geracaoMensalKwh, comBess }) : null;
  if (!r) {
    const sugerido = Number($("b-cap-sugerido").value);
    info.innerHTML = `<p class="text-amber-700">⚠ ${memoria ? "Esta planilha não tem reativo (kvar)" : "Carregue a memória de massa com reativo para dimensionar"}.${sugerido ? ` Último cálculo: ${num(sugerido, 0)} kvar.` : ` Sem ela, digite a potência${capacitor ? " do banco" : " em kvar"}.`}</p>`;
    return;
  }
  const comercial = (kvar) => Math.ceil(kvar / 50) * 50;
  const sugerido = comercial(r.projeto.kvar99);
  $("b-cap-sugerido").value = sugerido;
  const comProjeto = $("b-usar-solar").checked || comBess;
  const escolhido = capacitor ? kvarDoBanco() : kvarDoInversor();
  info.innerHTML = [
    `<p>Fator de potência médio medido: <strong>${num(r.fpMedio, 3)}</strong>. Excedente hoje: cerca de <strong>${num(r.excedenteHojeKvarhMes, 0)} kVArh/mês</strong>.</p>`,
    comProjeto
      ? `<p class="text-amber-700">Com o projeto (${[$("b-usar-solar").checked ? "solar" : null, comBess ? "BESS" : null].filter(Boolean).join(" e ")}) e <strong>sem</strong> correção, o excedente iria a cerca de ${num(r.excedenteProjetoKvarhMes, 0)} kVArh/mês.</p>`
      : "",
    `<p class="text-emerald-700 font-semibold">${capacitor ? `Banco sugerido: ${num(sugerido, 0)} kvar, automático, em estágios de 50 kvar.` : `Inversor do BESS deve compensar: ${num(sugerido, 0)} kvar.`}</p>`,
    `<p>Cobre 99% dos intervalos das 6h às 24h (hoje, sem o projeto, bastariam ${num(comercial(r.hoje.kvar99), 0)} kvar; maior valor com o projeto: ${num(r.projeto.kvarMax, 0)} kvar).</p>`,
    escolhido < sugerido ? `<p class="text-amber-700">⚠ Com ${num(escolhido, 0)} kvar ainda sobra reativo excedente em parte do tempo, e a economia calculada supõe que ele é zerado.</p>` : "",
    capacitor
      ? `<p class="text-slate-400">Precisa de controlador automático (à noite, capacitor sobrando também é cobrado). Com inversores e cargas não lineares, peça estudo de harmônicas: pode exigir reatores antirressonantes.</p>`
      : `<p class="text-slate-400">Confirme com o fabricante que o PCS compensa reativo o tempo todo (também parado ou carregando) e com medição no ponto de entrega. O custo de um inversor maior não entra sozinho no investimento.</p>`,
  ].join("");
}

function usarReativoDaMemoria() {
  if (!memoria) return;
  const m = resumirMemoria(memoria.intervalos, parametrosMemoria()).meses.find((x) => x.mes === $("b-mm-mes").value);
  if (!m) return;
  [["b-reativo-qtd-ponta", m.erexPontaKvarh], ["b-reativo-qtd-fora", m.erexForaPontaKvarh]].forEach(([id, v]) => {
    $(id).value = (v ?? 0).toFixed(2);
    $(id).dispatchEvent(new Event("input", { bubbles: true }));
  });
  $("b-mm-status").textContent = `✓ Reativo excedente de ${nomeMes(m.mes)} preenchido.${Number($("b-reativo-preco").value) > 0 ? "" : " Informe o preço do reativo excedente para virar R$."}`;
}

// Com correção de reativo, o inversor precisa dar conta das duas potências ao mesmo tempo.
function inversorComReativo(potenciaKw) {
  const kvar = $("b-considerar-bess").checked && $("b-corrigir-reativo").checked && !corrigePorCapacitor() ? kvarDoInversor() : 0;
  return { kvar, kva: Math.hypot(potenciaKw, kvar) };
}

function dimensionarBessAtual() {
  const bess = calcularBESS({
    consumoPontaMensal: Number($("b-energia-ponta").value) || 0,
    diasUteis: Number($("b-dias-uteis").value) || 21,
    horasPonta: Number($("b-horas-ponta").value) || 3,
    margemPotencia: Number($("b-margem-potencia").value) / 100,
    rte: Number($("b-rte").value) / 100,
    dod: Number($("b-dod").value) / 100,
    margemCapacidade: Number($("b-margem-capacidade").value) / 100,
  });

  // Com memória de massa, dimensiona sobre o pico e o pior dia medidos, não sobre a média mensal.
  const picoMedido = Number($("b-mm-pico").value) || 0;
  const energiaDiaMedida = Number($("b-mm-energia-dia").value) || 0;
  if (picoMedido > 0) bess.potenciaRecomendadaKw = picoMedido * (1 + (Number($("b-margem-potencia").value) || 0) / 100);
  if (energiaDiaMedida > 0) {
    bess.capacidadeNominalKwh = energiaDiaMedida / (Number($("b-dod").value) / 100 || 0.9);
    bess.capacidadeFinalKwh = bess.capacidadeNominalKwh * (1 + (Number($("b-margem-capacidade").value) || 0) / 100);
  }
  return bess;
}

function computeBess() {
  atualizarMemoria();
  atualizarUsinaBess(); // antes de ler geração e investimento solar
  atualizarBancoCapacitores(); // depois da usina: o banco considera a geração dela
  $("b-ja-ml-aviso").classList.toggle("hidden", Number($("b-tarifa-ponta-tusd").value) > 0 && Number($("b-tarifa-fora-ponta-tusd").value) > 0);
  const consumoPontaMensal = Number($("b-energia-ponta").value) || 0;
  if (consumoPontaMensal === 0) {
    $("b-solar-comparacao-wrap").classList.add("hidden");
    $("b-result-cards").innerHTML = `<div class="sm:col-span-2 lg:col-span-4 rounded-xl bg-amber-50 border border-amber-200 p-4 text-sm text-amber-800">
      ⚠ Preencha "Energia ponta (kWh/mês)" para calcular os resultados.
    </div>`;
    return;
  }

  const bess = dimensionarBessAtual();
  mostrarDiasDesconsiderados(bess);

  $("b-dimensionamento-out").innerHTML = `
    <div class="flex justify-between"><dt class="text-slate-500">Potência recomendada</dt><dd class="font-semibold">${num(bess.potenciaRecomendadaKw, 1)} kW</dd></div>
    <div class="flex justify-between"><dt class="text-slate-500">Capacidade recomendada</dt><dd class="font-semibold">${num(bess.capacidadeFinalKwh, 1)} kWh</dd></div>
    ${$("b-considerar-bess").checked && $("b-corrigir-reativo").checked && !corrigePorCapacitor() ? `<div class="col-span-2 flex justify-between"><dt class="text-slate-500">Inversor (PCS) mínimo com reativo</dt><dd class="font-semibold">${inversorComReativo(bess.potenciaRecomendadaKw).kvar > 0 ? `${num(inversorComReativo(bess.potenciaRecomendadaKw).kva, 1)} kVA` : "informe os kvar"}</dd></div>` : ""}
  `;

  const modoAquisicao = $("b-modo-aquisicao").value;
  const considerarBess = $("b-considerar-bess").checked;
  const rte = Number($("b-rte").value) / 100 || 0.9;
  const corrigirReativo = $("b-corrigir-reativo").checked;
  // Grid Zero: o BESS prioriza guardar o excedente solar em vez de exportar pra rede, então
  // quase toda a geração vira economia direta. Simultaneidade parcial: só a fração que coincide
  // com consumo instantâneo é usada na hora — o resto vira crédito de compensação (Lei 14.300)
  // pra uso futuro, que este modelo (uma foto mensal, não uma simulação hora a hora) não tenta
  // rastrear — por isso não entra como economia deste mês (visão conservadora).
  const geracaoSolarBruta = $("b-usar-solar").checked ? Number($("b-solar-geracao").value) || 0 : 0;
  const geracaoSolarMensalKwh = geracaoSolarBruta * fracaoSolarContada();
  const ajustes = ajustesTarifaBess();
  mostrarAjustesTarifaBess(ajustes);
  const camposComuns = {
    energiaPontaKwh: consumoPontaMensal,
    energiaForaPontaKwh: Number($("b-energia-fora-ponta").value) || 0,
    demandaContratadaKw: Number($("b-demanda").value) || 0,
    demandaContratadaKwPosBess: demandaPosBess("b-demanda-pos", "b-demanda"),
    // só na Azul (campos escondidos nas outras modalidades podem ter valor antigo — ignora)
    demandaPontaKw: ehAzul("b") ? Number($("b-demanda-ponta").value) || 0 : 0,
    demandaPontaKwPosBess: ehAzul("b") ? demandaPosBess("b-demanda-ponta-pos", "b-demanda-ponta") : 0,
    tarifaDemandaPonta: ajustes.tarifaDemandaPonta,
    tarifaPonta: ajustes.tarifaPonta,
    tarifaForaPonta: ajustes.tarifaForaPonta,
    tarifaDemanda: ajustes.tarifaDemanda,
    demandaMedidaKw: ajustes.demandaMedidaKw,
    demandaMedidaPontaKw: ajustes.demandaMedidaPontaKw,
    fiscal: ajustes.fiscal,
    // reativo excedente = ponta + fora ponta (b-reativo é o de fora ponta; simulações antigas, com
    // um campo só, abrem com o total nele e ponta 0 — mesma conta de antes)
    reativoExcedente: (Number($("b-reativo-ponta").value) || 0) + (Number($("b-reativo").value) || 0),
    multaUltrapassagem: ajustes.multaUltrapassagem,
    iluminacaoPublica: Number($("b-iluminacao").value) || 0,
    outros: Number($("b-outros").value) || 0,
    usarMercadoLivre: $("b-usar-ml").checked && !jaNoMercadoLivre(),
    tarifaMercadoLivre: Number($("b-tarifa-ml").value) || null,
    tarifaTusd: Number($("b-tarifa-tusd").value) || 0,
    tarifaTusdPonta: Number($("b-tarifa-tusd-ponta").value) || 0,
    rte,
    considerarBess,
    corrigirReativo,
    reativoPorCapacitor: corrigePorCapacitor(),
    geracaoSolarMensalKwh,
  };

  const parametrosCenarios = {
    ...camposComuns,
    modoAquisicao,
    investimentoBess: Number($("b-investimento").value) || 0,
    investimentoSolar: geracaoSolarMensalKwh > 0 ? Number($("b-solar-investimento").value) || 0 : 0,
    investimentoCapacitor: investimentoCapacitorDigitado(),
    mensalidadeEaasInicial: Number($("b-mensalidade").value) || 0,
    lucroReal: $("b-lucro-real").checked,
    creditoPisCofinsPercent: Number($("b-credito-piscofins").value) / 100,
    creditoIrpjCsllPercent: Number($("b-credito-irpjcsll").value) / 100,
    horizonteAnos: Number($("b-horizonte").value) || 10,
    reajusteTarifario: Number($("b-reajuste").value) / 100,
    ipca: Number($("b-ipca").value) / 100,
  };
  const cenarios = calcularCenariosGrupoA(parametrosCenarios);
  // o mesmo projeto sem a usina, pra mostrar quanto da economia é dela
  const semSolar = geracaoSolarMensalKwh > 0 ? calcularCenariosGrupoA({ ...parametrosCenarios, geracaoSolarMensalKwh: 0, investimentoSolar: 0 }) : null;
  const comparacao = compararModosSolar(camposComuns, considerarBess);
  mostrarComparacaoModos(comparacao);

  const escada = calcularEscadaReducoesGrupoA(camposComuns);

  // Total exibido = sempre a soma do que está digitado nos dois campos, em qualquer modo de
  // aquisição — diferente de cenarios.investimento, que zera o BESS em EaaS pro cálculo de
  // payback (ali é uma questão econômica; aqui é só transparência de quanto cada parte custa).
  // Se o BESS nem está sendo considerado, o campo dele some da UI — não faz sentido somar um
  // valor que ficou pra trás digitado num campo escondido.
  const investimentoBessDigitado = considerarBess ? Number($("b-investimento").value) || 0 : 0;
  const investimentoSolarDigitado = $("b-usar-solar").checked ? Number($("b-solar-investimento").value) || 0 : 0;
  $("b-investimento-total").value = brl(investimentoBessDigitado + investimentoSolarDigitado + investimentoCapacitorDigitado());

  const desconto = resumoDesconto(camposComuns, ajustes, escada);
  const passosEscada = passosComDesconto(escada.passos, desconto);
  ultimoResultadoBess = { bess, cenarios, escada, passosEscada, desconto, modoAquisicao, semSolar, comparacao };

  const l1 = cenarios.linhas[0];
  const cards = [
    cardHtml("Potência BESS", `${num(bess.potenciaRecomendadaKw, 1)} kW`),
    cardHtml("Capacidade BESS", `${num(bess.capacidadeFinalKwh, 1)} kWh`),
    // Economia de energia (efeito do BESS/ML na conta) — igual nos dois modos de aquisição,
    // não é afetada pela forma de pagamento do equipamento.
    cardHtml("Economia de energia (mês, ano 1)", brl(cenarios.economiaEnergiaMensalAno1)),
  ];
  const capexAParte = [cenarios.investimentoSolar > 0 ? "solar" : null, cenarios.investimentoCapacitor > 0 ? "capacitores" : null].filter(Boolean).join(" + ");
  const paybackLabel = !capexAParte ? "Payback" : modoAquisicao === "eaas" ? `Payback (só ${capexAParte}, CAPEX)` : `Payback (${considerarBess ? "BESS + " : ""}${capexAParte})`;
  if (modoAquisicao === "capex") {
    cards.push(cardHtml(paybackLabel, cenarios.paybackMeses ? `${num(cenarios.paybackMeses, 1)} meses` : "—"));
  } else {
    cards.push(cardHtml("Mensalidade EaaS", brl2(cenarios.lucroReal ? l1.mensalidadeEaasLiquida : l1.mensalidadeEaasNominal)));
    cards.push(cardHtml("Resultado líquido mensal (após mensalidade)", brl2(cenarios.resultadoLiquidoMensalAno1)));
    if (cenarios.lucroReal) {
      cards.push(cardHtml("Mensalidade EaaS (nominal, sem crédito)", brl2(l1.mensalidadeEaasNominal)));
    }
    // O BESS em si não tem payback em EaaS (é mensalidade, não investimento) — mas a usina
    // solar continua sendo CAPEX à parte, então ainda faz sentido mostrar o payback dela sozinha.
    if (cenarios.paybackMeses) {
      cards.push(cardHtml(paybackLabel, `${num(cenarios.paybackMeses, 1)} meses`));
    }
  }
  $("b-result-cards").innerHTML = cards.join("");

  renderChartConta(cenarios.linhas, cenarios.usarMercadoLivre, considerarBess, semSolar?.linhas);
  renderChartEscada(passosEscada);
  mostrarDesconto(desconto);
}

// mesma tabela na tela e na proposta, pra conferir com a fatura
function tabelaDesconto(d) {
  const linha = (l) => [l.rotulo, brl2(l.cheio), brl2(l.desconto), brl2(l.cheio - l.desconto)];
  const total = d.linhas.reduce((s, l) => ({ rotulo: "Total", cheio: s.cheio + l.cheio, desconto: s.desconto + l.desconto }), { rotulo: "Total", cheio: 0, desconto: 0 });
  return { head: ["Item (por mês)", "Sem desconto", "Desconto", "Valor líquido"], body: [...d.linhas.map(linha), linha(total)] };
}

// o que procurar na fatura depende de como a distribuidora lança o desconto
function comoConferirDesconto(d) {
  return d.modo === "credito"
    ? "Na fatura, a coluna Desconto corresponde às linhas de crédito do desconto (valor sem impostos); os itens aparecem com a tarifa cheia."
    : `Na fatura, os itens aparecem com a tarifa já reduzida e o "ICMS sobre subvenção CDE" vem à parte: ${brl2(d.icmsSubvencao)}. A coluna Desconto já está líquida desse ICMS.`;
}

function mostrarDesconto(d) {
  const alvo = $("b-escada-desconto");
  alvo.classList.toggle("hidden", !d);
  if (!d) return;
  const { head, body } = tabelaDesconto(d);
  const celulas = (itens, tag) => itens.map((x, i) => `<${tag} class="px-2 py-1 ${i ? "text-right" : "text-left"}">${x}</${tag}>`).join("");
  alvo.innerHTML = `<p class="text-xs font-bold text-maia-navy mb-2">Desconto de fonte incentivada (${num(d.percentual, 2)}%) — confira com a fatura</p>
    <table class="w-full text-xs"><thead class="text-slate-500"><tr>${celulas(head, "th")}</tr></thead>
    <tbody>${body.map((l, i) => `<tr class="border-t border-slate-100 ${i === body.length - 1 ? "font-bold" : ""}">${celulas(l, "td")}</tr>`).join("")}</tbody></table>
    <p class="text-[11px] text-slate-500 mt-2">${comoConferirDesconto(d)} ${d.semMedida ? "Calculado sobre a demanda contratada: para conferir o valor líquido com a fatura, preencha a demanda medida do mês." : ""} ${textoDesconto(d)}</p>`;
}

// Quanto o desconto de fonte incentivada já tira da conta, hoje e com o projeto. É um benefício
// que o cliente já tem: aparece no estudo, mas não entra como economia do projeto.
function resumoDesconto(campos, ajustes, escada) {
  if (!(ajustes.desconto > 0)) return null;
  const sem = calcularEscadaReducoesGrupoA({ ...campos, tarifaPonta: campos.tarifaPonta + ajustes.abatimentoPonta, fiscal: { ...campos.fiscal, desconto: 0 } }).passos;
  const hoje = sem[0].total - escada.passos[0].total;
  if (!(hoje > 0.01)) return null;

  const { icms, desconto, fatorCredito } = ajustes.fiscal;
  const postos = [
    { nome: campos.demandaPontaKw > 0 ? "Demanda ponta" : null, contratada: campos.demandaPontaKw, medida: campos.demandaMedidaPontaKw, tarifa: campos.tarifaDemandaPonta },
    { nome: campos.demandaPontaKw > 0 ? "Demanda fora ponta" : "Demanda", contratada: campos.demandaContratadaKw, medida: campos.demandaMedidaKw, tarifa: campos.tarifaDemanda },
  ].filter((p) => p.nome && p.contratada > 0);
  let icmsSubvencao = 0;
  const linhas = postos.map((p) => {
    const kw = p.medida ?? p.contratada;
    const c = custoDemandaPosto(p.contratada, [kw], p.tarifa, icms, desconto, fatorCredito);
    icmsSubvencao += desconto * c.utilizada * icms;
    return { rotulo: `${p.nome} (${num(p.contratada, 0)} kW)`, cheio: c.utilizada + c.naoUtilizada, desconto: c.descontoUtilizada + c.descontoNaoUtilizada };
  });
  // Verde: o desconto também abate a parcela de fio da TUSD de ponta
  if (ajustes.abatimentoPonta > 0) {
    const tusd = Number($("b-tarifa-ponta-tusd").value) || 0;
    linhas.push({ rotulo: `TUSD ponta (${num(campos.energiaPontaKwh, 0)} kWh)`, cheio: tusd * campos.energiaPontaKwh, desconto: ajustes.abatimentoPonta * campos.energiaPontaKwh });
    icmsSubvencao += ((ajustes.abatimentoPonta * campos.energiaPontaKwh) / (1 - icms)) * icms;
  }
  return {
    percentual: ajustes.desconto,
    semDesconto: sem[0].total,
    hoje,
    comProjeto: sem.at(-1).total - escada.passos.at(-1).total,
    linhas,
    icmsSubvencao,
    modo: $("b-desconto-modo").value,
    semMedida: postos.some((p) => p.medida == null),
  };
}

const textoDesconto = (d) =>
  `O desconto é de ${brl(d.hoje)} por mês hoje e de ${brl(d.comProjeto)} com o projeto. Já está nos valores acima e não conta como economia do projeto.${d.comProjeto < d.hoje - 0.5 ? " Ele diminui porque a parcela em que incide (demanda ou ponta) é reduzida." : ""}`;

// "cheio" = barra desde o zero; "contexto" = desconto que o cliente já tem (em cinza)
function passosComDesconto(passos, desconto) {
  const marcados = passos.map((p, i) => ({ ...p, cheio: i === 0 || i === passos.length - 1 }));
  if (!desconto) return marcados;
  return [
    { label: "Sem desconto", total: desconto.semDesconto, cheio: true, contexto: true },
    { label: "Desconto incentivado (já tem)", total: passos[0].total, reducao: desconto.hoje, contexto: true },
    ...marcados,
  ];
}

function renderChartEscada(passos) {
  const ctx = $("b-chart-escada");
  if (chartEscada) chartEscada.destroy();

  // Gráfico de "escadinha" (waterfall) simulado com barras empilhadas: um dataset "base"
  // invisível que posiciona o piso de cada barra, e um dataset "valor" visível por cima.
  // O primeiro e o último passo são barras cheias (do zero); os passos intermediários são
  // barras "flutuantes" mostrando só a redução daquele passo específico.
  const base = passos.map((p, i) => (p.cheio ? 0 : Math.min(passos[i - 1].total, p.total)));
  const valor = passos.map((p, i) => (p.cheio ? p.total : Math.abs(passos[i - 1].total - p.total)));
  const cores = passos.map((p, i) => (p.contexto ? "#94a3b8" : p.cheio ? (i === passos.length - 1 ? "#1c75bc" : "#e08e0b") : p.reducao < 0 ? "#dc2626" : "#2f9e44"));

  chartEscada = new Chart(ctx, {
    type: "bar",
    data: {
      labels: passos.map((p) => p.label),
      datasets: [
        { label: "base", data: base, backgroundColor: "rgba(0,0,0,0)", stack: "s" },
        {
          label: "Custo mensal (R$)",
          data: valor,
          backgroundColor: cores,
          stack: "s",
        },
      ],
    },
    options: {
      responsive: true,
      layout: { padding: { top: 24 } },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (ctx2) => {
              if (ctx2.dataset.label === "base") return null;
              const passo = passos[ctx2.dataIndex];
              if (passo.cheio) return `${brl2(passo.total)}/mês`;
              return `${textoVariacao(passo.reducao, brl2)}/mês (total: ${brl2(passo.total)})`;
            },
          },
        },
      },
      scales: { x: { stacked: true }, y: { stacked: true, ticks: { callback: (v) => brl(v) } } },
    },
    // Escreve o valor de cada barra diretamente no gráfico (não só no tooltip), porque a
    // exportação em PDF captura o canvas como imagem estática — sem isso, os números de
    // redução de cada passo só apareceriam passando o mouse, e sumiriam na proposta impressa.
    plugins: [
      {
        id: "escadaLabels",
        afterDatasetsDraw(chart) {
          const meta = chart.getDatasetMeta(1);
          const { ctx: c } = chart;
          c.save();
          c.font = "bold 11px Arial, sans-serif";
          c.textAlign = "center";
          c.fillStyle = "#1e293b";
          meta.data.forEach((bar, i) => {
            const passo = passos[i];
            const texto = passo.cheio ? brl(passo.total) : textoVariacao(passo.reducao, brl);
            c.fillText(texto, bar.x, bar.y - 8);
          });
          c.restore();
        },
      },
    ],
  });
}

function renderChartConta(linhas, usouMercadoLivre, considerarBess = true, linhasSemSolar = null) {
  const ctx = $("b-chart-conta");
  const solar = !!linhasSemSolar;
  const solucao = considerarBess ? ` com BESS${solar ? " + Solar" : ""}` : solar ? " com Solar" : " otimizada";
  const sufixo = `${solucao}${usouMercadoLivre ? " + Mercado Livre" : ""}`;
  const heading = ctx.closest(".rounded-xl")?.querySelector("h2");
  if (heading) heading.textContent = `Conta mensal — Atual vs.${sufixo}`;
  if (chartConta) chartConta.destroy();
  // sem BESS nem migração, "sem solar" seria igual à conta atual
  const intermediaria = solar && (considerarBess || usouMercadoLivre);
  chartConta = new Chart(ctx, {
    type: "line",
    data: {
      labels: linhas.map((l) => `Ano ${l.anoRelativo}`),
      datasets: [
        { label: `Conta atual (${jaNoMercadoLivre() ? "Mercado Livre" : "mercado regulado"})`, data: linhas.map((l) => l.contaAtual), borderColor: "#e08e0b", tension: 0.15 },
        ...(intermediaria
          ? [{ label: `Conta${considerarBess ? " com BESS" : " otimizada"}, sem solar`, data: linhasSemSolar.map((l) => l.contaComBess), borderColor: "#7c8a99", borderDash: [6, 4], tension: 0.15 }]
          : []),
        { label: `Conta${sufixo}`, data: linhas.map((l) => l.contaComBess), borderColor: solar ? "#2f9e44" : "#1c75bc", tension: 0.15 },
      ],
    },
    options: { responsive: true },
  });
}

async function exportarPdfBess() {
  if (!ultimoResultadoBess) return;
  const { bess, cenarios, passosEscada, desconto, modoAquisicao, semSolar, comparacao } = ultimoResultadoBess;
  const cliente = $("b-cliente").value || "Cliente";
  const mlSufixo = cenarios.usarMercadoLivre ? " + Mercado Livre" : "";

  const considerarBess = $("b-considerar-bess").checked;
  const ajustes = ajustesTarifaBess();
  const multaUltrapassagem = ajustes.multaUltrapassagem;
  // com desconto na TUSD ponta, a comparação usa o que o cliente de fato paga
  const comDescontoNaPonta = ajustes.abatimentoPonta > 0;
  const tarifaPonta = comDescontoNaPonta ? ajustes.tarifaPonta : Number($("b-tarifa-ponta").value) || 0;
  const tarifaForaPonta = comDescontoNaPonta ? ajustes.tarifaForaPonta : Number($("b-tarifa-fora-ponta").value) || 0;
  const diagnostico = [
    `Demanda contratada atual: ${textoDemanda("b", "b-demanda", "b-demanda-ponta")}, com consumo de ${num(Number($("b-energia-ponta").value), 0)} kWh/mês no horário de ponta.`,
    ajustes.demandaMedidaKw != null || ajustes.demandaMedidaPontaKw != null
      ? `Demanda medida no mês: ${[ajustes.demandaMedidaPontaKw != null ? `${num(ajustes.demandaMedidaPontaKw, 0)} kW na ponta` : null, ajustes.demandaMedidaKw != null ? `${num(ajustes.demandaMedidaKw, 0)} kW${ehAzul("b") ? " fora ponta" : ""}` : null].filter(Boolean).join(" e ")}.`
      : null,
    // sem a frase se não houver tarifa fora ponta ou se a ponta não for mais cara
    tarifaForaPonta > 0 && tarifaPonta > tarifaForaPonta
      ? `Tarifa de ponta (R$ ${num(tarifaPonta, 4)}/kWh${comDescontoNaPonta ? ", já com o desconto" : ""}) equivalente a ${num(tarifaPonta / tarifaForaPonta, 1)} vezes a tarifa fora de ponta (R$ ${num(tarifaForaPonta, 4)}/kWh), penalizando o uso de energia nesse período.`
      : null,
    multaUltrapassagem > 0 ? `Cliente pagando atualmente ${brl2(multaUltrapassagem)}/mês em multa por ultrapassagem de demanda.` : null,
    Number($("b-reativo-preco").value) > 0 && Number($("b-reativo-qtd-ponta").value) + Number($("b-reativo-qtd-fora").value) > 0
      ? `Reativo excedente faturado: ${num(Number($("b-reativo-qtd-ponta").value), 0)} kVArh na ponta (${brl2(Number($("b-reativo-ponta").value))}) e ${num(Number($("b-reativo-qtd-fora").value), 0)} kVArh fora ponta (${brl2(Number($("b-reativo").value))}) por mês.`
      : null,
    ajustes.desconto > 0 ? `Desconto de fonte incentivada de ${num(ajustes.desconto, 2)}% na demanda${comDescontoNaPonta ? " e na parcela de fio da TUSD de ponta (modalidade Verde)" : ""}, mantido o ICMS sobre o valor descontado. O desconto não alcança multa por ultrapassagem.` : null,
    ajustes.fatorVolume !== 1 ? `Energia do Mercado Livre faturada em ${num(ajustes.volumeMwh, 3)} MWh/mês, volume diferente do consumo medido; a diferença está refletida no custo por kWh.` : null,
    jaNoMercadoLivre()
      ? `Cliente já no Mercado Livre de Energia: TE contratada de R$ ${num(Number($("b-te-ml-atual").value) || Number($("b-tarifa-fora-ponta-te").value), 4)}/kWh, com TUSD de R$ ${num(Number($("b-tarifa-ponta-tusd").value), 4)}/kWh na ponta e R$ ${num(Number($("b-tarifa-fora-ponta-tusd").value), 4)}/kWh fora ponta, além da demanda, cobradas pela distribuidora local.`
      : cenarios.usarMercadoLivre
        ? "Cliente ainda não migrado para o Mercado Livre de energia, pagando tarifas do mercado regulado."
        : "Cliente operando integralmente no ambiente de contratação regulado (ACR).",
  ].filter(Boolean);

  const corrigirReativo = $("b-corrigir-reativo").checked;
  const geracaoSolarBruta = $("b-usar-solar").checked ? Number($("b-solar-geracao").value) || 0 : 0;
  const solarZeroGrid = $("b-solar-modo").value === "zero-grid";
  const solarSimultaneidade = fracaoSolarContada();
  const geracaoSolarMensalKwh = geracaoSolarBruta * solarSimultaneidade;
  const solarModuloWp = Number($("b-solar-modulo-wp").value) || 0;
  const solarModuloQtd = Number($("b-solar-modulo-qtd").value) || 0;
  const solarInversorKw = Number($("b-solar-inversor-kw").value) || 0;
  const solarInversorQtd = Number($("b-solar-inversor-qtd").value) || 0;
  const usina = usinaBess && geracaoSolarBruta > 0 ? usinaBess : null;
  const textoRecargaSolar =
    considerarBess && geracaoSolarBruta > 0 && autoconsumoBess && $("b-solar-modo").value === "zero-grid"
      ? `Pela curva de carga, o sol responde por cerca de ${num(autoconsumoBess.recargaPeloSol * 100, 0)}% da recarga do BESS; o restante é carregado pela rede fora de ponta.`
      : null;

  const escopo = [
    considerarBess
      ? `Instalação de banco de baterias (BESS) de ${num(bess.potenciaRecomendadaKw, 1)} kW / ${num(bess.capacidadeFinalKwh, 1)} kWh para deslocamento de carga na ponta (peak shaving)${multaUltrapassagem > 0 ? ", eliminando a multa por ultrapassagem de demanda" : ""}.`
      : null,
    considerarBess ? `Redução da demanda contratada de ${textoDemanda("b", "b-demanda", "b-demanda-ponta")} para ${textoDemanda("b", $("b-demanda-pos").value.trim() === "" ? "b-demanda" : "b-demanda-pos", $("b-demanda-ponta-pos").value.trim() === "" ? "b-demanda-ponta" : "b-demanda-ponta-pos")}.` : null,
    corrigirReativo && corrigePorCapacitor()
      ? `Correção do fator de potência com banco de capacitores automático${kvarDoBanco() > 0 ? ` de ${num(kvarDoBanco(), 0)} kvar` : ""}, com controlador para não sobrecompensar e reatores antirressonantes conforme estudo de harmônicas, eliminando a cobrança de reativo excedente.`
      : null,
    corrigirReativo && considerarBess && !corrigePorCapacitor() ? `Correção do fator de potência via o próprio inversor do BESS${inversorComReativo(bess.potenciaRecomendadaKw).kvar > 0 ? `, compensando até ${num(inversorComReativo(bess.potenciaRecomendadaKw).kvar, 0)} kvar (inversor de no mínimo ${num(inversorComReativo(bess.potenciaRecomendadaKw).kva, 0)} kVA)` : ""}, eliminando a cobrança de reativo excedente.` : null,
    geracaoSolarBruta > 0
      ? solarZeroGrid
        ? `Geração solar própria estimada em ${num(geracaoSolarBruta, 0)} kWh/mês, em modo Grid Zero (sem injeção na rede)${
            solarSimultaneidade < 0.999
              ? `; pela curva de carga, cerca de ${num(solarSimultaneidade * 100, 0)}% é aproveitado (consumo na hora${considerarBess ? " e carga do BESS" : ""}) e só essa parcela conta na economia.`
              : considerarBess ? " — o BESS armazena o excedente em vez de exportar, aproveitando praticamente toda a geração." : "."
          }`
        : `Geração solar própria estimada em ${num(geracaoSolarBruta, 0)} kWh/mês, com ${num(solarSimultaneidade * 100, 0)}% de aproveitamento${usaAproveitamentoCalculado() ? " (calculado sobre a memória de massa)" : ""}; ${
            jaNoMercadoLivre() || cenarios.usarMercadoLivre
              ? "no Mercado Livre o excedente não gera créditos de compensação e não é contado como economia."
              : "o restante não é contado como economia nesta estimativa."
          }`
      : null,
    usina
      ? `Usina solar fotovoltaica de ${num(usina.dim.potenciaEscolhidaKwp, 1)} kWp (${num(usina.area.numeroModulos, 0)} módulos de ${num(usina.moduloWp, 0)} Wp)${usina.cidade ? ` em ${usina.cidade}` : ""}, irradiação média de ${num(usina.dim.irradiacaoMedia, 2)} kWh/m².dia e perdas de ${num((1 - usina.dim.fatorPerdas) * 100, 1)}%, com área necessária aproximada de ${num(usina.tipo === "solo" ? usina.area.areaNecessariaSolo : usina.area.areaNecessariaTelhado, 0)} m² em ${usina.tipo}.`
      : geracaoSolarBruta > 0 && solarModuloQtd > 0
        ? `Usina solar com ${solarModuloQtd} módulos${solarModuloWp > 0 ? ` de ${num(solarModuloWp, 0)} Wp` : ""}.`
        : null,
    textoRecargaSolar,
    solarInversorQtd > 0 ? `${solarInversorQtd} inversor${solarInversorQtd > 1 ? "es" : ""}${solarInversorKw > 0 ? ` de ${num(solarInversorKw, 1)} kW` : ""}.` : null,
    cenarios.usarMercadoLivre
      ? `Migração para o Mercado Livre de Energia, com energia estimada em R$ ${num(Number($("b-tarifa-ml").value), 4)}/kWh + TUSD de R$ ${num(Number($("b-tarifa-tusd-ponta").value) || Number($("b-tarifa-tusd").value), 4)}/kWh na ponta e R$ ${num(Number($("b-tarifa-tusd").value), 4)}/kWh fora ponta (continua devida à distribuidora local).`
      : null,
    modoAquisicao === "eaas"
      ? "Modelo de assinatura (Energy as a Service) — sem investimento inicial, com mensalidade reajustada anualmente pelo IPCA."
      : "Aquisição do sistema via investimento direto (CAPEX), com propriedade do ativo pelo cliente.",
  ].filter(Boolean);

  // memória de massa: só é citada quando algum número da proposta saiu dela
  const comSolar = geracaoSolarBruta > 0;
  const picoMedido = considerarBess ? Number($("b-mm-pico").value) || 0 : 0;
  const solarPelaCurva = comSolar && usaAproveitamentoCalculado();
  const usaCurva = picoMedido > 0 || solarPelaCurva;
  const fora = diasDesconsiderados(bess);
  const diasFora = fora.dias;
  const sobraFora = fora.calculado ? Math.max(0, ...diasFora.map((x) => x.r)) : 0;
  const faltaFora = fora.calculado ? Math.max(0, ...diasFora.map((x) => x.f)) : 0;
  if (usaCurva) {
    diagnostico.splice(1, 0, `Análise feita sobre a curva de carga medida do cliente (memória de massa)${descricaoMemoria()}.${picoMedido > 0 ? ` Pico medido na ponta de ${num(picoMedido, 0)} kW e ${diasFora.length ? "energia diária de projeto" : "maior consumo diário"} na ponta de ${num(Number($("b-mm-energia-dia").value), 0)} kWh.` : ""}${diasFora.length ? ` O dimensionamento do BESS não considera ${diasFora.length} ${diasFora.length === 1 ? "dia" : "dias"} acima desse padrão${diasFora.length <= 10 ? `: ${diasFora.map((x) => dataBr(x.d)).join(", ")}` : " (lista na seção 4)"}.` : ""}`);
  }

  let parcelaSolar = semSolar ? cenarios.economiaEnergiaMensalAno1 - semSolar.economiaEnergiaMensalAno1 : 0;
  if (cenarios.economiaEnergiaMensalAno1 - parcelaSolar < 1) parcelaSolar = 0; // toda a economia é solar: não repete
  const nomeUsina = `usina solar fotovoltaica${usina ? ` de ${num(usina.dim.potenciaEscolhidaKwp, 1)} kWp` : ""} em modo ${solarZeroGrid ? "Grid Zero" : "simultaneidade parcial"}`;
  const solucao = [considerarBess ? "armazenamento de energia (BESS)" : null, comSolar ? nomeUsina : null].filter(Boolean).join(" combinado a uma ");
  const resumoExecutivo =
    (solucao
      ? `Esta proposta apresenta a solução de ${considerarBess ? solucao : `geração própria com uma ${solucao}`} para as instalações de ${cliente}. `
      : `Esta proposta apresenta uma solução de otimização do consumo elétrico nas instalações de ${cliente}. `) +
    `A economia de energia estimada é de ${brl2(cenarios.economiaEnergiaMensalAno1)}/mês${parcelaSolar > 0 ? `, dos quais ${brl2(parcelaSolar)} vêm da geração solar` : ""}.` +
    (usaCurva ? " Os cálculos usam a curva de carga medida no próprio cliente (memória de massa)." : "");

  const premissas = [
    usaCurva ? `Curva de carga (memória de massa da distribuidora)${descricaoMemoria()}${Number($("b-mm-fator").value) && Number($("b-mm-fator").value) !== 1 ? `, ajustada à fatura pelo fator ${num(Number($("b-mm-fator").value), 4)}` : ""}.` : null,
    diasFora.length
      ? `Os dias listados em "Dias não considerados no dimensionamento do BESS" ficam fora do cálculo, por terem consumo ou demanda na ponta acima do adotado no projeto.${sobraFora >= 1 ? ` Em dias como esses a bateria não atende toda a ponta: ainda são comprados da distribuidora até ${num(faltaFora, 0)} kWh por dia, com demanda de até ${num(sobraFora, 0)} kW na ponta, considerando controle que reparte a descarga pelas horas de ponta. A economia estimada não desconta esse custo.` : ""}`
      : null,
    considerarBess
      ? picoMedido > 0
        ? `BESS: potência definida pelo pico medido na ponta e capacidade pela ${diasFora.length ? "energia diária de projeto" : "maior energia consumida em um dia"} na ponta, com as margens de projeto; eficiência de ciclo de ${num(Number($("b-rte").value), 0)}% e profundidade de descarga de ${num(Number($("b-dod").value), 0)}%.`
        : `BESS: dimensionado pelo consumo mensal na ponta, com eficiência de ciclo de ${num(Number($("b-rte").value), 0)}% e profundidade de descarga de ${num(Number($("b-dod").value), 0)}%.`
      : null,
    solarPelaCurva
      ? `Aproveitamento solar: curva de carga cruzada, intervalo a intervalo, com a geração prevista para um dia médio de cada mês${considerarBess && solarZeroGrid ? ", incluindo a recarga do BESS pelo excedente até a ponta seguinte" : ""}.`
      : comSolar
        ? `Aproveitamento solar de ${num(solarSimultaneidade * 100, 0)}% adotado como premissa.`
        : null,
    usina ? `Irradiação solar: ${usina.cidade ? `NASA POWER para ${usina.cidade}` : "valores de referência de São Paulo"}; perdas do sistema de ${num((1 - usina.dim.fatorPerdas) * 100, 1)}%.` : null,
    `Consumo, demanda e tarifas conforme os dados de fatura informados; reajuste tarifário de ${num(Number($("b-reajuste").value), 1)}% ao ano no horizonte de ${cenarios.linhas.length} anos.`,
  ].filter(Boolean);

  const notasComparacao = comparacao
    ? [
        `Tamanho máximo: a maior usina em que pelo menos ${num(comparacao.meta, 0)}% da geração ainda é aproveitada, conforme a memória de massa.`,
        comparacao.considerarBess
          ? "Grid Zero: sem injeção na rede. Aproveita o consumo na hora e o excedente que recarrega o BESS; o restante é cortado."
          : "Grid Zero: sem injeção na rede. Aproveita o consumo na hora; o excedente é cortado.",
        `Simultaneidade parcial: aproveita só o consumo na hora; o excedente vai para a rede e ${jaNoMercadoLivre() || cenarios.usarMercadoLivre ? "no Mercado Livre não gera créditos de compensação" : "eventuais créditos não foram valorados"}.`,
        textoUsinaProposta(comparacao),
      ].filter(Boolean)
    : [];

  const doisDecimais = (n) => (Number(n) || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const tabelasExtras = [
    comparacao ? { titulo: "Tamanho máximo da usina: Grid Zero x Simultaneidade parcial", ...tabelaComparacao(comparacao), notas: notasComparacao } : null,
    desconto ? { titulo: `Desconto de fonte incentivada (${num(desconto.percentual, 2)}%) - por mês`, ...tabelaDesconto(desconto), notas: [comoConferirDesconto(desconto), textoDesconto(desconto).replace("nos valores acima", "nos valores desta proposta")] } : null,
    diasFora.length
      ? {
          titulo: "Dias não considerados no dimensionamento do BESS",
          head: ["Dia", "Energia na ponta (kWh)", "Pico na ponta (kW)", "Não atendido pela bateria (kWh)", "Demanda que sobra (kW)"],
          body: diasFora.map((x) => [dataBr(x.d), num(x.e, 0), num(x.p, 0), fora.calculado ? num(x.f, 0) : "—", fora.calculado ? num(x.r, 0) : "—"]),
        }
      : null,
    { titulo: "Como os números foram calculados", notas: premissas },
    usina ? { titulo: "Geração solar estimada mês a mês", head: ["Mês", "Irradiação (kWh/m².dia)", "Geração (kWh)"], body: MESES.map((mes, i) => [mes, doisDecimais(usina.irradiacaoMensal[i]), num(usina.dim.geracaoMensal[i], 0)]) } : null,
  ].filter(Boolean);

  const nomeSolucao = `${considerarBess ? " com BESS" : ""}${comSolar ? (considerarBess ? " + Solar" : " com Solar") : ""}`;
  const tabelaFinanceira = [
    [`Conta atual (mensal, ${jaNoMercadoLivre() ? "Mercado Livre" : "mercado regulado"})`, brl2(cenarios.linhas[0].contaAtual)],
    [`Conta otimizada${nomeSolucao}${mlSufixo} — só energia (mensal)`, brl2(cenarios.linhas[0].contaAtual - cenarios.economiaEnergiaMensalAno1)],
    ["Economia de energia estimada (mensal)", brl2(cenarios.economiaEnergiaMensalAno1)],
    ...(desconto ? [["Desconto de fonte incentivada já aplicado na conta atual (mensal, não é economia do projeto)", brl2(desconto.hoje)]] : []),
    ...(parcelaSolar > 0 ? [["Parcela da usina solar nessa economia (mensal)", brl2(parcelaSolar)]] : []),
    ["Economia de energia acumulada (ano 1)", brl(cenarios.linhas[0].economiaEnergiaAnual)],
    [`Economia de energia total (${cenarios.linhas.length} anos)`, brl(cenarios.economiaEnergiaTotalHorizonte)],
  ];
  // Sempre mostra o investimento digitado (BESS + Solar), em qualquer modo de aquisição — por
  // transparência, mesmo que em EaaS o BESS não conte pro payback (ver nota no card da UI). Se o
  // BESS nem está sendo considerado, o campo dele já some da UI — não mostra na proposta também.
  const investimentoBessDigitado = considerarBess ? Number($("b-investimento").value) || 0 : 0;
  const investimentoSolarDigitado = $("b-usar-solar").checked ? Number($("b-solar-investimento").value) || 0 : 0;
  const investimentoCap = investimentoCapacitorDigitado();
  if (investimentoBessDigitado > 0 || investimentoSolarDigitado > 0 || investimentoCap > 0) {
    if (considerarBess) tabelaFinanceira.push(["Investimento BESS", brl(investimentoBessDigitado)]);
    if (investimentoSolarDigitado > 0) tabelaFinanceira.push(["Investimento Solar (usina própria)", brl(investimentoSolarDigitado)]);
    if (investimentoCap > 0) tabelaFinanceira.push(["Investimento banco de capacitores", brl(investimentoCap)]);
    if (investimentoSolarDigitado > 0 || investimentoCap > 0) tabelaFinanceira.push(["Investimento total", brl(investimentoBessDigitado + investimentoSolarDigitado + investimentoCap)]);
  }
  if (modoAquisicao === "capex") {
    tabelaFinanceira.push(["Tempo de retorno (payback)", cenarios.paybackMeses ? `${num(cenarios.paybackMeses, 1)} meses` : "—"]);
  } else {
    tabelaFinanceira.push(["Mensalidade EaaS (nominal)", brl2(cenarios.linhas[0].mensalidadeEaasNominal)]);
    if (cenarios.lucroReal) {
      tabelaFinanceira.push(["Mensalidade líquida (Lucro Real)", brl2(cenarios.linhas[0].mensalidadeEaasLiquida)]);
    }
    tabelaFinanceira.push(["Resultado líquido mensal (economia − mensalidade)", brl2(cenarios.resultadoLiquidoMensalAno1)]);
    tabelaFinanceira.push([`Resultado líquido total (${cenarios.linhas.length} anos)`, brl(cenarios.resultadoLiquidoTotalHorizonte)]);
    if (cenarios.paybackMeses) {
      const aParte = [cenarios.investimentoSolar > 0 ? "solar" : null, cenarios.investimentoCapacitor > 0 ? "em capacitores" : null].filter(Boolean).join(" e ");
      tabelaFinanceira.push([`Tempo de retorno do investimento ${aParte} (payback)`, `${num(cenarios.paybackMeses, 1)} meses`]);
    }
  }

  await gerarPropostaPdf({
    subtitulo: `Projeto de Eficiência Energética${considerarBess ? " + BESS" : ""}${comSolar ? " + Solar" : ""}${mlSufixo}`,
    codigoProposta: $("b-proposta-codigo").value || "—",
    cliente,
    responsavelNome: $("b-responsavel-nome").value,
    responsavelCargo: $("b-responsavel-cargo").value,
    email: $("b-email").value,
    resumoExecutivo,
    diagnostico,
    escopo,
    tabelaFinanceira,
    graficoCanvas: $("b-chart-conta"),
    graficoSecundario: $("b-chart-escada"),
    tabelaSecundaria: {
      titulo: "Escadinha de reduções — de onde vem a economia mensal",
      head: ["Passo", "Variação no passo", "Custo mensal acumulado"],
      body: passosEscada.map((p) => [p.label, p.cheio ? "—" : textoVariacao(p.reducao, brl2), brl2(p.total)]),
    },
    tabelasExtras,
    investimentoTotal: cenarios.investimento,
    investimentoTexto: modoAquisicao === "capex" && !(cenarios.investimento > 0) ? "A definir" : null,
    formaPagamento:
      modoAquisicao === "capex"
        ? $("b-forma-pagamento").value
        : cenarios.investimentoSolar > 0 || cenarios.investimentoCapacitor > 0
          ? `Assinatura mensal (EaaS) para o BESS — ${[cenarios.investimentoSolar > 0 ? "usina solar" : null, cenarios.investimentoCapacitor > 0 ? "banco de capacitores" : null].filter(Boolean).join(" e ")} à parte: ${$("b-forma-pagamento").value}`
          : "Assinatura mensal (EaaS) — sem investimento inicial",
    prazoExecucaoDias: $("b-prazo-execucao").value || "—",
    validadeDias: $("b-validade-proposta").value || "—",
    observacoes: $("b-observacoes").value,
    cronograma: [
      `engenharia de detalhamento, dimensionamento final${comSolar ? ", trâmites com a distribuidora" : ""} e compra de equipamentos.`,
      considerarBess ? "instalação física do banco de baterias e integração com o quadro elétrico, sem interromper a operação." : null,
      comSolar ? `instalação da usina solar (estrutura, módulos e inversores)${solarZeroGrid ? " e do controle de injeção zero" : ""}.` : null,
      considerarBess
        ? `comissionamento, testes de descarga na ponta${comSolar ? " e de geração solar" : ""} e configuração do sistema de controle${comSolar && solarZeroGrid ? ", priorizando a recarga da bateria com o excedente solar" : ""}.`
        : `comissionamento, testes${comSolar ? " de geração solar" : ""} e entrega técnica.`,
      "acompanhamento da conta de energia e relatório mensal de economia gerada.",
    ]
      .filter(Boolean)
      .map((etapa, i) => `Etapa ${i + 1}: ${etapa}`),
    notaRodape: [
      "Estimativas baseadas em dados informados pelo cliente.",
      considerarBess ? "A efetividade do BESS em cobrir a energia de ponta decai ao longo da vida útil da bateria, conforme premissa técnica do fabricante." : null,
      comSolar ? "A geração solar usa irradiação média de longo prazo e varia com o clima; o aproveitamento calculado considera um dia solar médio por mês, sem variação de nuvens, e pode ficar abaixo do estimado." : null,
      modoAquisicao === "eaas" ? "O crédito tributário sobre a mensalidade EaaS (Lucro Real) é uma estimativa e depende do enquadramento fiscal real do cliente — consulte a contabilidade dele antes de apresentar como garantido." : null,
      "Não substitui análise técnica detalhada.",
    ]
      .filter(Boolean)
      .join(" "),
    fileName: `proposta-bess-${(cliente || "cliente").replace(/\s+/g, "-").toLowerCase()}.pdf`,
  });
}

// ============================================================
// MIGRAÇÃO GRUPO B → GRUPO A (aumento de carga + Mercado Livre)
// ============================================================
let migracaoInited = false;
let chartMigracao;
let ultimoResultadoMigracao = null;

function initMigracao() {
  if (migracaoInited) return;
  migracaoInited = true;

  $("m-proposta-codigo").placeholder = "Gerado ao salvar ou gerar o PDF";

  $("m-usar-ml").addEventListener("change", () => {
    $("m-ml-fields").classList.toggle("hidden", !$("m-usar-ml").checked);
    computeMigracao();
  });

  $("m-usar-solar").addEventListener("change", () => {
    $("m-solar-fields").classList.toggle("hidden", !$("m-usar-solar").checked);
    computeMigracao();
  });

  $("m-carga-tipo").addEventListener("change", () => {
    $("m-carga-outro-wrap").classList.toggle("hidden", $("m-carga-tipo").value !== "Outro");
    computeMigracao();
  });

  // Precisa ser registrado ANTES do listener genérico abaixo — mesmo motivo do painel BESS.
  ligarSomaTusdTe("m-tarifa-ponta-tusd", "m-tarifa-ponta-te", "m-tarifa-ponta");
  ligarSomaTusdTe("m-tarifa-fora-ponta-tusd", "m-tarifa-fora-ponta-te", "m-tarifa-fora-ponta");
  espelharCampo("m-tarifa-ponta-tusd", "m-tarifa-tusd-ponta");
  espelharCampo("m-tarifa-fora-ponta-tusd", "m-tarifa-tusd");

  document.querySelectorAll("#painel-migracao input, #painel-migracao select").forEach((el) => {
    el.addEventListener("input", computeMigracao);
  });

  carregarDistribuidorasAneel("lista-distribuidoras-aneel-m");
  const camposAneelMigracao = {
    distribuidoraId: "m-aneel-distribuidora",
    subgrupoId: "m-aneel-subgrupo",
    modalidadeId: "m-aneel-modalidade",
    statusId: "m-aneel-status",
    ufId: "m-aneel-uf",
    icmsId: "m-aneel-icms",
    pisCofinsId: "m-aneel-piscofins",
    tarifaPontaId: "m-tarifa-ponta",
    tarifaForaPontaId: "m-tarifa-fora-ponta",
    tarifaDemandaId: "m-tarifa-demanda",
    tarifaDemandaPontaId: "m-tarifa-demanda-ponta",
    tarifaTusdId: "m-tarifa-tusd",
    tarifaTusdPontaId: "m-tarifa-tusd-ponta",
    tePontaId: "m-tarifa-ponta-te",
    tusdPontaId: "m-tarifa-ponta-tusd",
    teForaPontaId: "m-tarifa-fora-ponta-te",
    tusdForaPontaId: "m-tarifa-fora-ponta-tusd",
  };
  $("m-aneel-modalidade").addEventListener("change", () => {
    atualizarCamposModalidade("m");
    computeMigracao();
  });
  atualizarCamposModalidade("m");
  ["m-aneel-distribuidora", "m-aneel-subgrupo", "m-aneel-modalidade"].forEach((id) => {
    $(id).addEventListener("change", () => buscarTarifaAneel({ ...camposAneelMigracao, onDone: computeMigracao }));
  });
  $("m-aneel-uf").addEventListener("change", () => {
    if (!$("m-aneel-icms").dataset.touched) {
      $("m-aneel-icms").value = ICMS_REFERENCIA_POR_UF[$("m-aneel-uf").value] ?? "";
    }
    aplicarImpostoTarifaAneel(camposAneelMigracao);
    computeMigracao();
  });
  ["m-aneel-icms", "m-aneel-piscofins"].forEach((id) => {
    $(id).addEventListener("input", () => {
      $(id).dataset.touched = "1";
      aplicarImpostoTarifaAneel(camposAneelMigracao);
      computeMigracao();
    });
  });

  $("m-export-pdf").addEventListener("click", () => exportarERegistrar(exportarPdfMigracao, () => ultimoResultadoMigracao, "migracao", "painel-migracao", "m-cliente", "m-salvar-status"));
  $("m-salvar").addEventListener("click", () => salvarSimulacao("migracao", "painel-migracao", "m-cliente", "m-salvar-status"));

  computeMigracao();
}

function computeMigracao() {
  const consumoAtualKwh = Number($("m-consumo-atual").value) || 0;
  if (consumoAtualKwh === 0) {
    $("m-result-cards").innerHTML = `<div class="sm:col-span-2 lg:col-span-4 rounded-xl bg-amber-50 border border-amber-200 p-4 text-sm text-amber-800">
      ⚠ Preencha "Consumo atual (kWh/mês)" para calcular os resultados.
    </div>`;
    return;
  }

  const investimento = calcularInvestimentoMigracao({
    transformador: Number($("m-transformador").value) || 0,
    obraCivil: Number($("m-obra-civil").value) || 0,
    projetoArt: Number($("m-projeto-art").value) || 0,
    medicaoProtecao: Number($("m-medicao-protecao").value) || 0,
    taxaDistribuidora: Number($("m-taxa-distribuidora").value) || 0,
    outros: Number($("m-investimento-outros").value) || 0,
    cargaValor: Number($("m-carga-valor").value) || 0,
  });
  $("m-out-investimento").textContent = brl(investimento.total);

  const cenarios = calcularCenariosMigracao({
    consumoAtualKwh,
    tarifaGrupoBAtual: Number($("m-tarifa-grupob").value) || 0,
    energiaPontaKwhProjetado: Number($("m-energia-ponta").value) || 0,
    energiaForaPontaKwhProjetado: Number($("m-energia-fora-ponta").value) || 0,
    demandaContratadaKw: Number($("m-demanda").value) || 0,
    demandaPontaKw: ehAzul("m") ? Number($("m-demanda-ponta").value) || 0 : 0,
    tarifaDemandaPonta: ehAzul("m") ? Number($("m-tarifa-demanda-ponta").value) || 0 : 0,
    tarifaPonta: Number($("m-tarifa-ponta").value) || 0,
    tarifaForaPonta: Number($("m-tarifa-fora-ponta").value) || 0,
    tarifaDemanda: Number($("m-tarifa-demanda").value) || 0,
    reativoExcedente: (Number($("m-reativo-ponta").value) || 0) + (Number($("m-reativo").value) || 0),
    multaUltrapassagem: Number($("m-multa-ultrapassagem").value) || 0,
    iluminacaoPublica: Number($("m-iluminacao").value) || 0,
    outros: Number($("m-outros").value) || 0,
    usarMercadoLivre: $("m-usar-ml").checked,
    tarifaMercadoLivre: Number($("m-tarifa-ml").value) || null,
    tarifaTusd: Number($("m-tarifa-tusd").value) || 0,
    tarifaTusdPonta: Number($("m-tarifa-tusd-ponta").value) || 0,
    geracaoSolarMensalKwh: $("m-usar-solar").checked ? Number($("m-solar-geracao").value) || 0 : 0,
    investimentoMigracao: investimento.total,
    horizonteAnos: Number($("m-horizonte").value) || 10,
    reajusteTarifario: Number($("m-reajuste").value) / 100,
  });

  ultimoResultadoMigracao = { investimento, cenarios };

  const l1 = cenarios.linhas[0];
  const favoravel = l1.economiaMensal >= 0;
  $("m-result-cards").innerHTML = `
    ${cardHtml("Conta atual (Grupo B hoje)", brl2(cenarios.contaAtualGrupoB.total))}
    ${cardHtml("Grupo B projetado (mesmo consumo)", brl2(l1.contaGrupoBProjetada))}
    ${cardHtml(`Grupo A projetado${cenarios.usarMercadoLivre ? " + ML" : ""}`, brl2(l1.contaGrupoAProjetada))}
    ${cardHtml(favoravel ? "Economia mensal com a migração" : "Custo extra mensal da migração", brl2(Math.abs(l1.economiaMensal)))}
  `;

  renderChartMigracao(cenarios.linhas, cenarios.usarMercadoLivre);
}

function renderChartMigracao(linhas, usouMercadoLivre) {
  const ctx = $("m-chart-conta");
  const heading = ctx.closest(".rounded-xl")?.querySelector("h2");
  if (heading) heading.textContent = `Conta mensal — Grupo B vs. Grupo A${usouMercadoLivre ? " + Mercado Livre" : ""} (mesmo consumo projetado)`;
  if (chartMigracao) chartMigracao.destroy();
  chartMigracao = new Chart(ctx, {
    type: "line",
    data: {
      labels: linhas.map((l) => `Ano ${l.anoRelativo}`),
      datasets: [
        { label: "Conta como Grupo B", data: linhas.map((l) => l.contaGrupoBProjetada), borderColor: "#e08e0b", tension: 0.15 },
        { label: `Conta como Grupo A${usouMercadoLivre ? " + Mercado Livre" : ""}`, data: linhas.map((l) => l.contaGrupoAProjetada), borderColor: "#1c75bc", tension: 0.15 },
      ],
    },
    options: { responsive: true },
  });
}

async function exportarPdfMigracao() {
  if (!ultimoResultadoMigracao) return;
  const { investimento, cenarios } = ultimoResultadoMigracao;
  const cliente = $("m-cliente").value || "Cliente";
  const mlSufixo = cenarios.usarMercadoLivre ? " + Mercado Livre" : "";
  const l1 = cenarios.linhas[0];
  const cargaTipo = $("m-carga-tipo").value === "Outro" ? $("m-carga-outro").value || "Carga" : $("m-carga-tipo").value;
  const temCarga = investimento.cargaValor > 0;
  const cargaPotencia = Number($("m-carga-potencia").value) || 0;
  const transformadorPotencia = Number($("m-transformador-potencia").value) || 0;
  const geracaoSolar = $("m-usar-solar").checked ? Number($("m-solar-geracao").value) || 0 : 0;

  const diagnostico = [
    `Consumo atual (Grupo B, baixa tensão): ${num(Number($("m-consumo-atual").value), 0)} kWh/mês, sem demanda contratada.`,
    `Com o aumento de carga projetado${temCarga ? ` (motivado por ${cargaTipo.toLowerCase()})` : ""}, o consumo passa a ${num(cenarios.consumoProjetadoTotal, 0)} kWh/mês (${num(Number($("m-energia-ponta").value), 0)} kWh na ponta + ${num(Number($("m-energia-fora-ponta").value), 0)} kWh fora ponta) e demanda de ${textoDemanda("m", "m-demanda", "m-demanda-ponta")} — acima do que a ligação em baixa tensão comporta com bom custo-benefício.`,
    cenarios.usarMercadoLivre
      ? "Cenário já considera a migração para o Mercado Livre de Energia junto com a mudança de grupo tarifário."
      : "Cenário calculado no mercado regulado (ACR); o Mercado Livre pode ampliar a economia (ver observações).",
  ];

  const escopo = [
    `Migração da unidade consumidora de Grupo B para Grupo A (alta tensão), com nova demanda contratada de ${textoDemanda("m", "m-demanda", "m-demanda-ponta")}${ehAzul("m") ? " (modalidade Azul)" : ""}.`,
    `Construção de subestação/cabine primária própria: transformador${transformadorPotencia > 0 ? ` de ${num(transformadorPotencia, 0)} kVA` : ""}, obra civil, projeto elétrico/ART, medição e proteção, e conexão junto à distribuidora.`,
    temCarga ? `Fornecimento e instalação de ${cargaTipo.toLowerCase()}${cargaPotencia > 0 ? ` de ${num(cargaPotencia, 1)} kW` : ""}, preço final incluso no investimento total desta proposta.` : null,
    geracaoSolar > 0 ? `Usina solar com geração estimada de ${num(geracaoSolar, 0)} kWh/mês, considerada igualmente nos dois cenários da comparação abaixo (abate o consumo no Grupo B e a energia fora ponta no Grupo A).` : null,
    `Comparação de tarifas no mesmo nível de consumo projetado${geracaoSolar > 0 ? " (já com a geração solar)" : ""}: Grupo B ficaria em ${brl2(l1.contaGrupoBProjetada)}/mês, Grupo A${mlSufixo} em ${brl2(l1.contaGrupoAProjetada)}/mês.`,
  ].filter(Boolean);

  const tabelaFinanceira = [
    ["Conta atual (Grupo B, consumo de hoje)", brl2(cenarios.contaAtualGrupoB.total)],
    ["Conta Grupo B no consumo projetado (referência)", brl2(l1.contaGrupoBProjetada)],
    [`Conta Grupo A no consumo projetado${mlSufixo}`, brl2(l1.contaGrupoAProjetada)],
    [l1.economiaMensal >= 0 ? "Economia mensal com a migração" : "Custo extra mensal da migração", brl2(Math.abs(l1.economiaMensal))],
    [`Resultado total (${cenarios.linhas.length} anos)`, brl(cenarios.economiaTotalHorizonte)],
    ...(temCarga ? [[`${cargaTipo} (fornecimento + instalação)`, brl(investimento.cargaValor)]] : []),
    ["Investimento de conexão (subestação)", brl(investimento.total - investimento.cargaValor)],
    ["Investimento total (carga + subestação)", brl(investimento.total)],
    ["Payback do investimento total", cenarios.paybackMeses ? `${num(cenarios.paybackMeses, 1)} meses` : "—"],
  ];

  await gerarPropostaPdf({
    subtitulo: `Migração Grupo B para Grupo A${mlSufixo}`,
    codigoProposta: $("m-proposta-codigo").value || "—",
    cliente,
    responsavelNome: $("m-responsavel-nome").value,
    responsavelCargo: $("m-responsavel-cargo").value,
    email: $("m-email").value,
    resumoExecutivo: `Esta proposta avalia a migração de ${cliente} do Grupo B para o Grupo A diante do aumento de carga projetado${temCarga ? ` (${cargaTipo.toLowerCase()})` : ""}, comparando o custo de energia nos dois grupos tarifários no mesmo nível de consumo e o retorno do investimento total necessário (carga + conexão).`,
    diagnostico,
    escopo,
    tabelaFinanceira,
    graficoCanvas: $("m-chart-conta"),
    investimentoTotal: investimento.total,
    formaPagamento: $("m-forma-pagamento").value,
    prazoExecucaoDias: $("m-prazo-execucao").value || "—",
    validadeDias: $("m-validade-proposta").value || "—",
    observacoes: $("m-observacoes").value,
    cronograma: [
      "Etapa 1: projeto elétrico da subestação, ART e solicitação de acesso junto à distribuidora.",
      "Etapa 2: fornecimento e instalação do transformador e obra civil da cabine primária.",
      temCarga ? `Etapa 3: fornecimento e instalação de ${cargaTipo.toLowerCase()}.` : null,
      `Etapa ${temCarga ? 4 : 3}: montagem da medição e proteção, vistoria e energização pela distribuidora.`,
      `Etapa ${temCarga ? 5 : 4}: acompanhamento da primeira fatura como Grupo A e ajuste fino da demanda contratada.`,
    ].filter(Boolean),
    notaRodape:
      "Comparação construída a partir das regras gerais de tarifação Grupo B/Grupo A e Mercado Livre — não há uma planilha de referência específica para este cenário; os valores de tarifa e investimento devem ser ajustados caso a caso com a distribuidora local e um orçamento de engenharia. Não substitui análise técnica detalhada nem estudo de acesso junto à distribuidora.",
    fileName: `proposta-migracao-${(cliente || "cliente").replace(/\s+/g, "-").toLowerCase()}.pdf`,
  });
}

// ---------- Carregador veicular: dimensionamento elétrico (NBR 5410) ----------
let carregadorInited = false;
let ultimoResultadoCarregador = null;

function initCarregador() {
  if (carregadorInited) return;
  carregadorInited = true;

  $("c-ficha-codigo").placeholder = "Gerado ao salvar ou gerar o PDF";

  document.querySelectorAll("#painel-carregador input, #painel-carregador select").forEach((el) => {
    el.addEventListener("input", computeCarregador);
  });

  // Enterrado usa solo a 20°C como referência; os demais métodos usam ar a 30°C — atualiza o
  // padrão do campo de temperatura ao trocar de método, a menos que o usuário já tenha digitado
  // um valor próprio (mesmo padrão usado no campo de ICMS por UF).
  $("c-temperatura").addEventListener("input", () => ($("c-temperatura").dataset.touched = "1"));
  $("c-metodo").addEventListener("change", () => {
    if (!$("c-temperatura").dataset.touched) $("c-temperatura").value = $("c-metodo").value === "D" ? 20 : 30;
    computeCarregador();
  });

  $("c-export-pdf").addEventListener("click", () => exportarERegistrar(exportarPdfCarregador, () => ultimoResultadoCarregador, "carregador", "painel-carregador", "c-cliente", "c-salvar-status"));
  $("c-salvar").addEventListener("click", () => salvarSimulacao("carregador", "painel-carregador", "c-cliente", "c-salvar-status"));

  computeCarregador();
}

function computeCarregador() {
  const potenciaKw = Number($("c-potencia").value) || 0;
  if (potenciaKw === 0) {
    $("c-result-cards").innerHTML = `<div class="sm:col-span-2 lg:col-span-4 rounded-xl bg-amber-50 border border-amber-200 p-4 text-sm text-amber-800">
      ⚠ Preencha a "Potência do carregador (kW)" para calcular o dimensionamento.
    </div>`;
    $("c-condutores").innerHTML = "";
    $("c-protecoes").innerHTML = "";
    $("c-avisos").innerHTML = "";
    ultimoResultadoCarregador = null;
    return;
  }

  const r = calcularDimensionamentoEletrico({
    potenciaKw,
    tensaoV: Number($("c-tensao").value) || 220,
    tipoLigacao: $("c-ligacao").value,
    fatorPotencia: Number($("c-fp").value) || 0.98,
    fatorContinuidade: Number($("c-fator-continuidade").value) || 1.25,
    material: $("c-material").value,
    distanciaM: Number($("c-distancia").value) || 0,
    quedaMaxPercent: Number($("c-queda-max").value) || 4,
    metodoInstalacao: $("c-metodo").value,
    temperaturaAmbiente: Number($("c-temperatura").value),
    circuitosAgrupados: Number($("c-agrupamento").value) || 1,
    carregadorTemProtecaoInterna: $("c-dr-interno").value === "sim",
  });

  $("c-result-cards").innerHTML = `
    ${cardHtml("Corrente de projeto", `${num(r.correnteProjeto, 1)} A`)}
    ${cardHtml("Seção do cabo (fase)", `${r.secaoFaseMm2} mm² (${MATERIAIS_CONDUTOR_LABEL[r.material]})`)}
    ${cardHtml("Disjuntor recomendado", `${r.disjuntorA} A · curva ${r.disjuntorCurva}`)}
    ${cardHtml("Queda de tensão calculada", `${num(r.quedaTensaoPercent, 2)}%`)}
  `;

  $("c-condutores").innerHTML = `
    ${linhaHtml("Material do condutor", MATERIAIS_CONDUTOR_LABEL[r.material])}
    ${linhaHtml("Corrente nominal do carregador", `${num(r.correnteNominal, 1)} A`)}
    ${linhaHtml(`Corrente de projeto (carga contínua, ×${num(r.fatorContinuidade, 2)})`, `${num(r.correnteProjeto, 1)} A`)}
    ${linhaHtml("Fator de correção (temp. × agrupamento)", num(r.fatorTemp * r.fatorAgrup, 2))}
    ${linhaHtml("Seção do cabo — fase", `${r.secaoFaseMm2} mm²`)}
    ${linhaHtml("Seção do cabo — neutro", `${r.secaoNeutroMm2} mm²`)}
    ${linhaHtml("Seção do cabo — terra (PE)", `${r.secaoTerraMm2} mm²`)}
    ${linhaHtml("Capacidade de condução corrigida (Iz)", `${num(r.capacidadeCaboA, 1)} A`)}
    ${linhaHtml("Eletroduto recomendado", r.eletroduto)}
  `;

  $("c-protecoes").innerHTML = `
    ${linhaHtml("Disjuntor", `${r.disjuntorA} A, curva ${r.disjuntorCurva}`)}
    ${linhaHtml("DPS", `Classe ${r.dps.classe} · Uc ${r.dps.ucV} V · In ${r.dps.inKa} kA · Imáx ${r.dps.imaxKa} kA`)}
    ${linhaHtml("DR (proteção diferencial-residual)", `Tipo ${r.dr.tipo} · ${r.dr.sensibilidadeMa} mA · ${r.dr.nominalA} A`)}
  `;

  $("c-avisos").innerHTML = r.avisos.length
    ? r.avisos.map((a) => `<div class="rounded-xl bg-red-50 border border-red-200 p-4 text-sm text-red-700 mb-2">⚠ ${a}</div>`).join("")
    : "";

  ultimoResultadoCarregador = r;
}

async function exportarPdfCarregador() {
  if (!ultimoResultadoCarregador) return;
  const r = ultimoResultadoCarregador;
  const cliente = $("c-cliente").value || "Cliente";

  const parametros = [
    ["Potência do carregador", `${num(Number($("c-potencia").value), 1)} kW`],
    ["Tensão de alimentação", `${$("c-tensao").value} V`],
    ["Tipo de ligação", $("c-ligacao").selectedOptions[0].text],
    ["Fator de potência (cosφ)", num(Number($("c-fp").value), 2)],
    ["Fator de continuidade (carga contínua)", `×${num(r.fatorContinuidade, 2)}`],
    ["Material do condutor", MATERIAIS_CONDUTOR_LABEL[r.material]],
    ["Distância do QDC ao carregador", `${num(Number($("c-distancia").value), 1)} m`],
    ["Método de instalação", $("c-metodo").selectedOptions[0].text],
    ["Temperatura ambiente/solo", `${num(Number($("c-temperatura").value), 0)} °C`],
    ["Circuitos agrupados", $("c-agrupamento").value],
    ["Queda de tensão máxima admissível", `${num(Number($("c-queda-max").value), 1)}%`],
    ["Carregador com DR Tipo B/RDC-DD integrado?", $("c-dr-interno").value === "sim" ? "Sim (confirmado na ficha técnica do fabricante)" : "Não / não confirmado"],
  ];

  const resultado = [
    ["Corrente nominal do carregador", `${num(r.correnteNominal, 1)} A`],
    ["Corrente de projeto", `${num(r.correnteProjeto, 1)} A`],
    ["Fator de correção (temp. × agrupamento)", num(r.fatorTemp * r.fatorAgrup, 2)],
    ["Seção do cabo — fase", `${r.secaoFaseMm2} mm²`],
    ["Seção do cabo — neutro", `${r.secaoNeutroMm2} mm²`],
    ["Seção do cabo — terra (PE)", `${r.secaoTerraMm2} mm²`],
    ["Capacidade de condução corrigida (Iz)", `${num(r.capacidadeCaboA, 1)} A`],
    ["Eletroduto recomendado", r.eletroduto],
    ["Queda de tensão calculada", `${num(r.quedaTensaoPercent, 2)}%`],
  ];

  const protecoes = [
    ["Disjuntor", `${r.disjuntorA} A, curva ${r.disjuntorCurva}`],
    ["DPS", `Classe ${r.dps.classe} · Uc ${r.dps.ucV} V · In ${r.dps.inKa} kA · Imáx ${r.dps.imaxKa} kA`],
    ["DR (proteção diferencial-residual)", `Tipo ${r.dr.tipo} · ${r.dr.sensibilidadeMa} mA · ${r.dr.nominalA} A`],
  ];

  await gerarDatasheetPdf({
    subtitulo: "Dimensionamento Elétrico — Carregador Veicular (NBR 5410)",
    codigo: $("c-ficha-codigo").value || "—",
    cliente,
    responsavelNome: $("c-responsavel-nome").value,
    responsavelCargo: $("c-responsavel-cargo").value,
    email: $("c-email").value,
    introducao: `Ficha técnica de referência para o circuito dedicado do carregador veicular de ${cliente}, dimensionado a partir dos critérios gerais da NBR 5410 (ampacidade, quedas de tensão e proteções).${$("c-observacoes").value ? ` Observações: ${$("c-observacoes").value}` : ""}`,
    tabelas: [
      { titulo: "1. Parâmetros de Entrada", head: ["Parâmetro", "Valor"], body: parametros },
      { titulo: "2. Condutores e Eletroduto", head: ["Item", "Especificação"], body: resultado },
      { titulo: "3. Proteções", head: ["Item", "Especificação"], body: protecoes },
    ],
    avisos: r.avisos,
    notaRodape:
      "Dimensionamento de referência a partir dos critérios gerais da NBR 5410 (ampacidade — métodos B1/C/D/F, isolação PVC 70°C — e fatores de correção de temperatura/agrupamento) e da NBR 17019:2022 (específica para alimentação de veículos elétricos), para pré-orçamento e conversa comercial. Não substitui projeto elétrico executivo assinado por engenheiro responsável (ART). Ampacidade e resistividade do alumínio estimadas a partir da tabela de cobre (fator ~0,78) — confirme com a tabela oficial. Conexões em alumínio exigem conectores bimetálicos e composto antioxidante. O DR externo nunca é dispensado pela NBR 17019 — seu tipo (A ou B) depende de o carregador já ter proteção interna equivalente a DR Tipo B/RDC-DD, conforme indicado na tabela de parâmetros de entrada. Confirme sempre seção final, disjuntor, DPS e DR com o projetista responsável.",
    fileName: `ficha-tecnica-carregador-${(cliente || "cliente").replace(/\s+/g, "-").toLowerCase()}.pdf`,
  });
}

// Cópia de uma oferta salva: mesmos campos, sem o número e sem vínculo com a original. Só entra
// no dashboard (com número novo, como rascunho) quando for salva ou gerar o PDF.
async function copiarSimulacao(id) {
  await carregarSimulacao(id);
  if (!ofertaAtual) return alert("Não foi possível copiar essa proposta agora. Volte ao dashboard e tente de novo.");
  const { tipo } = ofertaAtual;
  const campo = $(CAMPO_CODIGO[tipo]);
  const original = campo.value;
  campo.value = "";
  ofertaAtual = null;
  // sem isto, atualizar a página faria outra cópia
  history.replaceState(null, "", location.pathname);
  campo.closest('[id^="painel-"]').insertAdjacentHTML(
    "afterbegin",
    `<div id="aviso-copia" class="rounded-xl bg-amber-50 border border-amber-200 p-4 mb-6 text-sm text-amber-800"></div>`
  );
  $("aviso-copia").textContent = `Cópia da proposta ${original || "sem número"}. A original não muda: ajuste o que precisar e salve para criar a nova, com número próprio.`;
}

// Links do dashboard de ofertas: /interno/simulador?sim=<id> (abrir) e ?copiar=<id> (duplicar)
{
  const busca = new URLSearchParams(location.search);
  const simId = busca.get("sim");
  const copiaId = busca.get("copiar");
  if (copiaId && /^\d+$/.test(copiaId)) copiarSimulacao(copiaId);
  else if (simId && /^\d+$/.test(simId)) carregarSimulacao(simId);
}

// Gerar o PDF da proposta = proposta enviada ao cliente: registra/atualiza a oferta no dashboard
// (status "enviada" se ainda estava em rascunho). A ficha técnica do carregador não é proposta
// comercial: é salva (para ganhar número) mas continua como rascunho.
async function exportarERegistrar(exportar, resultado, tipo, painelId, clienteFieldId, statusElId) {
  // salva ANTES de gerar o PDF: é no salvamento que a proposta recebe o número sequencial
  if (resultado()) await salvarSimulacao(tipo, painelId, clienteFieldId, statusElId, { enviada: tipo !== "carregador" });
  if (!textoCampo(CAMPO_CODIGO[tipo])) $(CAMPO_CODIGO[tipo]).value = codigoProvisorio(tipo);
  await exportar();
}

// Trocar de grupo tarifário começa uma oferta nova.
document.querySelectorAll(".voltar-btn, .grupo-btn").forEach((btn) =>
  btn.addEventListener("click", () => {
    ofertaAtual = null;
    $("aviso-copia")?.remove();
  })
);
