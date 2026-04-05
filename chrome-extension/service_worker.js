/* global chrome */

/**
 * ERP Connector - background service worker (MV3).
 * Proxies adaptive API calls and writes results via Google Sheets API v4.
 */

function normalizeApiBase_(url) {
  return String(url || "")
    .trim()
    .replace(/\/+$/, "");
}

function escapeSheetNameForRange_(name) {
  const n = String(name || "Sheet1").trim() || "Sheet1";
  if (/[^A-Za-z0-9_]/.test(n)) {
    return "'" + n.replace(/'/g, "''") + "'";
  }
  return n;
}

function colLetter_(n) {
  let s = "";
  let c = n;
  while (c > 0) {
    const m = (c - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    c = Math.floor((c - 1) / 26);
  }
  return s;
}

function cellNumericForTotal_(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (Object.prototype.toString.call(v) === "[object Date]") return null;
  const s = String(v).replace(/,/g, "").trim();
  if (!s) return null;
  const x = parseFloat(s);
  return Number.isFinite(x) ? x : null;
}

function jsonRowsToValues2D_(rows, includeTotals) {
  if (!rows || !rows.length) {
    return { values: [["(No rows)"]], rowsWritten: 1, cols: 1 };
  }
  const headers = Object.keys(rows[0]);
  const out = [headers];
  rows.forEach((row) => {
    out.push(headers.map((h) => {
      const v = row[h];
      return v === null || v === undefined ? "" : v;
    }));
  });
  if (includeTotals && out.length > 1) {
    const numCols = headers.length;
    const numDataRows = rows.length;
    const totalRow = new Array(numCols).fill("");
    totalRow[0] = "Total";
    for (let c = 1; c < numCols; c++) {
      let sum = 0;
      let any = false;
      for (let r = 0; r < numDataRows; r++) {
        const raw = rows[r][headers[c]];
        const n = cellNumericForTotal_(raw);
        if (n !== null) {
          sum += n;
          any = true;
        }
      }
      totalRow[c] = any ? sum : "";
    }
    out.push(totalRow);
  }
  return {
    values: out,
    rowsWritten: out.length,
    cols: headers.length,
  };
}

function storageSyncGet_(keys) {
  return new Promise(function (resolve) {
    chrome.storage.sync.get(keys, resolve);
  });
}

function getAuthToken_() {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive: true }, (token) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(token);
    });
  });
}

async function sheetsValuesUpdate_(spreadsheetId, rangeA1, values2d) {
  const token = await getAuthToken_();
  const url =
    "https://sheets.googleapis.com/v4/spreadsheets/" +
    encodeURIComponent(spreadsheetId) +
    "/values/" +
    encodeURIComponent(rangeA1) +
    "?valueInputOption=USER_ENTERED";
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ values: values2d, majorDimension: "ROWS" }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error("Sheets API " + res.status + ": " + text.slice(0, 800));
  }
  return JSON.parse(text);
}

async function runAdaptiveToSheet_(payload) {
  const { spreadsheetId, sheetName, question, tableHint, includeTotals } = payload;
  const q = String(question || "").trim();
  if (!q) throw new Error("Enter a question.");

  const st = await storageSyncGet_(["apiBaseUrl", "apiKey"]);
  const base = normalizeApiBase_(st.apiBaseUrl);
  if (!base || !/^https:\/\//i.test(base)) {
    throw new Error('Set a valid https:// API base URL in the extension options.');
  }

  const body = { question: q };
  const hint = tableHint && String(tableHint).trim();
  if (hint) body.tableHint = hint;

  const headers = {
    "Content-Type": "application/json",
    "ngrok-skip-browser-warning": "true",
  };
  const key = String(st.apiKey || "").trim();
  if (key) headers["X-API-Key"] = key;

  const apiRes = await fetch(base + "/api/query/adaptive", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const apiText = await apiRes.text();
  let apiJson;
  try {
    apiJson = JSON.parse(apiText);
  } catch (e) {
    throw new Error("API returned non-JSON: " + apiText.slice(0, 400));
  }
  if (!apiRes.ok) {
    const msg =
      (apiJson && (apiJson.message || apiJson.error)) ||
      apiText ||
      "Request failed " + apiRes.status;
    throw new Error(msg);
  }

  const data = Array.isArray(apiJson.data) ? apiJson.data : [];
  const { values, rowsWritten, cols } = jsonRowsToValues2D_(
    data,
    !!includeTotals
  );

  const esc = escapeSheetNameForRange_(sheetName);
  const lastCol = colLetter_(cols);
  const rangeA1 = esc + "!A1:" + lastCol + rowsWritten;

  await sheetsValuesUpdate_(spreadsheetId, rangeA1, values);

  return {
    ok: true,
    sql: apiJson.sql != null ? String(apiJson.sql) : "",
    rowCount: data.length,
    summary: apiJson.summary != null ? String(apiJson.summary).trim() : "",
    sheetName: String(sheetName || "").trim() || "Sheet1",
    range: rangeA1,
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "ERP_RUN_ADAPTIVE") {
    runAdaptiveToSheet_(msg.payload || {})
      .then((r) => sendResponse({ ok: true, result: r }))
      .catch((err) =>
        sendResponse({ ok: false, error: err.message || String(err) })
      );
    return true;
  }
  return false;
});

chrome.action.onClicked.addListener((tab) => {
  if (!tab.id) return;
  chrome.tabs.sendMessage(tab.id, { type: "ERP_TOGGLE_PANEL" });
});
