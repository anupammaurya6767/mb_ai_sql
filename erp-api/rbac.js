/**
 * Optional RBAC: set RBAC_ENABLED=1 and maintain users-config.json next to this file.
 * Apps Script (and the Chrome extension) should send header X-User-Email with the
 * signed-in Google account. The API key (X-API-Key) remains separate shared-secret auth.
 */
const fs = require("fs");
const path = require("path");

const CONFIG_PATH = path.join(__dirname, "users-config.json");

let cachedConfig = null;
let cachedMtimeMs = null;

function rbacEnabled() {
  const v = String(process.env.RBAC_ENABLED || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

function loadUsersConfigFresh() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error("[rbac] RBAC is on but users-config.json is missing at", CONFIG_PATH);
    return { roles: {}, users: [] };
  }
  const raw = fs.readFileSync(CONFIG_PATH, "utf8");
  return JSON.parse(raw);
}

function getUsersConfig() {
  if (!rbacEnabled()) {
    return null;
  }
  try {
    const st = fs.statSync(CONFIG_PATH);
    if (!cachedConfig || st.mtimeMs !== cachedMtimeMs) {
      cachedConfig = loadUsersConfigFresh();
      cachedMtimeMs = st.mtimeMs;
    }
    return cachedConfig;
  } catch (e) {
    if (e.code === "ENOENT") {
      return { roles: {}, users: [] };
    }
    console.error("[rbac] read config failed:", e.message);
    return cachedConfig || { roles: {}, users: [] };
  }
}

function invalidateConfigCache() {
  cachedConfig = null;
  cachedMtimeMs = null;
}

function getRoleForEmail(email) {
  const cfg = getUsersConfig();
  if (!cfg || !email) {
    return null;
  }
  const e = String(email).trim().toLowerCase();
  const u = (cfg.users || []).find((x) => String(x.email || "").trim().toLowerCase() === e);
  if (!u) {
    return null;
  }
  const roleDef = cfg.roles && cfg.roles[u.role];
  if (!roleDef) {
    return null;
  }
  return {
    roleKey: u.role,
    features: Array.isArray(roleDef.features) ? roleDef.features.slice() : [],
    datasets: roleDef.datasets,
  };
}

function rbacMiddleware(req, res, next) {
  const p = req.path || "";
  if (!p.startsWith("/api/") || p === "/api/health") {
    return next();
  }
  if (!rbacEnabled()) {
    return next();
  }
  const email = String(req.get("x-user-email") || req.get("X-User-Email") || "").trim();
  if (!email) {
    return res.status(403).json({
      error: "access_denied",
      message:
        "Missing X-User-Email. The connector must send the signed-in Google user email for access control.",
    });
  }
  const role = getRoleForEmail(email);
  if (!role) {
    return res.status(403).json({
      error: "access_denied",
      message: `No role configured for ${email}. Ask an administrator to add you in users-config.json.`,
    });
  }
  req.rbac = { email, ...role };
  next();
}

function requireFeature(feature) {
  return (req, res, next) => {
    if (!rbacEnabled()) {
      return next();
    }
    const feats = req.rbac && req.rbac.features;
    if (!feats || !feats.includes(feature)) {
      return res.status(403).json({
        error: "feature_denied",
        message: `Your role does not include: ${feature}`,
      });
    }
    next();
  };
}

/** Admin JSON API is only meaningful when RBAC is on (otherwise do not expose user list). */
function requireAdminApi(req, res, next) {
  if (!rbacEnabled()) {
    return res.status(403).json({
      error: "rbac_disabled",
      message: "Set RBAC_ENABLED=1 on the server to use /api/admin/*.",
    });
  }
  return requireFeature("admin")(req, res, next);
}

function filterDatasets(datasets, rbacCtx) {
  if (!rbacEnabled() || !rbacCtx) {
    return datasets;
  }
  const allowed = rbacCtx.datasets;
  if (allowed === "*") {
    return datasets;
  }
  if (!Array.isArray(allowed)) {
    return [];
  }
  const set = new Set(allowed.map((k) => String(k).toLowerCase()));
  return (datasets || []).filter((d) => set.has(String(d.key || "").toLowerCase()));
}

function assertDatasetAllowed(rbacCtx, datasetKey) {
  if (!rbacEnabled()) {
    return true;
  }
  if (!rbacCtx) {
    return false;
  }
  const dk = String(datasetKey || "").toLowerCase().trim();
  const allowed = rbacCtx.datasets;
  if (allowed === "*") {
    return true;
  }
  if (!Array.isArray(allowed)) {
    return false;
  }
  return allowed.map((k) => String(k).toLowerCase()).includes(dk);
}

function validateAndReplaceUsers(users) {
  const cfg = loadUsersConfigFresh();
  if (!cfg.roles || typeof cfg.roles !== "object") {
    throw new Error("users-config.json must define roles");
  }
  if (!Array.isArray(users)) {
    throw new Error("users must be an array");
  }
  const cleaned = users.map((u) => ({
    email: String(u.email || "").trim(),
    role: String(u.role || "").trim(),
  }));
  for (const u of cleaned) {
    if (!u.email || !u.role) {
      throw new Error("Each user needs a non-empty email and role");
    }
    if (!cfg.roles[u.role]) {
      throw new Error(`Unknown role "${u.role}" for ${u.email}`);
    }
  }
  cfg.users = cleaned;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), "utf8");
  invalidateConfigCache();
  return cleaned.length;
}

module.exports = {
  rbacEnabled,
  rbacMiddleware,
  requireFeature,
  requireAdminApi,
  filterDatasets,
  assertDatasetAllowed,
  getRoleForEmail,
  getUsersConfig,
  loadUsersConfigFresh,
  validateAndReplaceUsers,
  invalidateConfigCache,
  CONFIG_PATH,
};
