// cut-order-analytics.js
//
// CEO analytical view of the cut_orders table — the read-only twin of
// merchant-analytics.js, feeding CutOrderAnalytics.jsx from /api/cut-orders/analytics.
//
// It answers, on one screen, the questions the cutting floor cares about:
//   • the ETAPA of every corte (planeación / corte / verificación / terminada)
//   • how many órdenes de corte were created and how many piezas they carry
//   • which tallas are actually being cut, and how many piezas per talla
//   • how many marcadas (trazos) each corte carries, and how many are cerradas
//
// ETAPAS (derived here, never stored) ---------------------------------------
//   planning      sin marcadas todavía — el planner aún no arma los trazos
//   ready         marcadas listas, nada cortado — el corte no ha empezado
//   cutting       hay piezas cortadas y todavía falta
//   verification  ya se cortó todo pero NADIE lo ha verificado
//   verified      verificación exitosa → esta es la única etapa "terminada"
//   cancelled     corte cancelado
//
// A corte NO cuenta como terminado sólo porque el cortador capturó todas las
// piezas: cuenta cuando `verified_at` tiene fecha. Mientras esa columna no
// exista (o esté vacía), los cortes con status 'completed' caen en
// `verification` — que es exactamente la verdad: cortados, sin verificar.
//
// La columna se detecta en caliente, así que este módulo NO truena si todavía
// no corres la migración; simplemente todo lo cortado se queda en "Por
// verificar" hasta que exista `verified_at` y alguien firme.
//
// MIGRACIÓN (en cut-orders.js → initSchema):
//   ALTER TABLE cut_orders ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
//   ALTER TABLE cut_orders ADD COLUMN IF NOT EXISTS verified_by VARCHAR(100);
//
// WIRING in server.js — mirror the cut-orders lines already there:
//
//   1. Near the other requires (right after registerCutOrders):
//        const registerCutOrderAnalytics = require("./cut-order-analytics");
//
//   2. Next to registerCutOrders(app, {...}):
//        registerCutOrderAnalytics(app, { authenticateToken, pool, setSchema });
//
//   There is no schema to create — it only reads cut_orders — so there is no
//   initSchema call to add.
// ---------------------------------------------------------------------------

// Roles allowed to see the executive cut board. Matches the broad exec set used
// elsewhere in the app; trim it if the cutting board should be narrower.
// 'corte' is here so the cutting floor's own Dashboard tab can read it.
const ALLOWED_ROLES = ['master', 'admin', 'planner', 'corte'];

const STATUSES = ['pending', 'in_progress', 'awaiting_verification', 'completed', 'cancelled'];

// Order matters: this is the order the board draws them in, left to right.
const STAGES = ['planning', 'ready', 'cutting', 'verification', 'verified', 'cancelled'];

// Garment tallas don't sort alphabetically (XL > L, 2 < 10). Give the common
// alpha sizes a fixed rank; anything numeric sorts by its number after them;
// anything unknown falls to the very end but keeps a stable order.
const TALLA_RANK = { XXS: 0, XS: 1, S: 2, M: 3, L: 4, XL: 5, XXL: 6, XXXL: 7, '2XL': 6, '3XL': 7, '4XL': 8 };
function tallaSortKey(t) {
  const k = String(t || '').trim().toUpperCase();
  if (k in TALLA_RANK) return [0, TALLA_RANK[k], k];
  const n = parseFloat(k);
  if (!isNaN(n)) return [1, n, k];
  return [2, 0, k];
}
function cmpTalla(a, b) {
  const ka = tallaSortKey(a), kb = tallaSortKey(b);
  return ka[0] - kb[0] || ka[1] - kb[1] || (ka[2] < kb[2] ? -1 : ka[2] > kb[2] ? 1 : 0);
}

const num = (v) => {
  const n = parseFloat(v);
  return isNaN(n) ? 0 : n;
};

// Normalise the JSONB columns that may arrive as an object, a JSON string, or null.
function asArray(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; }
  }
  return [];
}

// Pieces already cut for the order: prefer the scalar amount_cut the cutter saved,
// otherwise add up the per-talla size_progress rows.
function cutOf(row, sp) {
  if (row.amount_cut != null && row.amount_cut !== '') return num(row.amount_cut);
  return sp.reduce((s, r) => s + num(r.amountCut), 0);
}
// Pieces still owed: prefer the scalar, then the size_progress rows, then plan − cut.
function remainingOf(row, sp, cut, planned) {
  if (row.remaining_to_cut != null && row.remaining_to_cut !== '') return Math.max(num(row.remaining_to_cut), 0);
  if (sp.length) {
    return sp.reduce((s, r) => {
      if (r.remaining != null && r.remaining !== '') return s + Math.max(num(r.remaining), 0);
      return s + Math.max(num(r.quantity) - num(r.amountCut), 0);
    }, 0);
  }
  return Math.max(planned - cut, 0);
}

// A marcada is "cerrada" when the supervisor ticked it in CutVerification
// (marker.done), when the corte is verified, or — para marcadas viejas sin el
// flag — when every talla que toca ya no tiene nada por cortar.
function markerDone(marker, spByTalla, stage) {
  if (stage === 'cancelled') return false;
  // Si la marcada trae el flag, ESE es el dato: lo escribe el supervisor en
  // CutVerification y nada más. Inferir "cerrada" desde size_progress cuando el
  // flag dice false es lo que hacía ver 2/2 marcadas en cortes que nadie firmó
  // (el size_progress venía inflado por el bug viejo de CutPlanning).
  if (marker && typeof marker.done === 'boolean') return marker.done;
  if (stage === 'verified') return true;
  // Sólo para marcadas legacy sin el campo `done`.
  const lines = asArray(marker.lines);
  if (!lines.length || !spByTalla) return false;
  return lines.every((l) => {
    const rec = spByTalla[String(l.talla || '').trim().toUpperCase()];
    return rec && num(rec.remaining) <= 0 && num(rec.amountCut) > 0;
  });
}

// Eficiencia de marcada (%) que el planner captura en CutPlanning. Cada marcada
// puede traer `efficiency` (número) o no traerla (marcadas viejas). Resumimos la
// eficiencia de una orden con el promedio simple de sus marcadas con dato, más
// el rango (min–max) para un tooltip. `sum`/`count` se usan para el promedio
// global exacto sin arrastrar el redondeo del promedio por orden.
function markerEfficiencyStats(markers) {
  const vals = [];
  for (const m of markers) {
    const e = m == null ? null : m.efficiency;
    if (e === null || e === undefined || e === '') continue;
    const n = num(e);
    if (n > 0) vals.push(n);
  }
  if (!vals.length) return { avg: null, min: null, max: null, count: 0, sum: 0 };
  const sum = vals.reduce((s, v) => s + v, 0);
  const r1 = (x) => Math.round(x * 10) / 10;
  return { avg: r1(sum / vals.length), min: r1(Math.min(...vals)), max: r1(Math.max(...vals)), count: vals.length, sum };
}

// Where in the flow this corte actually sits. Cutting being finished is NOT the
// same as the corte being done — that needs the verification sign-off.
//
// La firma se reconoce de dos formas, y cualquiera basta:
//   • verified_at   — el supervisor cerró el corte con PATCH /verify (trae quién
//                     y cuándo), o
//   • todas las marcadas con done: true — el supervisor las verificó una por una
//                     en CutVerification. Este flag SÓLO lo escribe esa pantalla:
//                     CutPlanning crea las marcadas en done: false y muestra las
//                     verificadas bloqueadas, así que es una firma legítima.
// Sin la segunda regla, todo corte verificado antes de que existiera
// verified_at se quedaba atorado en "Por verificar".
function stageOf({ row, markers, planned, cut, remaining, status }) {
  if (status === 'cancelled') return 'cancelled';
  if (row.verified_at) return 'verified';
  if (markers.length > 0 && markers.every((m) => m && m.done === true)) return 'verified';

  const cutFinished = planned > 0 ? cut >= planned : (cut > 0 && remaining <= 0);
  // Legacy rows: the old /cutting PATCH stamped 'completed' with no verification,
  // so they belong in "por verificar", not in "terminada".
  if (cutFinished || status === 'completed') return 'verification';

  // 'En corte' se gana con piezas, no con el status: una orden marcada
  // in_progress sin nada cortado sigue siendo trabajo del planner.
  if (cut > 0) return 'cutting';
  return markers.length ? 'ready' : 'planning';
}

// Piezas de una marcada: el total guardado, o la suma de sus líneas
// (pieces, o paneles × piezas por panel). Igual que markerTotal del front.
function markerPieces(m) {
  if (m && m.totalPieces != null && m.totalPieces !== '') return num(m.totalPieces);
  return asArray(m && m.lines).reduce(
    (s, l) => s + (l.pieces != null && l.pieces !== '' ? num(l.pieces) : num(l.panels) * num(l.perPanel)),
    0
  );
}

// `completedAt` se guarda en UTC (toISOString). El día que cuenta es el de la
// planta, así que lo pasamos a su zona horaria antes de agrupar: una marcada
// completada a las 7 pm en CDMX no debe caer en el día siguiente.
const PLANT_TZ = process.env.CUT_TZ || 'America/Mexico_City';
const plantDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: PLANT_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
});
function localDay(ts) {
  const d = new Date(ts);
  return isNaN(d.getTime()) ? null : plantDay.format(d); // "YYYY-MM-DD"
}

// Does cut_orders actually have a given column yet? Cached per process so we
// ask the catalog once per column, not on every request.
const COL_CACHE = new Map();
async function hasColumn(client, column) {
  if (COL_CACHE.has(column)) return COL_CACHE.get(column);
  const { rows } = await client.query(`
    SELECT 1
      FROM information_schema.columns
     WHERE table_name = 'cut_orders'
       AND column_name = $1
       AND table_schema = ANY (current_schemas(false))
     LIMIT 1
  `, [column]);
  COL_CACHE.set(column, rows.length > 0);
  return rows.length > 0;
}
const hasVerifyCols = (client) => hasColumn(client, 'verified_at');
// cut_group_id llega junto con la tabla cut_groups (cut-orders.js → initSchema).
const hasGroupCols = (client) => hasColumn(client, 'cut_group_id');

// ---- Agrupación de cortes ---------------------------------------------------
const groupNo = (id) => (id == null ? null : `GRUPO-${String(id).padStart(4, '0')}`);
const cutNo = (id) => `CORTE-${String(id).padStart(4, '0')}`;
const GROUP_BY_LABEL = { style_fabric: 'Estilo + tela', item_code: 'Item code' };
const PRIORITY_RANK = { urgent: 0, intermediate: 1, normal: 2 };
const uniqJoin = (list) => [...new Set(list.filter((v) => v != null && String(v).trim() !== '').map((v) => String(v).trim()))].join(', ');

// Etapa de un grupo: la del miembro activo MENOS avanzado. Un grupo no está
// terminado mientras una sola de sus órdenes siga en corte o sin verificar.
function groupStageOf(stages) {
  const active = stages.filter((s) => s !== 'cancelled');
  if (!active.length) return stages.length ? 'cancelled' : 'planning';
  return active.reduce((min, s) => (STAGES.indexOf(s) < STAGES.indexOf(min) ? s : min));
}

// Filtro de agrupación: all | grouped (sólo órdenes en grupo) | single (sin grupo).
const GROUPINGS = ['all', 'grouped', 'single'];
function groupingCond(grouping, enabled) {
  if (grouping === 'grouped') return enabled ? 'co.cut_group_id IS NOT NULL' : 'FALSE';
  if (grouping === 'single') return enabled ? 'co.cut_group_id IS NULL' : null;
  return null;
}

// Condición de búsqueda: work order, pedido, id del corte, CORTE-0012 o GRUPO-0003.
function searchCond(p, groupsEnabled) {
  const parts = [
    `wo.work_order_no::text ILIKE ${p}`,
    `wo.customer_po::text ILIKE ${p}`,
    `co.id::text ILIKE ${p}`,
    `('CORTE-' || lpad(co.id::text, 4, '0')) ILIKE ${p}`,
  ];
  if (groupsEnabled) parts.push(`('GRUPO-' || lpad(co.cut_group_id::text, 4, '0')) ILIKE ${p}`);
  return `(${parts.join(' OR ')})`;
}
const likeParam = (search) => `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

// ---------------------------------------------------------------------------
// Desglose de un corte (y de un GRUPO de cortes) para el panel lateral.
// ---------------------------------------------------------------------------
// `to_jsonb(co)` evita tronar si alguna columna opcional (fabrics, priority,
// verified_at, cut_group_id…) todavía no existe en esta base.
const BREAKDOWN_SELECT = `
        SELECT to_jsonb(co) AS co,
               to_char(co.cut_date, 'YYYY-MM-DD') AS cut_day,
               wo.work_order_no,
               wo.customer_name,
               wo.customer_po,
               wo.style_description,
               wo.style_code,
               wo.color AS wo_color
          FROM cut_orders co
          JOIN work_orders wo ON wo.id = co.work_order_id
`;

// Desglose de UNA orden: por talla (planeado, piezas en marcadas, paneles,
// cortado, restante) y por marcada (paneles, piezas, tallas, si está cerrada).
function buildBreakdown(r) {
  const co = r.co || {};
  const row = co; // same field names as the list query (amount_cut, remaining_to_cut, verified_at…)
  const sp = asArray(co.size_progress);
  const markers = asArray(co.markers);
  const planned = num(co.quantity);
  const cut = cutOf(row, sp);
  const remaining = remainingOf(row, sp, cut, planned);
  const status = co.status || 'pending';
  const stage = stageOf({ row, markers, planned, cut, remaining, status });

  const spByTalla = {};
  for (const s of sp) {
    const t = String(s.talla || '').trim().toUpperCase();
    if (t) spByTalla[t] = s;
  }

  // ---- Por talla -------------------------------------------------------
  const sizes = new Map();
  const sizeOf = (t) => {
    if (!sizes.has(t)) {
      sizes.set(t, {
        talla: t,
        planned: 0,          // pedido de la talla
        marker_pieces: 0,    // piezas que traen las marcadas
        panels: 0,           // paneles de las marcadas que tocan la talla
        panels_done: 0,      // …de esas, las marcadas cerradas
        cut: 0,              // piezas cortadas
        remaining: 0,
        over: 0,
        markers: 0,          // en cuántas marcadas aparece
        sp_panels: null,     // paneles que capturó el cortador (si los hay)
      });
    }
    return sizes.get(t);
  };

  // Pedido por talla: size_progress manda; si no, la lista `sizes` del corte.
  for (const s of sp) {
    const t = String(s.talla || '').trim().toUpperCase();
    if (!t) continue;
    const cur = sizeOf(t);
    const q = num(s.quantity), c = num(s.amountCut);
    cur.planned += q;
    cur.cut += c;
    cur.remaining += s.remaining != null && s.remaining !== '' ? Math.max(num(s.remaining), 0) : Math.max(q - c, 0);
    cur.over += Math.max(c - q, 0);
    if (s.panels != null && s.panels !== '') cur.sp_panels = (cur.sp_panels || 0) + num(s.panels);
  }
  if (!sp.length) {
    for (const s of asArray(co.sizes)) {
      const t = String((s && (s.talla ?? s.size ?? s.size_code)) || '').trim().toUpperCase();
      if (!t) continue;
      sizeOf(t).planned += num(s.quantity ?? s.qty ?? s.pieces);
    }
  }

  // Marcadas: paneles y piezas por talla.
  let panelsTotal = 0, panelsDone = 0, markerPiecesTotal = 0, markersDone = 0;
  const markerOut = markers.map((m, i) => {
    const done = markerDone(m || {}, spByTalla, stage);
    const { out, panels: mPanels, tallaPanels } = markerShape(m);
    const pieces = markerPieces(m || {});

    panelsTotal += mPanels;
    markerPiecesTotal += pieces;
    if (done) { panelsDone += mPanels; markersDone += 1; }

    for (const l of out.lines) sizeOf(l.talla).marker_pieces += l.pieces;
    for (const [t, p] of tallaPanels) {
      const cur = sizeOf(t);
      cur.panels += p;
      if (done) cur.panels_done += p;
      cur.markers += 1;
    }

    return {
      ...out,
      index: i + 1,
      name: (m && m.name) || `Marcada ${i + 1}`,
      pieces,
      done,
      completed_at: (m && m.completedAt) || null,
      completed_day: m && m.completedAt ? localDay(m.completedAt) : null,
    };
  });

  // Sin size_progress: el pedido sale de las marcadas, y lo cortado de las
  // marcadas cerradas (es lo único que de verdad pasó por la mesa).
  const cutSource = sp.length ? 'size_progress' : (markers.length ? 'markers' : 'order');
  for (const s of sizes.values()) {
    if (!sp.length) {
      if (!s.planned) s.planned = s.marker_pieces;
      const doneHere = markerOut
        .filter((m) => m.done)
        .reduce((acc, m) => acc + m.lines.filter((l) => l.talla === s.talla).reduce((x, l) => x + l.pieces, 0), 0);
      s.cut = doneHere;
      s.remaining = Math.max(s.planned - s.cut, 0);
      s.over = Math.max(s.cut - s.planned, 0);
    }
    // Paneles: las marcadas mandan; si no hay, lo que capturó el cortador.
    if (!s.panels && s.sp_panels != null) s.panels = s.sp_panels;
    s.progress = pctOf(s.cut, s.planned);
    delete s.sp_panels;
  }
  const sizeList = [...sizes.values()].sort((a, b) => cmpTalla(a.talla, b.talla));

  if (!panelsTotal && co.panels != null) panelsTotal = num(co.panels);
  const eff = markerEfficiencyStats(markers);
  const gid = co.cut_group_id != null ? Number(co.cut_group_id) : null;

  return {
    order: {
      id: co.id,
      cut_no: cutNo(co.id),
      work_order_no: r.work_order_no,
      customer_name: r.customer_name,
      customer_po: r.customer_po,
      style: co.style_no || r.style_code || r.style_description || null,
      style_description: r.style_description || null,
      color: co.color || r.wo_color || null,
      cut_date: r.cut_day,
      fabric: co.fabric || null,
      fabric_code: co.fabric_code || null,
      total_length: co.total_length != null ? num(co.total_length) : null,
      status,
      stage,
      priority: co.priority || 'normal',
      cut_group_id: gid,
      group_no: groupNo(gid),
      verified_at: co.verified_at || null,
      verified_by: co.verified_by || null,
      verification_notes: co.verification_notes || null,
      notes: co.notes || null,
    },
    totals: {
      planned,
      cut,
      remaining,
      over: Math.max(cut - planned, 0),
      progress: pctOf(cut, planned),
      panels: panelsTotal,
      panels_done: panelsDone,
      marker_pieces: markerPiecesTotal,
      marcadas: markers.length,
      marcadas_done: markersDone,
      efficiency_avg: eff.avg,
      sizes: sizeList.length,
      cut_source: cutSource,
    },
    sizes: sizeList,
    markers: markerOut,
    byFabric: fabricBreakdown({
      options: orderFabricOptions(co),
      members: [{ id: co.id, pedido: new Map(sizeList.map((s) => [s.talla, s.planned])), markers }],
      physical: markers,
      physicalDone: (_m, i) => markerOut[i].done,
      copyDone: (c) => markerDone(c || {}, spByTalla, stage),
    }),
    fabrics: asArray(co.fabrics).map((f) => ({
      name: f.name || null,
      code: f.code || null,
      yield: f.yield != null && f.yield !== '' ? num(f.yield) : null,
      total_length: f.totalLength != null && f.totalLength !== '' ? num(f.totalLength) : null,
    })),
  };
}

const pctOf = (cut, planned) => (planned > 0 ? Math.min(Math.round((cut / planned) * 100), 100) : (cut > 0 ? 100 : 0));

// Forma común de una marcada para el desglose. CutPlanning guarda los paneles
// POR TALLA (line.panels) y marker.panels = su suma; las marcadas viejas sólo
// traen marker.panels y cada talla usa todos los paneles del trazo.
function markerShape(m) {
  const raw = asArray(m && m.lines);
  const ownPanels = raw.some((l) => l && l.panels != null && l.panels !== '');
  const mPanelsRaw = m && m.panels != null && m.panels !== '' ? num(m.panels) : null;
  const lines = raw.map((l) => {
    const perPanel = num(l.perPanel);
    const panels = l.panels != null && l.panels !== '' ? num(l.panels) : num(mPanelsRaw);
    const pieces = l.pieces != null && l.pieces !== '' ? num(l.pieces) : panels * perPanel;
    return { talla: String(l.talla || '').trim().toUpperCase(), panels, perPanel, pieces };
  }).filter((l) => l.talla);
  const panels = mPanelsRaw != null ? mPanelsRaw : lines.reduce((s, l) => s + l.panels, 0);
  // Paneles por talla dentro de esta marcada (una vez por talla en las viejas).
  const tallaPanels = new Map();
  for (const l of lines) {
    if (ownPanels) tallaPanels.set(l.talla, (tallaPanels.get(l.talla) || 0) + l.panels);
    else tallaPanels.set(l.talla, panels);
  }
  const perPanelSum = m && m.piecesPerPanel != null && m.piecesPerPanel !== ''
    ? num(m.piecesPerPanel)
    : lines.reduce((s, l) => s + l.perPanel, 0);
  return {
    panels,
    tallaPanels,
    out: {
      panels,
      pieces_per_panel: perPanelSum,
      fabric_code: (m && m.fabricCode) || null,
      efficiency: m && m.efficiency != null && m.efficiency !== '' && num(m.efficiency) > 0 ? num(m.efficiency) : null,
      length: m && m.longitud != null && m.longitud !== '' && num(m.longitud) > 0
        ? num(m.longitud)
        : (m && m.length != null && m.length !== '' ? num(m.length) : null),
      lines: lines.sort((a, b) => cmpTalla(a.talla, b.talla)),
    },
  };
}

// Desglose de un GRUPO: las tallas y lo cortado suman las órdenes miembro; las
// marcadas son las del plan del grupo (el trazo completo, con todos sus
// paneles), y cada una está cerrada cuando todas las órdenes que llevan parte
// de ella la verificaron.
// ---- Por tela ----------------------------------------------------------------
// Una CORTE con varias telas (cuerpo, forro, rib…) se planea COMPLETA en cada
// tela: cada tela lleva sus propias marcadas por todo el pedido. Sumar las
// telas juntas multiplica lo planeado (4 telas → 4× el pedido), así que el
// desglose se arma por tela, igual que CutPlanning.
const fup = (v) => (v ?? '').toString().trim().toUpperCase();
const fabricKey = (f) => `${fup(f && f.name)}|${fup(f && f.code)}`;
// Tela de la orden a la que pertenece una marcada (misma regla que CutPlanning).
function markerFabricKey(m, options) {
  const code = fup(m && m.fabricCode);
  const name = fup(m && m.fabricName);
  const hit = (code && options.find((o) => fup(o.code) === code))
    || (!code && name && options.find((o) => fup(o.name) === name))
    || (!code && !name && options.length === 1 ? options[0] : null);
  return hit ? fabricKey(hit) : `X|${name}|${code}`;
}
// Telas de una orden: co.fabrics, o la tela representativa.
function orderFabricOptions(co) {
  const out = [];
  const seen = new Set();
  const push = (name, code, total_length = null) => {
    const nm = (name ?? '').toString().trim();
    const cd = (code ?? '').toString().trim();
    if (!nm && !cd) return;
    const k = fabricKey({ name: nm, code: cd });
    if (seen.has(k)) {
      const cur = out.find((o) => o.key === k);
      if (cur && total_length != null) cur.total_length = (cur.total_length || 0) + total_length;
      return;
    }
    seen.add(k);
    out.push({ key: k, name: nm, code: cd, total_length });
  };
  asArray(co.fabrics).forEach((f) => push(f && f.name, f && f.code,
    f && f.totalLength != null && f.totalLength !== '' ? num(f.totalLength) : null));
  if (!out.length) push(co.fabric, co.fabric_code, co.total_length != null ? num(co.total_length) : null);
  return out;
}

// members: [{ id, pedido: Map(talla → piezas), markers: [copias de esta orden] }]
// physical: las marcadas del trazo (las del grupo, o las mismas de la orden)
// physicalDone(m) / copyDone(copy, member): si la marcada está cerrada.
function fabricBreakdown({ options, members, physical, physicalDone, copyDone }) {
  const tabs = options.map((o) => ({ key: o.key, code: o.code || null, name: o.name || null, extra: false, total_length: o.total_length ?? null }));
  const seen = new Set(tabs.map((t) => t.key));
  const addExtra = (m) => {
    const k = markerFabricKey(m, options);
    if (seen.has(k)) return;
    seen.add(k);
    tabs.push({ key: k, code: (m && m.fabricCode) || null, name: (m && m.fabricName) || null, extra: true, total_length: null });
  };
  physical.forEach(addExtra);
  members.forEach((mb) => mb.markers.forEach(addExtra));

  const allTallas = new Set();
  members.forEach((mb) => mb.pedido.forEach((_, t) => allTallas.add(t)));

  return tabs.map((tab) => {
    const inTab = (m) => markerFabricKey(m, options) === tab.key;
    const sizes = new Map();
    const sizeOf = (t) => {
      if (!sizes.has(t)) sizes.set(t, { talla: t, planned: 0, panels: 0, panels_done: 0, marker_pieces: 0, cut: 0, remaining: 0, over: 0, markers: 0 });
      return sizes.get(t);
    };
    allTallas.forEach((t) => sizeOf(t));

    // Trazo físico: paneles por talla y marcadas.
    let panels = 0, panelsDone = 0, markersN = 0, markersDone = 0, markerPieces_ = 0;
    const markerIndexes = [];
    physical.forEach((m, i) => {
      if (!inTab(m)) return;
      const { panels: p, tallaPanels } = markerShape(m);
      const done = physicalDone(m, i);
      markerIndexes.push(i + 1);
      markersN += 1;
      panels += p;
      markerPieces_ += markerPieces(m);
      if (done) { panelsDone += p; markersDone += 1; }
      for (const [t, tp] of tallaPanels) {
        const s = sizeOf(t);
        s.panels += tp;
        if (done) s.panels_done += tp;
        s.markers += 1;
      }
    });

    // Por orden: pedido, planeado (sus copias en esta tela) y cortado (copias cerradas).
    const memberRows = members.map((mb) => {
      const by = new Map();
      const get = (t) => {
        if (!by.has(t)) by.set(t, { talla: t, planned: mb.pedido.get(t) || 0, marker_pieces: 0, cut: 0 });
        return by.get(t);
      };
      mb.pedido.forEach((_, t) => get(t));
      mb.markers.forEach((c) => {
        if (!inTab(c)) return;
        const done = copyDone(c, mb);
        for (const l of markerShape(c).out.lines) {
          const x = get(l.talla);
          x.marker_pieces += l.pieces;
          if (done) x.cut += l.pieces;
        }
      });
      const list = [...by.values()].sort((a, b) => cmpTalla(a.talla, b.talla));
      list.forEach((x) => {
        const s = sizeOf(x.talla);
        s.planned += x.planned;
        s.marker_pieces += x.marker_pieces;
        s.cut += x.cut;
        x.remaining = Math.max(x.planned - x.cut, 0);
      });
      return { id: mb.id, sizes: list };
    });

    for (const s of sizes.values()) {
      s.remaining = Math.max(s.planned - s.cut, 0);
      s.over = Math.max(s.cut - s.planned, 0);
      s.progress = pctOf(s.cut, s.planned);
    }
    const sizeList = [...sizes.values()].sort((a, b) => cmpTalla(a.talla, b.talla));
    const sum = (k) => sizeList.reduce((a, s) => a + s[k], 0);
    // Cobertura del plan: piezas planeadas que caen dentro del pedido (como CutPlanning).
    const covered = sizeList.reduce((a, s) => a + Math.min(s.marker_pieces, s.planned), 0);
    const planned = sum('planned');
    const cut = sum('cut');
    return {
      ...tab,
      markers: markerIndexes, // índices (1-based) de `markers` que son de esta tela
      sizes: sizeList,
      members: memberRows,
      totals: {
        planned,
        marker_pieces: sum('marker_pieces'),
        covered,
        plan_complete: planned > 0 && covered >= planned,
        cut,
        remaining: Math.max(planned - cut, 0),
        over: sum('over'),
        progress: pctOf(cut, planned),
        panels,
        panels_done: panelsDone,
        marcadas: markersN,
        marcadas_done: markersDone,
      },
    };
  });
}

function buildGroupBreakdown(group, memberRows) {
  const members = memberRows.map((r) => buildBreakdown(r));
  const active = members.filter((bd) => bd.order.status !== 'cancelled');
  const pool = active.length ? active : members;

  // ---- Por talla: suma de las órdenes ------------------------------------
  const sizes = new Map();
  for (const bd of pool) {
    for (const s of bd.sizes) {
      const cur = sizes.get(s.talla) || {
        talla: s.talla, planned: 0, marker_pieces: 0, panels: 0, panels_done: 0,
        cut: 0, remaining: 0, over: 0, markers: 0,
      };
      cur.planned += s.planned;
      cur.marker_pieces += s.marker_pieces;
      cur.cut += s.cut;
      cur.remaining += s.remaining;
      cur.over += s.over;
      cur.panels += s.panels;
      cur.panels_done += s.panels_done;
      cur.markers = Math.max(cur.markers, s.markers);
      sizes.set(s.talla, cur);
    }
  }

  // ---- Marcadas del grupo ------------------------------------------------
  const memberMarkers = pool.map((bd, i) => ({ bd, raw: asArray(memberRows[members.indexOf(bd)].co?.markers) }));
  const groupMarkers = asArray(group.markers);
  let panelsTotal = 0, panelsDone = 0, markerPiecesTotal = 0, markersDone = 0;
  const tallaPhysical = new Map(); // talla -> { panels, panels_done, markers }
  const markerOut = groupMarkers.map((gm, i) => {
    const { out, panels, tallaPanels } = markerShape(gm);
    const pieces = markerPieces(gm || {});
    // Copias de esta marcada en cada orden (mismo id).
    const copies = [];
    memberMarkers.forEach(({ bd, raw }) => {
      const c = raw.find((x) => x && gm && x.id === gm.id);
      if (c) copies.push({ c, bd });
    });
    const doneCopies = copies.filter(({ c, bd }) => markerDone(c, null, bd.order.stage));
    const done = copies.length > 0 && doneCopies.length === copies.length;
    const completedAt = doneCopies.reduce((mx, { c }) => (c.completedAt && String(c.completedAt) > mx ? String(c.completedAt) : mx), '') || null;

    panelsTotal += panels;
    markerPiecesTotal += pieces;
    if (done) { panelsDone += panels; markersDone += 1; }
    for (const [t, p] of tallaPanels) {
      const cur = tallaPhysical.get(t) || { panels: 0, panels_done: 0, markers: 0 };
      cur.panels += p;
      if (done) cur.panels_done += p;
      cur.markers += 1;
      tallaPhysical.set(t, cur);
    }
    return {
      ...out,
      index: i + 1,
      name: (gm && gm.name) || `Marcada ${i + 1}`,
      pieces,
      done,
      orders_with: copies.length,
      orders_done: doneCopies.length,
      // Qué orden se lleva cuántas piezas de este trazo.
      split: copies.map(({ c, bd }) => ({
        cut_order_id: bd.order.id,
        cut_no: bd.order.cut_no,
        work_order_no: bd.order.work_order_no,
        pieces: markerPieces(c),
        done: markerDone(c, null, bd.order.stage),
        // Piezas por talla que esta orden se lleva del trazo.
        lines: markerShape(c).out.lines.map((l) => ({ talla: l.talla, panels: l.panels, pieces: l.pieces })),
      })),
      completed_at: done ? completedAt : null,
      completed_day: done && completedAt ? localDay(completedAt) : null,
    };
  });

  // Paneles por talla: los del trazo físico (sumar los de cada orden contaría
  // dos veces un panel compartido).
  if (groupMarkers.length) {
    for (const s of sizes.values()) {
      const p = tallaPhysical.get(s.talla);
      s.panels = p ? p.panels : 0;
      s.panels_done = p ? p.panels_done : 0;
      s.markers = p ? p.markers : 0;
    }
    for (const [t, p] of tallaPhysical) {
      if (!sizes.has(t)) {
        sizes.set(t, { talla: t, planned: 0, marker_pieces: 0, cut: 0, remaining: 0, over: 0, ...p });
      }
    }
  } else {
    panelsTotal = pool.reduce((s, bd) => s + bd.totals.panels, 0);
    panelsDone = pool.reduce((s, bd) => s + bd.totals.panels_done, 0);
    markerPiecesTotal = pool.reduce((s, bd) => s + bd.totals.marker_pieces, 0);
  }
  for (const s of sizes.values()) s.progress = pctOf(s.cut, s.planned);
  const sizeList = [...sizes.values()].sort((a, b) => cmpTalla(a.talla, b.talla));

  const planned = pool.reduce((s, bd) => s + bd.totals.planned, 0);
  const cut = pool.reduce((s, bd) => s + bd.totals.cut, 0);
  const remaining = pool.reduce((s, bd) => s + bd.totals.remaining, 0);
  const over = pool.reduce((s, bd) => s + bd.totals.over, 0);
  const eff = markerEfficiencyStats(groupMarkers.length ? groupMarkers : pool.flatMap((bd, i) => asArray(memberRows[members.indexOf(bd)].co?.markers)));
  const sources = new Set(pool.map((bd) => bd.totals.cut_source));
  const stage = groupStageOf(members.map((bd) => bd.order.stage));

  // Telas: unión de las telas de las órdenes, sumando metros.
  const fabrics = new Map();
  for (const bd of pool) {
    for (const f of bd.fabrics) {
      const k = `${(f.name || '').toUpperCase()}|${(f.code || '').toUpperCase()}`;
      const cur = fabrics.get(k) || { name: f.name, code: f.code, yield: f.yield, total_length: null };
      if (f.total_length != null) cur.total_length = (cur.total_length || 0) + f.total_length;
      fabrics.set(k, cur);
    }
  }

  const allVerified = active.length > 0 && active.every((bd) => bd.order.verified_at);
  const lastVerified = allVerified
    ? active.reduce((mx, bd) => (String(bd.order.verified_at) > mx ? String(bd.order.verified_at) : mx), '')
    : null;
  const byPriority = [...pool].sort((a, b) => (PRIORITY_RANK[a.order.priority] ?? 2) - (PRIORITY_RANK[b.order.priority] ?? 2));
  const dates = pool.map((bd) => bd.order.cut_date).filter(Boolean).sort();
  const gid = Number(group.id);

  return {
    isGroup: true,
    group: {
      id: gid,
      group_no: groupNo(gid),
      group_by: group.group_by || null,
      group_by_label: GROUP_BY_LABEL[group.group_by] || 'Grupo',
      group_key: group.group_key || null,
      created_by: group.created_by || null,
      created_at: group.created_at || null,
      members_count: members.length,
    },
    order: {
      id: gid,
      group_no: groupNo(gid),
      work_order_no: uniqJoin(pool.map((bd) => bd.order.work_order_no)),
      customer_name: uniqJoin(pool.map((bd) => bd.order.customer_name)),
      customer_po: uniqJoin(pool.map((bd) => bd.order.customer_po)),
      style: uniqJoin(pool.map((bd) => bd.order.style)),
      color: uniqJoin(pool.map((bd) => bd.order.color)),
      cut_date: dates[0] || null,
      fabric: pool[0]?.order.fabric || null,
      fabric_code: pool[0]?.order.fabric_code || null,
      stage,
      priority: byPriority[0]?.order.priority || 'normal',
      verified_at: lastVerified,
      verified_by: allVerified ? uniqJoin(active.map((bd) => bd.order.verified_by)) || null : null,
      verification_notes: uniqJoin(pool.map((bd) => bd.order.verification_notes)) || null,
      notes: null,
    },
    totals: {
      planned,
      cut,
      remaining,
      over,
      progress: pctOf(cut, planned),
      panels: panelsTotal,
      panels_done: panelsDone,
      marker_pieces: markerPiecesTotal,
      marcadas: groupMarkers.length || pool.reduce((s, bd) => s + bd.totals.marcadas, 0),
      marcadas_done: groupMarkers.length ? markersDone : pool.reduce((s, bd) => s + bd.totals.marcadas_done, 0),
      efficiency_avg: eff.avg,
      sizes: sizeList.length,
      cut_source: sources.has('markers') ? 'markers' : sources.has('size_progress') ? 'size_progress' : 'order',
    },
    sizes: sizeList,
    markers: markerOut,
    fabrics: [...fabrics.values()],
    // Por tela: las telas de todas las órdenes; cada una cubre el pedido completo.
    byFabric: (() => {
      const opts = [];
      const seenOpt = new Set();
      pool.forEach((bd, k) => {
        const row = memberRows[members.indexOf(bd)];
        orderFabricOptions(row.co || {}).forEach((o) => {
          const cur = opts.find((x) => x.key === o.key);
          if (cur) { if (o.total_length != null) cur.total_length = (cur.total_length || 0) + o.total_length; return; }
          if (!seenOpt.has(o.key)) { seenOpt.add(o.key); opts.push({ ...o }); }
        });
      });
      return fabricBreakdown({
        options: opts,
        members: pool.map((bd) => ({
          id: bd.order.id,
          stage: bd.order.stage,
          pedido: new Map(bd.sizes.map((x) => [x.talla, x.planned])),
          markers: asArray(memberRows[members.indexOf(bd)].co?.markers),
        })),
        physical: groupMarkers,
        physicalDone: (_m, i) => markerOut[i].done,
        copyDone: (c, mb) => markerDone(c || {}, null, mb.stage),
      });
    })(),
    members: members
      .map((bd) => ({
        id: bd.order.id,
        cut_no: bd.order.cut_no,
        work_order_no: bd.order.work_order_no,
        customer_name: bd.order.customer_name,
        customer_po: bd.order.customer_po,
        color: bd.order.color,
        cut_date: bd.order.cut_date,
        status: bd.order.status,
        stage: bd.order.stage,
        priority: bd.order.priority,
        planned: bd.totals.planned,
        cut: bd.totals.cut,
        remaining: bd.totals.remaining,
        over: bd.totals.over,
        progress: bd.totals.progress,
        marcadas: bd.totals.marcadas,
        marcadas_done: bd.totals.marcadas_done,
        marker_pieces: bd.totals.marker_pieces,
        // Reparto por talla: pedido, planeado en marcadas y cortado de esta orden.
        sizes: bd.sizes.map((x) => ({
          talla: x.talla, planned: x.planned, marker_pieces: x.marker_pieces, cut: x.cut, remaining: x.remaining,
        })),
        verified_at: bd.order.verified_at,
        verified_by: bd.order.verified_by,
      }))
      .sort((a, b) => a.id - b.id),
  };
}

function registerCutOrderAnalytics(app, { authenticateToken, pool, setSchema }) {
  app.get('/api/cut-orders/analytics', authenticateToken, async (req, res) => {
    const client = await pool.connect();
    try {
      await setSchema(client);

      if (!ALLOWED_ROLES.includes(req.user?.role)) {
        return res.status(403).json({ success: false, error: 'Access denied' });
      }

      const today = new Date().toISOString().split('T')[0];
      const startDate = req.query.startDate || today;
      const endDate = req.query.endDate || startDate;
      const statusFilter = req.query.status && req.query.status !== 'all' ? req.query.status : null;
      // Etapa is derived in JS, so it filters the rows after the fetch.
      const stageFilter = STAGES.includes(req.query.stage) ? req.query.stage : null;
      const slim = req.query.slim === '1';
      // Búsqueda por número de orden: work_order_no, customer_po (pedido) o el
      // id del corte. Coincidencia parcial y sin distinguir mayúsculas.
      const search = (req.query.q || '').toString().trim().slice(0, 100);
      // Con búsqueda, allDates=1 ignora el rango de fechas para encontrar la
      // orden aunque no se sepa cuándo se cortó.
      const allDates = !!search && req.query.allDates === '1';
      // dateBy=completed: el rango se aplica al día en que se completó cada
      // marcada (marker.completedAt, hora de la planta) y no a cut_date. Así
      // "Hoy" muestra las órdenes con marcadas completadas hoy, aunque la
      // orden se haya planeado otro día.
      const byCompleted = req.query.dateBy === 'completed';
      const fromDay = allDates ? null : startDate;
      const toDay = allDates ? null : endDate;
      const inRange = (day) => !!day && (!fromDay || day >= fromDay) && (!toDay || day <= toDay);
      const grouping = GROUPINGS.includes(req.query.grouping) ? req.query.grouping : 'all';

      const verified = await hasVerifyCols(client);
      const groupsEnabled = await hasGroupCols(client);
      const gCond = groupingCond(grouping, groupsEnabled);

      const params = [];
      const conds = [];
      if (byCompleted) {
        // Prefiltro barato; el rango exacto se revisa en JS sobre cada marcada.
        conds.push(`co.markers::text LIKE '%completedAt%'`);
        if (!statusFilter) conds.push(`co.status <> 'cancelled'`);
      } else if (!allDates) {
        params.push(startDate, endDate);
        conds.push(`co.cut_date BETWEEN $${params.length - 1} AND $${params.length}`);
      }
      if (statusFilter) { params.push(statusFilter); conds.push(`co.status = $${params.length}`); }
      if (search) {
        // Escapa los comodines de LIKE para que "%" o "_" se busquen literalmente.
        params.push(likeParam(search));
        conds.push(searchCond(`$${params.length}`, groupsEnabled));
      }
      if (gCond) conds.push(gCond);
      const where = conds.length ? conds.join(' AND ') : 'TRUE';

      const verifiedSelect = verified
        ? `co.verified_at, co.verified_by,`
        : `NULL::timestamptz AS verified_at, NULL::text AS verified_by,`;
      const groupSelect = groupsEnabled
        ? `co.cut_group_id, cg.group_by, cg.group_key,`
        : `NULL::bigint AS cut_group_id, NULL::text AS group_by, NULL::text AS group_key,`;
      const groupJoin = groupsEnabled ? `LEFT JOIN cut_groups cg ON cg.id = co.cut_group_id` : '';

      const { rows: allRows } = await client.query(`
        SELECT co.id,
               co.work_order_id,
               to_char(co.cut_date, 'YYYY-MM-DD') AS cut_date,
               co.quantity,
               co.amount_cut,
               co.remaining_to_cut,
               co.panels,
               co.total_length,
               co.status,
               ${verifiedSelect}
               ${groupSelect}
               (to_jsonb(co)->>'priority') AS priority,
               co.fabric,
               co.fabric_code,
               COALESCE(co.color, wo.color)      AS color,
               co.sizes,
               co.size_progress,
               co.markers,
               COALESCE(co.style_no, wo.style_code) AS style_no,
               wo.work_order_no,
               wo.customer_name,
               wo.customer_po,
               wo.style_description
          FROM cut_orders co
          JOIN work_orders wo ON wo.id = co.work_order_id
          ${groupJoin}
         WHERE ${where}
         ORDER BY co.cut_date DESC, co.created_at DESC
      `, params);

      // Etapa filter: work out the stage first, then drop what wasn't asked for,
      // so every roll-up below describes exactly the same set of cortes.
      const prepared = allRows.map((row) => {
        const sp = asArray(row.size_progress);
        const markers = asArray(row.markers);
        const planned = num(row.quantity);
        const cut = cutOf(row, sp);
        const remaining = remainingOf(row, sp, cut, planned);
        const status = row.status || 'pending';
        const stage = stageOf({ row, markers, planned, cut, remaining, status });
        // Marcadas completadas dentro del rango (por su completedAt).
        const doneInRange = [];
        markers.forEach((m, i) => {
          if (!m || m.done !== true || !m.completedAt) return;
          const day = localDay(m.completedAt);
          if (inRange(day)) doneInRange.push({ m, i, day });
        });
        return { row, sp, markers, planned, cut, remaining, status, stage, doneInRange };
      });
      let rows = prepared.filter((r) =>
        (!stageFilter || r.stage === stageFilter) && (!byCompleted || r.doneInRange.length > 0)
      );
      if (byCompleted) {
        // Lo más reciente arriba: la orden con la última marcada completada.
        const last = (r) => r.doneInRange.reduce((mx, x) => (String(x.m.completedAt) > mx ? String(x.m.completedAt) : mx), '');
        rows = rows.slice().sort((a, b) => (last(a) < last(b) ? 1 : last(a) > last(b) ? -1 : 0));
      }

      // ---- Roll-ups --------------------------------------------------------
      const summary = {
        total_orders: rows.length,
        total_quantity: 0,
        total_cut: 0,
        total_remaining: 0,
        // Piezas cortadas de MÁS contra el plan (sobrantes de marcada).
        total_over: 0,
        total_length: 0,
        // raw status counters (kept for anything still reading them)
        pending_orders: 0,
        in_progress_orders: 0,
        awaiting_verification_orders: 0,
        completed_orders: 0,
        cancelled_orders: 0,
        // stage counters — these are the ones the board shows
        planning_orders: 0,
        ready_orders: 0,
        cutting_orders: 0,
        verification_orders: 0,
        verified_orders: 0,
        // piezas waiting on a verification sign-off
        verification_quantity: 0,
        total_marcadas: 0,
        completed_marcadas: 0,
        // Promedio de eficiencia de marcada (%) sobre las marcadas con dato.
        avg_efficiency: null,
        tallas: 0,
        fabrics_count: 0,
        verification_enabled: verified,
        // Agrupación: órdenes que se planean/cortan juntas en un GRUPO.
        groups_enabled: groupsEnabled,
        groups_count: 0,
        grouped_orders: 0,
        single_orders: 0,
      };
      const byGroup = new Map(); // cut_group_id -> roll-up del grupo (sólo miembros en la vista)

      const byStatus = Object.fromEntries(STATUSES.map((s) => [s, { status: s, orders: 0, quantity: 0, cut: 0 }]));
      const byStage = Object.fromEntries(STAGES.map((s) => [s, { stage: s, orders: 0, quantity: 0, cut: 0, remaining: 0, over: 0 }]));
      const byTalla = new Map();   // talla -> { talla, planned, cut, remaining, orders }
      const byFabric = new Map();  // name|code -> { fabric, fabric_code, orders, quantity, length }
      const byDay = new Map();     // day -> { day, orders, quantity, cut }
      const tallaSet = new Set();
      const fabricSet = new Set();
      const detail = [];
      // Acumuladores para el promedio global de eficiencia de marcada.
      let effSum = 0;
      let effCount = 0;

      for (const { row, sp, markers, planned, cut, remaining, status, stage, doneInRange } of rows) {
        summary.total_quantity += planned;
        summary.total_cut += cut;
        summary.total_remaining += remaining;
        const over = Math.max(cut - planned, 0);
        summary.total_over += over;
        summary.total_length += num(row.total_length);
        summary[`${status}_orders`] != null && (summary[`${status}_orders`] += 1);
        summary[`${stage}_orders`] != null && (summary[`${stage}_orders`] += 1);
        if (stage === 'verification') summary.verification_quantity += cut;

        // Status roll-up
        if (byStatus[status]) {
          byStatus[status].orders += 1;
          byStatus[status].quantity += planned;
          byStatus[status].cut += cut;
        }

        // Stage roll-up
        if (byStage[stage]) {
          byStage[stage].orders += 1;
          byStage[stage].quantity += planned;
          byStage[stage].cut += cut;
          byStage[stage].remaining += remaining;
          byStage[stage].over += over;
        }

        // Per-talla plan/cut. size_progress is the source of truth when present;
        // otherwise derive the plan from the marcada lines so tallas still show.
        const spByTalla = {};
        for (const r of sp) {
          const t = String(r.talla || '').trim().toUpperCase();
          if (!t) continue;
          spByTalla[t] = r;
        }
        const tallaPlan = new Map(); // talla -> { planned, cut, remaining }
        if (sp.length) {
          for (const r of sp) {
            const t = String(r.talla || '').trim().toUpperCase();
            if (!t) continue;
            const q = num(r.quantity), c = num(r.amountCut);
            const rem = r.remaining != null && r.remaining !== '' ? Math.max(num(r.remaining), 0) : Math.max(q - c, 0);
            const cur = tallaPlan.get(t) || { planned: 0, cut: 0, remaining: 0, over: 0 };
            cur.planned += q; cur.cut += c; cur.remaining += rem; cur.over += Math.max(c - q, 0);
            tallaPlan.set(t, cur);
          }
        } else {
          for (const m of markers) {
            for (const l of asArray(m.lines)) {
              const t = String(l.talla || '').trim().toUpperCase();
              if (!t) continue;
              const cur = tallaPlan.get(t) || { planned: 0, cut: 0, remaining: 0, over: 0 };
              cur.planned += num(l.pieces);
              tallaPlan.set(t, cur);
            }
          }
        }
        const orderTallas = [...tallaPlan.keys()].sort(cmpTalla);
        for (const [t, v] of tallaPlan) {
          tallaSet.add(t);
          const cur = byTalla.get(t) || { talla: t, planned: 0, cut: 0, remaining: 0, over: 0, orders: 0 };
          cur.planned += v.planned; cur.cut += v.cut; cur.remaining += v.remaining;
          cur.over += v.over || 0; cur.orders += 1;
          byTalla.set(t, cur);
        }

        // Marcadas
        const marcadasDone = markers.reduce((s, m) => s + (markerDone(m, spByTalla, stage) ? 1 : 0), 0);
        summary.total_marcadas += markers.length;
        summary.completed_marcadas += marcadasDone;

        // Eficiencia de marcada de esta orden (promedio + rango).
        const eff = markerEfficiencyStats(markers);
        effSum += eff.sum;
        effCount += eff.count;

        // Per-fabric (representative tela name + código). Group by name+código so
        // two códigos of the same tela stay as separate rows.
        const fabricName = (row.fabric || 'Sin tela').toString();
        const fabricCode = (row.fabric_code || '').toString();
        const fabricKey = `${fabricName.toUpperCase()}||${fabricCode.toUpperCase()}`;
        fabricSet.add(fabricKey);
        const f = byFabric.get(fabricKey) || { fabric: fabricName, fabric_code: fabricCode || null, orders: 0, quantity: 0, length: 0 };
        f.orders += 1; f.quantity += planned; f.length += num(row.total_length);
        byFabric.set(fabricKey, f);

        // Per-group: los miembros del grupo que caen en esta vista.
        const gid = row.cut_group_id != null ? Number(row.cut_group_id) : null;
        if (gid != null) {
          summary.grouped_orders += 1;
          const g = byGroup.get(gid) || {
            group_id: gid,
            group_no: groupNo(gid),
            group_by: row.group_by || null,
            group_by_label: GROUP_BY_LABEL[row.group_by] || 'Grupo',
            group_key: row.group_key || null,
            members_in_view: 0,
            members_total: null,
            members: [],
            work_orders: [],
            customers: [],
            styles: [],
            fabrics: [],
            colors: [],
            first_cut_date: null,
            last_completed_day: null,
            priority: 'normal',
            quantity: 0, amount_cut: 0, remaining: 0, over: 0,
            marcadas: 0, marcadas_done: 0, marcadas_done_in_range: 0, pieces_done_in_range: 0,
            _effSum: 0, _effCount: 0, _stages: [],
          };
          g.members_in_view += 1;
          g.members.push({
            id: row.id,
            cut_no: cutNo(row.id),
            work_order_no: row.work_order_no,
            customer_po: row.customer_po,
            color: row.color || null,
            stage,
            quantity: planned,
            amount_cut: cut,
          });
          g.work_orders.push(row.work_order_no);
          g.customers.push(row.customer_name);
          g.styles.push(row.style_no || row.style_description);
          g.fabrics.push([row.fabric_code, row.fabric].filter(Boolean).join(' '));
          g.colors.push(row.color);
          if (row.cut_date && (!g.first_cut_date || row.cut_date < g.first_cut_date)) g.first_cut_date = row.cut_date;
          const lastDone = doneInRange.reduce((mx, x) => (x.day > mx ? x.day : mx), '');
          if (lastDone && (!g.last_completed_day || lastDone > g.last_completed_day)) g.last_completed_day = lastDone;
          if ((PRIORITY_RANK[row.priority] ?? 2) < (PRIORITY_RANK[g.priority] ?? 2)) g.priority = row.priority;
          g.quantity += planned; g.amount_cut += cut; g.remaining += remaining; g.over += over;
          g.marcadas += markers.length;
          g.marcadas_done += marcadasDone;
          g.marcadas_done_in_range += doneInRange.length;
          g.pieces_done_in_range += doneInRange.reduce((s, x) => s + markerPieces(x.m), 0);
          const ge = markerEfficiencyStats(markers);
          g._effSum += ge.sum; g._effCount += ge.count;
          g._stages.push(stage);
          byGroup.set(gid, g);
        } else {
          summary.single_orders += 1;
        }

        // Per-day
        const d = byDay.get(row.cut_date) || { day: row.cut_date, orders: 0, quantity: 0, cut: 0, remaining: 0, over: 0 };
        d.orders += 1; d.quantity += planned; d.cut += cut; d.remaining += remaining; d.over += over;
        byDay.set(row.cut_date, d);

        if (!slim) {
          detail.push({
            id: row.id,
            work_order_no: row.work_order_no,
            customer_name: row.customer_name,
            customer_po: row.customer_po,
            style: row.style_no || row.style_description || null,
            cut_date: row.cut_date,
            fabric: fabricName,
            fabric_code: fabricCode || null,
            color: row.color || null,
            quantity: planned,
            amount_cut: cut,
            remaining,
            over,
            status,
            stage,
            cut_group_id: gid,
            group_no: groupNo(gid),
            group_by: gid != null ? row.group_by || null : null,
            verified_at: row.verified_at || null,
            verified_by: row.verified_by || null,
            panels: row.panels != null ? num(row.panels) : null,
            marcadas: markers.length,
            marcadas_done: marcadasDone,
            efficiency_avg: eff.avg,
            efficiency_min: eff.min,
            efficiency_max: eff.max,
            efficiency_count: eff.count,
            tallas: orderTallas,
            // Marcadas completadas dentro del rango pedido (por completedAt).
            marcadas_done_in_range: doneInRange.length,
            marcadas_pending: Math.max(markers.length - marcadasDone, 0),
            pieces_done_in_range: doneInRange.reduce((s, x) => s + markerPieces(x.m), 0),
            markers_done_in_range: doneInRange.map((x) => x.m.name || `Marcada ${x.i + 1}`),
            efficiency_in_range: markerEfficiencyStats(doneInRange.map((x) => x.m)).avg,
            last_completed_day: doneInRange.reduce((mx, x) => (x.day > mx ? x.day : mx), '') || null,
            progress: planned > 0 ? Math.min(Math.round((cut / planned) * 100), 100) : (cut > 0 ? 100 : 0),
          });
        }
      }

      summary.tallas = tallaSet.size;
      summary.fabrics_count = fabricSet.size;
      // Promedio global de eficiencia de marcada (null si ninguna marcada trae dato).
      summary.avg_efficiency = effCount > 0 ? Math.round((effSum / effCount) * 10) / 10 : null;
      // Piezas cortadas contra lo planeado (avance del corte).
      summary.progress = summary.total_quantity > 0
        ? Math.min(Math.round((summary.total_cut / summary.total_quantity) * 100), 100)
        : 0;
      // Órdenes realmente cerradas: sólo las verificadas.
      summary.verified_progress = summary.total_orders > 0
        ? Math.round((summary.verified_orders / summary.total_orders) * 100)
        : 0;

      // ---- Grupos ----------------------------------------------------------
      // Cuántas órdenes tiene cada grupo en total (aunque algunas caigan fuera
      // del rango), para avisar cuando la vista sólo muestra parte del grupo.
      if (byGroup.size) {
        const { rows: counts } = await client.query(
          `SELECT cut_group_id, COUNT(*)::int AS n
             FROM cut_orders
            WHERE cut_group_id = ANY($1::bigint[])
            GROUP BY cut_group_id`,
          [[...byGroup.keys()]]
        );
        counts.forEach((c) => {
          const g = byGroup.get(Number(c.cut_group_id));
          if (g) g.members_total = c.n;
        });
      }
      const groupList = [...byGroup.values()].map((g) => {
        const { _effSum, _effCount, _stages, work_orders, customers, styles, fabrics, colors, ...rest } = g;
        return {
          ...rest,
          stage: groupStageOf(_stages),
          work_order_no: uniqJoin(work_orders),
          customer_name: uniqJoin(customers),
          style: uniqJoin(styles),
          fabric: uniqJoin(fabrics),
          color: uniqJoin(colors),
          members: rest.members.sort((a, b) => a.id - b.id),
          partial: g.members_total != null && g.members_total > g.members_in_view,
          efficiency_avg: _effCount > 0 ? Math.round((_effSum / _effCount) * 10) / 10 : null,
          marcadas_pending: Math.max(g.marcadas - g.marcadas_done, 0),
          progress: g.quantity > 0 ? Math.min(Math.round((g.amount_cut / g.quantity) * 100), 100) : (g.amount_cut > 0 ? 100 : 0),
        };
      }).sort((a, b) =>
        (byCompleted ? String(b.last_completed_day || '').localeCompare(String(a.last_completed_day || '')) : 0) ||
        (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2) ||
        String(b.first_cut_date || '').localeCompare(String(a.first_cut_date || '')) ||
        b.group_id - a.group_id
      );
      summary.groups_count = groupList.length;

      // ---- Marcadas completadas por día ------------------------------------
      // Independiente de cut_date: una marcada cuenta el día en que el
      // supervisor la completó (marker.completedAt), aunque la orden de corte
      // se haya creado semanas antes. Con dateBy=completed las órdenes de arriba
      // ya son exactamente ésas; si no, es una consulta aparte sin cut_date.
      let doneRows;
      if (byCompleted) {
        doneRows = rows.map((r) => r.row);
      } else {
      const cParams = [];
      const cConds = [`co.status <> 'cancelled'`, `co.markers::text LIKE '%completedAt%'`];
      if (statusFilter) { cParams.push(statusFilter); cConds.push(`co.status = $${cParams.length}`); }
      if (search) {
        cParams.push(likeParam(search));
        cConds.push(searchCond(`$${cParams.length}`, groupsEnabled));
      }
      if (gCond) cConds.push(gCond);
      ({ rows: doneRows } = await client.query(`
        SELECT co.id, co.markers, wo.work_order_no, wo.customer_po, wo.customer_name
          FROM cut_orders co
          JOIN work_orders wo ON wo.id = co.work_order_id
         WHERE ${cConds.join(' AND ')}
      `, cParams));
      }

      const completedByDay = new Map(); // day -> { day, marcadas, pieces, orders: Map }
      for (const row of doneRows) {
        asArray(row.markers).forEach((m, i) => {
          if (!m || m.done !== true || !m.completedAt) return;
          const day = localDay(m.completedAt);
          if (!inRange(day)) return;
          const pieces = markerPieces(m);
          const d = completedByDay.get(day) || { day, marcadas: 0, pieces: 0, orders: new Map() };
          d.marcadas += 1;
          d.pieces += pieces;
          const o = d.orders.get(row.id) || {
            cut_order_id: row.id,
            work_order_no: row.work_order_no,
            customer_po: row.customer_po,
            customer_name: row.customer_name,
            marcadas: 0,
            pieces: 0,
            markers: [],
          };
          o.marcadas += 1;
          o.pieces += pieces;
          o.markers.push(m.name || `Marcada ${i + 1}`);
          d.orders.set(row.id, o);
          completedByDay.set(day, d);
        });
      }
      const byCompletedDay = [...completedByDay.values()]
        .sort((a, b) => (a.day < b.day ? -1 : 1))
        .map((d) => ({
          day: d.day,
          marcadas: d.marcadas,
          pieces: d.pieces,
          orders: [...d.orders.values()].sort((a, b) => b.marcadas - a.marcadas || a.cut_order_id - b.cut_order_id),
        }));
      const completedOrderIds = new Set(byCompletedDay.flatMap((d) => d.orders.map((o) => o.cut_order_id)));
      summary.completed_marcadas_in_range = byCompletedDay.reduce((s, d) => s + d.marcadas, 0);
      summary.completed_pieces_in_range = byCompletedDay.reduce((s, d) => s + d.pieces, 0);
      summary.completed_marcadas_orders = completedOrderIds.size;

      res.json({
        success: true,
        range: { startDate, endDate, allDates, dateBy: byCompleted ? 'completed' : 'cut_date' },
        grouping,
        search: search || null,
        summary,
        byStatus: STATUSES.map((s) => byStatus[s]).filter((r) => r.orders > 0),
        byStage: STAGES.map((s) => byStage[s]).filter((r) => r.orders > 0),
        byTalla: [...byTalla.values()].sort((a, b) => cmpTalla(a.talla, b.talla)),
        byFabric: [...byFabric.values()].sort((a, b) => b.quantity - a.quantity),
        byDay: [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1)),
        byCompletedDay,
        byGroup: groupList,
        detail,
      });
    } catch (err) {
      console.error('❌ Error fetching cut-order analytics:', err.message);
      res.status(500).json({ success: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // ---------------------------------------------------------------------------
  // Desglose para el panel lateral del tablero:
  //   GET /api/cut-orders/analytics/breakdown?id=123     -> un corte
  //   GET /api/cut-orders/analytics/breakdown?group=7    -> un GRUPO de cortes
  //   -> { order, totals, sizes, markers, fabrics, group?, members? }
  //
  // Por talla: planeado, piezas en marcadas, paneles, cortado, restante.
  // Por marcada: paneles, piezas por panel, piezas totales, tallas, si está
  // cerrada y cuándo. Un corte que pertenece a un grupo trae `group` con sus
  // órdenes hermanas; un grupo trae además `members` con el avance de cada una.
  // ---------------------------------------------------------------------------
  app.get('/api/cut-orders/analytics/breakdown', authenticateToken, async (req, res) => {
    const client = await pool.connect();
    try {
      await setSchema(client);

      if (!ALLOWED_ROLES.includes(req.user?.role)) {
        return res.status(403).json({ success: false, error: 'Access denied' });
      }
      const groupsEnabled = await hasGroupCols(client);

      // ---- Un grupo ----------------------------------------------------------
      const groupId = parseInt(req.query.group, 10);
      if (groupId) {
        if (!groupsEnabled) {
          return res.status(400).json({ success: false, error: 'Esta base todavía no tiene agrupación de cortes' });
        }
        const { rows: grows } = await client.query(
          `SELECT id, group_by, group_key, markers, created_by, created_at FROM cut_groups WHERE id = $1`,
          [groupId]
        );
        if (!grows.length) return res.status(404).json({ success: false, error: 'Grupo no encontrado' });
        const { rows: memberRows } = await client.query(
          `${BREAKDOWN_SELECT} WHERE co.cut_group_id = $1 ORDER BY co.id`,
          [groupId]
        );
        if (!memberRows.length) return res.status(404).json({ success: false, error: 'El grupo ya no tiene órdenes' });
        return res.json({ success: true, ...buildGroupBreakdown(grows[0], memberRows) });
      }

      // ---- Un corte ----------------------------------------------------------
      const id = parseInt(req.query.id, 10);
      if (!id) return res.status(400).json({ success: false, error: 'Falta el id del corte o del grupo' });

      const { rows } = await client.query(`${BREAKDOWN_SELECT} WHERE co.id = $1`, [id]);
      if (!rows.length) return res.status(404).json({ success: false, error: 'Corte no encontrado' });

      const bd = buildBreakdown(rows[0]);
      let group = null;
      const gid = bd.order.cut_group_id;
      if (groupsEnabled && gid) {
        const [{ rows: grows }, { rows: sibs }] = await Promise.all([
          client.query(`SELECT id, group_by, group_key FROM cut_groups WHERE id = $1`, [gid]),
          client.query(
            `SELECT co.id, co.status, wo.work_order_no, wo.customer_po
               FROM cut_orders co
               JOIN work_orders wo ON wo.id = co.work_order_id
              WHERE co.cut_group_id = $1
              ORDER BY co.id`,
            [gid]
          ),
        ]);
        const g = grows[0] || { id: gid };
        group = {
          id: Number(g.id),
          group_no: groupNo(g.id),
          group_by: g.group_by || null,
          group_by_label: GROUP_BY_LABEL[g.group_by] || 'Grupo',
          group_key: g.group_key || null,
          members_count: sibs.length,
          members: sibs.map((s) => ({
            id: Number(s.id),
            cut_no: cutNo(s.id),
            work_order_no: s.work_order_no,
            customer_po: s.customer_po,
            status: s.status,
            current: Number(s.id) === Number(bd.order.id),
          })),
        };
      }
      res.json({ success: true, ...bd, group });
    } catch (err) {
      console.error('❌ Error fetching cut-order breakdown:', err.message);
      res.status(500).json({ success: false, error: err.message });
    } finally {
      client.release();
    }
  });
}

module.exports = registerCutOrderAnalytics;