require("dotenv").config({ quiet: true });
const path = require("path");
const { spawn } = require("child_process");
const net = require("net");
const fs = require("fs");
const http = require("http");
const express = require("express");
const sql = require("mssql");
const cors = require("cors");
const rootDir = __dirname;
const { google } = require("googleapis");
const {
  DATASET_REGISTRY,
  DATASET_KEYS,
} = require(path.join(rootDir, "datasets-registry"));
const {
  buildSchemaCatalog,
  nlToSelectSql,
  adaptiveSummaryEnabled,
  summarizeAdaptiveResult,
  classifyQueryIntent,
  validateResultContract,
  tagColumns,
} = require("./ai-sql");
const { runAgenticQuery } = require("./ai-agentic-query");
const { runLangChainQuery } = require("./ai-langchain-query");
const { initMCPClient } = require("./services/mcp-client");
const { buildSchemaDocFromDb } = require(path.join(rootDir, "ai-schema-introspect"));
const {
  getMirrorUrl,
  isMirrorReadEnabled,
  mirrorFallbackToLive,
  loadMirrorSnapshotRows,
  listMirrorSnapshotMeta,
  filterMirrorRows,
} = require(path.join(rootDir, "mirror-read"));
const {
  getDatasetEntry,
  getFilterColumns,
  getFilterMatchMode,
  sanitizeColumnName,
  isIsoDate,
  parseDatasetFilters,
  buildLikePattern,
} = require(path.join(rootDir, "filter-query"));
const rbac = require("./rbac");
const auth = require("./auth");

const SCHEMA_CATALOG_FALLBACK = buildSchemaCatalog(DATASET_REGISTRY);

/** Rich prompt text: live columns from DB when introspection succeeds */
let aiSchemaContextCache = null;
let aiSchemaContextPromise = null;

async function ensureAiSchemaContext(pool) {
  if (process.env.AI_SCHEMA_DISABLE === "1" || process.env.AI_SCHEMA_DISABLE === "true") {
    return SCHEMA_CATALOG_FALLBACK;
  }
  if (aiSchemaContextCache) {
    return aiSchemaContextCache;
  }
  if (!aiSchemaContextPromise) {
    const maxTables = parseInt(process.env.AI_SCHEMA_MAX_TABLES || "18", 10);
    aiSchemaContextPromise = buildSchemaDocFromDb(pool, DATASET_REGISTRY, { maxTables })
      .then((doc) => {
        const trimmed = doc && String(doc).trim();
        aiSchemaContextCache = trimmed
          ? `${trimmed}\n\n---\nDataset catalog (keys for routing; columns above win):\n${SCHEMA_CATALOG_FALLBACK}`
          : SCHEMA_CATALOG_FALLBACK;
        return aiSchemaContextCache;
      })
      .catch((err) => {
        console.warn("[ai-schema] introspection failed, using catalog only:", err.message);
        aiSchemaContextCache = SCHEMA_CATALOG_FALLBACK;
        return aiSchemaContextCache;
      });
  }
  return aiSchemaContextPromise;
}

/**
 * Purchase/vendor questions: prepend live columns for PowerBI/supplier views (they are beyond AI_SCHEMA_MAX_TABLES in the registry order).
 */
function inferKeywordTableHints(question) {
  const q = String(question || "").toLowerCase();
  const out = [];
  const add = (t) => {
    if (t && !out.includes(t)) {
      out.push(t);
    }
  };

  // ── Purchase / vendor / supplier ──────────────────────────────────────────
  if (
    /\b(purchase|purchases|purchasing|vendor|vendors|supplier|suppliers|procurement|grn|payable|po\b)\b/.test(q)
  ) {
    add("dbo.VW_MB_POWERBI_PUR_REPORT");
    add("dbo.VW_MB_POWERBI_SUPPLIER_PUR_REPORT");
    add("dbo.VwAISupplier");
  }

  // ── Product / item names with sales ───────────────────────────────────────
  if (/\b(product|products|item|items|sku|article)\b/.test(q)) {
    add("dbo.VwAISalesData");
    add("dbo.VwMstItems");
    add("dbo.VwAIMstItems");
  }

  // ── Customer details ───────────────────────────────────────────────────────
  if (/\b(customer|customers|buyer|buyers|client|clients)\b/.test(q)) {
    add("dbo.VwAISalesData");
    add("dbo.VwAICustomerDetails");
  }

  // ── Branch-level queries (all types) ──────────────────────────────────────
  if (/\b(branch|branches|store|stores|outlet|outlets)\b/.test(q)) {
    add("dbo.VwAIBranch");
    // Zero / no sales branches need both branch master and sales
    if (/\b(zero|no sales|without sales|didn'?t sell|no transaction|inactive)\b/.test(q)) {
      add("dbo.VwAISalesData");
    }
    // Branch sales summary
    if (/\b(sales|revenue|amount|total|performance)\b/.test(q)) {
      add("dbo.VwAISalesData");
    }
  }

  // ── Salesperson / sales rep performance ───────────────────────────────────
  if (/\b(salesperson|sales person|sales rep|salesrep|rep|agent)\b/.test(q) &&
      /\b(revenue|sales|highest|top|best|performance|ranking)\b/.test(q)) {
    add("dbo.VwAISalesData");
    add("dbo.VwAISalesPerson");
  }

  // ── Stock / inventory ─────────────────────────────────────────────────────
  if (/\b(stock|inventory|reorder|restock)\b/.test(q)) {
    add("dbo.VwAIStockData");
  }

  // ── Category / department breakdown ───────────────────────────────────────
  if (/\b(category|subcategory|department|division|segment)\b/.test(q)) {
    add("dbo.VwMstItems");
    add("dbo.VwAIMstItems");
    add("dbo.VwAISalesData");
  }

  // ── Date-based sales queries (today/yesterday/this week/month/year/last N days) ─
  const isDateQuery = /\b(today|yesterday|this\s*week|last\s*week|this\s*month|last\s*month|this\s*year|last\s*year|this\s*quarter|last\s*\d+\s*days?|daily|weekly|monthly|yearly|annual)\b/.test(q);
  const isSalesContext = /\b(sale|sales|invoice|transaction|revenue|amount|order|bill)\b/.test(q);
  if (isDateQuery && isSalesContext) {
    add("dbo.VwAISalesData");
  }

  // ── General sales / invoices / transactions ────────────────────────────────
  if (/\b(transaction|transactions|invoice|invoices|bill|bills|order|orders)\b/.test(q) &&
      !/\b(purchase|vendor|supplier)\b/.test(q)) {
    add("dbo.VwAISalesData");
  }

  // ── Sales trend / time-series ─────────────────────────────────────────────
  if (/\b(trend|monthly trend|daily trend|weekly trend|yoy|mom|year.on.year|month.on.month)\b/.test(q) &&
      /\b(sales|revenue|amount)\b/.test(q)) {
    add("dbo.VwAISalesData");
  }

  // ── Average order value ────────────────────────────────────────────────────
  if (/\b(average order value|aov|avg order|average basket)\b/.test(q)) {
    add("dbo.VwAISalesData");
  }

  // ── Top N anything sales-related ──────────────────────────────────────────
  if (/\b(top\s*\d+|highest|best performing|top selling|most sold)\b/.test(q) &&
      /\b(sales|revenue|amount|product|customer|branch|salesperson)\b/.test(q) &&
      !/\b(purchase|vendor|supplier)\b/.test(q)) {
    add("dbo.VwAISalesData");
  }

  return out;
}

/**
 * Returns a short server-side date context string injected into agentic system prompts.
 */
function buildDateContext() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const days = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
  const months = ["January","February","March","April","May","June","July","August","September","October","November","December"];
  return (
    `\n[SERVER DATE CONTEXT]\n` +
    `Today: ${dateStr} (${days[now.getDay()]})\n` +
    `Current month: ${months[now.getMonth()]} ${now.getFullYear()}\n` +
    `Current financial year (Apr–Mar): FY${
      now.getMonth() >= 3
        ? `${String(now.getFullYear()).slice(-2)}-${String(now.getFullYear() + 1).slice(-2)}`
        : `${String(now.getFullYear() - 1).slice(-2)}-${String(now.getFullYear()).slice(-2)}`
    }\n` +
    `Use GETDATE() in SQL for all dynamic date arithmetic — never hardcode dates.`
  );
}

/**
 * Converts ambiguous business questions into stricter intent guidance.
 * This text is appended to the user question so model picks better joins/metrics.
 */
function buildIntentGuidance(question) {
  const q = String(question || "").toLowerCase();
  const lines = [];
  const has = (re) => re.test(q);

  // ── Product / item names ────────────────────────────────────────────────
  if (has(/\b(product|products|item|items|sku|article)\b/) && has(/\b(sales|revenue|amount|top|highest|rank|best)\b/)) {
    lines.push(
      "- Return readable product/item name (Description, ArticleShortName, ItemCode) by joining the item master on ItemId. Do NOT return only ItemId."
    );
  }

  // ── Customer ranking ────────────────────────────────────────────────────
  if (has(/\b(customer|customers|buyer|buyers|client)\b/) && has(/\b(top|highest|sales|amount|revenue|value|ranking)\b/)) {
    lines.push(
      "- For customer ranking: aggregate SaleNetAmount by CustomerId/CustomerName. Include customer name/details from customer master view when available."
    );
  }

  // ── Vendor / supplier purchase ranking ─────────────────────────────────
  if (has(/\b(vendor|supplier)\b/) && has(/\b(top|highest|amount|value|report|purchase|ranking)\b/)) {
    lines.push(
      "- For vendor purchase ranking: use the amount/value/net-cost column from the purchase view, NOT the quantity column. Only use quantity if user explicitly asks for it."
    );
  }

  // ── Average order value ─────────────────────────────────────────────────
  if (has(/\b(average order value|aov|avg order|average basket|average.*order|order.*average)\b/)) {
    const byBranch = has(/\bbranch(es)?\b/);
    if (byBranch) {
      lines.push(
        "- Average order value BY BRANCH requires TWO steps:",
        "  Step 1: SUM(SaleNetAmount) per InvoiceId AND per branch — group by both in an inner subquery on dbo.VwAISalesData.",
        "  Step 2: JOIN that subquery with dbo.VwAIBranch using the shared branch key column (find it in the FOCUSED TABLE blocks for both views — it is the column that appears in both lists).",
        "  Step 3: AVG the per-invoice totals, GROUP BY BranchName.",
        "  ❌ Do NOT use AVG(SaleNetAmount) directly — it averages line items, not orders.",
        "  ❌ NEVER assume the branch join key is 'BranchId' — read both column lists from the schema."
      );
    } else {
      lines.push(
        "- For average order value: two-step from dbo.VwAISalesData.",
        "  Step 1: SUM(SaleNetAmount) per InvoiceId (and per group-by dimension) in an inner subquery.",
        "  Step 2: AVG those per-invoice totals, GROUP BY the dimension.",
        "  ❌ Do NOT use AVG(SaleNetAmount) directly — it averages line items, not orders."
      );
    }
  }

  // ── Zero / no sales branches ────────────────────────────────────────────
  if (has(/\b(zero sales|no sales|without sales|inactive branch|didn'?t sell)\b/) && has(/\b(branch|branches|store|outlet)\b/)) {
    lines.push(
      "- For zero-sales branches: SELECT all branches from the branch master view, LEFT JOIN sales data for the date window, then WHERE the sales join key IS NULL (or HAVING COUNT(sales)=0)."
    );
  }

  // ── Date-scoped: today ───────────────────────────────────────────────────
  if (has(/\btoday('?s?)?\b/)) {
    lines.push(
      "- For today's data: WHERE DateCol >= CAST(GETDATE() AS DATE) AND DateCol < DATEADD(day,1,CAST(GETDATE() AS DATE)). Replace DateCol with the exact date column from the focused schema."
    );
  }

  // ── Date-scoped: yesterday ──────────────────────────────────────────────
  if (has(/\byesterday('?s?)?\b/)) {
    lines.push(
      "- For yesterday's data: WHERE DateCol >= DATEADD(day,-1,CAST(GETDATE() AS DATE)) AND DateCol < CAST(GETDATE() AS DATE)."
    );
  }

  // ── Date-scoped: last N days ─────────────────────────────────────────────
  const lastNMatch = q.match(/\blast\s*(\d+)\s*days?\b/);
  if (lastNMatch) {
    lines.push(
      `- For last ${lastNMatch[1]} days: WHERE DateCol >= DATEADD(day,-${lastNMatch[1]},CAST(GETDATE() AS DATE)). NEVER subtract integers from dates with "-".`
    );
  }

  // ── Date-scoped: this week / last 7 days ────────────────────────────────
  if (has(/\b(this\s*week|last\s*7\s*days?|last seven)\b/)) {
    lines.push(
      "- For this week / last 7 days: WHERE DateCol >= DATEADD(day,-7,CAST(GETDATE() AS DATE))."
    );
  }

  // ── Date-scoped: this month ──────────────────────────────────────────────
  if (has(/\bthis\s*month\b/)) {
    lines.push(
      "- For this month: WHERE YEAR(DateCol)=YEAR(GETDATE()) AND MONTH(DateCol)=MONTH(GETDATE())."
    );
  }

  // ── Date-scoped: last month ──────────────────────────────────────────────
  if (has(/\blast\s*month\b/)) {
    lines.push(
      "- For last month: WHERE YEAR(DateCol)=YEAR(DATEADD(month,-1,GETDATE())) AND MONTH(DateCol)=MONTH(DATEADD(month,-1,GETDATE()))."
    );
  }

  // ── Date-scoped: this year ───────────────────────────────────────────────
  if (has(/\bthis\s*year\b/)) {
    lines.push(
      "- For this year: WHERE YEAR(DateCol)=YEAR(GETDATE())."
    );
  }

  // ── Date-scoped: last year ───────────────────────────────────────────────
  if (has(/\blast\s*year\b/)) {
    lines.push(
      "- For last year: WHERE YEAR(DateCol)=YEAR(GETDATE())-1."
    );
  }

  // ── Date-scoped: this quarter ────────────────────────────────────────────
  if (has(/\b(this\s*quarter|current\s*quarter)\b/)) {
    lines.push(
      "- For this quarter: WHERE DateCol >= DATEADD(quarter,DATEDIFF(quarter,0,GETDATE()),0) AND DateCol < DATEADD(quarter,DATEDIFF(quarter,0,GETDATE())+1,0)."
    );
  }

  // ── Monthly trend / time-series ──────────────────────────────────────────
  if (has(/\b(monthly trend|sales trend|trend|monthly sales|month.by.month|over time)\b/)) {
    lines.push(
      "- For monthly trend: GROUP BY YEAR(DateCol), MONTH(DateCol) — or FORMAT(DateCol,'yyyy-MM') — and ORDER BY year/month ascending. Use TOP (N) only if the user asks for a limited range."
    );
  }

  // ── Salesperson performance ──────────────────────────────────────────────
  if (has(/\b(salesperson|sales rep|sales agent)\b/) && has(/\b(top|highest|revenue|ranking|best|performance)\b/)) {
    lines.push(
      "- For salesperson ranking: aggregate SaleNetAmount by SalesPersonId/SalesPersonName. Return the readable name from salesperson master when available."
    );
  }

  // ── Low stock ────────────────────────────────────────────────────────────
  if (has(/\b(low stock|low inventory|reorder|out of stock|less than|minimum stock)\b/)) {
    lines.push(
      "- For low stock: filter where the stock quantity column is less than the reorder/minimum level column, or less than the threshold the user specifies."
    );
  }

  // ── Branch performance comparison ───────────────────────────────────────
  if (has(/\b(branch|branches)\b/) && has(/\b(performance|comparison|compare|ranking|top|best)\b/)) {
    lines.push(
      "- For branch performance: GROUP BY BranchId/BranchName and aggregate SaleNetAmount. Return branch name for readability."
    );
  }

  // ── Customer birthday / anniversary queries ─────────────────────────────
  if (has(/\b(birthday|anniversary|bday)\b/)) {
    lines.push(
      "- Birthday/anniversary columns are in dbo.VwAICustomerDetails: BirthdayDt, AnniversaryDt.",
      "- ❌ NEVER filter by YEAR(BirthdayDt) — birthdays are year-independent. Use MONTH() only.",
      "  Example (this month's birthdays): WHERE MONTH(BirthdayDt) = MONTH(GETDATE())",
      "  Example (next month's birthdays): WHERE MONTH(BirthdayDt) = MONTH(DATEADD(month,1,GETDATE()))",
      "  Example (specific month Apr): WHERE MONTH(BirthdayDt) = 4",
      "- Return CustomerFirstName, CustomerLastName, BirthdayDt, ContactMobile, BranchName."
    );
  }

  // ── Customer credit limit ───────────────────────────────────────────────
  if (has(/\b(credit limit|creditlimit|credit)\b/) && has(/\b(customer|customers)\b/)) {
    lines.push(
      "- CreditLimit is a column in dbo.VwAICustomerDetails — it is a rupee amount, NOT divided by anything.",
      "- Return CustomerFirstName, CustomerLastName, CreditLimit, BranchName from VwAICustomerDetails."
    );
  }

  // ── Customer without purchases / inactive ──────────────────────────────
  if (has(/\b(customer|customers)\b/) && has(/\b(no purchase|not purchased|inactive|never bought|haven'?t bought)\b/)) {
    lines.push(
      "- For customers with no purchases: SELECT from dbo.VwAICustomerDetails LEFT JOIN dbo.VwAISalesData ON c.CustomerId = s.CustomerId. WHERE s.CustomerId IS NULL.",
      "- Add optional date window on the sales side (InvoiceDt) to find customers who haven't bought 'in the last X days'."
    );
  }

  if (!lines.length) {
    return "";
  }
  return `\n\nIntent guidance (must follow):\n${lines.join("\n")}`;
}

/**
 * @param {import("mssql").ConnectionPool} pool
 * @param {string} schemaName
 * @param {string} objectName
 * @returns {Promise<string|null>}
 */
async function fetchFocusedColumnsMarkdown(pool, schemaName, objectName) {
  const sh = sanitizeIdentifier(schemaName);
  const tn = sanitizeIdentifier(objectName);
  if (!sh || !tn) {
    return null;
  }
  try {
    const colResult = await pool
      .request()
      .input("sch", sql.NVarChar(128), sh)
      .input("obj", sql.NVarChar(128), tn)
      .query(`
        SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE,
               CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE
        FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = @sch AND TABLE_NAME = @obj
        ORDER BY ORDINAL_POSITION
      `);
    if (!colResult.recordset.length) {
      return null;
    }
    const colLines = colResult.recordset
      .map((c) => {
        let dt = c.DATA_TYPE || "unknown";
        if (c.CHARACTER_MAXIMUM_LENGTH && c.CHARACTER_MAXIMUM_LENGTH > 0) {
          dt += `(${c.CHARACTER_MAXIMUM_LENGTH === -1 ? "max" : c.CHARACTER_MAXIMUM_LENGTH})`;
        } else if (c.NUMERIC_PRECISION) {
          dt += `(${c.NUMERIC_PRECISION}${c.NUMERIC_SCALE ? "," + c.NUMERIC_SCALE : ""})`;
        }
        const nullable = String(c.IS_NULLABLE).toUpperCase() === "YES" ? " nullable" : "";
        return `  - ${c.COLUMN_NAME} (${dt}${nullable})`;
      })
      .join("\n");
    return `FOCUSED TABLE (use columns exactly as listed):\n[${sh}].[${tn}]\nColumns:\n${colLines}\n\nIMPORTANT: For SUM/aggregates, pick numeric columns from the list above only. Never use the name NetAmount unless it appears in the list. Prefer names containing Amount, Value, Amt, Cost, Qty, or Net as listed.`;
  } catch (e) {
    console.warn("[adaptive] focused columns failed:", sh, tn, e.message);
    return null;
  }
}

/**
 * @param {import("mssql").ConnectionPool} pool
 * @param {string} schemaContext
 * @param {string} question
 * @param {string} [tableHint] e.g. dbo.VwAISalesData from Explorer
 */
async function augmentSchemaWithFocusedTables(pool, schemaContext, question, tableHint) {
  const ordered = [];
  const push = (full) => {
    const t = String(full || "").trim();
    if (t && !ordered.includes(t)) {
      ordered.push(t);
    }
  };
  if (tableHint) {
    push(tableHint);
  }
  for (const h of inferKeywordTableHints(question)) {
    push(h);
  }
  const blocks = [];
  const seen = new Set();
  for (const full of ordered) {
    if (blocks.length >= 5) {
      break;
    }
    const parts = full.split(".");
    if (parts.length !== 2) {
      continue;
    }
    const k = `${parts[0]}.${parts[1]}`.toLowerCase();
    if (seen.has(k)) {
      continue;
    }
    seen.add(k);
    const sh = sanitizeIdentifier(parts[0].replace(/[\[\]]/g, ""));
    const tn = sanitizeIdentifier(parts[1].replace(/[\[\]]/g, ""));
    if (!sh || !tn) {
      continue;
    }
    const block = await fetchFocusedColumnsMarkdown(pool, sh, tn);
    if (block) {
      blocks.push(block);
    }
  }
  if (!blocks.length) {
    return schemaContext;
  }
  return `${blocks.join("\n\n---\n\n")}\n\n---\nFull schema catalog:\n${schemaContext}`;
}

const app = express();
app.use(cors());
app.use(express.json());

/** Optional: set API_KEY in env to require matching X-API-Key on /api/* (except /api/health). */
app.use((req, res, next) => {
  const required = String(process.env.API_KEY || "").trim();
  if (!required) {
    return next();
  }
  const path = req.path || "";
  if (path === "/api/health") {
    return next();
  }
  if (!path.startsWith("/api/")) {
    return next();
  }
  const sent = String(req.get("x-api-key") || req.get("X-API-Key") || "").trim();
  if (sent !== required) {
    res.status(403).json({
      error: "forbidden",
      message: "Invalid or missing X-API-Key header",
    });
    return;
  }
  next();
});

/** Optional RBAC: X-User-Email + users-config.json when RBAC_ENABLED=1 */
app.use(rbac.rbacMiddleware);

/** Landing page at root — serves index.html. Not under /api/ — skips API key + RBAC. */
app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});
app.get("/index.html", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

/** Web dashboard (static HTML next to this file). Not under /api/ — skips API key + RBAC. */
app.get("/dashboard", (_req, res) => {
  res.redirect(302, "/dashboard.html");
});
app.get("/dashboard.html", (_req, res) => {
  res.sendFile(path.join(__dirname, "dashboard.html"));
});

/**
 * Google Search Console HTML file verification. Must be at site root, public (no API key).
 * If Search Console gives a new file name, add that file next to this script (do not change contents).
 */
app.get(/^\/(google[0-9a-z]+\.html)$/i, (req, res, next) => {
  const name = req.params[0];
  if (!name) return next();
  const file = path.join(__dirname, name);
  if (!fs.existsSync(file)) return next();
  res.type("text/html; charset=utf-8");
  res.sendFile(file);
});

/* ── Legal & support pages (required for Workspace Marketplace listing) ── */
app.get("/privacy", (_req, res) => {
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Privacy Policy — Smart ERP Connector</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:720px;margin:48px auto;padding:0 24px;color:#1e293b;line-height:1.7}
  h1{font-size:28px;font-weight:800;color:#6366f1;margin-bottom:4px}
  h2{font-size:17px;font-weight:700;margin-top:32px;color:#334155}
  p,li{font-size:15px;color:#475569}
  a{color:#6366f1}
  .updated{font-size:13px;color:#94a3b8;margin-bottom:32px}
  footer{margin-top:48px;padding-top:16px;border-top:1px solid #e2e8f0;font-size:13px;color:#94a3b8}
</style></head><body>
<h1>Privacy Policy</h1>
<p class="updated">Last updated: May 2026</p>

<h2>1. What this add-on does</h2>
<p>Smart ERP Connector is a Google Sheets Editor Add-on that connects your spreadsheet to your own ERP API server. It reads data from your server and writes it into your Google Sheet.</p>

<h2>2. Data we collect</h2>
<p>We collect and store only what is necessary to operate the add-on:</p>
<ul>
  <li><strong>Your Google account email</strong> — used to identify you to your ERP server for role-based access control. Stored in Google Apps Script UserProperties, never sent to any third party.</li>
  <li><strong>Your ERP API URL and API key</strong> — stored in Google Apps Script UserProperties on your account. Never transmitted anywhere except to the ERP server URL you provide.</li>
  <li><strong>Spreadsheet data</strong> — rows fetched from your ERP server are written directly into your Google Sheet. We do not store, copy, or transmit this data anywhere else.</li>
</ul>

<h2>3. How we use Google user data</h2>
<p>Data obtained through Google APIs — including your Google account email and Google Sheets access — is used solely to provide and improve the functionality of Smart ERP Connector. Specifically:</p>
<ul>
  <li>Your email is used only to authenticate your identity with your own ERP server</li>
  <li>Sheets access is used only to write ERP data into your active spreadsheet</li>
  <li>We do not use Google user data for advertising, marketing, analytics, or any purpose unrelated to the core features of this add-on</li>
  <li>We do not sell, license, or share Google user data with any third party</li>
</ul>

<h2>4. Data protection mechanisms</h2>
<p>We protect your data using the following mechanisms:</p>
<ul>
  <li>All data transmitted between the add-on and your ERP server is encrypted using HTTPS/TLS</li>
  <li>Google OAuth tokens are managed entirely by Google's infrastructure and are never stored on our servers</li>
  <li>Your Google email address is transmitted only to your own configured ERP API endpoint and is not retained by us</li>
  <li>API keys and settings are stored in Google Apps Script UserProperties, which are scoped to your Google account and inaccessible to other users</li>
  <li>Access to your data is restricted to your authenticated session only</li>
</ul>

<h2>5. Data we do NOT collect</h2>
<p>We do not collect analytics, crash reports, usage telemetry, or any personally identifiable information beyond your Google email address. We do not sell or share any data with third parties.</p>

<h2>6. Third-party services</h2>
<p>The add-on communicates exclusively with the ERP API server URL you configure. No other third-party services receive your data.</p>

<h2>7. Data retention</h2>
<p>Settings (API URL, key, email) are stored in Google Apps Script UserProperties and can be deleted at any time by uninstalling the add-on or clearing the settings via the setup wizard.</p>

<h2>8. Contact</h2>
<p>For privacy questions contact: <a href="mailto:ashapersonal24@gmail.com">ashapersonal24@gmail.com</a></p>

<footer>Smart ERP Connector &mdash; <a href="/support">Support</a></footer>
</body></html>`);
});

app.get("/support", (_req, res) => {
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Support — Smart ERP Connector</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:720px;margin:48px auto;padding:0 24px;color:#1e293b;line-height:1.7}
  h1{font-size:28px;font-weight:800;color:#6366f1;margin-bottom:4px}
  h2{font-size:17px;font-weight:700;margin-top:32px;color:#334155}
  p,li{font-size:15px;color:#475569}
  a{color:#6366f1}
  .card{background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:20px 24px;margin-top:16px}
  footer{margin-top:48px;padding-top:16px;border-top:1px solid #e2e8f0;font-size:13px;color:#94a3b8}
</style></head><body>
<h1>Support</h1>
<p>Need help with Smart ERP Connector? We're here to help.</p>

<div class="card">
  <h2>📧 Email Support</h2>
  <p>Send your question to <a href="mailto:ashapersonal24@gmail.com">ashapersonal24@gmail.com</a> and we'll get back to you within 1 business day.</p>
</div>

<div class="card">
  <h2>⚙️ Setup Issues</h2>
  <p>If the setup wizard isn't working, try: <strong>Extensions → Smart ERP Connector → Run setup wizard…</strong> to restart it.</p>
</div>

<div class="card">
  <h2>🔄 Reset the add-on</h2>
  <p>To clear all saved settings and start fresh, go to <strong>Extensions → Smart ERP Connector → Run setup wizard…</strong> inside any Google Sheet.</p>
</div>

<div class="card">
  <h2>🔗 Common issues</h2>
  <ul>
    <li><strong>"Authorization required"</strong> — click Allow on the permissions dialog when it appears.</li>
    <li><strong>Panel not showing</strong> — open any Google Sheet → Extensions → Smart ERP Connector → Open panel.</li>
    <li><strong>Connection failed</strong> — make sure your ERP server is running and the API URL starts with https://</li>
  </ul>
</div>

<footer>Smart ERP Connector &mdash; <a href="/privacy">Privacy Policy</a></footer>
</body></html>`);
});

const LEGAL_CSS = `
  body{font-family:system-ui,sans-serif;max-width:720px;margin:48px auto;padding:0 24px;color:#1e293b;line-height:1.7}
  h1{font-size:28px;font-weight:800;color:#6366f1;margin-bottom:4px}
  h2{font-size:17px;font-weight:700;margin-top:32px;color:#334155}
  p,li{font-size:15px;color:#475569} a{color:#6366f1}
  .sub{font-size:13px;color:#94a3b8;margin-bottom:32px}
  .card{background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:20px 24px;margin-top:16px}
  footer{margin-top:48px;padding-top:16px;border-top:1px solid #e2e8f0;font-size:13px;color:#94a3b8}
  nav a{margin-right:16px;font-size:13px}
`;

app.get("/tos", (_req, res) => {
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Terms of Service — Smart ERP Connector</title>
<style>${LEGAL_CSS}</style></head><body>
<h1>Terms of Service</h1>
<p class="sub">Last updated: April 2026</p>
<h2>1. Acceptance</h2>
<p>By installing or using Smart ERP Connector ("the Add-on"), you agree to these terms. If you do not agree, do not install or use the Add-on.</p>
<h2>2. Description of Service</h2>
<p>Smart ERP Connector is a Google Sheets Editor Add-on that connects your spreadsheet to your ERP API server. It reads data from your server and displays it inside Google Sheets.</p>
<h2>3. Your Responsibilities</h2>
<p>You are responsible for: (a) the security of your ERP API server and API key; (b) ensuring your use complies with your organisation's data policies; (c) keeping your API credentials confidential.</p>
<h2>4. Limitations</h2>
<p>The Add-on is provided "as is" without warranty of any kind. We are not liable for any data loss, service interruption, or damages arising from use of the Add-on.</p>
<h2>5. Changes</h2>
<p>We may update these terms at any time. Continued use after changes constitutes acceptance.</p>
<h2>6. Contact</h2>
<p>Questions? Email <a href="mailto:ashapersonal24@gmail.com">ashapersonal24@gmail.com</a></p>
<footer><nav><a href="/privacy">Privacy Policy</a><a href="/support">Support</a><a href="/help">Help</a></nav></footer>
</body></html>`);
});

app.get("/setup-guide", (_req, res) => {
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Setup Guide — Smart ERP Connector</title>
<style>${LEGAL_CSS}
  .step{display:flex;gap:16px;align-items:flex-start;margin-bottom:24px}
  .num{background:#6366f1;color:white;border-radius:50%;width:32px;height:32px;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:15px;flex-shrink:0}
</style></head><body>
<h1>Setup Guide</h1>
<p class="sub">Get connected in under 60 seconds.</p>
<div class="step"><div class="num">1</div><div><strong>Install the add-on</strong><p>Click Install on the Marketplace page and accept the permissions. The add-on is now available in every Google Sheet you open.</p></div></div>
<div class="step"><div class="num">2</div><div><strong>Open a Google Sheet</strong><p>Open any Google Sheet. Click <strong>Extensions → Smart ERP Connector → Open panel</strong>. The setup wizard launches automatically.</p></div></div>
<div class="step"><div class="num">3</div><div><strong>Enter your API URL</strong><p>Paste your ERP server's HTTPS URL (e.g. <code>https://your-erp.onrender.com</code>). Click Save &amp; test.</p></div></div>
<div class="step"><div class="num">4</div><div><strong>API Key (optional)</strong><p>If your server requires an API key, paste it here. Otherwise click Skip.</p></div></div>
<div class="step"><div class="num">5</div><div><strong>Done!</strong><p>The wizard verifies your connection and shows your available datasets. Click Open dashboard to start exploring your data.</p></div></div>
<p>Your settings are saved to your Google account and will work across all your sheets automatically.</p>
<footer><nav><a href="/support">Support</a><a href="/privacy">Privacy Policy</a><a href="/tos">Terms</a></nav></footer>
</body></html>`);
});

app.get("/help", (_req, res) => {
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Help — Smart ERP Connector</title>
<style>${LEGAL_CSS}</style></head><body>
<h1>Help Centre</h1>
<div class="card"><h2>🔌 Connection issues</h2>
<p><strong>Error: Could not connect to API</strong> — Make sure your ERP server is running and the URL starts with <code>https://</code>. Test it by opening the URL in your browser.</p>
<p><strong>403 Forbidden</strong> — Your email may not be in the users-config on the server. Contact your ERP administrator.</p></div>
<div class="card"><h2>⚙️ Wizard & setup</h2>
<p>To rerun the wizard: <strong>Extensions → Smart ERP Connector → Run setup wizard…</strong></p>
<p>Your settings (API URL, key, email) are stored securely in your Google account and persist across all sheets.</p></div>
<div class="card"><h2>📊 Charts not showing</h2>
<p>Charts appear automatically when data has at least 2 columns (one text, one numeric). Use the <strong>Bar / Line / Pie</strong> toggle above any chart to switch types.</p></div>
<div class="card"><h2>🔄 Refreshing data</h2>
<p>Click the refresh button in the panel, or use <strong>Extensions → Smart ERP Connector → Refresh data</strong> to pull the latest data from your server.</p></div>
<p>Still stuck? <a href="/support">Contact support</a> or <a href="/report-issue">report an issue</a>.</p>
<footer><nav><a href="/support">Support</a><a href="/setup-guide">Setup Guide</a><a href="/privacy">Privacy</a></nav></footer>
</body></html>`);
});

app.get("/report-issue", (_req, res) => {
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Report an Issue — Smart ERP Connector</title>
<style>${LEGAL_CSS}
  input,textarea{width:100%;padding:10px 12px;border:1px solid #e2e8f0;border-radius:8px;font-size:14px;margin-bottom:12px;font-family:inherit;box-sizing:border-box}
  button{background:#6366f1;color:white;border:none;padding:10px 24px;border-radius:8px;font-size:14px;font-weight:700;cursor:pointer}
</style></head><body>
<h1>Report an Issue</h1>
<p>Found a bug or something not working? Let us know and we'll fix it fast.</p>
<p>Email your issue directly to: <a href="mailto:ashapersonal24@gmail.com?subject=Smart ERP Connector Issue">ashapersonal24@gmail.com</a></p>
<p>Please include:</p>
<ul>
  <li>What you were trying to do</li>
  <li>What happened instead</li>
  <li>Any error messages you saw</li>
  <li>Your Google Sheets version and browser</li>
</ul>
<p>We aim to respond within 1 business day.</p>
<footer><nav><a href="/support">Support</a><a href="/help">Help</a><a href="/privacy">Privacy</a></nav></footer>
</body></html>`);
});

/* ── Google OAuth2 callback ── */
app.get("/oauth2callback", (req, res) => {
  const { code, error, state } = req.query;
  if (error) {
    // User denied access — redirect to dashboard with message
    return res.redirect("/dashboard.html?oauth=denied");
  }
  if (code) {
    // Auth code received — for the Workspace add-on, the Apps Script
    // handles token exchange itself. This endpoint just confirms the
    // redirect URI is valid and sends the user back to the dashboard.
    return res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Authorisation Complete — Smart ERP Connector</title>
<style>
  body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#0f172a;color:#f1f5f9}
  .card{background:#1e293b;border-radius:16px;padding:48px 40px;max-width:480px;text-align:center;box-shadow:0 25px 50px rgba(0,0,0,.5)}
  .icon{font-size:56px;margin-bottom:16px}
  h1{font-size:24px;font-weight:800;color:#a5b4fc;margin:0 0 8px}
  p{color:#94a3b8;font-size:15px;margin:0 0 24px}
  a{display:inline-block;background:#6366f1;color:#fff;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:700;font-size:15px}
  a:hover{background:#4f46e5}
</style>
<script>setTimeout(()=>location.href='/dashboard.html',3000)</script>
</head><body>
<div class="card">
  <div class="icon">✅</div>
  <h1>Authorisation Complete</h1>
  <p>Smart ERP Connector has been granted the requested permissions.<br/>Redirecting you to the dashboard&hellip;</p>
  <a href="/dashboard.html">Go to Dashboard</a>
</div>
</body></html>`);
  }
  // No code or error — just redirect home
  res.redirect("/dashboard.html");
});

app.get("/admin-config", (_req, res) => {
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Admin Configuration — Smart ERP Connector</title>
<style>${LEGAL_CSS}</style></head><body>
<h1>Admin Configuration</h1>
<p>Smart ERP Connector is configured per-user through the in-sheet setup wizard. There is no separate admin portal — all settings are managed inside Google Sheets.</p>
<div class="card"><h2>For Google Workspace Admins</h2>
<p>You can deploy Smart ERP Connector to all users in your domain via the Google Workspace Admin Console:<br/>
<strong>Apps → Google Workspace Marketplace apps → Add app</strong> → search Smart ERP Connector → Install for all users.</p></div>
<div class="card"><h2>Server-side configuration</h2>
<p>The ERP API server is configured separately. Set the following environment variables on your server:</p>
<ul>
  <li><code>DATABASE_URL</code> — your database connection string</li>
  <li><code>API_KEY</code> — optional API key for authentication</li>
  <li><code>PORT</code> — server port (default 3000)</li>
</ul></div>
<footer><nav><a href="/support">Support</a><a href="/help">Help</a><a href="/privacy">Privacy</a></nav></footer>
</body></html>`);
});

const port = parseInt(process.env.PORT || "3000", 10);

function envTrim(key) {
  const v = process.env[key];
  if (v == null) {
    return undefined;
  }
  return String(v).trim();
}

function getDbConfig() {
  const requestTimeout = parseInt(process.env.DB_REQUEST_TIMEOUT_MS || "120000", 10);
  const connectTimeout = parseInt(process.env.DB_CONNECT_TIMEOUT_MS || "60000", 10);
  const encryptEnv = String(process.env.DB_ENCRYPT || "")
    .trim()
    .toLowerCase();
  const encrypt = encryptEnv === "1" || encryptEnv === "true" || encryptEnv === "yes";
  return {
    user: envTrim("DB_USER"),
    password: envTrim("DB_PASSWORD"),
    server: envTrim("DB_SERVER"),
    port: parseInt(envTrim("DB_PORT") || "1433", 10),
    database: envTrim("DB_NAME"),
    options: {
      encrypt,
      trustServerCertificate: true,
      /** Default was 15s — large views (e.g. VwAIBranch) often need longer */
      requestTimeout: Number.isFinite(requestTimeout) ? requestTimeout : 120000,
      connectTimeout: Number.isFinite(connectTimeout) ? connectTimeout : 60000,
    },
    pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
  };
}

/** Only allow schema.table names for dynamic SQL */
function sanitizeTableName(raw) {
  const s = String(raw || "").trim();
  if (!/^[a-zA-Z0-9_]+\.[a-zA-Z0-9_]+$/.test(s)) {
    return null;
  }
  return s;
}

/** Single SQL identifier (no dots) for schema/object names from URL params */
function sanitizeIdentifier(raw) {
  const s = String(raw || "").trim().replace(/^\[|\]$/g, "");
  if (!s || s.length > 128 || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(s)) {
    return null;
  }
  return s;
}

/**
 * Runs SELECT TOP (@limit) * FROM table [WHERE ...] with parameterized filters.
 * Query params: from, to (yyyy-mm-dd or dd.mm.yyyy), fy (e.g. FY26 → Apr–Mar India FY),
 * branch, status, department, category.
 * @throws {Error & { status?: number, code?: string }} on validation errors
 */
async function runFilteredDatasetQuery(pool, table, datasetKey, limit, query) {
  const dk = String(datasetKey || "").toLowerCase().trim();
  const entry = getDatasetEntry(dk);
  const envPrefix = (entry && entry.filterPrefix) || "DATASET";
  const prefix = entry && entry.filterPrefix;

  const cfg = getFilterColumns(dk);
  const dateCol = sanitizeColumnName(cfg.date);
  const branchCol = sanitizeColumnName(cfg.branch);
  const statusCol = sanitizeColumnName(cfg.status);
  const deptCol = sanitizeColumnName(cfg.department);
  const catCol = sanitizeColumnName(cfg.category);

  const { from, to, branch, branches, status, department, category } = parseDatasetFilters(query, dk);

  if ((from && !to) || (!from && to)) {
    const e = new Error("from_and_to_must_be_used_together");
    e.status = 400;
    e.code = "invalid_date_range";
    throw e;
  }
  if (from && to) {
    if (!isIsoDate(from) || !isIsoDate(to)) {
      const e = new Error("from_and_to_must_be_YMD_or_dd_mm_yyyy");
      e.status = 400;
      e.code = "invalid_date_format";
      throw e;
    }
    if (!dateCol) {
      const e = new Error(
        `Set ${envPrefix}_FILTER_DATE_COLUMN in server env (column must exist on this view)`
      );
      e.status = 400;
      e.code = "date_filter_not_configured";
      throw e;
    }
  }

  if (branch) {
    if (!branchCol) {
      const e = new Error("branch_filter_not_configured");
      e.status = 400;
      e.code = "branch_filter_not_configured";
      throw e;
    }
  }

  if (status) {
    if (!statusCol) {
      const e = new Error("status_filter_not_configured");
      e.status = 400;
      e.code = "status_filter_not_configured";
      throw e;
    }
  }

  if (department) {
    if (!deptCol) {
      const e = new Error("department_filter_not_configured");
      e.status = 400;
      e.code = "department_filter_not_configured";
      throw e;
    }
  }

  if (category) {
    if (!catCol) {
      const e = new Error("category_filter_not_configured");
      e.status = 400;
      e.code = "category_filter_not_configured";
      throw e;
    }
  }

  const request = pool.request();
  request.input("limit", sql.Int, limit);

  const whereParts = [];
  if (from && to && dateCol) {
    request.input("from", sql.VarChar(10), from);
    request.input("to", sql.VarChar(10), to);
    whereParts.push(
      `CAST([${dateCol}] AS DATE) BETWEEN CAST(@from AS DATE) AND CAST(@to AS DATE)`
    );
  }
  if (branches.length > 0 && branchCol) {
    const bMode = prefix ? getFilterMatchMode(prefix, "BRANCH") : "equal";
    if (bMode === "like" && branches.length === 1) {
      request.input("branchLike", sql.NVarChar(4000), buildLikePattern(branches[0]));
      whereParts.push(`CAST([${branchCol}] AS NVARCHAR(4000)) LIKE @branchLike ESCAPE '\\'`);
    } else if (branches.length === 1) {
      request.input("branch", sql.NVarChar(4000), branches[0]);
      whereParts.push(`CAST([${branchCol}] AS NVARCHAR(4000)) = @branch`);
    } else {
      const branchPlaceholders = branches.map((b, i) => {
        const key = `branch_${i}`;
        request.input(key, sql.NVarChar(4000), b);
        return `@${key}`;
      });
      whereParts.push(`CAST([${branchCol}] AS NVARCHAR(4000)) IN (${branchPlaceholders.join(", ")})`);
    }
  }
  if (status && statusCol) {
    request.input("status", sql.NVarChar(4000), status);
    whereParts.push(`CAST([${statusCol}] AS NVARCHAR(4000)) = @status`);
  }
  if (department && deptCol) {
    const dMode = prefix ? getFilterMatchMode(prefix, "DEPARTMENT") : "equal";
    if (dMode === "like") {
      request.input("deptLike", sql.NVarChar(4000), buildLikePattern(department));
      whereParts.push(
        `CAST([${deptCol}] AS NVARCHAR(4000)) LIKE @deptLike ESCAPE '\\'`
      );
    } else {
      request.input("department", sql.NVarChar(4000), department);
      whereParts.push(`CAST([${deptCol}] AS NVARCHAR(4000)) = @department`);
    }
  }
  if (category && catCol) {
    const cMode = prefix ? getFilterMatchMode(prefix, "CATEGORY") : "equal";
    if (cMode === "like") {
      request.input("catLike", sql.NVarChar(4000), buildLikePattern(category));
      whereParts.push(
        `CAST([${catCol}] AS NVARCHAR(4000)) LIKE @catLike ESCAPE '\\'`
      );
    } else {
      request.input("category", sql.NVarChar(4000), category);
      whereParts.push(`CAST([${catCol}] AS NVARCHAR(4000)) = @category`);
    }
  }

  let sqlText = `SELECT TOP (@limit) * FROM ${table}`;
  if (whereParts.length) {
    sqlText += ` WHERE ${whereParts.join(" AND ")}`;
  }

  return request.query(sqlText);
}

let poolPromise = null;
function getPool() {
  if (!poolPromise) {
    poolPromise = sql.connect(getDbConfig()).catch((err) => {
      poolPromise = null; // allow a fresh connect attempt after transient network / SQL down
      throw err;
    });
  }
  return poolPromise;
}

/** Buffers / binary columns break JSON for Sheets; stringify safely */
function rowsForJson(recordset) {
  return recordset.map((row) => {
    const out = {};
    for (const key of Object.keys(row)) {
      const val = row[key];
      if (Buffer.isBuffer(val)) {
        out[key] = val.toString("hex");
      } else if (val instanceof Uint8Array) {
        out[key] = Buffer.from(val).toString("hex");
      } else {
        out[key] = val;
      }
    }
    return out;
  });
}

function getDatasetHardCap() {
  const hardCapRaw = parseInt(process.env.DATASET_HARD_CAP || "20000", 10);
  return Number.isFinite(hardCapRaw) ? Math.max(hardCapRaw, 500) : 20000;
}

/** Upper bound for explicit numeric ?limit= (dashboard row dropdown goes up to 5,000). */
function getDatasetPageMax() {
  const hardCap = getDatasetHardCap();
  const raw = parseInt(process.env.DATASET_PAGE_MAX || "5000", 10);
  const n = Number.isFinite(raw) && raw >= 1 ? raw : 5000;
  return Math.min(n, hardCap);
}

function parseLimit(query) {
  const hardCap = getDatasetHardCap();
  const pageMax = getDatasetPageMax();

  const raw = query && query.limit != null ? String(query.limit).trim().toLowerCase() : "";
  if (!raw) {
    // Dashboard default: show up to 500 unless caller asks otherwise.
    return 500;
  }
  if (raw === "all") {
    // "All" means: up to a server-side hard cap, to avoid accidental overload.
    return hardCap;
  }

  const rawLimit = parseInt(raw, 10);
  return Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), pageMax) : 500;
}

/**
 * Whitelist: dataset keys come only from DATASET_REGISTRY (see datasets-registry.js).
 */
function resolveDatasetTable(datasetKey) {
  const e = getDatasetEntry(datasetKey);
  if (!e) {
    return null;
  }
  let full = e.defaultTable;
  if (e.envOverride && process.env[e.envOverride]) {
    full = process.env[e.envOverride];
  }
  return sanitizeTableName(full);
}

/**
 * UI + Apps Script: which filters exist per dataset (driven by env columns only).
 */
function buildConnectorConfig() {
  const hardCap = getDatasetHardCap();
  const pageMax = getDatasetPageMax();
  const datasets = [];
  for (const entry of DATASET_REGISTRY) {
    const table = resolveDatasetTable(entry.key);
    if (!table) {
      continue;
    }
    const cfg = getFilterColumns(entry.key);
    const dateCol = sanitizeColumnName(cfg.date);
    const branchCol = sanitizeColumnName(cfg.branch);
    const statusCol = sanitizeColumnName(cfg.status);
    const deptCol = sanitizeColumnName(cfg.department);
    const catCol = sanitizeColumnName(cfg.category);
    const p = entry.filterPrefix || "";
    const shortObject = table.includes(".") ? table.split(".").pop() : table;
    datasets.push({
      key: entry.key,
      label: entry.label,
      objectName: table,
      shortName: shortObject,
      filters: {
        date: { enabled: Boolean(dateCol), column: dateCol || null },
        financialYear: {
          enabled: Boolean(dateCol),
          hint: "Apr–Mar (India-style). Use fy=FY26 or set From/To instead.",
        },
        branch: {
          enabled: Boolean(branchCol),
          column: branchCol || null,
          match: p ? getFilterMatchMode(p, "BRANCH") : "equal",
        },
        status: { enabled: Boolean(statusCol), column: statusCol || null },
        department: {
          enabled: Boolean(deptCol),
          column: deptCol || null,
          match: p ? getFilterMatchMode(p, "DEPARTMENT") : "equal",
        },
        category: {
          enabled: Boolean(catCol),
          column: catCol || null,
          match: p ? getFilterMatchMode(p, "CATEGORY") : "equal",
        },
      },
    });
  }
  return {
    maxLimit: pageMax,
    hardCap,
    defaultLimit: 500,
    allowAll: true,
    datasetCount: datasets.length,
    dateInputHint: "dd.mm.yyyy, dd-mm-yyyy, or yyyy-mm-dd",
    datasets,
  };
}

/* ─────────────────────────────────────────────────────────────
   AUTH ENDPOINTS  (no RBAC middleware — these are public)
   ───────────────────────────────────────────────────────────── */

/**
 * POST /api/auth/login
 * Body: { email: string, password: string }
 * Returns: { token, email, role, name, features, firstRun }
 *
 * firstRun=true means the user logged in via ADMIN_DEFAULT_PASSWORD
 * (no hash stored yet). The dashboard should prompt for a password change.
 */
app.post("/api/auth/login", (req, res) => {
  if (!rbac.rbacEnabled()) {
    return res.status(403).json({
      error: "rbac_disabled",
      message: "Set RBAC_ENABLED=1 on the server to use dashboard login.",
    });
  }
  const email    = String(req.body?.email    || "").trim().toLowerCase();
  const password = String(req.body?.password || "").trim();
  if (!email || !password) {
    return res.status(400).json({ error: "missing_fields", message: "email and password are required." });
  }
  const cfg = rbac.getUsersConfig();
  const userEntry = (cfg?.users || []).find(
    (u) => String(u.email || "").trim().toLowerCase() === email
  );
  if (!userEntry) {
    return res.status(401).json({ error: "unknown_user", message: "Invalid email or password." });
  }
  const { ok, firstRun } = auth.checkUserPassword(password, userEntry);
  if (!ok) {
    return res.status(401).json({ error: "wrong_password", message: "Invalid email or password." });
  }
  const roleDef = cfg.roles?.[userEntry.role];
  const features = roleDef?.features || [];
  const datasets  = roleDef?.datasets || "*";
  const token = auth.generateToken({
    email:    userEntry.email,
    role:     userEntry.role,
    name:     userEntry.name || userEntry.email,
    features,
    datasets,
  });
  res.json({
    token,
    email:    userEntry.email,
    role:     userEntry.role,
    name:     userEntry.name || userEntry.email,
    features,
    firstRun: !!firstRun,
  });
});

/**
 * POST /api/auth/google
 * Body: { credential: <google_id_token from GIS> }
 * Verifies the Google ID token, checks the email against users-config, returns a JWT session.
 * This lets users log in with "Sign in with Google" — no password required.
 */
app.post("/api/auth/google", async (req, res) => {
  if (!rbac.rbacEnabled()) {
    return res.status(403).json({
      error: "rbac_disabled",
      message: "Set RBAC_ENABLED=1 on the server to use dashboard login.",
    });
  }
  const credential = String(req.body?.credential || "").trim();
  if (!credential) {
    return res.status(400).json({ error: "missing_credential", message: "Google credential token is required." });
  }

  let tokenInfo;
  try {
    // Verify id_token using Google's public endpoint (no extra library needed)
    const verifyRes = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
    );
    tokenInfo = await verifyRes.json();
    if (!verifyRes.ok || !tokenInfo.email) {
      return res.status(401).json({ error: "invalid_google_token", message: "Could not verify Google identity." });
    }
  } catch (err) {
    console.error("[auth/google] verification failed:", err);
    return res.status(502).json({ error: "google_verify_failed", message: "Could not reach Google to verify login." });
  }

  const email = String(tokenInfo.email || "").trim().toLowerCase();
  const cfg = rbac.getUsersConfig();
  const userEntry = (cfg?.users || []).find(
    (u) => String(u.email || "").trim().toLowerCase() === email
  );

  if (!userEntry) {
    return res.status(401).json({
      error: "unknown_user",
      message: "This Google account (" + email + ") is not registered. Ask your admin to add you.",
    });
  }

  const roleDef  = cfg.roles?.[userEntry.role];
  const features = roleDef?.features || [];
  const datasets = roleDef?.datasets || "*";
  const name     = userEntry.name || tokenInfo.name || tokenInfo.email;

  const token = auth.generateToken({ email: userEntry.email, role: userEntry.role, name, features, datasets });

  res.json({ token, email: userEntry.email, role: userEntry.role, name, features, firstRun: false });
});

/**
 * POST /api/auth/change-password
 * Requires valid Bearer JWT.
 * Body: { currentPassword: string, newPassword: string }
 */
app.post("/api/auth/change-password", rbac.rbacMiddleware, async (req, res) => {
  const email       = req.rbac?.email;
  const currentPwd  = String(req.body?.currentPassword || "").trim();
  const newPwd      = String(req.body?.newPassword      || "").trim();
  if (!email) {
    return res.status(401).json({
      error: "unauthorized",
      message: "Send Authorization: Bearer <token> from a logged-in session.",
    });
  }
  if (!currentPwd || !newPwd) {
    return res.status(400).json({ error: "missing_fields", message: "currentPassword and newPassword are required." });
  }
  if (newPwd.length < 8) {
    return res.status(400).json({ error: "weak_password", message: "New password must be at least 8 characters." });
  }
  const cfg = rbac.getUsersConfig();
  const userEntry = (cfg?.users || []).find(
    (u) => String(u.email || "").trim().toLowerCase() === email.toLowerCase()
  );
  if (!userEntry) {
    return res.status(404).json({ error: "user_not_found" });
  }
  const { ok } = auth.checkUserPassword(currentPwd, userEntry);
  if (!ok) {
    return res.status(401).json({ error: "wrong_current_password", message: "Current password is incorrect." });
  }
  try {
    await rbac.setUserPasswordHash(email, auth.hashPassword(newPwd));
    res.json({ ok: true, message: "Password changed successfully." });
  } catch (err) {
    res.status(500).json({ error: "change_failed", message: String(err.message) });
  }
});

/**
 * POST /api/admin/users/:email/set-password
 * Admin-only: reset any user's password.
 */
app.post("/api/admin/users/:email/set-password", rbac.requireAdminApi, async (req, res) => {
  const targetEmail = decodeURIComponent(req.params.email || "").trim();
  const newPwd      = String(req.body?.newPassword || "").trim();
  if (!targetEmail || !newPwd) {
    return res.status(400).json({ error: "missing_fields" });
  }
  if (newPwd.length < 8) {
    return res.status(400).json({ error: "weak_password", message: "Password must be at least 8 characters." });
  }
  try {
    await rbac.setUserPasswordHash(targetEmail, auth.hashPassword(newPwd));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: "failed", message: String(err.message) });
  }
});

/** No SQL Server query — may list mirror snapshot keys from PostgreSQL when mirror read is enabled */
app.get("/api/connector-config", async (req, res) => {
  try {
    const base = buildConnectorConfig();
    if (req.rbac) {
      base.datasets = rbac.filterDatasets(base.datasets, req.rbac);
      base.userRole = {
        email: req.rbac.email,
        role: req.rbac.roleKey,
        features: req.rbac.features,
      };
    }
    base.mirror = {
      readEnabled: Boolean(isMirrorReadEnabled() && getMirrorUrl()),
      fallbackToLive: mirrorFallbackToLive(),
      snapshots: [],
    };
    if (base.mirror.readEnabled) {
      try {
        base.mirror.snapshots = await listMirrorSnapshotMeta();
      } catch (err) {
        console.warn("[connector-config] mirror list failed:", err.message);
        base.mirror.snapshots = [];
        base.mirror.mirrorListError = String(err.message);
      }
    }
    res.json(base);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "config_failed", message: String(err.message) });
  }
});

app.get("/api/health", async (req, res) => {
  const out = { ok: true, db: true, mirror: null };
  try {
    const pool = await getPool();
    await pool.request().query("SELECT 1 AS ok");
  } catch (err) {
    console.error(err);
    out.ok = false;
    out.db = false;
    out.error = "db_unavailable";
    res.status(500).json(out);
    return;
  }
  if (isMirrorReadEnabled() && getMirrorUrl()) {
    try {
      const snaps = await listMirrorSnapshotMeta();
      out.mirror = { ok: true, snapshotCount: snaps.length };
    } catch (err) {
      out.mirror = { ok: false, error: String(err.message) };
    }
  }
  res.json(out);
});

/* ─────────────────────────────────────────────────────────────
   GOOGLE DRIVE EXPORT (SERVICE ACCOUNT) — OPTIONAL
   Requires env:
   - GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON  (full JSON string)
   - GOOGLE_DRIVE_FOLDER_ID             (optional default folder)
   ───────────────────────────────────────────────────────────── */

function getDriveServiceAccountJson() {
  const raw = String(process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON || "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    console.warn("[drive] invalid GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON:", e.message);
    return null;
  }
}

function getDriveAuth() {
  const sa = getDriveServiceAccountJson();
  if (!sa?.client_email || !sa?.private_key) return null;
  return new google.auth.JWT({
    email: sa.client_email,
    key: sa.private_key,
    scopes: ["https://www.googleapis.com/auth/drive.file"],
  });
}

async function driveUploadBuffer({ buffer, filename, mimeType, folderId }) {
  const auth = getDriveAuth();
  if (!auth) {
    const e = new Error("drive_not_configured");
    e.status = 503;
    e.code = "drive_not_configured";
    throw e;
  }
  const drive = google.drive({ version: "v3", auth });
  const parents = [];
  const p = String(folderId || process.env.GOOGLE_DRIVE_FOLDER_ID || "").trim();
  if (p) parents.push(p);

  const created = await drive.files.create({
    requestBody: {
      name: filename,
      parents: parents.length ? parents : undefined,
    },
    media: { mimeType, body: Buffer.from(buffer) },
    fields: "id,name,webViewLink",
  });
  return created.data;
}

function rowsToCsvBuffer(rows) {
  const arr = Array.isArray(rows) ? rows : [];
  if (!arr.length) return Buffer.from("", "utf8");
  const headers = Object.keys(arr[0]);
  const esc = (v) => {
    const s = String(v ?? "");
    const q = s.replace(/"/g, '""');
    return /[",\n]/.test(q) ? `"${q}"` : q;
  };
  const lines = [headers.join(","), ...arr.map((r) => headers.map((h) => esc(r[h])).join(","))];
  return Buffer.from(lines.join("\n"), "utf8");
}

app.post("/api/drive/export-dataset", rbac.requireFeature("data"), async (req, res) => {
  const dk = String(req.body?.datasetKey || "").toLowerCase().trim();
  const limitRaw = req.body?.limit;
  const limit = parseLimit({ limit: limitRaw == null ? "500" : String(limitRaw) });
  const folderId = String(req.body?.folderId || "").trim() || undefined;
  const format = String(req.body?.format || "csv").toLowerCase().trim();

  if (!dk) return res.status(400).json({ error: "missing_datasetKey" });
  if (req.rbac && !rbac.assertDatasetAllowed(req.rbac, dk)) {
    return res.status(403).json({ error: "dataset_denied", message: `You do not have access to dataset: ${dk}` });
  }
  if (format !== "csv") {
    return res.status(400).json({ error: "unsupported_format", message: "Only csv is supported for server export right now." });
  }

  const table = resolveDatasetTable(dk);
  if (!table) {
    return res.status(400).json({ error: "unknown_dataset", allowed: DATASET_KEYS });
  }

  try {
    const pool = await getPool();
    const result = await runFilteredDatasetQuery(pool, table, dk, limit, req.body?.filters || {});
    const rows = rowsForJson(result.recordset);
    const buf = rowsToCsvBuffer(rows);
    const filename = `${dk}_${new Date().toISOString().slice(0, 10)}.csv`;
    const uploaded = await driveUploadBuffer({ buffer: buf, filename, mimeType: "text/csv", folderId });
    res.json({ ok: true, file: uploaded, rowCount: rows.length, limit });
  } catch (err) {
    const status = err.status || 500;
    res.status(status).json({ error: err.code || "drive_export_failed", message: String(err.message || err) });
  }
});

/**
 * POST /api/drive/upload-raw
 * Browser sends already-built file data (base64) → server uploads to Drive via service account.
 * Body: { filename, mimeType, dataBase64, folderId? }
 * This means users NEVER need a Google OAuth Client ID — the service account does the upload.
 */
app.post("/api/drive/upload-raw", rbac.requireFeature("data"), async (req, res) => {
  const filename   = String(req.body?.filename   || "export.csv").trim();
  const mimeType   = String(req.body?.mimeType   || "text/csv").trim();
  const dataBase64 = String(req.body?.dataBase64 || "").trim();
  const folderId   = String(req.body?.folderId   || "").trim() || undefined;

  if (!dataBase64) return res.status(400).json({ error: "missing_data", message: "dataBase64 is required." });

  let buffer;
  try {
    buffer = Buffer.from(dataBase64, "base64");
  } catch (e) {
    return res.status(400).json({ error: "invalid_base64", message: "Could not decode dataBase64." });
  }

  try {
    const uploaded = await driveUploadBuffer({ buffer, filename, mimeType, folderId });
    res.json({ ok: true, file: uploaded });
  } catch (err) {
    const status = err.status || 500;
    const isDriveNotConfigured = err.code === "drive_not_configured";
    res.status(status).json({
      error: err.code || "drive_upload_failed",
      message: isDriveNotConfigured
        ? "Google Drive not configured on server. Set GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON on Render."
        : String(err.message || err),
    });
  }
});

/** GET /api/drive/status — lets the dashboard check if Drive is configured server-side */
app.get("/api/drive/status", rbac.requireFeature("data"), (_req, res) => {
  const configured = !!getDriveAuth();
  res.json({ configured, folderConfigured: !!(process.env.GOOGLE_DRIVE_FOLDER_ID || "").trim() });
});

/** Snapshot inventory (same auth as other /api routes) */
app.get("/api/mirror-status", rbac.requireFeature("data"), async (req, res) => {
  if (!isMirrorReadEnabled() || !getMirrorUrl()) {
    res.status(403).json({
      error: "mirror_read_disabled",
      message: "Set MIRROR_READ_ENABLED=1 and MIRROR_DATABASE_URL",
    });
    return;
  }
  try {
    const snapshots = await listMirrorSnapshotMeta();
    res.json({ snapshots });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "mirror_status_failed", message: String(err.message) });
  }
});

/**
 * GET /api/dataset/:name
 * Names map to views/tables via env whitelist only (see resolveDatasetTable).
 */
app.get("/api/dataset/:name", rbac.requireFeature("data"), async (req, res) => {
  const limit = parseLimit(req.query);
  const dk = String(req.params.name || "").toLowerCase().trim();
  if (req.rbac && !rbac.assertDatasetAllowed(req.rbac, dk)) {
    res.status(403).json({
      error: "dataset_denied",
      message: `You do not have access to dataset: ${dk}`,
    });
    return;
  }
  const table = resolveDatasetTable(dk);
  if (!table) {
    res.status(400).json({
      error: "unknown_dataset",
      hint: "GET /api/connector-config lists valid keys",
      allowed: DATASET_KEYS,
    });
    return;
  }

  const source = String(req.query.source || "").toLowerCase().trim();
  if (source === "mirror") {
    if (!isMirrorReadEnabled() || !getMirrorUrl()) {
      res.status(403).json({
        error: "mirror_read_disabled",
        message: "Set MIRROR_READ_ENABLED=1 and a valid MIRROR_DATABASE_URL on the server",
      });
      return;
    }
    try {
      const snap = await loadMirrorSnapshotRows(dk);
      if (snap == null) {
        if (mirrorFallbackToLive()) {
          /* fall through to SQL Server */
        } else {
          res.status(503).json({
            error: "mirror_unavailable",
            message: "Could not connect to PostgreSQL mirror",
          });
          return;
        }
      } else {
        const filtered = filterMirrorRows(snap.rows, dk, limit, req.query);
        if (filtered.error) {
          res.status(filtered.error.status).json({
            error: filtered.error.code,
            message: filtered.error.message,
          });
          return;
        }
        res.setHeader("X-ERP-Data-Source", "mirror");
        res.json(rowsForJson(filtered.rows));
        return;
      }
    } catch (err) {
      console.error("[mirror-read]", err);
      if (!mirrorFallbackToLive()) {
        res.status(500).json({
          error: "mirror_read_failed",
          message: String(err.message),
        });
        return;
      }
    }
  }

  try {
    const pool = await getPool();
    const result = await runFilteredDatasetQuery(pool, table, dk, limit, req.query);
    res.setHeader("X-ERP-Data-Source", "live");
    res.json(rowsForJson(result.recordset));
  } catch (err) {
    if (err.status === 400) {
      res.status(400).json({
        error: err.code || "bad_request",
        message: err.message,
      });
      return;
    }
    console.error(err);
    res.status(500).json({ error: "query_failed", message: String(err.message) });
  }
});

/**
 * Legacy route — same dataset as /api/dataset/sales (sales view by default).
 */
app.get("/api/sales", rbac.requireFeature("data"), async (req, res) => {
  if (req.rbac && !rbac.assertDatasetAllowed(req.rbac, "sales")) {
    res.status(403).json({
      error: "dataset_denied",
      message: "You do not have access to dataset: sales",
    });
    return;
  }
  const limit = parseLimit(req.query);
  const table = sanitizeTableName(
    process.env.SALES_VIEW || process.env.SALES_TABLE || "dbo.VwAISalesData"
  );
  if (!table) {
    res.status(500).json({ error: "Invalid SALES_VIEW / SALES_TABLE in .env" });
    return;
  }

  try {
    const pool = await getPool();
    const result = await runFilteredDatasetQuery(pool, table, "sales", limit, req.query);
    res.json(rowsForJson(result.recordset));
  } catch (err) {
    if (err.status === 400) {
      res.status(400).json({
        error: err.code || "bad_request",
        message: err.message,
      });
      return;
    }
    console.error(err);
    res.status(500).json({ error: "query_failed", message: String(err.message) });
  }
});

/**
 * POST /api/query/ai
 * Body: { "question": "natural language..." }
 * Returns: { sql, rowCount, data } — SELECT only, validated; requires OPENAI_API_KEY.
 */
app.post("/api/query/ai", rbac.requireFeature("ai"), async (req, res) => {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || !String(apiKey).trim()) {
    res.status(503).json({
      error: "openai_not_configured",
      message: "Set OPENAI_API_KEY on the server",
    });
    return;
  }

  const question = String(req.body?.question ?? "").trim();
  if (!question) {
    res.status(400).json({ error: "missing_question", message: "Send JSON { question: \"...\" }" });
    return;
  }
  if (question.length > 4000) {
    res.status(400).json({ error: "question_too_long", max: 4000 });
    return;
  }

  const model = process.env.OPENAI_MODEL || "gpt-4o-mini";

  let pool;
  try {
    pool = await getPool();
  } catch (err) {
    console.error("[ai-query] database unavailable:", err);
    res.status(503).json({
      error: "db_unavailable",
      message: String(err.message || err),
    });
    return;
  }

  const schemaContext = await ensureAiSchemaContext(pool);

  const guidedQuestion = `${question}${buildIntentGuidance(question)}`;

  let sqlText;
  try {
    sqlText = await nlToSelectSql({
      apiKey: String(apiKey).trim(),
      model,
      question: guidedQuestion,
      schemaCatalog: schemaContext,
    });
  } catch (err) {
    if (err.status === 400) {
      res.status(400).json({
        error: err.code || "bad_request",
        message: err.message,
      });
      return;
    }
    if (err.code === "openai_quota_exceeded") {
      res.status(429).json({
        error: "openai_quota_exceeded",
        message: err.message,
        billingUrl: "https://platform.openai.com/account/billing",
        usageUrl: "https://platform.openai.com/usage",
      });
      return;
    }
    if (err.code === "openai_auth_failed") {
      res.status(503).json({
        error: "openai_auth_failed",
        message: err.message,
      });
      return;
    }
    if (err.code === "openai_api_error") {
      console.error("[ai-query] OpenAI API error:", err);
      res.status(502).json({
        error: "openai_api_error",
        message: String(err.message || err),
      });
      return;
    }
    console.error("[ai-query] generation failed:", err);
    res.status(500).json({
      error: "ai_generation_failed",
      message: String(err.message || err),
    });
    return;
  }

  try {
    const result = await pool.request().query(sqlText);
    const data = rowsForJson(result.recordset);
    res.json({
      sql: sqlText,
      rowCount: data.length,
      data,
    });
  } catch (err) {
    console.error("[ai-query] execution failed:", err);
    res.status(500).json({
      error: "query_failed",
      message: String(err.message),
      sql: sqlText,
    });
  }
});

/* ─────────────────────────────────────────────────────────────
   DYNAMIC SCHEMA ENDPOINTS  (explorer + adaptive AI)
   ───────────────────────────────────────────────────────────── */

/**
 * GET /api/schema/objects
 * Returns ALL tables and views visible in INFORMATION_SCHEMA.
 * The sidebar uses this to populate the Explorer tab without any whitelist.
 */
app.get("/api/schema/objects", rbac.requireFeature("explorer"), async (req, res) => {
  try {
    const pool = await getPool();
    const result = await pool.request().query(`
      SELECT
        TABLE_SCHEMA  AS [schema],
        TABLE_NAME    AS [name],
        TABLE_TYPE    AS [type]
      FROM INFORMATION_SCHEMA.TABLES
      ORDER BY TABLE_TYPE DESC, TABLE_SCHEMA, TABLE_NAME
    `);
    const all = rowsForJson(result.recordset);
    res.json({
      tables: all.filter((o) => o.type === "BASE TABLE"),
      views:  all.filter((o) => o.type === "VIEW"),
      total:  all.length,
    });
  } catch (err) {
    console.error("[schema/objects]", err);
    res.status(500).json({ error: "schema_failed", message: String(err.message) });
  }
});

/**
 * GET /api/schema/columns/:schemaName/:objectName
 * Returns INFORMATION_SCHEMA.COLUMNS for one table or view.
 * Sidebar uses this when user clicks a DB object in the Explorer.
 */
app.get("/api/schema/columns/:schemaName/:objectName", rbac.requireFeature("explorer"), async (req, res) => {
  const schemaName = sanitizeIdentifier(req.params.schemaName);
  const objectName = sanitizeIdentifier(req.params.objectName);
  if (!schemaName || !objectName) {
    return res.status(400).json({ error: "invalid_name", message: "Invalid schema or object name" });
  }
  try {
    const pool = await getPool();
    const result = await pool
      .request()
      .input("sch", sql.NVarChar(128), schemaName)
      .input("obj", sql.NVarChar(128), objectName)
      .query(`
        SELECT
          COLUMN_NAME        AS column_name,
          DATA_TYPE          AS data_type,
          IS_NULLABLE        AS is_nullable,
          CHARACTER_MAXIMUM_LENGTH AS max_length,
          NUMERIC_PRECISION  AS numeric_precision,
          NUMERIC_SCALE      AS numeric_scale,
          ORDINAL_POSITION   AS ordinal_position
        FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = @sch AND TABLE_NAME = @obj
        ORDER BY ORDINAL_POSITION
      `);
    res.json(rowsForJson(result.recordset));
  } catch (err) {
    console.error("[schema/columns]", err);
    res.status(500).json({ error: "columns_failed", message: String(err.message) });
  }
});

/**
 * GET /api/schema/preview/:schemaName/:objectName?limit=10
 * Returns up to 50 live rows from any table or view.
 * Sidebar uses this for "Load preview" quick action in Explorer.
 */
app.get("/api/schema/preview/:schemaName/:objectName", rbac.requireFeature("explorer"), async (req, res) => {
  const schemaName = sanitizeIdentifier(req.params.schemaName);
  const objectName = sanitizeIdentifier(req.params.objectName);
  if (!schemaName || !objectName) {
    return res.status(400).json({ error: "invalid_name" });
  }
  const limit = Math.min(Math.max(parseInt(req.query.limit || "10", 10), 1), 50);
  try {
    const pool = await getPool();
    const request = pool.request();
    request.input("lim", sql.Int, limit);
    const result = await request.query(
      `SELECT TOP (@lim) * FROM [${schemaName}].[${objectName}]`
    );
    res.setHeader("X-ERP-Data-Source", "live");
    res.json(rowsForJson(result.recordset));
  } catch (err) {
    console.error("[schema/preview]", err);
    res.status(500).json({ error: "preview_failed", message: String(err.message) });
  }
});

/**
 * POST /api/query/adaptive
 * Body: { question: string, tableHint?: "schema.ObjectName" }
 *
 * Prepends live column lists for: optional Explorer tableHint; and for
 * purchase/vendor/supplier-style questions, dbo.VW_MB_POWERBI_PUR_REPORT,
 * VW_MB_POWERBI_SUPPLIER_PUR_REPORT, VwAISupplier (so SQL uses real purchase columns, not sales-line guesses).
 */
app.post("/api/query/adaptive", rbac.requireFeature("ai"), async (req, res) => {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || !String(apiKey).trim()) {
    return res.status(503).json({
      error: "openai_not_configured",
      message: "Set OPENAI_API_KEY on the server",
    });
  }

  const question = String(req.body?.question ?? "").trim();
  if (!question) {
    return res.status(400).json({ error: "missing_question", message: 'Send JSON { question: "..." }' });
  }
  if (question.length > 4000) {
    return res.status(400).json({ error: "question_too_long", max: 4000 });
  }

  const tableHint = String(req.body?.tableHint ?? "").trim(); // e.g. "dbo.VwAISalesData"
  const model = process.env.OPENAI_MODEL || "gpt-4o-mini";

  let pool;
  try {
    pool = await getPool();
  } catch (err) {
    return res.status(503).json({ error: "db_unavailable", message: String(err.message) });
  }

  // ── Classify intent before SQL generation ──────────────────────────────────
  const queryIntent = classifyQueryIntent(question);

  // Cached schema + Explorer table hint + keyword-based purchase/vendor view columns
  let schemaContext = await ensureAiSchemaContext(pool);
  schemaContext = await augmentSchemaWithFocusedTables(pool, schemaContext, question, tableHint);

  // Append intent-specific output contract guidance to the prompt
  function buildIntentContractGuidance(intent) {
    if (!intent || intent.type === "generic") return "";
    const lines = ["\n\n[OUTPUT CONTRACT — follow exactly or the result will be rejected]"];
    if (intent.type === "trend") {
      lines.push(
        "- This is a TREND query. Your SELECT MUST include:",
        "  1. A date/time label column (e.g. SaleDate, SaleMonth, FORMAT(InvoiceDt,'MMM yyyy') AS SaleMonth).",
        "  2. At least one numeric metric column (e.g. SUM(SaleNetAmount) AS TotalSales).",
        "  3. An ORDER BY on the date column (ascending).",
        "  Do NOT return only totals without a time axis."
      );
    } else if (intent.type === "ranking") {
      lines.push(
        "- This is a RANKING query. Your SELECT MUST include:",
        "  1. A readable label column (product name, customer name, branch name — NOT just an ID).",
        "  2. A numeric metric column (SUM of amount/revenue/value — NOT quantity unless asked).",
        "  3. ORDER BY the metric DESC.",
        "  Use TOP (N) clause. Always join master tables for readable names."
      );
    } else if (intent.type === "aov") {
      lines.push(
        "- This is an AVERAGE ORDER VALUE query. Your SELECT MUST include:",
        "  1. A readable label column (BranchName, CategoryName, or 'Overall' — NOT an ID).",
        "  2. An AVG column named AvgOrderValue computed as AVG of per-invoice totals.",
        "  Algorithm: inner subquery sums SaleNetAmount per (InvoiceId, <branch key col>) from dbo.VwAISalesData,",
        "  then JOIN dbo.VwAIBranch on the shared branch key column (look it up in FOCUSED TABLE — never guess).",
        "  Outer query: AVG(OrderTotal) AS AvgOrderValue, GROUP BY b.BranchName ORDER BY AvgOrderValue DESC.",
        "  ❌ Do NOT use AVG(SaleNetAmount) directly — averages line items, not orders.",
        "  ❌ Do NOT skip the inner subquery.",
        "  ❌ NEVER use a column name not present in the FOCUSED TABLE block for that table."
      );
    } else if (intent.type === "distribution") {
      lines.push(
        "- This is a DISTRIBUTION/BREAKDOWN query. Your SELECT MUST include:",
        "  1. A readable dimension label column (branch name, category, department — NOT just ID).",
        "  2. A numeric metric column (SUM of amount/revenue).",
        "  3. ORDER BY the metric DESC.",
        "  Join master tables as needed for readable names."
      );
    } else if (intent.type === "kpi") {
      lines.push(
        "- This is a KPI/AGGREGATE query. Return one or more named aggregate columns.",
        "  e.g. SELECT SUM(SaleNetAmount) AS TotalSales, COUNT(DISTINCT InvoiceNo) AS TotalInvoices FROM ..."
      );
    } else if (intent.type === "multi_metric") {
      lines.push(
        "- This is a MULTI-METRIC query spanning multiple domains (e.g. purchase + sales).",
        "  Use UNION ALL to return one row per metric. Pick the alias based on what each metric represents:",
        "  For ORDER COUNTS: SELECT 'Purchase Orders' AS Metric, COUNT(*) AS OrderCount FROM dbo.VW_MB_POWERBI_PUR_REPORT",
        "  UNION ALL SELECT 'Sales Orders' AS Metric, COUNT(DISTINCT InvoiceNo) AS OrderCount FROM dbo.VW_MB_POWERBI_SLSXNS_REPORT",
        "  For AMOUNTS/VALUES: use TotalAmount as the alias. For QTY: use TotalQty.",
        "  Rules: each UNION branch must have identical column names (Metric, <descriptive alias>).",
        "  Use the most relevant purchase/sales view from the schema.",
        "  Do NOT try to put both metrics in separate columns of a single SELECT — use UNION ALL only."
      );
    }
    return lines.join("\n");
  }

  const guidedQuestion = `${question}${buildIntentGuidance(question)}${buildIntentContractGuidance(queryIntent)}`;

  let sqlText;
  try {
    sqlText = await nlToSelectSql({
      apiKey: String(apiKey).trim(),
      model,
      question: guidedQuestion,
      schemaCatalog: schemaContext,
    });
  } catch (err) {
    if (err.status === 400) {
      return res.status(400).json({ error: err.code || "bad_request", message: err.message });
    }
    if (err.code === "openai_quota_exceeded") {
      return res.status(429).json({
        error: "openai_quota_exceeded",
        message: err.message,
        billingUrl: "https://platform.openai.com/account/billing",
      });
    }
    if (err.code === "openai_auth_failed") {
      return res.status(503).json({ error: "openai_auth_failed", message: err.message });
    }
    console.error("[adaptive]", err);
    return res.status(500).json({ error: "ai_generation_failed", message: String(err.message) });
  }

  // Helper: errors the AI can fix if given feedback
  function isRetryableSqlError(msg) {
    return /invalid column name|operand type clash|conversion failed|is incompatible with|cannot convert|ambiguous column name/i.test(String(msg));
  }

  /**
   * Lightweight semantic guard: detect SQL/question mismatch before execution.
   * Returns issues that should trigger SQL regeneration.
   */
  function semanticSqlIssues(questionText, sqlAttempt) {
    const q = String(questionText || "").toLowerCase();
    const s = String(sqlAttempt || "").toLowerCase();
    const out = [];
    const has = (re) => re.test(q);
    const sqlHas = (re) => re.test(s);

    const asksTopProduct = has(/\b(top|highest|best)\b/) && has(/\b(product|products|item|items|sku|article)\b/) && has(/\b(sales|revenue|amount|value)\b/);
    if (asksTopProduct) {
      const hasReadableName = sqlHas(/\b(productname|description|articleshortname|itemcode|item_name|stockname)\b/);
      if (!hasReadableName) {
        out.push("Top product question should return readable product name, not only ItemId.");
      }
    }

    const asksVendorByAmount = has(/\b(vendor|supplier)\b/) && has(/\b(purchase)\b/) && has(/\b(amount|value|cost|net)\b/);
    if (asksVendorByAmount) {
      const usesQtyOnly = sqlHas(/sum\s*\(\s*purqty\s*\)/) && !sqlHas(/\b(amount|value|cost|net|amt)\b/);
      if (usesQtyOnly) {
        out.push("Vendor purchase amount question is using quantity instead of amount/value column.");
      }
      const usesInventedPriceCol = sqlHas(/purchaseprice|unitcost|costperunit|purchaseunitprice/);
      if (usesInventedPriceCol) {
        out.push("Column 'PurchasePrice' or 'UnitCost' does not exist. Use PurNetAmount (PUR_REPORT/SUPPLIER_PUR_REPORT) or PurCostValue (PURXNS_REPORT) — no JOIN to VwAISupplier needed, SupplierName is already in those views.");
      }
    }

    const asksSellThrough = has(/\b(sell.?through|sellthrough)\b/);
    if (asksSellThrough) {
      const joinsOnArticle = sqlHas(/join.*pur.*on.*articleno|join.*sls.*on.*articleno/);
      if (joinsOnArticle) {
        out.push("Sell-through rate should pre-aggregate each table to category/branch level in a subquery before joining — never join SLS and PUR views on ArticleNo directly (too many rows, causes timeout). Use: FROM (SELECT Category, SUM(NetSlsQty) ... GROUP BY Category) s JOIN (SELECT Category, SUM(PurQty) ... GROUP BY Category) p ON s.Category = p.Category");
      }
    }

    const asksStockAge = has(/\b(stock age|stock.?aging|age of stock|days? in stock|days? old)\b/);
    if (asksStockAge) {
      const usesAIStockData = sqlHas(/vwaistockdata|vw_ai_stock/);
      if (usesAIStockData) {
        out.push("VwAIStockData has no date column and cannot compute stock age. Use VW_MB_POWERBI_STOCK_REPORT or VW_MB_POWERBI_CBS_WITH_GIT which have PurInvoiceDt for DATEDIFF age calculation.");
      }
    }

    const asksAov = has(/\b(average order value|aov)\b/);
    if (asksAov) {
      if (!sqlHas(/\bavg\s*\(/) || !sqlHas(/\binvoiceid\b/)) {

        out.push("Average order value should average invoice-level totals (InvoiceId-based).");
      }
    }

    const asksZeroSalesBranch = has(/\b(branch|branches)\b/) && has(/\b(zero sales|no sales|without sales)\b/);
    if (asksZeroSalesBranch) {
      const hasAntiJoinPattern = sqlHas(/\bleft join\b|\bnot exists\b|\bhaving\s+count\s*\(/);
      if (!hasAntiJoinPattern) {
        out.push("Zero-sales branches should use branch master with LEFT JOIN/NOT EXISTS anti-join pattern.");
      }
    }

    const asksDateScoped = has(/\b(today|yesterday|last\s*\d+\s*days?|last\s*7|last\s*30|last\s*90|this\s*week|this\s*month|last\s*month|this\s*year|last\s*year|this\s*quarter)\b/);
    if (asksDateScoped) {
      // Accept date predicates in WHERE *or* JOIN ON clauses (both are valid T-SQL).
      const hasDateFunction = sqlHas(/\b(getdate\s*\(|dateadd\s*\(|year\s*\(\s*getdate|month\s*\(\s*getdate|datepart\s*\()/);
      const hasDateColumn = /invoicedt|invoicedate|purchasedt|purchasedate|docdt|docdate|transdt|saledt|entrydt|xnmemodate|xndt|cashmemodt|purinvoicedt|salesmonth|createddt|modifieddt|year\s*\(|month\s*\(|\bdate\b|\bdt\b/.test(s);
      if (!hasDateFunction) {
        out.push(
          "Date-scoped question must use SQL Server date functions: DATEADD(day,-N,CAST(GETDATE() AS DATE)). " +
          "Do NOT subtract integers from dates with '-'. Put the date filter in WHERE or JOIN ON clause."
        );
      } else if (!hasDateColumn) {
        out.push(
          "Date-scoped question should filter on a date column (e.g. InvoiceDt, PurchaseDt, DocDt). " +
          "Check the FOCUSED TABLE columns list and use the correct date column name."
        );
      }
    }

    return out;
  }

  // Run SQL; on retryable errors, regenerate SQL (up to 3 executions: initial + 2 retries)
  async function runWithAutoRetry(firstSql) {
    function buildSqlErrorHint(msg) {
      const m = String(msg || "");
      const hints = [];

      // ── Generic: extract the bad column name and forbid it explicitly ──────
      const badColMatch = m.match(/invalid column name '(\w+)'/i);
      if (badColMatch) {
        const badCol = badColMatch[1];
        hints.push(
          `- Column '${badCol}' does NOT EXIST in any table currently in the query.`,
          `- NEVER use '${badCol}' in the rewritten SQL — not in SELECT, WHERE, JOIN ON, GROUP BY, or ORDER BY.`,
          `- Open the FOCUSED TABLE block in the schema and find the nearest equivalent column name for what you need.`,
          `- Common mistakes: BranchId→BranchAlias (purchase views) | DepartmentShortName→InvDepartmentName (item views) | NetAmount→SaleNetAmount or NetSlsNetAmount | CustomerName→CustomerFirstName+CustomerLastName`
        );
      }

      // ── Specific overrides (more targeted advice) ────────────────────────
      if (/invalid column name 'BranchId'/i.test(m)) {
        hints.push(
          "- 'BranchId' does NOT exist in the view being queried.",
          "- For dbo.VwAISalesData: look at the FOCUSED TABLE column list — the branch key may be named BranchCode, BranchAlias, StoreId, or something else entirely.",
          "- For purchase views (VW_MB_POWERBI_PUR_REPORT etc.): the branch column is BranchAlias, not BranchId.",
          "- NEVER guess a branch column name — use ONLY what appears in the FOCUSED TABLE block."
        );
      }
      if (/invalid column name 'BranchAlias'/i.test(m)) {
        hints.push(
          "- BranchAlias is not in the current focused view. Use BranchId or BranchName from the focused schema, or join dbo.VwAIBranch only if it appears in the schema context."
        );
      }
      if (/invalid column name 'DepartmentShortName'/i.test(m)) {
        hints.push(
          "- DepartmentShortName is not present here. Use InvDepartmentName (item views) or omit the department filter."
        );
      }
      if (/invalid column name 'SupplierName'/i.test(m)) {
        hints.push(
          "- Check the FOCUSED TABLE schema for the exact supplier name column (may be PartyName, SupplierAlias, or SupplierName only in certain views)."
        );
      }
      if (/multi-part identifier/i.test(m) && /could not be bound/i.test(m)) {
        hints.push(
          "- Multi-part identifier error: you used alias.column but that alias is not declared in FROM/JOIN.",
          "- Only use table aliases that are explicitly defined in the FROM or JOIN clauses."
        );
      }
      return hints.length ? (`\n${hints.join("\n")}\n`) : "";
    }

    let sqlAttempt = firstSql;
    let lastMsg = "";
    const MAX_ATTEMPTS = 4;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const semanticIssues = semanticSqlIssues(question, sqlAttempt);
      if (semanticIssues.length) {
        lastMsg = `[semantic_mismatch] ${semanticIssues.join(" | ")}`;
        if (attempt >= MAX_ATTEMPTS - 1) {
          const combined = new Error(
            `[SQL rejected by semantic guard after ${MAX_ATTEMPTS} attempt(s)] ${lastMsg}\n(First SQL: ${String(firstSql).slice(0, 200)}…)`
          );
          combined.originalSql = firstSql;
          combined.retrySql = sqlAttempt;
          throw combined;
        }
        console.warn("[adaptive] semantic mismatch – auto-retry", attempt + 1, lastMsg.slice(0, 220));
        const retryQuestion =
          `[PREVIOUS SQL REJECTED — REASON]: ${lastMsg}\n\n` +
          `Fix the issue above and regenerate ONE SELECT statement only. Rules:\n` +
          `- Use ONLY column names from the FOCUSED TABLE block in the schema. Never invent columns.\n` +
          `- For date filters: always use DATEADD(day,-N,CAST(GETDATE() AS DATE)). NEVER subtract integers from dates with "-".\n` +
          `- Date filter may appear in WHERE or in a JOIN ON clause — both are valid.\n` +
          `- "Today": InvoiceDt >= CAST(GETDATE() AS DATE) AND InvoiceDt < DATEADD(day,1,CAST(GETDATE() AS DATE))\n` +
          `- "Yesterday": InvoiceDt >= DATEADD(day,-1,CAST(GETDATE() AS DATE)) AND InvoiceDt < CAST(GETDATE() AS DATE)\n` +
          `- "Last 7 days": InvoiceDt >= DATEADD(day,-7,CAST(GETDATE() AS DATE))\n` +
          `- "This month": YEAR(InvoiceDt)=YEAR(GETDATE()) AND MONTH(InvoiceDt)=MONTH(GETDATE())\n` +
          `- Replace InvoiceDt with the actual date column from the focused schema.\n` +
          `Original question: ${guidedQuestion}`;
        try {
          sqlAttempt = await nlToSelectSql({
            apiKey: String(apiKey).trim(),
            model,
            question: retryQuestion,
            schemaCatalog: schemaContext,
          });
          continue;
        } catch (genErr) {
          const combined = new Error(`${lastMsg}\n(Regeneration failed: ${String(genErr.message || genErr)})`);
          combined.originalSql = firstSql;
          throw combined;
        }
      }
      try {
        const r = await pool.request().query(sqlAttempt);
        return {
          sql: sqlAttempt,
          recordset: r.recordset,
          retried: attempt > 0,
          originalSql: attempt > 0 ? firstSql : undefined,
        };
      } catch (err) {
        lastMsg = String(err.message || err);
        const retryable = isRetryableSqlError(lastMsg);
        if (!retryable) {
          const e = attempt > 0
            ? Object.assign(
                new Error(`[SQL failed after ${attempt + 1} attempt(s)] ${lastMsg}`),
                { originalSql: firstSql, retrySql: sqlAttempt }
              )
            : err;
          throw e;
        }
        if (attempt >= MAX_ATTEMPTS - 1) {
          const combined = new Error(
            `[SQL failed after ${MAX_ATTEMPTS} attempt(s)] ${lastMsg}\n(First SQL: ${String(firstSql).slice(0, 200)}…)`
          );
          combined.originalSql = firstSql;
          combined.retrySql = sqlAttempt;
          throw combined;
        }
        console.warn("[adaptive] SQL error – auto-retry", attempt + 1, lastMsg.slice(0, 180));
        const retryQuestion =
          `[SQL EXECUTION FAILED — ERROR]: ${lastMsg.slice(0, 450)}\n\n` +
          `Fix the error above and regenerate ONE SELECT only. Follow ALL these rules:\n` +
          `- Use ONLY column names from the FOCUSED TABLE block in the schema. Check exact spelling.\n` +
          `- NEVER invent columns: not NetAmount, not InvCategoryName, not ProductName unless listed.\n` +
          `- Invalid column name error → find the correct column name in the FOCUSED TABLE block.\n` +
          `- Operand type clash → you used date arithmetic with "-" or "+". Fix: use DATEADD(day,-N,CAST(GETDATE() AS DATE)).\n` +
          `- Ambiguous column name → qualify every column with its table alias (e.g. s.InvoiceDt, b.BranchId).\n` +
          `- For dates: "today" → DateCol >= CAST(GETDATE() AS DATE) AND DateCol < DATEADD(day,1,CAST(GETDATE() AS DATE))\n` +
          `- For dates: "last 7 days" → DateCol >= DATEADD(day,-7,CAST(GETDATE() AS DATE))\n` +
          `- For dates: "this month" → YEAR(DateCol)=YEAR(GETDATE()) AND MONTH(DateCol)=MONTH(GETDATE())\n` +
          `Original question: ${guidedQuestion}`;
        try {
          sqlAttempt = await nlToSelectSql({
            apiKey: String(apiKey).trim(),
            model,
            question: retryQuestion,
            schemaCatalog: schemaContext,
          });
        } catch (genErr) {
          const combined = new Error(`${lastMsg}\n(Regeneration failed: ${String(genErr.message || genErr)})`);
          combined.originalSql = firstSql;
          throw combined;
        }
      }
    }
    throw new Error(lastMsg || "query failed");
  }

  try {
    let { sql: finalSql, recordset, retried, originalSql } = await runWithAutoRetry(sqlText);
    let data = rowsForJson(recordset);

    // ── Post-query contract validation ──────────────────────────────────────
    let contractResult = validateResultContract(queryIntent, data);
    let contractRetried = false;

    if (!contractResult.passed && data.length > 0) {
      // One auto-regeneration pass with the contract issues appended
      console.warn("[adaptive] contract fail – auto-retry with contract guidance:", contractResult.issues);
      const contractRetryQ =
        `[CONTRACT VALIDATION FAILED]\nIssues: ${contractResult.issues.join(" | ")}\n\n` +
        `Fix the issues above and regenerate ONE SELECT statement. ` +
        `The output contract for intent "${queryIntent.type}" is:\n` +
        `${queryIntent.description}\n\n` +
        `Original question: ${guidedQuestion}`;
      try {
        const retrySql = await nlToSelectSql({
          apiKey: String(apiKey).trim(),
          model,
          question: contractRetryQ,
          schemaCatalog: schemaContext,
        });
        const retryResult = await pool.request().query(retrySql);
        const retryData = rowsForJson(retryResult.recordset);
        const retryContract = validateResultContract(queryIntent, retryData);
        if (retryContract.passed || retryData.length > 0) {
          finalSql = retrySql;
          data = retryData;
          contractResult = retryContract;
          contractRetried = true;
          console.log("[adaptive] contract retry succeeded for intent:", queryIntent.type);
        }
      } catch (retryErr) {
        console.warn("[adaptive] contract retry failed:", retryErr.message);
        // Keep original data -- contract warnings will surface to UI
      }
    }

    // Column semantic tags
    const colTags = tagColumns(data);

    // Plain-English summary
    let summary = null;
    if (adaptiveSummaryEnabled()) {
      try {
        summary = await summarizeAdaptiveResult({
          apiKey: String(apiKey).trim(),
          model,
          question,
          sqlText: finalSql,
          rowCount: data.length,
          sampleRows: data,
        });
      } catch (sumErr) {
        console.warn("[adaptive] plain-English summary skipped:", sumErr.message);
      }
    }

    res.json({
      sql: finalSql,
      rowCount: data.length,
      data,
      tableHint: tableHint || null,
      summary,
      intentType: queryIntent.type,
      intentDescription: queryIntent.description,
      chartPolicy: queryIntent.chartPolicy,
      dataSource: "full_aggregate",
      contractPassed: contractResult.passed,
      contractIssues: contractResult.issues,
      contractWarnings: contractResult.warnings,
      columnTags: colTags,
      ...(retried || contractRetried ? { retried: true, contractRetried, originalSql } : {}),
    });
  } catch (err) {
    console.error("[adaptive] execution failed:", err);
    // SQL / validation errors are a 400 (bad request), not a server fault (500)
    const isSqlError =
      err.code === "invalid_sql" ||
      /invalid column|operand type|incorrect syntax|ambiguous column|multi-part identifier|cannot bind|does not exist/i.test(String(err.message || "")) ||
      String(err.message || "").startsWith("[SQL failed") ||
      String(err.message || "").startsWith("[SQL rejected");
    res.status(isSqlError ? 400 : 500).json({
      error: "query_failed",
      message: String(err.message),
      sql: err.retrySql || sqlText,
      ...(err.originalSql ? { originalSql: err.originalSql } : {}),
    });
  }
});

/* ─────────────────────────────────────────────────────────────
   AGENTIC AI QUERY — schema-discovery mode
   OpenAI uses function-calling to explore INFORMATION_SCHEMA,
   verify column names, and self-correct on SQL errors.
   More accurate than /adaptive for unknown schema questions.
   ───────────────────────────────────────────────────────────── */
app.post("/api/query/agentic", rbac.requireFeature("ai"), async (req, res) => {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || !String(apiKey).trim()) {
    return res.status(503).json({
      error: "openai_not_configured",
      message: "Set OPENAI_API_KEY on the server",
    });
  }

  const question = String(req.body?.question ?? "").trim();
  if (!question) {
    return res.status(400).json({ error: "missing_question", message: 'Send JSON { question: "..." }' });
  }
  if (question.length > 4000) {
    return res.status(400).json({ error: "question_too_long", max: 4000 });
  }

  const model = process.env.OPENAI_MODEL || "gpt-4o-mini";

  let pool;
  try {
    pool = await getPool();
  } catch (err) {
    return res.status(503).json({ error: "db_unavailable", message: String(err.message) });
  }

  try {
    // Build date context (same as adaptive route)
    const dateContext = buildDateContext();
    const fromDate = req.body?.fromDate != null ? String(req.body.fromDate).trim() : "";
    const toDate = req.body?.toDate != null ? String(req.body.toDate).trim() : "";
    const tableHint = req.body?.tableHint != null ? String(req.body.tableHint).trim() : "";
    const userDateRange = {};
    if (fromDate) userDateRange.from = fromDate;
    if (toDate) userDateRange.to = toDate;

    const result = await runAgenticQuery({
      apiKey: String(apiKey).trim(),
      model,
      question,
      pool,
      dateContext,
      userDateRange,
      tableHint: tableHint || undefined,
    });

    const colTags = tagColumns(result.data);

    const agenticIntent = classifyQueryIntent(question);
    res.json({
      answer: result.answer,
      sql: result.sql,
      rowCount: result.rowCount,
      data: result.data,
      columnTags: colTags,
      turnsUsed: result.turnsUsed,
      toolCalls: result.toolCalls.map((t) => ({ tool: t.tool, args: t.args })),
      mode: "agentic",
      intentType: agenticIntent.type,
      chartPolicy: agenticIntent.chartPolicy,
      contractPassed: true,
    });
  } catch (err) {
    console.error("[agentic] failed:", err);
    const isSqlErr =
      err.code === "invalid_sql" ||
      /invalid column|operand type|incorrect syntax|ambiguous column/i.test(String(err.message || ""));
    res.status(isSqlErr ? 400 : 500).json({
      error: "agentic_query_failed",
      message: String(err.message),
      mode: "agentic",
    });
  }
});

/* ─────────────────────────────────────────────────────────────
   LANGCHAIN / LANGGRAPH QUERY
   7-node LangGraph workflow:
   discover_views → get_schema → generate_sql → check_sql (SQL pre-validator)
     → execute_sql → error_recovery (×2) → generate_answer
   ───────────────────────────────────────────────────────────── */
app.post("/api/query/langchain", rbac.requireFeature("ai"), async (req, res) => {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || !String(apiKey).trim()) {
    return res.status(503).json({ error: "openai_not_configured", message: "Set OPENAI_API_KEY on the server" });
  }

  const question = String(req.body?.question ?? "").trim();
  if (!question) return res.status(400).json({ error: "missing_question" });
  if (question.length > 4000) return res.status(400).json({ error: "question_too_long" });

  let pool;
  try {
    pool = await getPool();
  } catch (err) {
    return res.status(503).json({ error: "db_unavailable", message: String(err.message) });
  }

  try {
    const dateContext  = buildDateContext();
    const fromDate     = req.body?.fromDate  ? String(req.body.fromDate).trim()  : "";
    const toDate       = req.body?.toDate    ? String(req.body.toDate).trim()    : "";
    const tableHint    = req.body?.tableHint ? String(req.body.tableHint).trim() : "";
    const userDateRange = {};
    if (fromDate) userDateRange.from = fromDate;
    if (toDate)   userDateRange.to   = toDate;

    const result = await runLangChainQuery({
      apiKey: String(apiKey).trim(),
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      question,
      pool,
      dateContext,
      userDateRange,
      tableHint: tableHint || undefined,
    });

    const colTags = tagColumns(result.data);
    const langchainIntent = classifyQueryIntent(question);

    res.json({
      answer:         result.answer,
      summary:        result.answer,
      sql:            result.sql,
      rowCount:       result.rowCount,
      data:           result.data,
      columnTags:     colTags,
      nodeLog:        result.nodeLog,
      retryCount:     result.retryCount,
      confidence:     result.confidence     || "high",
      confidenceNote: result.confidenceNote || "",
      mode:           "langchain",
      intentType:     langchainIntent.type,
      chartPolicy:    langchainIntent.chartPolicy,
      contractPassed: true,
    });
  } catch (err) {
    console.error("[langchain] failed:", err);
    res.status(500).json({
      error:   "langchain_query_failed",
      message: String(err.message),
      mode:    "langchain",
    });
  }
});

/* ─────────────────────────────────────────────────────────────
   ADMIN — RBAC user list (requires admin feature + RBAC_ENABLED)
   ───────────────────────────────────────────────────────────── */

app.get("/api/admin/users", rbac.requireAdminApi, (req, res) => {
  try {
    const cfg = rbac.loadUsersConfigFresh();
    res.json({
      roles: cfg.roles || {},
      users: cfg.users || [],
    });
  } catch (err) {
    res.status(500).json({ error: "admin_read_failed", message: String(err.message) });
  }
});

app.post("/api/admin/users", rbac.requireAdminApi, async (req, res) => {
  if (!rbac.usesPostgresForUsers()) {
    const persist = String(process.env.RBAC_PERSIST || "1").trim().toLowerCase();
    if (persist === "0" || persist === "false") {
      res.status(403).json({
        error: "persist_disabled",
        message:
          "RBAC_PERSIST=0: the API will not write users-config.json. Edit the file on the server instead.",
      });
      return;
    }
  }
  const users = req.body && req.body.users;
  if (!Array.isArray(users)) {
    res.status(400).json({
      error: "invalid_body",
      message: 'Send JSON: { "users": [ { "email": "user@domain.com", "role": "viewer" } ] }',
    });
    return;
  }
  try {
    const savedCount = await rbac.validateAndReplaceUsers(users);
    res.json({ ok: true, savedCount });
  } catch (err) {
    res.status(400).json({ error: "validation_failed", message: String(err.message) });
  }
});

/* ─────────────────────────────────────────────────────────────
   GLOBAL JSON ERROR HANDLER
   Ensures Express never sends HTML error pages to API clients.
   ───────────────────────────────────────────────────────────── */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = typeof err.status === "number" ? err.status : (typeof err.statusCode === "number" ? err.statusCode : 500);
  console.error("[express] unhandled error on", req.method, req.path, "→", err.message || err);
  if (res.headersSent) return;
  res.status(status).json({
    error: err.code || "internal_error",
    message: String(err.message || "An unexpected error occurred"),
    path: req.path,
  });
});

/* ─────────────────────────────────────────────────────────────
   END DYNAMIC SCHEMA ENDPOINTS
   ───────────────────────────────────────────────────────────── */

try {
  process.stdin.resume();
} catch (_) {
  /* ignore */
}

process.on("beforeExit", (code) => {
  console.error(
    "[erp-api] beforeExit code=%s — event loop is empty; server should not exit here.",
    code
  );
});

/** Child process MCP HTTP+SSE (dashboard agentic ↔ tools). Disabled with ERP_MCP_SPAWN_CHILD=0. */
let erpMcpHttpChild = null;

function tcpPeerListening(host, port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch (_) {
        //
      }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

/**
 * Spawn embedded MCP HTTP only if MCP_PORT is not already accepting TCP
 * (avoids EADDRINUSE when you already run `npm run mcp:erp-http`).
 */
async function maybeSpawnErpMcpHttpProcess() {
  if (
    process.env.ERP_MCP_SPAWN_CHILD !== undefined &&
    /^0|false|no$/i.test(String(process.env.ERP_MCP_SPAWN_CHILD).trim())
  ) {
    console.log("[mcp:http] Spawn skipped — ERP_MCP_SPAWN_CHILD is off (start MCP manually if needed)");
    return;
  }

  const mcpHost = envTrim("MCP_HTTP_HOST") || "127.0.0.1";
  const mcpPort = parseInt(String(process.env.MCP_PORT || "3001"), 10) || 3001;

  const busy = await tcpPeerListening(mcpHost, mcpPort, 750);
  if (busy) {
    console.log(`[mcp:http] ${mcpHost}:${mcpPort} already in use — skipping embedded MCP spawn`);
    return;
  }

  const script = path.join(rootDir, "mcp", "erp-database-server.js");
  erpMcpHttpChild = spawn(process.execPath, [script, "--http"], {
    cwd: rootDir,
    env: { ...process.env },
    stdio: "inherit",
  });
  erpMcpHttpChild.on("error", (err) => {
    console.error("[mcp:http] MCP server spawn error:", err.message);
  });
}

function killErpMcpChild() {
  if (!erpMcpHttpChild || erpMcpHttpChild.killed) return;
  try {
    erpMcpHttpChild.kill("SIGTERM");
  } catch (_) {
    //
  }
  erpMcpHttpChild = null;
}

process.once("SIGINT", killErpMcpChild);
process.once("SIGTERM", killErpMcpChild);
process.once("exit", killErpMcpChild);

const server = http.createServer(app);

server.on("error", (err) => {
  console.error("[erp-api] HTTP server error:", err);
  process.exit(1);
});

(async function startServer() {
  try {
    await rbac.initStorage();
  } catch (err) {
    console.error("[erp-api] RBAC storage init failed:", err);
    process.exit(1);
  }

  await maybeSpawnErpMcpHttpProcess();
  try {
    await initMCPClient();
  } catch (err) {
    console.error("[mcp:http] MCP Client failed to connect:", err.message || err);
    console.warn("[mcp:http] Agentic queries will use in-process tools until MCP HTTP is reachable");
  }

  server.listen(port, "0.0.0.0", () => {
    server.ref();
    console.log(`ERP API listening on http://0.0.0.0:${port} (pid ${process.pid})`);
    console.log(
      "Leave this window open. Health: http://127.0.0.1:%s/api/health  Dashboard: http://127.0.0.1:%s/dashboard.html",
      port,
      port
    );

    if (rbac.rbacEnabled()) {
      try {
        const cfg = rbac.loadUsersConfigFresh();
        const n = (cfg.users || []).length;
        const where = rbac.usesPostgresForUsers() ? "PostgreSQL" : "users-config.json";
        console.log(`[rbac] ON — ${n} user(s) in ${where} (emails must match X-User-Email for Sheets)`);
      } catch (e) {
        console.warn("[rbac] user list read failed:", e.message);
      }
    } else {
      console.log("[rbac] off — set RBAC_ENABLED=1 to require X-User-Email");
    }
  });
})();
