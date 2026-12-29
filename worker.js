import { WorkerEntrypoint } from "cloudflare:workers";
import { DAY_MS, classOf, dayBucket, dailySlices, segmentsFor, integrate, timelinePoints } from "./worker-intervals.js";
import { numeroBr } from "./src/lib/contaTarifaria.js";

const SP_BOUNDS = { latMin: -25.36, latMax: -19.78, lngMin: -53.11, lngMax: -44.16 };
const TUPI_STATIONS_URL = "https://api.tupinambaenergia.com.br/stationsShortVersion?plugTypes=&fast=false&searchText=";
const TUPI_STATION_DETAIL_URL = (id) => `https://api.tupinambaenergia.com.br/station/${id}`;
const CLUBECHARGER_STATIONS_URL = "https://clubecharger.com/api/map/stations";
const GOELECTRIC_PAGE_URL = "https://www.goelectric-emobility.com/eletropostos/";
const AC_CONNECTOR_TYPES = new Set(["Type 2", "Type 1", "Tipo 2", "Tipo 1"]);
const OPERATIONAL_STATES = new Set(["Available", "Charging", "Preparing", "Finishing", "Reserved"]);
const IN_USE_STATES = new Set(["Charging"]);
const PRICE_BATCH_SIZE = 20;
const FETCH_HEADERS = { "User-Agent": "MaiaEnergiasRenovaveis-Portal/1.0 (contato@maiaenergiasrenovaveis.com.br)" };

// Pontos de referência aproximados para agrupar estações por região dentro de SP
// (heurística de "vizinho mais próximo" — não são limites administrativos reais)
const SP_REGIONS = [
  { code: "rmsp", name: "Região Metropolitana de SP", lat: -23.55, lng: -46.63 },
  { code: "campinas", name: "Campinas e Região", lat: -22.9, lng: -47.06 },
  { code: "vale-paraiba", name: "Vale do Paraíba", lat: -23.18, lng: -45.88 },
  { code: "litoral", name: "Litoral", lat: -23.96, lng: -46.33 },
  { code: "sorocaba", name: "Sorocaba e Região", lat: -23.5, lng: -47.45 },
  { code: "interior", name: "Interior", lat: -21.17, lng: -47.81 },
];

const WINDOW_DAYS = { "24h": 1, "7d": 7, "15d": 15, "30d": 30, all: 30 };
// Abaixo disso, a média de utilização é ruído estatístico (ex.: 1 leitura em
// "Charging" vira "100% de uso") — não mostramos % nem receita até ter esse mínimo.
const MIN_SAMPLES_FOR_ESTIMATE = 12;
// Carregadores DC comerciais reais não passam disso hoje (~360kW é o teto do mercado).
// Valores acima são erro de cadastro na própria Tupi (ex.: vários postos com
// exatamente "480" em todos os conectores — claramente um placeholder/bug deles,
// não potência real) — sinalizados na UI, mas não entram mais na conta de receita
// (ver ENERGY_PER_HOUR_KWH abaixo).
const MAX_PLAUSIBLE_POWER_KW = 400;
// Nenhum carro sustenta a potência nominal do carregador por uma hora inteira (a
// curva de carga cai bastante depois de ~80% de bateria) — por isso a receita usa
// um consumo médio fixo por hora de uso, independente da potência do carregador,
// igual à metodologia do Zeus Eletrik (referência usada para este portal).
const ENERGY_PER_HOUR_KWH = 40;

// Janelas 15d/30d/acumulado usam o agregado diário (connector_daily_stats); 24h/7d
// integram direto os eventos de mudança de status (connector_events), que são poucos.
const RAW_SCAN_WINDOWS = new Set(["24h", "7d"]);

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function runBatches(db, statements) {
  for (const part of chunk(statements, 50)) {
    if (part.length) await db.batch(part);
  }
}

function regionFor(lat, lng) {
  let best = SP_REGIONS[0];
  let bestDist = Infinity;
  for (const r of SP_REGIONS) {
    const d = (lat - r.lat) ** 2 + (lng - r.lng) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = r;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------
// Coleta (cron de 5 em 5 min)
//
// O plano gratuito do D1 só aceita ~100 mil gravações/dia. Por isso:
//  - estações/conectores só são regravados quando algo muda (hash + diff);
//  - o status NÃO é gravado a cada tick: só quando a classe do conector muda
//    (carregando / operacional / problema) — ver recordStates e worker-intervals.js.
// ---------------------------------------------------------------------------------

const GAP_THRESHOLD_MS = 20 * 60 * 1000;
const GAP_RETENTION_MS = 35 * DAY_MS;
const EVENT_RETENTION_MS = 31 * DAY_MS;

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function setSyncStateStmt(env, key, value) {
  return env.DB.prepare(`INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(key, String(value));
}

// Estado do sync (último tick, períodos sem coleta, hashes). Tabela minúscula.
async function loadSyncMeta(env) {
  const res = await env.DB.prepare(`SELECT key, value FROM sync_state`).all();
  const state = {};
  for (const r of res.results) state[r.key] = r.value;
  let gaps = [];
  try {
    gaps = JSON.parse(state.gaps || "[]");
  } catch {
    gaps = [];
  }
  return {
    state,
    gaps,
    lastTick: state.last_tick ? Number(state.last_tick) : null,
    trackingStart: state.tracking_start ? Number(state.tracking_start) : null,
  };
}

function sameNum(a, b) {
  return (a ?? null) === (b ?? null);
}

// Sincroniza estações + metadados de conectores de UMA fonte, gravando só o que mudou.
// Se nada mudou desde a última vez (mesmo hash), não lê nem grava nada.
async function syncCatalog(env, state, opts) {
  const { hashKey, source, sourceSql, stations, metas, extraStmts = [], extraKey = "", deleteGone = false, hashOverride } = opts;
  const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : (a.idx ?? 0) - (b.idx ?? 0));
  const sortedStations = [...stations].sort(byId);
  const sortedMetas = [...metas].sort(byId);
  const hash = hashOverride ?? (await sha256Hex(JSON.stringify([sortedStations, sortedMetas, extraKey])));
  if (state[hashKey] === hash) return false;

  const [exStations, exMetas] = await Promise.all([
    env.DB.prepare(`SELECT station_id, name, network, lat, lng, private, source FROM stations WHERE ${sourceSql}`).all(),
    env.DB.prepare(`SELECT station_id, connector_index, power, current FROM connector_meta`).all(),
  ]);
  const exStationMap = new Map(exStations.results.map((r) => [r.station_id, r]));
  const exMetaMap = new Map(exMetas.results.map((r) => [r.station_id + ":" + r.connector_index, r]));

  const stmts = [];
  for (const s of stations) {
    const ex = exStationMap.get(s.id);
    const changed =
      !ex ||
      ex.name !== s.name ||
      ex.network !== s.network ||
      ex.lat !== s.lat ||
      ex.lng !== s.lng ||
      (ex.private ? 1 : 0) !== (s.priv ? 1 : 0) ||
      ex.source !== source;
    if (changed) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO stations (station_id, name, network, lat, lng, private, source) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(station_id) DO UPDATE SET name=excluded.name, network=excluded.network, lat=excluded.lat, lng=excluded.lng, private=excluded.private, source=excluded.source`
        ).bind(s.id, s.name, s.network, s.lat, s.lng, s.priv ? 1 : 0, source)
      );
    }
  }
  for (const m of metas) {
    const ex = exMetaMap.get(m.id + ":" + m.idx);
    if (!ex || !sameNum(ex.power, m.power) || (ex.current ?? null) !== (m.current ?? null)) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO connector_meta (station_id, connector_index, power, current) VALUES (?, ?, ?, ?)
           ON CONFLICT(station_id, connector_index) DO UPDATE SET power=excluded.power, current=excluded.current`
        ).bind(m.id, m.idx, m.power ?? null, m.current ?? null)
      );
    }
  }

  // Remove estações que a fonte tirou do mapa (ou moveu pra fora de SP) — senão ficariam
  // pra sempre na contagem e no mapa, congeladas. Trava: se a remoção passar de 20% da
  // base dessa fonte, assume que a lista veio incompleta e não apaga nada.
  if (deleteGone) {
    const liveIds = new Set(stations.map((s) => s.id));
    const gone = exStations.results.map((r) => r.station_id).filter((id) => !liveIds.has(id));
    if (gone.length > 0 && gone.length <= exStations.results.length * 0.2) {
      for (const id of gone) {
        for (const table of ["stations", "connector_meta", "station_pricing", "connector_daily_stats", "connector_state", "connector_events"]) {
          stmts.push(env.DB.prepare(`DELETE FROM ${table} WHERE station_id = ?`).bind(id));
        }
      }
    }
  }

  stmts.push(...extraStmts);
  stmts.push(setSyncStateStmt(env, hashKey, hash));
  await runBatches(env.DB, stmts);
  return true;
}

function dailyUpsertStmt(env, stationId, connectorIndex, slice) {
  return env.DB.prepare(
    `INSERT INTO connector_daily_stats (station_id, connector_index, day, samples, ok_samples, charging_samples) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(station_id, connector_index, day) DO UPDATE SET
       samples = samples + excluded.samples,
       ok_samples = ok_samples + excluded.ok_samples,
       charging_samples = charging_samples + excluded.charging_samples`
  ).bind(stationId, connectorIndex, slice.day, slice.total, slice.ok, slice.charging);
}

// Registra o status atual de cada conector gravando SÓ o que mudou:
//  - estado exato mudou (ex.: Available -> Preparing): atualiza connector_state;
//  - classe mudou (carregando/operacional/problema): fecha o intervalo anterior no
//    agregado diário, grava um evento e reinicia o intervalo;
//  - conector novo: grava o primeiro registro.
// Períodos em que o cron ficou fora do ar viram "gaps" e não contam como observados.
async function recordStates(env, obs, now, meta, { advanceTick = true } = {}) {
  if (!advanceTick && obs.length === 0) return;
  const stmts = [];
  let gaps = meta.gaps;
  if (advanceTick && meta.lastTick && now - meta.lastTick > GAP_THRESHOLD_MS) {
    gaps = [...gaps, [meta.lastTick, now]].filter(([, end]) => end > now - GAP_RETENTION_MS);
    stmts.push(setSyncStateStmt(env, "gaps", JSON.stringify(gaps)));
  }

  const rowsRes = await env.DB.prepare(`SELECT station_id, connector_index, state, cls, since FROM connector_state`).all();
  const rows = new Map(rowsRes.results.map((r) => [r.station_id + ":" + r.connector_index, r]));
  if (!meta.trackingStart && rowsRes.results.length === 0) stmts.push(setSyncStateStmt(env, "tracking_start", now));

  for (const o of obs) {
    const cls = classOf(o.state);
    const row = rows.get(o.sid + ":" + o.idx);
    if (!row) {
      stmts.push(
        env.DB.prepare(`INSERT INTO connector_state (station_id, connector_index, state, cls, since) VALUES (?, ?, ?, ?, ?)`).bind(o.sid, o.idx, o.state, cls, now)
      );
      stmts.push(
        env.DB.prepare(`INSERT INTO connector_events (station_id, connector_index, cls, prev_cls, at) VALUES (?, ?, ?, NULL, ?)`).bind(o.sid, o.idx, cls, now)
      );
    } else if (row.cls !== cls) {
      stmts.push(
        env.DB.prepare(`UPDATE connector_state SET state = ?, cls = ?, since = ? WHERE station_id = ? AND connector_index = ?`).bind(o.state, cls, now, o.sid, o.idx)
      );
      stmts.push(
        env.DB.prepare(`INSERT INTO connector_events (station_id, connector_index, cls, prev_cls, at) VALUES (?, ?, ?, ?, ?)`).bind(o.sid, o.idx, cls, row.cls, now)
      );
      for (const slice of dailySlices(row.cls, row.since, now, gaps)) stmts.push(dailyUpsertStmt(env, o.sid, o.idx, slice));
    } else if (row.state !== o.state) {
      stmts.push(env.DB.prepare(`UPDATE connector_state SET state = ? WHERE station_id = ? AND connector_index = ?`).bind(o.state, o.sid, o.idx));
    }
  }

  // last_tick só avança quando a Tupi (fonte principal) foi lida; sem isso o período
  // sem coleta dela vira "gap" quando ela voltar, em vez de contar como observado.
  if (advanceTick) {
    stmts.push(setSyncStateStmt(env, "last_tick", now));
    const today = dayBucket(now);
    if (Number(meta.state.last_prune_day || 0) < today) {
      stmts.push(env.DB.prepare(`DELETE FROM connector_events WHERE at < ?`).bind(now - EVENT_RETENTION_MS));
      stmts.push(setSyncStateStmt(env, "last_prune_day", today));
    }
  }
  await runBatches(env.DB, stmts);
}

async function syncStationsAndSnapshots(env, state) {
  const res = await fetch(TUPI_STATIONS_URL, { headers: FETCH_HEADERS });
  if (!res.ok) throw new Error("tupi_list_unavailable_" + res.status);
  const all = await res.json();
  const sp = all.filter(
    (s) =>
      typeof s.lat === "number" &&
      typeof s.lng === "number" &&
      s.lat >= SP_BOUNDS.latMin &&
      s.lat <= SP_BOUNDS.latMax &&
      s.lng >= SP_BOUNDS.lngMin &&
      s.lng <= SP_BOUNDS.lngMax &&
      s._id
  );

  const stations = [];
  const metas = [];
  const obs = [];
  for (const s of sp) {
    stations.push({ id: s._id, name: s.name || "", network: s.iconPack || "outra", lat: s.lat, lng: s.lng, priv: s.private ? 1 : 0 });
    (s.connectedPlugs || []).forEach((c, idx) => {
      metas.push({ id: s._id, idx, power: c.power ?? null, current: c.current ?? null });
      obs.push({ sid: s._id, idx, state: c.stateName || "Desconhecido" });
    });
  }

  await syncCatalog(env, state, {
    hashKey: "hash_tupi",
    source: "tupi",
    sourceSql: "(source = 'tupi' OR source IS NULL)",
    stations,
    metas,
    deleteGone: sp.length >= 500,
  });
  return { ids: sp.map((s) => s._id), obs };
}

async function syncPricingBatch(env, spStationIds) {
  if (spStationIds.length === 0) return;
  const cursorRow = await env.DB.prepare(`SELECT value FROM sync_state WHERE key = 'price_cursor'`).first();
  const sortedIds = [...spStationIds].sort();
  let startIdx = 0;
  if (cursorRow?.value) {
    const idx = sortedIds.indexOf(cursorRow.value);
    startIdx = idx >= 0 ? (idx + 1) % sortedIds.length : 0;
  }
  const batchIds = [];
  for (let i = 0; i < Math.min(PRICE_BATCH_SIZE, sortedIds.length); i++) {
    batchIds.push(sortedIds[(startIdx + i) % sortedIds.length]);
  }

  const results = await Promise.all(
    batchIds.map(async (id) => {
      try {
        const res = await fetch(TUPI_STATION_DETAIL_URL(id), { headers: FETCH_HEADERS });
        if (!res.ok) return null;
        const detail = await res.json();
        return { id, detail };
      } catch {
        return null;
      }
    })
  );

  const existing = await env.DB.prepare(
    `SELECT station_id, price_per_kwh, idle_fee_enabled, idle_fee_value, currency FROM station_pricing WHERE station_id IN (${batchIds.map(() => "?").join(",")})`
  )
    .bind(...batchIds)
    .all();
  const exMap = new Map(existing.results.map((r) => [r.station_id, r]));

  const now = Date.now();
  const stmts = [];
  for (const r of results) {
    if (!r) continue;
    const pc = r.detail.paymentCharge || {};
    const idle = r.detail.idleFee || {};
    const price = pc.enabled && pc.method === "kWh" ? (pc.value || 0) / 100 : null;
    const idleEnabled = idle.enabled ? 1 : 0;
    const idleValue = idle.enabled ? (idle.value || 0) / 100 : null;
    const currency = r.detail.currency || "BRL";
    const ex = exMap.get(r.id);
    if (ex && sameNum(ex.price_per_kwh, price) && ex.idle_fee_enabled === idleEnabled && sameNum(ex.idle_fee_value, idleValue) && ex.currency === currency) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO station_pricing (station_id, price_per_kwh, idle_fee_enabled, idle_fee_value, currency, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(station_id) DO UPDATE SET price_per_kwh=excluded.price_per_kwh, idle_fee_enabled=excluded.idle_fee_enabled, idle_fee_value=excluded.idle_fee_value, currency=excluded.currency, updated_at=excluded.updated_at`
      ).bind(r.id, price, idleEnabled, idleValue, currency, now)
    );
  }
  if (batchIds.length) stmts.push(setSyncStateStmt(env, "price_cursor", batchIds[batchIds.length - 1]));
  await runBatches(env.DB, stmts);
}

function parseBRNumber(str) {
  if (!str) return null;
  const match = String(str).replace(/\./g, "").match(/-?\d+,\d+|-?\d+/);
  if (!match) return null;
  return parseFloat(match[0].replace(",", "."));
}

const CC_STATUS_MAP = { offline: "Unavailable", faulted: "Faulted", unavailable: "Unavailable", finishing: "Finishing", reserved: "Reserved", suspendedev: "SuspendedEV" };
function normalizeCcStatus(raw) {
  if (!raw) return "Desconhecido";
  const lower = String(raw).toLowerCase();
  if (CC_STATUS_MAP[lower]) return CC_STATUS_MAP[lower];
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

// ClubeCharger: só os postos "linked" (vinculados à plataforma deles, com status ao
// vivo) — os "community" (cadastro aberto por qualquer um) não têm telemetria real,
// então ficam de fora. Diferente da Tupi, o preço já vem no mesmo payload da lista.
async function syncClubeCharger(env, state) {
  const res = await fetch(CLUBECHARGER_STATIONS_URL, { headers: FETCH_HEADERS });
  if (!res.ok) return [];
  const data = await res.json();
  const list = (data.map_payload && data.map_payload.stations) || [];
  const sp = list.filter(
    (s) =>
      s.kind === "linked" &&
      typeof s.latitude === "number" &&
      typeof s.longitude === "number" &&
      s.latitude >= SP_BOUNDS.latMin &&
      s.latitude <= SP_BOUNDS.latMax &&
      s.longitude >= SP_BOUNDS.lngMin &&
      s.longitude <= SP_BOUNDS.lngMax
  );

  const now = Date.now();
  const stations = [];
  const metas = [];
  const obs = [];
  const pricing = [];
  for (const s of sp) {
    const stationId = "cc_" + s.id;
    stations.push({ id: stationId, name: s.name || "", network: s.operator_display_name || "ClubeCharger", lat: s.latitude, lng: s.longitude, priv: 0 });
    (s.connector_slots || []).forEach((c, idx) => {
      metas.push({ id: stationId, idx, power: parseBRNumber(c.power_label), current: AC_CONNECTOR_TYPES.has(c.type) ? "AC" : "DC" });
      obs.push({ sid: stationId, idx, state: normalizeCcStatus(c.status) });
    });
    const price = parseBRNumber(s.pricing && s.pricing.active_price_label);
    if (price !== null) pricing.push({ id: stationId, price });
  }

  const extraStmts = pricing.map((p) =>
    env.DB.prepare(
      `INSERT INTO station_pricing (station_id, price_per_kwh, idle_fee_enabled, idle_fee_value, currency, updated_at) VALUES (?, ?, 0, NULL, 'BRL', ?)
       ON CONFLICT(station_id) DO UPDATE SET price_per_kwh=excluded.price_per_kwh, currency=excluded.currency, updated_at=excluded.updated_at`
    ).bind(p.id, p.price, now)
  );

  await syncCatalog(env, state, {
    hashKey: "hash_cc",
    source: "clubecharger",
    sourceSql: "source = 'clubecharger'",
    stations,
    metas,
    extraStmts,
    extraKey: JSON.stringify(pricing),
  });
  return obs;
}

function parseGoElectricConnectors(inlineStr) {
  if (!inlineStr) return [];
  const segments = inlineStr.split("+").map((s) => s.trim());
  const connectors = [];
  for (const seg of segments) {
    const m = seg.match(/^(\d+)\s*[×x]\s*(.+?)\s+(\d+(?:[.,]\d+)?)\s*kW$/i);
    if (!m) continue;
    const count = parseInt(m[1], 10);
    const type = m[2].trim();
    const power = parseFloat(m[3].replace(",", "."));
    for (let i = 0; i < count; i++) connectors.push({ type, power });
  }
  return connectors;
}

// GO Electric: lista embutida direto no HTML da página deles (window.GE_STATIONS),
// sem endpoint de API separado. Dado é estático (sem status ao vivo nem preço) — só
// cria estação + conectores, sem registro de status, para não fingir monitoramento que
// não existe. A UI já trata isso como "sem dado de conector" naturalmente.
async function syncGoElectric(env, state) {
  const res = await fetch(GOELECTRIC_PAGE_URL, { headers: FETCH_HEADERS });
  if (!res.ok) return;
  const html = await res.text();
  const match = html.match(/window\.GE_STATIONS\s*=\s*(\[.*?\]);/s);
  if (!match) return;
  let list;
  try {
    list = JSON.parse(match[1]);
  } catch {
    return;
  }
  const spAll = list.filter((s) => s.state === "SP" && typeof s.lat === "number" && typeof s.lng === "number");

  // Página inalterada desde a última coleta: nada a fazer (evita até a consulta de dedup).
  const rawHash = await sha256Hex(JSON.stringify(spAll));
  if (state.hash_ge === rawHash) return;

  // Não duplica postos que já existem via outra fonte (mesmo local físico, ~300m).
  const existing = await env.DB.prepare(`SELECT lat, lng FROM stations WHERE source != 'goelectric'`).all();
  const DEDUPE_DEGREES = 0.003; // ~300m
  const isDuplicate = (lat, lng) => existing.results.some((e) => Math.abs(e.lat - lat) < DEDUPE_DEGREES && Math.abs(e.lng - lng) < DEDUPE_DEGREES);
  const sp = spAll.filter((s) => !isDuplicate(s.lat, s.lng));

  const stations = [];
  const metas = [];
  for (const s of sp) {
    const stationId = "ge_" + s.slug;
    stations.push({ id: stationId, name: s.name || "", network: "GO Electric", lat: s.lat, lng: s.lng, priv: 0 });
    parseGoElectricConnectors(s.connectors_inline).forEach((c, idx) => {
      metas.push({ id: stationId, idx, power: c.power, current: AC_CONNECTOR_TYPES.has(c.type) ? "AC" : "DC" });
    });
  }

  await syncCatalog(env, state, { hashKey: "hash_ge", hashOverride: rawHash, source: "goelectric", sourceSql: "source = 'goelectric'", stations, metas });
}

async function runTick(env) {
  const now = Date.now();
  const meta = await loadSyncMeta(env);
  // Tupi bloqueada/fora do ar não pode derrubar as outras fontes: cada uma segue
  // independente. Na falha da Tupi, a base dela fica como está (nada é apagado) e o erro
  // é relançado no fim só pra ficar visível nos logs do cron.
  let tupi = null;
  let tupiError = null;
  try {
    tupi = await syncStationsAndSnapshots(env, meta.state);
  } catch (err) {
    tupiError = err;
    console.error("tupi_sync_failed", String(err));
  }
  const obs = tupi ? [...tupi.obs] : [];
  try {
    obs.push(...(await syncClubeCharger(env, meta.state)));
  } catch (err) {
    console.error("clubecharger_sync_failed", String(err));
  }
  try {
    await syncGoElectric(env, meta.state);
  } catch (err) {
    console.error("goelectric_sync_failed", String(err));
  }
  if (tupi) await syncPricingBatch(env, tupi.ids);
  await recordStates(env, obs, now, meta, { advanceTick: !!tupi });
  if (tupiError) throw tupiError;
}

// Uso/disponibilidade por conector numa janela, em "ticks equivalentes" (ms / 5 min).
// 24h/7d integram os eventos de mudança de classe da janela; 15d/30d/acumulado somam o
// agregado diário (connector_daily_stats, só intervalos já fechados) e acrescentam o
// intervalo ainda aberto de cada conector (connector_state.since até o último tick).
// Ver worker-intervals.js.
async function getUptimeStats(env, windowKey, sinceMs, meta) {
  const end = meta.lastTick || 0;
  const acc = new Map();
  const stateRes = await env.DB.prepare(`SELECT station_id, connector_index, cls, since FROM connector_state`).all();
  if (RAW_SCAN_WINDOWS.has(windowKey)) {
    const evRes = await env.DB.prepare(
      `SELECT station_id, connector_index, cls, prev_cls, at FROM connector_events WHERE at > ? AND at <= ? ORDER BY at`
    )
      .bind(sinceMs, end)
      .all();
    const evByKey = new Map();
    for (const e of evRes.results) {
      const k = e.station_id + ":" + e.connector_index;
      if (!evByKey.has(k)) evByKey.set(k, []);
      evByKey.get(k).push({ cls: e.cls, prev: e.prev_cls, at: e.at });
    }
    for (const r of stateRes.results) {
      const k = r.station_id + ":" + r.connector_index;
      acc.set(k, integrate(segmentsFor(evByKey.get(k) || [], r.cls, sinceMs, end), meta.gaps));
    }
  } else {
    const winStart = windowKey === "all" ? 0 : dayBucket(sinceMs);
    const dailyRes = await env.DB.prepare(
      `SELECT station_id, connector_index, SUM(samples) AS t, SUM(ok_samples) AS o, SUM(charging_samples) AS c
       FROM connector_daily_stats WHERE day >= ? GROUP BY station_id, connector_index`
    )
      .bind(winStart)
      .all();
    for (const d of dailyRes.results) acc.set(d.station_id + ":" + d.connector_index, { total: d.t, ok: d.o, charging: d.c });
    for (const r of stateRes.results) {
      const k = r.station_id + ":" + r.connector_index;
      const open = integrate([{ cls: r.cls, from: Math.max(r.since, winStart), to: end }], meta.gaps);
      const cur = acc.get(k) || { total: 0, ok: 0, charging: 0 };
      acc.set(k, { total: cur.total + open.total, ok: cur.ok + open.ok, charging: cur.charging + open.charging });
    }
  }
  const statsByKey = new Map();
  for (const [k, a] of acc) {
    if (a.total > 0) statsByKey.set(k, { pct: a.ok / a.total, utilization: a.charging / a.total, samples: Math.round(a.total) });
  }
  return statsByKey;
}

async function buildEletropostosPayload(env, windowKey) {
  const now = Date.now();
  const windowDays = WINDOW_DAYS[windowKey] ?? 30;
  const since = windowKey === "all" ? 0 : now - windowDays * 24 * 3600 * 1000;
  const windowHours = windowDays * 24;

  const meta = await loadSyncMeta(env);
  const [stationsRes, connectorsRes, latestRes, statsByKey, pricingRes] = await Promise.all([
    env.DB.prepare(`SELECT station_id, name, network, lat, lng, source, private FROM stations`).all(),
    env.DB.prepare(`SELECT station_id, connector_index, power, current FROM connector_meta`).all(),
    env.DB.prepare(`SELECT station_id, connector_index, state FROM connector_state`).all(),
    getUptimeStats(env, windowKey, since, meta),
    env.DB.prepare(`SELECT station_id, price_per_kwh, idle_fee_enabled, idle_fee_value, currency, updated_at FROM station_pricing`).all(),
  ]);

  const connectorsByStation = new Map();
  for (const c of connectorsRes.results) {
    if (!connectorsByStation.has(c.station_id)) connectorsByStation.set(c.station_id, new Map());
    connectorsByStation.get(c.station_id).set(c.connector_index, c);
  }
  const latestByKey = new Map();
  // Mantém o último status conhecido mesmo com a coleta parada (ex.: Tupi bloqueando o
  // acesso); a tela mostra a hora real do último status (dataAsOf) e avisa do atraso.
  for (const l of latestRes.results) latestByKey.set(l.station_id + ":" + l.connector_index, l.state);
  const pricingByStation = new Map();
  for (const p of pricingRes.results) pricingByStation.set(p.station_id, p);

  const stations = stationsRes.results.map((s) => {
    const connMap = connectorsByStation.get(s.station_id) || new Map();
    const connectors = [...connMap.values()].map((c) => {
      const key = s.station_id + ":" + c.connector_index;
      const latest = latestByKey.get(key);
      const stats = statsByKey.get(key);
      const enough = stats && stats.samples >= MIN_SAMPLES_FOR_ESTIMATE;
      return {
        power: c.power,
        powerSuspicious: !!(c.power && c.power > MAX_PLAUSIBLE_POWER_KW),
        current: c.current,
        state: latest || null,
        inUseNow: latest ? IN_USE_STATES.has(latest) : null,
        samples: stats?.samples ?? 0,
        uptimePctWindow: enough ? Math.round(stats.pct * 1000) / 1000 : null,
        utilizationPctWindow: enough ? Math.round(stats.utilization * 1000) / 1000 : null,
      };
    });
    const pricing = pricingByStation.get(s.station_id) || null;
    const region = regionFor(s.lat, s.lng);

    // Receita estimada usa % de tempo REALMENTE carregando ("Charging"), não % de tempo
    // apenas disponível/sem falha — disponível ocioso não gera receita. O consumo por
    // hora de uso é o menor entre ENERGY_PER_HOUR_KWH (teto realista de recarga DC) e a
    // potência nominal do conector — um AC de 22kW fisicamente não entrega 40kWh/h.
    let estimatedRevenue = null;
    if (pricing && pricing.price_per_kwh && connectors.length) {
      let sum = 0;
      for (const c of connectors) {
        if (c.utilizationPctWindow !== null) {
          const energyPerHour = c.power ? Math.min(ENERGY_PER_HOUR_KWH, c.power) : ENERGY_PER_HOUR_KWH;
          sum += c.utilizationPctWindow * windowHours * energyPerHour * pricing.price_per_kwh;
        }
      }
      estimatedRevenue = sum > 0 ? Math.round(sum) : null;
    }

    return {
      id: s.station_id,
      name: s.name,
      network: s.network,
      lat: s.lat,
      lng: s.lng,
      regionCode: region.code,
      regionName: region.name,
      source: s.source || "tupi",
      private: !!s.private,
      connectors,
      pricePerKwh: pricing?.price_per_kwh ?? null,
      idleFeeValue: pricing?.idle_fee_enabled ? pricing.idle_fee_value : null,
      estimatedRevenue,
      pricingUpdatedAt: pricing?.updated_at ? new Date(pricing.updated_at).toISOString() : null,
    };
  });

  const priceCoverage = await env.DB.prepare(`SELECT COUNT(*) AS n FROM station_pricing`).first();

  return {
    updatedAt: new Date().toISOString(),
    dataAsOf: meta.lastTick ? new Date(meta.lastTick).toISOString() : null,
    source: "Tupi (api.tupinambaenergia.com.br) — dados públicos do mapa de eletropostos",
    window: windowKey,
    windowHours,
    count: stations.length,
    priceCoverage: priceCoverage?.n ?? 0,
    regions: SP_REGIONS.map((r) => ({ code: r.code, name: r.name })),
    stations,
  };
}

// Agrupa leituras brutas (ticks) em buckets — usado só pro histórico ANTERIOR à coleta por
// eventos (status_snapshots, congelado). Agrupa em JS (não em SQL): divisão inteira do
// SQLite com parâmetros bound como REAL não trunca como esperado.
function bucketLegacyPoints(points, bucketMs) {
  const buckets = new Map();
  for (const p of points) {
    const key = Math.floor(p.t / bucketMs) * bucketMs;
    if (!buckets.has(key)) buckets.set(key, { sumCharging: 0, sumTotal: 0, n: 0 });
    const b = buckets.get(key);
    b.sumCharging += p.charging;
    b.sumTotal += p.total;
    b.n += 1;
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, b]) => ({ t, charging: Math.round((b.sumCharging / b.n) * 10) / 10, total: Math.round(b.sumTotal / b.n) }));
}

const TIMELINE_BUCKET_MS = { "24h": 5 * 60 * 1000, "7d": 3600 * 1000, "15d": DAY_MS, "30d": DAY_MS, all: DAY_MS };

async function buildStationDetail(env, stationId) {
  const [stationRow, connectorsRes, pricingRow, meta, stateRes, evRes, dailyRes] = await Promise.all([
    env.DB.prepare(`SELECT station_id, name, network, lat, lng, source, private FROM stations WHERE station_id = ?`).bind(stationId).first(),
    env.DB.prepare(`SELECT connector_index, power, current FROM connector_meta WHERE station_id = ?`).bind(stationId).all(),
    env.DB.prepare(`SELECT price_per_kwh, idle_fee_enabled, idle_fee_value, currency, updated_at FROM station_pricing WHERE station_id = ?`)
      .bind(stationId)
      .first(),
    loadSyncMeta(env),
    env.DB.prepare(`SELECT connector_index, cls, since FROM connector_state WHERE station_id = ?`).bind(stationId).all(),
    env.DB.prepare(`SELECT connector_index, cls, prev_cls, at FROM connector_events WHERE station_id = ? ORDER BY at`).bind(stationId).all(),
    env.DB.prepare(
      `SELECT connector_index, day, samples, ok_samples, charging_samples FROM connector_daily_stats WHERE station_id = ?`
    )
      .bind(stationId)
      .all(),
  ]);

  if (!stationRow) return null;

  const end = meta.lastTick || 0;
  const now = Date.now();
  // Histórico bruto antigo (status_snapshots) só vale até o início da coleta por eventos.
  const legacyUntil = meta.trackingStart || now + 1;
  const legacyRes = await env.DB.prepare(
    `SELECT captured_at, SUM(CASE WHEN state = 'Charging' THEN 1 ELSE 0 END) AS charging, COUNT(*) AS total
     FROM status_snapshots WHERE station_id = ? AND captured_at < ? GROUP BY captured_at ORDER BY captured_at ASC`
  )
    .bind(stationId, legacyUntil)
    .all();
  const legacyPoints = legacyRes.results.map((r) => ({ t: r.captured_at, charging: r.charging, total: r.total }));

  const evByIdx = new Map();
  for (const e of evRes.results) {
    if (!evByIdx.has(e.connector_index)) evByIdx.set(e.connector_index, []);
    evByIdx.get(e.connector_index).push({ cls: e.cls, prev: e.prev_cls, at: e.at });
  }

  const totalConnectors = connectorsRes.results.length;
  const hasSuspiciousPower = connectorsRes.results.some((c) => c.power && c.power > MAX_PLAUSIBLE_POWER_KW);
  const totalPowerKw = connectorsRes.results.reduce((acc, c) => acc + (c.power && c.power <= MAX_PLAUSIBLE_POWER_KW ? c.power : 0), 0);

  const revenueByWindow = {};
  const timelineByWindow = {};
  for (const key of Object.keys(WINDOW_DAYS)) {
    const days = WINDOW_DAYS[key];
    const since = key === "all" ? 0 : now - days * 24 * 3600 * 1000;
    const hours = days * 24;
    const bucketMs = TIMELINE_BUCKET_MS[key];

    // Linha do tempo "carros carregando": histórico antigo (até o início da coleta por
    // eventos) + eventos novos.
    const legacyCut = meta.trackingStart ? Math.floor(meta.trackingStart / bucketMs) * bucketMs : legacyUntil;
    const legacy = bucketLegacyPoints(
      legacyPoints.filter((p) => p.t > since && p.t < legacyCut),
      bucketMs
    );
    const newSince = Math.max(since, meta.trackingStart || 0);
    const tlConnectors = stateRes.results.map((st) => ({ segs: segmentsFor(evByIdx.get(st.connector_index) || [], st.cls, newSince, end) }));
    const fresh = meta.trackingStart && end > newSince ? timelinePoints(tlConnectors, meta.gaps, newSince, end, bucketMs) : [];
    timelineByWindow[key] = [...legacy.filter((p) => p.t < legacyCut), ...fresh];

    // Por conector, não agregado — cada conector tem seu próprio teto de potência
    // (um AC de 22kW não entrega 40kWh/h só porque a média inclui um DC de 150kW).
    const perConnResults = [];
    for (const st of stateRes.results) {
      let acc;
      if (RAW_SCAN_WINDOWS.has(key)) {
        acc = integrate(segmentsFor(evByIdx.get(st.connector_index) || [], st.cls, since, end), meta.gaps);
      } else {
        const winStart = key === "all" ? 0 : dayBucket(since);
        acc = { total: 0, ok: 0, charging: 0 };
        for (const d of dailyRes.results) {
          if (d.connector_index !== st.connector_index || d.day < winStart) continue;
          acc.total += d.samples;
          acc.ok += d.ok_samples;
          acc.charging += d.charging_samples;
        }
        const open = integrate([{ cls: st.cls, from: Math.max(st.since, winStart), to: end }], meta.gaps);
        acc = { total: acc.total + open.total, ok: acc.ok + open.ok, charging: acc.charging + open.charging };
      }
      if (acc.total > 0) {
        perConnResults.push({
          connector_index: st.connector_index,
          utilization_pct: acc.charging / acc.total,
          uptime_pct: acc.ok / acc.total,
          samples: Math.round(acc.total),
        });
      }
    }
    const rows = perConnResults.filter((r) => r.samples >= MIN_SAMPLES_FOR_ESTIMATE);
    const enough = rows.length > 0;

    let revenue = null;
    if (enough && pricingRow?.price_per_kwh) {
      let sum = 0;
      for (const r of rows) {
        const metaRow = connectorsRes.results.find((c) => c.connector_index === r.connector_index);
        const power = metaRow?.power;
        const energyPerHour = power ? Math.min(ENERGY_PER_HOUR_KWH, power) : ENERGY_PER_HOUR_KWH;
        sum += r.utilization_pct * hours * energyPerHour * pricingRow.price_per_kwh;
      }
      revenue = sum > 0 ? Math.round(sum) : null;
    }
    const stats = {
      utilization_pct: enough ? rows.reduce((a, r) => a + r.utilization_pct, 0) / rows.length : null,
      uptime_pct: enough ? rows.reduce((a, r) => a + r.uptime_pct, 0) / rows.length : null,
      samples: perConnResults.reduce((a, r) => a + r.samples, 0),
    };
    revenueByWindow[key] = {
      revenue,
      utilizationPct: enough ? stats.utilization_pct : null,
      uptimePct: enough ? stats.uptime_pct : null,
      samples: stats?.samples ?? 0,
    };
  }

  return {
    id: stationRow.station_id,
    name: stationRow.name,
    network: stationRow.network,
    source: stationRow.source || "tupi",
    private: !!stationRow.private,
    lat: stationRow.lat,
    lng: stationRow.lng,
    connectorCount: totalConnectors,
    totalPowerKw,
    hasSuspiciousPower,
    pricePerKwh: pricingRow?.price_per_kwh ?? null,
    idleFeeValue: pricingRow?.idle_fee_enabled ? pricingRow.idle_fee_value : null,
    revenueByWindow,
    timelineByWindow,
  };
}

// Cache de borda (por colo) pras respostas da API do portal — segunda camada de defesa
// além do agregado diário: mesmo com a query rápida, sem isso cada visita recalcula o
// payload do zero. Chave = URL completa (inclui window=/id=, então cada variação tem
// sua própria entrada). Só cacheia resposta 200.
async function withEdgeCache(request, ctx, buildResponse, cacheVersion = "") {
  const cache = caches.default;
  const keyUrl = new URL(request.url);
  if (cacheVersion) keyUrl.searchParams.set("__v", cacheVersion);
  const cacheKey = new Request(keyUrl.toString(), { method: "GET" });
  const cached = await cache.match(cacheKey);
  if (cached) return cached;
  const response = await buildResponse();
  if (response.status === 200) ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

async function handleEletropostosSP(request, env, ctx) {
  return withEdgeCache(request, ctx, async () => {
    const url = new URL(request.url);
    const windowKey = WINDOW_DAYS[url.searchParams.get("window")] ? url.searchParams.get("window") : "30d";
    const payload = await buildEletropostosPayload(env, windowKey);
    return new Response(JSON.stringify(payload), {
      headers: { "content-type": "application/json", "cache-control": "public, max-age=60" },
    });
  });
}

async function handleStationDetail(request, env, ctx) {
  return withEdgeCache(request, ctx, async () => {
    const url = new URL(request.url);
    const id = url.searchParams.get("id");
    if (!id) return new Response(JSON.stringify({ error: "missing_id" }), { status: 400, headers: { "content-type": "application/json" } });
    const detail = await buildStationDetail(env, id);
    if (!detail) return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify(detail), { headers: { "content-type": "application/json", "cache-control": "public, max-age=60" } });
  });
}

// Geocodificação de ruas/estabelecimentos via Nominatim (OpenStreetMap), usada como
// complemento quando a busca não encontra nenhum posto pelo nome. Proxied pelo Worker
// para poder mandar um User-Agent identificável (exigido pela politica de uso deles)
// e não precisar liberar dominio externo na CSP do navegador.
async function handleGeocode(request, env) {
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return new Response(JSON.stringify({ results: [] }), { headers: { "content-type": "application/json" } });

  const viewbox = `${SP_BOUNDS.lngMin},${SP_BOUNDS.latMax},${SP_BOUNDS.lngMax},${SP_BOUNDS.latMin}`;
  const nominatimUrl =
    `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=3&countrycodes=br&viewbox=${viewbox}&q=${encodeURIComponent(q)}`;
  const res = await fetch(nominatimUrl, { headers: { "User-Agent": FETCH_HEADERS["User-Agent"] } });
  if (!res.ok) return new Response(JSON.stringify({ results: [] }), { headers: { "content-type": "application/json" } });
  const data = await res.json();
  const results = data.map((r) => ({ label: r.display_name, lat: parseFloat(r.lat), lng: parseFloat(r.lon) }));
  return new Response(JSON.stringify({ results }), {
    headers: { "content-type": "application/json", "cache-control": "public, max-age=3600" },
  });
}

// Headers de seguranca aplicados a toda resposta do Worker. O portal (subdominio
// portal.*) e uma ferramenta interna que depende de scripts inline e de CDNs
// (Leaflet, Chart.js) e por isso usa uma CSP mais permissiva — o site
// institucional publico mantem a CSP estrita original.
const CSP_SITE = [
  "default-src 'self'",
  "script-src 'self' https://www.instagram.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https://*.cdninstagram.com https://*.fbcdn.net",
  "frame-src https://www.youtube.com https://www.instagram.com",
  "connect-src 'self' https://www.instagram.com",
  "font-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const CSP_PORTAL = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://unpkg.com https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline' https://unpkg.com",
  "img-src 'self' data: https://*.tile.openstreetmap.org https://unpkg.com",
  "connect-src 'self'",
  "font-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

// /interno/* (simulador de eficiência) precisa de scripts de CDN (Chart.js, jsPDF)
// que a CSP estrita do site público bloquearia.
const CSP_INTERNO = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  // worker-src pro worker do pdf.js (renderização de PDF de conta de energia no navegador,
  // client-side, antes de enviar como imagem pro scan da OpenAI) — cai em script-src sem isso
  // em navegadores mais novos, mas alguns exigem a diretiva explícita.
  "worker-src 'self' https://cdn.jsdelivr.net blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const SECURITY_HEADERS_BASE = {
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function withSecurityHeaders(response, hostname, pathname) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS_BASE)) {
    headers.set(key, value);
  }
  const csp = hostname === "portal.maiaenergiasrenovaveis.com.br" ? CSP_PORTAL : pathname.startsWith("/interno") ? CSP_INTERNO : CSP_SITE;
  headers.set("Content-Security-Policy", csp);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// Autenticação HTTP Basic de /interno/* e do portal de eletropostos, validada na borda pelo
// Worker (não no navegador): sem as credenciais certas, o conteúdo nem chega a ser servido.
// Falha fechado — se os secrets INTERNO_USER/INTERNO_PASSWORD não estiverem configurados,
// bloqueia tudo.
function checkBasicAuth(request, env) {
  const expectedUser = env.INTERNO_USER;
  const expectedPassword = env.INTERNO_PASSWORD;
  if (!expectedUser || !expectedPassword) return false;
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Basic ")) return false;
  let decoded;
  try {
    decoded = atob(auth.slice(6));
  } catch {
    return false;
  }
  const sep = decoded.indexOf(":");
  if (sep === -1) return false;
  const user = decoded.slice(0, sep);
  const password = decoded.slice(sep + 1);
  return user === expectedUser && password === expectedPassword;
}

function requireBasicAuth() {
  return new Response("Autenticação necessária.", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Maia Interno", charset="UTF-8"' },
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

const MESES_ORDEM_NASA = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

// Irradiação solar mensal (índice de sol pleno, kWh/m².dia) via NASA POWER — climatologia
// de 20 anos por ponto (lat/long), sem necessidade de chave de API. O CRESESB (SunData)
// não expõe uma API pública utilizável por automação; NASA POWER é a alternativa aberta
// mais usada pra esse mesmo tipo de dado solarimétrico. Cache de 1 ano: é climatologia
// histórica, não muda de um dia pro outro.
async function handleIrradiacaoApi(request) {
  const url = new URL(request.url);
  const lat = parseFloat(url.searchParams.get("lat"));
  const lng = parseFloat(url.searchParams.get("lng"));
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return jsonResponse({ error: "lat/lng inválidos" }, 400);
  }
  const nasaUrl = `https://power.larc.nasa.gov/api/temporal/climatology/point?parameters=ALLSKY_SFC_SW_DWN&community=RE&longitude=${lng}&latitude=${lat}&format=JSON`;
  const res = await fetch(nasaUrl, { headers: { "User-Agent": FETCH_HEADERS["User-Agent"] } });
  if (!res.ok) return jsonResponse({ error: "falha ao consultar NASA POWER" }, 502);
  const data = await res.json();
  const porMes = data?.properties?.parameter?.ALLSKY_SFC_SW_DWN;
  if (!porMes) return jsonResponse({ error: "resposta inesperada da NASA POWER" }, 502);
  const mensal = MESES_ORDEM_NASA.map((m) => porMes[m]);
  return new Response(JSON.stringify({ mensal, fonte: "NASA POWER (climatologia 2001-2020)" }), {
    headers: { "content-type": "application/json", "cache-control": "public, max-age=31536000, immutable" },
  });
}

const ANEEL_RESOURCE_ID = "fcf2906c-7c32-4b9b-a637-054e7a5234f4"; // tarifas-homologadas-distribuidoras-energia-eletrica.csv
const ANEEL_API = "https://dadosabertos.aneel.gov.br/api/3/action";

// Converte "1.912,96" / "294,98" (formato BR) pra número.
function parseNumeroBr(s) {
  if (s == null) return 0;
  return parseFloat(String(s).replace(/\./g, "").replace(",", ".")) || 0;
}

// Lista de distribuidoras (SigAgente) pro seletor — cache de 7 dias, muda raramente.
async function handleAneelDistribuidoras() {
  const url = `${ANEEL_API}/datastore_search?resource_id=${ANEEL_RESOURCE_ID}&fields=SigAgente&distinct=true&limit=300`;
  const res = await fetch(url);
  if (!res.ok) return jsonResponse({ error: "falha ao consultar ANEEL" }, 502);
  const data = await res.json();
  const distribuidoras = (data?.result?.records ?? []).map((r) => r.SigAgente).filter(Boolean).sort();
  return new Response(JSON.stringify({ distribuidoras }), {
    headers: { "content-type": "application/json", "cache-control": "public, max-age=604800" },
  });
}

// Tarifas homologadas (TE+TUSD) de uma distribuidora/subgrupo/modalidade, direto da base
// aberta da ANEEL. DscDetalhe="Não se aplica" filtra fora tarifas especiais (SCEE = geração
// distribuída/compensação, APE = autoprodução) que apareceriam misturadas com a tarifa normal
// se não fosse esse filtro. Pega a vigência mais recente disponível. Cache curto (1 dia): a
// ANEEL atualiza a base semanalmente e reajustes tarifários entram em vigor a qualquer momento.
async function handleAneelTarifas(request) {
  const url = new URL(request.url);
  const distribuidora = url.searchParams.get("distribuidora");
  const subgrupo = url.searchParams.get("subgrupo");
  const modalidade = url.searchParams.get("modalidade");
  if (!distribuidora || !subgrupo || !modalidade) {
    return jsonResponse({ error: "informe distribuidora, subgrupo e modalidade" }, 400);
  }

  const filters = JSON.stringify({
    SigAgente: distribuidora,
    DscSubGrupo: subgrupo,
    DscModalidadeTarifaria: modalidade,
    DscBaseTarifaria: "Tarifa de Aplicação",
    DscDetalhe: "Não se aplica",
    // sem isto vêm junto tarifas negociadas para um acessante específico (ex.: CEMIG-D A2 tem
    // linhas de um consumidor só), e a primeira linha do posto podia ser a dele
    SigAgenteAcessante: "Não se aplica",
  });
  const aneelUrl =
    `${ANEEL_API}/datastore_search?resource_id=${ANEEL_RESOURCE_ID}&filters=${encodeURIComponent(filters)}` +
    `&sort=${encodeURIComponent("DatInicioVigencia desc")}&limit=10`;
  const res = await fetch(aneelUrl);
  if (!res.ok) return jsonResponse({ error: "falha ao consultar ANEEL" }, 502);
  const data = await res.json();
  const registros = data?.result?.records ?? [];
  if (!registros.length) return jsonResponse({ error: "nenhuma tarifa encontrada para essa combinação" }, 404);

  // Registros já vêm ordenados pela vigência mais recente primeiro — pega só as linhas
  // dessa vigência (as demais são histórico).
  const vigenciaMaisRecente = registros[0].DatInicioVigencia;
  const atuais = registros.filter((r) => r.DatInicioVigencia === vigenciaMaisRecente);

  // Energia (R$/MWh) e demanda (R$/kW) vêm em linhas separadas e o posto "Ponta"/"Fora ponta"
  // aparece nas duas na modalidade Azul — por isso filtra pela unidade, senão a "tarifa de ponta"
  // podia sair da linha de demanda (bug antigo da Azul: TE/TUSD de ponta zerados/errados).
  const energia = atuais.filter((r) => r.DscUnidadeTerciaria === "MWh");
  const demanda = atuais.filter((r) => r.DscUnidadeTerciaria === "kW");
  const linhaPonta = energia.find((r) => r.NomPostoTarifario === "Ponta");
  const linhaForaPonta = energia.find((r) => r.NomPostoTarifario === "Fora ponta") ?? energia.find((r) => r.NomPostoTarifario === "Não se aplica");
  // Azul: duas demandas (ponta e fora ponta). Verde/Convencional: uma só ("Não se aplica").
  const linhaDemandaPonta = demanda.find((r) => r.NomPostoTarifario === "Ponta");
  const linhaDemanda = demanda.find((r) => r.NomPostoTarifario === "Fora ponta") ?? demanda.find((r) => r.NomPostoTarifario !== "Ponta") ?? linhaDemandaPonta;

  if (!linhaForaPonta) return jsonResponse({ error: "não encontrei a tarifa de energia para essa combinação" }, 404);

  // Valores vêm em R$/MWh — divide por 1000 pra virar R$/kWh. TE e TUSD são mantidos separados
  // (além da soma) porque a equipe comercial confere/edita esses dois componentes de forma
  // independente na proposta (ex.: só o TUSD continua devido à distribuidora no Mercado Livre).
  const teForaPonta = parseNumeroBr(linhaForaPonta.VlrTE) / 1000;
  const tusdForaPonta = parseNumeroBr(linhaForaPonta.VlrTUSD) / 1000;
  const tarifaForaPonta = teForaPonta + tusdForaPonta;
  const tePonta = linhaPonta ? parseNumeroBr(linhaPonta.VlrTE) / 1000 : teForaPonta;
  const tusdPonta = linhaPonta ? parseNumeroBr(linhaPonta.VlrTUSD) / 1000 : tusdForaPonta;
  const tarifaPonta = linhaPonta ? tePonta + tusdPonta : tarifaForaPonta;
  const tarifaDemanda = linhaDemanda ? parseNumeroBr(linhaDemanda.VlrTUSD) : null;
  // só a Azul tem demanda de ponta separada (em Azul, tarifaDemanda acima = a de fora ponta)
  const tarifaDemandaPonta = linhaDemandaPonta && linhaDemandaPonta !== linhaDemanda ? parseNumeroBr(linhaDemandaPonta.VlrTUSD) : null;
  // tarifaTusd mantido por compatibilidade (era o único componente TUSD exposto antes desta
  // mudança, usado no campo de TUSD do Mercado Livre) — igual a tusdForaPonta.
  const tarifaTusd = tusdForaPonta;

  return new Response(
    JSON.stringify({
      tarifaPonta,
      tarifaForaPonta,
      tarifaDemanda,
      tarifaDemandaPonta,
      tarifaTusd,
      tePonta,
      tusdPonta,
      teForaPonta,
      tusdForaPonta,
      vigenciaInicio: vigenciaMaisRecente,
      vigenciaFim: atuais[0].DatFimVigencia,
      fonte: `ANEEL — ${distribuidora} (${subgrupo}/${modalidade})`,
    }),
    // max-age curto: essa resposta ainda está mudando de formato enquanto o simulador evolui,
    // e o front-end já busca com cache:"no-store" — este header é só pra quem chamar o endpoint
    // sem esse cuidado (ex: curl), pra não herdar uma resposta com formato antigo por muito tempo.
    { headers: { "content-type": "application/json", "cache-control": "public, max-age=3600" } }
  );
}

// Escaneia uma foto/print da conta de energia para extrair o histórico de consumo mensal e
// alguns dados do cliente, evitando digitação manual.
// Sem cache: cada conta é um documento pessoal do cliente, não um dado de referência público
// como os de irradiação/ANEEL acima — nunca deve ficar guardada na borda da Cloudflare.
const PROMPT_SCAN_CONTA = `Você extrai dados estruturados de contas de energia elétrica brasileiras (Enel, CPFL, Light, Cemig, Copel, Celesc etc), de clientes do Grupo B (baixa tensão, tarifa única por kWh, sem demanda contratada). Você vai receber várias imagens: para cada página da conta, a página inteira E um recorte ampliado (zoom) da faixa direita dessa mesma página, onde normalmente fica a tabela "Histórico de consumo"/"Consumo kWh". Use as imagens de página inteira pra achar cliente, endereço, tarifas — e use o RECORTE AMPLIADO como fonte principal para ler os 12 valores de consumo mensal, já que ali os dígitos aparecem maiores e mais legíveis. NUNCA invente ou estime um padrão "razoável" de consumo — se não conseguir ler um valor com confiança em nenhuma das imagens, retorne null para aquele mês em vez de um número chutado (os valores reais de consumo mensal variam de forma irregular mês a mês, nunca formam uma sequência arredondada ou uma tendência suave). Retorne APENAS um JSON (sem markdown, sem texto extra) no formato:
{
  "cliente": string ou null (o NOME DA EMPRESA OU PESSOA titular da unidade consumidora — geralmente a primeira linha em destaque no bloco de identificação do cliente, muitas vezes com "LTDA", "ME", "EIRELI" ou similar. NÃO é o nome do bairro, rua ou cidade que aparece na linha de endereço logo abaixo — cuidado pra não confundir os dois),
  "cidade": string ou null (cidade do endereço de fornecimento, sem UF),
  "uf": string ou null (sigla de 2 letras),
  "distribuidora": string ou null,
  "tipo_rede": "Monofásica" | "Bifásica" | "Trifásica" | null (pela tensão/ligação informada na conta, se houver),
  "historico_consumo": array de objetos { "mes": "JAN"|"FEV"|"MAR"|"ABR"|"MAI"|"JUN"|"JUL"|"AGO"|"SET"|"OUT"|"NOV"|"DEZ", "kwh": number }, um por mês da tabela/gráfico "Consumo" ou "Histórico de consumo" (geralmente os últimos 12 meses). FORMATO NUMÉRICO BRASILEIRO — leia com cuidado: a tabela escreve valores como "12.800,000" — o PONTO é separador de milhar e ",000" é a parte decimal (sempre zero, sem significado). Isso significa DOZE MIL E OITOCENTOS, e deve virar o número 12800 no JSON — nunca 12.8 nem 12800.000. Outro exemplo: "1.059" na conta = 1059 no JSON, não 1.059.,
  "te_com_imposto": number ou null (tarifa de energia/TE em R$/kWh, valor unitário já com impostos, como cobrado na fatura — geralmente na linha "Energia Elétrica" ou "Consumo"),
  "tusd_com_imposto": number ou null (tarifa TUSD em R$/kWh, valor unitário já com impostos — linha "Energia Elétrica TUSD" ou similar; se a conta só mostrar um valor único de energia sem separar TE/TUSD, deixe os dois null),
  "icms_percent": number ou null (alíquota de ICMS em %, geralmente na seção de tributos/impostos da conta),
  "pis_cofins_percent": number ou null (soma das alíquotas de PIS + COFINS em %, se mostradas separadamente some as duas),
  "iluminacao_publica": number ou null (valor em R$ da Contribuição de Iluminação Pública/COSIP, cobrada à parte)
}
Se um campo não estiver visível ou você não tiver certeza, use null (para historico_consumo, use um array vazio). Não invente valores. IMPORTANTE: sua resposta inteira deve ser SOMENTE o objeto JSON — comece direto com "{" e termine com "}". Não escreva nenhuma frase de introdução, explicação, análise ou comentário antes ou depois do JSON.`;

// Variante pra contas do Grupo A (alta tensão, com demanda contratada e tarifas separadas por
// posto horário ponta/fora ponta) — layout bem diferente do Grupo B: em vez de um histórico de
// 12 meses de consumo, o que importa aqui é o detalhamento de UM mês (o mês da fatura), com
// consumo/demanda/tarifa por item na tabela "Detalhamento de valores" ou "Itens da fatura".
const PROMPT_SCAN_CONTA_BESS = `Você extrai dados estruturados de contas de energia elétrica brasileiras de clientes do Grupo A (alta tensão, com demanda contratada e tarifas separadas por posto horário ponta/fora ponta — subgrupos A1 a A4, AS). Você vai receber uma ou mais imagens da conta (página inteira, eventualmente com um recorte ampliado de alguma região). Procure a tabela de detalhamento/itens da fatura (geralmente chamada "Detalhamento de valores", "Itens de fatura" ou similar), que lista cada item cobrado com quantidade, tarifa unitária e valor. Retorne APENAS um JSON (sem markdown, sem texto extra) no formato:
{
  "cliente": string ou null (o NOME DA EMPRESA titular da unidade consumidora, não o endereço/bairro),
  "distribuidora": string ou null,
  "uf": string ou null (sigla de 2 letras),
  "modalidade": "Azul" | "Verde" | "Convencional" | null (modalidade tarifária impressa na conta, ex. "THS Azul", "Horossazonal Verde"),
  "energia_ponta_kwh": string ou null (consumo do mês em kWh no horário de PONTA — linha tipo "Consumo Ponta" ou "Energia Ponta TE". TEXTO copiado exatamente como impresso na conta, ex. "47.085,98" ou "12.800", sem converter),
  "energia_fora_ponta_kwh": string ou null (consumo do mês em kWh FORA de ponta — linha tipo "Consumo Fora Ponta" ou "Energia Fora Ponta TE". TEXTO copiado como impresso, igual ao de ponta),
  "demanda_contratada_kw": number ou null (a demanda CONTRATADA em kW — cuidado para não confundir com "Demanda Medida", "Demanda Faturada" ou "Ultrapassagem de Demanda", que são valores diferentes; se a conta mostrar demanda faturada maior que a contratada por ultrapassagem, use o valor CONTRATADO, não o faturado. Na modalidade AZUL há duas demandas contratadas: aqui vai a de FORA PONTA),
  "demanda_contratada_ponta_kw": number ou null (SÓ modalidade Azul: demanda contratada NA PONTA em kW; nas outras modalidades, null),
  "tarifa_ponta_com_imposto": number ou null (tarifa unitária de energia ponta em R$/kWh, já com impostos, como cobrado na fatura),
  "tarifa_fora_ponta_com_imposto": number ou null (tarifa unitária de energia fora ponta em R$/kWh, já com impostos),
  "tarifa_demanda_com_imposto": number ou null (tarifa unitária de demanda em R$/kW, já com impostos — geralmente uma tarifa única de demanda contratada, mesmo em contas com modalidade Verde. Na modalidade AZUL, aqui vai a tarifa de demanda FORA PONTA),
  "tarifa_demanda_ponta_com_imposto": number ou null (SÓ modalidade Azul: tarifa de demanda NA PONTA em R$/kW, já com impostos; nas outras, null),
  "reativo_excedente_ponta": number ou null (valor em R$ de energia/demanda reativa excedente NA PONTA — linhas tipo "UFER Ponta", "Energia Reativa Excedente Ponta", "DMCR Ponta"; some se houver mais de uma),
  "reativo_excedente_fora_ponta": number ou null (idem FORA PONTA — "UFER Fora Ponta", "Energia Reativa Excedente Fora Ponta", "DMCR Fora Ponta"),
  "reativo_excedente": number ou null (valor TOTAL em R$ de reativo excedente — use quando a conta não separa ponta/fora ponta; se separar, pode repetir a soma aqui),
  "iluminacao_publica": number ou null (valor em R$ da Contribuição de Iluminação Pública/COSIP),
  "icms_percent": number ou null (alíquota de ICMS em %, da seção de tributos da conta),
  "pis_cofins_percent": number ou null (soma das alíquotas de PIS + COFINS em %, se mostradas separadamente some as duas)
}
FORMATO NUMÉRICO BRASILEIRO — leia com cuidado: valores como "12.800,000" usam PONTO como separador de milhar e vírgula para decimal — isso é DOZE MIL E OITOCENTOS (12800), não 12,8. Se um campo não estiver visível ou você não tiver certeza, use null — nunca invente ou estime um valor plausível. IMPORTANTE: sua resposta inteira deve ser SOMENTE o objeto JSON — comece direto com "{" e termine com "}". Não escreva nenhuma frase de introdução, explicação, análise ou comentário antes ou depois do JSON.`;

// Variante do painel "Migração tarifária": serve para conta B3 ou do Grupo A. Os números voltam
// como TEXTO, copiados da conta, e são convertidos no navegador (src/lib/contaTarifaria.js): assim
// "47.085,98" e "12.800" não dependem de o modelo acertar o separador brasileiro.
const PROMPT_SCAN_CONTA_TARIFARIA = `Você extrai dados de contas de energia elétrica brasileiras, do Grupo B comercial/industrial (B3) ou do Grupo A (alta e média tensão). Você vai receber a primeira página inteira, recortes ampliados da metade superior e da metade inferior dela e, se houver, outras páginas. Retorne APENAS um JSON (sem markdown, sem texto extra). TODOS os números devem ser TEXTO copiado exatamente como impresso na conta (ex.: "47.085,98", "12.800", "0,55141"), sem converter, sem somar linhas (salvo onde pedido) e sem estimar. O que não estiver visível ou você não tiver certeza: null.
{
  "cliente": nome da empresa ou pessoa titular (não o bairro nem o endereço),
  "cidade": cidade da unidade consumidora, sem UF,
  "uf": sigla de 2 letras,
  "distribuidora": nome da distribuidora como impresso,
  "referencia": mês de referência da fatura ("MM/AAAA"),
  "subgrupo": "A1" | "A2" | "A3" | "A3a" | "A4" | "AS" | "B1" | "B2" | "B3" | "B4" | null (como impresso na classificação da unidade),
  "modalidade": "Verde" | "Azul" | "Convencional" | "Branca" | null,
  "optante_b": true somente se a conta disser que é unidade do Grupo A faturada como Grupo B ("optante B", "faturamento B"); senão false,
  "mercado_livre": true se a unidade for consumidor livre (a fatura da distribuidora cobra só TUSD, sem TE, ou diz "consumidor livre"/"ACL"); senão false,
  "energia_ponta_kwh": consumo do mês na ponta (quantidade em kWh da linha de consumo ponta; não some a linha TE com a linha TUSD, é a mesma energia),
  "energia_fora_ponta_kwh": consumo do mês fora ponta (idem),
  "energia_total_kwh": consumo do mês em kWh quando a conta tem um posto só (Grupo B),
  "demanda_contratada_kw": demanda CONTRATADA em kW (na modalidade Azul, a de FORA PONTA). Não use demanda medida nem faturada,
  "demanda_contratada_ponta_kw": só Azul: demanda contratada na ponta,
  "demanda_medida_ponta_kw": demanda MEDIDA (máxima registrada) na ponta no mês,
  "demanda_medida_fora_ponta_kw": demanda MEDIDA fora ponta no mês (se a conta tiver uma demanda medida só, coloque aqui),
  "historico_demanda": array com o histórico de DEMANDA MEDIDA em kW (tabela ou gráfico com os valores escritos, normalmente 12 ou 13 meses), um item por mês: {"mes": texto do mês como impresso, "ponta": kW na ponta, "fora_ponta": kW fora ponta (se houver uma demanda só por mês, coloque aqui e ponta null)}. Não use as colunas de consumo (kWh) nem a demanda contratada, e não estime valores a partir da altura de barras. Array vazio se não houver,
  "tusd_ponta": tarifa unitária TUSD ponta em R$/kWh COM impostos,
  "te_ponta": tarifa unitária TE ponta em R$/kWh COM impostos,
  "tusd_fora_ponta": TUSD fora ponta R$/kWh com impostos,
  "te_fora_ponta": TE fora ponta R$/kWh com impostos,
  "tusd_unica": só conta de um posto (Grupo B): TUSD R$/kWh com impostos,
  "te_unica": só conta de um posto: TE R$/kWh com impostos,
  "tarifa_demanda": tarifa unitária de demanda em R$/kW com impostos (na Azul, fora ponta),
  "tarifa_demanda_ponta": só Azul: tarifa de demanda ponta R$/kW com impostos,
  "desconto_incentivada": true se houver desconto por energia de fonte incentivada (desconto na TUSD/demanda, "subvenção CDE", créditos de desconto); senão false,
  "desconto_incentivada_percent": percentual do desconto, só se estiver impresso,
  "desconto_incentivada_como": "icms" se a demanda já vem com tarifa reduzida e há uma linha à parte de ICMS sobre a subvenção CDE; "credito" se as tarifas vêm cheias e há linhas de crédito (valores negativos) com o desconto; senão null,
  "reativo_excedente_rs": valor total em R$ de energia e demanda reativa excedente (some todas as linhas de UFER/DMCR/reativo excedente),
  "iluminacao_publica_rs": valor em R$ da contribuição de iluminação pública (COSIP/CIP),
  "outros_itens": array com as DEMAIS linhas cobradas ou creditadas na fatura que não sejam consumo, demanda, reativo, iluminação, desconto/subvenção nem tributos, cada uma como {"descricao": texto, "valor": valor em R$ como impresso, com sinal de menos se for crédito}. Inclua adicional de bandeira tarifária, multas e juros. Array vazio se não houver,
  "icms_percent": alíquota de ICMS em %,
  "pis_cofins_percent": soma das alíquotas de PIS e COFINS em % (se separadas, some)
}
Sua resposta inteira deve ser SOMENTE o objeto JSON: comece com "{" e termine com "}".`;

const PROMPTS_SCAN = { solar: PROMPT_SCAN_CONTA, bess: PROMPT_SCAN_CONTA_BESS, tarifaria: PROMPT_SCAN_CONTA_TARIFARIA };

// GPT-4o-mini via um relay hospedado na Vercel (projeto separado: maia-scan-proxy), não mais
// direto da Cloudflare nem via Workers AI. Motivo: uma sessão inteira de diagnóstico (chave sem
// espaço, retry, timeout, User-Agent de navegador, AI Gateway da própria Cloudflare, hospedar a
// imagem numa URL em vez de embutir) confirmou que TODO tráfego deste Worker pra api.openai.com
// era bloqueado antes de chegar lá (0 requisições no dashboard de uso da OpenAI, até pra chamadas
// de texto puro) — provavelmente as faixas de IP de saída da Cloudflare Workers bloqueadas pela
// OpenAI. O Workers AI (modelo Llama 3.2 11B, rodando dentro da rede da Cloudflare) contornava o
// bloqueio mas não tinha precisão suficiente pra ler uma tabela tarifária densa. A Vercel roda em
// outra rede — sem esse bloqueio — e o relay lá só injeta a chave da OpenAI (que fica só nas env
// vars da Vercel) e repassa; o prompt e toda a lógica de negócio continuam aqui.
const VERCEL_RELAY_URL = "https://maia-scan-proxy.vercel.app/api/scan-conta";

async function handleScanConta(request, env) {
  if (!env.RELAY_SECRET) return jsonResponse({ error: "Leitura automática não configurada (falta RELAY_SECRET)." }, 500);

  const body = await request.json().catch(() => null);
  const tipo = Object.hasOwn(PROMPTS_SCAN, body?.tipo) ? body.tipo : "solar";
  const prompt = PROMPTS_SCAN[tipo];
  const imagens = Array.isArray(body?.images) ? body.images : [];
  if (!imagens.length) return jsonResponse({ error: "envie ao menos uma imagem em images" }, 400);
  // O front-end manda a página inteira + um recorte em alta resolução da tabela de consumo pra
  // cada página (2 imagens/página) — até 2 páginas = até 4 imagens.
  if (imagens.length > 4) return jsonResponse({ error: "no máximo 4 imagens por vez" }, 400);
  for (const img of imagens) {
    if (!img?.base64 || !/^image\/(png|jpe?g|webp)$/.test(img.mimeType ?? "")) {
      return jsonResponse({ error: "cada imagem precisa de base64 e mimeType (PNG, JPG ou WEBP)" }, 400);
    }
    // A Vercel (onde o relay roda) tem um teto RÍGIDO de 4,5MB por requisição — não é algo que
    // dá pra configurar/aumentar. Com até 4 imagens por requisição, cada uma precisa caber numa
    // fração segura disso (o front-end já mira ~0,9MB em base64 por imagem); esta trava evita
    // que a requisição saia da Cloudflare só pra ser rejeitada (413) na Vercel sem explicação.
    if (img.base64.length > 1.3 * 1024 * 1024) return jsonResponse({ error: "imagem muito grande (máx. ~1MB por imagem após compressão)" }, 400);
  }
  const tamanhoTotal = imagens.reduce((soma, img) => soma + img.base64.length, 0);
  if (tamanhoTotal > 4 * 1024 * 1024) return jsonResponse({ error: "conta muito grande no total (some as páginas) — tente com menos páginas" }, 400);

  let texto;
  try {
    const res = await fetch(VERCEL_RELAY_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-relay-secret": env.RELAY_SECRET },
      body: JSON.stringify({ images: imagens, prompt }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      console.error("scan-conta: relay respondeu com erro", { status: res.status, corpo: data });
      return jsonResponse({ error: `falha no relay (${res.status}): ${data?.error ?? "erro desconhecido"}` }, 502);
    }
    texto = data?.content;
  } catch (err) {
    return jsonResponse({ error: `falha ao chamar o relay: ${String(err)}` }, 502);
  }

  if (!texto) return jsonResponse({ error: "resposta vazia do modelo" }, 502);

  // GPT-4o-mini com response_format:json_object quase sempre devolve só JSON, mas mantém a
  // mesma extração robusta (em vez de confiar 100% nisso) por segurança.
  const inicio = texto.indexOf("{");
  const fim = texto.lastIndexOf("}");
  const trechoJson = inicio >= 0 && fim > inicio ? texto.slice(inicio, fim + 1) : texto;

  let extraido;
  try {
    extraido = JSON.parse(trechoJson);
  } catch {
    console.error("scan-conta: resposta do modelo não é JSON válido", { texto: texto.slice(0, 800) });
    return jsonResponse({ error: "não consegui interpretar a resposta do modelo de visão — tente novamente" }, 502);
  }

  // Rede de segurança pro erro de formatação BR (ponto de milhar lido como decimal): consumo em
  // kWh de conta residencial/comercial é sempre um número inteiro de leitura de medidor — nunca
  // fracionário. Qualquer casa decimal aqui quase certamente é "1.059" (mil e cinquenta e nove)
  // sendo devolvido como 1.059 (um vírgula zero cinco nove) em vez de 1059.
  if (Array.isArray(extraido?.historico_consumo)) {
    extraido.historico_consumo = extraido.historico_consumo.map((h) => (h && !Number.isInteger(h.kwh) && Number.isFinite(h.kwh) ? { ...h, kwh: Math.round(h.kwh * 1000) } : h));
  }
  // BESS: consumo do grupo A tem decimais ("47.085,98"), então vem como texto copiado da conta e é
  // convertido aqui (no "tarifaria", no navegador). Se o modelo mandar número mesmo assim, vale a
  // mesma rede de segurança: fracionário abaixo de 1000 é "1.059" lido como 1,059.
  if (tipo === "bess") {
    for (const campo of ["energia_ponta_kwh", "energia_fora_ponta_kwh"]) {
      const v = extraido?.[campo];
      if (v === undefined) continue;
      const milharLidoComoDecimal = typeof v === "number" && !Number.isInteger(v) && Math.abs(v) < 1000;
      extraido[campo] = milharLidoComoDecimal ? Math.round(v * 1000) : numeroBr(v);
    }
  }

  return jsonResponse(extraido);
}

// API de simulações salvas (/interno/api/simulacoes) — banco D1 dedicado
// (maia-simulador-db), separado do banco do portal de eletropostos para não
// misturar dados dos dois projetos. Já protegida pelo Basic Auth de /interno/*.
const STATUS_OFERTA = ["rascunho", "enviada", "negociacao", "ganha", "perdida"];
const SIGLA_OFERTA = { solar: "SOL", bess: "BESS", migracao: "MIG", carregador: "EVSE", tarifaria: "TAR" };

// Número da proposta: MAIA-<produto>-<AAAAMMDD>-<id da oferta em 4 dígitos>, ex. MAIA-SOL-20261201-0042.
// Atribuído quando o campo de código está vazio (ou com número provisório "-PROV…", gerado no
// navegador quando o banco estava fora); código digitado à mão pelo comercial é mantido.
// Data no fuso de São Paulo, não UTC (proposta das 22h não pode sair com a data do dia seguinte).
async function numerarOferta(db, id, tipo, campoCodigo, dados, resumo, criadoEm) {
  if (!campoCodigo || !/^[a-z]-[a-z-]+$/.test(campoCodigo)) return null;
  const atual = String(dados?.[campoCodigo] || "").trim();
  if (atual && !/-PROV\d*$/.test(atual)) return null;
  const data = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(criadoEm))
    .replace(/-/g, "");
  const codigo = `MAIA-${SIGLA_OFERTA[tipo] || "OFT"}-${data}-${String(id).padStart(4, "0")}`;
  const novosDados = { ...dados, [campoCodigo]: codigo };
  const novoResumo = { ...(resumo || {}), codigo };
  await db
    .prepare("UPDATE simulacoes SET dados = ?, resumo = ? WHERE id = ?")
    .bind(JSON.stringify(novosDados), JSON.stringify(novoResumo), id)
    .run();
  return codigo;
}

async function handleSimulacoesApi(request, env) {
  const url = new URL(request.url);
  const db = env.SIMULADOR_DB;
  const idMatch = url.pathname.match(/^\/interno\/api\/simulacoes\/(\d+)$/);

  if (request.method === "GET" && idMatch) {
    const row = await db.prepare("SELECT * FROM simulacoes WHERE id = ?").bind(Number(idMatch[1])).first();
    if (!row) return jsonResponse({ error: "not_found" }, 404);
    return jsonResponse({ ...row, dados: JSON.parse(row.dados) });
  }

  if (request.method === "DELETE" && idMatch) {
    await db.prepare("DELETE FROM simulacoes WHERE id = ?").bind(Number(idMatch[1])).run();
    return jsonResponse({ ok: true });
  }

  // PUT /:id — salva de novo a mesma oferta (campos + resumo). Com `enviada: true` (gerou o PDF),
  // uma oferta ainda em rascunho passa a "enviada"; nunca rebaixa um status mais avançado.
  if (request.method === "PUT" && idMatch) {
    const body = await request.json().catch(() => null);
    if (!body || !body.dados) return jsonResponse({ error: "invalid_body" }, 400);
    const now = Date.now();
    const id = Number(idMatch[1]);
    const r = await db
      .prepare(
        "UPDATE simulacoes SET cliente = ?, dados = ?, resumo = ?, atualizado_em = ?, " +
          "status_em = CASE WHEN ? AND status = 'rascunho' THEN ? ELSE status_em END, " +
          "status = CASE WHEN ? AND status = 'rascunho' THEN 'enviada' ELSE status END WHERE id = ?"
      )
      .bind(body.cliente || null, JSON.stringify(body.dados), body.resumo ? JSON.stringify(body.resumo) : null, now, body.enviada ? 1 : 0, now, body.enviada ? 1 : 0, id)
      .run();
    if (!r.meta.changes) return jsonResponse({ error: "not_found" }, 404);
    const row = await db.prepare("SELECT id, tipo, status, criado_em FROM simulacoes WHERE id = ?").bind(id).first();
    const codigo = await numerarOferta(db, id, row.tipo, body.campoCodigo, body.dados, body.resumo, row.criado_em);
    return jsonResponse({ id: row.id, status: row.status, codigo });
  }

  // PATCH /:id — dashboard: muda o status do funil e/ou as anotações.
  if (request.method === "PATCH" && idMatch) {
    const body = await request.json().catch(() => null);
    if (!body) return jsonResponse({ error: "invalid_body" }, 400);
    const id = Number(idMatch[1]);
    const now = Date.now();
    if (body.status !== undefined) {
      if (!STATUS_OFERTA.includes(body.status)) return jsonResponse({ error: "status inválido" }, 400);
      await db.prepare("UPDATE simulacoes SET status = ?, status_em = ? WHERE id = ?").bind(body.status, now, id).run();
    }
    if (body.notas !== undefined) {
      await db.prepare("UPDATE simulacoes SET notas = ? WHERE id = ?").bind(String(body.notas || "").slice(0, 2000) || null, id).run();
    }
    return jsonResponse({ ok: true });
  }

  if (request.method === "GET" && url.pathname === "/interno/api/simulacoes") {
    const tipo = url.searchParams.get("tipo");
    const campos = "id, tipo, cliente, criado_em, atualizado_em, status, status_em, resumo, notas";
    const query = tipo
      ? db.prepare(`SELECT ${campos} FROM simulacoes WHERE tipo = ? ORDER BY criado_em DESC LIMIT 2000`).bind(tipo)
      : db.prepare(`SELECT ${campos} FROM simulacoes ORDER BY criado_em DESC LIMIT 2000`);
    const { results } = await query.all();
    for (const r of results) {
      try {
        r.resumo = r.resumo ? JSON.parse(r.resumo) : null;
      } catch {
        r.resumo = null;
      }
    }
    return jsonResponse({ results });
  }

  if (request.method === "POST" && url.pathname === "/interno/api/simulacoes") {
    const body = await request.json().catch(() => null);
    if (!body || !body.tipo || !body.dados) return jsonResponse({ error: "invalid_body" }, 400);
    const now = Date.now();
    const status = body.enviada ? "enviada" : "rascunho";
    const result = await db
      .prepare("INSERT INTO simulacoes (tipo, cliente, criado_em, atualizado_em, dados, resumo, status, status_em) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(body.tipo, body.cliente || null, now, now, JSON.stringify(body.dados), body.resumo ? JSON.stringify(body.resumo) : null, status, now)
      .run();
    const id = result.meta.last_row_id;
    const codigo = await numerarOferta(db, id, body.tipo, body.campoCodigo, body.dados, body.resumo, now);
    return jsonResponse({ id, status, codigo }, 201);
  }

  return jsonResponse({ error: "not_found" }, 404);
}

// Tudo no subdomínio do portal, e /portal e /interno em qualquer domínio, exige senha.
// O caminho é normalizado pra que /%70ortal ou //portal não escapem da checagem.
function exigeSenha(url) {
  let p = url.pathname;
  try {
    p = decodeURIComponent(p);
  } catch {}
  p = p.replace(/\\/g, "/").replace(/\/{2,}/g, "/").toLowerCase();
  return url.hostname === "portal.maiaenergiasrenovaveis.com.br" || /^\/(portal|interno)(\/|$)/.test(p);
}

// Feed do monitor pra outros Workers da mesma conta (ex.: /interno/ponto da Charge2GO),
// via service binding. Não é alcançável pela internet, por isso não pede senha.
export class MonitorInterno extends WorkerEntrypoint {
  async fetch() {
    const request = new Request("https://portal.maiaenergiasrenovaveis.com.br/portal/api/eletropostos-sp");
    return handleEletropostosSP(request, this.env, this.ctx);
  }
}

async function handleFetch(request, env, ctx) {
  const url = new URL(request.url);

  if (exigeSenha(url) && !checkBasicAuth(request, env)) return requireBasicAuth();

  if (url.pathname === "/interno/api/simulacoes" || /^\/interno\/api\/simulacoes\/\d+$/.test(url.pathname)) {
    try {
      return await handleSimulacoesApi(request, env);
    } catch (err) {
      return jsonResponse({ error: String(err) }, 500);
    }
  }

  if (url.pathname === "/interno/api/scan-conta" && request.method === "POST") {
    try {
      return await handleScanConta(request, env);
    } catch (err) {
      return jsonResponse({ error: String(err) }, 500);
    }
  }

  if (url.pathname === "/interno/api/irradiacao") {
    return withEdgeCache(request, ctx, async () => {
      try {
        return await handleIrradiacaoApi(request);
      } catch (err) {
        return jsonResponse({ error: String(err) }, 500);
      }
    });
  }

  if (url.pathname === "/interno/api/aneel-distribuidoras") {
    return withEdgeCache(request, ctx, async () => {
      try {
        return await handleAneelDistribuidoras();
      } catch (err) {
        return jsonResponse({ error: String(err) }, 500);
      }
    });
  }

  if (url.pathname === "/interno/api/aneel-tarifas") {
    // cacheVersion "2": bump sempre que o formato da resposta mudar (ex: campo novo como
    // tarifaTusd), pra não continuar servindo do cache de borda uma resposta com o formato antigo.
    return withEdgeCache(
      request,
      ctx,
      async () => {
        try {
          return await handleAneelTarifas(request);
        } catch (err) {
          return jsonResponse({ error: String(err) }, 500);
        }
      },
      "5" // 5: sem tarifas de acessante específico; 4: tarifaDemandaPonta (Azul) + energia só em MWh
    );
  }

  if (url.hostname === "portal.maiaenergiasrenovaveis.com.br" && url.pathname === "/portal/api/eletropostos-sp") {
    try {
      return await handleEletropostosSP(request, env, ctx);
    } catch (err) {
      return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: { "content-type": "application/json" } });
    }
  }

  if (url.hostname === "portal.maiaenergiasrenovaveis.com.br" && url.pathname === "/portal/api/eletropostos-sp/estacao") {
    try {
      return await handleStationDetail(request, env, ctx);
    } catch (err) {
      return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: { "content-type": "application/json" } });
    }
  }


  if (url.hostname === "portal.maiaenergiasrenovaveis.com.br" && url.pathname === "/portal/api/geocode") {
    try {
      return await handleGeocode(request, env);
    } catch (err) {
      return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: { "content-type": "application/json" } });
    }
  }

  const lastSegment = url.pathname.split("/").pop() ?? "";
  const isStaticAsset = lastSegment.includes(".");

  if (url.hostname === "portal.maiaenergiasrenovaveis.com.br" && !isStaticAsset && !url.pathname.startsWith("/portal")) {
    url.pathname = url.pathname === "/" ? "/portal" : "/portal" + url.pathname;
    return env.ASSETS.fetch(new Request(url, request));
  }

  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env, ctx) {
    const response = await handleFetch(request, env, ctx);
    const url = new URL(request.url);
    const secured = withSecurityHeaders(response, url.hostname, url.pathname);
    // Resposta protegida não pode ficar em cache compartilhado.
    if (exigeSenha(url)) secured.headers.set("Cache-Control", "private, no-store");
    return secured;
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runTick(env));
  },
};
