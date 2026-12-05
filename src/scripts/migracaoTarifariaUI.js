// Painel "Migração tarifária" (prefixo t-): qualquer enquadramento atual para qualquer destino.
// O cálculo fica em lib/migracaoTarifaria.js; busca ANEEL, salvamento e formatação vêm do
// simulador principal, passados em `dep`.
import { SUBGRUPOS, faturaComoB, cobraReativo, podeMercadoLivre, rotulo, calcularMigracaoTarifaria, regrasDaMigracao } from "../lib/migracaoTarifaria.js";
import { calcularInvestimentoMigracao } from "../lib/migracaoGrupoA.js";
import { lerLinhasXlsx, lerLinhasCsv, extrairIntervalos, resumirMemoria } from "../lib/memoriaMassa.js";
import { gerarPropostaPdf } from "./pdfProposta.js";
import { criarScanTarifario } from "./migracaoTarifariaScan.js";
import { numeroBr } from "../lib/contaTarifaria.js";
import { MESES_HISTORICO, celula, lerHistorico, limparHistorico } from "./migracaoTarifariaHistorico.js";

const LADOS = ["a", "d"];
const CAMPOS_TARIFA = ["tar-b", "tar-ponta", "tar-fora", "tusd-ponta", "tusd-fora", "tar-dem", "tar-dem-ponta"];
const ITENS = [
  ["energiaPonta", "Energia ponta"],
  ["energiaForaPonta", "Energia fora ponta"],
  ["energiaMl", "Energia comprada no Mercado Livre (TE)"],
  ["demandaPonta", "Demanda ponta utilizada"],
  ["demanda", "Demanda utilizada (única ou fora ponta)"],
  ["demandaNaoUtilizada", "Demanda contratada não utilizada (sem ICMS)"],
  ["ultrapassagem", "Ultrapassagem de demanda"],
  ["descontoIncentivada", "Desconto de fonte incentivada (líquido)"],
  ["reativo", "Reativo excedente"],
  ["iluminacao", "Iluminação pública"],
  ["outros", "Outros itens"],
];
const BARRAS = [
  ["Energia ponta", ["energiaPonta"], "#e08e0b"],
  ["Energia fora ponta", ["energiaForaPonta"], "#f5c26b"],
  ["Energia no Mercado Livre", ["energiaMl"], "#2e9e5b"],
  ["Demanda utilizada", ["demanda", "demandaPonta"], "#1c75bc"],
  ["Demanda não utilizada", ["demandaNaoUtilizada"], "#93c5ec"],
  ["Ultrapassagem", ["ultrapassagem"], "#d64545"],
  ["Reativo e demais itens", ["reativo", "iluminacao", "outros"], "#94a3b8"],
];

export function criarMigracaoTarifaria(dep) {
  const { $, brl, brl2, num, cardHtml } = dep;
  let iniciado = false;
  let memoria = null; // arquivo lido nesta sessão; o resumo mensal fica em t-mm-dados e é salvo
  let ultimo = null;
  let grafico = null;

  const valor = (id) => Number($(id).value) || 0;
  const vazio = (id) => $(id).value.trim() === "";
  const enquadramento = (p) => ({ subgrupo: $(`t-${p}-sg`).value, modalidade: $(`t-${p}-mod`).value });

  function preencherModalidades(p) {
    const select = $(`t-${p}-mod`);
    const opcoes = SUBGRUPOS[$(`t-${p}-sg`).value].modalidades;
    const anterior = select.value || select.dataset.inicial;
    select.innerHTML = opcoes.map((m) => `<option value="${m}">${m}</option>`).join("");
    select.value = opcoes.includes(anterior) ? anterior : opcoes[0];
  }

  // ---------- tarifas ANEEL ----------
  function camposAneel(p) {
    const e = enquadramento(p);
    const comoB = faturaComoB(e);
    $(`t-${p}-q-sg`).value = comoB ? "B3" : e.subgrupo;
    $(`t-${p}-q-mod`).value = comoB ? "Convencional" : e.modalidade;
    const comuns = {
      distribuidoraId: "t-aneel-distribuidora",
      subgrupoId: `t-${p}-q-sg`,
      modalidadeId: `t-${p}-q-mod`,
      statusId: `t-${p}-aneel-status`,
      ufId: "t-aneel-uf",
      icmsId: "t-aneel-icms",
      pisCofinsId: "t-aneel-piscofins",
      tarifaDemandaId: `t-${p}-tar-dem`,
    };
    if (comoB) return { ...comuns, tarifaPontaId: `t-${p}-tar-b`, tarifaForaPontaId: `t-${p}-tar-b` };
    return {
      ...comuns,
      tarifaPontaId: `t-${p}-tar-ponta`,
      tarifaForaPontaId: `t-${p}-tar-fora`,
      tarifaDemandaPontaId: `t-${p}-tar-dem-ponta`,
      tarifaTusdId: `t-${p}-tusd-fora`,
      tarifaTusdPontaId: `t-${p}-tusd-ponta`,
    };
  }

  // Mudou o enquadramento (ou a distribuidora): tarifa antiga não vale mais.
  function trocarTarifas(p) {
    if (dep.restaurando()) return;
    CAMPOS_TARIFA.forEach((c) => ($(`t-${p}-${c}`).value = ""));
    $(`t-${p}-aneel-status`).textContent = "";
    dep.esquecerTarifaAneel(`t-${p}-aneel-status`);
    return dep.buscarTarifaAneel({ ...camposAneel(p), onDone: calcular });
  }

  // ---------- memória de massa ----------
  function dadosMemoria() {
    try {
      const dados = JSON.parse($("t-mm-dados").value || "null");
      return dados?.meses?.length ? dados : null;
    } catch {
      return null;
    }
  }

  function aplicarMemoria() {
    const [h, m] = ($("t-mm-inicio").value || "17:30").split(":").map(Number);
    const { meses } = resumirMemoria(memoria.intervalos, { passoMs: memoria.passoMs, inicioPontaMin: h * 60 + m, horasPonta: valor("t-mm-horas") || 3, fator: valor("t-mm-fator") || 1 });
    const completos = meses.filter((x) => x.dias >= 28);
    const usados = (completos.length ? completos : meses).slice(-12);
    $("t-mm-dados").value = JSON.stringify({
      medicoes: memoria.intervalos.length,
      minutos: memoria.passoMs / 60000,
      mesesCompletos: completos.length > 0,
      meses: usados.map((x) => ({ mes: x.mes, ep: x.energiaPontaKwh, efp: x.energiaForaPontaKwh, ponta: x.demandaPontaKw, fora: x.demandaForaPontaKw })),
    });
    const media = (campo) => Math.round(usados.reduce((acc, x) => acc + x[campo], 0) / usados.length);
    $("t-ep").value = media("energiaPontaKwh");
    $("t-efp").value = media("energiaForaPontaKwh");
  }

  async function lerArquivo() {
    const arquivo = $("t-mm-arquivo").files?.[0];
    if (!arquivo) return;
    $("t-mm-status").textContent = "Lendo o arquivo...";
    try {
      const linhas = /\.csv$/i.test(arquivo.name) ? lerLinhasCsv(await arquivo.text()) : await lerLinhasXlsx(await arquivo.arrayBuffer());
      memoria = extrairIntervalos(linhas);
      aplicarMemoria();
      calcular();
    } catch (err) {
      descartarMemoria();
      $("t-mm-status").textContent = `Não foi possível ler a memória de massa — ${err.message}.`;
    }
  }

  const nomeMes = (chave) => `${chave.slice(5)}/${chave.slice(0, 4)}`;
  function textoMemoria(dados) {
    const n = dados.meses.length;
    const periodo = n > 1 ? `${nomeMes(dados.meses[0].mes)} a ${nomeMes(dados.meses[n - 1].mes)}` : nomeMes(dados.meses[0].mes);
    return `${num(n, 0)} ${n > 1 ? "meses" : "mês"} (${periodo}), medições de ${num(dados.minutos, 0)} minutos${dados.mesesCompletos ? "" : ", sem nenhum mês completo"}`;
  }

  function mostrarMemoria(dados) {
    ["t-med-ponta", "t-med-fora"].forEach((id) => {
      $(id).readOnly = !!dados;
      $(id).classList.toggle("bg-slate-100", !!dados);
    });
    $("t-mm-descartar").classList.toggle("hidden", !dados);
    if (!dados) return;
    $("t-med-ponta").value = Math.ceil(Math.max(...dados.meses.map((m) => m.ponta)));
    $("t-med-fora").value = Math.ceil(Math.max(...dados.meses.map((m) => m.fora)));
    $("t-mm-status").textContent = `✓ Demanda calculada pela curva medida: ${textoMemoria(dados)}. Os campos de demanda mostram o maior valor do período e a energia foi preenchida com a média mensal.`;
  }

  function descartarMemoria() {
    memoria = null;
    $("t-mm-dados").value = "";
    $("t-mm-arquivo").value = "";
    $("t-mm-status").textContent = "";
    calcular();
  }

  // ---------- histórico de demanda (até 12 meses) ----------
  const maximo = (meses, campo) => Math.max(...meses.map((m) => m[campo]));
  const mesesTexto = (n) => `${n} ${n > 1 ? "meses" : "mês"}`;

  // A memória de massa vale mais que o histórico digitado; o histórico vale mais que o mês único.
  function mostrarHistorico(historico, dados) {
    const usando = !dados && historico.length > 0;
    if (usando) ["t-med-ponta", "t-med-fora"].forEach((id) => $(id).parentElement.classList.add("hidden"));
    const status = $("t-hist-status");
    status.classList.toggle("hidden", !historico.length);
    if (!historico.length) return;
    const numeros = historico.map((m) => ({ ponta: Number(m.ponta) || 0, fora: Number(m.fora) || 0 }));
    status.textContent = dados
      ? "Há um histórico digitado, mas a memória de massa carregada é que está sendo usada."
      : `✓ Demanda pelo histórico de ${mesesTexto(historico.length)}: maior valor ${num(maximo(numeros, "ponta"), 0)} kW na ponta e ${num(maximo(numeros, "fora"), 0)} kW fora ponta. Os campos de um mês ficam ocultos.`;
  }

  function colarHistorico(evento) {
    const alvo = /^t-h-([mpf])-(\d+)$/.exec(evento.target.id);
    if (!alvo) return;
    const linhas = evento.clipboardData.getData("text").replace(/\r/g, "").split("\n").filter((l) => l.trim() !== "");
    if (!linhas.length) return;
    evento.preventDefault();
    const ordem = ["m", "p", "f"];
    let linha = Number(alvo[2]);
    for (const texto of linhas) {
      if (linha >= MESES_HISTORICO) break;
      const colunas = texto.split("\t");
      const inicio = colunas.length >= 3 ? 0 : ordem.indexOf(alvo[1]);
      const valores = colunas.slice(0, ordem.length - inicio).map((v, k) => {
        const tipo = ordem[inicio + k];
        return [tipo, tipo === "m" ? v.trim() : numeroBr(v)];
      });
      if (!valores.some(([tipo, v]) => tipo !== "m" && v != null)) continue; // cabeçalho
      for (const [tipo, v] of valores) {
        const el = $(celula(tipo, linha));
        el.value = v ?? "";
        delete el.dataset.scan;
      }
      linha++;
    }
    calcular();
  }

  // ---------- leitura da tela ----------
  function visibilidade() {
    const mostrar = {};
    for (const p of LADOS) {
      const e = enquadramento(p);
      const comoB = faturaComoB(e);
      const ml = podeMercadoLivre(e) && $(`t-${p}-ml`).checked;
      Object.assign(mostrar, {
        [`${p}:a`]: !comoB,
        [`${p}:b`]: comoB,
        [`${p}:azul`]: !comoB && e.modalidade === "Azul",
        [`${p}:ml`]: ml,
        [`${p}:regulado`]: !comoB && !ml,
        [`${p}:reativo`]: cobraReativo(e),
        [`${p}:optante`]: e.modalidade === "Optante B",
      });
      $(`t-${p}-rotulo`).textContent = rotulo(e) + (ml ? " no Mercado Livre" : "");
    }
    mostrar.demanda = mostrar["a:a"] || mostrar["d:a"];
    mostrar.ml = mostrar["a:ml"] || mostrar["d:ml"];
    $("painel-tarifaria").querySelectorAll("[data-t]").forEach((el) => el.classList.toggle("hidden", !mostrar[el.dataset.t]));
  }

  function cenario(p) {
    const e = enquadramento(p);
    const ml = podeMercadoLivre(e) && $(`t-${p}-ml`).checked;
    const destino = p === "d";
    // destino em branco = igual ao atual (reativo só se o atual também for cobrado)
    const item = (campo) => (destino && vazio(`t-d-${campo}`) ? valor(`t-a-${campo}`) : valor(`t-${p}-${campo}`));
    const reativo = destino && vazio("t-d-reativo") ? (cobraReativo(enquadramento("a")) ? valor("t-a-reativo") : 0) : valor(`t-${p}-reativo`);
    const contrato = (campo) => (destino && vazio(`t-d-${campo}`) ? null : valor(`t-${p}-${campo}`));
    // quem já está no Mercado Livre mantém TE, perdas e desconto no destino, salvo se informar outros
    const doMl = (campo) => (destino && vazio(`t-d-${campo}`) && $("t-a-ml").checked ? valor(`t-a-${campo}`) : valor(`t-${p}-${campo}`));
    return {
      enquadramento: e,
      tarifas: {
        grupoB: valor(`t-${p}-tar-b`),
        ponta: valor(`t-${p}-tar-ponta`),
        foraPonta: valor(`t-${p}-tar-fora`),
        tusdPonta: valor(`t-${p}-tusd-ponta`),
        tusdForaPonta: valor(`t-${p}-tusd-fora`),
        demanda: valor(`t-${p}-tar-dem`),
        demandaPonta: valor(`t-${p}-tar-dem-ponta`),
      },
      contratadaKw: contrato("dem"),
      contratadaPontaKw: e.modalidade === "Azul" ? contrato("dem-ponta") : 0,
      mercadoLivre: ml,
      teMl: ml ? doMl("te-ml") : 0,
      perdasMl: ml ? doMl("perdas") / 100 : 0,
      descontoDemanda: ml ? doMl("desconto") / 100 : 0,
      descontoModo: $("t-desconto-modo").value,
      reativo,
      iluminacao: item("ilum"),
      outros: item("outros"),
    };
  }

  function pendencias(atual, destino, dados, historico) {
    const faltam = [];
    if (valor("t-ep") + valor("t-efp") <= 0) faltam.push("Informe o consumo de energia (ponta e fora ponta).");
    else if (faturaComoB(atual.enquadramento) && !faturaComoB(destino.enquadramento) && vazio("t-ep")) faltam.push("Informe quanto do consumo é na ponta (a conta do Grupo B não separa; digite 0 se não houver).");
    const precisaDemanda = !faturaComoB(atual.enquadramento) || !faturaComoB(destino.enquadramento);
    if (precisaDemanda && !dados && !historico.length && (vazio("t-med-ponta") || vazio("t-med-fora"))) faltam.push("Informe a demanda medida na ponta e fora ponta (ou o histórico, ou a memória de massa).");
    if (precisaDemanda && !dados) {
      const azul = [atual, destino].some((c) => c.enquadramento.modalidade === "Azul");
      const semFora = historico.filter((m) => m.fora === "").map((m) => m.linha);
      const semPonta = azul ? historico.filter((m) => m.ponta === "").map((m) => m.linha) : [];
      if (semFora.length) faltam.push(`Histórico: informe a demanda fora ponta na(s) linha(s) ${semFora.join(", ")}.`);
      if (semPonta.length) faltam.push(`Histórico: informe a demanda de ponta na(s) linha(s) ${semPonta.join(", ")} (a modalidade Azul precisa dela).`);
    }
    if (!faturaComoB(atual.enquadramento)) {
      if (vazio("t-a-dem") || (atual.enquadramento.modalidade === "Azul" && vazio("t-a-dem-ponta"))) faltam.push("Informe a demanda contratada atual.");
    }
    for (const [c, nome] of [[atual, "situação atual"], [destino, "destino"]]) {
      const t = c.tarifas;
      const azul = c.enquadramento.modalidade === "Azul";
      let completo;
      if (faturaComoB(c.enquadramento)) completo = t.grupoB > 0;
      else if (c.mercadoLivre) completo = c.teMl > 0 && t.tusdPonta > 0 && t.tusdForaPonta > 0 && t.demanda > 0 && (!azul || t.demandaPonta > 0);
      else completo = t.ponta > 0 && t.foraPonta > 0 && t.demanda > 0 && (!azul || t.demandaPonta > 0);
      if (!completo) faltam.push(`Complete as tarifas da ${nome === "destino" ? "conta de destino" : nome} (${rotulo(c.enquadramento)})${c.mercadoLivre ? ", incluindo TE do Mercado Livre e TUSD" : ""}.`);
    }
    return faltam;
  }

  const textoContrato = (c) => {
    if (faturaComoB(c.enquadramento)) return "sem demanda";
    if (c.enquadramento.modalidade === "Azul") return `ponta ${num(c.contratadaPontaKw, 0)} kW / fora ponta ${num(c.contratadaKw, 0)} kW`;
    return `${num(c.contratadaKw, 0)} kW`;
  };
  const textoSugestao = (s) => `Verde ${num(s.Verde.contratadaKw, 0)} kW · Azul ponta ${num(s.Azul.contratadaPontaKw, 0)} kW / fora ponta ${num(s.Azul.contratadaKw, 0)} kW`;

  function linhasTabela(r) {
    const algumMl = r.atual.mercadoLivre || r.destino.mercadoLivre;
    const linhas = ITENS.filter(([k]) => Math.abs(r.atual.itens[k]) >= 0.005 || Math.abs(r.destino.itens[k]) >= 0.005).map(([k, nome]) => [
      algumMl && (k === "energiaPonta" || k === "energiaForaPonta") ? `${nome} (no Mercado Livre, só TUSD)` : nome,
      r.atual.itens[k],
      r.destino.itens[k],
    ]);
    return { linhas, total: ["Total", r.atual.total, r.destino.total], impostos: [["dos quais ICMS (estimado)", r.atual.icms, r.destino.icms], ["dos quais PIS/COFINS (estimado)", r.atual.pisCofins, r.destino.pisCofins]] };
  }
  const diferenca = (a, d) => (Math.abs(d - a) < 0.005 ? "—" : `${d > a ? "+" : "−"} ${brl2(Math.abs(d - a))}`);

  function renderResultado(r, atual, dados, historico) {
    const economiza = r.economiaMensal >= 0;
    const rA = rotulo(atual.enquadramento);
    const rD = rotulo(r.cenarioDestino.enquadramento);
    $("t-result-cards").innerHTML = [
      cardHtml(`Conta atual (${rA}${r.atual.mercadoLivre ? " + ML" : ""})`, brl2(r.atual.total)),
      cardHtml(`Conta no destino (${rD}${r.destino.mercadoLivre ? " + ML" : ""})`, brl2(r.destino.total)),
      cardHtml(economiza ? "Economia mensal" : "Custo extra mensal", brl2(Math.abs(r.economiaMensal))),
      cardHtml(economiza ? "Economia anual (ano 1)" : "Custo extra anual (ano 1)", brl(Math.abs(r.economiaAnual))),
      ...(r.investimento > 0
        ? [cardHtml("Investimento da migração", brl(r.investimento)), cardHtml("Retorno do investimento", r.paybackMeses ? `${num(r.paybackMeses, 1)} meses` : "não se paga")]
        : []),
      cardHtml(`Resultado em ${r.linhas.length} anos`, `${r.economiaTotalHorizonte < 0 ? "− " : ""}${brl(Math.abs(r.economiaTotalHorizonte))}`),
    ].join("");

    const t = linhasTabela(r);
    const linha = ([nome, a, d], classe) => `<tr class="border-t border-slate-100 ${classe}"><td class="py-1.5 pr-2">${nome}</td><td class="py-1.5 px-2 text-right tabular-nums">${brl2(a)}</td><td class="py-1.5 px-2 text-right tabular-nums">${brl2(d)}</td><td class="py-1.5 pl-2 text-right tabular-nums">${diferenca(a, d)}</td></tr>`;
    $("t-tabela").innerHTML = `<thead><tr class="text-[11px] uppercase text-slate-400"><th class="text-left py-1.5">Item</th><th class="text-right px-2">${rA}</th><th class="text-right px-2">${rD}</th><th class="text-right pl-2">Diferença</th></tr></thead>
      <tbody><tr class="border-t border-slate-100 text-slate-500"><td class="py-1.5 pr-2">Demanda contratada</td><td class="py-1.5 px-2 text-right">${textoContrato(atual)}</td><td class="py-1.5 px-2 text-right">${textoContrato(r.cenarioDestino)}</td><td></td></tr>
      ${t.linhas.map((l) => linha(l, "")).join("")}${linha(t.total, "font-bold text-maia-navy")}${t.impostos.map((l) => linha(l, "text-slate-400 text-xs")).join("")}</tbody>`;

    const precisaDemanda = !faturaComoB(atual.enquadramento) || !faturaComoB(r.cenarioDestino.enquadramento);
    const n = dados ? dados.meses.length : historico.length;
    const base = dados ? `pela curva medida de ${mesesTexto(n)}` : n ? `pelo histórico informado de ${mesesTexto(n)}` : "pela demanda medida informada";
    let ressalva = "";
    if (!dados && n <= 1) ressalva = " É um mês só: confira o histórico antes de contratar.";
    else if (!dados) ressalva = ` As contas usam a demanda média desses meses e a energia informada.${n < MESES_HISTORICO ? " Com menos de 12 meses a sazonalidade pode ficar de fora." : ""}`;
    $("t-sugestao").textContent = precisaDemanda ? `Demanda contratada sugerida, de menor custo ${base}: ${textoSugestao(r.sugestoes)}.${ressalva}` : "";
    const ajuste = r.ajusteSemMigrar;
    $("t-ajuste").textContent = ajuste && ajuste.economiaMensal >= 1
      ? `Sem mudar o enquadramento, só ajustar a demanda contratada ${atual.enquadramento.modalidade === "Azul" ? `(ponta para ${num(ajuste.contratadaPontaKw, 0)} kW e fora ponta para ${num(ajuste.contratadaKw, 0)} kW)` : `para ${num(ajuste.contratadaKw, 0)} kW`} já economizaria ${brl2(ajuste.economiaMensal)}/mês.`
      : "";
    renderGrafico(r, rA, rD);
  }

  function renderGrafico(r, rA, rD) {
    if (grafico) grafico.destroy();
    grafico = new Chart($("t-chart-conta"), {
      type: "bar",
      data: {
        labels: [`Atual: ${rA}`, `Destino: ${rD}`],
        datasets: BARRAS.map(([label, chaves, cor]) => ({ label, backgroundColor: cor, data: [r.atual, r.destino].map((c) => chaves.reduce((acc, k) => acc + c.itens[k] - (c.abatimento[k] ?? 0), 0)) })).filter((d) => d.data.some((v) => v > 0.005)),
      },
      options: {
        responsive: true,
        animation: false, // o PDF captura o canvas logo depois do cálculo
        plugins: { title: { display: true, text: "Composição da conta mensal (R$)" }, tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${brl2(c.parsed.y)}` } } },
        scales: { x: { stacked: true }, y: { stacked: true, ticks: { callback: (v) => brl(v) } } },
      },
    });
  }

  function calcular() {
    visibilidade();
    const investimento = calcularInvestimentoMigracao({
      transformador: valor("t-inv-transformador"),
      obraCivil: valor("t-inv-obra"),
      projetoArt: valor("t-inv-projeto"),
      medicaoProtecao: valor("t-inv-medicao"),
      taxaDistribuidora: valor("t-inv-taxa"),
      outros: valor("t-inv-outros"),
    });
    $("t-out-investimento").textContent = brl(investimento.total);

    const dados = dadosMemoria();
    mostrarMemoria(dados);
    const historico = lerHistorico($);
    mostrarHistorico(historico, dados);
    const atual = cenario("a");
    const destino = cenario("d");
    const faltam = pendencias(atual, destino, dados, historico);
    $("t-pendencias").classList.toggle("hidden", !faltam.length);
    $("t-resultado").classList.toggle("hidden", !!faltam.length);
    if (faltam.length) {
      $("t-pendencias").innerHTML = `<p class="font-semibold mb-1">⚠ Para calcular:</p><ul class="list-disc pl-5">${faltam.map((f) => `<li>${f}</li>`).join("")}</ul>`;
      $("t-regras").innerHTML = '<li class="text-slate-400">Aparecem junto com o resultado.</li>';
      ["t-d-dem", "t-d-dem-ponta"].forEach((id) => ($(id).placeholder = ""));
      ultimo = null;
      return;
    }

    const consumo = {
      energiaPontaKwh: valor("t-ep"),
      energiaForaPontaKwh: valor("t-efp"),
      demandas: dados
        ? dados.meses.map((m) => ({ ponta: m.ponta, foraPonta: m.fora }))
        : historico.length
          ? historico.map((m) => ({ ponta: Number(m.ponta) || 0, foraPonta: Number(m.fora) || 0 }))
          : [{ ponta: valor("t-med-ponta"), foraPonta: valor("t-med-fora") }],
    };
    const impostos = { icms: valor("t-aneel-icms") / 100, pisCofins: valor("t-aneel-piscofins") / 100 };
    const r = calcularMigracaoTarifaria({
      atual,
      destino,
      consumo,
      impostos,
      investimento: investimento.total,
      horizonteAnos: valor("t-horizonte") || 10,
      reajuste: valor("t-reajuste") / 100,
    });
    const sugestaoDestino = r.sugestoes[destino.enquadramento.modalidade];
    $("t-d-dem").placeholder = sugestaoDestino ? `sugerida: ${sugestaoDestino.contratadaKw}` : "";
    $("t-d-dem-ponta").placeholder = sugestaoDestino ? `sugerida: ${sugestaoDestino.contratadaPontaKw}` : "";

    const regras = regrasDaMigracao({ atual, destino: r.cenarioDestino, transformadoresKva: valor("t-kva") });
    const conferir = (texto) => regras.push({ alerta: true, texto });
    if (vazio("t-aneel-icms")) conferir("ICMS não informado: os tributos e o desconto de ICMS na demanda não utilizada saem zerados.");
    if (!dados && !historico.length && faturaComoB(atual.enquadramento) && !faturaComoB(destino.enquadramento)) conferir("A conta do Grupo B não separa postos nem mede demanda: ponta, fora ponta e demanda são estimativas. Confirme com memória de massa antes de contratar.");
    if (atual.enquadramento.subgrupo !== destino.enquadramento.subgrupo && !investimento.total) conferir("Mudança de tensão sem investimento informado: o retorno não considera obra, transformador nem projeto.");

    const usado = dados ? [] : historico;
    ultimo = { r, atual, consumo, impostos, investimento, regras, dados, historico: usado };
    renderResultado(r, atual, dados, usado);
    $("t-regras").innerHTML = regras
      .map((x) => `<li class="flex gap-2 ${x.alerta ? "text-amber-800 font-semibold" : "text-slate-600"}"><span>${x.alerta ? "⚠" : "•"}</span><span>${x.texto}</span></li>`)
      .join("") || '<li class="text-slate-400">Nada específico para este caso.</li>';
  }

  // ---------- proposta ----------
  async function exportarPdf() {
    if (!ultimo) return;
    const { r, atual, consumo, impostos, investimento, regras, dados, historico } = ultimo;
    const destino = r.cenarioDestino;
    const cliente = $("t-cliente").value || "Cliente";
    const nome = (c) => rotulo(c.enquadramento) + (podeMercadoLivre(c.enquadramento) && c.mercadoLivre ? " no Mercado Livre" : "");
    const economiza = r.economiaMensal >= 0;
    const mudaTensao = atual.enquadramento.subgrupo !== destino.enquadramento.subgrupo;
    const precisaDemanda = !faturaComoB(atual.enquadramento) || !faturaComoB(destino.enquadramento);
    const medidaPonta = Math.max(...consumo.demandas.map((m) => m.ponta));
    const medidaFora = Math.max(...consumo.demandas.map((m) => m.foraPonta));
    const t = linhasTabela(r);

    const diagnostico = [
      `Enquadramento atual: ${nome(atual)}, ${faturaComoB(atual.enquadramento) ? "sem demanda contratada" : `demanda contratada ${textoContrato(atual)}`}.`,
      `Consumo considerado nos dois cenários: ${num(consumo.energiaPontaKwh, 0)} kWh/mês na ponta e ${num(consumo.energiaForaPontaKwh, 0)} kWh/mês fora ponta.`,
      precisaDemanda
        ? dados
          ? `Análise feita sobre a curva de carga medida do cliente (memória de massa): ${textoMemoria(dados)}. Maior demanda do período: ${num(medidaPonta, 0)} kW na ponta e ${num(medidaFora, 0)} kW fora ponta.`
          : historico.length > 1
            ? `Análise feita sobre o histórico de demanda medida de ${mesesTexto(historico.length)} informado; a conta de demanda é a média desses meses. Maior demanda do período: ${num(medidaPonta, 0)} kW na ponta e ${num(medidaFora, 0)} kW fora ponta.`
            : `Demanda ${faturaComoB(atual.enquadramento) ? "estimada" : "medida informada"}: ${num(medidaPonta, 0)} kW na ponta e ${num(medidaFora, 0)} kW fora ponta.`
        : null,
      `Conta mensal atual calculada: ${brl2(r.atual.total)}.`,
      r.atual.itens.demandaNaoUtilizada >= 1 ? `Demanda contratada e não utilizada custa hoje ${brl2(r.atual.itens.demandaNaoUtilizada)} por mês.` : null,
      r.atual.itens.ultrapassagem >= 1 ? `Há cobrança de ultrapassagem de demanda de ${brl2(r.atual.itens.ultrapassagem)} por mês.` : null,
    ].filter(Boolean);

    const escopo = [
      `Estudo de migração de ${nome(atual)} para ${nome(destino)} e condução do pedido junto à distribuidora.`,
      faturaComoB(destino.enquadramento) ? "No destino não há demanda contratada: o consumo é faturado pela tarifa do Grupo B." : `Demanda contratada proposta: ${textoContrato(destino)}.`,
      destino.mercadoLivre ? "Compra de energia no Mercado Livre, mantendo TUSD e demanda junto à distribuidora." : null,
      investimento.total > 0
        ? `Infraestrutura e serviços previstos: ${[
            ["transformador" + (valor("t-kva") ? ` (${num(valor("t-kva"), 1)} kVA)` : ""), investimento.transformador],
            ["cabine e obra civil", investimento.obraCivil],
            ["projeto e ART", investimento.projetoArt],
            ["medição e proteção", investimento.medicaoProtecao],
            ["obra ou taxa da distribuidora", investimento.taxaDistribuidora],
            ["outros itens", investimento.outros],
          ].filter(([, v]) => v > 0).map(([n]) => n).join(", ")}.`
        : null,
    ].filter(Boolean);

    const tabelaFinanceira = [
      [`Conta mensal atual (${nome(atual)})`, brl2(r.atual.total)],
      [`Conta mensal no destino (${nome(destino)})`, brl2(r.destino.total)],
      [economiza ? "Economia mensal" : "Custo extra mensal", brl2(Math.abs(r.economiaMensal))],
      [economiza ? "Economia anual (ano 1)" : "Custo extra anual (ano 1)", brl(Math.abs(r.economiaAnual))],
      [`Resultado acumulado em ${r.linhas.length} anos (reajuste de ${num(valor("t-reajuste"), 1)}% a.a.)`, `${r.economiaTotalHorizonte < 0 ? "- " : ""}${brl(Math.abs(r.economiaTotalHorizonte))}`],
      ["Investimento da migração", investimento.total > 0 ? brl(investimento.total) : mudaTensao ? "A definir" : "Não previsto"],
      ["Retorno do investimento", r.paybackMeses ? `${num(r.paybackMeses, 1)} meses` : "—"],
    ];

    const premissas = [];
    for (const [c, titulo] of [[atual, "Atual"], [destino, "Destino"]]) {
      const x = c.tarifas;
      if (faturaComoB(c.enquadramento)) premissas.push([`${titulo}: tarifa Grupo B`, `R$ ${num(x.grupoB, 4)}/kWh`]);
      else {
        if (c.mercadoLivre) premissas.push([`${titulo}: TE no Mercado Livre / TUSD ponta / TUSD fora ponta`, `R$ ${num(c.teMl, 4)} / ${num(x.tusdPonta, 4)} / ${num(x.tusdForaPonta, 4)} por kWh`]);
        else premissas.push([`${titulo}: energia ponta / fora ponta`, `R$ ${num(x.ponta, 4)} / ${num(x.foraPonta, 4)} por kWh`]);
        premissas.push([`${titulo}: demanda`, c.enquadramento.modalidade === "Azul" ? `R$ ${num(x.demandaPonta, 2)} (ponta) / ${num(x.demanda, 2)} (fora ponta) por kW` : `R$ ${num(x.demanda, 2)}/kW`]);
        if (c.descontoDemanda > 0) premissas.push([`${titulo}: desconto de fonte incentivada`, `${num(c.descontoDemanda * 100, 2)}% (${c.descontoModo === "credito" ? "crédito sem impostos" : "ICMS sobre a subvenção à parte"})`]);
        if (c.perdasMl > 0) premissas.push([`${titulo}: perdas no volume do Mercado Livre`, `${num(c.perdasMl * 100, 1)}%`]);
      }
    }
    premissas.push(["ICMS / PIS-COFINS (tarifas já com impostos)", `${num(impostos.icms * 100, 2)}% / ${num(impostos.pisCofins * 100, 2)}%`]);
    const distribuidora = $("t-aneel-distribuidora").value.trim();
    if (distribuidora) premissas.push(["Distribuidora", distribuidora]);

    const notas = regras.map((x) => x.texto);
    if (precisaDemanda) notas.unshift(`Demanda contratada de menor custo ${dados ? "pela curva medida" : historico.length > 1 ? "pelo histórico informado" : "pela demanda informada"}: ${textoSugestao(r.sugestoes)}.`);
    if (r.ajusteSemMigrar?.economiaMensal >= 1) notas.unshift(`Parte do resultado independe da migração: só ajustar a demanda no enquadramento atual já economizaria ${brl2(r.ajusteSemMigrar.economiaMensal)} por mês.`);

    await gerarPropostaPdf({
      subtitulo: `Migração tarifária: ${rotulo(atual.enquadramento)} para ${rotulo(destino.enquadramento)}`,
      codigoProposta: $("t-proposta-codigo").value || "—",
      cliente,
      responsavelNome: $("t-responsavel-nome").value,
      responsavelCargo: $("t-responsavel-cargo").value,
      email: $("t-email").value,
      resumoExecutivo: `Esta proposta compara a conta de energia de ${cliente} em ${nome(atual)} e em ${nome(destino)}, com o mesmo consumo. ${economiza ? `A mudança representa economia estimada de ${brl2(r.economiaMensal)} por mês (${brl(r.economiaAnual)} no primeiro ano).` : `Nas premissas atuais a mudança representa custo adicional de ${brl2(-r.economiaMensal)} por mês, e não é recomendada apenas pelo custo de energia.`}`,
      diagnostico,
      escopo,
      tabelaFinanceira,
      graficoCanvas: $("t-chart-conta"),
      tabelaSecundaria: {
        titulo: "Composição da conta mensal",
        compacta: true, // quatro colunas com valores em reais não cabem no corpo normal
        head: ["Item", rotulo(atual.enquadramento), rotulo(destino.enquadramento), "Diferença"],
        body: [["Demanda contratada", textoContrato(atual).replace(" / ", "\n"), textoContrato(destino).replace(" / ", "\n"), ""],...[...t.linhas, t.total, ...t.impostos].map(([n, a, d]) => [n, brl2(a), brl2(d), diferenca(a, d)])],
      },
      tabelasExtras: [
        { titulo: "Tarifas e premissas utilizadas", head: ["Premissa", "Valor"], body: premissas },
        ...(precisaDemanda && historico.length > 1
          ? [{ titulo: "Histórico de demanda medida utilizado", head: ["Mês", "Ponta (kW)", "Fora ponta (kW)"], body: historico.map((m) => [m.mes || `Linha ${m.linha}`, num(Number(m.ponta) || 0, 0), num(Number(m.fora) || 0, 0)]) }]
          : []),
        ...(notas.length ? [{ titulo: "Condições, prazos e pontos a conferir", notas }] : []),
      ],
      investimentoTotal: investimento.total,
      investimentoTexto: investimento.total > 0 ? undefined : mudaTensao ? "A definir após orçamento de engenharia e da distribuidora" : "Sem investimento em infraestrutura previsto",
      formaPagamento: $("t-forma-pagamento").value,
      prazoExecucaoDias: $("t-prazo-execucao").value || "—",
      validadeDias: $("t-validade-proposta").value || "—",
      observacoes: $("t-observacoes").value,
      cronograma: [
        "Etapa 1: confirmação das faturas e da curva de carga e definição da demanda a contratar.",
        mudaTensao ? "Etapa 2: solicitação à distribuidora, estudo de viabilidade e orçamento de conexão." : "Etapa 2: formalização do pedido e do aditivo contratual junto à distribuidora.",
        investimento.total > 0 ? "Etapa 3: projeto, fornecimento e obra da infraestrutura, vistoria e energização." : null,
        `Etapa ${investimento.total > 0 ? 4 : 3}: acompanhamento das primeiras faturas e ajuste da demanda contratada.`,
      ].filter(Boolean),
      notaRodape:
        "Simulação com base nas tarifas, no consumo e na demanda informados e nas regras gerais da REN ANEEL 1.000/2021. Não separa bandeiras tarifárias (informe em outros itens), não trata classe rural ou sazonalidade reconhecida e não simula o período de testes. Prazos, enquadramento e obras dependem de confirmação da distribuidora.",
      fileName: `proposta-migracao-tarifaria-${(cliente || "cliente").replace(/\s+/g, "-").toLowerCase()}.pdf`,
    });
  }

  const scan = criarScanTarifario({ $, dep, camposTarifa: CAMPOS_TARIFA, preencherModalidades, trocarTarifas, calcular });

  function init() {
    if (iniciado) return;
    iniciado = true;
    scan.init(); // antes dos demais: marca o que foi digitado
    $("t-proposta-codigo").placeholder = "Gerado ao salvar ou gerar o PDF";
    LADOS.forEach(preencherModalidades);

    // Registrados ANTES do listener genérico de cálculo (mesma ordem dos outros painéis).
    LADOS.forEach((p) => {
      $(`t-${p}-sg`).addEventListener("change", () => {
        preencherModalidades(p);
        trocarTarifas(p);
        calcular();
      });
      $(`t-${p}-mod`).addEventListener("change", () => {
        trocarTarifas(p);
        calcular();
      });
    });
    $("t-aneel-distribuidora").addEventListener("change", () => LADOS.forEach(trocarTarifas));
    const reaplicarImposto = () => LADOS.forEach((p) => dep.aplicarImpostoTarifaAneel(camposAneel(p)));
    $("t-aneel-uf").addEventListener("change", () => {
      if (!$("t-aneel-icms").dataset.touched) $("t-aneel-icms").value = dep.icmsPorUf[$("t-aneel-uf").value] ?? "";
      reaplicarImposto();
      calcular();
    });
    ["t-aneel-icms", "t-aneel-piscofins"].forEach((id) =>
      $(id).addEventListener("input", () => {
        $(id).dataset.touched = "1";
        reaplicarImposto();
      })
    );
    ["t-mm-inicio", "t-mm-horas", "t-mm-fator"].forEach((id) =>
      $(id).addEventListener("change", () => {
        if (dep.restaurando()) return;
        if (memoria) {
          aplicarMemoria();
          calcular();
        } else if (dadosMemoria()) $("t-mm-status").textContent = "Recarregue o arquivo da memória de massa para aplicar essa mudança.";
      })
    );
    $("t-mm-arquivo").addEventListener("change", lerArquivo);
    $("t-mm-descartar").addEventListener("click", descartarMemoria);
    $("t-hist").addEventListener("paste", colarHistorico);
    $("t-hist-limpar").addEventListener("click", () => {
      limparHistorico($);
      calcular();
    });

    $("painel-tarifaria").querySelectorAll("input:not([type=file]), select").forEach((el) => el.addEventListener("input", calcular));
    $("t-export-pdf").addEventListener("click", () => {
      if (ultimo) dep.exportar(exportarPdf, () => ultimo);
      else $("t-salvar-status").textContent = "Complete os dados indicados acima antes de gerar o PDF.";
    });
    $("t-salvar").addEventListener("click", dep.salvar);

    dep.carregarDistribuidorasAneel("lista-distribuidoras-aneel-t");
    calcular();
  }

  /** Antes de abrir uma simulação salva: nada do arquivo lido para outro cliente pode sobrar. */
  function aoCarregar() {
    scan.aoCarregar();
    limparHistorico($); // simulação salva antes do histórico não pode herdar o que está na tela
    memoria = null;
    $("t-mm-arquivo").value = "";
    $("t-mm-status").textContent = "";
    $("t-mm-dados").value = "";
  }

  function resumo() {
    if (!ultimo) return {};
    const { r, atual } = ultimo;
    return {
      investimento: r.investimento,
      economiaAnual: r.economiaAnual,
      paybackMeses: r.paybackMeses,
      potencia: `${rotulo(atual.enquadramento)} → ${rotulo(r.cenarioDestino.enquadramento)}`,
      mercadoLivre: !!r.destino.mercadoLivre,
    };
  }

  return { init, calcular, aoCarregar, resumo };
}
