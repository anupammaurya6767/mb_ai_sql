/**
 * ERP Connector — bound spreadsheet script.
 *
 * 1. Set DEFAULT_API_BASE_URL to your deployed API (HTTPS, no trailing slash).
 * 2. For local dev you can use ngrok; production: e.g. Render URL below.
 * Optional: Script property API_BASE_URL overrides DEFAULT_API_BASE_URL.
 * 3. If the server sets env API_KEY, use menu "Set ERP API key (X-API-Key)…" or Script Property ERP_API_KEY.
 */

/** @type {string} */
var DEFAULT_API_BASE_URL = "https://mb-ai-sql-v8wk.onrender.com";

var API_BASE_SCRIPT_PROPERTY = "API_BASE_URL";
/** When the server has API_KEY set, paste the same value here (or leave unset). */
var ERP_API_KEY_SCRIPT_PROPERTY = "ERP_API_KEY";

/** Menu when the spreadsheet opens */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("ERP Connector")
    .addItem("Open panel", "showSidebar")
    .addSeparator()
    .addItem("Set API base URL…", "setApiBaseUrlOnce")
    .addItem("Set ERP API key (X-API-Key)…", "promptSetErpApiKey")
    .addItem("Set Google Chat webhook (optional)…", "promptSetGoogleChatWebhook")
    .addSeparator()
    .addItem("Refresh data (last dataset)", "fetchSalesData")
    .addItem("Test scheduled refresh now", "scheduledErpConnectorRefresh")
    .addItem("Disable scheduled refresh (this user)", "disableScheduledRefreshMenu")
    .addToUi();
}

/**
 * @returns {Object} headers for UrlFetchApp (ngrok + optional API key)
 */
function getApiHeaders_() {
  var h = { "ngrok-skip-browser-warning": "true" };
  var k = PropertiesService.getScriptProperties().getProperty(
    ERP_API_KEY_SCRIPT_PROPERTY
  );
  if (k && String(k).trim()) {
    h["X-API-Key"] = String(k).trim();
  }
  return h;
}

function promptSetErpApiKey() {
  var ui = SpreadsheetApp.getUi();
  var result = ui.prompt(
    "ERP API key",
    "If your API server sets API_KEY, paste the same secret here.\nLeave empty and OK to clear (open API).",
    ui.ButtonSet.OK_CANCEL
  );
  if (result.getSelectedButton() !== ui.Button.OK) {
    return;
  }
  var v = String(result.getResponseText() || "").trim();
  var props = PropertiesService.getScriptProperties();
  if (v) {
    props.setProperty(ERP_API_KEY_SCRIPT_PROPERTY, v);
    ui.alert("Saved. Requests will send header X-API-Key.");
  } else {
    props.deleteProperty(ERP_API_KEY_SCRIPT_PROPERTY);
    ui.alert("Cleared. No X-API-Key header will be sent.");
  }
}

var AI_QUERY_HISTORY_KEY = "AI_QUERY_HISTORY_V1";

/** User-scoped: saved Data-panel layouts (dataset + limit + filters). */
var SAVED_LAYOUTS_KEY = "SAVED_LAYOUTS_V1";
/** User-scoped: scheduled refresh config + enabled flag (trigger is project-wide but tied to this handler). */
var SCHEDULED_REFRESH_CONFIG_KEY = "SCHEDULED_REFRESH_CONFIG_V1";
/** Script-scoped: Google Chat incoming webhook URL (optional alerts). Replace placeholder after creating a webhook in Google Chat. */
var ERP_GCHAT_WEBHOOK_PROP = "ERP_GCHAT_WEBHOOK_URL";

function promptSetGoogleChatWebhook() {
  var ui = SpreadsheetApp.getUi();
  var cur =
    PropertiesService.getScriptProperties().getProperty(ERP_GCHAT_WEBHOOK_PROP) ||
    "";
  var result = ui.prompt(
    "Google Chat webhook (optional)",
    "Paste your Chat space incoming webhook URL (https://chat.googleapis.com/...).\nLeave empty and OK to clear.\nSee PLACEHOLDER_VALUES.md → ERP_GCHAT_WEBHOOK_URL.",
    ui.ButtonSet.OK_CANCEL
  );
  if (result.getSelectedButton() !== ui.Button.OK) {
    return;
  }
  var v = String(result.getResponseText() || "").trim();
  var props = PropertiesService.getScriptProperties();
  if (v) {
    props.setProperty(ERP_GCHAT_WEBHOOK_PROP, v);
    ui.alert("Saved. Scheduled refresh can notify Chat when “Notify Chat” is enabled.");
  } else {
    props.deleteProperty(ERP_GCHAT_WEBHOOK_PROP);
    ui.alert("Cleared Chat webhook.");
  }
}

/**
 * POST plain text to Google Chat if Script Property ERP_GCHAT_WEBHOOK_URL is set.
 * @param {string} text
 */
function postGoogleChatOptional_(text) {
  var url = PropertiesService.getScriptProperties().getProperty(
    ERP_GCHAT_WEBHOOK_PROP
  );
  if (!url || !String(url).trim()) {
    return;
  }
  try {
    UrlFetchApp.fetch(String(url).trim(), {
      method: "post",
      contentType: "application/json",
      muteHttpExceptions: true,
      payload: JSON.stringify({ text: String(text || "").slice(0, 4000) }),
    });
  } catch (e) {
    /* optional path */
  }
}

function generateLayoutId_() {
  return "L" + String(new Date().getTime());
}

/**
 * @returns {Array<Object>} layouts { id, name, datasetKey, limit, from, to, branch, status, dataSource? }
 */
function getSavedLayouts() {
  var props = PropertiesService.getUserProperties();
  try {
    var list = JSON.parse(props.getProperty(SAVED_LAYOUTS_KEY) || "[]");
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

function saveLayoutsList_(list) {
  var props = PropertiesService.getUserProperties();
  props.setProperty(SAVED_LAYOUTS_KEY, JSON.stringify(list.slice(0, 20)));
}

/**
 * @param {string} name
 * @param {string} datasetKey
 * @param {number} limit
 * @param {string} from
 * @param {string} to
 * @param {string} branch
 * @param {string} status
 * @param {string} [dataSource] - "mirror" or "live" (default live)
 * @param {string} [fy] - e.g. FY26 (optional financial year; Apr–Mar)
 * @param {string} [department]
 * @param {string} [category]
 * @returns {{ ok: boolean, layouts: Array }}
 */
function saveLayoutFromSidebar(
  name,
  datasetKey,
  limit,
  from,
  to,
  branch,
  status,
  dataSource,
  fy,
  department,
  category
) {
  var n = String(name != null ? name : "").trim();
  if (!n) {
    throw new Error("Enter a name for this layout.");
  }
  var layouts = getSavedLayouts();
  var dsSrc = String(dataSource || "").toLowerCase().trim();
  if (dsSrc !== "mirror") {
    dsSrc = "live";
  }
  var entry = {
    id: generateLayoutId_(),
    name: n.slice(0, 80),
    datasetKey: String(datasetKey || "sales").toLowerCase().trim(),
    limit: parseInt(String(limit != null ? limit : 100), 10) || 100,
    from: String(from != null ? from : "").trim(),
    to: String(to != null ? to : "").trim(),
    branch: String(branch != null ? branch : "").trim(),
    status: String(status != null ? status : "").trim(),
    dataSource: dsSrc,
    fy: String(fy != null ? fy : "").trim(),
    department: String(department != null ? department : "").trim(),
    category: String(category != null ? category : "").trim(),
  };
  if (entry.limit > 500) {
    entry.limit = 500;
  }
  if (entry.limit < 1) {
    entry.limit = 1;
  }
  layouts.unshift(entry);
  saveLayoutsList_(layouts);
  return { ok: true, layouts: getSavedLayouts() };
}

/**
 * @param {string} id
 * @returns {{ ok: boolean, layouts: Array }}
 */
function deleteSavedLayout(id) {
  var sid = String(id || "").trim();
  var layouts = getSavedLayouts().filter(function (x) {
    return x && String(x.id) !== sid;
  });
  saveLayoutsList_(layouts);
  return { ok: true, layouts: layouts };
}

/**
 * @param {string} id layout id
 * @returns {{ rowCount: number, datasetKey: string }}
 */
function runSavedLayoutById(id) {
  var sid = String(id || "").trim();
  var layouts = getSavedLayouts();
  for (var i = 0; i < layouts.length; i++) {
    var L = layouts[i];
    if (L && String(L.id) === sid) {
      return fetchDataset(
        L.datasetKey,
        L.limit,
        L.from,
        L.to,
        L.branch,
        L.status,
        L.dataSource === "mirror" ? "mirror" : "",
        L.fy,
        L.department,
        L.category
      );
    }
  }
  throw new Error("Saved layout not found.");
}

function clearScheduledRefreshTriggers_() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "scheduledErpConnectorRefresh") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

/**
 * Time-driven handler (do not rename — triggers reference this).
 * Uses current user’s SCHEDULED_REFRESH_CONFIG_V1; refreshes active sheet; optional email + Chat.
 */
function scheduledErpConnectorRefresh() {
  var props = PropertiesService.getUserProperties();
  var raw = props.getProperty(SCHEDULED_REFRESH_CONFIG_KEY);
  if (!raw) {
    return;
  }
  var cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (e) {
    return;
  }
  if (!cfg || !cfg.enabled) {
    return;
  }

  /* Time-driven runs have no UI “active” spreadsheet — open the one saved at enable time. */
  if (cfg.spreadsheetId) {
    try {
      var ss = SpreadsheetApp.openById(String(cfg.spreadsheetId));
      var sh = cfg.sheetName
        ? ss.getSheetByName(String(cfg.sheetName))
        : null;
      if (!sh) {
        sh = ss.getActiveSheet();
      }
      SpreadsheetApp.setActiveSpreadsheet(ss);
      ss.setActiveSheet(sh);
    } catch (e) {
      return;
    }
  }

  var result = fetchDatasetInternal_(
    cfg.datasetKey,
    cfg.limit,
    cfg.from,
    cfg.to,
    cfg.branch,
    cfg.status,
    false,
    cfg.dataSource === "mirror" ? "mirror" : "",
    cfg.fy,
    cfg.department,
    cfg.category
  );

  var subject = "ERP Connector — scheduled refresh";
  var body =
    subject +
    "\nDataset: " +
    String(cfg.datasetKey) +
    "\nSource: " +
    String(cfg.dataSource === "mirror" ? "mirror (PostgreSQL snapshot)" : "live SQL Server") +
    "\nRows written: " +
    String(result.rowCount) +
    "\nTime (UTC): " +
    new Date().toISOString();

  var email = String(cfg.alertEmail || "").trim();
  if (email) {
    try {
      MailApp.sendEmail(email, subject, body);
    } catch (e) {
      /* quota or permission */
    }
  }

  if (cfg.notifyChat) {
    postGoogleChatOptional_(body);
  }
}

/**
 * @returns {{ config: Object|null, hasTrigger: boolean, chatWebhookSet: boolean }}
 */
function getScheduledRefreshState() {
  var props = PropertiesService.getUserProperties();
  var raw = props.getProperty(SCHEDULED_REFRESH_CONFIG_KEY);
  var cfg = null;
  try {
    cfg = raw ? JSON.parse(raw) : null;
  } catch (e) {
    cfg = null;
  }
  var hasTrigger = false;
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "scheduledErpConnectorRefresh") {
      hasTrigger = true;
      break;
    }
  }
  var wh = PropertiesService.getScriptProperties().getProperty(
    ERP_GCHAT_WEBHOOK_PROP
  );
  return {
    config: cfg,
    hasTrigger: hasTrigger,
    chatWebhookSet: !!(wh && String(wh).trim()),
  };
}

/**
 * @param {string} configJson JSON string: { datasetKey, limit, from, to, branch, status, dataSource, interval, dailyHour, alertEmail, notifyChat }
 * @returns {{ ok: boolean }}
 */
function enableScheduledRefreshFromSidebar(configJson) {
  var cfg =
    typeof configJson === "string" ? JSON.parse(configJson) : configJson;
  if (!cfg) {
    throw new Error("Invalid schedule config.");
  }

  var interval = String(cfg.interval || "hourly").toLowerCase().trim();
  var allowed = { hourly: 1, every6hours: 1, every12hours: 1, daily: 1 };
  if (!allowed[interval]) {
    interval = "hourly";
  }

  var lim = parseInt(String(cfg.limit != null ? cfg.limit : 100), 10);
  if (!isFinite(lim) || lim < 1) {
    lim = 100;
  }
  if (lim > 500) {
    lim = 500;
  }

  var dh = parseInt(String(cfg.dailyHour != null ? cfg.dailyHour : 7), 10);
  if (!isFinite(dh) || dh < 0 || dh > 23) {
    dh = 7;
  }

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getActiveSheet();

  var dsSrc = String(cfg.dataSource || "").toLowerCase().trim();
  if (dsSrc !== "mirror") {
    dsSrc = "live";
  }

  var stored = {
    enabled: true,
    spreadsheetId: ss.getId(),
    sheetName: sh.getName(),
    datasetKey: String(cfg.datasetKey || "sales").toLowerCase().trim(),
    limit: lim,
    from: String(cfg.from != null ? cfg.from : "").trim(),
    to: String(cfg.to != null ? cfg.to : "").trim(),
    branch: String(cfg.branch != null ? cfg.branch : "").trim(),
    status: String(cfg.status != null ? cfg.status : "").trim(),
    fy: String(cfg.fy != null ? cfg.fy : "").trim(),
    department: String(cfg.department != null ? cfg.department : "").trim(),
    category: String(cfg.category != null ? cfg.category : "").trim(),
    dataSource: dsSrc,
    interval: interval,
    dailyHour: dh,
    alertEmail: String(cfg.alertEmail != null ? cfg.alertEmail : "").trim(),
    notifyChat: !!cfg.notifyChat,
  };

  PropertiesService.getUserProperties().setProperty(
    SCHEDULED_REFRESH_CONFIG_KEY,
    JSON.stringify(stored)
  );

  clearScheduledRefreshTriggers_();
  var t = ScriptApp.newTrigger("scheduledErpConnectorRefresh").timeBased();
  if (interval === "hourly") {
    t.everyHours(1);
  } else if (interval === "every6hours") {
    t.everyHours(6);
  } else if (interval === "every12hours") {
    t.everyHours(12);
  } else if (interval === "daily") {
    t.everyDays(1).atHour(dh);
  } else {
    t.everyHours(1);
  }
  t.create();

  return { ok: true };
}

function disableScheduledRefreshMenu() {
  disableScheduledRefresh();
  SpreadsheetApp.getUi().alert(
    "Scheduled refresh triggers removed. Per-user schedule config cleared."
  );
}

/**
 * @returns {{ ok: boolean }}
 */
function disableScheduledRefresh() {
  clearScheduledRefreshTriggers_();
  PropertiesService.getUserProperties().deleteProperty(
    SCHEDULED_REFRESH_CONFIG_KEY
  );
  return { ok: true };
}

function saveAiQueryToHistory_(query) {
  var q = String(query != null ? query : "").trim();
  if (!q) {
    return;
  }
  var props = PropertiesService.getUserProperties();
  var history = [];
  try {
    history = JSON.parse(props.getProperty(AI_QUERY_HISTORY_KEY) || "[]");
  } catch (e) {
    history = [];
  }
  if (!Array.isArray(history)) {
    history = [];
  }
  history = history.filter(function (x) {
    return String(x) !== q;
  });
  history.unshift(q);
  history = history.slice(0, 10);
  props.setProperty(AI_QUERY_HISTORY_KEY, JSON.stringify(history));
}

/**
 * Sidebar: last 10 AI questions for this user.
 * @returns {string[]}
 */
function getAiQueryHistory() {
  var props = PropertiesService.getUserProperties();
  try {
    var history = JSON.parse(props.getProperty(AI_QUERY_HISTORY_KEY) || "[]");
    return Array.isArray(history) ? history : [];
  } catch (e) {
    return [];
  }
}

/**
 * Inserts a column chart for the current data on the active sheet (row 1 = headers).
 * Removes a previous chart with the same title to avoid clutter.
 * @returns {boolean}
 */
function insertColumnChartForActiveSheet_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  var dr = sheet.getDataRange();
  if (dr.getNumRows() < 2 || dr.getNumColumns() < 1) {
    return false;
  }
  var title = "ERP AI result";
  var charts = sheet.getCharts();
  for (var i = charts.length - 1; i >= 0; i--) {
    try {
      if (charts[i].getOptions().get("title") === title) {
        sheet.removeChart(charts[i]);
      }
    } catch (e) {
      /* ignore */
    }
  }
  var chart = sheet
    .newChart()
    .setChartType(Charts.ChartType.COLUMN)
    .addRange(dr)
    .setNumHeaders(1)
    .setOption("title", title)
    .setLegendPosition(Charts.Position.RIGHT)
    .setPosition(1, dr.getLastColumn() + 2, 0, 0)
    .build();
  sheet.insertChart(chart);
  return true;
}

/**
 * Opens the sidebar. Uses createTemplateFromFile so <?= cacheBust ?> in sidebar.html
 * forces a fresh HTML load after each edit (avoids stale 6-option cached UI).
 * HTML file must be named "sidebar" in the Apps Script project.
 */
function showSidebar() {
  var t = HtmlService.createTemplateFromFile("sidebar");
  t.cacheBust = String(Date.now());
  var html = t.evaluate().setTitle("ERP Connector").setWidth(400);
  SpreadsheetApp.getUi().showSidebar(html);
}

/**
 * Sidebar calls this on load. Returns which filters apply per dataset (from /api/connector-config).
 * @returns {Object} config JSON
 */
function getConnectorConfig() {
  var baseUrl = getApiBaseUrl_();
  if (!baseUrl) {
    throw new Error(
      "Set DEFAULT_API_BASE_URL or Script Property API_BASE_URL to your HTTPS API root."
    );
  }
  var url = baseUrl + "/api/connector-config";
  var response = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    followRedirects: true,
    timeout: 120,
    headers: getApiHeaders_(),
  });
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error("connector-config " + code + ": " + text);
  }
  var parsed = JSON.parse(text);
  parsed.offline = false;
  return parsed;
}

function setApiBaseUrlOnce() {
  var ui = SpreadsheetApp.getUi();
  var result = ui.prompt(
    "ERP API base URL",
    "Paste your public API root (ngrok HTTPS URL, no trailing slash).\nSaves as Script Property and overrides DEFAULT_API_BASE_URL.",
    ui.ButtonSet.OK_CANCEL
  );
  if (result.getSelectedButton() !== ui.Button.OK) {
    return;
  }
  var url = String(result.getResponseText() || "").trim().replace(/\/+$/, "");
  if (!/^https:\/\//i.test(url)) {
    ui.alert("Use an https:// URL (ngrok gives you this).");
    return;
  }
  PropertiesService.getScriptProperties().setProperty(API_BASE_SCRIPT_PROPERTY, url);
  ui.alert("Saved as Script Property. It overrides DEFAULT_API_BASE_URL until removed.");
}

function getApiBaseUrl_() {
  var fromProp = PropertiesService.getScriptProperties().getProperty(
    API_BASE_SCRIPT_PROPERTY
  );
  var fromDefault = String(DEFAULT_API_BASE_URL || "").trim().replace(/\/+$/, "");
  var base = String(fromProp || "").trim().replace(/\/+$/, "") || fromDefault;
  return base;
}

/**
 * Loads the default analytics dataset (sales view — same as /api/dataset/sales).
 * Uses 50 rows and no filters when run from the menu (no sidebar).
 */
function fetchSalesData() {
  fetchDataset("sales", 50, "", "", "", "", "", "", "", "");
}

/**
 * @param {string} datasetKey
 * @param {number} limit
 * @param {string} from
 * @param {string} to
 * @param {string} branch
 * @param {string} status
 * @param {boolean} alertOnEmpty - if true, alert and leave sheet unchanged when zero rows
 * @param {string} [dataSource] - "mirror" adds ?source=mirror
 * @param {string} [fy] - financial year e.g. FY26 (API: Apr–Mar range)
 * @param {string} [department]
 * @param {string} [category]
 * @returns {{ rowCount: number, datasetKey: string }}
 */
function fetchDatasetInternal_(
  datasetKey,
  limit,
  from,
  to,
  branch,
  status,
  alertOnEmpty,
  dataSource,
  fy,
  department,
  category
) {
  var baseUrl = getApiBaseUrl_();
  if (!baseUrl) {
    throw new Error(
      "Set DEFAULT_API_BASE_URL at the top of this file to your ngrok https URL (no trailing slash)."
    );
  }

  var key = String(datasetKey || "sales").toLowerCase().trim();
  var lim = parseInt(String(limit != null ? limit : 50), 10);
  if (!isFinite(lim) || lim < 1) {
    lim = 50;
  }
  if (lim > 500) {
    lim = 500;
  }

  var qs = [];
  qs.push("limit=" + encodeURIComponent(String(lim)));

  var fromD = String(from != null ? from : "").trim();
  var toD = String(to != null ? to : "").trim();
  var br = String(branch != null ? branch : "").trim();
  var st = String(status != null ? status : "").trim();

  if (fromD && toD) {
    qs.push("from=" + encodeURIComponent(fromD));
    qs.push("to=" + encodeURIComponent(toD));
  }
  if (br) {
    qs.push("branch=" + encodeURIComponent(br));
  }
  if (st) {
    qs.push("status=" + encodeURIComponent(st));
  }

  var fyV = String(fy != null ? fy : "").trim();
  if (fyV) {
    qs.push("fy=" + encodeURIComponent(fyV));
  }
  var dep = String(department != null ? department : "").trim();
  if (dep) {
    qs.push("department=" + encodeURIComponent(dep));
  }
  var cat = String(category != null ? category : "").trim();
  if (cat) {
    qs.push("category=" + encodeURIComponent(cat));
  }

  var src = String(dataSource != null ? dataSource : "").toLowerCase().trim();
  if (src === "mirror") {
    qs.push("source=" + encodeURIComponent("mirror"));
  }

  var url =
    baseUrl + "/api/dataset/" + encodeURIComponent(key) + "?" + qs.join("&");

  var response = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    followRedirects: true,
    timeout: 180,
    headers: getApiHeaders_(),
  });

  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error("API error " + code + ": " + text);
  }

  var data = JSON.parse(text);
  if (!data || !data.length) {
    if (alertOnEmpty) {
      SpreadsheetApp.getUi().alert("No rows returned.");
      return { rowCount: 0, datasetKey: key };
    }
    writeJsonRowsToActiveSheetAllowEmpty_(data);
    return { rowCount: 0, datasetKey: key };
  }
  writeJsonRowsToActiveSheetAllowEmpty_(data);
  return { rowCount: data.length, datasetKey: key };
}

/**
 * @param {string} datasetKey - must match API whitelist: sales, stock, customers, branches, salesperson, stock_units
 * @param {number} [limit] - rows to fetch (1–500; API max 500). Default 50.
 * @param {string} [from] - optional YYYY-MM-DD (use with to; requires server *_FILTER_DATE_COLUMN)
 * @param {string} [to] - optional YYYY-MM-DD
 * @param {string} [branch] - optional; requires server *_FILTER_BRANCH_COLUMN
 * @param {string} [status] - optional; requires server *_FILTER_STATUS_COLUMN
 * @param {string} [dataSource] - pass "mirror" to use ?source=mirror (PostgreSQL snapshots)
 * @param {string} [fy] - e.g. FY26
 * @param {string} [department]
 * @param {string} [category]
 * @returns {{ rowCount: number, datasetKey: string }}
 */
function fetchDataset(
  datasetKey,
  limit,
  from,
  to,
  branch,
  status,
  dataSource,
  fy,
  department,
  category
) {
  return fetchDatasetInternal_(
    datasetKey,
    limit,
    from,
    to,
    branch,
    status,
    true,
    dataSource,
    fy,
    department,
    category
  );
}

/**
 * Natural language → API → SELECT-only SQL → rows on active sheet.
 * Sidebar shows returned SQL; empty result writes "(No rows)" in A1 (no blocking alert).
 *
 * @param {string} question
 * @returns {{ sql: string, rowCount: number }}
 */
function runAiQueryToSheet(question) {
  var baseUrl = getApiBaseUrl_();
  if (!baseUrl) {
    throw new Error(
      "Set DEFAULT_API_BASE_URL or Script Property API_BASE_URL to your HTTPS API root."
    );
  }
  var q = String(question != null ? question : "").trim();
  if (!q) {
    throw new Error("Enter a question for the AI query.");
  }

  var url = baseUrl + "/api/query/ai";
  var payload = JSON.stringify({ question: q });

  var response = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    followRedirects: true,
    timeout: 180,
    method: "post",
    contentType: "application/json",
    payload: payload,
    headers: getApiHeaders_(),
  });

  var code = response.getResponseCode();
  var text = response.getContentText();
  var body;
  try {
    body = JSON.parse(text);
  } catch (e) {
    body = null;
  }

  if (code < 200 || code >= 300) {
    if (body && body.error === "openai_quota_exceeded") {
      throw new Error(
        "OpenAI quota / billing: chat completions are blocked (429). " +
          "Your API key can still pass the small “models list” test — that does not prove completions are funded.\n\n" +
          "Fix: add payment or credits at https://platform.openai.com/account/billing " +
          "and check limits at https://platform.openai.com/usage\n\n" +
          String(body.message || "")
      );
    }
    var msg =
      (body && (body.message || body.error)) ||
      text ||
      "Request failed " + code;
    if (body && body.sql) {
      msg += "\n\nSQL (may be invalid): " + String(body.sql);
    }
    throw new Error(msg);
  }

  var sqlText = body && body.sql != null ? String(body.sql) : "";
  var rows = body && body.data != null ? body.data : [];
  if (!Array.isArray(rows)) {
    rows = [];
  }

  writeJsonRowsToActiveSheetAllowEmpty_(rows);
  saveAiQueryToHistory_(q);

  var chartInserted = false;
  if (rows.length > 0) {
    try {
      chartInserted = insertColumnChartForActiveSheet_();
    } catch (e) {
      /* chart optional — do not fail the run */
    }
  }

  return {
    sql: sqlText,
    rowCount: body && body.rowCount != null ? Number(body.rowCount) : rows.length,
    chartInserted: chartInserted,
  };
}

/**
 * @param {Array<Object>} data
 */
function writeJsonRowsToActiveSheet_(data) {
  if (!data || !data.length) {
    SpreadsheetApp.getUi().alert("No rows returned.");
    return;
  }
  writeJsonRowsToActiveSheetAllowEmpty_(data);
}

/**
 * Writes object array to active sheet. Empty array → "(No rows)" in A1 only.
 * @param {Array<Object>} data
 */
function writeJsonRowsToActiveSheetAllowEmpty_(data) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  sheet.clearContents();

  if (!data || !data.length) {
    sheet.getRange(1, 1).setValue("(No rows)");
    return;
  }

  var headers = Object.keys(data[0]);
  sheet.appendRow(headers);

  var rows = data.map(function (row) {
    return headers.map(function (h) {
      var v = row[h];
      return v === null || v === undefined ? "" : v;
    });
  });

  if (rows.length) {
    sheet.getRange(2, 1, rows.length, headers.length).setValues(rows);
  }
}

/* ═══════════════════════════════════════════════════════════════
   DYNAMIC SCHEMA — Explorer tab support
   These functions call the new /api/schema/* endpoints added to
   erp-api/index.js and are called from sidebar.html via
   google.script.run.
   ═══════════════════════════════════════════════════════════════ */

/**
 * Returns all tables and views from the live ERP database.
 * Sidebar Explorer tab calls this on load.
 * @returns {{ tables: Array, views: Array, total: number }}
 */
function getDbSchema() {
  var baseUrl = getApiBaseUrl_();
  if (!baseUrl) {
    throw new Error("Set API_BASE_URL in Script Properties or DEFAULT_API_BASE_URL in the .gs file.");
  }
  var url = baseUrl + "/api/schema/objects";
  var response = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    followRedirects: true,
    timeout: 60,
    headers: getApiHeaders_(),
  });
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error("schema/objects " + code + ": " + text);
  }
  return JSON.parse(text);
}

/**
 * Returns column metadata for one table or view.
 * Sidebar Explorer calls this when user expands a DB object card.
 * @param {string} schemaName  e.g. "dbo"
 * @param {string} tableName   e.g. "VwAISalesData"
 * @returns {Array<{ column_name, data_type, is_nullable, max_length, numeric_precision, numeric_scale, ordinal_position }>}
 */
function getTableColumns(schemaName, tableName) {
  var baseUrl = getApiBaseUrl_();
  if (!baseUrl) {
    throw new Error("API_BASE_URL not configured.");
  }
  var url = baseUrl + "/api/schema/columns/" +
    encodeURIComponent(String(schemaName || "dbo")) + "/" +
    encodeURIComponent(String(tableName || ""));
  var response = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    followRedirects: true,
    timeout: 60,
    headers: getApiHeaders_(),
  });
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error("schema/columns " + code + ": " + text);
  }
  return JSON.parse(text);
}

/**
 * Loads a preview of the top N rows from any table or view and writes them
 * to the active sheet. Sidebar Explorer "Load 10 rows" quick action uses this.
 * @param {string} schemaName  e.g. "dbo"
 * @param {string} tableName   e.g. "VwAISalesData"
 * @param {number} [limit]     1–50 (API hard cap). Default 10.
 * @returns {{ rowCount: number }}
 */
function runSchemaPreview(schemaName, tableName, limit) {
  var baseUrl = getApiBaseUrl_();
  if (!baseUrl) {
    throw new Error("API_BASE_URL not configured.");
  }
  var lim = parseInt(String(limit != null ? limit : 10), 10);
  if (!isFinite(lim) || lim < 1) lim = 10;
  if (lim > 50) lim = 50;

  var url = baseUrl + "/api/schema/preview/" +
    encodeURIComponent(String(schemaName || "dbo")) + "/" +
    encodeURIComponent(String(tableName || "")) +
    "?limit=" + lim;

  var response = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    followRedirects: true,
    timeout: 120,
    headers: getApiHeaders_(),
  });
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error("schema/preview " + code + ": " + text);
  }
  var data = JSON.parse(text);
  writeJsonRowsToActiveSheetAllowEmpty_(Array.isArray(data) ? data : []);
  return { rowCount: Array.isArray(data) ? data.length : 0 };
}

/**
 * Natural language → adaptive SQL → data on active sheet.
 * Calls POST /api/query/adaptive which enriches AI context with live column
 * metadata when a tableHint is provided (enables "SUM of X", "top N by Y"
 * queries against any table in the database — not just whitelisted ones).
 *
 * Sidebar AI tab calls this. Column quick-actions (SUM, MAX, AVG, TOP 10)
 * also call this after setting the question and tableHint.
 *
 * @param {string} question   Natural language question.
 * @param {string} [tableHint] Optional "schema.ObjectName" (e.g. "dbo.VwAISalesData").
 * @returns {{ sql: string, rowCount: number, chartInserted: boolean, summary: string }}
 */
function runAdaptiveQuery(question, tableHint) {
  var baseUrl = getApiBaseUrl_();
  if (!baseUrl) {
    throw new Error("Set DEFAULT_API_BASE_URL or Script Property API_BASE_URL to your HTTPS API root.");
  }
  var q = String(question != null ? question : "").trim();
  if (!q) {
    throw new Error("Enter a question for the AI query.");
  }

  var payload = { question: q };
  if (tableHint && String(tableHint).trim()) {
    payload.tableHint = String(tableHint).trim();
  }

  var url = baseUrl + "/api/query/adaptive";
  var response = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    followRedirects: true,
    timeout: 180,
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload),
    headers: getApiHeaders_(),
  });

  var code = response.getResponseCode();
  var text = response.getContentText();
  var body;
  try { body = JSON.parse(text); } catch (e) { body = null; }

  if (code < 200 || code >= 300) {
    if (body && body.error === "openai_quota_exceeded") {
      throw new Error(
        "OpenAI quota exceeded (429). Add payment/credits at https://platform.openai.com/account/billing\n" +
        String(body.message || "")
      );
    }
    var msg = (body && (body.message || body.error)) || text || "Request failed " + code;
    if (body && body.sql) msg += "\n\nSQL (may be invalid): " + String(body.sql);
    throw new Error(msg);
  }

  var sqlText = body && body.sql != null ? String(body.sql) : "";
  var rows = body && body.data != null ? body.data : [];
  if (!Array.isArray(rows)) rows = [];

  writeJsonRowsToActiveSheetAllowEmpty_(rows);
  saveAiQueryToHistory_(q);

  var chartInserted = false;
  if (rows.length > 0) {
    try { chartInserted = insertColumnChartForActiveSheet_(); } catch (e) { /* chart optional */ }
  }

  var summary = "";
  if (body && body.summary != null && String(body.summary).trim()) {
    summary = String(body.summary).trim();
  }

  return {
    sql: sqlText,
    rowCount: body && body.rowCount != null ? Number(body.rowCount) : rows.length,
    chartInserted: chartInserted,
    summary: summary,
  };
}
