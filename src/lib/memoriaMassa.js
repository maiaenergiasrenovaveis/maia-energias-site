// Memória de massa (demanda ponto a ponto, normalmente de 15 em 15 minutos): leitura do arquivo
// no próprio navegador e resumo por posto horário, pra dimensionar o BESS pelo que foi medido
// em vez da média mensal.

const DIA_MS = 86400000;

// ---------- leitura de arquivo ----------
// (reativo: ver dimensionarBancoCapacitores, no fim do arquivo)
// Um .xlsx é um zip de XMLs; DecompressionStream (nativo) evita carregar uma biblioteca só
// pra ler duas colunas.
async function descompactar(bytes) {
  const fluxo = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(fluxo).arrayBuffer());
}

async function abrirZip(buffer) {
  const v = new DataView(buffer);
  let fim = buffer.byteLength - 22;
  while (fim >= 0 && v.getUint32(fim, true) !== 0x06054b50) fim--;
  if (fim < 0) throw new Error("arquivo não é um .xlsx válido");
  const total = v.getUint16(fim + 10, true);
  let pos = v.getUint32(fim + 16, true);
  const entradas = new Map();
  for (let i = 0; i < total; i++) {
    const metodo = v.getUint16(pos + 10, true);
    const tamanho = v.getUint32(pos + 20, true);
    const nomeLen = v.getUint16(pos + 28, true);
    const extraLen = v.getUint16(pos + 30, true);
    const comentLen = v.getUint16(pos + 32, true);
    const local = v.getUint32(pos + 42, true);
    const nome = new TextDecoder().decode(new Uint8Array(buffer, pos + 46, nomeLen));
    entradas.set(nome, { metodo, tamanho, local });
    pos += 46 + nomeLen + extraLen + comentLen;
  }
  return async (nome) => {
    const e = entradas.get(nome);
    if (!e) return null;
    const inicio = e.local + 30 + v.getUint16(e.local + 26, true) + v.getUint16(e.local + 28, true);
    const bytes = new Uint8Array(buffer, inicio, e.tamanho);
    return new TextDecoder().decode(e.metodo === 8 ? await descompactar(bytes) : bytes);
  };
}

const textoXml = (s) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const juntarTextos = (xml) => textoXml([...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));
const colunaIndice = (letras) => [...letras].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

export async function lerLinhasXlsx(buffer) {
  const ler = await abrirZip(buffer);
  const compartilhadas = [...((await ler("xl/sharedStrings.xml")) ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => juntarTextos(m[1]));
  const planilha = await ler("xl/worksheets/sheet1.xml");
  if (!planilha) throw new Error("não encontrei a primeira aba da planilha");
  const linhas = [];
  for (const [, conteudo] of planilha.matchAll(/<row[^>]*?>([\s\S]*?)<\/row>/g)) {
    const linha = [];
    for (const [, atributos, corpo = ""] of conteudo.matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = atributos.match(/r="([A-Z]+)\d+"/);
      if (!ref) continue;
      const tipo = atributos.match(/t="(\w+)"/)?.[1];
      const valor = corpo.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      linha[colunaIndice(ref[1])] = tipo === "s" ? compartilhadas[Number(valor)] : tipo === "inlineStr" ? juntarTextos(corpo) : valor != null ? textoXml(valor) : null;
    }
    linhas.push(linha);
  }
  return linhas;
}

export function lerLinhasCsv(texto) {
  const separador = texto.includes(";") ? ";" : texto.includes("\t") ? "\t" : ",";
  return texto.split(/\r?\n/).map((l) => l.split(separador).map((c) => c.replace(/^"|"$/g, "")));
}

// ---------- interpretação ----------
function paraNumero(v) {
  if (typeof v !== "string") return Number(v);
  const s = v.trim();
  return Number(s.includes(",") ? s.replace(/\./g, "").replace(",", ".") : s);
}

// devolve o instante em milissegundos "UTC" (sem fuso/horário de verão: é a hora do medidor)
function paraInstante(v) {
  const s = String(v ?? "").trim();
  const br = s.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{1,2}):(\d{2})/);
  if (br) return Date.UTC(+br[3], br[2] - 1, +br[1], +br[4], +br[5]);
  const serial = Number(s);
  if (serial > 30000 && serial < 80000) return Math.round((serial - 25569) * 1440) * 60000;
  return null;
}

export function extrairIntervalos(linhas) {
  const iCab = linhas.findIndex((l) => l?.some((c) => /data/i.test(c ?? "")) && l.some((c) => /demanda.*kw/i.test(c ?? "")));
  if (iCab < 0) throw new Error('não encontrei o cabeçalho com as colunas "Data/Hora" e "Demanda Ativa (kW)"');
  const colData = linhas[iCab].findIndex((c) => /data/i.test(c ?? ""));
  const colKw = linhas[iCab].findIndex((c) => /demanda.*kw/i.test(c ?? ""));
  // reativo (quando a distribuidora exporta): demanda reativa em kvar e energia excedente em kvarh
  const colKvar = linhas[iCab].findIndex((c) => /(fdr|reativ).*kvar\b/i.test(c ?? ""));
  const colErex = linhas[iCab].findIndex((c) => /erex/i.test(c ?? ""));
  const lidos = [];
  for (const l of linhas.slice(iCab + 1)) {
    const t = paraInstante(l?.[colData]);
    const kw = paraNumero(l?.[colKw]);
    if (t == null || !Number.isFinite(kw)) continue;
    const item = { t, kw };
    const kvar = colKvar < 0 ? NaN : paraNumero(l[colKvar]);
    const erex = colErex < 0 ? NaN : paraNumero(l[colErex]);
    if (Number.isFinite(kvar)) item.kvar = kvar;
    if (Number.isFinite(erex)) item.erex = erex;
    lidos.push(item);
  }
  if (lidos.length < 96) throw new Error("menos de um dia de medições no arquivo");
  lidos.sort((a, b) => a.t - b.t);
  const passos = lidos.slice(1, 200).map((x, i) => x.t - lidos[i].t).sort((a, b) => a - b);
  const passoMs = passos[Math.floor(passos.length / 2)] || 15 * 60000;
  // o carimbo da concessionária marca o FIM do intervalo (00:15 = 00:00 às 00:15)
  return { passoMs, intervalos: lidos.map((x) => ({ ...x, t: x.t - passoMs })) };
}

// ---------- feriados nacionais (não têm horário de ponta) ----------
function pascoa(ano) {
  const a = ano % 19, b = Math.floor(ano / 100), c = ano % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  return Date.UTC(ano, Math.floor((h + l - 7 * m + 114) / 31) - 1, ((h + l - 7 * m + 114) % 31) + 1);
}

const cacheFeriados = new Map();
function feriados(ano) {
  if (!cacheFeriados.has(ano)) {
    const fixos = [[1, 1], [4, 21], [5, 1], [9, 7], [10, 12], [11, 2], [11, 15], [11, 20], [12, 25]].map(([m, d]) => Date.UTC(ano, m - 1, d));
    const moveis = [-48, -47, -2, 60].map((n) => pascoa(ano) + n * DIA_MS);
    cacheFeriados.set(ano, new Set([...fixos, ...moveis]));
  }
  return cacheFeriados.get(ano);
}

function ehPonta(t, inicioMin, horas) {
  const d = new Date(t);
  const semana = d.getUTCDay();
  if (semana === 0 || semana === 6) return false;
  const dia = t - (t % DIA_MS);
  if (feriados(d.getUTCFullYear()).has(dia)) return false;
  const minuto = (t - dia) / 60000;
  return minuto >= inicioMin && minuto < inicioMin + horas * 60;
}

/**
 * @param {{t:number, kw:number}[]} intervalos
 * @param {object} p
 * @param {number} p.passoMs
 * @param {number} p.inicioPontaMin - minuto do dia em que começa a ponta (ex.: 17h30 = 1050)
 * @param {number} p.horasPonta
 * @param {number} p.fator - medidor -> faturado (perdas/constante); 1 se o arquivo já bate com a fatura
 * @param {Set<string>} [p.excluidos] - dias (AAAA-MM-DD) que não entram no pico e na maior energia
 *   do dimensionamento; o consumo dos meses continua completo, porque é o que foi faturado
 */
export function resumirMemoria(intervalos, { passoMs, inicioPontaMin, horasPonta, fator, excluidos }) {
  const horasPasso = passoMs / 3600000;
  const meses = new Map();
  const energiaPontaDia = new Map();
  const picoPontaDia = new Map();
  for (const { t, kw: bruto, erex } of intervalos) {
    const kw = bruto * fator;
    const chave = new Date(t).toISOString().slice(0, 7);
    if (!meses.has(chave)) meses.set(chave, { mes: chave, energiaPontaKwh: 0, energiaForaPontaKwh: 0, demandaPontaKw: 0, demandaForaPontaKw: 0, maiorEnergiaDiaKwh: 0, dias: new Set() });
    const m = meses.get(chave);
    const dia = t - (t % DIA_MS);
    m.dias.add(dia);
    if (erex != null) {
      const campo = ehPonta(t, inicioPontaMin, horasPonta) ? "erexPontaKvarh" : "erexForaPontaKvarh";
      m[campo] = (m[campo] ?? 0) + erex * fator;
    }
    if (ehPonta(t, inicioPontaMin, horasPonta)) {
      m.energiaPontaKwh += kw * horasPasso;
      m.demandaPontaKw = Math.max(m.demandaPontaKw, kw);
      const acumulado = (energiaPontaDia.get(dia) ?? 0) + kw * horasPasso;
      energiaPontaDia.set(dia, acumulado);
      picoPontaDia.set(dia, Math.max(picoPontaDia.get(dia) ?? 0, kw));
      m.maiorEnergiaDiaKwh = Math.max(m.maiorEnergiaDiaKwh, acumulado);
    } else {
      m.energiaForaPontaKwh += kw * horasPasso;
      m.demandaForaPontaKw = Math.max(m.demandaForaPontaKw, kw);
    }
  }
  const lista = [...meses.values()].map((m) => ({ ...m, dias: m.dias.size }));
  const maior = (campo) => Math.max(...lista.map((m) => m[campo]));
  const diasPonta = [...energiaPontaDia].map(([dia, e]) => ({ dia, d: new Date(dia).toISOString().slice(0, 10), e, p: picoPontaDia.get(dia) ?? 0 }));
  const considerados = diasPonta.filter((x) => !excluidos?.has(x.d));
  return {
    meses: lista,
    energiaPontaDia,
    diasPonta,
    picoPontaKw: considerados.reduce((m, x) => Math.max(m, x.p), 0),
    maiorEnergiaDiaKwh: considerados.reduce((m, x) => Math.max(m, x.e), 0),
    picoForaPontaKw: maior("demandaForaPontaKw"),
  };
}

/** Cargas (kW) medidas na ponta de cada dia: Map dia -> [kW]. */
export function cargasPontaPorDia(intervalos, { inicioPontaMin, horasPonta, fator }) {
  const dias = new Map();
  for (const { t, kw } of intervalos) {
    if (!ehPonta(t, inicioPontaMin, horasPonta)) continue;
    const dia = t - (t % DIA_MS);
    if (!dias.has(dia)) dias.set(dia, []);
    dias.get(dia).push(kw * fator);
  }
  return dias;
}

/**
 * O que a bateria deixa de atender num dia, com a descarga repartida pela ponta: acha o menor
 * limite de demanda na distribuidora que a potência e a energia útil conseguem manter o tempo todo.
 * Devolve esse limite (sobraKw) e a energia comprada na ponta (faltaKwh); 0 e 0 = atende tudo.
 */
export function coberturaDoDia(cargas, horasPasso, potenciaKw, energiaUtilKwh) {
  const pico = cargas.reduce((m, c) => Math.max(m, c), 0);
  const descarga = (limite) => cargas.reduce((s, c) => s + Math.max(0, c - limite), 0) * horasPasso;
  let limite = Math.max(0, pico - potenciaKw);
  if (descarga(limite) > energiaUtilKwh) {
    let naoBasta = limite;
    limite = pico;
    for (let i = 0; i < 40; i++) {
      const meio = (naoBasta + limite) / 2;
      if (descarga(meio) > energiaUtilKwh) naoBasta = meio;
      else limite = meio;
    }
  }
  return { sobraKw: limite, faltaKwh: cargas.reduce((s, c) => s + Math.min(c, limite), 0) * horasPasso };
}

/**
 * Dias em que a folga fora de ponta (até `limiteKw`) entre o fim da ponta e a ponta seguinte não
 * comporta a recarga. Dias sem as medições seguintes completas ficam de fora da conta.
 */
export function verificarRecarga(intervalos, energiaPontaDia, { passoMs, inicioPontaMin, horasPonta, fator, rte, limiteKw, potenciaKw }) {
  const carga = new Map(intervalos.map((x) => [x.t, x.kw * fator]));
  const horasPasso = passoMs / 3600000;
  const passos = Math.round(((24 - horasPonta) * 3600000) / passoMs);
  let avaliados = 0;
  const semFolga = [];
  for (const [dia, energia] of energiaPontaDia) {
    if (energia <= 0) continue;
    let t = dia + (inicioPontaMin + horasPonta * 60) * 60000;
    let folga = 0;
    let completo = true;
    for (let i = 0; i < passos; i++, t += passoMs) {
      if (!carga.has(t)) completo = false;
      else folga += Math.min(potenciaKw, Math.max(0, limiteKw - carga.get(t))) * horasPasso;
    }
    const necessario = energia / rte;
    if (!completo && folga < necessario) continue;
    avaliados++;
    if (folga < necessario) semFolga.push({ dia, faltaKwh: necessario - folga });
  }
  return { avaliados, semFolga };
}

/**
 * Quanto da geração solar seria aproveitado, cruzando a carga medida com um dia solar médio (meia
 * senoide das 6h às 18h, sem variação de nuvens: é uma estimativa). Com BESS, a bateria é uma carga
 * a mais: depois de cada ponta ela fica devendo energia/rte, e o excedente solar paga essa recarga
 * (limitado à potência dela) até a ponta seguinte, inclusive no fim de semana. O que o sol não
 * pagar vem da rede.
 * @param {{t:number, kw:number}[]} intervalos - em ordem cronológica
 * @param {number[]} p.geracaoMensalKwh - 12 valores, em ordem de calendário (0 = janeiro)
 * @param {number} [p.potenciaBessKw] - potência máxima de carga; ausente/0 = sem limite
 */
export function estimarAutoconsumo(intervalos, energiaPontaDia, { passoMs, fator, geracaoMensalKwh, rte, comBess, potenciaBessKw }) {
  const horasPasso = passoMs / 3600000;
  const cargaMaximaPasso = (potenciaBessKw > 0 ? potenciaBessKw : Infinity) * horasPasso;
  let gerado = 0;
  let direto = 0;
  let noBess = 0;
  let recarga = 0;
  let pendente = 0;
  let dias = 0;
  let diaAtual = null;
  for (const { t, kw } of intervalos) {
    const dia = t - (t % DIA_MS);
    if (dia !== diaAtual) {
      // fecha o dia anterior: antes daquela ponta a bateria estava cheia (a rede completa o que faltar)
      const energiaPonta = comBess ? (energiaPontaDia.get(diaAtual) ?? 0) : 0;
      if (energiaPonta > 0) {
        pendente = energiaPonta / rte;
        recarga += pendente;
      }
      diaAtual = dia;
      dias++;
    }
    const hora = (t - dia) / 3600000 + horasPasso / 2;
    const energiaDia = geracaoMensalKwh[new Date(t).getUTCMonth()] / 30;
    const solarKw = hora > 6 && hora < 18 ? energiaDia * (Math.PI / 24) * Math.sin((Math.PI * (hora - 6)) / 12) : 0;
    const geradoPasso = solarKw * horasPasso;
    const diretoPasso = Math.min(solarKw, Math.max(0, kw * fator)) * horasPasso;
    const cargaPasso = Math.min(geradoPasso - diretoPasso, cargaMaximaPasso, pendente);
    gerado += geradoPasso;
    direto += diretoPasso;
    noBess += cargaPasso;
    pendente -= cargaPasso;
  }
  if (!(gerado > 0)) return null;
  return {
    direto: direto / gerado,
    aproveitado: (direto + noBess) / gerado,
    recargaPeloSol: recarga > 0 ? noBess / recarga : 0,
    excedenteMensalKwh: ((gerado - direto - noBess) / dias) * 30,
  };
}

/**
 * Banco de capacitores pela curva de carga com reativo. Regra de faturamento: integração horária,
 * referência 0,92 e indutivo cobrado das 6h às 24h (a madrugada é o período capacitivo) —
 * conferido com a coluna EREX da distribuidora. O banco é dimensionado para 99% dos intervalos.
 * "Projeto" desconta da potência ativa a usina solar (dia médio) e, com BESS, zera a ponta: o
 * reativo continua lá, então o fator de potência visto pelo medidor piora.
 * @param {number[]} p.geracaoMensalKwh - 12 valores (0 = janeiro); zeros = sem usina
 */
export function dimensionarBancoCapacitores(intervalos, { passoMs, fator, fpAlvo, geracaoMensalKwh, comBess, inicioPontaMin, horasPonta }) {
  const horasPasso = passoMs / 3600000;
  const tg = Math.tan(Math.acos(fpAlvo));
  const hoje = [];
  const projeto = [];
  const horas = new Map();
  const dias = new Set();
  let kwh = 0;
  let kvarh = 0;
  for (const { t, kw, kvar } of intervalos) {
    if (kvar == null || !(kw > 0 || kvar > 0)) continue;
    const p = kw * fator;
    const q = kvar * fator;
    const dia = t - (t % DIA_MS);
    const hora = (t - dia) / 3600000;
    const meio = hora + horasPasso / 2;
    const solarKw = meio > 6 && meio < 18 ? (geracaoMensalKwh[new Date(t).getUTCMonth()] / 30) * (Math.PI / 24) * Math.sin((Math.PI * (meio - 6)) / 12) : 0;
    const pProjeto = comBess && ehPonta(t, inicioPontaMin, horasPonta) ? 0 : Math.max(0, p - solarKw);
    dias.add(dia);
    kwh += p * horasPasso;
    kvarh += q * horasPasso;
    if (hora < 6) continue;
    hoje.push(Math.max(0, q - p * tg));
    projeto.push(Math.max(0, q - pProjeto * tg));
    const chave = Math.floor(t / 3600000);
    const h = horas.get(chave) ?? { p: 0, q: 0, s: 0 };
    h.p += p * horasPasso;
    h.q += q * horasPasso;
    h.s += pProjeto * horasPasso;
    horas.set(chave, h);
  }
  if (!hoje.length || !(kvarh > 0)) return null;

  const excedente = (ativo) => {
    let total = 0;
    for (const h of horas.values()) total += Math.max(0, 0.92 * Math.hypot(h[ativo], h.q) - h[ativo]);
    return (total / dias.size) * 30;
  };
  const resumo = (lista) => {
    lista.sort((a, b) => a - b);
    return { kvar99: lista[Math.min(lista.length - 1, Math.floor(0.99 * lista.length))], kvarMax: lista.at(-1) };
  };
  return {
    fpMedio: kwh / Math.hypot(kwh, kvarh),
    hoje: resumo(hoje),
    projeto: resumo(projeto),
    excedenteHojeKvarhMes: excedente("p"),
    excedenteProjetoKvarhMes: excedente("s"),
  };
}
