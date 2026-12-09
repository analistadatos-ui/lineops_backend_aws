// fabric-warehouse.js
// ---------------------------------------------------------------------------
// Almacén de Tela (Fabric warehouse) module.
//
// Same shape as finished-warehouse.js:
//   const registerFabricWarehouse = require("./fabric-warehouse");
//   registerFabricWarehouse(app, { authenticateToken, pool, setSchema });
//   await registerFabricWarehouse.initSchema({ pool, setSchema });   // in runMigrations
//
// Roll life cycle (fabric_rolls.status):
//   requested     → pulled from Skytex and requested by Skyrina
//   assigned      → container chosen (F01, parked on spot A01), waiting for the truck
//   arrived       → Recepción step 1: scanned at the dock, not in a container yet
//   temporary     → Recepción step 3: no container had room; parked in a temporary
//                   place with a written reason, until it is put in a container
//   in_stock      → stored in its container (Recepción step 2, or the old one-step scan)
//   at_inspection → sent to the fabric inspection team
//   returned      → returned to the supplier
//   cancelled     → request cancelled before arrival
//
// Every change writes one row in fabric_roll_movements; the inbound and outbound
// reports are read from there.
//
// Return from inspection (Inspección › Recibir, PDA):
//   scan the roll → type its balance (yardas / metros) and the result →
//   scan the container and the spot → save. The roll goes back to in_stock with
//   the measured balance; the values before are kept in fabric_rolls.orig_yards /
//   orig_meters and every return is logged in fabric_inspection_returns.
//
// Inventory audit (Inventario › Auditoría, PDA): scan a container, then every
// roll physically in it (the list of expected rolls is not shown, only how many). On
// «Terminar» the scan is compared with the system: found / missing (expected,
// not scanned) / extra (scanned, system has it elsewhere) / unknown label.
// Accuracy = found ÷ (found + missing + extra + unknown).
//
// Control interno (role control_internal, page /control-internal): uses the same
// audit engine. Every audit has a kind:
//   almacen     → done by the warehouse team (Inventario › Auditoría)
//   recurrente  → the daily task of control interno: CI_TASK_BOXES containers
//                 (default 7) picked at random, spread over the divisions, to audit
//                 within CI_TASK_MINUTES (default 35) from «Iniciar». The list is
//                 shown only after «Iniciar». After the time is up no more scans
//                 are accepted; open audits of the task are cancelled and the
//                 containers not finished count as «no auditado».
//   espontanea  → any extra audit control interno decides to do.
// CI_TIMEZONE (default America/Mexico_City) decides when «today» starts.
// Names: every daily task gets a code AR-00001, AR-00002… (its container audits carry the
// same code); every spontaneous audit gets its own code AE-00001, AE-00002…
//
// Skytex connection (.env):
//   SKYTEX_API_URL      full URL of the endpoint that returns the rolls JSON
//   SKYTEX_API_TOKEN    optional, sent as "Authorization: Bearer <token>"
//   SKYTEX_API_KEY      optional, sent in the header SKYTEX_API_KEY_HEADER (default x-api-key)
//   SKYTEX_PO_PARAM     optional, query param Skytex uses for the PO (default "po")
//
// Push from Skytex (they call us on every transfer to Skyrina):
//   POST https://d23mudpmb3ck8v.cloudfront.net/api/fabric-warehouse/skytex/transfers
//   (CloudFront → API Gateway → Lambda: max ~5 MB per request — Lambda limit)
//   FABRIC_SKYTEX_WEBHOOK_KEY   the key Skytex sends as "X-Api-Key: <key>"
//                               (or "Authorization: Bearer <key>"). Without it
//                               the endpoint answers 503 (not configured).
//   FABRIC_ORIGIN_VERIFY        optional: secret that CloudFront adds as the
//                               custom origin header "X-Origin-Verify". When set,
//                               calls that skip CloudFront (straight to the
//                               API Gateway URL) are rejected with 403.
//   FABRIC_SKYTEX_ALLOWED_IPS   optional: comma-separated IPs Skytex calls from.
//                               Read from "CloudFront-Viewer-Address", which
//                               CloudFront sets itself (the caller cannot fake it);
//                               the distribution must forward that header to the
//                               origin. Other IPs get 403.
//   FABRIC_SKYTEX_SIGNING_SECRET  optional: shared secret for signed pushes. Skytex sends
//                               X-Skytex-Timestamp: <unix seconds>
//                               X-Skytex-Signature: sha256=<hex HMAC-SHA256(secret,
//                                                   "<timestamp>.<raw body>")>
//                               Requests older than 5 minutes are rejected (replay).
//                               server.js must keep the raw body (req.rawBody).
//   FABRIC_SKYTEX_REQUIRE_SIGNATURE  "true" = unsigned pushes are rejected and the
//                               API key alone is no longer accepted. Leave unset
//                               while Skytex migrates (then a signature, if sent,
//                               must be valid, otherwise the API key is checked).
//   FABRIC_AGING_DAYS   optional, days in stock before a roll is flagged (default 30)
// Until the API is live, the screen also accepts the test JSON pasted or uploaded
// (POST /api/fabric-warehouse/skytex/preview) and runs it through the same mapper.
// ---------------------------------------------------------------------------

const crypto = require("crypto");
const AGING_DAYS = Number(process.env.FABRIC_AGING_DAYS) || 30;

// The fixed set of containers that exist in the yard: F01…F80.
// .env: FABRIC_BOX_PREFIX (default "F"), FABRIC_BOX_COUNT (default 80).
// They are created on startup; no other container code can be placed or hold rolls.
const BOX_PREFIX = String(process.env.FABRIC_BOX_PREFIX || "F").trim().toUpperCase() || "F";
const BOX_COUNT = Math.max(1, Math.min(999, parseInt(process.env.FABRIC_BOX_COUNT, 10) || 80));
const BOX_CODES = Array.from({ length: BOX_COUNT }, (_, i) => `${BOX_PREFIX}${String(i + 1).padStart(BOX_COUNT > 99 ? 3 : 2, "0")}`);
const BOX_CATALOG = { prefix: BOX_PREFIX, count: BOX_COUNT, first: BOX_CODES[0], last: BOX_CODES[BOX_CODES.length - 1] };

// Spots per division: A01…A14, B01…B14 … (.env FABRIC_SPOTS_PER_DIVISION, default 14).
// Used as the default for new divisions and for «Lugares por división».
const SPOTS_PER_DIVISION = Math.max(1, Math.min(99, parseInt(process.env.FABRIC_SPOTS_PER_DIVISION, 10) || 14));

// Skytex sends the TRANSFER date in arrival_date. A roll counts as overdue when
// it has not arrived arrival_date + FABRIC_TRANSIT_DAYS days later (default 0:
// arrival_date is the expected arrival). Set it to the usual transit time.
const TRANSIT_DAYS = Math.max(0, Math.min(90, parseInt(process.env.FABRIC_TRANSIT_DAYS, 10) || 0));

// Maximum rolls one container holds — the same for every container
// (.env FABRIC_BOX_CAPACITY, default 50). Applied to all containers on startup.
const BOX_CAPACITY = Math.max(1, Math.min(1000, parseInt(process.env.FABRIC_BOX_CAPACITY, 10) || 50));

// ---------------------------------------------------------------------------
// Field mapping: the fields agreed with Skytex (23 + Weight Unit + Gramaje). Each field accepts its Excel
// header, its snake_case key and a few likely aliases (English/Spanish), compared
// after removing accents, spaces and punctuation. Unknown keys are ignored but
// the full original object is kept in fabric_rolls.raw.
// ---------------------------------------------------------------------------
const FIELDS = [
  { key: "po_number", label: "Purchase order number", aliases: ["po", "ponumber", "pono", "purchaseorder", "purchaseorderno", "ordendecompra", "oc"] },
  { key: "supplier", label: "Supplier", aliases: ["proveedor", "suppliername", "vendor"] },
  { key: "supplier_code", label: "Supplier Code", aliases: ["codigoproveedor", "vendorcode"] },
  { key: "roll_no", label: "Rollo de tela", aliases: ["roll", "rollno", "rollnumber", "rollo", "rollid", "numerorollo", "norollo", "rollodetela"] },
  { key: "yards", label: "Yardas", aliases: ["yards", "yds", "yd", "yardage"], type: "number" },
  { key: "meters", label: "Metros", aliases: ["meters", "metres", "mts", "mt"], type: "number" },
  { key: "color", label: "Color", aliases: ["colour", "colorname"] },
  { key: "lot", label: "Lote", aliases: ["lot", "lotno", "batch", "dyelot"] },
  { key: "width", label: "Width", aliases: ["ancho"] },
  { key: "width_unit", label: "Width Unit", aliases: ["unidadancho", "widthuom"] },
  { key: "weight", label: "Weight", aliases: ["peso", "rollweight", "pesorollo"] },
  { key: "weight_unit", label: "Weight Unit", aliases: ["unidadpeso", "pesounidad", "weightuom", "uompeso"] },
  { key: "weight_gsm", label: "Gramaje (g/m²)", aliases: ["gsm", "gramaje", "gramajegm2", "grammage", "gm2", "grm2", "gramsm2"] },
  { key: "composition", label: "Composition", aliases: ["composicion", "content"] },
  { key: "month_buy", label: "Month Buy", aliases: ["mescompra", "buymonth"] },
  { key: "fabric_item_number", label: "Fabric item number", aliases: ["itemnumber", "fabricitem", "fabriccode", "articulo"] },
  { key: "fabric_name", label: "Fabric name", aliases: ["nombretela", "tela", "description"] },
  { key: "fabric_type", label: "Tipo de tela", aliases: ["typedetela", "fabrictype", "tipo"] },
  { key: "customer", label: "Cliente", aliases: ["client"] },
  // Skytex sends the transfer date here; Skyrina treats it as the delivery date (fecha de entrega).
  { key: "arrival_date", label: "Fecha de llegada", aliases: ["arrivaldate", "fechallegada", "eta", "fechadeentrega", "fechaentrega", "deliverydate", "transferdate", "fechadetransferencia"], type: "date" },
  { key: "size", label: "Size", aliases: ["talla"] },
  { key: "item_sku_code", label: "Item SKU code", aliases: ["sku", "skucode", "itemsku"] },
  { key: "purchase_term", label: "Término de compra", aliases: ["purchaseterm", "incoterm", "terms"] },
  { key: "import_ref", label: "Importación", aliases: ["import", "pedimento"] },
  { key: "remarks", label: "Remarks", aliases: ["observaciones", "comentarios", "notes", "comments"] },
];
const FIELD_KEYS = FIELDS.map((f) => f.key);

const normKey = (s) =>
  String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");

const ALIAS = new Map();
for (const f of FIELDS) {
  for (const a of [f.key, f.label, ...f.aliases]) {
    const k = normKey(a);
    if (k && !ALIAS.has(k)) ALIAS.set(k, f);
  }
}

const str = (v) => {
  if (v == null) return null;
  const t = String(v).trim();
  return t.length ? t : null;
};
const numOrNull = (v) => {
  if (v == null || v === "") return null;
  const n = Number(String(v).replace(/,/g, "").replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : null;
};
// Accepts YYYY-MM-DD, DD/MM/YYYY (Mexico), ISO timestamps and Excel serial days.
const dateOrNull = (v) => {
  if (v == null || v === "") return null;
  if (typeof v === "number" && v > 20000 && v < 80000) {
    const d = new Date(Date.UTC(1899, 11, 30) + v * 86400000);
    return d.toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};

function normalizeRoll(obj) {
  const out = {};
  for (const k of FIELD_KEYS) out[k] = null;
  if (!obj || typeof obj !== "object") return out;
  for (const [k, v] of Object.entries(obj)) {
    const f = ALIAS.get(normKey(k));
    if (!f || out[f.key] != null) continue;
    if (v != null && typeof v === "object") continue;
    out[f.key] = f.type === "number" ? numOrNull(v) : f.type === "date" ? dateOrNull(v) : str(v);
  }
  return out;
}

// Dedup key for a roll: supplier code + roll number.
const rollKeyOf = (r) => `${String(r.supplier_code || r.supplier || "").trim().toUpperCase()}|${String(r.roll_no || "").trim().toUpperCase()}`;

// ---------------------------------------------------------------------------
// Upload of the roll list in an Excel / CSV file (Recepción › Escanear rollos).
// The screen reads the file and sends its cells as rows of values; the header
// row is found here (any of the first 20 rows) and matched with the same
// aliases as the Skytex JSON. Every IMPORT_COLUMNS column must be present —
// the fields of the roll detail plus the roll number. Yardas / Metros and any
// other agreed field are read when present.
// ---------------------------------------------------------------------------
const IMPORT_COLUMNS = [
  ["roll_no", "Rollo de tela"],
  ["fabric_name", "Fabric name"], ["color", "Color"],
  ["lot", "Lote"], ["po_number", "Purchase order number"],
  ["supplier", "Supplier"], ["customer", "Cliente"],
  ["supplier_code", "Supplier Code"], ["width", "Width"],
  ["width_unit", "Width Unit"], ["weight", "Weight"],
  ["weight_unit", "Weight Unit"], ["weight_gsm", "Gramaje (g/m²)"],
  ["composition", "Composition"], ["month_buy", "Month Buy"],
  ["fabric_item_number", "Fabric item number"], ["fabric_type", "Tipo de tela"],
  ["arrival_date", "Fecha de entrega"], ["size", "Size"],
  ["item_sku_code", "Item SKU code"], ["purchase_term", "Término de compra"],
  ["import_ref", "Importación"], ["remarks", "Remarks"],
].map(([key, label]) => ({ key, label }));
const IMPORT_MAX_ROWS = 3000;

// Packing lists that come in a supplier's own layout instead of our columns.
// When the header row has every `detect` column the file is read with this
// format's map (column header → roll field); the other roll fields stay empty.
//   Reporte de calidad (Skytex: Folio / Fol Ped / Elemento …):
//     Fol Ped → PO · SKU → código de tela · Elemento → rollo · Lote → lote
//     CM → ancho (cm) · GSM → gramaje · Kgs → peso (KG) · Tela → nombre
//     Variante → color · Mts → metros (yardas = metros / 0.9144)
const LIST_FORMATS = [
  {
    key: "reporte_calidad",
    label: "Reporte de calidad (Fol Ped · Elemento)",
    detect: ["Fol Ped", "Elemento", "SKU", "Tela", "Variante"],
    columns: {
      po_number: "Fol Ped",
      fabric_item_number: "SKU",
      roll_no: "Elemento",
      lot: "Lote",
      width: "CM",
      weight_gsm: "GSM",
      weight: "Kgs",
      fabric_name: "Tela",
      color: "Variante",
      meters: "Mts",
    },
    required: ["Fol Ped", "SKU", "Elemento", "Lote", "CM", "GSM", "Kgs", "Tela", "Variante"],
    fixed: { width_unit: "cm", weight_unit: "KG" },
    metersToYards: true,
  },
  // Packing list of Sabrina Fashion (hoja «Roll no. list»). Two header rows:
  //   Description | LOT NO. | R/NO. | ROLLS | QTY   | Net Wt. | Gross Wt.
  //   PO NO. | ITEM NO: | COLOR |       |       | METER |
  // Rolls come in groups: the first roll of a group carries PO, item, color and
  // lot; the next rolls leave them empty (they repeat the group's). The lines
  // above a group describe it: composition and «WIDTH: 152 CM».
  //   PO NO. → PO · ITEM NO → código de tela · COLOR → color · LOT NO. → lote
  //   R/NO. → rollo · QTY (METER) → metros (+ yardas) · Net Wt. → peso (KG)
  //   descripción → composición · WIDTH → ancho (cm) · nombre de tela → LEGACY
  {
    key: "sabrina_pl",
    label: "Packing list Sabrina (Roll no. list)",
    headerRows: 2,
    detect: ["R/NO.", "LOT NO.", "PO NO.", "ITEM NO:", "COLOR", "Net Wt."],
    columns: {
      po_number: "PO NO.",
      fabric_item_number: "ITEM NO:",
      color: "COLOR",
      lot: "LOT NO.",
      roll_no: "R/NO.",
      meters: ["QTY", "METER"],
      weight: "Net Wt.",
    },
    required: ["PO NO.", "ITEM NO:", "COLOR", "LOT NO.", "R/NO.", "QTY", "Net Wt."],
    carry: ["po_number", "fabric_item_number", "color", "lot"],
    groupBy: ["po_number", "fabric_item_number"],
    descriptionColumn: "fabric_item_number",
    // Sabrina only sells us one fabric, so its name is always LEGACY.
    fixed: { weight_unit: "KG", fabric_name: "LEGACY" },
    metersToYards: true,
  },
];
const FIELD_BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));

// The same row as normalizeRoll would give, but from a format's own columns.
function rollFromFormat(fmt, col, cells) {
  const out = {};
  for (const k of FIELD_KEYS) out[k] = null;
  for (const [key, idx] of Object.entries(col)) {
    const f = FIELD_BY_KEY.get(key);
    const v = cells[idx];
    if (v != null && typeof v === "object") continue;
    out[key] = f?.type === "number" ? numOrNull(v) : f?.type === "date" ? dateOrNull(v) : str(v);
  }
  if (out.roll_no != null || Object.values(out).some((v) => v != null)) {
    for (const [k, v] of Object.entries(fmt.fixed || {})) if (out[k] == null) out[k] = v;
  }
  if (fmt.metersToYards && out.yards == null && out.meters != null) out.yards = Math.round((out.meters / 0.9144) * 100) / 100;
  return out;
}

// Rows of a grouped list (fmt.carry): a roll row has a roll number; the group's
// values (PO, item, color, lot) are repeated down until the next group, and the
// text lines above a group become its composition / width.
// → [{ i, r }] in sheet order (i = index in rows)
function readGroupedRows(fmt, rows, start, col) {
  const out = [];
  const descIdx = col[fmt.descriptionColumn];
  let carried = {};
  let pending = [];   // text lines since the last roll
  let groupDesc = { composition: null, width: null };
  for (let i = start; i < rows.length; i++) {
    const cells = rows[i];
    if (!cells.some(filled)) continue;
    const first = String(cells.find(filled) ?? "").trim();
    const r = rollFromFormat(fmt, col, cells);
    // Totals, «SAY TOTAL …» and repeated headers end the group.
    if (/^(total|say total|marks)/i.test(first) || normKey(r.roll_no) === normKey(fmt.columns.roll_no)) {
      carried = {}; pending = []; continue;
    }
    // A new PO or item starts a group; a new color or lot alone only changes that value.
    const startsGroup = (fmt.groupBy || fmt.carry).some((k) => r[k] != null);
    if (!r.roll_no) {
      // Description lines sit in the item column, above the group.
      const text = descIdx != null ? str(cells[descIdx]) : null;
      if (text && !/^#/.test(text)) pending.push(text);
      continue;
    }
    if (startsGroup) {
      carried = {};
      const width = pending.map((t) => /width\s*:?\s*([\d.,]+)\s*(cm|mm|in|inch|\")?/i.exec(t)).find(Boolean);
      const comp = pending.filter((t) => !/^(width|weight|hs code)\b/i.test(t.trim()));
      groupDesc = {
        composition: comp.length ? comp.join(" ").replace(/\s+/g, " ").trim() : null,
        width: width ? width[1] : null,
        width_unit: width ? (width[2] || "cm").toLowerCase().replace('"', "in") : null,
      };
      pending = [];
    }
    for (const k of fmt.carry) {
      if (r[k] != null) carried[k] = r[k];
      else r[k] = carried[k] ?? null;
    }
    if (r.composition == null) r.composition = groupDesc.composition;
    if (r.width == null && groupDesc.width) { r.width = groupDesc.width; r.width_unit = r.width_unit || groupDesc.width_unit; }
    out.push({ i, r });
  }
  return out;
}
// Column sizes of fabric_rolls: longer text is cut so one cell can't fail the whole file.
const IMPORT_MAX_LEN = {
  po_number: 80, supplier: 150, supplier_code: 60, color: 80, lot: 80, width: 40, width_unit: 20,
  weight: 40, weight_unit: 20, weight_gsm: 40, month_buy: 40, fabric_item_number: 80, fabric_name: 200,
  fabric_type: 80, customer: 150, size: 40, item_sku_code: 120, purchase_term: 80, import_ref: 120,
};
const SCI_NUMBER = /^\d+(?:\.\d+)?E\+?\d+$/i;
const filled = (c) => c != null && String(c).trim() !== "";

// → { items, errors, duplicates, headerRow, extraColumns } | { status, error, extra }
function readImportSheet(matrix, firstRow = 1) {
  const rows = Array.isArray(matrix) ? matrix.map((r) => (Array.isArray(r) ? r : [])) : [];
  if (!rows.some((r) => r.some(filled))) return { status: 400, error: "El archivo está vacío." };

  // A supplier layout (LIST_FORMATS) is recognised by its own header row.
  let fmt = null;
  let head = -1;
  const namesAt = (i, n) => new Set(rows.slice(i, i + n).flatMap((r) => r.map((c) => normKey(c))).filter(Boolean));
  for (let i = 0; i < Math.min(rows.length, 20) && !fmt; i++) {
    const hit = LIST_FORMATS.find((f) => f.detect.every((d) => namesAt(i, f.headerRows || 1).has(normKey(d))));
    if (hit) { fmt = hit; head = i; }
  }
  const headRows = fmt?.headerRows || 1;

  // Header row: among the first 20 rows, the one that names the most fields.
  let best = 0;
  if (!fmt) {
    for (let i = 0; i < Math.min(rows.length, 20); i++) {
      const n = new Set(rows[i].map((c) => ALIAS.get(normKey(c))?.key).filter(Boolean)).size;
      if (n > best) { best = n; head = i; }
    }
  }
  if (!fmt && best < 2) {
    const firstFilled = rows.find((r) => r.some(filled)) || [];
    return {
      status: 422,
      error: "No se encontró la fila de encabezados. La primera fila del archivo debe tener los nombres de las columnas.",
      extra: { code: "missing_columns", missing: IMPORT_COLUMNS.map((f) => f.label), found: firstFilled.filter(filled).map(String), headerRow: null },
    };
  }

  // With two header rows, a column's name is both cells joined («QTY METER»).
  const width = Math.max(...rows.slice(head, head + headRows).map((r) => r.length));
  const header = Array.from({ length: width }, (_, c) => rows.slice(head, head + headRows)
    .map((r) => (r[c] == null ? "" : String(r[c]).trim())).filter(Boolean).join(" "));
  const col = {};
  let missing;
  if (fmt) {
    const at = new Map();
    for (let r = head; r < head + headRows; r++) {
      (rows[r] || []).forEach((h, i) => { const k = normKey(h); if (k && !at.has(k)) at.set(k, i); });
    }
    for (const [key, names] of Object.entries(fmt.columns)) {
      const hit = [].concat(names).find((n) => at.has(normKey(n)));
      if (hit) col[key] = at.get(normKey(hit));
    }
    missing = fmt.required.filter((name) => !at.has(normKey(name)));
  } else {
    header.forEach((h, i) => {
      const f = h && ALIAS.get(normKey(h));
      if (f && col[f.key] == null) col[f.key] = i;
    });
    missing = IMPORT_COLUMNS.filter((f) => col[f.key] == null).map((f) => f.label);
  }
  const headerRow = firstRow + head + headRows - 1;
  if (missing.length) {
    return {
      status: 422,
      error: `Faltan ${missing.length} columna(s) en el archivo: ${missing.join(", ")}.`,
      extra: { code: "missing_columns", missing, found: header.filter(Boolean), headerRow },
    };
  }

  const items = [];
  const errors = [];
  const duplicates = [];
  const seen = new Map();
  const start = head + headRows;
  const candidates = fmt?.carry
    ? readGroupedRows(fmt, rows, start, col)
    : rows.map((cells, i) => ({ i, cells })).slice(start).filter((x) => x.cells.some(filled)).map(({ i, cells }) => {
        const obj = {};
        for (const [k, idx] of Object.entries(col)) obj[k] = cells[idx];
        return { i, r: fmt ? rollFromFormat(fmt, col, cells) : normalizeRoll(obj) };
      });
  for (const { i, r } of candidates) {
    const cells = rows[i];
    const rowNo = firstRow + i;
    const raw = {};
    header.forEach((h, idx) => { if (h && filled(cells[idx])) raw[h] = cells[idx]; });
    if (!r.roll_no) { errors.push({ row: rowNo, error: "Sin número de rollo" }); continue; }
    if (SCI_NUMBER.test(r.roll_no)) {
      errors.push({ row: rowNo, roll_no: r.roll_no, error: "El número de rollo quedó en notación científica. Dé formato de texto a la columna en Excel y guarde de nuevo." });
      continue;
    }
    if (r.roll_no.length > 80) { errors.push({ row: rowNo, roll_no: r.roll_no.slice(0, 30), error: "Número de rollo de más de 80 caracteres" }); continue; }
    for (const [k, max] of Object.entries(IMPORT_MAX_LEN)) if (r[k] && r[k].length > max) r[k] = r[k].slice(0, max);
    const key = rollKeyOf(r);
    if (seen.has(key)) { duplicates.push({ row: rowNo, roll_no: r.roll_no, first: seen.get(key) }); continue; }
    seen.set(key, rowNo);
    items.push({ row: rowNo, r, raw, key });
  }
  if (items.length > IMPORT_MAX_ROWS) {
    return { status: 400, error: `Máximo ${IMPORT_MAX_ROWS} rollos por archivo; este tiene ${items.length}. Divídalo en varios archivos.` };
  }
  if (!items.length) {
    return {
      status: 422,
      error: errors.length ? `Ningún renglón tiene un número de rollo válido (${errors.length} con error).` : "No hay rollos debajo de los encabezados.",
      extra: { code: "no_rolls", errors: errors.slice(0, 100), headerRow },
    };
  }
  const used = new Set(Object.values(col));
  const extraColumns = fmt
    ? header.filter((h, i) => h && !used.has(i))
    : header.filter((h) => h && !ALIAS.has(normKey(h)));
  return { items, errors, duplicates, headerRow, extraColumns, format: fmt ? { key: fmt.key, label: fmt.label } : null };
}

// Find the first array of objects inside whatever Skytex returns.
function extractArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  for (const k of ["data", "rolls", "items", "results", "records", "rows", "value"]) {
    if (Array.isArray(payload[k])) return payload[k];
    if (payload[k] && typeof payload[k] === "object") {
      const inner = extractArray(payload[k]);
      if (inner.length) return inner;
    }
  }
  for (const v of Object.values(payload)) if (Array.isArray(v) && v.length && typeof v[0] === "object") return v;
  return [];
}

async function fetchSkytex(po) {
  const base = process.env.SKYTEX_API_URL;
  if (!base) {
    const e = new Error("La conexión con Skytex no está configurada (SKYTEX_API_URL). Mientras tanto, cargue el JSON de prueba.");
    e.status = 503;
    throw e;
  }
  const url = new URL(base);
  if (po) url.searchParams.set(process.env.SKYTEX_PO_PARAM || "po", po);
  const headers = { Accept: "application/json" };
  if (process.env.SKYTEX_API_TOKEN) headers.Authorization = `Bearer ${process.env.SKYTEX_API_TOKEN}`;
  if (process.env.SKYTEX_API_KEY) headers[process.env.SKYTEX_API_KEY_HEADER || "x-api-key"] = process.env.SKYTEX_API_KEY;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(url, { headers, signal: ctrl.signal });
    const text = await r.text();
    if (!r.ok) {
      const e = new Error(`Skytex respondió ${r.status}: ${text.slice(0, 200)}`);
      e.status = 502;
      throw e;
    }
    try { return JSON.parse(text); } catch {
      const e = new Error("Skytex no devolvió un JSON válido.");
      e.status = 502;
      throw e;
    }
  } catch (err) {
    if (err.name === "AbortError") {
      const e = new Error("Skytex no respondió en 20 segundos.");
      e.status = 504;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Text from the roll's QR: JSON, "key:value|key:value", "a|b|c" or the plain roll number.
// What PDA scanners add around a Code 128 label (Skytex rolls: 21521211082608):
//   • control characters: Enter/Tab suffix, GS (FNC1 in GS1-128)
//   • AIM symbology identifier when enabled: "]C0", "]C1" (Code 128), "]Q1" (QR)…
//   • a symbology name some PDA apps prepend: "C128", "CODE128"
// cleanScan() removes them so the same roll is found however the scanner is set up.
function cleanScan(raw) {
  let t = String(raw ?? "").replace(/[\u0000-\u001F\u007F]/g, "").trim();
  t = t.replace(/^\][A-Za-z][0-9A-Za-z]/, "");
  // only before a roll number or a spot/container label, never inside other text
  const m = /^(?:C128|CODE[\s_-]?128)[\s:_-]*(\d{6,}|[A-Z]{1,4}[\s-]?\d{1,4})$/i.exec(t);
  if (m) t = m[1];
  return t.trim();
}

// Spot / container labels can be printed in many ways. This returns the
// candidate codes found in what the PDA read, in the order to try them:
//   "A01", "a-01", "LUGAR: A01", "Contenedor F01", "CONT-F01"
//   "https://…/ubicaciones/A01", "https://…?code=F01"
//   {"lugar":"A01","contenedor":"F01"}   (JSON: both are returned)
//   "A01|F01"                             (both are returned)
// expect "box" puts container-looking codes first; otherwise spots first.
const LABEL_WORDS = /^(?:LUGAR|UBICACION|UBICACIÓN|UBIC|LOCATION|LOC|POSICION|POSICIÓN|POS|SPOT|CONTENEDOR|CONTAINER|CONT|BOX|CAJA)\b[\s:#=._-]*/i;
const BOX_KEYS = ["contenedor", "container", "box", "caja", "cont"];
const SPOT_KEYS = ["lugar", "ubicacion", "location", "loc", "spot", "posicion", "pos"];
function labelCandidates(raw, expect) {
  let t = cleanScan(raw);
  if (!t) return [];
  const out = [];
  const push = (v, kind = null) => {
    const x = String(v ?? "").trim().replace(LABEL_WORDS, "").trim();
    if (x && x.length <= 40 && !out.some((o) => o.code === x)) out.push({ code: x, kind });
  };
  if (t.startsWith("{")) {
    try {
      const j = JSON.parse(t);
      const lower = Object.fromEntries(Object.entries(j || {}).map(([k, v]) => [k.toLowerCase(), v]));
      for (const k of BOX_KEYS) if (typeof lower[k] === "string" || typeof lower[k] === "number") push(lower[k], "box");
      for (const k of SPOT_KEYS) if (typeof lower[k] === "string" || typeof lower[k] === "number") push(lower[k], "spot");
      for (const k of ["code", "codigo", "id", "label", "qr"]) if (typeof lower[k] === "string") push(lower[k]);
    } catch { /* not JSON */ }
  } else if (/^https?:\/\//i.test(t)) {
    try {
      const u = new URL(t);
      for (const k of ["code", "codigo", "c", "box", "contenedor", "lugar", "location", "id"]) {
        const v = u.searchParams.get(k);
        if (v) push(v, BOX_KEYS.includes(k) ? "box" : SPOT_KEYS.includes(k) ? "spot" : null);
      }
      const seg = u.pathname.split("/").filter(Boolean).pop();
      if (seg) push(decodeURIComponent(seg));
    } catch { /* bad URL */ }
  } else if (t.includes("|")) {
    const parts = t.split("|").map((x) => x.trim()).filter(Boolean);
    if (parts.length <= 3 && parts.every((x) => x.replace(LABEL_WORDS, "").length <= 12)) parts.forEach((x) => push(x));
  } else {
    push(t);
  }
  const looksBox = (c) => c.kind === "box" || (c.kind == null && new RegExp(`^${BOX_PREFIX}[\\s-]*\\d{1,3}$`, "i").test(c.code));
  out.sort((a, b) => (expect === "box" ? looksBox(b) - looksBox(a) : looksBox(a) - looksBox(b)));
  return out;
}

function parseRollScan(raw) {
  const text = cleanScan(raw);
  if (!text) return null;
  if (text.startsWith("{")) {
    try {
      const n = normalizeRoll(JSON.parse(text));
      if (n.roll_no) return { roll_no: n.roll_no, supplier_code: n.supplier_code, raw: text };
    } catch { /* not JSON */ }
  }
  if (text.includes(":") && text.includes("|")) {
    const obj = {};
    for (const part of text.split("|")) {
      const i = part.indexOf(":");
      if (i > 0) obj[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    const n = normalizeRoll(obj);
    if (n.roll_no) return { roll_no: n.roll_no, supplier_code: n.supplier_code, raw: text };
  }
  return { roll_no: text, supplier_code: null, raw: text };
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------
async function initSchema({ pool, setSchema }) {
  const client = await pool.connect();
  try {
    await setSchema(client);

    await client.query(`
      CREATE TABLE IF NOT EXISTS fabric_containers(
        id BIGSERIAL PRIMARY KEY,
        code VARCHAR(40) UNIQUE NOT NULL,
        name VARCHAR(120),
        notes TEXT,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS fabric_locations(
        id BIGSERIAL PRIMARY KEY,
        container_id BIGINT NOT NULL REFERENCES fabric_containers(id) ON DELETE CASCADE,
        code VARCHAR(40) NOT NULL,
        capacity INT,
        sort_order INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (container_id, code)
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS fabric_rolls(
        id BIGSERIAL PRIMARY KEY,
        skytex_key VARCHAR(200) UNIQUE NOT NULL,
        po_number VARCHAR(80),
        supplier VARCHAR(150),
        supplier_code VARCHAR(60),
        roll_no VARCHAR(80) NOT NULL,
        yards NUMERIC(12,2),
        meters NUMERIC(12,2),
        color VARCHAR(80),
        lot VARCHAR(80),
        width VARCHAR(40),
        width_unit VARCHAR(20),
        weight VARCHAR(40),
        weight_unit VARCHAR(20),
        weight_gsm VARCHAR(40),
        composition TEXT,
        month_buy VARCHAR(40),
        fabric_item_number VARCHAR(80),
        fabric_name VARCHAR(200),
        fabric_type VARCHAR(80),
        customer VARCHAR(150),
        arrival_date DATE,
        size VARCHAR(40),
        item_sku_code VARCHAR(120),
        purchase_term VARCHAR(80),
        import_ref VARCHAR(120),
        remarks TEXT,
        raw JSONB,
        status VARCHAR(20) NOT NULL DEFAULT 'requested',
        container_id BIGINT REFERENCES fabric_containers(id) ON DELETE SET NULL,
        location_id BIGINT REFERENCES fabric_locations(id) ON DELETE SET NULL,
        inspection_result VARCHAR(20),
        requested_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
        requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        location_set_at TIMESTAMPTZ,
        received_at TIMESTAMPTZ,
        received_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
        out_at TIMESTAMPTZ,
        out_reason TEXT,
        out_reference VARCHAR(120),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT chk_fabric_roll_status CHECK (status IN
          ('requested','assigned','arrived','temporary','in_stock','at_inspection','returned','cancelled'))
      );
    `);
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_rolls_status ON fabric_rolls(status);");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_rolls_roll_no ON fabric_rolls(UPPER(roll_no));");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_rolls_po ON fabric_rolls(po_number);");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_rolls_location ON fabric_rolls(location_id);");
    // source = 'skytex' (requested from Skytex) or 'scan' (scanned on arrival
    // without a request; linked to Skytex data later when it is requested).
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'skytex';");
    // Optional: the exact text of a position's QR label when it is not just its code.
    await client.query("ALTER TABLE fabric_locations ADD COLUMN IF NOT EXISTS qr_code VARCHAR(120);");

    // Yard layout:
    //   fabric_containers → the DIVISIONS of the yard (A, B, C, D, E). The table
    //                       keeps its old name so existing data and FKs still work.
    //   fabric_locations  → the SPOTS of each division (A01…A30).
    //   fabric_boxes      → the physical CONTAINERS (F01…F80), see below.
    // fabric_locations.box_code is only read once, to migrate the first version
    // (container code stored on the spot) into fabric_boxes.
    await client.query("ALTER TABLE fabric_locations ADD COLUMN IF NOT EXISTS box_code VARCHAR(40);");

    // Weight Unit and Gramaje (added after the first 23 fields). Rolls loaded
    // before keep their Skytex data in «raw», so their values are filled in here.
    // Reconciliation: a roll received without a Skytex request (source = 'scan')
    // stays on the dashboard until it is requested (it is then linked) or
    // someone marks it as reviewed with a note.
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS unrequested_reviewed_at TIMESTAMPTZ;");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS unrequested_reviewed_by BIGINT;");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS unrequested_note TEXT;");
    // Transfers pushed by Skytex (one row per transfer_id; resends update it).
    await client.query(`
      CREATE TABLE IF NOT EXISTS fabric_skytex_transfers(
        transfer_id VARCHAR(120) PRIMARY KEY,
        event VARCHAR(40),
        first_received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        times_received INT NOT NULL DEFAULT 1,
        roll_count INT NOT NULL DEFAULT 0,
        payload JSONB,
        last_result JSONB
      );
    `);
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS transfer_id VARCHAR(120);");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_rolls_transfer ON fabric_rolls(transfer_id);");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS weight_unit VARCHAR(20);");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS weight_gsm VARCHAR(40);");
    await client.query(`
      UPDATE fabric_rolls r SET
        weight_unit = COALESCE(r.weight_unit, (
          SELECT LEFT(NULLIF(TRIM(e.value #>> '{}'), ''), 20) FROM jsonb_each(r.raw) e
           WHERE jsonb_typeof(e.value) IN ('string','number')
             AND regexp_replace(lower(e.key), '[^a-z0-9]', '', 'g') IN ('weightunit','unidadpeso','pesounidad','weightuom','uompeso')
           LIMIT 1)),
        weight_gsm = COALESCE(r.weight_gsm, (
          SELECT LEFT(NULLIF(TRIM(e.value #>> '{}'), ''), 40) FROM jsonb_each(r.raw) e
           WHERE jsonb_typeof(e.value) IN ('string','number')
             AND regexp_replace(lower(e.key), '[^a-z0-9]', '', 'g') IN ('weightgsm','gramajegm','gsm','gramaje','grammage','gm2','grm2','gramsm2')
           LIMIT 1))
       WHERE jsonb_typeof(r.raw) = 'object' AND (r.weight_unit IS NULL OR r.weight_gsm IS NULL)
    `);
    await client.query("DROP INDEX IF EXISTS uq_fabric_locations_box;");

    await client.query(`
      CREATE TABLE IF NOT EXISTS fabric_roll_movements(
        id BIGSERIAL PRIMARY KEY,
        roll_id BIGINT NOT NULL REFERENCES fabric_rolls(id) ON DELETE CASCADE,
        type VARCHAR(30) NOT NULL,
        from_location_id BIGINT REFERENCES fabric_locations(id) ON DELETE SET NULL,
        to_location_id BIGINT REFERENCES fabric_locations(id) ON DELETE SET NULL,
        reference VARCHAR(120),
        reason TEXT,
        user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_moves_type_date ON fabric_roll_movements(type, created_at);");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_moves_roll ON fabric_roll_movements(roll_id);");
    // Container on the from/to spot at the time of the move (containers can be moved later).
    await client.query("ALTER TABLE fabric_roll_movements ADD COLUMN IF NOT EXISTS from_box_code VARCHAR(40);");
    await client.query("ALTER TABLE fabric_roll_movements ADD COLUMN IF NOT EXISTS to_box_code VARCHAR(40);");

    // Containers F01…F80. A container is parked on at most one spot and a spot
    // holds at most one container (unique location_id). location_id = NULL means
    // the container was moved and its new spot has not been scanned yet; it keeps
    // its rolls. capacity = rolls the container holds (NULL = no limit).
    await client.query(`
      CREATE TABLE IF NOT EXISTS fabric_boxes(
        id BIGSERIAL PRIMARY KEY,
        code VARCHAR(40) NOT NULL,
        location_id BIGINT REFERENCES fabric_locations(id) ON DELETE SET NULL,
        capacity INT,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        placed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await client.query("CREATE UNIQUE INDEX IF NOT EXISTS uq_fabric_boxes_code ON fabric_boxes(UPPER(code));");
    await client.query("CREATE UNIQUE INDEX IF NOT EXISTS uq_fabric_boxes_location ON fabric_boxes(location_id) WHERE location_id IS NOT NULL;");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS box_id BIGINT REFERENCES fabric_boxes(id) ON DELETE SET NULL;");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_rolls_box ON fabric_rolls(box_id);");
    // Migration from the first version (container code stored on the spot).
    await client.query(`
      INSERT INTO fabric_boxes (code, location_id, capacity, placed_at)
      SELECT UPPER(l.box_code), l.id, l.capacity, now() FROM fabric_locations l
       WHERE l.box_code IS NOT NULL
      ON CONFLICT DO NOTHING;
    `);
    await client.query(`
      UPDATE fabric_rolls r SET box_id = b.id
        FROM fabric_boxes b
       WHERE r.box_id IS NULL AND r.location_id = b.location_id
         AND r.status IN ('assigned','in_stock','at_inspection');
    `);
    await client.query("UPDATE fabric_locations SET box_code = NULL WHERE box_code IS NOT NULL;");

    // The container catalog (F01…F80): create the missing ones (without a spot)
    // and make sure they are active.
    await client.query(
      `INSERT INTO fabric_boxes (code, capacity)
       SELECT c, $2 FROM unnest($1::text[]) AS c
        WHERE NOT EXISTS (SELECT 1 FROM fabric_boxes b WHERE UPPER(b.code) = c)`,
      [BOX_CODES, BOX_CAPACITY]
    );
    // One capacity for every container (and the spots, used as fallback).
    await client.query(`UPDATE fabric_boxes SET capacity = $1 WHERE capacity IS DISTINCT FROM $1`, [BOX_CAPACITY]);
    await client.query(`UPDATE fabric_locations SET capacity = $1 WHERE capacity IS DISTINCT FROM $1`, [BOX_CAPACITY]);
    await client.query(`UPDATE fabric_boxes SET is_active = TRUE WHERE UPPER(code) = ANY($1::text[]) AND NOT is_active`, [BOX_CODES]);
    // Codes outside the catalog (typed by mistake earlier) are retired when they
    // hold no rolls. Ones that still hold rolls stay until the rolls are moved.
    await client.query(
      `UPDATE fabric_boxes b SET is_active = FALSE, location_id = NULL
        WHERE b.is_active AND NOT (UPPER(b.code) = ANY($1::text[]))
          AND NOT EXISTS (SELECT 1 FROM fabric_rolls r WHERE r.box_id = b.id AND r.status IN ('assigned','in_stock','at_inspection'))`,
      [BOX_CODES]
    );

    await client.query(`
      CREATE TABLE IF NOT EXISTS fabric_inspection_requests(
        id BIGSERIAL PRIMARY KEY,
        request_no VARCHAR(20) UNIQUE,
        status VARCHAR(20) NOT NULL DEFAULT 'open',
        notes TEXT,
        requested_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
        requested_by_name VARCHAR(120),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        sent_at TIMESTAMPTZ,
        CONSTRAINT chk_fabric_insp_status CHECK (status IN ('open','partial','sent','cancelled'))
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS fabric_inspection_request_items(
        request_id BIGINT NOT NULL REFERENCES fabric_inspection_requests(id) ON DELETE CASCADE,
        roll_id BIGINT NOT NULL REFERENCES fabric_rolls(id) ON DELETE CASCADE,
        sent_at TIMESTAMPTZ,
        PRIMARY KEY (request_id, roll_id)
      );
    `);

    // Recepción in three steps: 1 scan the rolls that arrived (status 'arrived'),
    // 2 put them in a container (spot + container scanned → 'in_stock'),
    // 3 when no container has room, a temporary place with a reason ('temporary').
    // planned_box_code keeps the container a roll was reserved in before it
    // arrived; it is only a hint for step 2.
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS arrived_at TIMESTAMPTZ;");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS arrived_by BIGINT;");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS planned_box_code VARCHAR(40);");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS temp_place VARCHAR(120);");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS temp_reason TEXT;");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS temp_at TIMESTAMPTZ;");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS temp_by BIGINT;");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_rolls_arrived_at ON fabric_rolls(arrived_at);");
    // Packing list a roll came on (Excel/CSV loaded in Recepción): who sent it
    // (Skytex, Ray or any other name typed by the user), the file and when.
    // A roll still to arrive with list_origin set is «por escanear» (its packing
    // list is here); without it, it is still «en Skytex, esperando llegada».
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS list_origin VARCHAR(60);");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS list_file VARCHAR(150);");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS list_loaded_at TIMESTAMPTZ;");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_rolls_list_origin ON fabric_rolls(list_origin);");
    // Supplier returns: one note (DEV-00012) per return, with the supplier the
    // rolls go back to; each returned roll points to its note.
    await client.query(`
      CREATE TABLE IF NOT EXISTS fabric_supplier_returns (
        id BIGSERIAL PRIMARY KEY,
        return_no VARCHAR(20) UNIQUE,
        supplier VARCHAR(150) NOT NULL,
        reason TEXT,
        reference VARCHAR(120),
        rolls INT NOT NULL DEFAULT 0,
        yards NUMERIC(12,2) NOT NULL DEFAULT 0,
        created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );`);
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS return_id BIGINT REFERENCES fabric_supplier_returns(id) ON DELETE SET NULL;");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS returned_to VARCHAR(150);");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_rolls_return_id ON fabric_rolls(return_id);");
    // Databases created before: widen the status check once (it is not rebuilt on every start).
    const chk = await client.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname = 'chk_fabric_roll_status' AND conrelid = 'fabric_rolls'::regclass`
    );
    if (!chk.rows[0] || !chk.rows[0].def.includes("temporary")) {
      await client.query("ALTER TABLE fabric_rolls DROP CONSTRAINT IF EXISTS chk_fabric_roll_status;");
      await client.query(
        `ALTER TABLE fabric_rolls ADD CONSTRAINT chk_fabric_roll_status CHECK (status IN
          ('requested','assigned','arrived','temporary','in_stock','at_inspection','returned','cancelled'))`
      );
    }

    // Return from inspection with the measured balance (Inspección › Recibir).
    //   fabric_rolls.yards / meters  → become the balance measured by inspection
    //   orig_yards / orig_meters     → what the roll had before its first inspection
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS orig_yards NUMERIC(12,2);");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS orig_meters NUMERIC(12,2);");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS inspected_at TIMESTAMPTZ;");
    await client.query("ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS inspected_by BIGINT;");
    await client.query(`
      CREATE TABLE IF NOT EXISTS fabric_inspection_returns(
        id BIGSERIAL PRIMARY KEY,
        roll_id BIGINT NOT NULL REFERENCES fabric_rolls(id) ON DELETE CASCADE,
        result VARCHAR(20) NOT NULL,
        yards_before NUMERIC(12,2),
        meters_before NUMERIC(12,2),
        yards_balance NUMERIC(12,2) NOT NULL,
        meters_balance NUMERIC(12,2) NOT NULL,
        box_id BIGINT REFERENCES fabric_boxes(id) ON DELETE SET NULL,
        box_code VARCHAR(40),
        location_id BIGINT REFERENCES fabric_locations(id) ON DELETE SET NULL,
        location_code VARCHAR(40),
        note TEXT,
        user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    // A first draft of this feature also asked for kg; it is not used.
    await client.query("ALTER TABLE fabric_inspection_returns DROP COLUMN IF EXISTS kg_before;");
    await client.query("ALTER TABLE fabric_inspection_returns DROP COLUMN IF EXISTS kg_balance;");
    await client.query("ALTER TABLE fabric_rolls DROP COLUMN IF EXISTS balance_kg;");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_insp_returns_date ON fabric_inspection_returns(created_at);");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_insp_returns_roll ON fabric_inspection_returns(roll_id);");

    // Inventory audits (Inventario › Auditoría).
    // Own table names (fabric_inventory_*): some databases already have an
    // unrelated «fabric_audits» table, which must not be touched.
    await client.query(`
      CREATE TABLE IF NOT EXISTS fabric_inventory_audits(
        id BIGSERIAL PRIMARY KEY,
        box_id BIGINT REFERENCES fabric_boxes(id) ON DELETE SET NULL,
        box_code VARCHAR(40),
        location_id BIGINT,
        location_code VARCHAR(40),
        container_code VARCHAR(40),
        status VARCHAR(20) NOT NULL DEFAULT 'open',
        expected INT NOT NULL DEFAULT 0,
        found INT NOT NULL DEFAULT 0,
        missing INT NOT NULL DEFAULT 0,
        extra INT NOT NULL DEFAULT 0,
        unknown INT NOT NULL DEFAULT 0,
        accuracy NUMERIC(5,2),
        yards_expected NUMERIC(14,2) NOT NULL DEFAULT 0,
        yards_found NUMERIC(14,2) NOT NULL DEFAULT 0,
        note TEXT,
        started_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
        finished_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
        started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        finished_at TIMESTAMPTZ
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS fabric_inventory_audit_items(
        id BIGSERIAL PRIMARY KEY,
        audit_id BIGINT NOT NULL REFERENCES fabric_inventory_audits(id) ON DELETE CASCADE,
        roll_id BIGINT REFERENCES fabric_rolls(id) ON DELETE SET NULL,
        roll_no VARCHAR(80) NOT NULL,
        expected BOOLEAN NOT NULL DEFAULT FALSE,
        result VARCHAR(20) NOT NULL,
        yards NUMERIC(12,2),
        system_status VARCHAR(30),
        system_box_code VARCHAR(40),
        system_location_code VARCHAR(40),
        fixed_at TIMESTAMPTZ,
        scanned_at TIMESTAMPTZ,
        scanned_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
        UNIQUE (audit_id, roll_no)
      );
    `);
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_inv_audits_box ON fabric_inventory_audits(box_id, finished_at);");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_inv_audits_date ON fabric_inventory_audits(finished_at);");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_inv_audit_items_audit ON fabric_inventory_audit_items(audit_id);");

    // Control interno: kind of audit + the daily task (auditoría recurrente).
    await client.query("ALTER TABLE fabric_inventory_audits ADD COLUMN IF NOT EXISTS kind VARCHAR(20) NOT NULL DEFAULT 'almacen';");
    await client.query("ALTER TABLE fabric_inventory_audits ADD COLUMN IF NOT EXISTS ci_task_id BIGINT;");
    await client.query(`
      CREATE TABLE IF NOT EXISTS ci_daily_tasks(
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        task_date DATE NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        minutes INT NOT NULL DEFAULT 35,
        box_target INT NOT NULL DEFAULT 7,
        started_at TIMESTAMPTZ,
        deadline_at TIMESTAMPTZ,
        finished_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (user_id, task_date)
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS ci_daily_task_items(
        id BIGSERIAL PRIMARY KEY,
        task_id BIGINT NOT NULL REFERENCES ci_daily_tasks(id) ON DELETE CASCADE,
        position INT NOT NULL,
        box_id BIGINT REFERENCES fabric_boxes(id) ON DELETE SET NULL,
        box_code VARCHAR(40),
        location_code VARCHAR(40),
        container_code VARCHAR(40),
        audit_id BIGINT REFERENCES fabric_inventory_audits(id) ON DELETE SET NULL,
        UNIQUE (task_id, box_id)
      );
    `);
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_inv_audits_kind ON fabric_inventory_audits(kind, finished_at);");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_inv_audits_ci_task ON fabric_inventory_audits(ci_task_id);");
    await client.query("CREATE INDEX IF NOT EXISTS idx_ci_task_items_task ON ci_daily_task_items(task_id);");
    // Roll end labels (one-time relabeling) and count-by-color audits.
    await client.query("ALTER TABLE fabric_boxes ADD COLUMN IF NOT EXISTS end_labeled_at TIMESTAMPTZ;");
    await client.query("ALTER TABLE fabric_boxes ADD COLUMN IF NOT EXISTS end_labeled_by BIGINT;");
    await client.query("ALTER TABLE fabric_inventory_audits ADD COLUMN IF NOT EXISTS color_counts JSONB;");
    await client.query("ALTER TABLE fabric_inventory_audit_items ADD COLUMN IF NOT EXISTS counted BOOLEAN NOT NULL DEFAULT FALSE;");
    await client.query("ALTER TABLE fabric_inventory_audit_items ADD COLUMN IF NOT EXISTS count_color VARCHAR(80);");
    // Optional physical position of a location in its rack (CEO container view).
    await client.query("ALTER TABLE fabric_locations ADD COLUMN IF NOT EXISTS rack_level INT;");
    await client.query("ALTER TABLE fabric_locations ADD COLUMN IF NOT EXISTS rack_slot INT;");
    // Audit alerts (Inventario › Auditoría): which audits with differences each user
    // has already looked at. An audit not in here is a new alert for that user.
    await client.query(`
      CREATE TABLE IF NOT EXISTS fabric_audit_alert_seen(
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        audit_id BIGINT NOT NULL REFERENCES fabric_inventory_audits(id) ON DELETE CASCADE,
        seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, audit_id)
      );
    `);

    // Audit names: AR-00001 (daily recurring task) and AE-00001 (spontaneous audit).
    await client.query("CREATE SEQUENCE IF NOT EXISTS ci_recurrent_code_seq;");
    await client.query("CREATE SEQUENCE IF NOT EXISTS ci_spontaneous_code_seq;");
    await client.query("CREATE SEQUENCE IF NOT EXISTS ci_relabel_code_seq;");
    await client.query("ALTER TABLE ci_daily_tasks ADD COLUMN IF NOT EXISTS code VARCHAR(20);");
    await client.query("ALTER TABLE fabric_inventory_audits ADD COLUMN IF NOT EXISTS audit_code VARCHAR(20);");
    await client.query("CREATE INDEX IF NOT EXISTS idx_fabric_inv_audits_code ON fabric_inventory_audits(audit_code);");
    // Name the rows made before the codes existed, oldest first.
    for (const r of (await client.query("SELECT id FROM ci_daily_tasks WHERE code IS NULL ORDER BY id")).rows) {
      await client.query(
        `UPDATE ci_daily_tasks SET code = 'AR-' || lpad(nextval('ci_recurrent_code_seq')::text, 5, '0') WHERE id = $1`, [r.id]);
    }
    await client.query(
      `UPDATE fabric_inventory_audits a SET audit_code = t.code FROM ci_daily_tasks t
        WHERE a.ci_task_id = t.id AND a.audit_code IS NULL`);
    for (const r of (await client.query("SELECT id FROM fabric_inventory_audits WHERE kind = 'espontanea' AND audit_code IS NULL ORDER BY id")).rows) {
      await client.query(
        `UPDATE fabric_inventory_audits SET audit_code = 'AE-' || lpad(nextval('ci_spontaneous_code_seq')::text, 5, '0') WHERE id = $1`, [r.id]);
    }

    console.log("✅ fabric-warehouse tables ready in prod_db_schema");
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
function registerFabricWarehouse(app, deps) {
  const { authenticateToken, pool, setSchema } = deps;
  const BASE = "/api/fabric-warehouse";

  // Tables are created on first use (CREATE TABLE IF NOT EXISTS), so the module
  // works even when the server does not run migrations at startup (Lambda).
  // Runs once per process; retried on the next request if it fails.
  let schemaReady = null;
  const ensureSchema = () => {
    if (!schemaReady) {
      schemaReady = initSchema({ pool, setSchema }).catch((e) => { schemaReady = null; throw e; });
    }
    return schemaReady;
  };

  const withClient = (handler) => async (req, res) => {
    try {
      await ensureSchema();
    } catch (err) {
      console.error("❌ fabric-warehouse schema:", err.message);
      return res.status(500).json({ success: false, error: `No se pudieron crear las tablas del almacén de tela: ${err.message}` });
    }
    const client = await pool.connect();
    try {
      await setSchema(client);
      await handler(req, res, client);
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      console.error("❌ fabric-warehouse:", err.message);
      if (!res.headersSent) res.status(err.status || 500).json({ success: false, error: err.message });
    } finally {
      client.release();
    }
  };

  const fail = (res, status, error, extra = {}) => res.status(status).json({ success: false, error, ...extra });
  const idList = (v) =>
    Array.isArray(v) ? [...new Set(v.map((n) => parseInt(n, 10)).filter((n) => Number.isInteger(n) && n > 0))] : [];

  // Container codes are saved with each movement (containers move later).
  // fromBox defaults to the container on the from-spot; toBox to the roll's
  // current container (movements are logged after the roll is updated).
  const logMove = (client, { rollId, type, from = null, to = null, reference = null, reason = null, userId = null, fromBox = null, toBox = null }) =>
    client.query(
      `INSERT INTO fabric_roll_movements (roll_id, type, from_location_id, to_location_id, reference, reason, user_id,
                                          from_box_code, to_box_code)
       VALUES ($1::bigint, $2, $3::bigint, $4::bigint, $5, $6, $7,
               COALESCE($8::text, (SELECT code FROM fabric_boxes WHERE location_id = $3::bigint)),
               COALESCE($9::text, CASE WHEN $4::bigint IS NOT NULL THEN
                 (SELECT b.code FROM fabric_rolls r JOIN fabric_boxes b ON b.id = r.box_id WHERE r.id = $1::bigint) END))`,
      [rollId, type, from, to, reference, reason, userId, fromBox, toBox]
    );

  // "f1", "F-01", "f 01" → "F01"
  const normBox = (v) => {
    const t = String(v ?? "").trim().toUpperCase().replace(/[\s-]+/g, "");
    if (!t) return null;
    const m = /^([A-Z]+)(\d+)$/.exec(t);
    if (!m) return t;
    const width = m[1] === BOX_PREFIX ? BOX_CODES[0].length - BOX_PREFIX.length : 2;
    return `${m[1]}${String(Number(m[2])).padStart(width, "0")}`;
  };

  // Shared SELECT for a roll with its container, location and days in stock.
  const ROLL_SELECT = `
    SELECT r.*,
           to_char(r.arrival_date, 'YYYY-MM-DD') AS arrival_date,
           c.code AS container_code, c.name AS container_name,   -- division (A–E)
           c.code AS division_code,
           l.code AS location_code,                              -- spot (A01)
           b.code AS box_code,                                   -- container (F01)
           CASE WHEN r.received_at IS NOT NULL
                THEN FLOOR(EXTRACT(EPOCH FROM (COALESCE(r.out_at, now()) - r.received_at)) / 86400)::int
           END AS days_in_stock,
           (SELECT ir.request_no
              FROM fabric_inspection_request_items it
              JOIN fabric_inspection_requests ir ON ir.id = it.request_id
             WHERE it.roll_id = r.id AND ir.status IN ('open','partial')
             ORDER BY ir.id DESC LIMIT 1) AS open_inspection_request
      FROM fabric_rolls r
      LEFT JOIN fabric_containers c ON c.id = r.container_id
      LEFT JOIN fabric_locations  l ON l.id = r.location_id
      LEFT JOIN fabric_boxes      b ON b.id = r.box_id`;

  // Marks Skytex rows that Skyrina already requested.
  async function withRequestStatus(client, rows) {
    const keys = rows.map(rollKeyOf);
    const { rows: found } = await client.query(
      `SELECT skytex_key, status, id FROM fabric_rolls WHERE skytex_key = ANY($1::text[])`,
      [keys]
    );
    const byKey = new Map(found.map((r) => [r.skytex_key, r]));
    return rows.map((r) => {
      const hit = byKey.get(rollKeyOf(r));
      return { ...r, _key: rollKeyOf(r), local_status: hit ? hit.status : null, local_id: hit ? hit.id : null };
    });
  }

  function filterRows(rows, query) {
    const active = FIELD_KEYS.filter((k) => str(query[k]));
    if (!active.length) return rows;
    return rows.filter((r) =>
      active.every((k) => String(r[k] ?? "").toLowerCase().includes(String(query[k]).trim().toLowerCase()))
    );
  }

  // ======================================================================
  //  SKYTEX
  // ======================================================================

  app.get(`${BASE}/fields`, authenticateToken, (req, res) => {
    res.json({ success: true, fields: FIELDS.map(({ key, label, type }) => ({ key, label, type: type || "text" })), agingDays: AGING_DAYS });
  });

  // Live pull. Any of the agreed field keys can be passed as a filter (contains match).
  app.get(`${BASE}/skytex/rolls`, authenticateToken, withClient(async (req, res, client) => {
    const payload = await fetchSkytex(str(req.query.po_number));
    const source = extractArray(payload);
    const rows = source.map((o) => ({ ...normalizeRoll(o), _raw: o })).filter((r) => r.roll_no);
    const filtered = filterRows(rows, req.query);
    res.json({ success: true, source: "skytex", total: rows.length, rolls: await withRequestStatus(client, filtered) });
  }));

  // Test JSON (pasted or uploaded) through the same mapper. Body: { data, filters? }
  app.post(`${BASE}/skytex/preview`, authenticateToken, withClient(async (req, res, client) => {
    let data = req.body?.data;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch { return fail(res, 400, "El texto no es un JSON válido."); }
    }
    const source = extractArray(data);
    if (!source.length) return fail(res, 400, "No se encontró una lista de rollos en el JSON.");
    const rows = source.map((o) => ({ ...normalizeRoll(o), _raw: o }));
    const missing = rows.filter((r) => !r.roll_no).length;
    const valid = rows.filter((r) => r.roll_no);
    // transfer_id / event belong to the push envelope, not to the roll fields.
    const ENVELOPE = new Set(["transferid", "idtransfer", "idtransferencia", "transferencia", "transfer", "folio", "foliotransferencia", "event", "type"]);
    const unmapped = [...new Set(source.flatMap((o) => Object.keys(o || {}))
      .filter((k) => !ALIAS.has(normKey(k)) && !ENVELOPE.has(normKey(k))))];
    res.json({
      success: true,
      source: "file",
      total: valid.length,
      skippedWithoutRoll: missing,
      unmappedKeys: unmapped,
      rolls: await withRequestStatus(client, filterRows(valid, req.body?.filters || {})),
    });
  }));

  // Request the selected rolls. Body: { rolls: [normalized rows (+ _raw)] }
  app.post(`${BASE}/requests`, authenticateToken, withClient(async (req, res, client) => {
    const input = Array.isArray(req.body?.rolls) ? req.body.rolls : [];
    if (!input.length) return fail(res, 400, "Seleccione al menos un rollo.");
    if (input.length > 2000) return fail(res, 400, "Máximo 2000 rollos por solicitud.");

    await client.query("BEGIN");
    const created = [];
    const duplicates = [];
    const linked = [];
    for (const item of input) {
      const r = normalizeRoll(item);
      if (!r.roll_no) continue;
      const key = rollKeyOf(r);

      // Already scanned on arrival without a request → fill in its Skytex data.
      const scanned = await client.query(
        `SELECT id FROM fabric_rolls WHERE source = 'scan' AND UPPER(roll_no) = UPPER($1) LIMIT 1`, [r.roll_no]
      );
      if (scanned.rows.length) {
        const sets = FIELD_KEYS.map((k, i) => `${k} = COALESCE($${i + 3}, ${k})`).join(", ");
        await client.query(
          `UPDATE fabric_rolls SET skytex_key = $2, ${sets}, source = 'skytex',
                  raw = $${FIELD_KEYS.length + 3}, updated_at = now()
            WHERE id = $1`,
          [scanned.rows[0].id, key, ...FIELD_KEYS.map((k) => r[k]), JSON.stringify(item._raw ?? item)]
        );
        linked.push(r.roll_no);
        continue;
      }

      const cols = ["skytex_key", ...FIELD_KEYS, "raw", "requested_by"];
      const vals = [key, ...FIELD_KEYS.map((k) => r[k]), JSON.stringify(item._raw ?? item), req.user?.id ?? null];
      const ins = await client.query(
        `INSERT INTO fabric_rolls (${cols.join(",")})
         VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")})
         ON CONFLICT (skytex_key) DO NOTHING
         RETURNING id, roll_no`,
        vals
      );
      if (ins.rows.length) {
        created.push(ins.rows[0]);
        await logMove(client, { rollId: ins.rows[0].id, type: "requested", reference: r.po_number, userId: req.user?.id });
      } else {
        // A cancelled request can be requested again.
        const again = await client.query(
          `UPDATE fabric_rolls
              SET status = 'requested', container_id = NULL, location_id = NULL, box_id = NULL, location_set_at = NULL,
                  requested_by = $2, requested_at = now(), updated_at = now()
            WHERE skytex_key = $1 AND status = 'cancelled'
            RETURNING id, roll_no`,
          [key, req.user?.id ?? null]
        );
        if (again.rows.length) {
          created.push(again.rows[0]);
          await logMove(client, { rollId: again.rows[0].id, type: "requested", reference: r.po_number, userId: req.user?.id });
        } else {
          duplicates.push(r.roll_no);
        }
      }
    }
    await client.query("COMMIT");
    res.json({ success: true, created: created.length, duplicates, linked });
  }));

  // ======================================================================
  //  PUSH FROM SKYTEX: POST /skytex/transfers
  // ======================================================================
  // Skytex calls this every time it registers a transfer to Skyrina, with the
  // same JSON as the sample (the 25 agreed fields) plus a transfer_id:
  //   { "transfer_id": "TR-2026-000123", "event": "transfer", "data": [ {roll}, … ] }
  // (transfer_id may also come inside each roll.)
  //
  // Auth, in this order (see the header of this file for the env vars):
  //   1. X-Origin-Verify (only through CloudFront)       -> 403
  //   2. caller IP in FABRIC_SKYTEX_ALLOWED_IPS, if set  -> 403
  //   3. HMAC signature (X-Skytex-Signature + X-Skytex-Timestamp) when sent or
  //      required; otherwise header "X-Api-Key: <FABRIC_SKYTEX_WEBHOOK_KEY>"
  //      (or Authorization: Bearer)                      -> 401
  //
  // Idempotent — sending the same transfer_id again (retry or correction):
  //   • rolls already registered are UPDATED with the new data (never duplicated)
  //   • new rolls are added (status «En Skytex», ready to reserve a container)
  //   • rolls of that transfer that are no longer in the resend and have not
  //     arrived yet are cancelled (reported in the reply); rolls already
  //     received are never touched
  //   • a roll scanned on arrival before its data came is linked to it
  //
  // Replies: 200 ok (also for resends) · 400 invalid JSON / no transfer_id ·
  //   401 wrong key · 422 no valid rolls · 503 not configured · 500 our error.
  //   Retry only on 5xx / network errors; 4xx means the payload must be fixed.
  const webhookKey = () => String(process.env.FABRIC_SKYTEX_WEBHOOK_KEY || "").trim();
  const sameKey = (a, b) => {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };
  const TRANSFER_KEYS = ["transferid", "idtransfer", "idtransferencia", "transferencia", "transfer", "folio", "foliotransferencia"];
  const findTransferId = (obj) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    for (const [k, v] of Object.entries(obj)) {
      if (TRANSFER_KEYS.includes(normKey(k)) && (typeof v === "string" || typeof v === "number") && String(v).trim()) {
        return String(v).trim().slice(0, 120);
      }
    }
    return null;
  };

  // --- Extra checks for the Skytex push (each one is off until configured) ---
  const SIGNATURE_TOLERANCE_S = 300; // 5 minutes: older signed requests are treated as replays

  const allowedSkytexIps = () =>
    String(process.env.FABRIC_SKYTEX_ALLOWED_IPS || "").split(",").map((s) => s.trim()).filter(Boolean);

  // CloudFront-Viewer-Address is "1.2.3.4:5678" (IPv4) or "2001:db8::1:5678" (IPv6).
  const viewerIp = (req) => {
    const v = String(req.get("cloudfront-viewer-address") || "").trim();
    if (!v) return null;
    const m = v.match(/^\[?([^\]]+?)\]?:\d+$/);
    return m ? m[1] : v;
  };

  const signatureRequired = () => String(process.env.FABRIC_SKYTEX_REQUIRE_SIGNATURE || "").trim().toLowerCase() === "true";

  // Returns { sent, ok, reason }. "sent" = the caller included signature headers.
  const checkSignature = (req) => {
    const secret = String(process.env.FABRIC_SKYTEX_SIGNING_SECRET || "").trim();
    const sig = String(req.get("x-skytex-signature") || "").trim().replace(/^sha256=/i, "").toLowerCase();
    const ts = String(req.get("x-skytex-timestamp") || "").trim();
    const sent = Boolean(sig || ts);
    if (!sent) return { sent, ok: false, reason: "missing signature headers" };
    if (!secret) return { sent, ok: false, reason: "signing secret not configured on Skyrina side" };
    if (!sig || !ts) return { sent, ok: false, reason: "both X-Skytex-Signature and X-Skytex-Timestamp are required" };
    if (!/^\d{9,11}$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > SIGNATURE_TOLERANCE_S) {
      return { sent, ok: false, reason: "timestamp invalid or older than 5 minutes" };
    }
    if (!Buffer.isBuffer(req.rawBody)) return { sent, ok: false, reason: "raw body not available (server.js must set req.rawBody)" };
    const expected = crypto.createHmac("sha256", secret).update(`${ts}.`).update(req.rawBody).digest("hex");
    return sameKey(sig, expected) ? { sent, ok: true } : { sent, ok: false, reason: "signature does not match" };
  };

  // Log rejected calls (without secrets) so attempts show up in CloudWatch.
  const logRejected = (req, status, reason) =>
    console.warn(`[skytex-webhook] rejected ${status}: ${reason} (ip=${viewerIp(req) || "unknown"})`);

  app.post(`${BASE}/skytex/transfers`, withClient(async (req, res, client) => {
    // Only through CloudFront (which adds X-Origin-Verify), never straight to API Gateway.
    const originSecret = String(process.env.FABRIC_ORIGIN_VERIFY || "").trim();
    if (originSecret && !sameKey(String(req.get("x-origin-verify") || ""), originSecret)) {
      logRejected(req, 403, "missing or wrong X-Origin-Verify");
      return res.status(403).json({ success: false, code: "forbidden", error: "Use the published URL." });
    }

    // Only Skytex's own IPs, when the list is configured.
    const ips = allowedSkytexIps();
    if (ips.length) {
      const ip = viewerIp(req);
      if (!ip || !ips.includes(ip)) {
        logRejected(req, 403, "IP not in FABRIC_SKYTEX_ALLOWED_IPS");
        return res.status(403).json({ success: false, code: "forbidden", error: "Caller not allowed." });
      }
    }

    const key = webhookKey();
    const signingConfigured = Boolean(String(process.env.FABRIC_SKYTEX_SIGNING_SECRET || "").trim());
    if (!key && !signingConfigured) {
      return res.status(503).json({ success: false, code: "not_configured", error: "Webhook not configured on Skyrina side (FABRIC_SKYTEX_WEBHOOK_KEY or FABRIC_SKYTEX_SIGNING_SECRET)." });
    }

    // Signature first: required, or checked whenever Skytex sends one.
    const sig = checkSignature(req);
    if (signatureRequired() || sig.sent) {
      if (!sig.ok) {
        logRejected(req, 401, sig.reason);
        return res.status(401).json({ success: false, code: "unauthorized", error: `Invalid request signature: ${sig.reason}.` });
      }
    } else {
      // Transition period: unsigned calls still authenticate with the API key.
      const sent = String(req.get("x-api-key") || "").trim() || String(req.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
      if (!key || !sent || !sameKey(sent, key)) {
        logRejected(req, 401, "invalid or missing API key");
        return res.status(401).json({ success: false, code: "unauthorized", error: "Invalid or missing API key." });
      }
    }

    const body = req.body;
    if (!body || typeof body !== "object") return res.status(400).json({ success: false, code: "invalid_payload", error: "Body must be JSON." });
    const topId = findTransferId(body);
    const event = String(body.event || body.type || "transfer").slice(0, 40);

    // Whole transfer cancelled in Skytex: { "transfer_id": "...", "event": "transfer_cancelled" }
    // Rolls of that transfer that have not arrived are cancelled; rolls already
    // received are kept and reported. Sending it again is harmless (idempotent).
    if (/^(transfer_?)?cancel(led|ed)?$/i.test(event)) {
      if (!topId) return res.status(400).json({ success: false, code: "invalid_payload", error: "transfer_id is required." });
      await client.query("BEGIN");
      const known = (await client.query(`SELECT 1 FROM fabric_skytex_transfers WHERE transfer_id = $1`, [topId])).rows.length > 0;
      const rs = await client.query(
        `SELECT id, roll_no, status, location_id FROM fabric_rolls WHERE transfer_id = $1 AND status <> 'cancelled' FOR UPDATE`, [topId]
      );
      const out = { transfer_id: topId, event: "transfer_cancelled", found: known || rs.rows.length > 0, cancelled: [], warnings: [] };
      for (const g of rs.rows) {
        if (["requested", "assigned"].includes(g.status)) {
          await client.query(
            `UPDATE fabric_rolls SET status = 'cancelled', box_id = NULL, location_id = NULL, container_id = NULL, updated_at = now() WHERE id = $1`,
            [g.id]
          );
          await logMove(client, { rollId: g.id, type: "cancelled", from: g.location_id, reference: `Transferencia ${topId}`, reason: "Transferencia cancelada por Skytex" });
          out.cancelled.push(g.roll_no);
        } else {
          out.warnings.push({ roll_no: g.roll_no, warning: `transfer cancelled but roll already ${g.status} at Skyrina; kept` });
        }
      }
      if (!out.found) out.warnings.push({ warning: "unknown transfer_id; nothing to cancel" });
      await client.query(
        `INSERT INTO fabric_skytex_transfers (transfer_id, event, roll_count, payload, last_result)
         VALUES ($1, 'transfer_cancelled', 0, $2, $3)
         ON CONFLICT (transfer_id) DO UPDATE
           SET event = 'transfer_cancelled', payload = EXCLUDED.payload, last_result = EXCLUDED.last_result,
               last_received_at = now(), times_received = fabric_skytex_transfers.times_received + 1`,
        [topId, JSON.stringify(body), JSON.stringify(out)]
      );
      await client.query("COMMIT");
      return res.json({ success: true, ...out });
    }

    const rows = extractArray(body);
    if (!rows.length) {
      return res.status(400).json({ success: false, code: "invalid_payload",
        error: "No rolls found (expected an array in \"data\"). To cancel a whole transfer send event \"transfer_cancelled\"." });
    }

    // Group by transfer_id (top level, or per roll)
    const groups = new Map();
    const skipped = [];
    rows.forEach((raw, index) => {
      const tid = topId || findTransferId(raw);
      if (!tid) return skipped.push({ index, reason: "missing transfer_id" });
      const r = normalizeRoll(raw);
      if (!r.roll_no) return skipped.push({ index, reason: "missing roll number (Rollo de tela / roll_no)" });
      if (!groups.has(tid)) groups.set(tid, []);
      groups.get(tid).push({ r, raw, index });
    });
    if (!groups.size) {
      const status = skipped.every((x) => x.reason === "missing transfer_id") ? 400 : 422;
      return res.status(status).json({
        success: false, code: status === 400 ? "invalid_payload" : "no_valid_rolls",
        error: status === 400 ? "transfer_id is required." : "No valid rolls in the payload.", skipped,
      });
    }

    const results = [];
    await client.query("BEGIN");
    for (const [tid, items] of groups) {
      const out = { transfer_id: tid, received: items.length, created: 0, updated: 0, linked: 0, cancelled: [], warnings: [] };
      const keys = [];
      const seen = new Set();
      for (const { r, raw, index } of items) {
        const k = rollKeyOf(r);
        if (seen.has(k)) { out.warnings.push({ index, roll_no: r.roll_no, warning: "duplicated in this payload; last one kept" }); }
        seen.add(k);
        keys.push(k);
        const vals = FIELD_KEYS.map((f) => r[f]);
        const rawJson = JSON.stringify(raw);

        const existing = (await client.query(`SELECT id, status FROM fabric_rolls WHERE skytex_key = $1 FOR UPDATE`, [k])).rows[0];
        if (existing) {
          const sets = FIELD_KEYS.map((f, i) => `${f} = COALESCE($${i + 4}, ${f})`).join(", ");
          await client.query(
            `UPDATE fabric_rolls
                SET ${sets}, raw = $2, transfer_id = $3, source = 'skytex',
                    status = CASE WHEN status = 'cancelled' THEN 'requested' ELSE status END,
                    requested_at = CASE WHEN status = 'cancelled' THEN now() ELSE requested_at END,
                    updated_at = now()
              WHERE id = $1`,
            [existing.id, rawJson, tid, ...vals]
          );
          if (existing.status === "cancelled") {
            await logMove(client, { rollId: existing.id, type: "requested", reference: `Transferencia ${tid}`, reason: "Reenviado por Skytex" });
          }
          out.updated++;
          continue;
        }
        // Scanned on arrival before Skytex sent its data → link it.
        const scanned = (await client.query(
          `SELECT id FROM fabric_rolls WHERE source = 'scan' AND UPPER(roll_no) = UPPER($1) LIMIT 1 FOR UPDATE`, [r.roll_no]
        )).rows[0];
        if (scanned) {
          const sets = FIELD_KEYS.map((f, i) => `${f} = COALESCE($${i + 5}, ${f})`).join(", ");
          await client.query(
            `UPDATE fabric_rolls SET skytex_key = $2, ${sets}, source = 'skytex', raw = $3, transfer_id = $4, updated_at = now()
              WHERE id = $1`,
            [scanned.id, k, rawJson, tid, ...vals]
          );
          out.linked++;
          continue;
        }
        const cols = ["skytex_key", ...FIELD_KEYS, "raw", "transfer_id"];
        const ins = await client.query(
          `INSERT INTO fabric_rolls (${cols.join(",")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")}) RETURNING id`,
          [k, ...vals, rawJson, tid]
        );
        await logMove(client, { rollId: ins.rows[0].id, type: "requested", reference: `Transferencia ${tid}`, reason: "Recibido de Skytex" });
        out.created++;
      }

      // Correction: rolls of this transfer missing from the resend
      const gone = await client.query(
        `SELECT id, roll_no, status, location_id FROM fabric_rolls
          WHERE transfer_id = $1 AND NOT (skytex_key = ANY($2::text[])) AND status <> 'cancelled' FOR UPDATE`,
        [tid, keys]
      );
      for (const g of gone.rows) {
        if (["requested", "assigned"].includes(g.status)) {
          await client.query(
            `UPDATE fabric_rolls SET status = 'cancelled', box_id = NULL, location_id = NULL, container_id = NULL, updated_at = now() WHERE id = $1`,
            [g.id]
          );
          await logMove(client, { rollId: g.id, type: "cancelled", from: g.location_id, reference: `Transferencia ${tid}`, reason: "Ya no viene en el reenvío de Skytex" });
          out.cancelled.push(g.roll_no);
        } else {
          out.warnings.push({ roll_no: g.roll_no, warning: `not in the resend but already ${g.status} at Skyrina; kept` });
        }
      }

      const t = await client.query(
        `INSERT INTO fabric_skytex_transfers (transfer_id, event, roll_count, payload, last_result)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (transfer_id) DO UPDATE
           SET event = EXCLUDED.event, roll_count = EXCLUDED.roll_count, payload = EXCLUDED.payload,
               last_result = EXCLUDED.last_result, last_received_at = now(),
               times_received = fabric_skytex_transfers.times_received + 1
         RETURNING times_received`,
        [tid, event, items.length, JSON.stringify(body), JSON.stringify(out)]
      );
      out.resend = t.rows[0].times_received > 1;
      results.push(out);
    }
    await client.query("COMMIT");
    const one = results.length === 1 ? results[0] : null;
    res.json({ success: true, ...(one || { transfers: results }), skipped });
  }));

  // Body errors (invalid JSON, too large) happen in the server's JSON parser
  // before the route: answer them in JSON too, so Skytex can read the reason.
  app.use(`${BASE}/skytex/transfers`, (err, req, res, next) => {
    if (!err) return next();
    if (err.type === "entity.parse.failed") {
      return res.status(400).json({ success: false, code: "invalid_payload", error: "Body is not valid JSON." });
    }
    if (err.type === "entity.too.large") {
      return res.status(413).json({ success: false, code: "payload_too_large", error: "Payload too large (max 5 MB per request). Please contact Skyrina." });
    }
    return next(err);
  });

  // Transfers pushed by Skytex, newest first, with how their rolls are doing.
  //   GET /skytex/transfers?days=90
  app.get(`${BASE}/skytex/transfers`, authenticateToken, withClient(async (req, res, client) => {
    const days = Math.max(1, Math.min(3650, parseInt(req.query.days, 10) || 90));
    const { rows } = await client.query(
      `SELECT t.transfer_id, t.event, t.first_received_at, t.last_received_at, t.times_received, t.roll_count,
              t.last_result,
              COUNT(r.id)::int AS rolls,
              COUNT(r.id) FILTER (WHERE r.status = 'requested')::int AS en_skytex,
              COUNT(r.id) FILTER (WHERE r.status = 'assigned')::int AS reserved,
              COUNT(r.id) FILTER (WHERE r.status IN ('arrived','temporary','in_stock','at_inspection','returned'))::int AS received,
              COUNT(r.id) FILTER (WHERE r.status = 'cancelled')::int AS cancelled,
              COALESCE(SUM(r.yards) FILTER (WHERE r.status <> 'cancelled'), 0) AS yards,
              to_char(MIN(r.arrival_date) FILTER (WHERE r.status IN ('requested','assigned')), 'YYYY-MM-DD') AS next_delivery,
              COUNT(r.id) FILTER (WHERE r.status IN ('requested','assigned') AND r.arrival_date + ${TRANSIT_DAYS} < CURRENT_DATE)::int AS overdue,
              string_agg(DISTINCT r.po_number, ', ') AS po_numbers
         FROM fabric_skytex_transfers t
         LEFT JOIN fabric_rolls r ON r.transfer_id = t.transfer_id
        WHERE t.last_received_at >= now() - make_interval(days => $1)
           OR EXISTS (SELECT 1 FROM fabric_rolls p WHERE p.transfer_id = t.transfer_id AND p.status IN ('requested','assigned'))
        GROUP BY t.transfer_id
        ORDER BY t.last_received_at DESC
        LIMIT 500`,
      [days]
    );
    res.json({
      success: true, days,
      transfers: rows.map((x) => ({ ...x, yards: Number(x.yards), warnings: (x.last_result?.warnings || []).length })),
    });
  }));

  // The rolls of one transfer (every status, including cancelled).
  app.get(`${BASE}/skytex/transfers/:id/rolls`, authenticateToken, withClient(async (req, res, client) => {
    const t = await client.query(`SELECT transfer_id, event, last_result FROM fabric_skytex_transfers WHERE transfer_id = $1`, [req.params.id]);
    if (!t.rows.length) return fail(res, 404, "Transferencia no encontrada.");
    const { rows } = await client.query(
      `${ROLL_SELECT} WHERE r.transfer_id = $1 ORDER BY r.po_number NULLS LAST, r.roll_no`, [req.params.id]
    );
    res.json({ success: true, transfer: t.rows[0], rolls: rows });
  }));

  // ======================================================================
  //  ROLLS
  // ======================================================================

  // GET /rolls?status=in_stock,assigned&q=&containerId=&locationId=&minDays=&inspection=rejected
  app.get(`${BASE}/rolls`, authenticateToken, withClient(async (req, res, client) => {
    const params = [];
    const where = [];
    const statuses = String(req.query.status || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (statuses.length) { params.push(statuses); where.push(`r.status = ANY($${params.length}::text[])`); }
    if (req.query.containerId) { params.push(req.query.containerId); where.push(`r.container_id = $${params.length}`); }
    if (req.query.locationId) { params.push(req.query.locationId); where.push(`r.location_id = $${params.length}`); }
    if (req.query.box) {
      params.push(normBox(req.query.box));
      where.push(`UPPER(b.code) = $${params.length}`);
    }
    if (req.query.inspection) { params.push(req.query.inspection); where.push(`r.inspection_result = $${params.length}`); }
    if (req.query.minDays) {
      params.push(Number(req.query.minDays) || 0);
      where.push(`r.received_at IS NOT NULL AND r.received_at <= now() - ($${params.length} || ' days')::interval`);
    }
    if (str(req.query.q)) {
      params.push(`%${String(req.query.q).trim()}%`);
      const p = `$${params.length}`;
      where.push(`(r.roll_no ILIKE ${p} OR r.po_number ILIKE ${p} OR r.supplier ILIKE ${p} OR r.color ILIKE ${p}
                   OR r.lot ILIKE ${p} OR r.fabric_name ILIKE ${p} OR r.customer ILIKE ${p} OR r.item_sku_code ILIKE ${p}
                   OR b.code ILIKE ${p} OR l.code ILIKE ${p})`);
    }
    const limit = Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 1500));
    const { rows } = await client.query(
      `${ROLL_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY r.updated_at DESC, r.id DESC LIMIT ${limit}`,
      params
    );
    res.json({ success: true, rolls: rows, agingDays: AGING_DAYS });
  }));

  app.get(`${BASE}/rolls/:id/history`, authenticateToken, withClient(async (req, res, client) => {
    const { rows } = await client.query(
      `SELECT m.*,
              NULLIF(concat_ws(' · ', m.from_box_code, lf.code), '') AS from_location,
              NULLIF(concat_ws(' · ', m.to_box_code, lt.code), '') AS to_location,
              u.full_name AS user_name
         FROM fabric_roll_movements m
         LEFT JOIN fabric_locations lf ON lf.id = m.from_location_id
         LEFT JOIN fabric_locations lt ON lt.id = m.to_location_id
         LEFT JOIN users u ON u.id = m.user_id
        WHERE m.roll_id = $1 ORDER BY m.created_at DESC, m.id DESC`,
      [req.params.id]
    );
    res.json({ success: true, history: rows });
  }));

  // Cancel requests that have not arrived yet. Body: { ids }
  app.post(`${BASE}/rolls/cancel`, authenticateToken, withClient(async (req, res, client) => {
    const ids = idList(req.body?.ids);
    if (!ids.length) return fail(res, 400, "Seleccione al menos un rollo.");
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE fabric_rolls SET status = 'cancelled', updated_at = now()
        WHERE id = ANY($1::bigint[]) AND status IN ('requested','assigned')
        RETURNING id, location_id`,
      [ids]
    );
    for (const r of rows) await logMove(client, { rollId: r.id, type: "cancelled", from: r.location_id, userId: req.user?.id });
    await client.query("COMMIT");
    res.json({ success: true, cancelled: rows.length, skipped: ids.length - rows.length });
  }));

  // ======================================================================
  //  CONTAINERS (F01…F80) — shared helpers
  // ======================================================================
  // A container (fabric_boxes) is parked on at most one spot and a spot holds
  // at most one container. Rolls belong to the container (fabric_rolls.box_id);
  // fabric_rolls.location_id / container_id are kept equal to the container's
  // current spot / division so filters and reports keep working.

  const BOX_SELECT = `
    SELECT b.id, b.code, b.location_id, b.placed_at,
           COALESCE(b.capacity, l.capacity) AS capacity,
           l.code AS location_code, l.container_id, c.code AS division_code, c.code AS container_code,
           (SELECT COUNT(*)::int FROM fabric_rolls r WHERE r.box_id = b.id AND r.status = 'in_stock') AS stored,
           (SELECT COUNT(*)::int FROM fabric_rolls r WHERE r.box_id = b.id AND r.status = 'assigned') AS reserved,
           (SELECT COUNT(*)::int FROM fabric_rolls r WHERE r.box_id = b.id AND r.status = 'at_inspection') AS inspection,
           (SELECT COALESCE(SUM(r.yards),0) FROM fabric_rolls r WHERE r.box_id = b.id AND r.status = 'in_stock') AS yards
      FROM fabric_boxes b
      LEFT JOIN fabric_locations  l ON l.id = b.location_id
      LEFT JOIN fabric_containers c ON c.id = l.container_id`;

  const boxInfo = async (client, id) =>
    id ? (await client.query(`${BOX_SELECT} WHERE b.id = $1`, [id])).rows[0] || null : null;

  // Is there room for these rolls in the container? (excludeIds = the rolls being placed)
  async function roomInBox(client, boxId, excludeIds = [], adding = 1) {
    const { rows } = await client.query(
      `SELECT b.id, b.code, COALESCE(b.capacity, l.capacity) AS capacity, b.location_id,
              l.code AS location_code, l.container_id,
              (SELECT COUNT(*)::int FROM fabric_rolls r
                WHERE r.box_id = b.id AND r.status IN ('assigned','in_stock')
                  AND NOT (r.id = ANY($2::bigint[]))) AS used
         FROM fabric_boxes b LEFT JOIN fabric_locations l ON l.id = b.location_id
        WHERE b.id = $1 AND b.is_active`,
      [boxId, excludeIds]
    );
    const B = rows[0];
    if (!B) return { error: "Contenedor no encontrado.", status: 404, code: "no_box" };
    if (!B.location_id) {
      return { error: `${B.code} no tiene lugar registrado. Escanee el lugar donde está y después ${B.code}.`, status: 409, code: "box_unplaced", B };
    }
    if (B.capacity != null && B.used + adding > B.capacity) {
      const free = Math.max(0, B.capacity - B.used);
      return {
        error: free ? `${B.code} solo tiene espacio para ${free} rollo(s).` : `${B.code} está lleno (${B.used}/${B.capacity} rollos). Escanee otro contenedor.`,
        status: 409, code: "location_full", B,
      };
    }
    return { B };
  }

  // Old clients send a spot (locationId); new ones send the container (boxId).
  async function boxIdFrom(client, body) {
    const boxId = parseInt(body?.boxId, 10);
    if (boxId) return boxId;
    const locationId = parseInt(body?.locationId, 10);
    if (!locationId) return null;
    const r = await client.query(`SELECT id FROM fabric_boxes WHERE location_id = $1 AND is_active`, [locationId]);
    return r.rows[0]?.id || null;
  }

  // Reserve (requested/assigned) or relocate (in_stock) rolls into a container.
  // Runs its own transaction. Throws { status } errors.
  async function assignRolls(client, { ids, boxId, userId, inTx = false }) {
    const room = await roomInBox(client, boxId, ids, ids.length);
    if (room.error) throw Object.assign(new Error(room.error), { status: room.status, code: room.code });
    const B = room.B;
    if (!inTx) await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE fabric_rolls r
          SET box_id = $2, location_id = $3, container_id = $4,
              status = CASE WHEN r.status = 'requested' THEN 'assigned' ELSE r.status END,
              location_set_at = now(), updated_at = now()
         FROM (SELECT id, location_id AS old_loc, box_id AS old_box, status AS old_status
                 FROM fabric_rolls WHERE id = ANY($1::bigint[]) FOR UPDATE) prev
        WHERE r.id = prev.id AND prev.old_status IN ('requested','assigned','in_stock')
        RETURNING r.id, prev.old_loc, prev.old_status,
                  (SELECT code FROM fabric_boxes WHERE id = prev.old_box) AS old_box_code`,
      [ids, B.id, B.location_id, B.container_id]
    );
    for (const r of rows) {
      await logMove(client, {
        rollId: r.id,
        type: r.old_status === "in_stock" ? "relocated" : "location_set",
        from: r.old_loc, to: B.location_id, fromBox: r.old_box_code, toBox: B.code, userId,
      });
    }
    if (!inTx) await client.query("COMMIT");
    return { updated: rows.length, skipped: ids.length - rows.length, B };
  }

  // Set (or change) the container of rolls. Body: { ids, boxId } (or legacy { ids, locationId })
  // requested/assigned rolls get reserved there; in_stock rolls are relocated.
  app.post(`${BASE}/rolls/assign-location`, authenticateToken, withClient(async (req, res, client) => {
    const ids = idList(req.body?.ids);
    const boxId = await boxIdFrom(client, req.body);
    if (!ids.length || !boxId) return fail(res, 400, "Seleccione rollos y un contenedor.");
    const r = await assignRolls(client, { ids, boxId, userId: req.user?.id });
    res.json({
      success: true, updated: r.updated, skipped: r.skipped,
      box: await boxInfo(client, boxId),
      location: { id: r.B.location_id, code: r.B.location_code, box_id: r.B.id, box_code: r.B.code },
    });
  }));

  // Move rolls between containers with the scanner (Ubicaciones › Mover rollos).
  //   1. Scan the DESTINATION container (F12) — or its spot (A05).
  //   2. Scan rolls: each one moves there right away (in_stock → relocated,
  //      assigned → its reservation changes).
  // Body: { raw, boxId? }  → { kind: "box", box } | { kind: "roll", roll, from, box, duplicate? }
  // A container/spot scanned at any time becomes the new destination.
  app.post(`${BASE}/rolls/move-scan`, authenticateToken, withClient(async (req, res, client) => {
    const raw = String(req.body?.raw ?? "");
    if (!cleanScan(raw)) return fail(res, 400, "No se pudo leer el código.");

    // With a destination chosen, rolls are expected: roll A01 wins over spot A01.
    const hit = await classifyScan(client, raw, null, !!parseInt(req.body?.boxId, 10));
    if (hit?.kind === "invalid_box") return fail(res, 409, hit.error);
    if (hit?.kind === "box" || hit?.kind === "location") {
      const B = hit.kind === "box" ? hit.box : hit.location.box_id ? await boxInfo(client, hit.location.box_id) : null;
      if (!B) return fail(res, 409, `El lugar ${hit.location.code} no tiene contenedor. Escanee el contenedor de destino.`);
      if (!B.location_id) {
        return fail(res, 409, `${B.code} no tiene lugar registrado. Regístrelo en «Con escáner» (lugar → contenedor) antes de meterle rollos.`);
      }
      return res.json({ success: true, kind: "box", box: B });
    }

    const boxId = parseInt(req.body?.boxId, 10);
    if (!boxId) return fail(res, 400, "Escanee primero el contenedor de destino (F01) o su lugar (A01).", { code: "no_box" });

    const f = await findScannedRoll(client, raw);
    if (f.error) return fail(res, f.status || 400, f.error);
    if (!f.rows.length) return fail(res, 404, `No existe el rollo ${f.scan.roll_no}.`);
    const roll = f.rows.find((r) => ["in_stock", "assigned"].includes(r.status)) || f.rows[0];
    if (String(roll.box_id) === String(boxId) && ["in_stock", "assigned"].includes(roll.status)) {
      return res.json({ success: true, kind: "roll", duplicate: true, roll, box: await boxInfo(client, boxId) });
    }
    if (roll.status === "at_inspection") return fail(res, 409, `${roll.roll_no} está en inspección. Muévalo cuando regrese.`);
    if (["arrived", "temporary"].includes(roll.status)) return fail(res, 409, `${roll.roll_no} aún no se guarda. Guárdelo en Recepción.`);
    if (!["in_stock", "assigned"].includes(roll.status)) return fail(res, 409, `${roll.roll_no} no está en inventario (estado «${roll.status}»).`);

    const from = { box_id: roll.box_id || null, box_code: roll.box_code || null, location_code: roll.location_code || null };
    await assignRolls(client, { ids: [roll.id], boxId, userId: req.user?.id });
    const fresh = await client.query(`${ROLL_SELECT} WHERE r.id = $1`, [roll.id]);
    res.json({ success: true, kind: "roll", roll: fresh.rows[0], from, box: await boxInfo(client, boxId) });
  }));

  // ======================================================================
  //  SCANNING: Lugar (A01) → Contenedor (F33) → Rollos
  // ======================================================================

  // Spot label → spot id. Accepts "A01", "a-01", division+code or a custom qr_code.
  async function resolveLocation(client, text, norm) {
    const { rows } = await client.query(
      `SELECT l.id
         FROM fabric_locations l
         JOIN fabric_containers c ON c.id = l.container_id AND c.is_active
        WHERE UPPER(l.qr_code) = UPPER($1)
           OR regexp_replace(UPPER(l.code), '[^A-Z0-9]', '', 'g') = $2
           OR regexp_replace(UPPER(c.code || l.code), '[^A-Z0-9]', '', 'g') = $2
        ORDER BY (UPPER(l.qr_code) = UPPER($1)) DESC NULLS LAST, l.id
        LIMIT 1`,
      [text, norm]
    );
    return rows[0]?.id || null;
  }

  async function locationInfo(client, id) {
    const { rows } = await client.query(
      `SELECT l.id, l.code, l.container_id, c.code AS container_code, c.code AS division_code, c.name AS container_name,
              b.id AS box_id, b.code AS box_code, COALESCE(b.capacity, l.capacity) AS capacity,
              (SELECT COUNT(*)::int FROM fabric_rolls r WHERE r.location_id = l.id AND r.status = 'in_stock') AS stored,
              (SELECT COUNT(*)::int FROM fabric_rolls r WHERE r.location_id = l.id AND r.status = 'assigned') AS reserved,
              (SELECT COALESCE(SUM(r.yards),0) FROM fabric_rolls r WHERE r.location_id = l.id AND r.status = 'in_stock') AS yards
         FROM fabric_locations l
         JOIN fabric_containers c ON c.id = l.container_id
         LEFT JOIN fabric_boxes b ON b.location_id = l.id AND b.is_active
        WHERE l.id = $1`,
      [id]
    );
    return rows[0] || null;
  }

  // What is this code? → { kind: "box", box } | { kind: "location", location }
  //                     | { kind: "unknown_box", code } (only when expect = "box")
  //                     | null (treat it as a roll barcode)
  async function classifyCode(client, raw, expect) {
    // A label printed with a custom QR text (fabric_locations.qr_code) wins.
    const whole = cleanScan(raw);
    if (whole && whole.length <= 120) {
      const q = await client.query(`SELECT id FROM fabric_locations WHERE UPPER(qr_code) = UPPER($1) LIMIT 1`, [whole]);
      if (q.rows.length) return { kind: "location", location: await locationInfo(client, q.rows[0].id) };
    }
    const cands = labelCandidates(raw, expect);
    for (const c of cands) {
      const text = c.code;
      const norm = text.toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (!norm || /^\d{6,}$/.test(norm)) continue; // long numbers are roll barcodes
      const code = normBox(text);
      if (c.kind !== "spot") {
        const b = await client.query(
          `SELECT id FROM fabric_boxes
            WHERE is_active AND (UPPER(code) = $1 OR regexp_replace(UPPER(code), '[^A-Z0-9]', '', 'g') = $2)
            LIMIT 1`,
          [code, norm]
        );
        if (b.rows.length) return { kind: "box", box: await boxInfo(client, b.rows[0].id) };
      }
      if (c.kind !== "box") {
        const loc = await resolveLocation(client, text, norm);
        if (loc) return { kind: "location", location: await locationInfo(client, loc) };
      }
    }
    if (expect === "box") {
      const c = cands.find((x) => /^[A-Z]{1,4}\d{1,4}$/.test(normBox(x.code) || ""));
      if (c) {
        const code = normBox(c.code);
        return { kind: "invalid_box", code, error: `${code} no es uno de los ${BOX_COUNT} contenedores (${BOX_CATALOG.first}–${BOX_CATALOG.last}).` };
      }
    }
    return null;
  }

  // A plain code like «A01» can be a spot label (division A, spot 01) and also a
  // roll number: some suppliers (Sabrina) number rolls A01, A02… When the screen
  // is waiting for rolls (preferRoll), an existing roll with that number wins
  // over the spot. Labels that say what they are — QR with JSON/URL keys, the
  // spot's own qr_code text, a container code (F01…) — are always labels.
  // → the label (box / location / invalid_box), or null = read it as a roll.
  async function classifyScan(client, raw, expect, preferRoll) {
    const hit = await classifyCode(client, raw, expect);
    if (!hit || !preferRoll || hit.kind !== "location") return hit;
    if (labelCandidates(raw, expect).some((c) => c.kind)) return hit;
    const whole = cleanScan(raw);
    const q = await client.query(`SELECT 1 FROM fabric_locations WHERE UPPER(qr_code) = UPPER($1) LIMIT 1`, [whole]);
    if (q.rows.length) return hit;
    const f = await findScannedRoll(client, raw);
    return !f.error && f.rows.length ? null : hit;
  }

  // Scanner test: what did the PDA send and what does the system understand?
  // Nothing is saved. Body: { raw, expect? }
  app.post(`${BASE}/scan-test`, authenticateToken, withClient(async (req, res, client) => {
    const raw = String(req.body?.raw ?? "");
    const hit = await classifyCode(client, raw, req.body?.expect);
    let roll = null;
    if (!hit) {
      const f = await findScannedRoll(client, raw);
      roll = f.error ? { error: f.error } : { roll_no: f.scan.roll_no, found: f.rows.length, status: f.rows[0]?.status || null };
    }
    res.json({
      success: true,
      cleaned: cleanScan(raw),
      candidates: labelCandidates(raw, req.body?.expect).map((c) => c.code),
      kind: hit?.kind || (roll && !roll.error ? "roll" : "unknown"),
      box: hit?.box ? { code: hit.box.code, location_code: hit.box.location_code } : null,
      location: hit?.location ? { code: hit.location.code, box_code: hit.location.box_code } : null,
      invalid: hit?.kind === "invalid_box" ? hit.error : null,
      roll,
    });
  }));

  // Finds the roll behind a scanned barcode. → { scan, rows } | { error }
  async function findScannedRoll(client, raw, statusSql = `r.status <> 'cancelled'`) {
    const scan = parseRollScan(raw);
    if (!scan) return { error: "No se pudo leer el código del rollo.", status: 400 };
    const params = [scan.roll_no.toUpperCase()];
    let extra = "";
    if (scan.supplier_code) { params.push(scan.supplier_code.toUpperCase()); extra = ` AND (UPPER(r.supplier_code) = $2 OR r.source = 'scan')`; }
    const found = await client.query(
      `${ROLL_SELECT} WHERE UPPER(r.roll_no) = $1${extra} AND ${statusSql} ORDER BY r.id DESC`,
      params
    );
    return { scan, rows: found.rows };
  }

  // Receive one scanned roll into the active container. Returns { status, body }.
  async function receiveRoll(client, { raw, boxId, allowUnrequested, userId, inTx = false }) {
    const f = await findScannedRoll(client, raw);
    if (f.error) return { status: f.status, body: { success: false, error: f.error } };
    const { scan } = f;
    if (!boxId) {
      return { status: 409, body: { success: false, code: "no_box", error: "Escanee primero el lugar (A01) y después el contenedor (F01)." } };
    }

    // Not requested from Skytex: register it right here if allowed.
    if (!f.rows.length) {
      if (!allowUnrequested) {
        return { status: 404, body: { success: false, code: "not_requested", rollNo: scan.roll_no,
          error: `El rollo ${scan.roll_no} no fue solicitado a Skytex.` } };
      }
      const room = await roomInBox(client, boxId);
      if (room.error) return { status: room.status, body: { success: false, code: room.code, error: room.error } };
      if (!inTx) await client.query("BEGIN");
      const ins = await client.query(
        `INSERT INTO fabric_rolls (skytex_key, roll_no, supplier_code, raw, status, source, box_id, container_id, location_id,
                                   received_at, received_by, requested_by, location_set_at)
         VALUES ($1, $2, $3, $4, 'in_stock', 'scan', $5, $6, $7, now(), $8, $8, now())
         ON CONFLICT (skytex_key) DO UPDATE
           SET status = 'in_stock', box_id = EXCLUDED.box_id, container_id = EXCLUDED.container_id,
               location_id = EXCLUDED.location_id, received_at = now(), received_by = EXCLUDED.received_by, updated_at = now()
         RETURNING id`,
        [`SCAN|${scan.roll_no.toUpperCase()}`, scan.roll_no, scan.supplier_code, JSON.stringify({ scanned: scan.raw }),
         room.B.id, room.B.container_id, room.B.location_id, userId ?? null]
      );
      await logMove(client, { rollId: ins.rows[0].id, type: "received", to: room.B.location_id, toBox: room.B.code, reason: "Sin solicitud a Skytex", userId });
      if (!inTx) await client.query("COMMIT");
      const fresh = await client.query(`${ROLL_SELECT} WHERE r.id = $1`, [ins.rows[0].id]);
      return { status: 200, body: { success: true, duplicate: false, unrequested: true, roll: fresh.rows[0] } };
    }

    // arrived / temporary: already scanned at the dock (Recepción step 1) → stored here.
    const pending = f.rows.filter((r) => ["requested", "assigned", "arrived", "temporary"].includes(r.status));
    if (!pending.length) {
      const r = f.rows[0];
      const where = r.box_code ? ` en ${r.box_code}${r.location_code ? ` (${r.location_code})` : ""}` : r.location_code ? ` en ${r.location_code}` : "";
      return { status: 200, body: { success: true, duplicate: true, roll: r,
        message: r.status === "in_stock" ? `Este rollo ya está guardado${where}.` : `El rollo ya está en estado «${r.status}».` } };
    }
    if (pending.length > 1) {
      return { status: 409, body: { success: false, error: `Hay ${pending.length} rollos ${scan.roll_no} de distintos proveedores. Escanee el código completo.` } };
    }
    const roll = pending[0];
    const room = await roomInBox(client, boxId, [roll.id]);
    if (room.error) return { status: room.status, body: { success: false, code: room.code, error: room.error } };

    if (!inTx) await client.query("BEGIN");
    await client.query(
      `UPDATE fabric_rolls
          SET status = 'in_stock', box_id = $2, location_id = $3, container_id = $4,
              received_at = now(), received_by = $5, updated_at = now()
        WHERE id = $1`,
      [roll.id, room.B.id, room.B.location_id, room.B.container_id, userId ?? null]
    );
    const moved = !!(roll.box_id && String(roll.box_id) !== String(room.B.id));
    await logMove(client, {
      rollId: roll.id, type: "received",
      from: moved ? roll.location_id : null, fromBox: moved ? roll.box_code : null,
      to: room.B.location_id, toBox: room.B.code, reference: roll.po_number, userId,
    });
    if (!inTx) await client.query("COMMIT");
    const fresh = await client.query(`${ROLL_SELECT} WHERE r.id = $1`, [roll.id]);
    return { status: 200, body: { success: true, duplicate: false, roll: fresh.rows[0], movedFromAssigned: moved, reservedIn: moved ? roll.box_code : null } };
  }

  // Reserve one scanned (requested) roll in the active container.
  async function reserveRoll(client, { raw, boxId, userId, inTx = false }) {
    const f = await findScannedRoll(client, raw);
    if (f.error) return { status: f.status, body: { success: false, error: f.error } };
    if (!boxId) {
      return { status: 409, body: { success: false, code: "no_box", error: "Escanee primero el lugar (A01) y después el contenedor (F01)." } };
    }
    if (!f.rows.length) {
      return { status: 404, body: { success: false, code: "not_requested", rollNo: f.scan.roll_no,
        error: `El rollo ${f.scan.roll_no} no ha sido solicitado a Skytex.` } };
    }
    const pending = f.rows.filter((r) => ["requested", "assigned"].includes(r.status));
    if (!pending.length) {
      const r = f.rows[0];
      return { status: 200, body: { success: true, duplicate: true, roll: r,
        message: r.status === "in_stock"
          ? `${r.roll_no} ya llegó y está guardado en ${r.box_code || r.location_code || "—"}.`
          : `El rollo ya está en estado «${r.status}».` } };
    }
    if (pending.length > 1) {
      return { status: 409, body: { success: false, error: `Hay ${pending.length} rollos ${f.scan.roll_no} de distintos proveedores. Escanee el código completo.` } };
    }
    const roll = pending[0];
    if (roll.status === "assigned" && String(roll.box_id) === String(boxId)) {
      return { status: 200, body: { success: true, duplicate: true, roll, message: `${roll.roll_no} ya está reservado en ${roll.box_code}.` } };
    }
    let r;
    try {
      r = await assignRolls(client, { ids: [roll.id], boxId, userId, inTx });
    } catch (e) {
      if (!e.status) throw e;
      return { status: e.status, body: { success: false, code: e.code, error: e.message } };
    }
    if (!r.updated) return { status: 409, body: { success: false, error: "El rollo cambió de estado. Actualice e intente de nuevo." } };
    const fresh = await client.query(`${ROLL_SELECT} WHERE r.id = $1`, [roll.id]);
    return { status: 200, body: { success: true, duplicate: false, roll: fresh.rows[0], changedFrom: roll.status === "assigned" ? roll.box_code : null } };
  }

  // One endpoint for every label the PDA reads.
  //   Body: { raw, boxId?, expect?, allowUnrequested?, check? }
  //   • spot label (A01)      → { kind: "location", location }
  //   • container label (F33) → { kind: "box", box }   (unknown code + expect "box" → { kind: "unknown_box", code })
  //   • roll barcode          → roll received into boxId → { kind: "roll", roll, box }
  //     With check: true nothing is saved: the roll is validated exactly as it
  //     would be saved (same code, rolled back) so the PDA can build a list and
  //     save it with /scan-batch.
  // /reserve-scan is the same, but a roll is RESERVED in boxId (before arrival).
  const MAX_BATCH = 40;
  const runRoll = (client, mode, { raw, boxId, allowUnrequested, userId, inTx }) =>
    mode === "reserve"
      ? reserveRoll(client, { raw, boxId, userId, inTx })
      : receiveRoll(client, { raw, boxId, allowUnrequested, userId, inTx });

  const scanHandler = (mode) => withClient(async (req, res, client) => {
    const raw = str(req.body?.raw);
    if (!raw) return fail(res, 400, "Código vacío.");
    // With a container chosen, rolls are expected: roll A01 wins over spot A01.
    const hit = await classifyScan(client, raw, req.body?.expect, !!(req.body?.boxId || req.body?.locationId));
    if (hit) return res.json({ success: true, ...hit });
    const boxId = await boxIdFrom(client, req.body);
    const args = { raw, boxId, allowUnrequested: req.body?.allowUnrequested === true, userId: req.user?.id };
    let r;
    if (req.body?.check === true) {
      await client.query("BEGIN");
      try { r = await runRoll(client, mode, { ...args, inTx: true }); }
      finally { await client.query("ROLLBACK"); }
      r.body.check = true;
      // Already counted in this container (reserved/stored there)? Then saving it
      // does not take extra space.
      if (r.body.roll?.id) {
        const before = await client.query(`SELECT box_id, status FROM fabric_rolls WHERE id = $1`, [r.body.roll.id]);
        const b0 = before.rows[0];
        r.body.takesSpace = !(b0 && String(b0.box_id) === String(boxId) && ["assigned", "in_stock"].includes(b0.status));
      }
    } else {
      r = await runRoll(client, mode, args);
      if (r.body.success && r.body.roll?.box_id) r.body.box = await boxInfo(client, r.body.roll.box_id);
    }
    res.status(r.status).json({ kind: "roll", ...r.body });
  });
  app.post(`${BASE}/scan`, authenticateToken, scanHandler("receive"));
  app.post(`${BASE}/reserve-scan`, authenticateToken, scanHandler("reserve"));

  // Save a list of scanned rolls (1–40) into one container, all together.
  //   Body: { mode: "receive"|"reserve", boxId, rolls: [{ raw, allowUnrequested? }] }
  //   All or nothing: if any roll fails, nothing is saved and every roll comes
  //   back with its own result so the PDA can show which ones to fix.
  //   Rolls that were already saved there count as duplicates, not errors.
  app.post(`${BASE}/scan-batch`, authenticateToken, withClient(async (req, res, client) => {
    const mode = req.body?.mode === "reserve" ? "reserve" : "receive";
    const items = (Array.isArray(req.body?.rolls) ? req.body.rolls : [])
      .map((x) => (typeof x === "string" ? { raw: x } : x))
      .map((x) => ({ raw: str(x?.raw), allowUnrequested: x?.allowUnrequested === true }))
      .filter((x) => x.raw);
    if (!items.length) return fail(res, 400, "No hay rollos que guardar.");
    if (items.length > MAX_BATCH) return fail(res, 400, `Máximo ${MAX_BATCH} rollos por guardado.`);
    const boxId = await boxIdFrom(client, req.body);
    if (!boxId) return fail(res, 400, "Escanee primero el lugar y el contenedor.");

    await client.query("BEGIN");
    const results = [];
    const seen = new Set();
    for (const it of items) {
      const r = await runRoll(client, mode, { raw: it.raw, boxId, allowUnrequested: it.allowUnrequested, userId: req.user?.id, inTx: true });
      const b = r.body;
      const key = b.roll?.id;
      const repeated = key && seen.has(String(key));
      if (key) seen.add(String(key));
      results.push({
        raw: it.raw,
        ok: !!b.success && !b.duplicate,
        duplicate: !!b.duplicate || repeated,
        error: b.success ? null : b.error,
        code: b.code || null,
        message: b.message || null,
        roll: b.roll || null,
      });
    }
    const failed = results.filter((x) => x.error);
    if (failed.length) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        success: false,
        error: `${failed.length} rollo(s) con problema. No se guardó ninguno: quítelos de la lista o corríjalos y vuelva a guardar.`,
        results,
      });
    }
    await client.query("COMMIT");
    res.json({
      success: true,
      saved: results.filter((x) => x.ok).length,
      duplicates: results.filter((x) => x.duplicate).length,
      results,
      box: await boxInfo(client, boxId),
    });
  }));

  // Roll-only receive (kept for compatibility). Body: { raw, boxId | locationId, allowUnrequested? }
  app.post(`${BASE}/scan-in`, authenticateToken, withClient(async (req, res, client) => {
    const r = await receiveRoll(client, {
      raw: req.body?.raw,
      boxId: await boxIdFrom(client, req.body),
      allowUnrequested: req.body?.allowUnrequested === true,
      userId: req.user?.id,
    });
    res.status(r.status).json(r.body);
  }));

  // Rolls in one container (newest first) + its counters.
  // ?include=inspection also lists its rolls that are out at inspection.
  app.get(`${BASE}/boxes/:id/rolls`, authenticateToken, withClient(async (req, res, client) => {
    const info = await boxInfo(client, req.params.id);
    if (!info) return fail(res, 404, "Contenedor no encontrado.");
    const statuses = req.query.include === "inspection" ? ["in_stock", "assigned", "at_inspection"] : ["in_stock", "assigned"];
    const { rows } = await client.query(
      `${ROLL_SELECT} WHERE r.box_id = $1 AND r.status = ANY($2::text[])
       ORDER BY (r.status = 'in_stock') DESC, COALESCE(r.received_at, r.location_set_at) DESC NULLS LAST, r.id DESC`,
      [req.params.id, statuses]
    );
    res.json({ success: true, box: info, rolls: rows, agingDays: AGING_DAYS });
  }));

  // Rolls stored on one spot (kept for compatibility).
  app.get(`${BASE}/locations/:id/rolls`, authenticateToken, withClient(async (req, res, client) => {
    const info = await locationInfo(client, req.params.id);
    if (!info) return fail(res, 404, "Ubicación no encontrada.");
    const { rows } = await client.query(
      `${ROLL_SELECT} WHERE r.location_id = $1 AND r.status IN ('in_stock','assigned')
       ORDER BY (r.status = 'in_stock') DESC, r.received_at DESC NULLS LAST, r.id DESC`,
      [req.params.id]
    );
    res.json({ success: true, location: info, rolls: rows });
  }));

  // Undo a receipt scanned by mistake (only while still in stock).
  app.post(`${BASE}/rolls/:id/undo-receive`, authenticateToken, withClient(async (req, res, client) => {
    await client.query("BEGIN");
    // Scanned at the dock first (arrived_at set) → back to «Asignar a contenedor»,
    // out of the container. Otherwise → reserved in its container, as before.
    const { rows } = await client.query(
      `UPDATE fabric_rolls r
          SET status       = CASE WHEN r.arrived_at IS NOT NULL THEN 'arrived' ELSE 'assigned' END,
              box_id       = CASE WHEN r.arrived_at IS NOT NULL THEN NULL ELSE r.box_id END,
              location_id  = CASE WHEN r.arrived_at IS NOT NULL THEN NULL ELSE r.location_id END,
              container_id = CASE WHEN r.arrived_at IS NOT NULL THEN NULL ELSE r.container_id END,
              received_at = NULL, received_by = NULL, updated_at = now()
         FROM (SELECT id, location_id AS old_loc, box_id AS old_box FROM fabric_rolls WHERE id = $1 FOR UPDATE) prev
        WHERE r.id = prev.id AND r.status = 'in_stock'
        RETURNING r.id, r.status, prev.old_loc, (SELECT code FROM fabric_boxes WHERE id = prev.old_box) AS old_box_code`,
      [req.params.id]
    );
    if (!rows.length) { await client.query("ROLLBACK"); return fail(res, 409, "Solo se puede deshacer un rollo que sigue en inventario."); }
    await logMove(client, { rollId: rows[0].id, type: "receive_undone", from: rows[0].old_loc, fromBox: rows[0].old_box_code, userId: req.user?.id });
    await client.query("COMMIT");
    res.json({ success: true, status: rows[0].status });
  }));

  // Resolve a scanned code to a roll (used by the inspection send screen).
  app.post(`${BASE}/lookup`, authenticateToken, withClient(async (req, res, client) => {
    const scan = parseRollScan(req.body?.raw);
    if (!scan) return fail(res, 400, "No se pudo leer el código.");
    const params = [scan.roll_no.toUpperCase()];
    let extra = "";
    if (scan.supplier_code) { params.push(scan.supplier_code.toUpperCase()); extra = ` AND UPPER(r.supplier_code) = $2`; }
    const { rows } = await client.query(
      `${ROLL_SELECT} WHERE UPPER(r.roll_no) = $1${extra} AND r.status <> 'cancelled' ORDER BY r.id DESC`,
      params
    );
    if (!rows.length) return fail(res, 404, `No existe el rollo ${scan.roll_no}.`);
    res.json({ success: true, rolls: rows });
  }));

  // ======================================================================
  //  RECEPCIÓN: 1 Escanear rollos → 2 Asignar a contenedor → 3 Lugar temporal
  // ======================================================================
  //   1  POST /reception/arrive        a roll that arrived (Skytex list or any roll)
  //                                    → 'arrived'. Saved on every scan.
  //   2  POST /rolls/put-away          selected 'arrived'/'temporary' rolls → one
  //                                    container (spot + container scanned) → 'in_stock'
  //   3  POST /rolls/to-temporary      no container with room: 'arrived' → 'temporary',
  //                                    with a required reason and an optional place
  //      POST /reception/identify      what is this code? (spot, container or roll); saves nothing
  //      GET  /reception               everything the screen shows
  const MAX_PUTAWAY = 500;

  const arrivedMessage = (r) => ({
    arrived: `${r.roll_no} ya se escaneó. Falta asignarlo a un contenedor.`,
    temporary: `${r.roll_no} ya llegó y está en el lugar temporal${r.temp_place ? ` «${r.temp_place}»` : ""}.`,
    in_stock: `${r.roll_no} ya está guardado en ${r.box_code || "—"}${r.location_code ? ` (${r.location_code})` : ""}.`,
    at_inspection: `${r.roll_no} está en inspección.`,
    returned: `${r.roll_no} fue devuelto al proveedor.`,
  }[r.status] || `El rollo ${r.roll_no} está en estado «${r.status}».`);

  // ?date=YYYY-MM-DD → the PDA's «today» for the scanned-today list.
  app.get(`${BASE}/reception`, authenticateToken, withClient(async (req, res, client) => {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : new Date().toISOString().slice(0, 10);
    const expected = await client.query(
      `${ROLL_SELECT} WHERE r.status IN ('requested','assigned') ORDER BY r.po_number NULLS LAST, r.roll_no LIMIT 3000`
    );
    const arrived = await client.query(
      `${ROLL_SELECT} WHERE r.status = 'arrived' ORDER BY r.arrived_at DESC NULLS LAST, r.id DESC LIMIT 2000`
    );
    const temporary = await client.query(
      `${ROLL_SELECT} WHERE r.status = 'temporary' ORDER BY r.temp_at NULLS LAST, r.id LIMIT 2000`
    );
    const today = await client.query(
      `${ROLL_SELECT} WHERE r.arrived_at::date = $1::date AND r.status <> 'cancelled'
        ORDER BY r.arrived_at DESC, r.id DESC LIMIT 2000`,
      [day]
    );
    // Free room in the containers that are on a spot (the same count roomInBox uses).
    const roomy = await client.query(
      `SELECT * FROM (
         SELECT b.id, b.code, l.code AS location_code,
                GREATEST(COALESCE(b.capacity, l.capacity, 0)
                  - (SELECT COUNT(*) FROM fabric_rolls r WHERE r.box_id = b.id AND r.status IN ('assigned','in_stock')), 0)::int AS free
           FROM fabric_boxes b JOIN fabric_locations l ON l.id = b.location_id
          WHERE b.is_active) x
        ORDER BY x.free DESC, x.code`
    );
    const withRoom = roomy.rows.filter((b) => b.free > 0);
    const places = await client.query(
      `SELECT temp_place AS place FROM fabric_rolls
        WHERE temp_place IS NOT NULL AND temp_at >= now() - interval '90 days'
        GROUP BY temp_place ORDER BY MAX(temp_at) DESC LIMIT 8`
    );
    // Who sent the packing lists loaded lately (for the origin question and the
    // filter of the «Lista general»).
    const origins = await client.query(
      `SELECT list_origin AS origin,
              COUNT(*) FILTER (WHERE status IN ('requested','assigned'))::int AS pending,
              MAX(list_loaded_at) AS last_loaded_at
         FROM fabric_rolls
        WHERE list_origin IS NOT NULL AND list_loaded_at >= now() - interval '365 days'
        GROUP BY list_origin ORDER BY MAX(list_loaded_at) DESC LIMIT 20`
    );
    res.json({
      success: true, date: day,
      expected: expected.rows, arrived: arrived.rows, temporary: temporary.rows, today: today.rows,
      origins: origins.rows,
      space: {
        placed: roomy.rows.length,
        withRoom: withRoom.length,
        free: withRoom.reduce((s, b) => s + b.free, 0),
        boxes: withRoom.slice(0, 8),
      },
      places: places.rows.map((p) => p.place),
      maxPutAway: MAX_PUTAWAY,
    });
  }));

  // Step 1. Body: { raw, allowUnrequested? }
  //   → { roll, unrequested?, reservedIn? } | { duplicate: true, roll, message }
  //   → 404 code "not_requested" when the roll is not on the Skytex list
  app.post(`${BASE}/reception/arrive`, authenticateToken, withClient(async (req, res, client) => {
    const raw = str(req.body?.raw);
    if (!raw) return fail(res, 400, "Código vacío.");
    // Only rolls are scanned here: roll A01 on a list wins over spot A01.
    const label = await classifyScan(client, raw, null, true);
    if (label && (label.kind === "box" || label.kind === "location")) {
      const what = label.kind === "box" ? `del contenedor ${label.box.code}` : `del lugar ${label.location.code}`;
      const hint = label.kind === "location" && !labelCandidates(raw, null).some((c) => c.kind)
        ? ` Si es un rollo con ese número, cargue primero su lista de empaque.` : "";
      return fail(res, 409, `Esa es la etiqueta ${what}. Aquí solo se escanean rollos; el contenedor se elige en «Asignar a contenedor».${hint}`, { code: "label" });
    }
    const f = await findScannedRoll(client, raw);
    if (f.error) return fail(res, f.status, f.error);
    const { scan } = f;
    const userId = req.user?.id ?? null;

    // Not on the Skytex list.
    if (!f.rows.length) {
      if (req.body?.allowUnrequested !== true) {
        return fail(res, 404, `El rollo ${scan.roll_no} no está en la lista de Skytex.`, { code: "not_requested", rollNo: scan.roll_no });
      }
      await client.query("BEGIN");
      const ins = await client.query(
        `INSERT INTO fabric_rolls (skytex_key, roll_no, supplier_code, raw, status, source, arrived_at, arrived_by, requested_by)
         VALUES ($1, $2, $3, $4, 'arrived', 'scan', now(), $5, $5)
         ON CONFLICT (skytex_key) DO UPDATE
           SET status = 'arrived', box_id = NULL, container_id = NULL, location_id = NULL,
               arrived_at = now(), arrived_by = EXCLUDED.arrived_by,
               received_at = NULL, received_by = NULL, updated_at = now()
         WHERE fabric_rolls.status = 'cancelled'
         RETURNING id`,
        [`SCAN|${scan.roll_no.toUpperCase()}`, scan.roll_no, scan.supplier_code, JSON.stringify({ scanned: scan.raw }), userId]
      );
      if (!ins.rows.length) {
        await client.query("ROLLBACK");
        return fail(res, 409, `El rollo ${scan.roll_no} ya está registrado. Actualice la pantalla.`);
      }
      await logMove(client, { rollId: ins.rows[0].id, type: "arrived", reason: "Sin solicitud a Skytex", userId });
      await client.query("COMMIT");
      const fresh = await client.query(`${ROLL_SELECT} WHERE r.id = $1`, [ins.rows[0].id]);
      return res.json({ success: true, duplicate: false, unrequested: true, roll: fresh.rows[0] });
    }

    const open = f.rows.filter((r) => ["requested", "assigned"].includes(r.status));
    if (!open.length) {
      const r = f.rows[0];
      return res.json({ success: true, duplicate: true, roll: r, message: arrivedMessage(r) });
    }
    if (open.length > 1) {
      return fail(res, 409, `Hay ${open.length} rollos ${scan.roll_no} de distintos proveedores. Escanee el código completo.`);
    }
    const roll = open[0];
    const reservedIn = roll.status === "assigned" ? roll.box_code || null : null;
    await client.query("BEGIN");
    // The roll leaves its reserved container (it is at the dock now); the code
    // stays in planned_box_code as a hint for step 2.
    const upd = await client.query(
      `UPDATE fabric_rolls
          SET status = 'arrived', arrived_at = now(), arrived_by = $2,
              planned_box_code = COALESCE($3, planned_box_code),
              box_id = NULL, location_id = NULL, container_id = NULL, updated_at = now()
        WHERE id = $1 AND status IN ('requested','assigned')
        RETURNING id`,
      [roll.id, userId, reservedIn]
    );
    if (!upd.rows.length) {
      await client.query("ROLLBACK");
      return fail(res, 409, "El rollo cambió de estado. Actualice e intente de nuevo.");
    }
    await logMove(client, {
      rollId: roll.id, type: "arrived", from: roll.location_id, fromBox: roll.box_code || null,
      reference: roll.po_number, userId,
    });
    await client.query("COMMIT");
    const fresh = await client.query(`${ROLL_SELECT} WHERE r.id = $1`, [roll.id]);
    res.json({ success: true, duplicate: false, roll: fresh.rows[0], reservedIn });
  }));

  // Undo a step-1 scan made by mistake (only while it waits for a container).
  // Skytex roll → back to the Skytex list; roll without request → removed (cancelled).
  app.post(`${BASE}/rolls/:id/undo-arrival`, authenticateToken, withClient(async (req, res, client) => {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE fabric_rolls
          SET status = CASE WHEN source = 'scan' THEN 'cancelled' ELSE 'requested' END,
              arrived_at = NULL, arrived_by = NULL, updated_at = now()
        WHERE id = $1 AND status = 'arrived'
        RETURNING id, status`,
      [req.params.id]
    );
    if (!rows.length) {
      await client.query("ROLLBACK");
      return fail(res, 409, "Solo se puede deshacer un rollo que todavía espera contenedor.");
    }
    await logMove(client, { rollId: rows[0].id, type: "arrival_undone", userId: req.user?.id });
    await client.query("COMMIT");
    res.json({ success: true, status: rows[0].status });
  }));

  // What is this code? Saves nothing. Body: { raw, expect? }
  //   → { kind: "location", location } | { kind: "box", box } | { kind: "invalid_box", error }
  //   → { kind: "roll", rollNo, rolls }   (rolls: every match, any status)
  app.post(`${BASE}/reception/identify`, authenticateToken, withClient(async (req, res, client) => {
    const raw = str(req.body?.raw);
    if (!raw) return fail(res, 400, "Código vacío.");
    // expect "roll": container and spot are chosen, so roll A01 wins over spot A01.
    const expect = req.body?.expect === "roll" ? undefined : req.body?.expect;
    const label = await classifyScan(client, raw, expect, req.body?.expect === "roll");
    if (label) return res.json({ success: true, ...label });
    const f = await findScannedRoll(client, raw);
    if (f.error) return fail(res, f.status, f.error);
    res.json({ success: true, kind: "roll", rollNo: f.scan.roll_no, rolls: f.rows });
  }));

  // ======================================================================
  //  UPLOAD: the roll list in an Excel / CSV file
  // ======================================================================
  // Body: { fileName, firstRow, rows: [[cell, …], …], dryRun }
  //   The screen reads the file (xlsx, xls, csv) and sends its cells.
  //   dryRun (default) → what would happen; nothing is saved.
  //   dryRun false     → the rolls go on the «por llegar» list (status requested,
  //                      the same list the Skytex transfers fill), so the normal
  //                      scan in «Escanear rollos» checks them off.
  // Per roll (matched by supplier code + roll number, like Skytex):
  //   new        → added to the list
  //   update     → already on the list: its data is updated with the file
  //   rerequest  → was cancelled: back on the list
  //   link       → was scanned without a request: gets the file's data
  //   received   → already arrived / in stock: only empty fields are filled
  // 422 code "missing_columns" { missing, found, headerRow } when a column is missing.
  async function planImport(client, items, lock = false) {
    const keys = items.map((it) => it.key);
    const nos = [...new Set(items.map((it) => it.r.roll_no.toUpperCase()))];
    const { rows } = await client.query(
      `SELECT id, skytex_key, UPPER(roll_no) AS rn, UPPER(COALESCE(supplier_code, '')) AS sc, status, source
         FROM fabric_rolls
        WHERE skytex_key = ANY($1::text[]) OR (UPPER(roll_no) = ANY($2::text[]) AND status <> 'cancelled')
        ORDER BY id${lock ? " FOR UPDATE" : ""}`,
      [keys, nos]
    );
    const byKey = new Map(rows.map((x) => [x.skytex_key, x]));
    const byNo = new Map();
    for (const x of rows) if (x.status !== "cancelled") byNo.set(x.rn, [...(byNo.get(x.rn) || []), x]);
    const used = new Set();
    return items.map((it) => {
      const sc = String(it.r.supplier_code || "").trim().toUpperCase();
      const same = (byNo.get(it.r.roll_no.toUpperCase()) || []).filter((x) => !used.has(x.id));
      let hit = byKey.get(it.key);
      let action;
      if (hit && hit.status !== "cancelled") {
        action = hit.source === "scan" ? "link" : ["requested", "assigned"].includes(hit.status) ? "update" : "received";
      } else if (same.some((x) => x.source === "scan")) {
        hit = same.find((x) => x.source === "scan");
        action = "link";
      } else {
        // The same roll registered with or without the supplier code.
        const loose = same.filter((x) => x.source !== "scan" && (!x.sc || !sc || x.sc === sc));
        if (loose.length === 1) {
          hit = loose[0];
          action = ["requested", "assigned"].includes(hit.status) ? "update" : "received";
        } else if (hit) {
          action = "rerequest";
        } else {
          action = "new";
        }
      }
      if (hit) {
        if (used.has(hit.id)) return { ...it, action: "duplicate" };
        used.add(hit.id);
      }
      return { ...it, action, id: hit?.id ?? null, status: hit?.status ?? null };
    });
  }

  // Who sent the packing list. «skytex» / «ray» are written the same way every
  // time; any other name is kept as typed (max 60 characters).
  const cleanOrigin = (v) => {
    const t = String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (!t) return null;
    const k = t.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (k === "skytex") return "Skytex";
    if (k === "ray" || k === "rayfabrics") return "Ray";
    return t;
  };

  // Body: { fileName, firstRow, rows, dryRun, origin }. origin is required to save.
  app.post(`${BASE}/reception/import`, authenticateToken, withClient(async (req, res, client) => {
    const fileName = (str(req.body?.fileName) || "archivo").slice(0, 150);
    const origin = cleanOrigin(req.body?.origin);
    const sheet = readImportSheet(req.body?.rows, Math.max(1, parseInt(req.body?.firstRow, 10) || 1));
    if (sheet.error) return fail(res, sheet.status, sheet.error, sheet.extra || {});
    const dryRun = req.body?.dryRun !== false;
    const userId = req.user?.id ?? null;
    if (!dryRun && !origin) {
      return fail(res, 400, "Indique de quién es la lista de empaque (Skytex, Ray u otro).", { code: "origin_required" });
    }

    if (!dryRun) await client.query("BEGIN");
    const plan = await planImport(client, sheet.items, !dryRun);
    const counts = { new: 0, update: 0, rerequest: 0, link: 0, received: 0, duplicate: 0 };
    for (const p of plan) counts[p.action]++;

    const summary = {
      fileName,
      origin,
      headerRow: sheet.headerRow,
      total: plan.length,
      counts,
      errors: sheet.errors.slice(0, 200),
      errorCount: sheet.errors.length,
      duplicates: [
        ...sheet.duplicates,
        ...plan.filter((p) => p.action === "duplicate").map((p) => ({ row: p.row, roll_no: p.r.roll_no, first: null })),
      ].slice(0, 200),
      extraColumns: sheet.extraColumns,
      format: sheet.format,
    };

    if (dryRun) {
      const byPo = new Map();
      for (const p of plan) {
        if (p.action === "duplicate") continue;
        const k = p.r.po_number || "Sin PO";
        const c = byPo.get(k) || { po: k, rolls: 0, yards: 0 };
        c.rolls++; c.yards += Number(p.r.yards) || 0;
        byPo.set(k, c);
      }
      return res.json({
        success: true, dryRun: true, ...summary,
        yards: plan.reduce((s, p) => s + (p.action === "duplicate" ? 0 : Number(p.r.yards) || 0), 0),
        byPo: [...byPo.values()].sort((a, b) => b.rolls - a.rolls),
        preview: plan.slice(0, 300).map((p) => ({
          row: p.row, action: p.action, status: p.status,
          roll_no: p.r.roll_no, po_number: p.r.po_number, supplier: p.r.supplier || origin,
          supplier_code: p.r.supplier_code || origin,
          fabric_name: p.r.fabric_name, color: p.r.color, lot: p.r.lot, yards: p.r.yards,
        })),
      });
    }

    const reason = `Lista de empaque de ${origin} · archivo «${fileName}»`;
    const vals = (r) => FIELD_KEYS.map((k) => r[k]);
    const sets = (start, fillOnly = false) => FIELD_KEYS
      .map((k, i) => (fillOnly ? `${k} = COALESCE(${k}, $${start + i})` : `${k} = COALESCE($${start + i}, ${k})`))
      .join(", ");
    const saved = { new: 0, update: 0, rerequest: 0, link: 0, received: 0, skipped: 0 };
    const ids = []; // every roll of the file, in file order (for printing its labels)

    for (const p of plan) {
      const { r, key } = p;
      const rawJson = JSON.stringify({ ...p.raw, _archivo: fileName, _renglon: p.row, _origen: origin });
      if (p.action === "duplicate") { saved.skipped++; continue; }
      if (p.action === "new") {
        const cols = ["skytex_key", ...FIELD_KEYS, "raw", "requested_by", "list_origin", "list_file"];
        const ins = await client.query(
          `INSERT INTO fabric_rolls (${cols.join(",")}, list_loaded_at)
           VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")}, now())
           ON CONFLICT (skytex_key) DO NOTHING RETURNING id`,
          [key, ...vals(r), rawJson, userId, origin, fileName]
        );
        if (!ins.rows.length) { saved.skipped++; continue; }
        p.id = ins.rows[0].id;
        await logMove(client, { rollId: ins.rows[0].id, type: "requested", reference: r.po_number, reason, userId });
      } else if (p.action === "update") {
        await client.query(
          `UPDATE fabric_rolls SET ${sets(4)}, list_origin = $2, list_file = $3, list_loaded_at = now(), updated_at = now()
            WHERE id = $1`,
          [p.id, origin, fileName, ...vals(r)]
        );
      } else if (p.action === "rerequest") {
        const upd = await client.query(
          `UPDATE fabric_rolls
              SET ${sets(6)}, raw = $2, status = 'requested', requested_by = $3, requested_at = now(),
                  list_origin = $4, list_file = $5, list_loaded_at = now(),
                  container_id = NULL, location_id = NULL, box_id = NULL, location_set_at = NULL, updated_at = now()
            WHERE id = $1 AND status = 'cancelled' RETURNING id`,
          [p.id, rawJson, userId, origin, fileName, ...vals(r)]
        );
        if (!upd.rows.length) { saved.skipped++; continue; }
        await logMove(client, { rollId: p.id, type: "requested", reference: r.po_number, reason, userId });
      } else if (p.action === "link") {
        // Keeps its own key if another (cancelled) row already uses this one.
        await client.query(
          `UPDATE fabric_rolls
              SET skytex_key = CASE WHEN EXISTS (SELECT 1 FROM fabric_rolls x WHERE x.skytex_key = $2 AND x.id <> $1)
                                    THEN skytex_key ELSE $2 END,
                  raw = $3, source = 'skytex', ${sets(6)},
                  list_origin = $4, list_file = $5, list_loaded_at = now(), updated_at = now()
            WHERE id = $1`,
          [p.id, key, rawJson, origin, fileName, ...vals(r)]
        );
      } else if (p.action === "received") {
        await client.query(
          `UPDATE fabric_rolls SET ${sets(4, true)},
                  list_origin = COALESCE(list_origin, $2), list_file = COALESCE(list_file, $3),
                  list_loaded_at = COALESCE(list_loaded_at, now()), updated_at = now()
            WHERE id = $1`,
          [p.id, origin, fileName, ...vals(r)]
        );
      }
      saved[p.action]++;
      ids.push(p.id);
    }
    // Whoever the packing list belongs to is the supplier and supplier code of its
    // rolls when the file does not bring them (fill-only: a code already on the
    // roll, e.g. from a Skytex transfer, is kept so matching keeps working).
    if (ids.length) {
      await client.query(
        `UPDATE fabric_rolls
            SET supplier      = COALESCE(NULLIF(TRIM(supplier), ''), $2),
                supplier_code = COALESCE(NULLIF(TRIM(supplier_code), ''), $3)
          WHERE id = ANY($1::bigint[])`,
        [ids, origin.slice(0, 150), origin.slice(0, 60)]
      );
    }
    await client.query("COMMIT");
    // The saved rolls with all their data, so the screen can print their labels.
    const fresh = ids.length ? (await client.query(`${ROLL_SELECT} WHERE r.id = ANY($1::bigint[])`, [ids])).rows : [];
    const order = new Map(ids.map((id, i) => [String(id), i]));
    fresh.sort((a, b) => order.get(String(a.id)) - order.get(String(b.id)));
    res.json({
      success: true, dryRun: false, ...summary, saved,
      onList: saved.new + saved.update + saved.rerequest,
      rolls: fresh,
    });
  }));


  // Step 2 (and from step 3). Body: { ids, boxId }. All or nothing.
  app.post(`${BASE}/rolls/put-away`, authenticateToken, withClient(async (req, res, client) => {
    const ids = idList(req.body?.ids);
    const boxId = parseInt(req.body?.boxId, 10);
    if (!ids.length) return fail(res, 400, "Seleccione al menos un rollo.");
    if (ids.length > MAX_PUTAWAY) return fail(res, 400, `Máximo ${MAX_PUTAWAY} rollos por guardado.`);
    if (!boxId) return fail(res, 400, "Escanee el lugar y después el contenedor.");
    const userId = req.user?.id ?? null;

    await client.query("BEGIN");
    // Lock the container so two PDAs cannot fill the same free space.
    await client.query(`SELECT id FROM fabric_boxes WHERE id = $1 FOR UPDATE`, [boxId]);
    const cur = await client.query(
      `SELECT id, status, po_number, temp_place FROM fabric_rolls WHERE id = ANY($1::bigint[]) FOR UPDATE`, [ids]
    );
    const ok = cur.rows.filter((r) => r.status === "arrived" || r.status === "temporary");
    if (!ok.length) {
      await client.query("ROLLBACK");
      return fail(res, 409, "Ninguno de esos rollos espera contenedor. Actualice la lista.");
    }
    const room = await roomInBox(client, boxId, ok.map((r) => r.id), ok.length);
    if (room.error) {
      await client.query("ROLLBACK");
      const free = room.B && room.B.capacity != null ? Math.max(0, room.B.capacity - room.B.used) : null;
      return fail(res, room.status, room.error, { code: room.code, free });
    }
    const B = room.B;
    await client.query(
      `UPDATE fabric_rolls
          SET status = 'in_stock', box_id = $2, location_id = $3, container_id = $4,
              received_at = now(), received_by = $5, location_set_at = now(), updated_at = now()
        WHERE id = ANY($1::bigint[])`,
      [ok.map((r) => r.id), B.id, B.location_id, B.container_id, userId]
    );
    for (const r of ok) {
      await logMove(client, {
        rollId: r.id, type: "received", to: B.location_id, toBox: B.code, reference: r.po_number, userId,
        reason: r.status === "temporary" ? `Desde el lugar temporal${r.temp_place ? ` «${r.temp_place}»` : ""}` : null,
      });
    }
    await client.query("COMMIT");
    res.json({ success: true, saved: ok.length, skipped: ids.length - ok.length, box: await boxInfo(client, B.id) });
  }));

  // Step 3. Body: { ids, reason, place? }
  app.post(`${BASE}/rolls/to-temporary`, authenticateToken, withClient(async (req, res, client) => {
    const ids = idList(req.body?.ids);
    const reason = str(req.body?.reason);
    const place = str(req.body?.place);
    if (!ids.length) return fail(res, 400, "Seleccione al menos un rollo.");
    if (!reason || reason.length < 3) return fail(res, 400, "Escriba por qué los rollos van al lugar temporal.");
    if (reason.length > 500) return fail(res, 400, "El motivo es demasiado largo (máximo 500 caracteres).");
    if (place && place.length > 120) return fail(res, 400, "El nombre del lugar es demasiado largo (máximo 120 caracteres).");
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE fabric_rolls
          SET status = 'temporary', temp_reason = $2, temp_place = $3, temp_at = now(), temp_by = $4, updated_at = now()
        WHERE id = ANY($1::bigint[]) AND status = 'arrived'
        RETURNING id`,
      [ids, reason, place, req.user?.id ?? null]
    );
    for (const r of rows) {
      await logMove(client, { rollId: r.id, type: "temporary", reference: place, reason, userId: req.user?.id });
    }
    await client.query("COMMIT");
    res.json({ success: true, moved: rows.length, skipped: ids.length - rows.length });
  }));

  // ======================================================================
  //  CONTAINERS + LOCATIONS
  // ======================================================================

  app.get(`${BASE}/containers`, authenticateToken, withClient(async (req, res, client) => {
    const { rows } = await client.query(`
      SELECT c.*,
             COALESCE((
               SELECT json_agg(json_build_object(
                        'id', l.id, 'code', l.code, 'capacity', COALESCE(b.capacity, l.capacity),
                        'box_id', b.id, 'box_code', b.code,
                        'reserved', s.reserved, 'stored', s.stored, 'inspection', s.inspection,
                        'yards', s.yards, 'meters', s.meters,
                        'aged', s.aged, 'oldest_days', s.oldest_days,
                        'inspected', s.inspected, 'inspected_aged', s.inspected_aged,
                        'main_fabric', s.main_fabric, 'fabrics', s.fabrics)
                      ORDER BY l.sort_order, l.code)
                 FROM fabric_locations l
                 LEFT JOIN fabric_boxes b ON b.location_id = l.id AND b.is_active
                 CROSS JOIN LATERAL (
                   SELECT COUNT(*) FILTER (WHERE r.status = 'assigned')::int      AS reserved,
                          COUNT(*) FILTER (WHERE r.status = 'in_stock')::int      AS stored,
                          COUNT(*) FILTER (WHERE r.status = 'at_inspection')::int AS inspection,
                          COALESCE(SUM(r.yards)  FILTER (WHERE r.status = 'in_stock'), 0) AS yards,
                          COALESCE(SUM(r.meters) FILTER (WHERE r.status = 'in_stock'), 0) AS meters,
                          COUNT(*) FILTER (WHERE r.status = 'in_stock' AND r.received_at <= now() - make_interval(days => $1))::int AS aged,
                          -- stored rolls that came back from inspection (approved or rejected);
                          -- they are part of «stored» and get their own color on the map
                          COUNT(*) FILTER (WHERE r.status = 'in_stock' AND r.inspection_result IS NOT NULL)::int AS inspected,
                          COUNT(*) FILTER (WHERE r.status = 'in_stock' AND r.inspection_result IS NOT NULL
                                             AND r.received_at <= now() - make_interval(days => $1))::int AS inspected_aged,
                          MAX(FLOOR(EXTRACT(EPOCH FROM (now() - r.received_at)) / 86400))
                            FILTER (WHERE r.status = 'in_stock')::int AS oldest_days,
                          mode() WITHIN GROUP (ORDER BY r.fabric_name)
                            FILTER (WHERE r.status IN ('in_stock','assigned','at_inspection')) AS main_fabric,
                          COUNT(DISTINCT r.fabric_name)
                            FILTER (WHERE r.status IN ('in_stock','assigned','at_inspection'))::int AS fabrics
                     FROM fabric_rolls r WHERE r.location_id = l.id
                 ) s
                WHERE l.container_id = c.id
             ), '[]'::json) AS locations
        FROM fabric_containers c
       WHERE c.is_active = TRUE
       ORDER BY c.code`, [AGING_DAYS]);
    // Containers that are not on any spot right now (moved, waiting to be scanned).
    const unplaced = await client.query(`${BOX_SELECT} WHERE b.is_active AND b.location_id IS NULL ORDER BY b.code`);
    res.json({
      success: true, containers: rows, unplacedBoxes: unplaced.rows, boxCatalog: BOX_CATALOG,
      agingDays: AGING_DAYS, spotsPerDivision: SPOTS_PER_DIVISION, boxCapacity: BOX_CAPACITY,
    });
  }));

  // Body: { code, name?, notes?, locations?: ["A-01", ...] | count?, prefix?, capacity? }
  app.post(`${BASE}/containers`, authenticateToken, withClient(async (req, res, client) => {
    const code = str(req.body?.code);
    if (!code) return fail(res, 400, "Escriba el código del contenedor.");
    await client.query("BEGIN");
    const ins = await client.query(
      `INSERT INTO fabric_containers (code, name, notes) VALUES ($1,$2,$3)
       ON CONFLICT (code) DO UPDATE SET is_active = TRUE, name = COALESCE(EXCLUDED.name, fabric_containers.name)
       RETURNING *`,
      [code.toUpperCase(), str(req.body?.name), str(req.body?.notes)]
    );
    const added = await addLocations(client, ins.rows[0].id, req.body || {});
    await client.query("COMMIT");
    res.json({ success: true, container: ins.rows[0], locationsAdded: added });
  }));

  // Set how many spots a division has: exactly A01…A14 (count = 14).
  //   Body: { count, dryRun?, capacity?, releaseEmpty = true }
  //   • missing spots (A01…A14) are created
  //   • spots outside that range (A15…A30, or odd codes) are removed when they
  //     hold no rolls. An EMPTY container on one of them is taken off the spot
  //     (it becomes free, «sin lugar»). A spot whose container holds rolls
  //     blocks the change: nothing changes and the reply lists it ("blocked"),
  //     because those rolls must be moved physically first.
  //   dryRun: only returns what would change.
  app.post(`${BASE}/containers/:id/spots`, authenticateToken, withClient(async (req, res, client) => {
    const count = parseInt(req.body?.count, 10);
    if (!(count >= 1 && count <= 99)) return fail(res, 400, "El número de lugares debe estar entre 1 y 99.");
    const div = (await client.query(`SELECT id, code FROM fabric_containers WHERE id = $1 AND is_active`, [req.params.id])).rows[0];
    if (!div) return fail(res, 404, "División no encontrada.");
    const prefix = String(div.code).toUpperCase();
    const target = Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1).padStart(2, "0")}`);
    const { rows: spots } = await client.query(
      `SELECT l.id, l.code, l.capacity, b.code AS box_code,
              (SELECT COUNT(*)::int FROM fabric_rolls r
                WHERE r.location_id = l.id AND r.status IN ('assigned','in_stock','at_inspection')) AS rolls
         FROM fabric_locations l
         LEFT JOIN fabric_boxes b ON b.location_id = l.id AND b.is_active
        WHERE l.container_id = $1
        ORDER BY l.code`,
      [div.id]
    );
    const key = (c) => normBox(c);
    const have = new Set(spots.map((x) => key(x.code)));
    const add = target.filter((c) => !have.has(c));
    const removeRows = spots.filter((x) => !target.includes(key(x.code)));
    const releaseEmpty = req.body?.releaseEmpty !== false;
    const blocked = removeRows.filter((x) => x.rolls > 0 || (x.box_code && !releaseEmpty))
      .map((x) => ({ code: x.code, box_code: x.box_code, rolls: x.rolls }));
    const release = removeRows.filter((x) => x.box_code && x.rolls === 0 && releaseEmpty).map((x) => x.box_code);
    const summary = {
      division: div.code, count, current: spots.length,
      add, remove: removeRows.map((x) => x.code), blocked, release,
    };
    if (req.body?.dryRun) return res.json({ success: true, ...summary });
    if (blocked.length) {
      return res.status(409).json({
        success: false, ...summary,
        error: `División ${div.code}: ${blocked.map((b) => b.box_code ? `${b.code} (${b.box_code})` : b.code).join(", ")} ` +
          `todavía tiene${blocked.length > 1 ? "n" : ""} rollos. Mueva ese contenedor a un lugar entre ${target[0]} y ${target[target.length - 1]} primero.`,
      });
    }
    const capacity = BOX_CAPACITY;
    await client.query("BEGIN");
    if (removeRows.length) {
      // empty containers on the removed spots become free (no spot)
      await client.query(`UPDATE fabric_boxes SET location_id = NULL, placed_at = now() WHERE location_id = ANY($1::bigint[])`, [removeRows.map((x) => x.id)]);
      await client.query(`DELETE FROM fabric_locations WHERE id = ANY($1::bigint[])`, [removeRows.map((x) => x.id)]);
    }
    for (const c of add) {
      await client.query(
        `INSERT INTO fabric_locations (container_id, code, capacity, sort_order) VALUES ($1, $2, $3, 0)
         ON CONFLICT (container_id, code) DO NOTHING`,
        [div.id, c, capacity]
      );
    }
    // keep A01, A02 … in order
    await client.query(
      `UPDATE fabric_locations l SET sort_order = x.rn
         FROM (SELECT id, row_number() OVER (ORDER BY code) AS rn FROM fabric_locations WHERE container_id = $1) x
        WHERE l.id = x.id`,
      [div.id]
    );
    await client.query("COMMIT");
    res.json({ success: true, ...summary });
  }));

  app.post(`${BASE}/containers/:id/locations`, authenticateToken, withClient(async (req, res, client) => {
    await client.query("BEGIN");
    const added = await addLocations(client, req.params.id, req.body || {});
    await client.query("COMMIT");
    res.json({ success: true, locationsAdded: added });
  }));

  async function addLocations(client, containerId, body) {
    let codes = Array.isArray(body.locations) ? body.locations.map(str).filter(Boolean) : [];
    const count = Math.min(500, parseInt(body.count, 10) || 0);
    if (!codes.length && count > 0) {
      const cont = (await client.query(`SELECT code FROM fabric_containers WHERE id = $1`, [containerId])).rows[0];
      const prefix = str(body.prefix) || cont?.code || "P";
      const sep = body.separator != null ? String(body.separator) : "";
      const start = (await client.query(
        `SELECT COUNT(*)::int AS n FROM fabric_locations WHERE container_id = $1`, [containerId]
      )).rows[0].n;
      codes = Array.from({ length: count }, (_, i) => `${prefix}${sep}${String(start + i + 1).padStart(2, "0")}`);
    }
    const capacity = BOX_CAPACITY; // same for every container
    let added = 0;
    for (const [i, c] of codes.entries()) {
      const r = await client.query(
        `INSERT INTO fabric_locations (container_id, code, capacity, sort_order)
         VALUES ($1, $2, $3, (SELECT COALESCE(MAX(sort_order),0) + 1 + $4 FROM fabric_locations WHERE container_id = $1))
         ON CONFLICT (container_id, code) DO NOTHING`,
        [containerId, c.toUpperCase(), capacity, i]
      );
      added += r.rowCount;
    }
    return added;
  }

  app.delete(`${BASE}/locations/:id`, authenticateToken, withClient(async (req, res, client) => {
    const used = await client.query(
      `SELECT COUNT(*)::int AS n FROM fabric_rolls WHERE location_id = $1 AND status IN ('assigned','in_stock','at_inspection')`,
      [req.params.id]
    );
    if (used.rows[0].n > 0) return fail(res, 409, "La ubicación tiene rollos. Muévalos primero.");
    const box = await client.query(
      `SELECT l.code, b.code AS box_code FROM fabric_locations l JOIN fabric_boxes b ON b.location_id = l.id WHERE l.id = $1`,
      [req.params.id]
    );
    if (box.rows[0]?.box_code) {
      return fail(res, 409, `En ${box.rows[0].code} está el contenedor ${box.rows[0].box_code}. Quítelo o muévalo primero.`);
    }
    await client.query(`DELETE FROM fabric_locations WHERE id = $1`, [req.params.id]);
    res.json({ success: true });
  }));

  // ---- Containers (F01…F80) on the spots (A01…E30) ------------------------
  // GET /boxes → every active container, placed or not.
  app.get(`${BASE}/boxes`, authenticateToken, withClient(async (req, res, client) => {
    const { rows } = await client.query(`${BOX_SELECT} WHERE b.is_active ORDER BY b.code`);
    res.json({ success: true, boxes: rows, catalog: BOX_CATALOG });
  }));

  // Body: { pairs: [{ locationId, boxCode }], allowMove = true, displace = false }
  //   • container without a spot      → placed on the spot
  //   • code that is not one of the catalog containers (F01…F80) → error
  //   • container on another spot     → it MOVES here with all its rolls (needs allowMove)
  //   • spot already has a container  → error, or with displace the old one stays
  //                                     "sin lugar" (keeps its rolls) until it is scanned
  //                                     on its new spot
  //   • empty boxCode                 → the container is taken off the spot (keeps its rolls)
  // All pairs run in one transaction: any error undoes the whole batch.
  app.post(`${BASE}/boxes/place`, authenticateToken, withClient(async (req, res, client) => {
    const pairs = Array.isArray(req.body?.pairs) ? req.body.pairs : [];
    if (!pairs.length) return fail(res, 400, "No hay contenedores que colocar.");
    if (pairs.length > 500) return fail(res, 400, "Máximo 500 contenedores por operación.");
    const allowMove = req.body?.allowMove !== false;
    const displace = req.body?.displace === true;
    const userId = req.user?.id;
    const stop = (status, msg) => Object.assign(new Error(msg), { status });
    const ACTIVE = `('assigned','in_stock','at_inspection')`;

    // Take a container off its spot; its rolls stay in it, without a spot.
    const unplace = async (box, spot) => {
      await client.query(`UPDATE fabric_boxes SET location_id = NULL, placed_at = now() WHERE id = $1`, [box.id]);
      const r = await client.query(
        `UPDATE fabric_rolls SET location_id = NULL, container_id = NULL, updated_at = now()
          WHERE box_id = $1 AND status IN ${ACTIVE} RETURNING id`, [box.id]
      );
      for (const x of r.rows) await logMove(client, { rollId: x.id, type: "box_moved", from: spot.id, fromBox: box.code, toBox: box.code, userId });
    };

    await client.query("BEGIN");
    const done = [];
    const touched = [];
    for (const p of pairs) {
      const locId = parseInt(p?.locationId, 10);
      const code = normBox(p?.boxCode);
      if (code && code.length > 40) throw stop(400, `Código de contenedor demasiado largo: ${code}.`);
      const spot = (await client.query(
        `SELECT id, code, container_id, capacity FROM fabric_locations WHERE id = $1 FOR UPDATE`, [locId]
      )).rows[0];
      if (!spot) throw stop(404, "Lugar no encontrado.");
      const here = (await client.query(
        `SELECT id, code FROM fabric_boxes WHERE location_id = $1 FOR UPDATE`, [spot.id]
      )).rows[0];

      if (!code) {
        if (!here) continue;
        await unplace(here, spot);
        done.push({ action: "removed", box: here.code, from: spot.code });
        continue;
      }
      if (here && here.code.toUpperCase() === code) { touched.push(here.id); continue; }
      if (here) {
        if (!displace) throw stop(409, `En ${spot.code} está el contenedor ${here.code}. Quítelo o muévalo primero.`);
        await unplace(here, spot);
        done.push({ action: "displaced", box: here.code, from: spot.code });
      }

      let box = (await client.query(
        `SELECT b.id, b.code, b.location_id, b.is_active, l.code AS location_code
           FROM fabric_boxes b LEFT JOIN fabric_locations l ON l.id = b.location_id
          WHERE UPPER(b.code) = $1 AND b.is_active FOR UPDATE OF b`, [code]
      )).rows[0];
      if (!box) throw stop(409, `${code} no es uno de los ${BOX_COUNT} contenedores (${BOX_CATALOG.first}–${BOX_CATALOG.last}).`);
      if (box && box.location_id && !allowMove) throw stop(409, `${code} ya está en ${box.location_code}.`);

      {
        const fromId = box.location_id;
        await client.query(`UPDATE fabric_boxes SET location_id = $2, is_active = TRUE, placed_at = now() WHERE id = $1`, [box.id, spot.id]);
        const moved = await client.query(
          `UPDATE fabric_rolls SET location_id = $2, container_id = $3, updated_at = now()
            WHERE box_id = $1 AND status IN ${ACTIVE} RETURNING id`,
          [box.id, spot.id, spot.container_id]
        );
        for (const x of moved.rows) {
          await logMove(client, { rollId: x.id, type: "box_moved", from: fromId, to: spot.id, fromBox: code, toBox: code, userId });
        }
        done.push({ action: fromId ? "moved" : "placed", box: code, from: box.location_code || null, to: spot.code, rolls: moved.rowCount });
      }
      // Rolls registered on this spot before it had a container go into it.
      await client.query(
        `UPDATE fabric_rolls SET box_id = $1, updated_at = now()
          WHERE location_id = $2 AND box_id IS NULL AND status IN ${ACTIVE}`,
        [box.id, spot.id]
      );
      touched.push(box.id);
    }
    await client.query("COMMIT");
    const boxes = [];
    for (const id of touched) boxes.push(await boxInfo(client, id));
    res.json({ success: true, done, boxes });
  }));

  app.delete(`${BASE}/containers/:id`, authenticateToken, withClient(async (req, res, client) => {
    const used = await client.query(
      `SELECT COUNT(*)::int AS n FROM fabric_rolls WHERE container_id = $1 AND status IN ('assigned','in_stock','at_inspection')`,
      [req.params.id]
    );
    if (used.rows[0].n > 0) return fail(res, 409, "Los contenedores de la división tienen rollos. Muévalos primero.");
    await client.query(
      `UPDATE fabric_boxes SET location_id = NULL WHERE location_id IN (SELECT id FROM fabric_locations WHERE container_id = $1)`,
      [req.params.id]
    );
    await client.query(`UPDATE fabric_containers SET is_active = FALSE WHERE id = $1`, [req.params.id]);
    res.json({ success: true });
  }));

  // ======================================================================
  //  FABRIC INSPECTION
  // ======================================================================

  app.get(`${BASE}/inspection-requests`, authenticateToken, withClient(async (req, res, client) => {
    const statuses = String(req.query.status || "open,partial").split(",").map((s) => s.trim()).filter(Boolean);
    const { rows } = await client.query(
      `SELECT ir.*,
              COALESCE((
                SELECT json_agg(json_build_object(
                         'id', r.id, 'roll_no', r.roll_no, 'po_number', r.po_number, 'supplier', r.supplier,
                         'fabric_name', r.fabric_name, 'color', r.color, 'lot', r.lot, 'yards', r.yards,
                         'meters', r.meters, 'status', r.status, 'sent_at', it.sent_at,
                         'container_code', c.code, 'location_code', l.code, 'box_code', b.code)
                       ORDER BY b.code, l.code, r.roll_no)
                  FROM fabric_inspection_request_items it
                  JOIN fabric_rolls r ON r.id = it.roll_id
                  LEFT JOIN fabric_containers c ON c.id = r.container_id
                  LEFT JOIN fabric_locations l ON l.id = r.location_id
                  LEFT JOIN fabric_boxes b ON b.id = r.box_id
                 WHERE it.request_id = ir.id
              ), '[]'::json) AS rolls
         FROM fabric_inspection_requests ir
        WHERE ir.status = ANY($1::text[])
        ORDER BY ir.created_at DESC
        LIMIT 200`,
      [statuses]
    );
    res.json({ success: true, requests: rows });
  }));

  // Inspection team asks for rolls. Body: { rollIds, notes }
  app.post(`${BASE}/inspection-requests`, authenticateToken, withClient(async (req, res, client) => {
    const ids = idList(req.body?.rollIds);
    if (!ids.length) return fail(res, 400, "Seleccione al menos un rollo.");
    const check = await client.query(
      `SELECT r.id, r.roll_no, r.status,
              EXISTS (SELECT 1 FROM fabric_inspection_request_items it
                        JOIN fabric_inspection_requests ir ON ir.id = it.request_id
                       WHERE it.roll_id = r.id AND it.sent_at IS NULL AND ir.status IN ('open','partial')) AS busy
         FROM fabric_rolls r WHERE r.id = ANY($1::bigint[])`,
      [ids]
    );
    const bad = check.rows.filter((r) => r.status !== "in_stock" || r.busy);
    if (bad.length) {
      return fail(res, 409, `Estos rollos no están disponibles: ${bad.map((r) => r.roll_no).join(", ")}`);
    }
    await client.query("BEGIN");
    const ins = await client.query(
      `INSERT INTO fabric_inspection_requests (notes, requested_by, requested_by_name)
       VALUES ($1,$2,$3) RETURNING id`,
      [str(req.body?.notes), req.user?.id ?? null, req.user?.full_name || req.user?.username || null]
    );
    const id = ins.rows[0].id;
    await client.query(
      `UPDATE fabric_inspection_requests SET request_no = 'INS-' || LPAD(id::text, 5, '0') WHERE id = $1`, [id]
    );
    for (const rollId of ids) {
      await client.query(`INSERT INTO fabric_inspection_request_items (request_id, roll_id) VALUES ($1,$2)`, [id, rollId]);
    }
    await client.query("COMMIT");
    const { rows } = await client.query(`SELECT * FROM fabric_inspection_requests WHERE id = $1`, [id]);
    res.json({ success: true, request: rows[0] });
  }));

  // Warehouse sends the rolls. Body: { rollIds? }  (default: every unsent roll)
  app.post(`${BASE}/inspection-requests/:id/send`, authenticateToken, withClient(async (req, res, client) => {
    const reqId = parseInt(req.params.id, 10);
    const head = await client.query(`SELECT * FROM fabric_inspection_requests WHERE id = $1`, [reqId]);
    if (!head.rows.length) return fail(res, 404, "Solicitud no encontrada.");
    if (!["open", "partial"].includes(head.rows[0].status)) return fail(res, 409, "La solicitud ya fue cerrada.");

    const wanted = idList(req.body?.rollIds);
    await client.query("BEGIN");
    const items = await client.query(
      `SELECT it.roll_id, r.location_id, r.status
         FROM fabric_inspection_request_items it JOIN fabric_rolls r ON r.id = it.roll_id
        WHERE it.request_id = $1 AND it.sent_at IS NULL
          ${wanted.length ? "AND it.roll_id = ANY($2::bigint[])" : ""}
        FOR UPDATE OF r`,
      wanted.length ? [reqId, wanted] : [reqId]
    );
    let sent = 0;
    const skipped = [];
    for (const it of items.rows) {
      if (it.status !== "in_stock") { skipped.push(it.roll_id); continue; }
      await client.query(
        `UPDATE fabric_rolls SET status = 'at_inspection', out_at = now(), updated_at = now() WHERE id = $1`, [it.roll_id]
      );
      await client.query(
        `UPDATE fabric_inspection_request_items SET sent_at = now() WHERE request_id = $1 AND roll_id = $2`, [reqId, it.roll_id]
      );
      await logMove(client, { rollId: it.roll_id, type: "inspection_out", from: it.location_id, reference: head.rows[0].request_no, userId: req.user?.id });
      sent++;
    }
    const left = await client.query(
      `SELECT COUNT(*)::int AS n FROM fabric_inspection_request_items WHERE request_id = $1 AND sent_at IS NULL`, [reqId]
    );
    const status = left.rows[0].n === 0 ? "sent" : sent > 0 || head.rows[0].status === "partial" ? "partial" : "open";
    await client.query(
      `UPDATE fabric_inspection_requests
          SET status = $2::varchar, sent_at = CASE WHEN $2::varchar = 'sent' THEN now() ELSE sent_at END
        WHERE id = $1`,
      [reqId, status]
    );
    await client.query("COMMIT");
    res.json({ success: true, sent, skipped, status });
  }));

  app.post(`${BASE}/inspection-requests/:id/cancel`, authenticateToken, withClient(async (req, res, client) => {
    const { rowCount } = await client.query(
      `UPDATE fabric_inspection_requests SET status = 'cancelled' WHERE id = $1 AND status = 'open'`, [req.params.id]
    );
    if (!rowCount) return fail(res, 409, "Solo se puede cancelar una solicitud que no se ha enviado.");
    res.json({ success: true });
  }));

  // Send rolls straight from stock to inspection (no request). Body: { ids, notes? }
  // Any open request that already listed one of these rolls is marked as sent for it.
  app.post(`${BASE}/rolls/send-to-inspection`, authenticateToken, withClient(async (req, res, client) => {
    const ids = idList(req.body?.ids);
    if (!ids.length) return fail(res, 400, "Seleccione al menos un rollo.");
    const note = str(req.body?.notes);
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT id, roll_no, status, location_id FROM fabric_rolls WHERE id = ANY($1::bigint[]) FOR UPDATE`, [ids]
    );
    const bad = rows.filter((r) => r.status !== "in_stock");
    if (bad.length) {
      await client.query("ROLLBACK");
      return fail(res, 409, `Estos rollos no están en inventario: ${bad.map((r) => r.roll_no).join(", ")}`);
    }
    for (const r of rows) {
      await client.query(
        `UPDATE fabric_rolls SET status = 'at_inspection', out_at = now(), updated_at = now() WHERE id = $1`, [r.id]
      );
      await logMove(client, { rollId: r.id, type: "inspection_out", from: r.location_id, reason: note, userId: req.user?.id });
    }
    const touched = await client.query(
      `UPDATE fabric_inspection_request_items it SET sent_at = now()
         FROM fabric_inspection_requests ir
        WHERE ir.id = it.request_id AND ir.status IN ('open','partial')
          AND it.sent_at IS NULL AND it.roll_id = ANY($1::bigint[])
        RETURNING it.request_id`,
      [rows.map((r) => r.id)]
    );
    const reqIds = [...new Set(touched.rows.map((t) => t.request_id))];
    if (reqIds.length) {
      await client.query(
        `UPDATE fabric_inspection_requests ir
            SET status = CASE WHEN x.pending = 0 THEN 'sent' ELSE 'partial' END,
                sent_at = CASE WHEN x.pending = 0 THEN now() ELSE ir.sent_at END
           FROM (SELECT request_id, COUNT(*) FILTER (WHERE sent_at IS NULL)::int AS pending
                   FROM fabric_inspection_request_items WHERE request_id = ANY($1::bigint[])
                  GROUP BY request_id) x
          WHERE ir.id = x.request_id`,
        [reqIds]
      );
    }
    await client.query("COMMIT");
    res.json({ success: true, sent: rows.length });
  }));

  // PDA scan flow for inspection: Lugar → Contenedor → Rollos. Nothing is saved here;
  // the rolls are sent with /rolls/send-to-inspection once the user confirms.
  // Body: { raw, step: 'location'|'box'|'roll', locationId?, boxId? }
  // A spot label scanned at any step answers kind 'location' (start over on that spot).
  app.post(`${BASE}/inspection/scan`, authenticateToken, withClient(async (req, res, client) => {
    const raw = String(req.body?.raw ?? "");
    const step = req.body?.step;
    if (!cleanScan(raw)) return fail(res, 400, "No se pudo leer el código.");

    if (step === "location") {
      const hit = await classifyCode(client, raw, "spot");
      if (hit?.kind === "location") return res.json({ success: true, kind: "location", location: hit.location });
      if (hit?.kind === "box") return fail(res, 409, `${hit.box.code} es un contenedor. Escanee primero el lugar.`);
      return fail(res, 404, "No se reconoce el lugar. Escanee la etiqueta del lugar.");
    }

    if (step === "box") {
      const locationId = parseInt(req.body?.locationId, 10);
      if (!locationId) return fail(res, 400, "Escanee primero el lugar.");
      const hit = await classifyCode(client, raw, "box");
      if (hit?.kind === "location") return res.json({ success: true, kind: "location", location: hit.location });
      if (hit?.kind === "invalid_box") return fail(res, 409, hit.error);
      if (hit?.kind !== "box") return fail(res, 404, "No se reconoce el contenedor.");
      const B = hit.box;
      if (String(B.location_id) !== String(locationId)) {
        return fail(res, 409, B.location_code
          ? `${B.code} no está en este lugar (está en ${B.location_code}).`
          : `${B.code} no tiene lugar registrado.`);
      }
      return res.json({ success: true, kind: "box", box: B });
    }

    // Only the roll: its container and spot are already known.
    if (step === "roll" && !parseInt(req.body?.boxId, 10)) {
      const f = await findScannedRoll(client, raw);
      if (f.error || !f.rows.length) {
        const hit = await classifyCode(client, raw, null);
        if (hit?.kind === "location") return fail(res, 409, `${hit.location.code} es un lugar. Escanee la etiqueta del rollo.`);
        if (hit?.kind === "box" || hit?.kind === "invalid_box") return fail(res, 409, "Eso es un contenedor. Escanee la etiqueta del rollo.");
        if (f.error) return fail(res, f.status || 400, f.error);
        return fail(res, 404, `No existe el rollo ${f.scan.roll_no}.`);
      }
      const roll = f.rows.find((r) => r.status === "in_stock") || f.rows.find((r) => r.status === "at_inspection") || f.rows[0];
      if (roll.status === "at_inspection") return fail(res, 409, `${roll.roll_no} ya está en inspección.`);
      if (roll.status !== "in_stock") return fail(res, 409, `${roll.roll_no} no está en inventario.`);
      return res.json({ success: true, kind: "roll", roll });
    }

    if (step === "roll") {
      const boxId = parseInt(req.body?.boxId, 10);
      const hit = await classifyScan(client, raw, null, true);
      if (hit?.kind === "location") return res.json({ success: true, kind: "location", location: hit.location });
      if (hit?.kind === "box") {
        if (String(hit.box.id) === String(boxId)) return res.json({ success: true, kind: "box", box: hit.box });
        return fail(res, 409, `Para cambiar a ${hit.box.code}, escanee primero su lugar.`);
      }
      const f = await findScannedRoll(client, raw);
      if (f.error) return fail(res, f.status || 400, f.error);
      if (!f.rows.length) return fail(res, 404, `No existe el rollo ${f.scan.roll_no}.`);
      const roll = f.rows.find((r) => String(r.box_id) === String(boxId)) || f.rows[0];
      if (roll.status === "at_inspection") return fail(res, 409, `${roll.roll_no} ya está en inspección.`);
      if (roll.status !== "in_stock") return fail(res, 409, `${roll.roll_no} no está en inventario.`);
      if (String(roll.box_id) !== String(boxId)) {
        return fail(res, 409, roll.box_code
          ? `${roll.roll_no} no está en este contenedor (está en ${roll.box_code}).`
          : `${roll.roll_no} no tiene contenedor registrado.`);
      }
      return res.json({ success: true, kind: "roll", roll });
    }

    return fail(res, 400, "Paso de escaneo no válido.");
  }));

  // Rolls come back from inspection. Body: { ids, result: 'approved'|'rejected', boxId? }
  // Without boxId each roll goes back to its own container (wherever it is now).
  app.post(`${BASE}/rolls/return-from-inspection`, authenticateToken, withClient(async (req, res, client) => {
    const ids = idList(req.body?.ids);
    const result = ["approved", "rejected"].includes(req.body?.result) ? req.body.result : null;
    if (!ids.length || !result) return fail(res, 400, "Seleccione rollos y el resultado de la inspección.");
    const boxId = await boxIdFrom(client, req.body);
    if (boxId) {
      const room = await roomInBox(client, boxId, ids, ids.length);
      if (room.error) return fail(res, room.status, room.error);
    } else if (req.body?.locationId) {
      return fail(res, 409, "En ese lugar no hay contenedor.");
    }
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE fabric_rolls r
          SET status = 'in_stock', inspection_result = $2, out_at = NULL,
              box_id = COALESCE($3::bigint, r.box_id),
              location_id = COALESCE(nb.location_id, r.location_id),
              container_id = COALESCE(nl.container_id, r.container_id),
              updated_at = now()
         FROM fabric_rolls r0
         LEFT JOIN fabric_boxes nb ON nb.id = COALESCE($3::bigint, r0.box_id)
         LEFT JOIN fabric_locations nl ON nl.id = nb.location_id
        WHERE r.id = r0.id AND r.id = ANY($1::bigint[]) AND r.status = 'at_inspection'
        RETURNING r.id, r.location_id`,
      [ids, result, boxId]
    );
    for (const r of rows) {
      await logMove(client, { rollId: r.id, type: "inspection_back", to: r.location_id, reason: result, userId: req.user?.id });
    }
    await client.query("COMMIT");
    res.json({ success: true, updated: rows.length, skipped: ids.length - rows.length });
  }));

  // ======================================================================
  //  RECEIVE FROM INSPECTION — with the balance (yardas / metros)
  // ======================================================================
  // PDA flow (Inspección › Recibir):
  //   1 scan the roll          POST /inspection/return-scan   (kind: roll)
  //   2 type the balance       yardas or metros (the other is calculated)
  //   3 scan the container     POST /inspection/return-scan   (kind: box)
  //   4 scan the spot          POST /inspection/return-scan   (kind: location)
  //   5 save                   POST /inspection/receive
  // The scan endpoint recognises any of the three labels at any step, so the
  // user can scan them in any order. Nothing is saved until step 5.

  const YD_TO_M = 0.9144;
  const round = (v, d = 2) => Math.round(Number(v) * 10 ** d) / 10 ** d;
  const STATUS_TEXT = {
    requested: "en Skytex", assigned: "esperando llegada", arrived: "en recepción, sin guardar",
    temporary: "en lugar temporal", in_stock: "en inventario", at_inspection: "en inspección",
    returned: "devuelto al proveedor", cancelled: "cancelado",
  };

  // Body: { raw, expect: 'roll'|'box'|'location' }  → { kind, roll|box|location }
  app.post(`${BASE}/inspection/return-scan`, authenticateToken, withClient(async (req, res, client) => {
    const raw = String(req.body?.raw ?? "");
    if (!cleanScan(raw)) return fail(res, 400, "No se pudo leer el código.");
    const expect = ["roll", "box", "location"].includes(req.body?.expect) ? req.body.expect : "roll";
    const hit = await classifyScan(client, raw, expect === "location" ? "spot" : expect === "box" ? "box" : null, expect === "roll");
    if (hit?.kind === "location") return res.json({ success: true, kind: "location", location: hit.location });
    if (hit?.kind === "box") return res.json({ success: true, kind: "box", box: hit.box });
    if (hit?.kind === "invalid_box") return fail(res, 409, hit.error);

    const f = await findScannedRoll(client, raw);
    if (f.error) return fail(res, f.status || 400, f.error);
    if (!f.rows.length) return fail(res, 404, `No existe el rollo ${f.scan.roll_no}.`);
    const roll = f.rows.find((r) => r.status === "at_inspection") || f.rows[0];
    if (roll.status !== "at_inspection") {
      return fail(res, 409, `${roll.roll_no} no está en inspección (está ${STATUS_TEXT[roll.status] || roll.status}).`);
    }
    res.json({ success: true, kind: "roll", roll });
  }));

  // Body: { rollId, result: 'approved'|'rejected', yards?, meters?, boxId, locationId, note? }
  // yards or meters is required (the other one is calculated).
  app.post(`${BASE}/inspection/receive`, authenticateToken, withClient(async (req, res, client) => {
    const rollId = parseInt(req.body?.rollId, 10);
    const result = ["approved", "rejected"].includes(req.body?.result) ? req.body.result : null;
    let yards = numOrNull(req.body?.yards);
    let meters = numOrNull(req.body?.meters);
    const boxId = parseInt(req.body?.boxId, 10);
    const locationId = parseInt(req.body?.locationId, 10);
    const note = str(req.body?.note);

    if (!rollId) return fail(res, 400, "Escanee el rollo.");
    if (!result) return fail(res, 400, "Indique si el rollo fue aprobado o rechazado.");
    if (yards == null && meters == null) return fail(res, 400, "Escriba el saldo en yardas o en metros.");
    if (yards == null) yards = meters / YD_TO_M;
    if (meters == null) meters = yards * YD_TO_M;
    yards = round(yards); meters = round(meters);
    if (!(yards > 0) || !(meters > 0)) return fail(res, 400, "El saldo debe ser mayor que cero.");
    if (yards > 100000) return fail(res, 400, "El saldo no parece correcto. Revise los números.");
    if (!boxId) return fail(res, 400, "Escanee el contenedor donde se guarda el rollo.");
    if (!locationId) return fail(res, 400, "Escanee el lugar del contenedor.");

    const room = await roomInBox(client, boxId, [rollId], 1);
    if (room.error) return fail(res, room.status, room.error, { code: room.code });
    const B = room.B;
    if (String(B.location_id) !== String(locationId)) {
      const L = await locationInfo(client, locationId);
      return fail(res, 409, `${B.code} no está en ${L?.code || "ese lugar"} (está en ${B.location_code}). Escanee el lugar correcto.`, { code: "box_location_mismatch" });
    }

    await client.query("BEGIN");
    const cur = await client.query(`SELECT * FROM fabric_rolls WHERE id = $1 FOR UPDATE`, [rollId]);
    const r = cur.rows[0];
    if (!r) { await client.query("ROLLBACK"); return fail(res, 404, "Rollo no encontrado."); }
    if (r.status !== "at_inspection") {
      await client.query("ROLLBACK");
      return fail(res, 409, `${r.roll_no} ya no está en inspección (está ${STATUS_TEXT[r.status] || r.status}).`);
    }

    await client.query(
      `UPDATE fabric_rolls
          SET status = 'in_stock', inspection_result = $2, out_at = NULL,
              box_id = $3, location_id = $4, container_id = $5, location_set_at = now(),
              orig_yards = COALESCE(orig_yards, yards), orig_meters = COALESCE(orig_meters, meters),
              yards = $6, meters = $7,
              inspected_at = now(), inspected_by = $8, updated_at = now()
        WHERE id = $1`,
      [rollId, result, B.id, B.location_id, B.container_id, yards, meters, req.user?.id || null]
    );
    const ins = await client.query(
      `INSERT INTO fabric_inspection_returns
         (roll_id, result, yards_before, meters_before, yards_balance, meters_balance,
          box_id, box_code, location_id, location_code, note, user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING *`,
      [rollId, result, r.yards, r.meters, yards, meters,
       B.id, B.code, B.location_id, B.location_code, note, req.user?.id || null]
    );
    await logMove(client, {
      rollId, type: "inspection_back", from: r.location_id, to: B.location_id, toBox: B.code,
      reason: result, reference: `Saldo ${yards} yd · ${meters} m`.slice(0, 120), userId: req.user?.id,
    });
    await client.query("COMMIT");

    const out = await client.query(`${ROLL_SELECT} WHERE r.id = $1`, [rollId]);
    res.json({ success: true, roll: out.rows[0], return: ins.rows[0] });
  }));

  // History of returns. GET /inspection/returns?from=YYYY-MM-DD&to=YYYY-MM-DD (default today)
  app.get(`${BASE}/inspection/returns`, authenticateToken, withClient(async (req, res, client) => {
    const ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || "");
    const today = new Date().toISOString().slice(0, 10);
    const from = ok(req.query.from) ? req.query.from : today;
    const to = ok(req.query.to) ? req.query.to : from;
    const { rows } = await client.query(
      `SELECT ir.*, r.roll_no, r.po_number, r.supplier, r.fabric_name, r.color, r.lot, u.full_name AS user_name
         FROM fabric_inspection_returns ir
         JOIN fabric_rolls r ON r.id = ir.roll_id
         LEFT JOIN users u ON u.id = ir.user_id
        WHERE ir.created_at::date BETWEEN $1 AND $2
        ORDER BY ir.created_at DESC
        LIMIT 2000`,
      [from, to]
    );
    const sum = (k) => rows.reduce((a, x) => a + (Number(x[k]) || 0), 0);
    res.json({
      success: true, from, to, returns: rows,
      totals: {
        rolls: rows.length,
        approved: rows.filter((x) => x.result === "approved").length,
        rejected: rows.filter((x) => x.result === "rejected").length,
        yardsBefore: sum("yards_before"), yardsBalance: sum("yards_balance"),
        metersBefore: sum("meters_before"), metersBalance: sum("meters_balance"),
      },
    });
  }));

  // ======================================================================
  //  INVENTORY AUDIT — physical count of a container vs the system
  // ======================================================================
  //   POST /audits                 { raw | boxId }  start (or resume) the audit of a container
  //   POST /audits/:id/scan        { raw }          one roll scanned in the container
  //   POST /audits/:id/finish      { note? }        close it and compute the result
  //   POST /audits/:id/cancel                       discard it
  //   POST /audits/:id/fix-extras                   move the extra rolls (in stock elsewhere) into this container
  //   GET  /audits?from&to&status                   list (with totals and accuracy)
  //   GET  /audits/:id                              one audit with its rolls
  //   GET  /audits/summary?days=30                  accuracy, coverage, last audit per container
  // The expected rolls are the container's in_stock rolls when the audit starts.
  // Kind: «almacen» (default), «espontanea» (control interno, via POST /audits) or
  // «recurrente» (control interno daily task, only via POST /control-internal/today/audit).

  const AUDIT_STATUS_TEXT = {
    requested: "en Skytex", assigned: "reservado, sin recibir", arrived: "en recepción, sin guardar",
    temporary: "en lugar temporal", in_stock: "en inventario", at_inspection: "en inspección",
    returned: "devuelto al proveedor", cancelled: "cancelado",
  };
  const auditCounts = async (client, id) => (await client.query(
    `SELECT COUNT(*) FILTER (WHERE expected)::int                       AS expected,
            COUNT(*) FILTER (WHERE result = 'found')::int               AS found,
            COUNT(*) FILTER (WHERE expected AND result = 'missing')::int AS pending,
            COUNT(*) FILTER (WHERE result = 'extra')::int               AS extra,
            COUNT(*) FILTER (WHERE result = 'unknown')::int             AS unknown,
            COUNT(*) FILTER (WHERE scanned_at IS NOT NULL)::int         AS scanned
       FROM fabric_inventory_audit_items WHERE audit_id = $1`, [id])).rows[0];
  const auditRow = async (client, id) => (await client.query(
    `SELECT a.*, us.full_name AS started_by_name, uf.full_name AS finished_by_name,
            (SELECT bx.end_labeled_at FROM fabric_boxes bx WHERE bx.id = a.box_id) AS box_end_labeled_at
       FROM fabric_inventory_audits a
       LEFT JOIN users us ON us.id = a.started_by
       LEFT JOIN users uf ON uf.id = a.finished_by
      WHERE a.id = $1`, [id])).rows[0] || null;
  const auditId = (req) => parseInt(req.params.id, 10) || 0;
  // Items of an audit with the roll's fabric / color and where it is now.
  // While open only the scanned ones (blind count).
  const auditItems = async (client, id, open) => (await client.query(
    `SELECT i.*, r.fabric_name, r.color, r.lot, r.po_number, r.status AS status_now, b.code AS box_now
       FROM fabric_inventory_audit_items i
       LEFT JOIN fabric_rolls r ON r.id = i.roll_id
       LEFT JOIN fabric_boxes b ON b.id = r.box_id
      WHERE i.audit_id = $1 ${open ? "AND i.scanned_at IS NOT NULL" : ""}
      ORDER BY i.scanned_at DESC NULLS LAST, i.roll_no`, [id])).rows
    .map((i) => ({ ...i, system_status_text: i.system_status ? AUDIT_STATUS_TEXT[i.system_status] || i.system_status : null }));

  // Rolls in the audited container RIGHT NOW (in_stock), for the result panel. It can
  // differ from the audit's «expected» (the snapshot taken when the audit started).
  // Not sent to control interno when CI_BLIND_COUNT is on (see below).
  const boxNow = async (client, A) => {
    if (!A?.box_id) return null;
    const r = (await client.query(
      `SELECT b.code, l.code AS location_code,
              (SELECT COUNT(*)::int FROM fabric_rolls r WHERE r.box_id = b.id AND r.status = 'in_stock') AS stored,
              (SELECT COALESCE(SUM(r.yards), 0) FROM fabric_rolls r WHERE r.box_id = b.id AND r.status = 'in_stock') AS yards
         FROM fabric_boxes b LEFT JOIN fabric_locations l ON l.id = b.location_id
        WHERE b.id = $1`, [A.box_id])).rows[0];
    return r ? { ...r, yards: Number(r.yards), at: new Date().toISOString() } : null;
  };

  // Roles that run control interno audits (espontánea) and see its reports.
  const CI_ROLES = ["control_internal", "master", "admin"];
  const isCI = (req) => req.user?.role === "control_internal";

  // ---- Expected totals for control interno ------------------------------------
  // Control interno sees HOW MANY rolls a container should have (expected total, roll
  // counts per container), so while scanning it knows how many are still to find.
  // It never sees WHICH rolls: the expected list of an open audit is not sent
  // (GET /audits/:id returns only the scanned rolls until «Terminar»).
  // .env CI_BLIND_COUNT=true brings back the full blind count: while an audit is open
  // no expected totals at all, and no roll counts of containers it has not just audited.
  // (A relabeling audit always keeps them: the auditor already has the sticker sheet.)
  const CI_BLIND_COUNT = String(process.env.CI_BLIND_COUNT || "").trim().toLowerCase() === "true";
  const CI_RELABEL_DAYS = 3;      // after auditing a container, days to relabel it
  const CI_MOVED_DAYS = 7;        // «recently moved» window when the container has no earlier audit
  const CI_SPOT_CHECK = 3;        // single-color containers: rolls to pull and scan
  const hideExpected = (body) => {
    if (!body || typeof body !== "object") return body;
    const openAudit = (a) => a && a.status === "open" && a.kind !== "reetiquetado";
    const strip = (o, keys) => { if (o) keys.forEach((k) => { delete o[k]; }); };
    if (openAudit(body.audit)) strip(body.audit, ["expected", "yards_expected"]);
    if (body.counts && (!body.audit || openAudit(body.audit)) && !body.relabel) strip(body.counts, ["expected", "pending"]);
    if (Array.isArray(body.audits)) body.audits.forEach((a) => { if (openAudit(a)) strip(a, ["expected", "yards_expected"]); });
    if (body.task && Array.isArray(body.items)) {
      body.items.forEach((i) => { if (i.audit_status !== "closed") strip(i, ["expected", "found", "missing", "extra", "unknown"]); });
    }
    return body;
  };
  app.use([`${BASE}/audits`, `${BASE}/control-internal`, `${BASE}/roll-labels`], (req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body) => json(CI_BLIND_COUNT && isCI(req) ? hideExpected(body) : body);
    next();
  });
  // Containers this user finished auditing in the last CI_RELABEL_DAYS days: the only
  // ones control interno may relabel, and the only ones whose roll count it can see.
  const myRecentAudited = async (client, userId) => new Set((await client.query(
    `SELECT DISTINCT box_id FROM fabric_inventory_audits
      WHERE status = 'closed' AND kind <> 'reetiquetado' AND COALESCE(finished_by, started_by) = $1
        AND finished_at >= now() - ($2 || ' days')::interval`, [userId || 0, String(CI_RELABEL_DAYS)])).rows
    .map((r) => String(r.box_id)));
  // Control interno opens only its own audits.
  const notMine = (req, A) => isCI(req) && !!A && String(A.started_by) !== String(req.user.id)
    && String(A.finished_by || "") !== String(req.user.id);
  // Same rule as notMine, for lists that only carry the audit id and who did it:
  // true when this user may open GET /audits/:id for that audit.
  // Reading: only control interno audits exist, so control interno may OPEN any
  // finished (closed) audit of the team. An audit still in progress stays private to
  // whoever is counting it (blind count). Changing an audit (scan, finish, fix…) still
  // uses notMine: only its own.
  const cannotView = (req, A) => !!A && A.status !== "closed" && notMine(req, A);
  // For lists that only carry the id of a CLOSED audit (rack, summary): can this user open it?
  const canOpenAudit = (req, auditId, startedBy, finishedBy) => !!auditId
    && !cannotView(req, { status: "closed", started_by: startedBy, finished_by: finishedBy });

  // Rolls moved INTO the audited container (one by one, not with the whole container)
  // after its last closed audit — or in the last CI_MOVED_DAYS days if it was never
  // audited — before this audit started, and still there. Scanned, never counted.
  async function movedRolls(client, A) {
    return (await client.query(
      `WITH cut AS (
         SELECT GREATEST(
                  COALESCE((SELECT MAX(p.finished_at) FROM fabric_inventory_audits p
                             WHERE p.box_id = $1 AND p.status = 'closed' AND p.id <> $2 AND p.finished_at <= $3), '-infinity'),
                  $3::timestamptz - ($4 || ' days')::interval) AS since)
       SELECT r.id AS roll_id, r.roll_no, r.color, r.fabric_name, m.moved_at,
              EXISTS (SELECT 1 FROM fabric_inventory_audit_items i
                       WHERE i.audit_id = $2 AND i.roll_id = r.id AND i.scanned_at IS NOT NULL) AS scanned
         FROM fabric_rolls r
         JOIN LATERAL (SELECT MAX(mv.created_at) AS moved_at FROM fabric_roll_movements mv, cut
                        WHERE mv.roll_id = r.id AND UPPER(mv.to_box_code) = UPPER($5) AND mv.type <> 'box_moved'
                          AND mv.created_at > cut.since AND mv.created_at <= $3) m ON m.moved_at IS NOT NULL
        WHERE r.box_id = $1 AND r.status = 'in_stock'
        ORDER BY m.moved_at DESC`, [A.box_id, A.id, A.started_at, String(CI_MOVED_DAYS), A.box_code])).rows;
  }

  // Create (or resume) the audit of container B. Resumes only an open audit of the
  // same kind (and, for control interno, of the same user / task), so a warehouse
  // count and a control interno count of the same container never mix.
  async function startAudit(client, B, { userId = null, kind = "almacen", taskId = null } = {}) {
    const open = await client.query(
      `SELECT id FROM fabric_inventory_audits
        WHERE box_id = $1 AND status = 'open' AND kind = $2
          AND ($2 = 'almacen' OR started_by = $3)
          AND ($4::bigint IS NULL OR ci_task_id = $4::bigint)
        ORDER BY id DESC LIMIT 1`,
      [B.id, kind, userId, taskId]
    );
    if (open.rows[0]) {
      const id = open.rows[0].id;
      return { resumed: true, audit: await auditRow(client, id), counts: await auditCounts(client, id) };
    }

    await client.query("BEGIN");
    const a = await client.query(
      `INSERT INTO fabric_inventory_audits(box_id, box_code, location_id, location_code, container_code, started_by, kind, ci_task_id, audit_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7::varchar,$8,
               CASE WHEN $7::varchar = 'espontanea' THEN 'AE-' || lpad(nextval('ci_spontaneous_code_seq')::text, 5, '0')
                    WHEN $7::varchar = 'reetiquetado' THEN 'RE-' || lpad(nextval('ci_relabel_code_seq')::text, 5, '0')
                    WHEN $8::bigint IS NOT NULL THEN (SELECT code FROM ci_daily_tasks WHERE id = $8::bigint) END)
       RETURNING id`,
      [B.id, B.code, B.location_id, B.location_code, B.container_code, userId, kind, taskId]
    );
    const id = a.rows[0].id;
    // Snapshot: what the system says is in the container right now.
    await client.query(
      `INSERT INTO fabric_inventory_audit_items(audit_id, roll_id, roll_no, expected, result, yards, system_status, system_box_code, system_location_code)
       SELECT $1, r.id, r.roll_no, TRUE, 'missing', r.yards, r.status, $3, $4
         FROM fabric_rolls r WHERE r.box_id = $2 AND r.status = 'in_stock'
       ON CONFLICT (audit_id, roll_no) DO NOTHING`,
      [id, B.id, B.code, B.location_code]
    );
    const c = await auditCounts(client, id);
    await client.query(
      `UPDATE fabric_inventory_audits SET expected = $2,
              yards_expected = (SELECT COALESCE(SUM(yards),0) FROM fabric_inventory_audit_items WHERE audit_id = $1 AND expected)
        WHERE id = $1`, [id, c.expected]);
    if (taskId) {
      await client.query(`UPDATE ci_daily_task_items SET audit_id = $3 WHERE task_id = $1 AND box_id = $2`, [taskId, B.id, id]);
    }
    await client.query("COMMIT");
    return { resumed: false, audit: await auditRow(client, id), counts: c };
  }

  // A recurrente audit cannot be scanned or finished once its task time is over.
  async function ciTimeOver(client, A) {
    if (A.kind !== "recurrente" || !A.ci_task_id) return null;
    const t = (await client.query(`SELECT deadline_at IS NOT NULL AND now() > deadline_at AS late, minutes FROM ci_daily_tasks WHERE id = $1`, [A.ci_task_id])).rows[0];
    return t?.late ? `Se terminó el tiempo de la auditoría recurrente (${t.minutes} min). ${A.box_code} queda como no auditado.` : null;
  }

  // Start the audit of a container (or resume the one already open there).
  // Control interno: always «espontanea» here (the daily task uses /control-internal/today/audit).
  app.post(`${BASE}/audits`, authenticateToken, withClient(async (req, res, client) => {
    const kind = isCI(req) || (req.body?.kind === "espontanea" && CI_ROLES.includes(req.user?.role)) ? "espontanea" : "almacen";
    let B = null;
    let firstRoll = null;   // espontánea: a roll scanned first opens its container
    const boxId = parseInt(req.body?.boxId, 10);
    if (boxId) B = await boxInfo(client, boxId);
    else {
      const raw = String(req.body?.raw ?? "");
      if (!cleanScan(raw)) return fail(res, 400, "Escanee la etiqueta del contenedor.");
      let hit = await classifyScan(client, raw, "box", false);
      // Control interno: a roll label that looks like a container code is still a roll.
      if (hit?.kind === "invalid_box" && kind === "espontanea") {
        const f = await findScannedRoll(client, raw);
        if (!f.error && f.rows.length) hit = null;
      }
      if (hit?.kind === "invalid_box") return fail(res, 409, hit.error);
      if (hit?.kind === "location") B = hit.location.box_id ? await boxInfo(client, hit.location.box_id) : null;
      else if (hit?.kind === "box") B = hit.box;
      if (!B && hit?.kind === "location") return fail(res, 409, `${hit.location.code} no tiene contenedor. Escanee un contenedor.`);
      // Control interno can start with a roll: the audit opens on the container the system
      // has for that roll, and the roll counts as the first scan (the client sends it again).
      if (!B && !hit && kind === "espontanea") {
        const f = await findScannedRoll(client, raw);
        const r = !f.error ? f.rows.find((x) => x.box_id) : null;
        if (r) { B = await boxInfo(client, r.box_id); firstRoll = raw; }
        else if (!f.error && f.rows.length) return fail(res, 409, `El rollo ${f.rows[0].roll_no} no está en ningún contenedor. Escanee el contenedor a auditar.`);
      }
      if (!B) return fail(res, 404, "Eso no es un contenedor ni un rollo en un contenedor. Escanee la etiqueta del contenedor (F01) o un rollo.");
    }
    if (!B) return fail(res, 404, "Contenedor no encontrado.");

    const r = await startAudit(client, B, { userId: req.user?.id || null, kind });
    res.json({ success: true, ...r, firstRoll });
  }));

  // One roll scanned during the audit.
  app.post(`${BASE}/audits/:id/scan`, authenticateToken, withClient(async (req, res, client) => {
    const id = auditId(req);
    const A = await auditRow(client, id);
    if (!A) return fail(res, 404, "Auditoría no encontrada.");
    if (notMine(req, A)) return fail(res, 403, "Esta auditoría es de otra persona.");
    if (A.status !== "open") return fail(res, 409, "Esta auditoría ya está cerrada.");
    const late = await ciTimeOver(client, A);
    if (late) return fail(res, 409, late, { code: "time_over" });
    const raw = String(req.body?.raw ?? "");
    if (!cleanScan(raw)) return fail(res, 400, "No se pudo leer el código.");

    const label = await classifyScan(client, raw, null, true);
    if (label?.kind === "box" || label?.kind === "location" || label?.kind === "invalid_box") {
      return fail(res, 409, `Eso es la etiqueta de ${label.box?.code || label.location?.code || "un contenedor"}. Escanee los rollos de ${A.box_code}.`, { code: "label" });
    }

    const f = await findScannedRoll(client, raw);
    if (f.error) return fail(res, f.status || 400, f.error);
    const rollNo = f.scan.roll_no;
    const me = req.user?.id || null;

    // Already scanned in this audit?
    const prev = await client.query(
      `SELECT * FROM fabric_inventory_audit_items WHERE audit_id = $1 AND (roll_id = ANY($2::bigint[]) OR UPPER(roll_no) = UPPER($3))`,
      [id, f.rows.map((r) => r.id), rollNo]
    );
    const row = prev.rows[0];
    if (row && row.scanned_at) {
      return res.json({ success: true, result: "duplicate", item: row, counts: await auditCounts(client, id) });
    }
    if (row && row.expected) {
      const u = await client.query(
        `UPDATE fabric_inventory_audit_items SET result = 'found', scanned_at = now(), scanned_by = $2 WHERE id = $1 RETURNING *`,
        [row.id, me]);
      const fr = f.rows.find((x) => String(x.id) === String(row.roll_id)) || f.rows[0] || {};
      return res.json({ success: true, result: "found", item: { ...u.rows[0], fabric_name: fr.fabric_name, color: fr.color }, counts: await auditCounts(client, id) });
    }

    const r = f.rows.find((x) => x.status === "in_stock") || f.rows[0];
    const ins = await client.query(
      `INSERT INTO fabric_inventory_audit_items(audit_id, roll_id, roll_no, expected, result, yards, system_status, system_box_code, system_location_code, scanned_at, scanned_by)
       VALUES ($1,$2,$3,FALSE,$4,$5,$6,$7,$8,now(),$9)
       ON CONFLICT (audit_id, roll_no) DO UPDATE SET scanned_at = now()
       RETURNING *`,
      [id, r?.id || null, r?.roll_no || rollNo, r ? "extra" : "unknown", r?.yards ?? null,
       r?.status || null, r?.box_code || null, r?.location_code || null, me]
    );
    const item = { ...ins.rows[0], fabric_name: r?.fabric_name, color: r?.color, system_status_text: r ? AUDIT_STATUS_TEXT[r.status] || r.status : null };
    res.json({ success: true, result: item.result, item, counts: await auditCounts(client, id) });
  }));

  // Close the audit: unscanned expected rolls stay «missing»; compute accuracy.
  app.post(`${BASE}/audits/:id/finish`, authenticateToken, withClient(async (req, res, client) => {
    const id = auditId(req);
    const A = await auditRow(client, id);
    if (!A) return fail(res, 404, "Auditoría no encontrada.");
    if (notMine(req, A)) return fail(res, 403, "Esta auditoría es de otra persona.");
    if (A.status !== "open") return fail(res, 409, "Esta auditoría ya está cerrada.");
    const late = await ciTimeOver(client, A);
    if (late) return fail(res, 409, late, { code: "time_over" });
    // Single-color container counted by color: CI_SPOT_CHECK rolls must be pulled and scanned
    // (or all of them, when the container has fewer rolls).
    const counted = (Array.isArray(A.color_counts) ? A.color_counts : []).reduce((n, c) => n + (c.qty || 0), 0);
    if (counted > 0) {
      const info = (await client.query(
        `SELECT (SELECT end_labeled_at FROM fabric_boxes WHERE id = $2) AS labeled,
                (SELECT COUNT(DISTINCT COALESCE(NULLIF(UPPER(TRIM(r.color)), ''), 'SIN COLOR'))::int
                   FROM fabric_inventory_audit_items i LEFT JOIN fabric_rolls r ON r.id = i.roll_id
                  WHERE i.audit_id = $1 AND i.expected) AS colors,
                (SELECT COUNT(*)::int FROM fabric_inventory_audit_items WHERE audit_id = $1 AND scanned_at IS NOT NULL) AS scanned,
                (SELECT COUNT(*)::int FROM fabric_inventory_audit_items WHERE audit_id = $1 AND expected) AS expected`,
        [id, A.box_id])).rows[0];
      const need = Math.min(CI_SPOT_CHECK, info.expected, info.scanned + counted);
      if (!info.labeled && info.colors === 1 && info.scanned < need) {
        return fail(res, 409, `Contenedor de un solo color: saque al azar y escanee ${need} rollo(s) antes de terminar (lleva ${info.scanned}).`, { code: "spot_check", need, scanned: info.scanned });
      }
    }
    await client.query("BEGIN");
    await applyColorCounts(client, A, req.user?.id || null);   // rolls counted by color
    const c = await auditCounts(client, id);
    const total = c.found + c.pending + c.extra + c.unknown;
    const accuracy = total ? Math.round((c.found / total) * 10000) / 100 : 100;
    await client.query(
      `UPDATE fabric_inventory_audits
          SET status = 'closed', found = $2, missing = $3, extra = $4, unknown = $5, accuracy = $6,
              yards_found = (SELECT COALESCE(SUM(yards),0) FROM fabric_inventory_audit_items WHERE audit_id = $1 AND result = 'found'),
              note = $7, finished_by = $8, finished_at = now()
        WHERE id = $1`,
      [id, c.found, c.pending, c.extra, c.unknown, accuracy, str(req.body?.note), req.user?.id || null]
    );
    // A relabeling audit (every sticker scanned) is what marks the container as labeled.
    if (A.kind === "reetiquetado") {
      await client.query(`UPDATE fabric_boxes SET end_labeled_at = now(), end_labeled_by = $2 WHERE id = $1`, [A.box_id, req.user?.id || null]);
    }
    await client.query("COMMIT");
    const done = await auditRow(client, id);
    res.json({ success: true, audit: done, items: await auditItems(client, id, false),
      box_now: CI_BLIND_COUNT && isCI(req) ? null : await boxNow(client, done) });
  }));

  app.post(`${BASE}/audits/:id/cancel`, authenticateToken, withClient(async (req, res, client) => {
    const id = auditId(req);
    if (notMine(req, await auditRow(client, id))) return fail(res, 403, "Esta auditoría es de otra persona.");
    const u = await client.query(`UPDATE fabric_inventory_audits SET status = 'cancelled', finished_at = now(), finished_by = $2 WHERE id = $1 AND status = 'open' RETURNING id`, [id, req.user?.id || null]);
    if (!u.rows.length) return fail(res, 409, "La auditoría no está abierta.");
    res.json({ success: true });
  }));

  // Fix: move the extra rolls that the system has in stock in another container
  // into the audited one (where they physically are).
  app.post(`${BASE}/audits/:id/fix-extras`, authenticateToken, withClient(async (req, res, client) => {
    // Control interno only reports; the warehouse team corrects the inventory.
    if (isCI(req)) return fail(res, 403, "Control interno no mueve rollos. El almacén corrige el inventario.");
    const id = auditId(req);
    const A = await auditRow(client, id);
    if (!A) return fail(res, 404, "Auditoría no encontrada.");
    if (A.status !== "closed") return fail(res, 409, "Termine la auditoría antes de corregir.");
    if (!A.box_id) return fail(res, 409, "El contenedor de esta auditoría ya no existe.");
    const items = (await client.query(
      `SELECT i.id, i.roll_id FROM fabric_inventory_audit_items i JOIN fabric_rolls r ON r.id = i.roll_id
        WHERE i.audit_id = $1 AND i.result = 'extra' AND i.fixed_at IS NULL AND r.status = 'in_stock'`, [id])).rows;
    if (!items.length) return fail(res, 409, "No hay sobrantes en inventario que se puedan mover.");
    try {
      await client.query("BEGIN");
      const r = await assignRolls(client, { ids: items.map((x) => x.roll_id), boxId: A.box_id, userId: req.user?.id, inTx: true });
      await client.query(`UPDATE fabric_inventory_audit_items SET fixed_at = now() WHERE id = ANY($1::bigint[])`, [items.map((x) => x.id)]);
      await client.query("COMMIT");
      res.json({ success: true, moved: r.updated, box: A.box_code });
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      return fail(res, e.status || 409, e.message, { code: e.code });
    }
  }));

  app.get(`${BASE}/audits/summary`, authenticateToken, withClient(async (req, res, client) => {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    // Inventory accuracy of the WHOLE warehouse, by roll:
    //   every placed container counts ONCE —
    //     audited in the period → its most recent closed audit (found / missing / extra / unknown)
    //     not audited           → all its in-stock rolls are «unverified» (not confirmed)
    //   accuracy = found ÷ (found + missing + extra + unknown + unverified)
    // So it only reaches 100% when every container has been audited in the period and
    // every roll matched. A re-audited container does not add its rolls twice.
    // «sample_accuracy» = accuracy of the audited containers only (found ÷ audited rolls).
    const tot = (await client.query(
      `WITH period AS (
         SELECT * FROM fabric_inventory_audits
          WHERE status = 'closed' AND finished_at >= now() - ($1 || ' days')::interval),
       last AS (
         SELECT DISTINCT ON (box_id) box_id, found, missing, extra, unknown, expected
           FROM period ORDER BY box_id, finished_at DESC),
       placed AS (
         SELECT b.id,
                (SELECT COUNT(*)::int FROM fabric_rolls r WHERE r.box_id = b.id AND r.status = 'in_stock') AS stored
           FROM fabric_boxes b JOIN fabric_locations l ON l.id = b.location_id)
       SELECT (SELECT COUNT(*)::int FROM period) AS audits,
              COALESCE(SUM(la.found),0)::int AS found, COALESCE(SUM(la.missing),0)::int AS missing,
              COALESCE(SUM(la.extra),0)::int AS extra, COALESCE(SUM(la.unknown),0)::int AS unknown,
              COALESCE(SUM(la.expected),0)::int AS expected, COUNT(la.box_id)::int AS boxes,
              COALESCE(SUM(p.stored),0)::int AS stock,
              COALESCE(SUM(CASE WHEN la.box_id IS NULL THEN p.stored ELSE 0 END),0)::int AS unverified
         FROM placed p LEFT JOIN last la ON la.box_id = p.id`, [String(days)])).rows[0];
    const audited_rolls = tot.found + tot.missing + tot.extra + tot.unknown;
    const denom = audited_rolls + tot.unverified;
    tot.audited_rolls = audited_rolls;
    tot.sample_accuracy = audited_rolls ? Math.round((tot.found / audited_rolls) * 1000) / 10 : null;
    // Every placed container with its last closed audit.
    const boxes = (await client.query(
      `SELECT b.id, b.code, l.code AS location_code, c.code AS container_code,
              (SELECT COUNT(*)::int FROM fabric_rolls r WHERE r.box_id = b.id AND r.status = 'in_stock') AS stored,
              la.id AS audit_id, la.accuracy, la.finished_at, la.missing, la.extra, la.unknown,
              la.started_by AS la_started_by, la.finished_by AS la_finished_by,
              (SELECT id FROM fabric_inventory_audits o WHERE o.box_id = b.id AND o.status = 'open' ORDER BY id DESC LIMIT 1) AS open_audit_id
         FROM fabric_boxes b
         JOIN fabric_locations l ON l.id = b.location_id
         LEFT JOIN fabric_containers c ON c.id = l.container_id
         LEFT JOIN LATERAL (SELECT * FROM fabric_inventory_audits a WHERE a.box_id = b.id AND a.status = 'closed'
                             ORDER BY a.finished_at DESC LIMIT 1) la ON TRUE
        ORDER BY c.code, l.sort_order, l.code`)).rows;
    // Control interno opens only audits it started or finished (see notMine): flag the
    // ones it can open so the screen does not link to an audit that answers 403.
    boxes.forEach((b) => {
      b.audit_viewable = canOpenAudit(req, b.audit_id, b.la_started_by, b.la_finished_by);
      delete b.la_started_by; delete b.la_finished_by;
    });
    const cutoff = Date.now() - days * 86400000;
    const audited = boxes.filter((b) => b.finished_at && new Date(b.finished_at).getTime() >= cutoff).length;
    // Accuracy per week (last 12 weeks), for a small trend.
    const weeks = (await client.query(
      `SELECT to_char(date_trunc('week', finished_at), 'YYYY-MM-DD') AS week,
              SUM(found)::int AS found, SUM(found + missing + extra + unknown)::int AS total, COUNT(*)::int AS audits
         FROM fabric_inventory_audits WHERE status = 'closed' AND finished_at >= now() - interval '12 weeks'
        GROUP BY 1 ORDER BY 1`)).rows.map((w) => ({ ...w, accuracy: w.total ? Math.round((w.found / w.total) * 1000) / 10 : null }));
    res.json({
      success: true, days,
      totals: { ...tot, accuracy: denom ? Math.round((tot.found / denom) * 1000) / 10 : null },
      coverage: { audited, boxes: boxes.length },
      boxes: CI_BLIND_COUNT && isCI(req) ? await (async () => {
        // Blind count: no roll counts of containers control interno has not just audited.
        const mine = await myRecentAudited(client, req.user.id);
        return boxes.map((b) => (mine.has(String(b.id)) ? b : { ...b, stored: null }));
      })() : boxes,
      weeks,
    });
  }));

  // ----------------------------------------------------------------------
  //  RACK + ALERTS for the warehouse (Inventario › Auditoría)
  // ----------------------------------------------------------------------
  // The warehouse team does not audit; it sees, rack by rack, whether the last audit
  // of each container matched, and gets an alert when an audit finds differences.
  //   GET  /audits/rack             the same racks as /control-internal/rack, any role
  //   GET  /audits/alerts?days=30   closed audits with faltantes / sobrantes /
  //                                 desconocidos, newest first. Per audit:
  //                                   seen       this user already opened it
  //                                   latest     it is the last closed audit of its container
  //                                   extra_open sobrantes still in stock elsewhere (to move)
  //   POST /audits/alerts/seen      { ids } mark those audits as seen
  //                                 { days } (no ids) mark every alert of the period
  app.get(`${BASE}/audits/rack`, authenticateToken, withClient(async (req, res, client) => {
    res.json({ success: true, ...(await rackData(client, req)) });
  }));

  app.get(`${BASE}/audits/alerts`, authenticateToken, withClient(async (req, res, client) => {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    const { rows } = await client.query(
      `SELECT a.id, a.audit_code, a.kind, a.box_id, a.box_code, a.location_code, a.container_code,
              a.finished_at, a.accuracy, a.expected, a.found, a.missing, a.extra, a.unknown,
              COALESCE(uf.full_name, us.full_name) AS audit_by,
              (SELECT COUNT(*)::int FROM fabric_inventory_audit_items i JOIN fabric_rolls r ON r.id = i.roll_id
                WHERE i.audit_id = a.id AND i.result = 'extra' AND i.fixed_at IS NULL AND r.status = 'in_stock') AS extra_open,
              NOT EXISTS (SELECT 1 FROM fabric_inventory_audits n
                           WHERE n.box_id = a.box_id AND n.status = 'closed' AND n.finished_at > a.finished_at) AS latest,
              (s.audit_id IS NOT NULL) AS seen
         FROM fabric_inventory_audits a
         LEFT JOIN users us ON us.id = a.started_by
         LEFT JOIN users uf ON uf.id = a.finished_by
         LEFT JOIN fabric_audit_alert_seen s ON s.audit_id = a.id AND s.user_id = $2
        WHERE a.status = 'closed' AND (a.missing + a.extra + a.unknown) > 0
          AND a.finished_at >= now() - ($1 || ' days')::interval
        ORDER BY a.finished_at DESC
        LIMIT 200`,
      [String(days), req.user?.id || 0]
    );
    const alerts = rows.map((a) => ({ ...a, accuracy: a.accuracy == null ? null : Number(a.accuracy) }));
    res.json({ success: true, days, alerts, unseen: alerts.filter((a) => !a.seen && a.latest).length });
  }));

  app.post(`${BASE}/audits/alerts/seen`, authenticateToken, withClient(async (req, res, client) => {
    const userId = req.user?.id;
    if (!userId) return fail(res, 401, "Sesión no válida.");
    const ids = idList(req.body?.ids);
    const days = Math.min(365, Math.max(1, parseInt(req.body?.days, 10) || 30));
    const r = ids.length
      ? await client.query(
        `INSERT INTO fabric_audit_alert_seen(user_id, audit_id)
         SELECT $1, a.id FROM fabric_inventory_audits a WHERE a.id = ANY($2::bigint[])
         ON CONFLICT DO NOTHING`, [userId, ids])
      : await client.query(
        `INSERT INTO fabric_audit_alert_seen(user_id, audit_id)
         SELECT $1, a.id FROM fabric_inventory_audits a
          WHERE a.status = 'closed' AND (a.missing + a.extra + a.unknown) > 0
            AND a.finished_at >= now() - ($2 || ' days')::interval
         ON CONFLICT DO NOTHING`, [userId, String(days)]);
    res.json({ success: true, marked: r.rowCount });
  }));

  app.get(`${BASE}/audits`, authenticateToken, withClient(async (req, res, client) => {
    const ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || "");
    const where = [], params = [];
    if (ok(req.query.from)) { params.push(req.query.from); where.push(`COALESCE(a.finished_at, a.started_at)::date >= $${params.length}`); }
    if (ok(req.query.to)) { params.push(req.query.to); where.push(`COALESCE(a.finished_at, a.started_at)::date <= $${params.length}`); }
    const st = ["open", "closed", "cancelled"].includes(req.query.status) ? req.query.status : null;
    if (st) { params.push(st); where.push(`a.status = $${params.length}`); }
    else where.push(`a.status <> 'cancelled'`);
    // kind=almacen|recurrente|espontanea|reetiquetado ; mine=1 → only the audits this user started
    if (["almacen", "recurrente", "espontanea", "reetiquetado"].includes(req.query.kind)) { params.push(req.query.kind); where.push(`a.kind = $${params.length}`); }
    // Control interno sees only its own audits.
    if ((req.query.mine === "1" || isCI(req)) && req.user?.id) { params.push(req.user.id); where.push(`a.started_by = $${params.length}`); }
    const { rows } = await client.query(
      `SELECT a.*, us.full_name AS started_by_name, uf.full_name AS finished_by_name,
              (SELECT COUNT(*)::int FROM fabric_inventory_audit_items i WHERE i.audit_id = a.id AND i.result = 'found') AS found_now,
              (SELECT COUNT(*)::int FROM fabric_inventory_audit_items i WHERE i.audit_id = a.id AND i.scanned_at IS NOT NULL) AS scanned_now
         FROM fabric_inventory_audits a
         LEFT JOIN users us ON us.id = a.started_by
         LEFT JOIN users uf ON uf.id = a.finished_by
        ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY COALESCE(a.finished_at, a.started_at) DESC
        LIMIT 1000`, params);
    res.json({ success: true, audits: rows });
  }));

  app.get(`${BASE}/audits/:id`, authenticateToken, withClient(async (req, res, client) => {
    const id = auditId(req);
    const A = await auditRow(client, id);
    if (!A) return fail(res, 404, "Auditoría no encontrada.");
    if (cannotView(req, A)) return fail(res, 403, "Esta auditoría está en curso por otra persona.");
    // While open the expected list is not returned (blind count): only what was scanned.
    const items = await auditItems(client, id, A.status === "open");
    const now = CI_BLIND_COUNT && isCI(req) ? null : await boxNow(client, A);
    res.json({ success: true, audit: A, counts: await auditCounts(client, id), items, box_now: now });
  }));

  // ----------------------------------------------------------------------
  //  COUNT BY COLOR — audit rolls whose label cannot be seen
  // ----------------------------------------------------------------------
  // The auditor scans the rolls that show a label, then types how many of the other
  // rolls he sees of each color. At «Terminar», per color, the unscanned expected rolls
  // count as found up to that number (marked «por conteo»); the rest stay missing, and
  // any extra counted roll is a «sobrante contado» (unknown, no roll number).
  //   GET  /audits/:id/colors   colors of the container (names only, no quantities)
  //   POST /audits/:id/count    { counts: [{ color, qty }] }  saved until «Terminar»
  const colorKey = (c) => String(c || "").trim().toUpperCase() || "SIN COLOR";

  // Rolls moved into the container since its last audit: a «scan these» list, shown
  // only once the audit has started (control interno: its own audits).
  app.get(`${BASE}/audits/:id/moved`, authenticateToken, withClient(async (req, res, client) => {
    const id = auditId(req);
    const A = await auditRow(client, id);
    if (!A) return fail(res, 404, "Auditoría no encontrada.");
    if (notMine(req, A)) return fail(res, 403, "Esta auditoría es de otra persona.");
    if (A.kind === "reetiquetado") return res.json({ success: true, rolls: [] });
    res.json({ success: true, rolls: await movedRolls(client, A) });
  }));

  app.get(`${BASE}/audits/:id/colors`, authenticateToken, withClient(async (req, res, client) => {
    const id = auditId(req);
    const A = await auditRow(client, id);
    if (!A) return fail(res, 404, "Auditoría no encontrada.");
    if (notMine(req, A)) return fail(res, 403, "Esta auditoría es de otra persona.");
    const colors = (await client.query(
      `SELECT DISTINCT COALESCE(NULLIF(UPPER(TRIM(r.color)), ''), 'SIN COLOR') AS color
         FROM fabric_inventory_audit_items i LEFT JOIN fabric_rolls r ON r.id = i.roll_id
        WHERE i.audit_id = $1 AND i.expected
        ORDER BY 1`, [id])).rows.map((r) => r.color);
    const box = (await client.query(`SELECT end_labeled_at FROM fabric_boxes WHERE id = $1`, [A.box_id])).rows[0];
    const moved = (await movedRolls(client, A)).length;
    // Single-color container without end labels: counting cannot tell rolls apart, so
    // «Terminar» asks for CI_SPOT_CHECK rolls pulled out and scanned.
    const spotCheck = !box?.end_labeled_at && colors.length === 1 ? CI_SPOT_CHECK : 0;
    res.json({ success: true, colors, counts: A.color_counts || [], end_labeled: !!box?.end_labeled_at,
      moved, spot_check: spotCheck, scanned: (await auditCounts(client, id)).scanned });
  }));

  app.post(`${BASE}/audits/:id/count`, authenticateToken, withClient(async (req, res, client) => {
    const id = auditId(req);
    const A = await auditRow(client, id);
    if (!A) return fail(res, 404, "Auditoría no encontrada.");
    if (notMine(req, A)) return fail(res, 403, "Esta auditoría es de otra persona.");
    if (A.status !== "open") return fail(res, 409, "Esta auditoría ya está cerrada.");
    const late = await ciTimeOver(client, A);
    if (late) return fail(res, 409, late, { code: "time_over" });
    const merged = new Map();
    for (const c of Array.isArray(req.body?.counts) ? req.body.counts : []) {
      const qty = Math.max(0, Math.min(999, parseInt(c?.qty, 10) || 0));
      const k = colorKey(c?.color).slice(0, 80);
      if (qty) merged.set(k, (merged.get(k) || 0) + qty);
    }
    const counts = [...merged].map(([color, qty]) => ({ color, qty }));
    await client.query(`UPDATE fabric_inventory_audits SET color_counts = $2 WHERE id = $1`,
      [id, counts.length ? JSON.stringify(counts) : null]);
    res.json({ success: true, counts, total: counts.reduce((s, c) => s + c.qty, 0) });
  }));

  // Apply the saved color counts to an audit (called by «Terminar», inside its transaction).
  async function applyColorCounts(client, A, userId) {
    const counts = Array.isArray(A.color_counts) ? A.color_counts : [];
    if (!counts.length) return;
    // Recently moved rolls must be scanned: a count never marks them as found.
    const moved = new Set((await movedRolls(client, A)).map((m) => String(m.roll_id)));
    const left = (await client.query(
      `SELECT i.id, i.roll_id, COALESCE(NULLIF(UPPER(TRIM(r.color)), ''), 'SIN COLOR') AS color
         FROM fabric_inventory_audit_items i LEFT JOIN fabric_rolls r ON r.id = i.roll_id
        WHERE i.audit_id = $1 AND i.expected AND i.scanned_at IS NULL AND i.result = 'missing'
        ORDER BY i.roll_no`, [A.id])).rows.filter((x) => !moved.has(String(x.roll_id)));
    for (const { color, qty } of counts) {
      const mine = left.filter((x) => x.color === color).slice(0, qty);
      if (mine.length) {
        await client.query(
          `UPDATE fabric_inventory_audit_items SET result = 'found', counted = TRUE, scanned_at = now(), scanned_by = $2
            WHERE id = ANY($1::bigint[])`, [mine.map((x) => x.id), userId]);
      }
      for (let k = mine.length + 1; k <= qty; k++) {
        await client.query(
          `INSERT INTO fabric_inventory_audit_items(audit_id, roll_no, expected, result, counted, count_color, scanned_at, scanned_by)
           VALUES ($1, $2, FALSE, 'unknown', TRUE, $3, now(), $4) ON CONFLICT (audit_id, roll_no) DO NOTHING`,
          [A.id, `CONTEO-${color}-${k}`.slice(0, 80), color, userId]);
      }
    }
  }

  // ----------------------------------------------------------------------
  //  ROLL END LABELS — one-time relabeling of rolls already in the warehouse
  // ----------------------------------------------------------------------
  // Many rolls (Skytex) have their ticket on the side, so an auditor has to pull every
  // roll out to scan it. The warehouse team prints, per container, one sticker per
  // roll (barcode = roll number, the same value the scanner already reads) and sticks
  // it on the roll end. When a container is done, it is marked as labeled.
  //   GET  /roll-labels/boxes            placed containers, rolls, labeled or not
  //   GET  /roll-labels/box/:id          in-stock rolls of one container (to print)
  //   POST /roll-labels/box/:id/done     { done: true | false }   (warehouse, CEO, admin)
  //   POST /roll-labels/box/:id/verify   start / resume the relabeling audit (RE-00001):
  //                                      scan every sticker once it is on the roll; when
  //                                      it is finished the container is marked labeled
  // Control interno relabels too, but only containers it finished auditing in the last
  // CI_RELABEL_DAYS days: the sheets list what is inside, so they never come before the
  // count (the audit stays blind). It cannot just mark a container: it has to finish the
  // relabeling audit, which compares the real rolls with its earlier count.
  // Relabeling is outside the daily task's clock.
  const LABEL_ROLES = ["fabric_warehouse", "master", "admin", "control_internal"];
  const labelsOnly = (req, res) => {
    if (LABEL_ROLES.includes(req.user?.role)) return true;
    fail(res, 403, "Sin acceso a las etiquetas de los rollos.");
    return false;
  };
  // Control interno: did this user finish a count of this container in the last few days?
  const auditedByMe = async (client, boxId, userId) => (await myRecentAudited(client, userId)).has(String(boxId));

  app.get(`${BASE}/roll-labels/boxes`, authenticateToken, withClient(async (req, res, client) => {
    if (!labelsOnly(req, res)) return;
    const ci = isCI(req);
    const all = (await client.query(
      `SELECT b.id, b.code, l.code AS location_code, c.code AS container_code,
              b.end_labeled_at, u.full_name AS end_labeled_by_name,
              (SELECT COUNT(*)::int FROM fabric_rolls r WHERE r.box_id = b.id AND r.status = 'in_stock') AS stored,
              (SELECT a.finished_at FROM fabric_inventory_audits a
                WHERE a.box_id = b.id AND a.status = 'closed' AND COALESCE(a.finished_by, a.started_by) = $1
                ORDER BY a.finished_at DESC LIMIT 1) AS my_audit_at
         FROM fabric_boxes b
         JOIN fabric_locations l ON l.id = b.location_id
         LEFT JOIN fabric_containers c ON c.id = l.container_id
         LEFT JOIN users u ON u.id = b.end_labeled_by
        WHERE b.is_active
        ORDER BY c.code, l.sort_order, l.code`, [req.user?.id || 0])).rows;
    const withRolls = all.filter((b) => b.stored > 0);
    const totals = {
      boxes: withRolls.length, labeled: withRolls.filter((b) => b.end_labeled_at).length,
      rolls: withRolls.reduce((s, b) => s + b.stored, 0),
      rolls_labeled: withRolls.filter((b) => b.end_labeled_at).reduce((s, b) => s + b.stored, 0),
    };
    // Control interno sees only the containers it audited in the last CI_RELABEL_DAYS days.
    const mine = ci ? await myRecentAudited(client, req.user.id) : null;
    const boxes = ci ? all.filter((b) => mine.has(String(b.id))) : all;
    // Its own open relabeling audit per container (to continue scanning stickers).
    const open = (await client.query(
      `SELECT box_id, id FROM fabric_inventory_audits WHERE kind = 'reetiquetado' AND status = 'open' AND started_by = $1`,
      [req.user?.id || 0])).rows;
    boxes.forEach((b) => { b.relabel_audit_id = open.find((o) => String(o.box_id) === String(b.id))?.id || null; });
    res.json({ success: true, boxes, totals, audited_only: ci, relabel_days: CI_RELABEL_DAYS });
  }));

  app.get(`${BASE}/roll-labels/box/:id`, authenticateToken, withClient(async (req, res, client) => {
    if (!labelsOnly(req, res)) return;
    const id = parseInt(req.params.id, 10) || 0;
    const B = await boxInfo(client, id);
    if (!B) return fail(res, 404, "Contenedor no encontrado.");
    if (isCI(req) && !(await auditedByMe(client, id, req.user.id))) {
      return fail(res, 403, `Primero audite ${B.code}. Las etiquetas se imprimen después del conteo (hasta ${CI_RELABEL_DAYS} días después).`);
    }
    const rolls = (await client.query(
      `SELECT r.id, r.roll_no, r.color, r.fabric_name, r.yards, r.lot, r.po_number, r.supplier
         FROM fabric_rolls r WHERE r.box_id = $1 AND r.status = 'in_stock'
        ORDER BY r.color NULLS LAST, r.roll_no`, [id])).rows;
    res.json({ success: true, box: B, rolls });
  }));

  app.post(`${BASE}/roll-labels/box/:id/done`, authenticateToken, withClient(async (req, res, client) => {
    if (!labelsOnly(req, res)) return;
    const id = parseInt(req.params.id, 10) || 0;
    if (isCI(req)) return fail(res, 403, "Escanee cada etiqueta en «Verificar etiquetas»: al terminar, el contenedor queda marcado.");
    const done = req.body?.done !== false;
    const r = await client.query(
      `UPDATE fabric_boxes SET end_labeled_at = ${done ? "now()" : "NULL"}, end_labeled_by = ${done ? "$2" : "NULL"}
        WHERE id = $1 RETURNING id, code, end_labeled_at`, done ? [id, req.user?.id || null] : [id]);
    if (!r.rows[0]) return fail(res, 404, "Contenedor no encontrado.");
    res.json({ success: true, box: r.rows[0] });
  }));

  // Relabeling audit: once the stickers are on, scan each one. Finishing it marks the
  // container as labeled; its result stays in the audit log next to the earlier count.
  app.post(`${BASE}/roll-labels/box/:id/verify`, authenticateToken, withClient(async (req, res, client) => {
    if (!labelsOnly(req, res)) return;
    const id = parseInt(req.params.id, 10) || parseInt(req.body?.boxId, 10) || 0;
    const B = await boxInfo(client, id);
    if (!B) return fail(res, 404, "Contenedor no encontrado.");
    if (isCI(req) && !(await auditedByMe(client, id, req.user.id))) {
      return fail(res, 403, `Primero audite ${B.code}.`);
    }
    const r = await startAudit(client, B, { userId: req.user?.id || null, kind: "reetiquetado" });
    res.json({ success: true, relabel: true, ...r });
  }));

  // ======================================================================
  //  CONTROL INTERNO — daily recurring audit (auditoría recurrente)
  // ======================================================================
  //   GET  /control-internal/today            today's task (created on first call, with
  //                                           its random containers; the list is hidden
  //                                           until «Iniciar»)
  //   POST /control-internal/today/start      start the timer (CI_TASK_MINUTES)
  //   POST /control-internal/today/audit      { boxId } start / resume the audit of one
  //                                           container of today's task
  //   GET  /control-internal/history?days=30  past tasks + totals (control interno: own;
  //                                           master / admin: everyone)
  //   GET  /control-internal/rack             racks: every location with its container
  //                                           and last audits (CEO container view)
  // Task status: pending → in_progress → completed (all containers audited in time)
  //                                    → expired   (time over; open audits cancelled)

  const CI_MINUTES = Math.max(5, Math.min(240, parseInt(process.env.CI_TASK_MINUTES, 10) || 35));
  const CI_BOXES = Math.max(1, Math.min(50, parseInt(process.env.CI_TASK_BOXES, 10) || 7));
  const CI_TZ = String(process.env.CI_TIMEZONE || "America/Mexico_City");

  const ciToday = async (client) =>
    (await client.query(`SELECT to_char((now() AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS d`, [CI_TZ])).rows[0].d;

  // Random containers for a new task: placed and active, with rolls first, spread over the
  // divisions (one per division before a second one anywhere). While the warehouse is
  // being relabeled, containers WITHOUT end labels come first — single-color ones first,
  // where counting is weakest — so each day's audit is also the next relabeling. Once
  // every container is labeled, the pick is simply random.
  async function ciPickBoxes(client, n) {
    return (await client.query(
      `SELECT x.id, x.code, x.location_code, x.container_code
         FROM (
           SELECT b.id, b.code, l.code AS location_code, c.code AS container_code,
                  EXISTS (SELECT 1 FROM fabric_rolls r WHERE r.box_id = b.id AND r.status = 'in_stock') AS has_rolls,
                  (b.end_labeled_at IS NOT NULL) AS labeled,
                  ((SELECT COUNT(DISTINCT COALESCE(NULLIF(UPPER(TRIM(r.color)), ''), '-')) FROM fabric_rolls r
                     WHERE r.box_id = b.id AND r.status = 'in_stock') = 1) AS single_color,
                  row_number() OVER (PARTITION BY l.container_id, (b.end_labeled_at IS NOT NULL) ORDER BY random()) AS rn
             FROM fabric_boxes b
             JOIN fabric_locations l ON l.id = b.location_id
             LEFT JOIN fabric_containers c ON c.id = l.container_id
            WHERE b.is_active
         ) x
        ORDER BY x.has_rolls DESC, x.labeled ASC, x.single_color DESC, x.rn, random()
        LIMIT $1`, [n])).rows;
  }

  // Close the task when it is done or its time is over.
  async function ciRefresh(client, taskId) {
    const t = (await client.query(
      `SELECT t.*, (t.deadline_at IS NOT NULL AND now() > t.deadline_at) AS late,
              (SELECT COUNT(*)::int FROM ci_daily_task_items i WHERE i.task_id = t.id) AS total,
              (SELECT COUNT(*)::int FROM ci_daily_task_items i JOIN fabric_inventory_audits a ON a.id = i.audit_id
                WHERE i.task_id = t.id AND a.status = 'closed') AS done,
              (SELECT MAX(a.finished_at) FROM ci_daily_task_items i JOIN fabric_inventory_audits a ON a.id = i.audit_id
                WHERE i.task_id = t.id AND a.status = 'closed') AS last_done
         FROM ci_daily_tasks t WHERE t.id = $1`, [taskId])).rows[0];
    if (!t || t.status !== "in_progress") return;
    if (t.total > 0 && t.done >= t.total) {
      await client.query(`UPDATE ci_daily_tasks SET status = 'completed', finished_at = $2 WHERE id = $1`, [taskId, t.last_done]);
    } else if (t.late) {
      await client.query(
        `UPDATE fabric_inventory_audits SET status = 'cancelled', finished_at = now(),
                note = COALESCE(note || ' · ', '') || 'Tiempo agotado (auditoría recurrente)'
          WHERE ci_task_id = $1 AND status = 'open'`, [taskId]);
      await client.query(`UPDATE ci_daily_tasks SET status = 'expired', finished_at = deadline_at WHERE id = $1`, [taskId]);
    }
  }

  // The task as the screen needs it. The containers are shown only after «Iniciar».
  async function ciTaskPayload(client, taskId) {
    await ciRefresh(client, taskId);
    const t = (await client.query(
      `SELECT t.*, u.full_name AS user_name, u.username,
              GREATEST(0, EXTRACT(EPOCH FROM (t.deadline_at - now())))::int AS seconds_left
         FROM ci_daily_tasks t LEFT JOIN users u ON u.id = t.user_id WHERE t.id = $1`, [taskId])).rows[0];
    if (!t) return null;
    const items = (await client.query(
      `SELECT i.id, i.position, i.box_id, i.box_code, i.location_code, i.container_code, i.audit_id,
              a.status AS audit_status, a.accuracy, a.expected, a.found, a.missing, a.extra, a.unknown, a.finished_at,
              (SELECT COUNT(*)::int FROM fabric_inventory_audit_items ai WHERE ai.audit_id = a.id AND ai.scanned_at IS NOT NULL) AS scanned
         FROM ci_daily_task_items i
         LEFT JOIN fabric_inventory_audits a ON a.id = i.audit_id
        WHERE i.task_id = $1 ORDER BY i.position`, [taskId])).rows
      .map((i) => ({
        ...i,
        state: i.audit_status === "closed" ? "done"
          : i.audit_status === "open" ? "in_progress"
          : t.status === "expired" ? "missed" : "pending",
      }));
    const done = items.filter((i) => i.state === "done");
    const acc = (() => {
      const f = done.reduce((s, i) => s + (i.found || 0), 0);
      const d = done.reduce((s, i) => s + (i.found || 0) + (i.missing || 0) + (i.extra || 0) + (i.unknown || 0), 0);
      return d ? Math.round((f / d) * 1000) / 10 : null;
    })();
    const reveal = t.status !== "pending";
    return {
      task: { ...t, total: items.length, done: done.length, accuracy: acc },
      items: reveal ? items : [],
    };
  }

  const ciOnly = (req, res) => {
    if (!isCI(req)) { fail(res, 403, "Solo el usuario de control interno tiene tarea diaria."); return false; }
    return true;
  };

  app.get(`${BASE}/control-internal/today`, authenticateToken, withClient(async (req, res, client) => {
    if (!ciOnly(req, res)) return;
    const day = await ciToday(client);
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO ci_daily_tasks(user_id, task_date, minutes, box_target) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, task_date) DO NOTHING`, [req.user.id, day, CI_MINUTES, CI_BOXES]);
    await client.query(
      `UPDATE ci_daily_tasks SET code = 'AR-' || lpad(nextval('ci_recurrent_code_seq')::text, 5, '0')
        WHERE user_id = $1 AND task_date = $2 AND code IS NULL`, [req.user.id, day]);
    const t = (await client.query(`SELECT * FROM ci_daily_tasks WHERE user_id = $1 AND task_date = $2 FOR UPDATE`, [req.user.id, day])).rows[0];
    const has = (await client.query(`SELECT COUNT(*)::int AS n FROM ci_daily_task_items WHERE task_id = $1`, [t.id])).rows[0].n;
    if (!has && t.status === "pending") {
      const boxes = await ciPickBoxes(client, t.box_target);
      let pos = 0;
      for (const b of boxes) {
        pos += 1;
        await client.query(
          `INSERT INTO ci_daily_task_items(task_id, position, box_id, box_code, location_code, container_code)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (task_id, box_id) DO NOTHING`,
          [t.id, pos, b.id, b.code, b.location_code, b.container_code]);
      }
    }
    await client.query("COMMIT");
    res.json({ success: true, date: day, ...(await ciTaskPayload(client, t.id)) });
  }));

  app.post(`${BASE}/control-internal/today/start`, authenticateToken, withClient(async (req, res, client) => {
    if (!ciOnly(req, res)) return;
    const day = await ciToday(client);
    const t = (await client.query(`SELECT * FROM ci_daily_tasks WHERE user_id = $1 AND task_date = $2`, [req.user.id, day])).rows[0];
    if (!t) return fail(res, 404, "Abra primero el tablero para generar la tarea de hoy.");
    const n = (await client.query(`SELECT COUNT(*)::int AS n FROM ci_daily_task_items WHERE task_id = $1`, [t.id])).rows[0].n;
    if (!n) return fail(res, 409, "No hay contenedores colocados en el almacén para auditar hoy.");
    if (t.status === "pending") {
      await client.query(
        `UPDATE ci_daily_tasks SET status = 'in_progress', started_at = now(),
                deadline_at = now() + (minutes || ' minutes')::interval
          WHERE id = $1 AND status = 'pending'`, [t.id]);
    }
    res.json({ success: true, date: day, ...(await ciTaskPayload(client, t.id)) });
  }));

  app.post(`${BASE}/control-internal/today/audit`, authenticateToken, withClient(async (req, res, client) => {
    if (!ciOnly(req, res)) return;
    const day = await ciToday(client);
    const t = (await client.query(`SELECT * FROM ci_daily_tasks WHERE user_id = $1 AND task_date = $2`, [req.user.id, day])).rows[0];
    if (!t) return fail(res, 404, "No hay tarea para hoy.");
    await ciRefresh(client, t.id);
    const st = (await client.query(`SELECT status FROM ci_daily_tasks WHERE id = $1`, [t.id])).rows[0].status;
    if (st === "pending") return fail(res, 409, "Inicie la tarea de hoy para ver y auditar los contenedores.");
    if (st === "expired") return fail(res, 409, `Se terminó el tiempo de la tarea de hoy (${t.minutes} min).`, { code: "time_over" });
    if (st === "completed") return fail(res, 409, "La tarea de hoy ya está completa.");

    // { boxId } from the list, or { raw }: a scanned container, spot or roll.
    let boxId = parseInt(req.body?.boxId, 10);
    let firstRoll = null;
    if (!boxId) {
      const raw = String(req.body?.raw ?? "");
      if (!cleanScan(raw)) return fail(res, 400, "Escanee un contenedor de la auditoría o un rollo.");
      let hit = await classifyScan(client, raw, "box", false);
      if (hit?.kind === "invalid_box") {
        const f = await findScannedRoll(client, raw);
        if (!f.error && f.rows.length) hit = null; else return fail(res, 409, hit.error);
      }
      if (hit?.kind === "box") boxId = hit.box.id;
      else if (hit?.kind === "location") boxId = hit.location.box_id;
      else {
        const f = await findScannedRoll(client, raw);
        const r = !f.error ? f.rows.find((x) => x.box_id) : null;
        if (r) { boxId = r.box_id; firstRoll = raw; }
      }
      if (!boxId) return fail(res, 404, "No se reconoce. Escanee un contenedor de la auditoría de hoy o un rollo que esté en él.");
    }
    const item = (await client.query(`SELECT * FROM ci_daily_task_items WHERE task_id = $1 AND box_id = $2`, [t.id, boxId])).rows[0];
    if (!item) {
      const list = (await client.query(`SELECT box_code FROM ci_daily_task_items WHERE task_id = $1 ORDER BY position`, [t.id])).rows.map((x) => x.box_code);
      const code = (await boxInfo(client, boxId))?.code || "Ese contenedor";
      return fail(res, 409, `${code} no está en la auditoría ${t.code || "de hoy"}. Contenedores: ${list.join(", ")}.`);
    }
    const B = await boxInfo(client, boxId);
    if (!B) return fail(res, 404, "Contenedor no encontrado.");
    const done = item.audit_id
      ? (await client.query(`SELECT status FROM fabric_inventory_audits WHERE id = $1`, [item.audit_id])).rows[0]?.status === "closed"
      : false;
    if (done) return fail(res, 409, `${B.code} ya está auditado hoy.`);
    const r = await startAudit(client, B, { userId: req.user.id, kind: "recurrente", taskId: t.id });
    res.json({ success: true, ...r, firstRoll });
  }));

  app.get(`${BASE}/control-internal/history`, authenticateToken, withClient(async (req, res, client) => {
    if (!CI_ROLES.includes(req.user?.role)) return fail(res, 403, "Sin acceso a control interno.");
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    const own = isCI(req);
    // Close any task left in progress whose time is over (nobody opened the screen since).
    const stale = (await client.query(
      `SELECT id FROM ci_daily_tasks WHERE status = 'in_progress' AND deadline_at < now() ${own ? "AND user_id = $1" : ""}`,
      own ? [req.user.id] : [])).rows;
    for (const s of stale) await ciRefresh(client, s.id);

    const tParams = [String(days), CI_TZ];
    if (own) tParams.push(req.user.id);
    const params = [String(days)];
    if (own) params.push(req.user.id);
    const tasks = (await client.query(
      `SELECT t.id, t.code, to_char(t.task_date, 'YYYY-MM-DD') AS task_date, t.status, t.minutes, t.box_target,
              t.started_at, t.deadline_at, t.finished_at, u.full_name AS user_name, u.username,
              COUNT(i.id)::int AS total,
              COUNT(a.id) FILTER (WHERE a.status = 'closed')::int AS done,
              COALESCE(SUM(a.found) FILTER (WHERE a.status = 'closed'), 0)::int AS found,
              COALESCE(SUM(a.found + a.missing + a.extra + a.unknown) FILTER (WHERE a.status = 'closed'), 0)::int AS counted,
              COALESCE(SUM(a.missing) FILTER (WHERE a.status = 'closed'), 0)::int AS missing,
              COALESCE(SUM(a.extra + a.unknown) FILTER (WHERE a.status = 'closed'), 0)::int AS extra,
              COALESCE(json_agg(json_build_object(
                'box_code', i.box_code, 'location_code', i.location_code, 'container_code', i.container_code,
                'audit_id', a.id, 'audit_status', a.status, 'accuracy', a.accuracy) ORDER BY i.position)
                FILTER (WHERE i.id IS NOT NULL), '[]') AS items
         FROM ci_daily_tasks t
         LEFT JOIN users u ON u.id = t.user_id
         LEFT JOIN ci_daily_task_items i ON i.task_id = t.id
         LEFT JOIN fabric_inventory_audits a ON a.id = i.audit_id
        WHERE t.task_date >= (now() AT TIME ZONE $2)::date - ($1 || ' days')::interval
          ${own ? "AND t.user_id = $3" : ""}
        GROUP BY t.id, u.full_name, u.username
        ORDER BY t.task_date DESC, t.id DESC`, tParams)).rows
      .map((t) => ({ ...t, accuracy: t.counted ? Math.round((t.found / t.counted) * 1000) / 10 : null }));

    const spont = (await client.query(
      `SELECT COUNT(*)::int AS audits, COALESCE(SUM(found),0)::int AS found,
              COALESCE(SUM(found + missing + extra + unknown),0)::int AS counted
         FROM fabric_inventory_audits
        WHERE kind = 'espontanea' AND status = 'closed' AND finished_at >= now() - ($1 || ' days')::interval
          ${own ? "AND started_by = $2" : ""}`, params)).rows[0];

    const closed = tasks.filter((t) => t.status === "completed" || t.status === "expired");
    const boxesPlanned = closed.reduce((s, t) => s + t.total, 0);
    const boxesDone = closed.reduce((s, t) => s + t.done, 0);
    const found = tasks.reduce((s, t) => s + t.found, 0);
    const counted = tasks.reduce((s, t) => s + t.counted, 0);
    res.json({
      success: true, days, minutes: CI_MINUTES, boxes: CI_BOXES, tasks,
      totals: {
        tasks: tasks.length,
        completed: tasks.filter((t) => t.status === "completed").length,
        expired: tasks.filter((t) => t.status === "expired").length,
        compliance: boxesPlanned ? Math.round((boxesDone / boxesPlanned) * 1000) / 10 : null,
        accuracy: counted ? Math.round((found / counted) * 1000) / 10 : null,
        spontaneous: { ...spont, accuracy: spont.counted ? Math.round((spont.found / spont.counted) * 1000) / 10 : null },
      },
    });
  }));

  // ----------------------------------------------------------------------
  //  GET /control-internal/rack — racks for the CEO's container view
  // ----------------------------------------------------------------------
  // Every division as a rack: each location is a cell (level 1 = floor, counted up;
  // slot 1 = left), with its container, rolls and last audits, so the screen can show
  // which container is above or below another.
  // Position: fabric_locations.rack_level / rack_slot when set; otherwise the locations
  // of the division, in their order (sort_order, code), fill each column from the top
  // down, CI_RACK_LEVELS (default 2) per column: A01 up, A02 down, A03 up, A04 down…
  const CI_RACK_LEVELS = Math.max(1, Math.min(12, parseInt(process.env.CI_RACK_LEVELS, 10) || 2));

  app.get(`${BASE}/control-internal/rack`, authenticateToken, withClient(async (req, res, client) => {
    if (!CI_ROLES.includes(req.user?.role)) return fail(res, 403, "Sin acceso a control interno.");
    res.json({ success: true, ...(await rackData(client, req)) });
  }));

  // Racks for /control-internal/rack (CEO) and /audits/rack (warehouse). Per cell, besides
  // the container and its last audits: audit_by (who did the last audit), extra_open
  // (sobrantes of that audit still in stock in another container, i.e. still to move)
  // and open_audit_id (an audit of that container is being counted right now).
  async function rackData(client, req) {
    const rows = (await client.query(
      `SELECT l.id AS location_id, l.code AS location_code, l.rack_level, l.rack_slot,
              c.id AS division_id, c.code AS division_code, c.name AS division_name,
              b.id AS box_id, b.code AS box_code, b.end_labeled_at,
              (SELECT COUNT(*)::int FROM fabric_rolls r WHERE r.box_id = b.id AND r.status = 'in_stock') AS stored,
              (SELECT COALESCE(SUM(r.yards), 0) FROM fabric_rolls r WHERE r.box_id = b.id AND r.status = 'in_stock') AS yards,
              la.id AS audit_id, la.audit_code, la.kind AS audit_kind, la.accuracy, la.finished_at,
              la.expected, la.found, la.missing, la.extra, la.unknown,
              COALESCE(luf.full_name, lus.full_name) AS audit_by,
              (SELECT COUNT(*)::int FROM fabric_inventory_audit_items i JOIN fabric_rolls r ON r.id = i.roll_id
                WHERE i.audit_id = la.id AND i.result = 'extra' AND i.fixed_at IS NULL AND r.status = 'in_stock') AS extra_open,
              (SELECT o.id FROM fabric_inventory_audits o WHERE o.box_id = b.id AND o.status = 'open'
                ORDER BY o.id DESC LIMIT 1) AS open_audit_id,
              la.started_by AS la_started_by, la.finished_by AS la_finished_by,
              ci.started_by AS ci_started_by, ci.finished_by AS ci_finished_by,
              ci.id AS ci_audit_id, ci.audit_code AS ci_audit_code, ci.kind AS ci_kind,
              ci.accuracy AS ci_accuracy, ci.finished_at AS ci_finished_at,
              (SELECT COUNT(*)::int FROM fabric_inventory_audits x
                WHERE x.box_id = b.id AND x.status = 'closed' AND x.kind IN ('recurrente', 'espontanea', 'reetiquetado')
                  AND x.finished_at >= now() - interval '90 days') AS ci_audits_90
         FROM fabric_locations l
         JOIN fabric_containers c ON c.id = l.container_id
         LEFT JOIN LATERAL (SELECT * FROM fabric_boxes bx WHERE bx.location_id = l.id AND bx.is_active
                             ORDER BY bx.id LIMIT 1) b ON TRUE
         LEFT JOIN LATERAL (SELECT * FROM fabric_inventory_audits a WHERE a.box_id = b.id AND a.status = 'closed'
                             ORDER BY a.finished_at DESC LIMIT 1) la ON TRUE
         LEFT JOIN users lus ON lus.id = la.started_by
         LEFT JOIN users luf ON luf.id = la.finished_by
         LEFT JOIN LATERAL (SELECT * FROM fabric_inventory_audits a WHERE a.box_id = b.id AND a.status = 'closed'
                               AND a.kind IN ('recurrente', 'espontanea', 'reetiquetado')
                             ORDER BY a.finished_at DESC LIMIT 1) ci ON TRUE
        WHERE c.is_active
        ORDER BY c.code, l.sort_order, l.code`)).rows;

    const divisions = [];
    const byId = new Map();
    for (const r of rows) {
      let d = byId.get(r.division_id);
      if (!d) {
        d = { id: r.division_id, code: r.division_code, name: r.division_name, cells: [] };
        byId.set(r.division_id, d); divisions.push(d);
      }
      d.cells.push(r);
    }
    for (const d of divisions) {
      let i = 0;
      for (const cell of d.cells) {
        if (cell.rack_level && cell.rack_slot) { cell.level = cell.rack_level; cell.slot = cell.rack_slot; }
        else { cell.level = CI_RACK_LEVELS - (i % CI_RACK_LEVELS); cell.slot = Math.floor(i / CI_RACK_LEVELS) + 1; i += 1; }
      }
      d.levels = Math.max(CI_RACK_LEVELS, ...d.cells.map((c) => c.level));
      d.slots = Math.max(1, ...d.cells.map((c) => c.slot));
    }
    // Blind count (CI_BLIND_COUNT): control interno sees roll counts only of containers it just audited.
    if (CI_BLIND_COUNT && isCI(req)) {
      const mine = await myRecentAudited(client, req.user.id);
      divisions.forEach((d) => d.cells.forEach((c) => {
        if (c.box_id && !mine.has(String(c.box_id))) { c.stored = null; c.yards = null; }
      }));
    }
    // Control interno opens only audits it started or finished (see notMine): keep the
    // last audits on screen, but flag which ones this user can open.
    divisions.forEach((d) => d.cells.forEach((c) => {
      c.audit_viewable = canOpenAudit(req, c.audit_id, c.la_started_by, c.la_finished_by);
      c.ci_audit_viewable = canOpenAudit(req, c.ci_audit_id, c.ci_started_by, c.ci_finished_by);
      c.accuracy = c.accuracy == null ? null : Number(c.accuracy);
      delete c.la_started_by; delete c.la_finished_by; delete c.ci_started_by; delete c.ci_finished_by;
    }));
    return { levels: CI_RACK_LEVELS, divisions };
  }

  // ======================================================================
  //  RETURN TO SUPPLIER
  // ======================================================================
  //   POST /returns/scan        { raw } → the roll, if it can be returned
  //   GET  /returns/suppliers   suppliers to return to (from the rolls + past returns)
  //   POST /rolls/return-to-supplier { ids, reason, reference, supplier? }
  //        creates the note DEV-00012 and returns its rolls (for the Excel)
  //   GET  /returns             notes, newest first
  //   GET  /returns/:id         one note with its rolls (download the Excel again)
  app.post(`${BASE}/returns/scan`, authenticateToken, withClient(async (req, res, client) => {
    const raw = String(req.body?.raw ?? "").trim();
    if (!raw) return fail(res, 400, "Escanee la etiqueta del rollo.");
    const f = await findScannedRoll(client, raw);
    if (f.error || !f.rows.length) {
      const hit = await classifyCode(client, raw, null);
      if (hit?.kind === "location") return fail(res, 409, `${hit.location.code} es un lugar. Escanee la etiqueta del rollo.`);
      if (hit?.kind === "box" || hit?.kind === "invalid_box") return fail(res, 409, "Eso es un contenedor. Escanee la etiqueta del rollo.");
      if (f.error) return fail(res, f.status || 400, f.error);
      return fail(res, 404, `No existe el rollo ${f.scan.roll_no}.`);
    }
    const roll = f.rows.find((r) => r.status === "in_stock") || f.rows.find((r) => r.status === "at_inspection") || f.rows[0];
    const why = {
      returned: `${roll.roll_no} ya fue devuelto al proveedor${roll.returned_to ? ` (${roll.returned_to})` : ""}.`,
      requested: `${roll.roll_no} aún no ha llegado (está en la lista por escanear).`,
      assigned: `${roll.roll_no} aún no ha llegado (está en la lista por escanear).`,
      arrived: `${roll.roll_no} llegó pero aún no tiene contenedor. Guárdelo primero.`,
      temporary: `${roll.roll_no} está en el lugar temporal; asígnele contenedor primero.`,
      cancelled: `${roll.roll_no} fue cancelado.`,
    };
    if (!["in_stock", "at_inspection"].includes(roll.status)) return fail(res, 409, why[roll.status] || `${roll.roll_no} no está en inventario.`);
    res.json({ success: true, roll });
  }));

  app.get(`${BASE}/returns/suppliers`, authenticateToken, withClient(async (req, res, client) => {
    const { rows } = await client.query(
      `SELECT name, SUM(in_stock)::int AS in_stock, MAX(last_return) AS last_return FROM (
         SELECT TRIM(supplier) AS name, COUNT(*) FILTER (WHERE status IN ('in_stock','at_inspection')) AS in_stock, NULL::timestamptz AS last_return
           FROM fabric_rolls WHERE NULLIF(TRIM(supplier), '') IS NOT NULL GROUP BY TRIM(supplier)
         UNION ALL
         SELECT TRIM(supplier), 0, MAX(created_at) FROM fabric_supplier_returns GROUP BY TRIM(supplier)
       ) x GROUP BY name ORDER BY SUM(in_stock) DESC, name LIMIT 200`
    );
    res.json({ success: true, suppliers: rows });
  }));

  app.post(`${BASE}/rolls/return-to-supplier`, authenticateToken, withClient(async (req, res, client) => {
    const ids = idList(req.body?.ids);
    const reason = str(req.body?.reason);
    if (!ids.length) return fail(res, 400, "Seleccione al menos un rollo.");
    if (!reason) return fail(res, 400, "Escriba el motivo de la devolución.");
    const reference = str(req.body?.reference);
    let supplier = str(req.body?.supplier);
    await client.query("BEGIN");
    // Without a supplier chosen (older screens), the rolls' own supplier.
    if (!supplier) {
      const s = await client.query(
        `SELECT COALESCE(NULLIF(TRIM(supplier), ''), NULLIF(TRIM(supplier_code), ''), 'Sin proveedor') AS s, COUNT(*) n
           FROM fabric_rolls WHERE id = ANY($1::bigint[]) GROUP BY 1 ORDER BY 2 DESC`, [ids]);
      supplier = s.rows.length === 1 ? s.rows[0].s : s.rows.map((r) => r.s).join(", ").slice(0, 150) || "Sin proveedor";
    }
    const head = await client.query(
      `INSERT INTO fabric_supplier_returns (supplier, reason, reference, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
      [supplier.slice(0, 150), reason, reference ? reference.slice(0, 120) : null, req.user?.id ?? null]
    );
    const returnId = head.rows[0].id;
    const no = await client.query(
      `UPDATE fabric_supplier_returns SET return_no = 'DEV-' || LPAD(id::text, 5, '0') WHERE id = $1 RETURNING return_no`, [returnId]);
    const returnNo = no.rows[0].return_no;
    // The rolls keep their container and spot in the record (for the Excel);
    // they leave the inventory.
    const { rows } = await client.query(
      `UPDATE fabric_rolls
          SET status = 'returned', out_at = now(), out_reason = $2, out_reference = COALESCE($3, $5),
              returned_to = $4, return_id = $6, updated_at = now()
        WHERE id = ANY($1::bigint[]) AND status IN ('in_stock','at_inspection')
        RETURNING id, location_id, yards`,
      [ids, reason, reference, supplier.slice(0, 150), returnNo, returnId]
    );
    if (!rows.length) {
      await client.query("ROLLBACK");
      return fail(res, 409, "Ninguno de los rollos sigue disponible para devolver.");
    }
    for (const r of rows) {
      await logMove(client, { rollId: r.id, type: "supplier_return", from: r.location_id, reference: reference || returnNo, reason: `${reason} · a ${supplier}`, userId: req.user?.id });
    }
    await client.query(
      `UPDATE fabric_supplier_returns SET rolls = $2, yards = $3 WHERE id = $1`,
      [returnId, rows.length, rows.reduce((s, r) => s + (Number(r.yards) || 0), 0)]
    );
    await client.query("COMMIT");
    const out = await client.query(`${ROLL_SELECT} WHERE r.return_id = $1 ORDER BY r.roll_no`, [returnId]);
    res.json({
      success: true, returned: rows.length, skipped: ids.length - rows.length,
      return: { id: returnId, return_no: returnNo, supplier, reason, reference, rolls: rows.length },
      rolls: out.rows,
    });
  }));

  app.get(`${BASE}/returns`, authenticateToken, withClient(async (req, res, client) => {
    const { rows } = await client.query(
      `SELECT s.*, u.full_name AS user_name FROM fabric_supplier_returns s
         LEFT JOIN users u ON u.id = s.created_by
        ORDER BY s.id DESC LIMIT 300`
    );
    res.json({ success: true, returns: rows });
  }));

  app.get(`${BASE}/returns/:id`, authenticateToken, withClient(async (req, res, client) => {
    const id = parseInt(req.params.id, 10);
    const head = await client.query(
      `SELECT s.*, u.full_name AS user_name FROM fabric_supplier_returns s LEFT JOIN users u ON u.id = s.created_by
        WHERE s.id = $1 OR s.return_no = $2`, [Number.isFinite(id) ? id : 0, String(req.params.id).toUpperCase()]);
    if (!head.rows.length) return fail(res, 404, "No existe esa devolución.");
    const rolls = await client.query(`${ROLL_SELECT} WHERE r.return_id = $1 ORDER BY r.roll_no`, [head.rows[0].id]);
    res.json({ success: true, return: head.rows[0], rolls: rolls.rows });
  }));

  // ======================================================================
  //  REPORTS + DASHBOARD
  // ======================================================================

  const MOVE_COLS = `
    m.id AS movement_id, m.type, m.reference, m.reason, m.created_at AS moved_at,
    u.full_name AS user_name,
    COALESCE(lt.code, lf.code) AS location_code,
    COALESCE(ct.code, cf.code) AS container_code,
    COALESCE(m.to_box_code, m.from_box_code) AS box_code,
    r.id AS roll_id, r.roll_no, r.po_number, r.supplier, r.supplier_code, r.yards, r.meters,
    r.color, r.lot, r.width, r.width_unit, r.weight, r.weight_unit, r.weight_gsm, r.composition, r.fabric_item_number,
    r.fabric_name, r.fabric_type, r.customer, r.item_sku_code, r.status, r.inspection_result,
    to_char(r.arrival_date, 'YYYY-MM-DD') AS arrival_date`;
  const MOVE_JOINS = `
    FROM fabric_roll_movements m
    JOIN fabric_rolls r ON r.id = m.roll_id
    LEFT JOIN fabric_locations lt ON lt.id = m.to_location_id
    LEFT JOIN fabric_containers ct ON ct.id = lt.container_id
    LEFT JOIN fabric_locations lf ON lf.id = m.from_location_id
    LEFT JOIN fabric_containers cf ON cf.id = lf.container_id
    LEFT JOIN users u ON u.id = m.user_id`;

  const dateRange = (req) => {
    const today = new Date().toISOString().slice(0, 10);
    const ok = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
    const from = ok(req.query.from) ? req.query.from : today;
    const to = ok(req.query.to) ? req.query.to : from;
    return { from, to };
  };

  // Inbound: rolls received and stored, grouped by container in the summary.
  //   ?include=inspection_back → also the rolls that came back from inspection
  //   (type «inspection_back»): yards / meters = the balance measured by inspection,
  //   yards_before = what the roll had before, inspection_result = approved / rejected.
  //   Without it the answer is the same as before (dashboard, CEO «Hoy»).
  app.get(`${BASE}/reports/inbound`, authenticateToken, withClient(async (req, res, client) => {
    const { from, to } = dateRange(req);
    const withBack = String(req.query.include || "").split(",").includes("inspection_back");
    const { rows: received } = await client.query(
      `SELECT ${MOVE_COLS} ${MOVE_JOINS}
        WHERE m.type = 'received' AND m.created_at::date BETWEEN $1 AND $2
          AND NOT EXISTS (SELECT 1 FROM fabric_roll_movements u2
                           WHERE u2.roll_id = m.roll_id AND u2.type = 'receive_undone' AND u2.created_at > m.created_at)
        ORDER BY m.created_at DESC`,
      [from, to]
    );
    let back = [];
    if (withBack) {
      // Movement + its balance record (Inspección › Recibir writes both in the same
      // transaction, so they share created_at). Older returns without a balance keep
      // the roll's yards.
      back = (await client.query(
        `SELECT ${MOVE_COLS},
                COALESCE(ir.box_code, m.to_box_code) AS box_code,
                COALESCE(ir.result, m.reason) AS inspection_result,
                ir.yards_before, ir.meters_before, ir.yards_balance, ir.meters_balance, ir.note AS inspection_note
           ${MOVE_JOINS}
           LEFT JOIN LATERAL (SELECT * FROM fabric_inspection_returns x
                               WHERE x.roll_id = m.roll_id AND x.created_at = m.created_at
                               ORDER BY x.id DESC LIMIT 1) ir ON TRUE
          WHERE m.type = 'inspection_back' AND m.created_at::date BETWEEN $1 AND $2
          ORDER BY m.created_at DESC`,
        [from, to]
      )).rows.map((r) => ({
        ...r,
        yards: r.yards_balance ?? r.yards,
        meters: r.meters_balance ?? r.meters,
      }));
    }
    const rows = [...received, ...back].sort((a, b) => new Date(b.moved_at) - new Date(a.moved_at));
    // byContainer = per division (A–E); byBox = per container (F01…).
    const byContainer = {};
    const byBox = {};
    for (const r of rows) {
      const k = r.container_code || "—";
      byContainer[k] = byContainer[k] || { container_code: k, rolls: 0, yards: 0, meters: 0 };
      byContainer[k].rolls++;
      byContainer[k].yards += Number(r.yards) || 0;
      byContainer[k].meters += Number(r.meters) || 0;
      const b = r.box_code || "Sin contenedor";
      byBox[b] = byBox[b] || { box_code: b, location_code: r.location_code, rolls: 0, yards: 0, meters: 0 };
      byBox[b].rolls++;
      byBox[b].yards += Number(r.yards) || 0;
      byBox[b].meters += Number(r.meters) || 0;
    }
    const tot = (list) => ({
      rolls: list.length,
      yards: list.reduce((s, r) => s + (Number(r.yards) || 0), 0),
      meters: list.reduce((s, r) => s + (Number(r.meters) || 0), 0),
    });
    res.json({
      success: true, from, to, rows,
      totals: tot(rows),
      ...(withBack ? { byType: { received: tot(received), inspection_back: tot(back) } } : {}),
      byContainer: Object.values(byContainer),
      byBox: Object.values(byBox).sort((a, b) => b.rolls - a.rolls),
    });
  }));

  // Outbound: sent to inspection and returned to supplier. ?type=inspection_out|supplier_return
  app.get(`${BASE}/reports/outbound`, authenticateToken, withClient(async (req, res, client) => {
    const { from, to } = dateRange(req);
    const types = ["inspection_out", "supplier_return"].includes(req.query.type) ? [req.query.type] : ["inspection_out", "supplier_return"];
    const { rows } = await client.query(
      `SELECT ${MOVE_COLS} ${MOVE_JOINS}
        WHERE m.type = ANY($3::text[]) AND m.created_at::date BETWEEN $1 AND $2
        ORDER BY m.created_at DESC`,
      [from, to, types]
    );
    const byType = {};
    for (const r of rows) {
      byType[r.type] = byType[r.type] || { type: r.type, rolls: 0, yards: 0, meters: 0 };
      byType[r.type].rolls++;
      byType[r.type].yards += Number(r.yards) || 0;
      byType[r.type].meters += Number(r.meters) || 0;
    }
    res.json({
      success: true, from, to, rows,
      totals: {
        rolls: rows.length,
        yards: rows.reduce((s, r) => s + (Number(r.yards) || 0), 0),
        meters: rows.reduce((s, r) => s + (Number(r.meters) || 0), 0),
      },
      byType: Object.values(byType),
    });
  }));

  // ======================================================================
  //  INVENTORY REPORT — what is in the warehouse now + the last audit count
  // ======================================================================
  // Control interno: server.js (RESTRICTED_ROLES.control_internal) must allow
  //   GET /api/fabric-warehouse/reports/inventory(/scopes)
  // GET /reports/inventory                → the whole warehouse
  // GET /reports/inventory?division=A     → one division (A–E)
  // GET /reports/inventory?box=F12        → one container
  // The screen builds the Excel from this answer:
  //   boxes        one row per container: rolls in the system now (in stock, reserved,
  //                at inspection, yards, meters) + its LAST CLOSED AUDIT: code, kind,
  //                date, who, rolls the system had when it started (expected), rolls
  //                counted (found + extra + unknown), found / missing / extra / unknown,
  //                difference (counted − expected) and accuracy
  //   divisions    the same totals per division
  //   rolls        every in-stock roll, with what the last audit of its container
  //                said about it (found / found by color count / extra / missing /
  //                arrived after the audit / never audited)
  //   differences  missing, extra and unknown rolls of those last audits
  // Control interno gets the full report: every container with its rolls and fabric
  // details (tela, color, código de tela, proveedor, código de proveedor).
  // .env CI_REPORT_BLIND=true brings back the blind-count limit for control interno:
  // the roll list only for containers it finished auditing in the last CI_RELABEL_DAYS
  // days and is not auditing again (the rule of the roll labels), and — with
  // CI_BLIND_COUNT on — no roll counts of the other containers.
  const CI_REPORT_BLIND = String(process.env.CI_REPORT_BLIND || "").trim().toLowerCase() === "true";
  const AUDIT_KIND_TEXT = { almacen: "Almacén", recurrente: "Recurrente", espontanea: "Espontánea", reetiquetado: "Reetiquetado" };
  const AUDIT_RESULT_TEXT = {
    found: "Encontrado", missing: "Faltante", extra: "Sobrante", unknown: "Etiqueta desconocida",
  };

  // What the report can be asked for: division codes and the containers on a spot.
  // Codes only, no roll counts (safe for control interno under CI_BLIND_COUNT).
  //   GET /reports/inventory/scopes → { divisions: ["A",…], boxes: [{ code, location_code, division_code }] }
  app.get(`${BASE}/reports/inventory/scopes`, authenticateToken, withClient(async (req, res, client) => {
    const { rows } = await client.query(
      `SELECT b.code, l.code AS location_code, c.code AS division_code
         FROM fabric_boxes b
         JOIN fabric_locations  l ON l.id = b.location_id
         JOIN fabric_containers c ON c.id = l.container_id AND c.is_active
        WHERE b.is_active
        ORDER BY c.code, b.code`
    );
    res.json({ success: true, divisions: [...new Set(rows.map((r) => r.division_code))], boxes: rows });
  }));

  app.get(`${BASE}/reports/inventory`, authenticateToken, withClient(async (req, res, client) => {
    const division = str(req.query.division) ? String(req.query.division).trim().toUpperCase() : null;
    const boxCode = str(req.query.box) ? normBox(req.query.box) : null;

    const params = [];
    const where = [`b.is_active`, `(c.id IS NULL OR c.is_active)`];
    // A container that is not on a spot is listed only when it still holds rolls.
    where.push(`(b.location_id IS NOT NULL OR s.stored + s.reserved + s.inspection > 0)`);
    if (division) { params.push(division); where.push(`UPPER(c.code) = $${params.length}`); }
    if (boxCode) { params.push(boxCode); where.push(`UPPER(b.code) = $${params.length}`); }

    const boxes = (await client.query(
      `SELECT b.id AS box_id, b.code AS box_code, l.code AS location_code,
              c.code AS division_code, c.name AS division_name,
              COALESCE(b.capacity, l.capacity) AS capacity, b.end_labeled_at,
              s.stored, s.reserved, s.inspection, s.yards, s.meters,
              la.id AS audit_id, la.audit_code, la.kind AS audit_kind, la.finished_at AS audit_at,
              COALESCE(uf.full_name, us.full_name) AS audit_by,
              la.expected AS audit_expected, la.found AS audit_found, la.missing AS audit_missing,
              la.extra AS audit_extra, la.unknown AS audit_unknown, la.accuracy AS audit_accuracy,
              la.yards_expected AS audit_yards_expected, la.yards_found AS audit_yards_found,
              (SELECT COUNT(*)::int FROM fabric_inventory_audit_items i
                WHERE i.audit_id = la.id AND i.counted) AS audit_counted_by_color,
              (SELECT COUNT(*)::int FROM fabric_inventory_audits o
                WHERE o.box_id = b.id AND o.status = 'closed') AS audits_total,
              (SELECT o.id FROM fabric_inventory_audits o
                WHERE o.box_id = b.id AND o.status = 'open' AND o.started_by = $${params.length + 1}
                ORDER BY o.id DESC LIMIT 1) AS my_open_audit_id
         FROM fabric_boxes b
         LEFT JOIN fabric_locations  l ON l.id = b.location_id
         LEFT JOIN fabric_containers c ON c.id = l.container_id
         CROSS JOIN LATERAL (
           SELECT COUNT(*) FILTER (WHERE r.status = 'in_stock')::int      AS stored,
                  COUNT(*) FILTER (WHERE r.status = 'assigned')::int      AS reserved,
                  COUNT(*) FILTER (WHERE r.status = 'at_inspection')::int AS inspection,
                  COALESCE(SUM(r.yards)  FILTER (WHERE r.status = 'in_stock'), 0) AS yards,
                  COALESCE(SUM(r.meters) FILTER (WHERE r.status = 'in_stock'), 0) AS meters
             FROM fabric_rolls r WHERE r.box_id = b.id
         ) s
         LEFT JOIN LATERAL (SELECT * FROM fabric_inventory_audits a
                             WHERE a.box_id = b.id AND a.status = 'closed'
                             ORDER BY a.finished_at DESC LIMIT 1) la ON TRUE
         LEFT JOIN users us ON us.id = la.started_by
         LEFT JOIN users uf ON uf.id = la.finished_by
        WHERE ${where.join(" AND ")}
        ORDER BY c.code NULLS LAST, l.sort_order, l.code, b.code`,
      [...params, req.user?.id || 0]
    )).rows;

    if (!boxes.length) {
      if (boxCode) return fail(res, 404, `${boxCode} no existe o no tiene lugar ni rollos.`);
      if (division) return fail(res, 404, `La división ${division} no existe o no tiene contenedores.`);
    }

    // Which containers may show their roll list (see the note above).
    const ci = isCI(req);
    const mine = ci ? await myRecentAudited(client, req.user.id) : null;
    const blind = ci && CI_REPORT_BLIND;
    const showRolls = (b) => !blind || (mine.has(String(b.box_id)) && !b.my_open_audit_id);
    const hideCounts = (b) => blind && CI_BLIND_COUNT && !mine.has(String(b.box_id));

    for (const b of boxes) {
      b.yards = Number(b.yards); b.meters = Number(b.meters);
      b.audit_kind_text = b.audit_kind ? AUDIT_KIND_TEXT[b.audit_kind] || b.audit_kind : null;
      // Rolls physically counted in the audit: scanned in the container (found + extra
      // + unknown label) plus the ones counted by color.
      b.audit_counted = b.audit_id ? (b.audit_found || 0) + (b.audit_extra || 0) + (b.audit_unknown || 0) : null;
      b.audit_difference = b.audit_id ? b.audit_counted - (b.audit_expected || 0) : null;
      b.audit_accuracy = b.audit_accuracy == null ? null : Number(b.audit_accuracy);
      b.audit_yards_expected = b.audit_yards_expected == null ? null : Number(b.audit_yards_expected);
      b.audit_yards_found = b.audit_yards_found == null ? null : Number(b.audit_yards_found);
      b.days_since_audit = b.audit_at ? Math.floor((Date.now() - new Date(b.audit_at).getTime()) / 86400000) : null;
      b.rolls_listed = showRolls(b);
      if (hideCounts(b)) Object.assign(b, { stored: null, reserved: null, inspection: null, yards: null, meters: null });
      delete b.my_open_audit_id;
    }

    // In-stock rolls of the containers that may show them.
    const listed = boxes.filter((b) => b.rolls_listed);
    const rolls = listed.length ? (await client.query(
      `SELECT r.id, r.box_id, r.roll_no, r.po_number, r.supplier, r.supplier_code, r.fabric_item_number,
              r.fabric_name, r.fabric_type, r.color, r.lot, r.yards, r.meters, r.width, r.width_unit,
              r.weight, r.weight_unit, r.weight_gsm, r.composition, r.customer, r.item_sku_code,
              r.month_buy, r.size, r.purchase_term, r.import_ref, r.remarks, r.status,
              r.inspection_result, r.received_at,
              to_char(r.arrival_date, 'YYYY-MM-DD') AS arrival_date,
              CASE WHEN r.received_at IS NOT NULL
                   THEN FLOOR(EXTRACT(EPOCH FROM (now() - r.received_at)) / 86400)::int END AS days_in_stock
         FROM fabric_rolls r
        WHERE r.box_id = ANY($1::bigint[]) AND r.status = 'in_stock'
        ORDER BY r.box_id, r.color NULLS LAST, r.roll_no
        LIMIT 20000`, [listed.map((b) => b.box_id)])).rows : [];

    // Items of the last audits (roll results + the differences sheet).
    const auditIds = boxes.filter((b) => b.audit_id).map((b) => b.audit_id);
    const items = auditIds.length ? (await client.query(
      `SELECT i.audit_id, i.roll_id, i.roll_no, i.expected, i.result, i.counted, i.count_color, i.yards,
              i.system_status, i.system_box_code, i.system_location_code, i.fixed_at, i.scanned_at,
              r.fabric_name, r.color, r.lot, r.po_number, r.supplier, r.supplier_code, r.fabric_item_number,
              r.status AS status_now, bn.code AS box_now
         FROM fabric_inventory_audit_items i
         LEFT JOIN fabric_rolls r  ON r.id = i.roll_id
         LEFT JOIN fabric_boxes bn ON bn.id = r.box_id
        WHERE i.audit_id = ANY($1::bigint[])`, [auditIds])).rows : [];
    const itemOf = new Map(items.filter((i) => i.roll_id).map((i) => [`${i.audit_id}|${i.roll_id}`, i]));
    const boxById = new Map(boxes.map((b) => [String(b.box_id), b]));
    const boxOrder = new Map(boxes.map((b, i) => [String(b.box_id), i]));
    rolls.sort((a, b) => boxOrder.get(String(a.box_id)) - boxOrder.get(String(b.box_id)));

    const outRolls = rolls.map((r) => {
      const b = boxById.get(String(r.box_id));
      const it = b?.audit_id ? itemOf.get(`${b.audit_id}|${r.id}`) : null;
      let audit_result;
      if (!b?.audit_id) audit_result = "Sin auditoría";
      else if (!it) audit_result = new Date(r.received_at || 0) > new Date(b.audit_at) ? "Entró después de la auditoría" : "No estaba en la auditoría";
      else if (it.result === "found") audit_result = it.counted ? "Encontrado (conteo por color)" : "Encontrado";
      else audit_result = AUDIT_RESULT_TEXT[it.result] || it.result;
      return {
        ...r, yards: r.yards == null ? null : Number(r.yards), meters: r.meters == null ? null : Number(r.meters),
        division_code: b?.division_code || null, location_code: b?.location_code || null, box_code: b?.box_code || null,
        audit_code: b?.audit_code || null, audit_at: b?.audit_at || null, audit_result,
      };
    });

    // Differences of the last audits, per container. Control interno already opens any
    // closed audit with its result, so this list is not limited.
    const auditBox = new Map(boxes.filter((b) => b.audit_id).map((b) => [String(b.audit_id), b]));
    const differences = items
      .filter((i) => ["missing", "extra", "unknown"].includes(i.result))
      .map((i) => {
        const b = auditBox.get(String(i.audit_id));
        return {
          division_code: b?.division_code || null, location_code: b?.location_code || null, box_code: b?.box_code || null,
          audit_code: b?.audit_code || null, audit_at: b?.audit_at || null,
          result: i.result, result_text: i.counted && i.result === "unknown" ? `Sobrante contado (${i.count_color || "sin color"})` : AUDIT_RESULT_TEXT[i.result],
          roll_no: i.counted && i.result === "unknown" ? null : i.roll_no,
          fabric_name: i.fabric_name, color: i.color || i.count_color, lot: i.lot, po_number: i.po_number,
          fabric_item_number: i.fabric_item_number, supplier: i.supplier, supplier_code: i.supplier_code,
          yards: i.yards == null ? null : Number(i.yards),
          system_then: i.system_status ? `${AUDIT_STATUS_TEXT[i.system_status] || i.system_status}${i.system_box_code ? ` · ${i.system_box_code}` : ""}` : null,
          status_now: i.status_now ? AUDIT_STATUS_TEXT[i.status_now] || i.status_now : null,
          box_now: i.box_now || null,
          fixed: !!i.fixed_at,
        };
      })
      .sort((a, b) => String(a.box_code).localeCompare(String(b.box_code)) || a.result.localeCompare(b.result) || String(a.roll_no).localeCompare(String(b.roll_no)));

    // Totals per division (and for the whole scope).
    const add = (t, b) => {
      t.boxes++;
      if (b.stored != null) { t.stored += b.stored; t.reserved += b.reserved; t.inspection += b.inspection; t.yards += b.yards; t.meters += b.meters; }
      if (b.audit_id) {
        t.audited++;
        t.audit_expected += b.audit_expected || 0; t.audit_counted += b.audit_counted || 0;
        t.audit_found += b.audit_found || 0; t.audit_missing += b.audit_missing || 0;
        t.audit_extra += b.audit_extra || 0; t.audit_unknown += b.audit_unknown || 0;
      }
      return t;
    };
    const blank = (code, name) => ({ division_code: code, division_name: name, boxes: 0, audited: 0, stored: 0, reserved: 0, inspection: 0,
      yards: 0, meters: 0, audit_expected: 0, audit_counted: 0, audit_found: 0, audit_missing: 0, audit_extra: 0, audit_unknown: 0 });
    const finish = (t) => {
      const den = t.audit_found + t.audit_missing + t.audit_extra + t.audit_unknown;
      t.audit_difference = t.audit_counted - t.audit_expected;
      t.audit_accuracy = den ? Math.round((t.audit_found / den) * 1000) / 10 : null;
      t.yards = round(t.yards); t.meters = round(t.meters);
      return t;
    };
    const divMap = new Map();
    for (const b of boxes) {
      const k = b.division_code || "Sin lugar";
      if (!divMap.has(k)) divMap.set(k, blank(k, b.division_name || null));
      add(divMap.get(k), b);
    }
    const totals = finish(boxes.reduce((t, b) => add(t, b), blank("TOTAL", null)));

    res.json({
      success: true,
      scope: { division, box: boxCode },
      generated_at: new Date().toISOString(),
      generated_by: req.user?.full_name || req.user?.username || null,
      roll_detail: blind ? "audited_only" : "all",
      relabel_days: CI_RELABEL_DAYS,
      boxes,
      divisions: [...divMap.values()].map(finish),
      totals,
      rolls: outRolls,
      differences,
    });
  }));

  // ======================================================================
  //  RECONCILIATION: requested from Skytex  vs  received (scanned)
  // ======================================================================
  // GET /reconciliation?days=60&po=
  //   Scope: every roll requested from Skytex that is still pending, plus the
  //   ones requested in the last `days` days (received or not).
  //   • byPo        per PO: requested / received / pending / overdue
  //   • pending     requested but not received yet (oldest arrival first)
  //   • unrequested received in the warehouse WITHOUT a Skytex request
  //                 (open = not reviewed yet; reviewed = with a note)
  // A roll counts as received once it was scanned in (in_stock, at
  // inspection or already returned to the supplier).
  app.get(`${BASE}/reconciliation`, authenticateToken, withClient(async (req, res, client) => {
    const days = Math.max(1, Math.min(3650, parseInt(req.query.days, 10) || 60));
    const po = str(req.query.po);
    const params = [days];
    let poSql = "";
    if (po) { params.push(po); poSql = ` AND COALESCE(r.po_number, 'Sin PO') = $${params.length}`; }
    const scope = `r.source = 'skytex' AND r.status <> 'cancelled'
                   AND (r.status IN ('requested','assigned') OR r.requested_at >= now() - make_interval(days => $1))${poSql}`;
    const RECEIVED = `r.status IN ('arrived','temporary','in_stock','at_inspection','returned')`;

    const byPo = await client.query(
      `SELECT COALESCE(r.po_number, 'Sin PO') AS po_number,
              COUNT(*)::int AS requested,
              COUNT(*) FILTER (WHERE ${RECEIVED})::int AS received,
              COUNT(*) FILTER (WHERE r.status IN ('requested','assigned'))::int AS pending,
              COUNT(*) FILTER (WHERE r.status IN ('requested','assigned') AND r.arrival_date + ${TRANSIT_DAYS} < CURRENT_DATE)::int AS overdue,
              COALESCE(SUM(r.yards), 0) AS yards_requested,
              COALESCE(SUM(r.yards) FILTER (WHERE ${RECEIVED}), 0) AS yards_received,
              MIN(r.arrival_date) FILTER (WHERE r.status IN ('requested','assigned')) AS next_arrival,
              MAX(r.received_at) AS last_received_at,
              MIN(r.requested_at) AS first_requested_at
         FROM fabric_rolls r
        WHERE ${scope}
        GROUP BY 1
        ORDER BY COUNT(*) FILTER (WHERE r.status IN ('requested','assigned')) DESC, MAX(r.requested_at) DESC`,
      params
    );
    const pending = await client.query(
      `${ROLL_SELECT}
        WHERE ${scope} AND r.status IN ('requested','assigned')
        ORDER BY r.arrival_date NULLS LAST, r.po_number, r.roll_no
        LIMIT 2000`,
      params
    );
    const unreq = await client.query(
      `${ROLL_SELECT.replace("FROM fabric_rolls r", `,
              ru.full_name AS received_by_name, rv.full_name AS reviewed_by_name
         FROM fabric_rolls r
         LEFT JOIN users ru ON ru.id = r.received_by
         LEFT JOIN users rv ON rv.id = r.unrequested_reviewed_by`)}
        WHERE r.source = 'scan' AND r.status <> 'cancelled'
        ORDER BY (r.unrequested_reviewed_at IS NULL) DESC, r.received_at DESC NULLS LAST
        LIMIT 1000`
    );
    const rows = byPo.rows.map((x) => ({
      ...x, yards_requested: Number(x.yards_requested), yards_received: Number(x.yards_received),
    }));
    const sum = (k) => rows.reduce((a, x) => a + Number(x[k] || 0), 0);
    const open = unreq.rows.filter((r) => !r.unrequested_reviewed_at);
    res.json({
      success: true, days, transitDays: TRANSIT_DAYS,
      totals: {
        requested: sum("requested"), received: sum("received"), pending: sum("pending"), overdue: sum("overdue"),
        yardsRequested: sum("yards_requested"), yardsReceived: sum("yards_received"),
        unrequested: open.length, unrequestedReviewed: unreq.rows.length - open.length,
      },
      byPo: rows,
      pending: pending.rows,
      unrequested: unreq.rows,
    });
  }));

  // Mark a roll received without request as reviewed (with a note), or undo it.
  // Body: { note, undo? }
  app.post(`${BASE}/rolls/:id/review-unrequested`, authenticateToken, withClient(async (req, res, client) => {
    const undo = req.body?.undo === true;
    const note = str(req.body?.note);
    if (!undo && !note) return fail(res, 400, "Escriba qué se revisó (por ejemplo: «Skytex confirma que pertenece a la PO 1218108»).");
    const { rows } = await client.query(
      `UPDATE fabric_rolls
          SET unrequested_reviewed_at = CASE WHEN $2 THEN NULL ELSE now() END,
              unrequested_reviewed_by = CASE WHEN $2 THEN NULL ELSE $3::bigint END,
              unrequested_note        = CASE WHEN $2 THEN NULL ELSE $4 END,
              updated_at = now()
        WHERE id = $1 AND source = 'scan'
        RETURNING id`,
      [req.params.id, undo, req.user?.id ?? null, note || null]
    );
    if (!rows.length) return fail(res, 404, "Rollo no encontrado o ya fue solicitado a Skytex.");
    res.json({ success: true });
  }));

  app.get(`${BASE}/dashboard`, authenticateToken, withClient(async (req, res, client) => {
    // One connection, so the queries run one after another.
    const status = await client.query(
      `SELECT status, COUNT(*)::int AS rolls, COALESCE(SUM(yards),0) AS yards, COALESCE(SUM(meters),0) AS meters
         FROM fabric_rolls GROUP BY status`
    );
    const aging = await client.query(
      `SELECT COUNT(*)::int AS rolls, COALESCE(SUM(yards),0) AS yards FROM fabric_rolls
        WHERE status = 'in_stock' AND received_at <= now() - ($1 || ' days')::interval`,
      [AGING_DAYS]
    );
    const insp = await client.query(
      `SELECT COUNT(*)::int AS n FROM fabric_inspection_requests WHERE status IN ('open','partial')`
    );
    const today = await client.query(
      `SELECT type, COUNT(*)::int AS n FROM fabric_roll_movements
        WHERE created_at::date = CURRENT_DATE AND type IN ('received','inspection_out','supplier_return')
        GROUP BY type`
    );
    const recon = await client.query(
      `SELECT COUNT(*) FILTER (WHERE source = 'scan' AND status <> 'cancelled' AND unrequested_reviewed_at IS NULL)::int AS unrequested,
              COUNT(*) FILTER (WHERE source = 'skytex' AND status IN ('requested','assigned')
                                 AND arrival_date IS NOT NULL AND arrival_date + ${TRANSIT_DAYS} < CURRENT_DATE)::int AS overdue
         FROM fabric_rolls`
    );
    // The flow on the dashboard: en Skytex (esperando llegada) → por escanear
    // (packing list loaded) → en inventario → en inspección.
    const flow = await client.query(
      `SELECT COUNT(*) FILTER (WHERE status IN ('requested','assigned') AND list_origin IS NULL)::int     AS skytex_rolls,
              COALESCE(SUM(yards) FILTER (WHERE status IN ('requested','assigned') AND list_origin IS NULL), 0) AS skytex_yards,
              COUNT(*) FILTER (WHERE status IN ('requested','assigned') AND list_origin IS NOT NULL)::int AS to_scan_rolls,
              COALESCE(SUM(yards) FILTER (WHERE status IN ('requested','assigned') AND list_origin IS NOT NULL), 0) AS to_scan_yards,
              COUNT(*) FILTER (WHERE status IN ('arrived','temporary'))::int AS waiting_box_rolls,
              COALESCE(SUM(yards) FILTER (WHERE status IN ('arrived','temporary')), 0) AS waiting_box_yards
         FROM fabric_rolls`
    );
    const f = flow.rows[0];
    const by = Object.fromEntries(status.rows.map((r) => [r.status, { rolls: r.rolls, yards: Number(r.yards), meters: Number(r.meters) }]));
    const t = Object.fromEntries(today.rows.map((r) => [r.type, r.n]));
    res.json({
      success: true,
      agingDays: AGING_DAYS,
      dashboard: {
        byStatus: by,
        aging: { rolls: aging.rows[0].rolls, yards: Number(aging.rows[0].yards) },
        openInspectionRequests: insp.rows[0].n,
        today: { received: t.received || 0, toInspection: t.inspection_out || 0, returned: t.supplier_return || 0 },
        unrequested: recon.rows[0].unrequested,
        overdue: recon.rows[0].overdue,
        flow: {
          skytex: { rolls: f.skytex_rolls, yards: Number(f.skytex_yards) },
          toScan: { rolls: f.to_scan_rolls, yards: Number(f.to_scan_yards) },
          waitingBox: { rolls: f.waiting_box_rolls, yards: Number(f.waiting_box_yards) },
        },
      },
    });
  }));
}

registerFabricWarehouse.initSchema = initSchema;
registerFabricWarehouse.normalizeRoll = normalizeRoll;
registerFabricWarehouse.readImportSheet = readImportSheet;
registerFabricWarehouse.parseRollScan = parseRollScan;
registerFabricWarehouse.cleanScan = cleanScan;
registerFabricWarehouse.labelCandidates = labelCandidates;
registerFabricWarehouse.BOX_CODES = BOX_CODES;
registerFabricWarehouse.FIELDS = FIELDS;
registerFabricWarehouse.LIST_FORMATS = LIST_FORMATS;
module.exports = registerFabricWarehouse;