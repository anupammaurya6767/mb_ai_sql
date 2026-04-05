/**
 * ERP Connector — use as a spreadsheet-bound script or as a Sheets editor add-on.
 *
 * Add-on: Deploy → Test deployment (Google Workspace add-on), install once; menu uses createAddonMenu().
 *
 * 1. Set DEFAULT_API_BASE_URL to your deployed API (HTTPS, no trailing slash).
 * 2. For local dev you can use ngrok; production: e.g. Render URL below.
 * Optional: Script property API_BASE_URL overrides DEFAULT_API_BASE_URL.
 * 3. If the server sets env API_KEY, use menu "Set ERP API key (X-API-Key)…" or Script Property ERP_API_KEY.
 * 4. Add-on: keep urlFetchWhitelist in appsscript.json in sync with DEFAULT_API_BASE_URL / ngrok host.
 */

/** @type {string} */
var DEFAULT_API_BASE_URL = "https://mb-ai-sql-v8wk.onrender.com";

var API_BASE_SCRIPT_PROPERTY = "API_BASE_URL";
/** When the server has API_KEY set, paste the same value here (or leave unset). */
var ERP_API_KEY_SCRIPT_PROPERTY = "ERP_API_KEY";

/**
 * Menu when the spreadsheet opens. Uses createAddonMenu() (required for Sheets editor add-ons).
 * If you use a copy as a bound script only and want a top-level custom menu, switch to createMenu("ERP Connector").
 */
function onOpen(e) {
  SpreadsheetApp.getUi()
    .createAddonMenu()
    .addItem("Open panel", "showSidebar")
    .addSeparator()
    .addItem("Set API base URL…", "setApiBaseUrlOnce")
    .addItem("Set ERP API key (X-API-Key)…", "promptSetErpApiKey")
    .addItem("Set Google Chat webhook (optional)…", "promptSetGoogleChatWebhook")
    .addSeparator()
    .addItem("Refresh data (last dataset)", "fetchSalesData")
    .addItem("Refresh linked sheet (current tab)", "refreshLinkedSheet")
    .addItem("Test scheduled refresh now", "scheduledErpConnectorRefresh")
    .addItem("Disable scheduled refresh (this user)", "disableScheduledRefreshMenu")
    .addToUi();
}

/**
 * Google Workspace add-on homepage (Extensions side panel). Primary UX remains the add-on menu + HTML sidebar.
 * @param {Object} e event
 * @return {GoogleAppsScript.Card_Service.Card}
 */
function onErpConnectorHomepageOpen(e) {
  var openBtn = CardService.newTextButton()
    .setText("Open ERP panel")
    .setOnClickAction(
      CardService.newAction().setFunctionName("openErpHtmlSidebarFromCard_")
    );
  return CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle("ERP Connector"))
    .addSection(
      CardService.newCardSection()
        .addWidget(
          CardService.newTextParagraph().setText(
            "Opens the data, AI, and schedule sidebar. (The Extensions menu may not list this test add-on — use this button.)"
          )
        )
        .addWidget(openBtn)
    )
    .build();
}

/**
 * Workspace add-on card action: open HtmlService sidebar.
 * @param {Object} e
 * @return {GoogleAppsScript.Card_Service.ActionResponse}
 */
function openErpHtmlSidebarFromCard_(e) {
  showSidebar();
  return CardService.newActionResponseBuilder().build();
}

/**
 * @returns {Object} headers for UrlFetchApp (ngrok + optional API key)
 */
function getApiHeaders_() {
  var h = { "ngrok-skip-browser-warning": "true" };
  try {
    var email = Session.getActiveUser().getEmail();
    if (email && String(email).trim()) {
      h["X-User-Email"] = String(email).trim();
    }
  } catch (e) {
    /* no session — RBAC-enabled API will return 403 */
  }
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

/** Document-scoped: map of sheet name → last load config for Refresh (JSON). */
var SHEET_LINKS_DOC_KEY = "ERP_SHEET_LINKS_V1";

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

/**
 * @returns {Object<string, Object>} sheetName -> link payload
 */
function getSheetLinksMap_() {
  try {
    var doc = PropertiesService.getDocumentProperties();
    var raw = doc.getProperty(SHEET_LINKS_DOC_KEY);
    var m = raw ? JSON.parse(raw) : {};
    return m && typeof m === "object" ? m : {};
  } catch (e) {
    return {};
  }
}

/**
 * @param {Object<string, Object>} map
 */
function setSheetLinksMap_(map) {
  try {
    var doc = PropertiesService.getDocumentProperties();
    doc.setProperty(SHEET_LINKS_DOC_KEY, JSON.stringify(map || {}));
  } catch (e) {
    /* DocumentProperties unavailable in some contexts — refresh links disabled */
  }
}

/**
 * @param {string} sheetName
 * @param {Object} link
 */
function saveSheetLink_(sheetName, link) {
  var name = String(sheetName || "").trim();
  if (!name || !link) {
    return;
  }
  var map = getSheetLinksMap_();
  map[name] = link;
  setSheetLinksMap_(map);
}

/**
 * Blank name → active sheet.
 * @param {Spreadsheet} ss
 * @param {string} nameOrEmpty
 * @returns {GoogleAppsScript.Spreadsheet.Sheet}
 */
function getSheetByNameOrActive_(ss, nameOrEmpty) {
  var n = String(nameOrEmpty != null ? nameOrEmpty : "").trim();
  if (!n) {
    return ss.getActiveSheet();
  }
  var sh = ss.getSheetByName(n);
  if (!sh) {
    throw new Error(
      'Sheet not found: "' +
        n +
        '". Create it or fix the name (sheet names are case-sensitive).'
    );
  }
  return sh;
}

/**
 * @param {*} v cell value
 * @returns {number|null}
 */
function cellNumericForTotal_(v) {
  if (v === null || v === undefined || v === "") {
    return null;
  }
  if (typeof v === "number" && isFinite(v)) {
    return v;
  }
  if (Object.prototype.toString.call(v) === "[object Date]") {
    return null;
  }
  var s = String(v).replace(/,/g, "").trim();
  if (s === "") {
    return null;
  }
  var n = parseFloat(s);
  return isFinite(n) ? n : null;
}

/**
 * Column order: keys from first row, then any new keys seen in later rows (stable union).
 * @param {Array<Object>} data
 * @returns {string[]}
 */
function collectJsonHeaders_(data) {
  var order = [];
  var seen = {};
  for (var i = 0; i < data.length; i++) {
    var row = data[i];
    if (!row || typeof row !== "object" || Object.prototype.toString.call(row) === "[object Array]") {
      continue;
    }
    var keys = Object.keys(row);
    for (var j = 0; j < keys.length; j++) {
      var k = keys[j];
      if (!seen[k]) {
        seen[k] = true;
        order.push(k);
      }
    }
  }
  return order;
}

/**
 * Row 1 = headers, rows 2..1+numDataRows = data; totals on row 2+numDataRows.
 * col 1 → label "Total"; cols 2..N → sum numeric values (skip dates / text).
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
 * @param {number} numCols
 * @param {number} numDataRows
 */
function writeTotalsRow_(sheet, numCols, numDataRows) {
  if (numCols < 1 || numDataRows < 1) {
    return;
  }
  var totalRow = 2 + numDataRows;          // row immediately below data
  // Read all data in ONE batch call (avoids one API call per cell — huge speed gain)
  var values = sheet.getRange(2, 1, numDataRows, numCols).getValues();
  var row = [];
  for (var c = 0; c < numCols; c++) {
    if (c === 0) {
      row.push("Total");                   // col 1: label, never summed
      continue;
    }
    var sum = 0;
    var any = false;
    for (var r = 0; r < numDataRows; r++) {
      var n = cellNumericForTotal_(values[r][c]);
      if (n !== null) { sum += n; any = true; }
    }
    row.push(any ? sum : "");
  }
  // FIX: 3rd param is numRows (must be 1, not totalRow)
  sheet.getRange(totalRow, 1, 1, numCols).setValues([row]);
}

/**
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
 * @param {Array<Object>} data
 * @param {{ includeTotals?: boolean }} [opts]
 * @returns {{ totalRowWritten: boolean, dataRows: number, chartEndRow: number }}
 */
function writeJsonRowsToSheetAllowEmpty_(sheet, data, opts) {
  var includeTotals =
    opts && (opts.includeTotals === true || opts.includeTotals === "true");
  sheet.clearContents();

  if (!data || !data.length) {
    sheet.getRange(1, 1).setValue("(No rows)");
    return { totalRowWritten: false, dataRows: 0, chartEndRow: 1 };
  }

  var headers = collectJsonHeaders_(data);
  if (!headers.length) {
    sheet.getRange(1, 1).setValue("(No rows)");
    return { totalRowWritten: false, dataRows: data.length, chartEndRow: 1 };
  }
  var numCols = headers.length;

  var rows = data.map(function (row) {
    var out = [];
    var isObj =
      row && typeof row === "object" &&
      Object.prototype.toString.call(row) !== "[object Array]";
    for (var c = 0; c < numCols; c++) {
      var h = headers[c];
      var v = isObj ? row[h] : undefined;
      out.push(v === null || v === undefined ? "" : v);
    }
    return out;
  });

  var numDataRows = rows.length;
  /* One setValues from row 1: avoids appendRow() below a large data region (add-on / reused tabs).
     Rectangular grid: pad/trim each row so setValues never sees ragged arrays. */
  var grid = [headers].concat(rows);
  for (var gi = 0; gi < grid.length; gi++) {
    var gr = grid[gi].slice();
    while (gr.length < numCols) {
      gr.push("");
    }
    grid[gi] = gr.slice(0, numCols);
  }
  sheet.getRange(1, 1, grid.length, numCols).setValues(grid);

  var totalRowWritten = false;
  if (includeTotals && numDataRows > 0 && numCols > 0) {
    writeTotalsRow_(sheet, numCols, numDataRows);
    totalRowWritten = true;
  }

  var chartEndRow = numDataRows + 1;
  if (totalRowWritten) {
    chartEndRow = 1 + numDataRows;
  }

  return {
    totalRowWritten: totalRowWritten,
    dataRows: numDataRows,
    chartEndRow: chartEndRow,
  };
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
 * Column chart for AI result; optional chartEndRow excludes totals row from range.
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
 * @param {number} [chartEndRow] last row to include (header + data only)
 * @returns {boolean}
 */
function insertColumnChartForSheet_(sheet, chartEndRow) {
  var dr;
  if (chartEndRow != null && isFinite(chartEndRow)) {
    var lastRow = parseInt(String(chartEndRow), 10);
    var lastCol = sheet.getLastColumn();
    if (lastCol < 1 || lastRow < 2) {
      return false;
    }
    dr = sheet.getRange(1, 1, lastRow, lastCol);
  } else {
    /* Match bound-script behavior: chart only the contiguous data block */
    dr = sheet.getDataRange();
    if (dr.getNumRows() < 2 || dr.getNumColumns() < 1) {
      return false;
    }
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
 * @returns {boolean}
 */
function insertColumnChartForActiveSheet_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  return insertColumnChartForSheet_(sheet);
}

/**
 * Opens the sidebar. Uses createTemplateFromFile so <?= cacheBust ?> in sidebar.html
 * forces a fresh HTML load after each edit (avoids stale 6-option cached UI).
 * HTML file must be named "sidebar" in the Apps Script project.
 */
function showSidebar() {
  var t = HtmlService.createTemplateFromFile("sidebar");
  t.cacheBust = String(Date.now());
  var html = t.evaluate().setTitle("ERP Connector").setWidth(480);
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
  category,
  targetSheetName   // NEW: optional; blank → active sheet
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

  // Resolve target sheet (named tab or active tab)
  var ss2 = SpreadsheetApp.getActiveSpreadsheet();
  var tgtName = String(targetSheetName != null ? targetSheetName : "").trim();
  var tgtSheet = getSheetByNameOrActive_(ss2, tgtName);
  ss2.setActiveSheet(tgtSheet);           // make it active so chart + status are correct

  if (!data || !data.length) {
    if (alertOnEmpty) {
      SpreadsheetApp.getUi().alert("No rows returned.");
      return { rowCount: 0, datasetKey: key, sheetName: "" };
    }
    writeJsonRowsToSheetAllowEmpty_(tgtSheet, data, {});
    persistDatasetSheetLink_(key, lim, fromD, toD, br, st, src, fyV, dep, cat, tgtSheet.getName());
    return { rowCount: 0, datasetKey: key, sheetName: tgtSheet.getName() };
  }
  writeJsonRowsToSheetAllowEmpty_(tgtSheet, data, {});
  persistDatasetSheetLink_(key, lim, fromD, toD, br, st, src, fyV, dep, cat, tgtSheet.getName());
  return { rowCount: data.length, datasetKey: key, sheetName: tgtSheet.getName() };
}

/**
 * Saves refresh link for the given sheet after a dataset load.
 * @param {string} [sheetName] - defaults to active sheet if blank
 */
function persistDatasetSheetLink_(
  datasetKey,
  lim,
  fromD,
  toD,
  br,
  st,
  src,
  fyV,
  dep,
  cat,
  sheetName        // NEW: explicit sheet name — no longer relies on "active" sheet
) {
  try {
    var name = String(sheetName != null ? sheetName : "").trim() ||
      SpreadsheetApp.getActiveSpreadsheet().getActiveSheet().getName();
    saveSheetLink_(name, {
      kind: "dataset",
      datasetKey: String(datasetKey || "").toLowerCase(),
      limit: lim,
      from: String(fromD || ""),
      to: String(toD || ""),
      branch: String(br || ""),
      status: String(st || ""),
      dataSource: src === "mirror" ? "mirror" : "live",
      fy: String(fyV || ""),
      department: String(dep || ""),
      category: String(cat || ""),
      targetSheetName: name,             // persisted so Refresh knows where to write
    });
  } catch (e) {
    /* ignore */
  }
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
  category,
  targetSheetName   // NEW: optional named tab; blank → active sheet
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
    category,
    targetSheetName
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
 * @param {{ includeTotals?: boolean }} [writeOpts]
 */
function writeJsonRowsToActiveSheetAllowEmpty_(data, writeOpts) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  writeJsonRowsToSheetAllowEmpty_(sheet, data, writeOpts || {});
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
 * Returns all sheet (tab) names in the active spreadsheet.
 * Sidebar uses this to populate the target-sheet datalists.
 * @returns {string[]}
 */
function getSheetNames() {
  return SpreadsheetApp.getActiveSpreadsheet()
    .getSheets()
    .map(function (s) { return s.getName(); });
}

/**
 * Tries to extract a target sheet name that the user embedded in their question.
 * Conservative: only matches unambiguous patterns like
 *   "… write to Sheet2"  "… put on Sheet3"  "… add to Summary"
 *   "… on Sheet2 tab"    "… into 'Sales'"
 *
 * Returns "" when nothing clear is found (caller falls through to active sheet).
 * @param {string} q
 * @returns {string}
 */
function extractSheetNameFromQuestion_(q) {
  if (!q) { return ""; }

  // Strategy A — "Sheet" + digit anywhere (safest, least ambiguous)
  var m = q.match(/\b(?:to|on|into|in)\s+["']?(Sheet\s*\d+)["']?/i);
  if (m && m[1]) {
    return m[1].replace(/\s+/, "").trim();   // "Sheet 2" → "Sheet2"
  }

  // Strategy B — explicit verb + preposition + name at END of question
  // e.g. "top 10 by amount, write to Summary"
  var endM = q.match(
    /\b(?:write|put|add|send|output|save|place)\s+(?:[a-z]+\s+){0,3}(?:to|on|into)\s+["']?([A-Za-z][A-Za-z0-9 _\-]{1,39}?)["']?[.,;!?]*\s*$/i
  );
  if (endM && endM[1]) {
    var candidate = endM[1].trim();
    // Reject if it's a common English stopword (not a sheet name)
    if (!/^(the|a|an|this|that|it|my|your|our|its|sheet|tab|here|there)$/i.test(candidate)) {
      return candidate;
    }
  }

  return "";
}

/**
 * Natural language → adaptive SQL → data on chosen sheet.
 * Calls POST /api/query/adaptive.
 *
 * Backward compatible: sidebar_pre calls runAdaptiveQuery(q, hint) only — optional args default.
 *
 * @param {string} question   Natural language question.
 * @param {string} [tableHint] Optional "schema.ObjectName" (e.g. "dbo.VwAISalesData").
 * @param {string} [targetSheetName] Optional sheet name; blank = active sheet.
 * @param {boolean} [includeTotals] Add a totals row under numeric columns.
 * @returns {{ sql: string, rowCount: number, chartInserted: boolean, summary: string, sheetName: string }}
 */
function runAdaptiveQuery(question, tableHint, targetSheetName, includeTotals) {
  var baseUrl = getApiBaseUrl_();
  if (!baseUrl) {
    throw new Error("Set DEFAULT_API_BASE_URL or Script Property API_BASE_URL to your HTTPS API root.");
  }
  var q = String(question != null ? question : "").trim();
  if (!q) {
    throw new Error("Enter a question for the AI query.");
  }

  var hint = tableHint && String(tableHint).trim() ? String(tableHint).trim() : "";
  var targetName = targetSheetName != null ? String(targetSheetName).trim() : "";
  // If no explicit target, try to extract a sheet name from the question itself.
  // E.g. "top 10 customers, put to Sheet2" → targetName = "Sheet2"
  if (!targetName) {
    targetName = extractSheetNameFromQuestion_(q);
  }
  var totals =
    includeTotals === true ||
    includeTotals === "true" ||
    String(includeTotals).toLowerCase() === "true";

  var payload = { question: q };
  if (hint) {
    payload.tableHint = hint;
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

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = getSheetByNameOrActive_(ss, targetName);
  ss.setActiveSheet(sheet);

  var w = writeJsonRowsToSheetAllowEmpty_(sheet, rows, { includeTotals: totals });
  saveAiQueryToHistory_(q);

  saveSheetLink_(sheet.getName(), {
    kind: "adaptive",
    question: q,
    tableHint: hint,
    targetSheetName: sheet.getName(),
    includeTotals: totals,
  });

  var chartInserted = false;
  if (rows.length > 0) {
    try {
      chartInserted = insertColumnChartForSheet_(sheet, w.chartEndRow);
    } catch (e) {
      /* chart optional */
    }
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
    sheetName: sheet.getName(),
  };
}

/**
 * Adaptive AI without writing to the sheet — Admin tab preview table.
 * @param {string} question
 * @param {string} [tableHint] optional e.g. dbo.VwAISalesData
 * @returns {{ sql: string, rowCount: number, data: Array, summary: string }}
 */
function runAdaptiveQueryPreviewOnly(question, tableHint) {
  var baseUrl = getApiBaseUrl_();
  if (!baseUrl) {
    throw new Error("Set DEFAULT_API_BASE_URL or Script Property API_BASE_URL.");
  }
  var q = String(question != null ? question : "").trim();
  if (!q) {
    throw new Error("Enter a question.");
  }
  var hint = tableHint && String(tableHint).trim() ? String(tableHint).trim() : "";
  var payload = { question: q };
  if (hint) {
    payload.tableHint = hint;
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
  try {
    body = JSON.parse(text);
  } catch (e) {
    body = null;
  }
  if (code < 200 || code >= 300) {
    var msg = (body && (body.message || body.error)) || text || "Request failed " + code;
    throw new Error(msg);
  }
  var sqlText = body && body.sql != null ? String(body.sql) : "";
  var rows = body && body.data != null ? body.data : [];
  if (!Array.isArray(rows)) {
    rows = [];
  }
  var summary = "";
  if (body && body.summary != null && String(body.summary).trim()) {
    summary = String(body.summary).trim();
  }
  return {
    sql: sqlText,
    rowCount: rows.length,
    data: rows,
    summary: summary,
  };
}

/**
 * Admin: load roles + users from API (RBAC_ENABLED=1 and admin feature required).
 * @returns {{ roles: Object, users: Array }}
 */
function erpAdminGetUsers() {
  var baseUrl = getApiBaseUrl_();
  if (!baseUrl) {
    throw new Error("API_BASE_URL not set.");
  }
  var url = baseUrl + "/api/admin/users";
  var response = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    followRedirects: true,
    timeout: 60,
    headers: getApiHeaders_(),
  });
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error("admin/users " + code + ": " + text);
  }
  return JSON.parse(text);
}

/**
 * Admin: replace entire users list on server (JSON string body).
 * @param {string} usersPayloadJson JSON: { "users": [ { "email", "role" }, ... ] }
 * @returns {Object} parsed API response
 */
function erpAdminSaveUsers(usersPayloadJson) {
  var baseUrl = getApiBaseUrl_();
  if (!baseUrl) {
    throw new Error("API_BASE_URL not set.");
  }
  var payload = String(usersPayloadJson || "").trim();
  if (!payload) {
    throw new Error("Empty payload.");
  }
  var url = baseUrl + "/api/admin/users";
  var response = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    followRedirects: true,
    timeout: 60,
    method: "post",
    contentType: "application/json",
    payload: payload,
    headers: getApiHeaders_(),
  });
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error("admin/users save " + code + ": " + text);
  }
  return JSON.parse(text);
}

/**
 * Re-runs the last saved load for the **active** sheet (dataset or adaptive AI).
 * @returns {Object} same shape as fetchDataset or runAdaptiveQuery
 */
function refreshLinkedSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getActiveSheet();
  var name = sheet.getName();
  var map = getSheetLinksMap_();
  var link = map[name];
  if (!link || !link.kind) {
    throw new Error(
      'No saved link for sheet "' +
        name +
        '". Use Data → Load into sheet, or AI → Ask AI, on this tab first.'
    );
  }
  if (link.kind === "adaptive") {
    return runAdaptiveQuery(
      link.question,
      link.tableHint || "",
      link.targetSheetName || name,
      link.includeTotals === true
    );
  }
  if (link.kind === "dataset") {
    // Pass the persisted targetSheetName so refresh always writes back to the
    // exact same tab that the original load targeted (not just "active sheet").
    return fetchDataset(
      link.datasetKey,
      link.limit,
      link.from || "",
      link.to || "",
      link.branch || "",
      link.status || "",
      link.dataSource === "mirror" ? "mirror" : "",
      link.fy || "",
      link.department || "",
      link.category || "",
      link.targetSheetName || name        // fall back to the linked sheet name
    );
  }
  throw new Error("Unknown link type.");
}

/**
 * Sidebar: whether the active sheet has a refresh link.
 * @returns {{ linked: boolean, sheetName: string, kind: string|null }}
 */
function getSheetLinkSummary() {
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
    var name = sheet.getName();
    var link = getSheetLinksMap_()[name];
    if (!link || !link.kind) {
      return { linked: false, sheetName: name, kind: null };
    }
    return { linked: true, sheetName: name, kind: String(link.kind) };
  } catch (e) {
    return { linked: false, sheetName: "", kind: null };
  }
}
