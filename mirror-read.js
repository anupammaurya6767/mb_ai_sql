/**
 * Read cached dataset rows from PostgreSQL (erp_mirror_snapshots).
 * Used when GET /api/dataset/:key?source=mirror and MIRROR_READ_ENABLED=1.
 */

const { Client } = require("pg");
const { DATASET_REGISTRY } = require("./datasets-registry");

function getMirrorUrl() {
  const u = String(process.env.MIRROR_DATABASE_URL || "").trim();
  if (!u || u.includes("YOUR_PG_HOST")) {
    return "";
  }
  return u;
}

function isMirrorReadEnabled() {
  const v = String(process.env.MIRROR_READ_ENABLED || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

function mirrorFallbackToLive() {
  const v = String(process.env.MIRROR_READ_FALLBACK_LIVE || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

let mirrorClientPromise = null;

function getMirrorClient() {
  const url = getMirrorUrl();
  if (!url) {
    return null;
  }
  if (!mirrorClientPromise) {
    mirrorClientPromise = (async () => {
      const c = new Client({ connectionString: url });
      await c.connect();
      return c;
    })().catch((err) => {
      mirrorClientPromise = null;
      throw err;
    });
  }
  return mirrorClientPromise;
}

function getDatasetEntry(datasetKey) {
  const n = String(datasetKey || "").toLowerCase().trim();
  return DATASET_REGISTRY.find((r) => r.key === n) || null;
}

function sanitizeColumnName(raw) {
  const s = String(raw || "").trim();
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/.test(s)) {
    return null;
  }
  return s;
}

function getFilterColumns(datasetKey) {
  const e = getDatasetEntry(datasetKey);
  const p = e && e.filterPrefix;
  if (!p) {
    return { date: "", branch: "", status: "" };
  }
  return {
    date: process.env[`${p}_FILTER_DATE_COLUMN`] || "",
    branch: process.env[`${p}_FILTER_BRANCH_COLUMN`] || "",
    status: process.env[`${p}_FILTER_STATUS_COLUMN`] || "",
  };
}

function isIsoDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || "").trim());
}

function parseFilterQuery(query) {
  const from = query.from == null ? "" : String(query.from).trim();
  const to = query.to == null ? "" : String(query.to).trim();
  const branch = query.branch == null ? "" : String(query.branch).trim();
  const status = query.status == null ? "" : String(query.status).trim();
  return { from, to, branch, status };
}

/** Normalize cell to yyyy-mm-dd for range compare, or null */
function cellToYmd(val) {
  if (val == null || val === "") {
    return null;
  }
  if (val instanceof Date) {
    return val.toISOString().slice(0, 10);
  }
  const s = String(val).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) {
    return m[1];
  }
  return null;
}

function cellToCompareString(val) {
  if (val == null) {
    return "";
  }
  return String(val).trim();
}

/**
 * @param {Array<object>} rows
 * @param {string} datasetKey
 * @param {number} limit
 * @param {object} query - req.query
 * @returns {{ rows: Array<object>, error?: { status: number, code: string, message: string } }}
 */
function filterMirrorRows(rows, datasetKey, limit, query) {
  const dk = String(datasetKey || "").toLowerCase().trim();
  const entry = getDatasetEntry(dk);
  const envPrefix = (entry && entry.filterPrefix) || "DATASET";
  const cfg = getFilterColumns(dk);
  const dateCol = sanitizeColumnName(cfg.date);
  const branchCol = sanitizeColumnName(cfg.branch);
  const statusCol = sanitizeColumnName(cfg.status);
  const { from, to, branch, status } = parseFilterQuery(query);

  if ((from && !to) || (!from && to)) {
    return {
      rows: [],
      error: {
        status: 400,
        code: "invalid_date_range",
        message: "from_and_to_must_be_used_together",
      },
    };
  }
  if (from && to) {
    if (!isIsoDate(from) || !isIsoDate(to)) {
      return {
        rows: [],
        error: {
          status: 400,
          code: "invalid_date_format",
          message: "from_and_to_must_be_YMD",
        },
      };
    }
    if (!dateCol) {
      return {
        rows: [],
        error: {
          status: 400,
          code: "date_filter_not_configured",
          message: `Set ${envPrefix}_FILTER_DATE_COLUMN in server env (column must exist on this view)`,
        },
      };
    }
  }
  if (branch) {
    if (!branchCol) {
      return {
        rows: [],
        error: {
          status: 400,
          code: "branch_filter_not_configured",
          message: "branch_filter_not_configured",
        },
      };
    }
  }
  if (status) {
    if (!statusCol) {
      return {
        rows: [],
        error: {
          status: 400,
          code: "status_filter_not_configured",
          message: "status_filter_not_configured",
        },
      };
    }
  }

  let out = rows.slice();
  if (from && to && dateCol) {
    out = out.filter((row) => {
      const ymd = cellToYmd(row[dateCol]);
      if (!ymd) {
        return false;
      }
      return ymd >= from && ymd <= to;
    });
  }
  if (branch && branchCol) {
    out = out.filter((row) => cellToCompareString(row[branchCol]) === branch);
  }
  if (status && statusCol) {
    out = out.filter((row) => cellToCompareString(row[statusCol]) === status);
  }

  const cap = Math.min(Math.max(parseInt(String(limit), 10) || 10, 1), 500);
  out = out.slice(0, cap);
  return { rows: out };
}

async function loadMirrorSnapshotRows(datasetKey) {
  const p = getMirrorClient();
  if (!p) {
    return null;
  }
  const client = await p;
  const key = String(datasetKey || "").toLowerCase().trim();
  const r = await client.query(
    `SELECT payload, row_count, synced_at FROM erp_mirror_snapshots WHERE dataset_key = $1`,
    [key]
  );
  if (!r.rows.length) {
    return { rows: [], syncedAt: null, storedRowCount: 0 };
  }
  const row = r.rows[0];
  const payload = row.payload;
  const arr = Array.isArray(payload) ? payload : [];
  return {
    rows: arr,
    syncedAt: row.synced_at,
    storedRowCount: row.row_count,
  };
}

async function listMirrorSnapshotMeta() {
  const p = getMirrorClient();
  if (!p) {
    return [];
  }
  const client = await p;
  const r = await client.query(
    `SELECT dataset_key, row_count, synced_at FROM erp_mirror_snapshots ORDER BY dataset_key`
  );
  return r.rows.map((x) => ({
    datasetKey: x.dataset_key,
    rowCount: x.row_count,
    syncedAt: x.synced_at,
  }));
}

module.exports = {
  getMirrorUrl,
  isMirrorReadEnabled,
  mirrorFallbackToLive,
  getMirrorClient,
  loadMirrorSnapshotRows,
  listMirrorSnapshotMeta,
  filterMirrorRows,
};
