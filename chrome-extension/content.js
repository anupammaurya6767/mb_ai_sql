/* global chrome */

(function () {
  const PANEL_ID = "erp-connector-panel-root";

  function getSpreadsheetId_() {
    const m = window.location.pathname.match(
      /\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/
    );
    return m ? m[1] : null;
  }

  function ensurePanel_() {
    let root = document.getElementById(PANEL_ID);
    if (root) return root;

    root = document.createElement("div");
    root.id = PANEL_ID;
    root.innerHTML = `
      <div class="erp-panel-inner">
        <div class="erp-panel-head">
          <span class="erp-title">ERP Connector</span>
          <span class="erp-head-actions">
            <button type="button" class="erp-opt" id="erp-open-options" title="API settings">⚙</button>
            <button type="button" class="erp-close" title="Close" aria-label="Close">×</button>
          </span>
        </div>
        <p class="erp-sub">Adaptive AI → writes to this spreadsheet (Sheets API). Configure API URL under extension options.</p>
        <label for="erp-target-sheet">Target sheet</label>
        <input type="text" id="erp-target-sheet" placeholder="Sheet1" autocomplete="off" />
        <label for="erp-question">Question</label>
        <textarea id="erp-question" rows="4" placeholder="e.g. Top 10 customers by sales this month"></textarea>
        <label for="erp-table-hint">Table hint (optional)</label>
        <input type="text" id="erp-table-hint" placeholder="dbo.YourViewName" autocomplete="off" />
        <label class="erp-check">
          <input type="checkbox" id="erp-totals" />
          Add totals row (numeric columns)
        </label>
        <button type="button" class="erp-run" id="erp-run-btn">Run → write to sheet</button>
        <div id="erp-out" class="erp-out" aria-live="polite"></div>
      </div>
    `;
    document.body.appendChild(root);

    root.querySelector(".erp-close").addEventListener("click", () => {
      root.classList.remove("erp-visible");
    });
    root.querySelector("#erp-open-options").addEventListener("click", () => {
      chrome.runtime.openOptionsPage();
    });

    root.querySelector("#erp-run-btn").addEventListener("click", () => {
      runAdaptive_();
    });

    return root;
  }

  function setOut_(html, isErr) {
    const el = document.getElementById("erp-out");
    if (!el) return;
    el.className = "erp-out" + (isErr ? " erp-err" : "");
    el.innerHTML = html;
  }

  function runAdaptive_() {
    const ssId = getSpreadsheetId_();
    if (!ssId) {
      setOut_("Could not read spreadsheet ID from URL.", true);
      return;
    }

    const sheetName =
      (document.getElementById("erp-target-sheet").value || "").trim() ||
      "Sheet1";
    const question = (document.getElementById("erp-question").value || "").trim();
    const tableHint = (
      document.getElementById("erp-table-hint").value || ""
    ).trim();
    const includeTotals = document.getElementById("erp-totals").checked;

    if (!question) {
      setOut_("Enter a question.", true);
      return;
    }

    setOut_("Running…", false);
    document.getElementById("erp-run-btn").disabled = true;

    chrome.runtime.sendMessage(
      {
        type: "ERP_RUN_ADAPTIVE",
        payload: {
          spreadsheetId: ssId,
          sheetName,
          question,
          tableHint,
          includeTotals,
        },
      },
      (res) => {
        document.getElementById("erp-run-btn").disabled = false;
        if (chrome.runtime.lastError) {
          setOut_(chrome.runtime.lastError.message, true);
          return;
        }
        if (!res || !res.ok) {
          setOut_(res && res.error ? res.error : "Unknown error", true);
          return;
        }
        const r = res.result;
        const sqlEsc = (r.sql || "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");
        const sumEsc = (r.summary || "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");
        setOut_(
          "<strong>Done.</strong> Rows: " +
            r.rowCount +
            " → <code>" +
            (r.sheetName || "") +
            "</code><br/><details><summary>SQL</summary><pre>" +
            sqlEsc +
            "</pre></details>" +
            (sumEsc
              ? "<p><strong>Summary</strong><br/>" + sumEsc + "</p>"
              : ""),
          false
        );
      }
    );
  }

  function togglePanel_() {
    const root = ensurePanel_();
    root.classList.toggle("erp-visible");
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "ERP_TOGGLE_PANEL") {
      togglePanel_();
    }
  });
})();
