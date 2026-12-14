// Dashboard de ofertas (/interno/dashboard): lê /interno/api/simulacoes e muda status/anotações
// via PATCH /interno/api/simulacoes/:id.

const $ = (id) => document.getElementById(id);
const brl = (n) => (Number(n) || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
const pct = (n) => `${(Number(n) || 0).toLocaleString("pt-BR", { maximumFractionDigits: 0 })}%`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const TIPOS = {
  solar: { nome: "Solar · Grupo B", cor: "text-maia-blue-dark" },
  bess: { nome: "Eficiência + BESS · Grupo A", cor: "text-maia-orange-dark" },
  migracao: { nome: "Migração B → A", cor: "text-maia-green" },
  tarifaria: { nome: "Migração tarifária", cor: "text-maia-navy" },
  carregador: { nome: "Carregador veicular", cor: "text-slate-500" },
};
const STATUS = [
  { id: "rascunho", nome: "Rascunho", cor: "bg-slate-300", chip: "bg-slate-100 text-slate-600" },
  { id: "enviada", nome: "Enviada", cor: "bg-maia-blue", chip: "bg-blue-50 text-maia-blue-dark" },
  { id: "negociacao", nome: "Em negociação", cor: "bg-maia-orange", chip: "bg-amber-50 text-maia-orange-dark" },
  { id: "ganha", nome: "Ganha", cor: "bg-maia-green", chip: "bg-green-50 text-green-700" },
  { id: "perdida", nome: "Perdida", cor: "bg-red-400", chip: "bg-red-50 text-red-600" },
];
const statusDe = (id) => STATUS.find((s) => s.id === id) || STATUS[0];

let todas = [];

const valor = (o) => Number(o.resumo?.investimento) || 0;
const economia = (o) => Number(o.resumo?.economiaAnual) || 0;

function noPeriodo(o, periodo) {
  if (periodo === "tudo") return true;
  const agora = new Date();
  const t = o.criado_em;
  if (periodo === "mes") return t >= new Date(agora.getFullYear(), agora.getMonth(), 1).getTime();
  if (periodo === "ano") return t >= new Date(agora.getFullYear(), 0, 1).getTime();
  return t >= Date.now() - Number(periodo) * 86400000;
}

function filtradas({ ignorarStatus = false } = {}) {
  const periodo = $("f-periodo").value;
  const tipo = $("f-tipo").value;
  const status = $("f-status").value;
  const busca = $("f-busca").value.trim().toLowerCase();
  return todas.filter((o) => {
    if (!noPeriodo(o, periodo)) return false;
    if (tipo && o.tipo !== tipo) return false;
    if (!ignorarStatus && status) {
      if (status === "aberta" ? !["enviada", "negociacao"].includes(o.status) : o.status !== status) return false;
    }
    if (busca) {
      const r = o.resumo || {};
      const texto = [o.cliente, r.codigo, r.cidade, r.responsavel, r.potencia, o.notas, TIPOS[o.tipo]?.nome].join(" ").toLowerCase();
      if (!texto.includes(busca)) return false;
    }
    return true;
  });
}

function kpi(titulo, valorTxt, sub = "") {
  return `<div class="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
    <p class="text-xs font-semibold uppercase tracking-wide text-slate-500">${titulo}</p>
    <p class="mt-1 text-2xl font-bold text-maia-navy">${valorTxt}</p>
    ${sub ? `<p class="mt-0.5 text-xs text-slate-500">${sub}</p>` : ""}
  </div>`;
}

function render() {
  // KPIs e funil ignoram o filtro de status (senão o funil mostraria só uma etapa)
  const base = filtradas({ ignorarStatus: true });
  const lista = filtradas();
  const por = (st) => base.filter((o) => o.status === st);
  const soma = (arr, f = valor) => arr.reduce((s, o) => s + f(o), 0);

  const abertas = base.filter((o) => ["enviada", "negociacao"].includes(o.status));
  const ganhas = por("ganha");
  const perdidas = por("perdida");
  const decididas = ganhas.length + perdidas.length;
  const enviadas = base.filter((o) => o.status !== "rascunho");
  $("kpis").innerHTML = [
    kpi("Ofertas enviadas", enviadas.length, `${brl(soma(enviadas))} em propostas · ${por("rascunho").length} rascunho(s)`),
    kpi("Em aberto", brl(soma(abertas)), `${abertas.length} oferta(s) enviada(s) ou em negociação`),
    kpi("Ganhas", brl(soma(ganhas)), `${ganhas.length} oferta(s)`),
    kpi("Taxa de conversão", decididas ? pct((ganhas.length / decididas) * 100) : "—", decididas ? `${ganhas.length} ganha(s) de ${decididas} decidida(s)` : "nenhuma oferta decidida ainda"),
    kpi("Economia gerada (ganhas)", brl(soma(ganhas, economia)), "economia anual estimada aos clientes"),
  ].join("");

  const maxFunil = Math.max(1, ...STATUS.map((s) => soma(por(s.id))));
  $("funil").innerHTML = STATUS.map((s) => {
    const arr = por(s.id);
    const v = soma(arr);
    return `<div class="grid grid-cols-[8rem_1fr_auto] items-center gap-3 text-sm">
      <span class="font-semibold text-slate-600">${s.nome}</span>
      <div class="h-6 rounded bg-slate-100"><div class="h-6 rounded ${s.cor}" style="width:${Math.max(v ? 2 : 0, (v / maxFunil) * 100)}%"></div></div>
      <span class="whitespace-nowrap text-right tabular-nums"><b>${brl(v)}</b> <span class="text-slate-500">· ${arr.length}</span></span>
    </div>`;
  }).join("");

  const linhasTipo = Object.entries(TIPOS)
    .map(([id, t]) => {
      const arr = base.filter((o) => o.tipo === id);
      if (!arr.length) return "";
      const g = arr.filter((o) => o.status === "ganha");
      const dec = g.length + arr.filter((o) => o.status === "perdida").length;
      return `<tr class="border-t border-slate-100">
        <td class="py-2 font-semibold ${t.cor}">${t.nome}</td>
        <td class="text-right tabular-nums">${arr.length}</td>
        <td class="text-right tabular-nums">${brl(soma(arr))}</td>
        <td class="text-right tabular-nums">${g.length} · ${brl(soma(g))}</td>
        <td class="text-right tabular-nums">${dec ? pct((g.length / dec) * 100) : "—"}</td>
      </tr>`;
    })
    .join("");
  $("por-tipo").innerHTML = linhasTipo
    ? `<thead><tr class="text-left text-xs uppercase text-slate-500"><th class="py-1">Produto</th><th class="text-right">Ofertas</th><th class="text-right">Valor</th><th class="text-right">Ganhas</th><th class="text-right">Conversão</th></tr></thead><tbody>${linhasTipo}</tbody>`
    : `<tbody><tr><td class="py-4 text-center text-slate-500">Sem ofertas no período.</td></tr></tbody>`;

  $("qtd").textContent = `(${lista.length})`;
  $("vazio").classList.toggle("hidden", lista.length > 0);
  $("tabela").innerHTML = lista.length
    ? `<thead><tr class="text-left text-xs uppercase text-slate-500">
        <th class="py-1">Data</th><th>Cliente</th><th>Produto</th><th class="text-right">Valor</th><th class="text-right">Economia/ano</th><th class="text-right">Payback</th><th>Status</th><th>Anotações</th><th></th>
      </tr></thead><tbody>${lista.map(linha).join("")}</tbody>`
    : "";

  $("tabela").querySelectorAll("select[data-status]").forEach((sel) => sel.addEventListener("change", () => mudar(sel.dataset.status, { status: sel.value })));
  $("tabela").querySelectorAll("button[data-notas]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const o = todas.find((x) => String(x.id) === btn.dataset.notas);
      const notas = prompt(`Anotações — ${o.cliente || "(sem nome)"}\n(próximo passo, motivo da perda, contato…)`, o.notas || "");
      if (notas !== null) mudar(o.id, { notas });
    })
  );
  $("tabela").querySelectorAll("button[data-excluir]").forEach((btn) => btn.addEventListener("click", () => excluir(btn.dataset.excluir)));
}

function linha(o) {
  const r = o.resumo || {};
  const t = TIPOS[o.tipo] || { nome: o.tipo, cor: "" };
  const s = statusDe(o.status);
  const payback = r.paybackMeses ? (r.paybackMeses >= 24 ? `${(r.paybackMeses / 12).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} anos` : `${Math.round(r.paybackMeses)} meses`) : "—";
  const detalhes = [r.codigo, r.cidade, r.responsavel].filter(Boolean).map(esc).join(" · ");
  const extra = [r.potencia, r.modo === "eaas" ? `EaaS ${brl(r.mensalidade)}/mês` : null, r.mercadoLivre ? "+ Mercado Livre" : null].filter(Boolean).map(esc).join(" · ");
  return `<tr class="border-t border-slate-100 align-top">
    <td class="whitespace-nowrap py-2 text-xs text-slate-500">${new Date(o.criado_em).toLocaleDateString("pt-BR")}</td>
    <td class="py-2"><p class="font-semibold text-maia-navy">${esc(o.cliente) || "(sem nome)"}</p>${detalhes ? `<p class="text-xs text-slate-500">${detalhes}</p>` : ""}</td>
    <td class="py-2"><p class="text-xs font-semibold ${t.cor}">${t.nome}</p>${extra ? `<p class="text-xs text-slate-500">${extra}</p>` : ""}</td>
    <td class="whitespace-nowrap py-2 text-right tabular-nums">${valor(o) ? brl(valor(o)) : "—"}</td>
    <td class="whitespace-nowrap py-2 text-right tabular-nums">${economia(o) ? brl(economia(o)) : "—"}</td>
    <td class="whitespace-nowrap py-2 text-right tabular-nums">${payback}</td>
    <td class="py-2"><select data-status="${o.id}" class="rounded-md border-0 px-2 py-1 text-xs font-semibold ${s.chip}">
      ${STATUS.map((x) => `<option value="${x.id}" ${x.id === o.status ? "selected" : ""}>${x.nome}</option>`).join("")}
    </select>${o.status_em ? `<p class="mt-0.5 text-[10px] text-slate-400">desde ${new Date(o.status_em).toLocaleDateString("pt-BR")}</p>` : ""}</td>
    <td class="max-w-[16rem] py-2 text-xs text-slate-600"><button data-notas="${o.id}" class="max-w-[16rem] whitespace-pre-wrap text-left [overflow-wrap:anywhere] hover:text-maia-blue-dark">${o.notas ? esc(o.notas) : '<span class="text-slate-400">+ anotar</span>'}</button></td>
    <td class="whitespace-nowrap py-2 text-right text-xs">
      <a href="/interno/simulador?sim=${o.id}" class="font-semibold text-maia-blue-dark hover:underline">Abrir</a>
      <a href="/interno/simulador?copiar=${o.id}" title="Abre uma cópia no simulador, com número novo" class="ml-2 font-semibold text-maia-green hover:underline">⧉ Copiar</a>
      <button data-excluir="${o.id}" class="ml-2 text-red-600 hover:underline">Excluir</button>
    </td>
  </tr>`;
}

function aviso(texto, erro = false) {
  $("msg").textContent = texto;
  $("msg").className = `text-xs ${erro ? "text-red-600" : "text-slate-500"}`;
  if (!erro) setTimeout(() => ($("msg").textContent = ""), 3000);
}

async function mudar(id, patch) {
  try {
    const res = await fetch(`/interno/api/simulacoes/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw new Error();
    const o = todas.find((x) => String(x.id) === String(id));
    Object.assign(o, patch);
    if (patch.status) o.status_em = Date.now();
    render();
    aviso("Salvo.");
  } catch {
    aviso("Não foi possível salvar agora — tente de novo.", true);
    render();
  }
}

async function excluir(id) {
  const o = todas.find((x) => String(x.id) === String(id));
  if (!confirm(`Excluir a oferta de ${o?.cliente || "(sem nome)"}? A simulação salva também é apagada e isso não pode ser desfeito.`)) return;
  try {
    const res = await fetch(`/interno/api/simulacoes/${id}`, { method: "DELETE" });
    if (!res.ok) throw new Error();
    todas = todas.filter((x) => String(x.id) !== String(id));
    render();
  } catch {
    aviso("Não foi possível excluir agora — tente de novo.", true);
  }
}

function exportarCsv() {
  const cab = ["Data", "Código", "Cliente", "Cidade", "Responsável", "Produto", "Potência", "Modo", "Valor (R$)", "Economia anual (R$)", "Payback (meses)", "Status", "Status desde", "Anotações"];
  const linhas = filtradas().map((o) => {
    const r = o.resumo || {};
    return [
      new Date(o.criado_em).toLocaleDateString("pt-BR"),
      r.codigo,
      o.cliente,
      r.cidade,
      r.responsavel,
      TIPOS[o.tipo]?.nome || o.tipo,
      r.potencia,
      r.modo === "eaas" ? "EaaS" : r.modo === "capex" ? "CAPEX" : "",
      valor(o) ? Math.round(valor(o)) : "",
      economia(o) ? Math.round(economia(o)) : "",
      r.paybackMeses ? Math.round(r.paybackMeses) : "",
      statusDe(o.status).nome,
      o.status_em ? new Date(o.status_em).toLocaleDateString("pt-BR") : "",
      o.notas,
    ];
  });
  const csv = [cab, ...linhas].map((l) => l.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(";")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" }));
  a.download = `ofertas-maia-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function carregar() {
  try {
    const res = await fetch("/interno/api/simulacoes", { cache: "no-store" });
    if (!res.ok) throw new Error();
    const { results } = await res.json();
    todas = (results || []).map((o) => ({ ...o, status: o.status || "rascunho" }));
    render();
  } catch {
    aviso("Erro ao carregar as ofertas.", true);
  }
}

["f-periodo", "f-tipo", "f-status"].forEach((id) => $(id).addEventListener("change", render));
$("f-busca").addEventListener("input", render);
$("btn-csv").addEventListener("click", exportarCsv);
carregar();
