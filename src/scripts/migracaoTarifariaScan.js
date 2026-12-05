// Leitura automática da conta no painel "Migração tarifária": preenche só o que está livre
// (nunca por cima do que foi digitado ou veio de uma simulação salva), deixa a ANEEL buscar as
// tarifas dos dois lados e mostra as diferenças em relação às impressas na conta.
import { SUBGRUPOS, faturaComoB, podeMercadoLivre, rotulo } from "../lib/migracaoTarifaria.js";
import { interpretarConta, nomeDistribuidoraAneel } from "../lib/contaTarifaria.js";
import { celula, lerHistorico } from "./migracaoTarifariaHistorico.js";

const LISTA = "lista-distribuidoras-aneel-t";
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function criarScanTarifario({ $, dep, camposTarifa, preencherModalidades, trocarTarifas, calcular }) {
  const { brl2, num, icmsPorUf } = dep;
  const digitados = new Set();
  let carregada = false; // há uma simulação salva aberta: valores padrão também são "do usuário"
  let versao = 0;
  let tarifasDaConta = null; // [{id, valor, nome}] oferecidas no botão "usar as tarifas da conta"

  // ainda não é de ninguém: vazio, no padrão da tela ou escrito por uma leitura anterior
  function livre(id) {
    const el = $(id);
    if (digitados.has(id) || el.readOnly) return false;
    // ICMS ainda é só a referência do estado: a conta vale mais
    if (id === "t-aneel-icms" && !carregada && !el.dataset.touched) return true;
    if (el.type === "checkbox" || el.tagName === "SELECT") {
      if (el.type !== "checkbox" && el.value === "") return true;
      return !carregada;
    }
    if (el.value.trim() === "" || el.dataset.scan === el.value) return true;
    return !carregada && el.value === el.defaultValue;
  }

  function criarRelatorio() {
    const preenchidos = [];
    const mantidos = [];
    const avisos = [];
    function preencher(id, valor, nome, exibir = valor) {
      if (valor == null || valor === "") return false;
      const el = $(id);
      const ehCaixa = el.type === "checkbox";
      const novo = ehCaixa ? !!valor : String(valor);
      const atual = ehCaixa ? el.checked : el.value;
      const igual = ehCaixa || el.tagName === "SELECT" || el.type !== "number" ? atual === novo : el.value !== "" && Number(el.value) === Number(novo);
      if (!livre(id)) {
        const naConta = exibir === true ? "sim" : exibir === false ? "não" : typeof exibir === "number" ? exibir.toLocaleString("pt-BR") : exibir;
        if (!igual) mantidos.push(`${nome} (na conta: ${naConta})`);
        return igual;
      }
      escrever(el, novo);
      preenchidos.push(nome);
      return true;
    }
    return { preenchidos, mantidos, avisos, preencher };
  }

  function escrever(el, valor) {
    if (el.type === "checkbox") {
      el.checked = valor;
      el.dataset.scan = String(valor);
    } else {
      el.value = valor;
      el.dataset.scan = el.value;
    }
  }

  // Segunda leitura (outra conta): o que veio da anterior sai antes, pra nada de um cliente sobrar no outro.
  function limparLeituraAnterior() {
    $("painel-tarifaria").querySelectorAll("[data-scan]").forEach((el) => {
      if (!digitados.has(el.id)) {
        if (el.type === "checkbox") {
          if (String(el.checked) === el.dataset.scan) el.checked = el.defaultChecked;
        } else if (el.tagName !== "SELECT" && el.value === el.dataset.scan) {
          el.value = el.defaultValue;
          delete el.dataset.touched;
        } else if (el.id === "t-aneel-uf") el.value = "";
      }
      delete el.dataset.scan;
    });
    tarifasDaConta = null;
  }

  const arredondar = (n, casas) => (n == null ? null : Number(n.toFixed(casas)));

  function aplicar(conta) {
    const r = criarRelatorio();
    const { preencher, avisos } = r;
    preencher("t-cliente", conta.cliente, "cliente");
    preencher("t-cidade", conta.cidade && (conta.uf ? `${conta.cidade} - ${conta.uf}` : conta.cidade), "cidade");

    // ---------- distribuidora e impostos (antes da busca: a ANEEL aplica estes impostos) ----------
    preencher("t-aneel-uf", conta.uf, "UF");
    const uf = $("t-aneel-uf").value;
    if (conta.icms != null) {
      if (preencher("t-aneel-icms", conta.icms, "ICMS")) $("t-aneel-icms").dataset.touched = "1";
    } else if (icmsPorUf[uf] && livre("t-aneel-icms")) {
      escrever($("t-aneel-icms"), icmsPorUf[uf]);
      avisos.push(`Não li o ICMS na conta: usei ${num(icmsPorUf[uf], 1)}%, referência do estado.`);
    }
    if (conta.pisCofins != null) {
      if (preencher("t-aneel-piscofins", arredondar(conta.pisCofins, 2), "PIS/COFINS")) $("t-aneel-piscofins").dataset.touched = "1";
    } else avisos.push("Não li PIS/COFINS na conta: confira o campo.");
    if (conta.distribuidora) {
      const lista = [...$(LISTA).options].map((o) => o.value);
      const nome = nomeDistribuidoraAneel(conta.distribuidora, conta.uf, lista);
      if (nome) preencher("t-aneel-distribuidora", nome, "distribuidora");
      else avisos.push(`Não reconheci a distribuidora "${conta.distribuidora}" nos dados da ANEEL: escolha na lista.`);
    }

    // ---------- enquadramento ----------
    let enquadramentoAplicado = false;
    if (conta.enquadramento) {
      const { subgrupo, modalidade } = conta.enquadramento;
      if (preencher("t-a-sg", subgrupo, "subgrupo")) {
        preencherModalidades("a");
        enquadramentoAplicado = preencher("t-a-mod", modalidade, "modalidade");
      }
    } else if (conta.avisoEnquadramento) avisos.push(conta.avisoEnquadramento);
    const atual = { subgrupo: $("t-a-sg").value, modalidade: $("t-a-mod").value };

    if (podeMercadoLivre(atual)) {
      if (conta.mercadoLivre || $("t-a-ml").checked) preencher("t-a-ml", conta.mercadoLivre, "Mercado Livre");
      if (conta.mercadoLivre && livre("t-d-ml")) escrever($("t-d-ml"), true);
      if (conta.mercadoLivre) avisos.push("Mercado Livre: a TE não vem na conta da distribuidora. Digite a TE com impostos e as perdas pela nota da comercializadora.");
    }
    if (conta.desconto.presente) {
      preencher("t-desconto-modo", conta.desconto.modo, "forma do desconto");
      if (conta.desconto.percent != null) preencher("t-a-desconto", conta.desconto.percent, "desconto de fonte incentivada");
      else avisos.push("A conta tem desconto de fonte incentivada, mas não li o percentual: informe no campo.");
      if (!conta.desconto.modo) avisos.push("Confira em \"como aparece na fatura\" a forma do desconto.");
      if (!conta.mercadoLivre) avisos.push("Há desconto de fonte incentivada, mas a conta não parece de Mercado Livre: o campo do desconto só aparece com o Mercado Livre marcado.");
    }

    // destino ainda não escolhido: não deixa igual ao atual (a comparação sairia zerada)
    if (enquadramentoAplicado && livre("t-d-sg") && livre("t-d-mod")) {
      const sg = faturaComoB(atual) && atual.subgrupo === "B3" ? "A4" : atual.subgrupo;
      $("t-d-sg").value = sg;
      preencherModalidades("d");
      const opcoes = SUBGRUPOS[sg].modalidades;
      const preferida = atual.modalidade === "Verde" ? "Azul" : "Verde";
      $("t-d-mod").value = opcoes.includes(preferida) ? preferida : opcoes[0];
      avisos.push(`Destino sugerido: ${rotulo({ subgrupo: sg, modalidade: $("t-d-mod").value })}. Troque se a comparação for outra.`);
    }

    // ---------- consumo, demandas e demais itens ----------
    const temCurva = !!$("t-mm-dados").value;
    if (!temCurva) {
      preencher("t-ep", arredondar(conta.consumo.ponta, 2), "energia ponta", conta.consumo.ponta);
      preencher("t-efp", arredondar(conta.consumo.foraPonta, 2), conta.consumo.semPostos ? "consumo" : "energia fora ponta", conta.consumo.foraPonta);
      preencher("t-med-ponta", conta.medida.ponta, "demanda medida ponta");
      preencher("t-med-fora", conta.medida.foraPonta, "demanda medida fora ponta");
      preencherHistorico(conta.historico, r);
    } else avisos.push("Há uma memória de massa carregada: consumo e demanda medida continuam vindo dela.");
    if (conta.consumo.semPostos) avisos.push(`A conta do Grupo B tem um consumo só (${num(conta.consumo.foraPonta, 0)} kWh), lançado em fora ponta. Para comparar com o grupo A, estime quanto é de ponta, desconte do fora ponta e informe as demandas.`);
    if (!faturaComoB(atual)) {
      preencher("t-a-dem", conta.contratada.foraPonta, "demanda contratada");
      if (atual.modalidade === "Azul") preencher("t-a-dem-ponta", conta.contratada.ponta, "demanda contratada ponta");
    }
    preencher("t-a-reativo", conta.reativo, "reativo excedente");
    preencher("t-a-ilum", conta.iluminacao, "iluminação pública");
    preencher("t-a-outros", conta.outros.total, "outros itens");
    const listar = (itens) => itens.map((i) => `${i.descricao} ${brl2(i.valor)}`).join("; ");
    if (conta.outros.somados.length) avisos.push(`Em "outros itens" entraram: ${listar(conta.outros.somados)}.`);
    if (conta.outros.avulsos.length) avisos.push(`Ficaram de fora por não se repetirem: ${listar(conta.outros.avulsos)}.`);
    if (conta.outros.ignorados.length) avisos.push(`Não somadas em "outros" (o simulador calcula ou são tributos): ${listar(conta.outros.ignorados)}. Confira.`);

    return r;
  }

  // O histórico entra inteiro ou não entra: misturar meses de leituras diferentes distorceria a média.
  function preencherHistorico(meses, r) {
    if (!meses.length) return;
    if (lerHistorico($).length) {
      r.mantidos.push(`histórico de demanda (a conta traz ${meses.length} ${meses.length > 1 ? "meses" : "mês"})`);
      return;
    }
    meses.forEach((m, i) => {
      for (const [tipo, v] of [["m", m.mes], ["p", m.ponta], ["f", m.foraPonta]]) if (v != null && v !== "") escrever($(celula(tipo, i)), v);
    });
    $("t-hist").open = true;
    r.preenchidos.push(`histórico de demanda (${meses.length} ${meses.length > 1 ? "meses" : "mês"})`);
    r.avisos.push("Confira o histórico de demanda mês a mês: ele passa a substituir a demanda do mês único.");
  }

  // Tarifas impressas na conta x campos do lado atual, já com o que a ANEEL trouxe.
  function conferirTarifas(conta, r) {
    const atual = { subgrupo: $("t-a-sg").value, modalidade: $("t-a-mod").value };
    if (!conta.enquadramento || atual.subgrupo !== conta.enquadramento.subgrupo || atual.modalidade !== conta.enquadramento.modalidade) return [];
    const ml = podeMercadoLivre(atual) && $("t-a-ml").checked;
    const x = conta.tarifas;
    const azul = atual.modalidade === "Azul";
    const lidas = (
      faturaComoB(atual)
        ? [["tar-b", x.grupoB, "tarifa", 4]]
        : [
            ...(ml ? [["tusd-ponta", x.tusdPonta, "TUSD ponta", 4], ["tusd-fora", x.tusdForaPonta, "TUSD fora ponta", 4]] : [["tar-ponta", x.ponta, "energia ponta", 4], ["tar-fora", x.foraPonta, "energia fora ponta", 4]]),
            ["tar-dem", x.demanda, azul ? "demanda fora ponta" : "demanda", 2],
            ...(azul ? [["tar-dem-ponta", x.demandaPonta, "demanda ponta", 2]] : []),
          ]
    )
      .filter(([, v]) => v != null)
      .map(([c, v, nome, casas]) => ({ id: `t-a-${c}`, valor: arredondar(v, casas), nome, casas }));
    if (!lidas.length) return [];

    const comparacao = lidas.map((l) => {
      const aneel = Number($(l.id).value) || 0;
      const dif = aneel > 0 ? (l.valor / aneel - 1) * 100 : null;
      return `${l.nome}: conta ${num(l.valor, l.casas)}${aneel > 0 ? ` × campo ${num(aneel, l.casas)} (${dif >= 0 ? "+" : "−"}${num(Math.abs(dif), 1)}%)` : ""}`;
    });

    // Na forma "ICMS à parte" a conta imprime a tarifa JÁ com desconto; o simulador precisa da cheia.
    if (ml && conta.desconto.presente && $("t-desconto-modo").value === "icms") {
      const demanda = lidas.find((l) => l.id === "t-a-tar-dem");
      const aneel = Number($("t-a-tar-dem").value) || 0;
      if (conta.desconto.percent == null && demanda && aneel > demanda.valor) r.avisos.push(`Pela razão entre a tarifa de demanda da conta e a da ANEEL o desconto seria perto de ${num((1 - demanda.valor / aneel) * 100, 1)}%: confira antes de digitar.`);
      r.avisos.push("A conta imprime tarifas já com o desconto: por isso valem as tarifas cheias da ANEEL, e as da conta não são aplicadas.");
      return comparacao;
    }

    // ANEEL não respondeu (ou não há distribuidora): a conta preenche o que ficou vazio.
    const usadas = lidas.filter((l) => $(l.id).value.trim() === "" && !digitados.has(l.id));
    usadas.forEach((l) => ($(l.id).value = l.valor));
    if (usadas.length) r.avisos.push(`Sem tarifa da ANEEL para ${usadas.map((l) => l.nome).join(", ")}: usei a impressa na conta.`);
    tarifasDaConta = lidas.filter((l) => Number($(l.id).value) !== l.valor);
    $("t-scan-usar-tarifas").classList.toggle("hidden", !tarifasDaConta.length);
    if (tarifasDaConta.length) r.avisos.push("Os dois lados usam a tarifa ANEEL vigente (mesma base). A conta pode ser de antes de um reajuste ou ter bandeira embutida; o botão abaixo troca só o lado atual.");
    return comparacao;
  }

  function mostrar(conta, r, comparacao) {
    const bloco = (titulo, itens) => (itens.length ? `<p class="mt-1 font-semibold">${titulo}</p><ul class="list-disc pl-5">${itens.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : "");
    $("t-scan-conta-status").innerHTML =
      (r.preenchidos.length
        ? `<p><span class="text-emerald-600 font-semibold">✓</span> Preenchido pela conta${conta.referencia ? ` de ${esc(conta.referencia)}` : ""}: ${esc(r.preenchidos.join(", "))}. <strong>Confira os valores antes de usar o resultado.</strong></p>`
        : r.mantidos.length
          ? "<p><strong>Nada foi alterado: os campos já estavam preenchidos.</strong> Para a conta de outro cliente, recarregue a página e comece uma simulação nova.</p>"
          : "<p>Não consegui preencher nada com essa leitura. Confira se o arquivo é legível ou preencha à mão.</p>") +
      bloco("Mantive o que já estava preenchido:", r.mantidos) +
      bloco("Tarifas com impostos:", comparacao) +
      (r.avisos.length ? `<div class="text-amber-800">${bloco("Atenção:", r.avisos)}</div>` : "");
  }

  async function escanear() {
    const arquivo = $("t-scan-conta-arquivo").files?.[0];
    const status = $("t-scan-conta-status");
    if (!arquivo) {
      status.textContent = "Selecione uma imagem ou PDF da conta primeiro.";
      return;
    }
    const pedido = ++versao;
    $("t-scan-conta-btn").disabled = true;
    $("t-scan-usar-tarifas").classList.add("hidden");
    status.textContent = "Lendo a conta (pode levar alguns segundos)...";
    try {
      const imagens = await dep.imagensDaConta(arquivo);
      const res = await fetch("/interno/api/scan-conta", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tipo: "tarifaria", images: imagens.map((base64) => ({ base64, mimeType: base64.startsWith("iVBOR") ? "image/png" : "image/jpeg" })) }),
      });
      const data = await res.json().catch(() => ({}));
      if (pedido !== versao) return; // outra simulação foi aberta no meio da leitura
      if (!res.ok) {
        status.textContent = `Não foi possível ler a conta — ${data.error ?? "erro desconhecido"}.`;
        return;
      }
      const conta = interpretarConta(data);
      await dep.carregarDistribuidorasAneel(LISTA);
      limparLeituraAnterior();
      const r = aplicar(conta);
      calcular();

      status.textContent = "Dados lidos. Buscando as tarifas na ANEEL...";
      if ($("t-aneel-distribuidora").value.trim()) {
        const comTarifaPropria = [];
        await Promise.all(
          ["a", "d"].map((p) => {
            const doUsuario = camposTarifa.some((c) => digitados.has(`t-${p}-${c}`) || (carregada && $(`t-${p}-${c}`).value !== ""));
            if (doUsuario) comTarifaPropria.push(p === "a" ? "situação atual" : "destino");
            return doUsuario ? null : trocarTarifas(p);
          })
        );
        if (comTarifaPropria.length) r.avisos.push(`Mantive as tarifas já preenchidas em: ${comTarifaPropria.join(" e ")}.`);
      } else r.avisos.push("Sem distribuidora: informe-a para buscar as tarifas na ANEEL.");
      if (pedido !== versao) return;
      mostrar(conta, r, conferirTarifas(conta, r));
      calcular();
    } catch (err) {
      console.error("leitura da conta", err);
      if (pedido === versao) status.textContent = "Erro ao processar o arquivo — tente novamente ou preencha manualmente.";
    } finally {
      $("t-scan-conta-btn").disabled = false;
    }
  }

  function usarTarifasDaConta() {
    if (!tarifasDaConta?.length) return;
    // sem isso, mexer no ICMS ou na UF reaplicaria a ANEEL por cima das tarifas da conta
    dep.esquecerTarifaAneel("t-a-aneel-status");
    tarifasDaConta.forEach((l) => ($(l.id).value = l.valor));
    $("t-a-aneel-status").textContent = `Situação atual com as tarifas lidas da conta: ${tarifasDaConta.map((l) => l.nome).join(", ")}.`;
    $("t-scan-usar-tarifas").classList.add("hidden");
    tarifasDaConta = null;
    calcular();
  }

  function init() {
    const painel = $("painel-tarifaria");
    const marcar = (e) => e.isTrusted && e.target.id && digitados.add(e.target.id);
    painel.addEventListener("input", marcar, true);
    painel.addEventListener("change", marcar, true);
    $("t-scan-conta-btn").addEventListener("click", escanear);
    $("t-scan-usar-tarifas").addEventListener("click", usarTarifasDaConta);
  }

  /** Outra simulação vai ser aberta: nada da leitura anterior vale para ela. */
  function aoCarregar() {
    versao++;
    carregada = true;
    tarifasDaConta = null;
    digitados.clear();
    $("painel-tarifaria").querySelectorAll("[data-scan]").forEach((el) => delete el.dataset.scan);
    $("t-scan-conta-arquivo").value = "";
    $("t-scan-conta-status").textContent = "";
    $("t-scan-usar-tarifas").classList.add("hidden");
  }

  return { init, aoCarregar };
}
