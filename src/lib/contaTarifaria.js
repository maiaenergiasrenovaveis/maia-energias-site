// Interpreta o JSON devolvido pela leitura automática da conta (tipo "tarifaria" no worker)
// para o formato do painel de migração tarifária. Sem DOM: dá pra testar no node.
import { SUBGRUPOS } from "./migracaoTarifaria.js";

/**
 * Número como impresso na fatura ("47.085,98", "12.800", "R$ 1.234,56", "12,00-") ou já numérico.
 * `milhar: false` para tarifas e percentuais, em que "0.551" não pode virar 551.
 */
export function numeroBr(valor, { milhar = true } = {}) {
  if (typeof valor === "number") return Number.isFinite(valor) ? valor : null;
  if (typeof valor !== "string") return null;
  let s = valor.replace(/R\$|kWh|kW|%|\s/gi, "");
  if (!s) return null;
  const negativoNoFim = s.endsWith("-");
  if (negativoNoFim) s = s.slice(0, -1);
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  else if (milhar && /^-?[1-9]\d{0,2}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "");
  if (!/^-?\d*\.?\d+$/.test(s)) return null;
  const n = Number(s);
  return negativoNoFim ? -n : n;
}

const normalizar = (texto) =>
  String(texto ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();

const porUf = (mapa) => (texto, uf) => mapa[uf] ?? null;

// Nome comercial impresso na conta -> nome do agente nos dados abertos da ANEEL. A ordem importa.
const APELIDOS = [
  [/ELETROPAULO|ENEL.*\b(SAO PAULO|SP)\b/, "ELETROPAULO"],
  [/\bAMPLA\b|ENEL.*\b(RIO|RJ)\b/, "ENEL RJ"],
  [/COELCE|ENEL.*\b(CEARA|CE)\b/, "ENEL CE"],
  [/\bENEL\b/, porUf({ SP: "ELETROPAULO", RJ: "ENEL RJ", CE: "ENEL CE" })],
  [/COSERN/, "COSERN"],
  [/COELBA/, "COELBA"],
  [/CELPE\b|NEOENERGIA.*PERNAMBUCO/, "Neoenergia PE"],
  [/\bCEB\b|NEOENERGIA.*BRASILIA/, "Neoenergia Brasília"],
  [/ELEKTRO/, "ELEKTRO"],
  [/NEOENERGIA/, porUf({ RN: "COSERN", BA: "COELBA", PE: "Neoenergia PE", DF: "Neoenergia Brasília", SP: "ELEKTRO", MS: "ELEKTRO" })],
  [/PIRATININGA/, "CPFL-PIRATINING"],
  [/CPFL.*PAULISTA|PAULISTA DE FORCA/, "CPFL-PAULISTA"],
  [/CPFL.*SANTA CRUZ/, "CPFL Santa Cruz"], // "CPFL SANTA CRUZ" (maiúsculo) é o agente antigo, de 2017
  [/\bRGE\b|RIO GRANDE ENERGIA/, "RGE"], // "RGE SUL" parou em 2019
  [/CEMIG/, "CEMIG-D"],
  [/COPEL/, "COPEL-DIS"],
  [/CELESC/, "CELESC"],
  [/\bLIGHT\b/, "LIGHT SESA"],
  [/BANDEIRANTE/, "EDP SP"],
  [/ESCELSA/, "EDP ES"],
  [/\bEDP\b/, porUf({ SP: "EDP SP", ES: "EDP ES" })],
  [/CEEE/, "CEEE-D"],
  [/CELG|EQUATORIAL.*GOIAS/, "EQUATORIAL GO"],
  [/CELPA|EQUATORIAL.*\bPARA\b/, "EQUATORIAL PA"],
  [/CEMAR|EQUATORIAL.*MARANHAO/, "EQUATORIAL MA"],
  [/CEPISA|EQUATORIAL.*PIAUI/, "EQUATORIAL PI"],
  [/\bCEAL\b|EQUATORIAL.*ALAGOAS/, "EQUATORIAL AL"],
  [/EQUATORIAL/, porUf({ GO: "EQUATORIAL GO", PA: "EQUATORIAL PA", MA: "EQUATORIAL MA", PI: "EQUATORIAL PI", AL: "EQUATORIAL AL", RS: "CEEE-D", AP: "CEA" })],
  [/CERON|ENERGISA.*RONDONIA/, "ERO"],
  [/ENERGISA.*MATO GROSSO DO SUL/, "EMS"],
  [/ENERGISA.*MATO GROSSO/, "EMT"],
  [/ENERGISA.*TOCANTINS/, "ETO"],
  [/ENERGISA.*SERGIPE/, "ESE"],
  [/BORBOREMA/, "EBO"],
  [/ENERGISA.*PARAIBA/, "EPB"],
  [/ELETROACRE|ENERGISA.*ACRE/, "EAC"],
  [/ENERGISA.*MINAS/, "EMR"],
  [/ENERGISA.*SUL SUDESTE/, "ESS"],
  [/ENERGISA/, porUf({ RO: "ERO", MS: "EMS", MT: "EMT", TO: "ETO", SE: "ESE", PB: "EPB", AC: "EAC", MG: "EMR", RJ: "EMR", SP: "ESS", PR: "ESS" })],
  [/AMAZONAS/, "Âmbar Amazonas"],
  [/RORAIMA/, "Âmbar Roraima"],
];

/** Devolve o nome presente em `lista` (a da ANEEL) ou null quando não dá pra ter certeza. */
export function nomeDistribuidoraAneel(texto, uf, lista) {
  const t = normalizar(texto);
  if (!t) return null;
  const exato = lista.find((n) => normalizar(n) === t);
  const apelido = APELIDOS.find(([regex]) => regex.test(t));
  if (apelido) {
    const nome = typeof apelido[1] === "function" ? apelido[1](t, String(uf ?? "").toUpperCase()) : apelido[1];
    if (nome && lista.includes(nome)) return nome;
  }
  if (exato) return exato;
  return lista.find((n) => normalizar(n).length >= 4 && ` ${t} `.includes(` ${normalizar(n)} `)) ?? null;
}

const SUBGRUPOS_NAO_COBERTOS = ["B1", "B2", "B4"];

function enquadramentoDaConta(raw) {
  const bruto = String(raw.subgrupo ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const sg = Object.keys(SUBGRUPOS).find((k) => k.toUpperCase() === bruto);
  const modalidadeLida = String(raw.modalidade ?? "");
  if (SUBGRUPOS_NAO_COBERTOS.includes(bruto)) return { enquadramento: null, aviso: `A conta é do subgrupo ${bruto}: o simulador cobre o B3 e o grupo A. Confira e preencha o enquadramento à mão.` };
  if (/branca/i.test(modalidadeLida)) return { enquadramento: null, aviso: "A conta é de Tarifa Branca, que não está neste simulador." };
  if (!sg) return { enquadramento: null, aviso: "Não identifiquei o subgrupo na conta: confira o enquadramento." };
  const opcoes = SUBGRUPOS[sg].modalidades;
  const pedida = raw.optante_b === true ? "Optante B" : opcoes.length === 1 ? opcoes[0] : modalidadeLida;
  const modalidade = opcoes.find((m) => m.toLowerCase() === pedida.toLowerCase());
  if (!modalidade) return { enquadramento: null, aviso: `Li o subgrupo ${sg}, mas não a modalidade${modalidadeLida ? ` ("${modalidadeLida}" não vale para esse subgrupo)` : ""}: confira o enquadramento.` };
  return { enquadramento: { subgrupo: sg, modalidade }, aviso: null };
}

// Itens que o motor calcula sozinho (não podem entrar de novo em "outros") e cobranças que não se repetem.
const CALCULADO_PELO_SIMULADOR = /subven|incentiv|apcei|desconto|ultrapass|demanda|consumo|energia|tusd|ilumina|cosip|\bcip\b|reativ|ufer|dmcr|\bicms\b|\bpis\b|cofins/i;
const AVULSO = /multa|juros|corre[cç][aã]o|atualiza|parcela|\bmora\b/i;

function separarOutros(itens) {
  const somados = [];
  const avulsos = [];
  const ignorados = [];
  for (const item of Array.isArray(itens) ? itens : []) {
    const descricao = String(item?.descricao ?? "").slice(0, 80);
    const valor = numeroBr(item?.valor);
    if (!descricao || valor == null || valor === 0) continue;
    const linha = { descricao, valor };
    if (AVULSO.test(descricao)) avulsos.push(linha);
    else if (!/bandeira/i.test(descricao) && CALCULADO_PELO_SIMULADOR.test(descricao)) ignorados.push(linha);
    else somados.push(linha);
  }
  const total = somados.length ? Math.round(somados.reduce((s, x) => s + x.valor, 0) * 100) / 100 : null;
  return { total, somados, avulsos, ignorados };
}

const NOMES_MES = ["JAN", "FEV", "MAR", "ABR", "MAI", "JUN", "JUL", "AGO", "SET", "OUT", "NOV", "DEZ"];
// "06/2026", "JUN/26" -> número que ordena no tempo; null se não der pra saber o ano
function ordemDoMes(rotulo) {
  const m = /(\d{1,2}|[A-Z]{3})[A-Z]*\s*[\/\- ]\s*(\d{4}|\d{2})\b/.exec(rotulo.toUpperCase());
  if (!m) return null;
  const mes = /\d/.test(m[1]) ? Number(m[1]) : NOMES_MES.indexOf(m[1]) + 1;
  if (mes < 1 || mes > 12) return null;
  return (m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2])) * 12 + mes;
}

/** Os 12 meses mais recentes da tabela de demanda medida, do mais novo para o mais antigo. */
function historicoDeDemanda(linhas) {
  const medida = (v) => {
    const n = numeroBr(v);
    return n != null && n >= 0 ? n : null;
  };
  const lidas = (Array.isArray(linhas) ? linhas : [])
    .map((l) => ({ mes: String(l?.mes ?? "").trim().slice(0, 12), ponta: medida(l?.ponta), foraPonta: medida(l?.fora_ponta) }))
    .filter((l) => l.ponta != null || l.foraPonta != null);
  // sem ano em todos, vale a ordem impressa
  if (lidas.every((l) => ordemDoMes(l.mes) != null)) lidas.sort((a, b) => ordemDoMes(b.mes) - ordemDoMes(a.mes));
  return lidas.slice(0, 12);
}

const positivo = (n) => (n != null && n > 0 ? n : null);
const soma = (a, b) => (a != null && b != null ? a + b : null);
const texto = (v) => (typeof v === "string" && v.trim() && v.trim().toLowerCase() !== "null" ? v.trim().slice(0, 120) : null);

/** JSON cru do modelo -> dados prontos pro painel; o que não foi lido fica null. */
export function interpretarConta(raw = {}) {
  const { enquadramento, aviso } = enquadramentoDaConta(raw);
  const qtd = (campo) => {
    const n = numeroBr(raw[campo]);
    return n != null && n >= 0 ? n : null;
  };
  const tarifa = (campo) => positivo(numeroBr(raw[campo], { milhar: false }));
  const comoB = !!enquadramento && (enquadramento.subgrupo === "B3" || enquadramento.modalidade === "Optante B");

  const ep = qtd("energia_ponta_kwh");
  const efp = qtd("energia_fora_ponta_kwh");
  const total = qtd("energia_total_kwh") ?? soma(ep, efp);
  // conta faturada pela tarifa B tem um consumo só: a ponta fica por conta de quem simula
  const consumo = comoB ? { ponta: null, foraPonta: total, semPostos: total != null } : { ponta: ep, foraPonta: efp, semPostos: false };

  const desc = numeroBr(raw.desconto_incentivada_percent, { milhar: false });
  const percent = desc != null && desc > 0 && desc <= 100 ? desc : null;
  const modo = ["credito", "icms"].includes(raw.desconto_incentivada_como) ? raw.desconto_incentivada_como : null;
  const temDesconto = raw.desconto_incentivada === true || percent != null || modo != null;

  const icms = numeroBr(raw.icms_percent, { milhar: false });
  const pis = numeroBr(raw.pis_cofins_percent, { milhar: false });
  const uf = texto(raw.uf)?.toUpperCase();

  return {
    cliente: texto(raw.cliente),
    cidade: texto(raw.cidade),
    uf: /^[A-Z]{2}$/.test(uf ?? "") ? uf : null,
    distribuidora: texto(raw.distribuidora),
    referencia: texto(raw.referencia),
    enquadramento,
    avisoEnquadramento: aviso,
    comoB,
    consumo,
    medida: { ponta: qtd("demanda_medida_ponta_kw"), foraPonta: qtd("demanda_medida_fora_ponta_kw") },
    historico: historicoDeDemanda(raw.historico_demanda),
    contratada: { foraPonta: positivo(qtd("demanda_contratada_kw")), ponta: positivo(qtd("demanda_contratada_ponta_kw")) },
    tarifas: {
      grupoB: soma(tarifa("tusd_unica"), tarifa("te_unica")) ?? soma(tarifa("tusd_fora_ponta"), tarifa("te_fora_ponta")),
      ponta: soma(tarifa("tusd_ponta"), tarifa("te_ponta")),
      foraPonta: soma(tarifa("tusd_fora_ponta"), tarifa("te_fora_ponta")),
      tusdPonta: tarifa("tusd_ponta"),
      tusdForaPonta: tarifa("tusd_fora_ponta"),
      demanda: tarifa("tarifa_demanda"),
      demandaPonta: tarifa("tarifa_demanda_ponta"),
    },
    mercadoLivre: raw.mercado_livre === true,
    desconto: { presente: temDesconto, percent, modo },
    reativo: qtd("reativo_excedente_rs"),
    iluminacao: qtd("iluminacao_publica_rs"),
    outros: separarOutros(raw.outros_itens),
    icms: icms != null && icms > 0 && icms < 50 ? icms : null,
    pisCofins: pis != null && pis > 0 && pis < 20 ? pis : null,
  };
}
