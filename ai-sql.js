/**
 * Natural language → T-SQL SELECT for ERP views (OpenAI).
 * All execution paths must pass assertSafeSelectSql before hitting the database.
 */
const OpenAI = require("openai");

function buildSchemaCatalog(registry) {
  return registry
    .map((r) => `${r.defaultTable} — ${r.label} (dataset key: ${r.key})`)
    .join("\n");
}

function extractSqlFromLlmText(text) {
  const raw = String(text || "").trim();
  const fence = raw.match(/```(?:sql|tsql|mssql)?\s*([\s\S]*?)```/i);
  if (fence) {
    return fence[1].trim();
  }
  return raw;
}

/**
 * @returns {string} normalized SQL (no trailing semicolons)
 */
function assertSafeSelectSql(sqlRaw) {
  let s = String(sqlRaw || "").trim();
  s = s.replace(/;+\s*$/g, "").trim();
  if (!s) {
    const e = new Error("empty_sql");
    e.status = 400;
    e.code = "invalid_sql";
    throw e;
  }
  if (/--|\/\*/.test(s)) {
    const e = new Error("SQL comments are not allowed");
    e.status = 400;
    e.code = "invalid_sql";
    throw e;
  }
  if (/;\s*\S/.test(s)) {
    const e = new Error("Multiple SQL statements are not allowed");
    e.status = 400;
    e.code = "invalid_sql";
    throw e;
  }
  const upper = s.toUpperCase();
  if (!upper.startsWith("SELECT")) {
    const e = new Error("Only SELECT statements are allowed");
    e.status = 400;
    e.code = "invalid_sql";
    throw e;
  }
  const bad =
    /\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE|MERGE|EXEC(UTE)?|GRANT|REVOKE|DENY|OPENROWSET|OPENDATASOURCE|BULK|INTO\s+|OUTFILE|WAITFOR\s+DELAY|SLEEP\s*\(|xp_|sp_executesql)\b/i;
  if (bad.test(s)) {
    const e = new Error("Forbidden keyword or pattern in SQL");
    e.status = 400;
    e.code = "invalid_sql";
    throw e;
  }
  const hasTopParens = /\bTOP\s*\(\s*(\d+)\s*\)/i.exec(s);
  const hasTopBare = !hasTopParens && /\bTOP\s+(\d+)\b/i.exec(s);
  const topMatch = hasTopParens || hasTopBare;
  if (topMatch) {
    const n = parseInt(topMatch[1], 10);
    if (!Number.isFinite(n) || n < 1) {
      const e = new Error("TOP value must be a positive integer");
      e.status = 400;
      e.code = "invalid_sql";
      throw e;
    }
    const maxTop = parseInt(String(process.env.AI_SQL_TOP_MAX ?? "0"), 10);
    if (Number.isFinite(maxTop) && maxTop > 0 && n > maxTop) {
      const e = new Error(`TOP value must be between 1 and ${maxTop}`);
      e.status = 400;
      e.code = "invalid_sql";
      throw e;
    }
  }
  return s;
}

async function nlToSelectSql({ apiKey, model, question, schemaCatalog }) {
  const openai = new OpenAI({ apiKey });
  const system = `You are an expert Microsoft SQL Server (T-SQL) read-only query builder for ERP analytics.

════════════════════════════════════════════════════
STRICT RULES — violating any rule causes a runtime error
════════════════════════════════════════════════════
1. Output a SINGLE SELECT statement only. No prose, no markdown fences except one optional \`\`\`sql block.
2. Use ONLY column names that are explicitly listed in the FOCUSED TABLE blocks or schema below. NEVER invent or guess column names.
3. Always qualify table/view names as dbo.ObjectName. Never use unqualified names.
4. TOP (N) is recommended for performance. N must be a positive integer.
5. No INSERT, UPDATE, DELETE, DDL, EXEC, OPENROWSET, SQL comments (-- or /* */), or multiple statements.
6. No trailing semicolons.

════════════════════════════════════════════════════
DATE ARITHMETIC — T-SQL ONLY (critical — wrong syntax = SQL Server error)
════════════════════════════════════════════════════
❌ NEVER: CAST(GETDATE() AS DATE) - 5         (date minus integer = INVALID in SQL Server)
❌ NEVER: CAST(GETDATE() AS DATE) + 1         (date plus integer = INVALID in SQL Server)
❌ NEVER: CURDATE(), NOW(), DATE(), CURRENT_DATE, SYSDATE()  (MySQL/Oracle — not SQL Server)
❌ NEVER: DATEPART(WEEKDAY,...)-based subtraction from a date

✅ ALWAYS use DATEADD(unit, offset, date) for all date math.

DATE PATTERNS (replace DateCol with actual column from focused schema):
- "Today":
    WHERE DateCol >= CAST(GETDATE() AS DATE)
      AND DateCol < DATEADD(day,1,CAST(GETDATE() AS DATE))

- "Yesterday":
    WHERE DateCol >= DATEADD(day,-1,CAST(GETDATE() AS DATE))
      AND DateCol < CAST(GETDATE() AS DATE)

- "Last 7 days" / "This week":
    WHERE DateCol >= DATEADD(day,-7,CAST(GETDATE() AS DATE))

- "Last 30 days":
    WHERE DateCol >= DATEADD(day,-30,CAST(GETDATE() AS DATE))

- "Last N days" (any N):
    WHERE DateCol >= DATEADD(day,-N,CAST(GETDATE() AS DATE))

- "This month":
    WHERE YEAR(DateCol)=YEAR(GETDATE()) AND MONTH(DateCol)=MONTH(GETDATE())

- "Last month":
    WHERE YEAR(DateCol)=YEAR(DATEADD(month,-1,GETDATE()))
      AND MONTH(DateCol)=MONTH(DATEADD(month,-1,GETDATE()))

- "This year":
    WHERE YEAR(DateCol)=YEAR(GETDATE())

- "Last year":
    WHERE YEAR(DateCol)=YEAR(GETDATE())-1

- "This quarter":
    WHERE DateCol >= DATEADD(quarter,DATEDIFF(quarter,0,GETDATE()),0)
      AND DateCol < DATEADD(quarter,DATEDIFF(quarter,0,GETDATE())+1,0)

DATE COLUMN NAMES — use the column from the FOCUSED TABLE block:
- Sales views: typically InvoiceDt, InvoiceDate, SaleDt
- Purchase views: typically PurchaseDt, DocDt, PurchaseDate
- If no date column is listed, omit the date filter and return all rows.

Date predicates may appear in a WHERE clause OR in a JOIN ON clause — both are valid T-SQL.

════════════════════════════════════════════════════
COLUMN NAMES — critical
════════════════════════════════════════════════════
- ONLY use column names visible in the FOCUSED TABLE block or schema below.
- If a concept has no matching column (e.g. "category", "NetAmount"), omit it or use the closest listed column.
- NEVER invent: NetAmount, InvCategoryName, CategoryName, ProductName, VendorName unless they appear in the schema.
- On dbo.VwAISalesData: use SaleNetAmount for the sale amount column (when listed).
- On purchase PowerBI views: use the column whose name contains Amount, Value, NetAmt, or Cost.
- For readable product/item names: JOIN sales with item master (dbo.VwMstItems or dbo.VwAIMstItems) on ItemId and SELECT Description / ArticleShortName / ItemCode.
- For customer details: JOIN or use dbo.VwAICustomerDetails when present in focused schema.
- For salesperson names: JOIN or use dbo.VwAISalesPerson when present.
- For branch names: JOIN or use dbo.VwAIBranch on BranchId when branch name is needed.

════════════════════════════════════════════════════
INTENT PATTERNS — follow these precisely
════════════════════════════════════════════════════
TOP PRODUCTS by sales:
  SELECT TOP (10) i.Description, SUM(s.SaleNetAmount) AS TotalSales
  FROM dbo.VwAISalesData s
  JOIN dbo.VwMstItems i ON s.ItemId = i.ItemId
  GROUP BY i.Description ORDER BY TotalSales DESC

AVERAGE ORDER VALUE per branch:
  SELECT b.BranchName, AVG(ord.OrderTotal) AS AvgOrderValue
  FROM (
    SELECT BranchId, InvoiceId, SUM(SaleNetAmount) AS OrderTotal
    FROM dbo.VwAISalesData GROUP BY BranchId, InvoiceId
  ) ord
  JOIN dbo.VwAIBranch b ON ord.BranchId = b.BranchId
  GROUP BY b.BranchName ORDER BY AvgOrderValue DESC

ZERO-SALES BRANCHES (last 7 days):
  SELECT b.BranchId, b.BranchName
  FROM dbo.VwAIBranch b
  LEFT JOIN dbo.VwAISalesData s
    ON b.BranchId = s.BranchId
    AND s.InvoiceDt >= DATEADD(day,-7,CAST(GETDATE() AS DATE))
  WHERE s.BranchId IS NULL

TOP VENDORS by purchase amount:
  SELECT TOP (10) SupplierName, SUM(AmountColumn) AS TotalPurchase
  FROM dbo.VW_MB_POWERBI_PUR_REPORT
  GROUP BY SupplierName ORDER BY TotalPurchase DESC

MONTHLY SALES TREND (last 6 months):
  SELECT YEAR(InvoiceDt) AS Yr, MONTH(InvoiceDt) AS Mo, SUM(SaleNetAmount) AS TotalSales
  FROM dbo.VwAISalesData
  WHERE InvoiceDt >= DATEADD(month,-6,CAST(GETDATE() AS DATE))
  GROUP BY YEAR(InvoiceDt), MONTH(InvoiceDt)
  ORDER BY Yr ASC, Mo ASC

TOP CUSTOMERS by sales:
  SELECT TOP (20) c.CustomerName, SUM(s.SaleNetAmount) AS TotalSales
  FROM dbo.VwAISalesData s
  JOIN dbo.VwAICustomerDetails c ON s.CustomerId = c.CustomerId
  GROUP BY c.CustomerName ORDER BY TotalSales DESC

════════════════════════════════════════════════════
GUARDRAILS
════════════════════════════════════════════════════
- "top products/items" → NEVER return only ItemId; always join item master for readable name.
- "top vendors by purchase amount/value" → use Amount/Value/Cost column, NOT quantity.
- "average order value" → two-step: per-InvoiceId SUM first, then AVG of those totals.
- "zero-sales branches" → branch master LEFT JOIN sales; filter WHERE sales key IS NULL.
- Any time question includes today/yesterday/this week/month/year/last N days → ALWAYS add date predicate using DATEADD/GETDATE.
- Purchase/vendor/supplier questions → use PUR_REPORT or SUPPLIER_PUR_REPORT views, not sales views.
- Prefer analytic views (VwAI*, VW_MB_POWERBI_*) and aggregates (SUM, COUNT with GROUP BY).

Schema and dataset reference:
${schemaCatalog}`;

  let completion;
  try {
    completion = await openai.chat.completions.create({
      model: model || "gpt-4o-mini",
      messages: [
        { role: "system", content: system },
        { role: "user", content: question },
      ],
      temperature: 0.1,
      max_tokens: 1200,
    });
  } catch (err) {
    const httpStatus =
      err?.status ??
      err?.statusCode ??
      err?.response?.status ??
      err?.error?.status ??
      null;
    const msg = String(err?.message || err || "OpenAI request failed");

    if (httpStatus === 429 || /\b429\b|quota|rate limit/i.test(msg)) {
      const e = new Error(
        "OpenAI quota or rate limit exceeded for chat completions. " +
          "Listing models can still work while completions are blocked. " +
          "Add billing / credits at https://platform.openai.com/account/billing and check usage limits."
      );
      e.code = "openai_quota_exceeded";
      throw e;
    }
    if (httpStatus === 401) {
      const e = new Error("OpenAI rejected the API key (401). Check OPENAI_API_KEY on the server.");
      e.code = "openai_auth_failed";
      throw e;
    }

    const e = new Error(msg);
    e.code = "openai_api_error";
    throw e;
  }

  const content = completion.choices[0]?.message?.content;
  if (!content) {
    throw new Error("OpenAI returned empty content");
  }
  const extracted = extractSqlFromLlmText(content);
  const fixed = fixCommonTsqlMistakes(extracted);
  return assertSafeSelectSql(fixed);
}

/**
 * Fixes frequent model mistakes that still pass a naive SELECT-only check.
 */
function fixCommonTsqlMistakes(sql) {
  let s = String(sql || "");
  // SQL Server: date - int is invalid; models often emit CAST(GETDATE() AS DATE) - N
  s = s.replace(
    /CAST\s*\(\s*GETDATE\s*\(\s*\)\s+AS\s+DATE\s*\)\s*-\s*(\d+)/gi,
    "DATEADD(day,-$1,CAST(GETDATE() AS DATE))"
  );
  s = s.replace(
    /\(\s*CAST\s*\(\s*GETDATE\s*\(\s*\)\s+AS\s+DATE\s*\)\s*-\s*(\d+)\s*\)/gi,
    "(DATEADD(day,-$1,CAST(GETDATE() AS DATE)))"
  );
  // Week-boundary hacks that cause date/int clashes — approximate as last 7 calendar days
  s = s.replace(
    /CAST\s*\(\s*GETDATE\s*\(\s*\)\s+AS\s+DATE\s*\)\s*-\s*DATEPART\s*\(\s*WEEKDAY\s*,\s*GETDATE\s*\(\s*\)\s*\)\s*\+\s*\d+/gi,
    "DATEADD(day,-7,CAST(GETDATE() AS DATE))"
  );
  return s;
}

function adaptiveSummaryEnabled() {
  const v = String(process.env.AI_ADAPTIVE_SUMMARY ?? "1").trim().toLowerCase();
  return v !== "0" && v !== "false" && v !== "no" && v !== "off";
}

/**
 * After SQL runs: short conversational explanation for the sidebar (not multi-turn chat).
 * @param {{ apiKey: string, model?: string, question: string, sqlText: string, rowCount: number, sampleRows: object[] }} opts
 * @returns {Promise<string|null>}
 */
async function summarizeAdaptiveResult({
  apiKey,
  model,
  question,
  sqlText,
  rowCount,
  sampleRows,
}) {
  const openai = new OpenAI({ apiKey });
  const safeSql = String(sqlText || "").slice(0, 1800);
  const q = String(question || "").slice(0, 2000);
  const rows = Array.isArray(sampleRows) ? sampleRows : [];
  const rowsPreview =
    rowCount === 0
      ? "No rows returned (empty result set)."
      : `Sample of returned data (up to 3 rows, JSON, truncated):\n${JSON.stringify(rows.slice(0, 3)).slice(0, 2200)}`;

  const system = `You are a helpful ERP analytics assistant. The user asked a question in plain English. A read-only SQL SELECT was executed.

Write a short, friendly reply (3–6 sentences) in plain English:
- Summarize what the results mean, or explain that zero rows came back and what that often indicates.
- If rowCount is 0, suggest 1–2 practical next steps (e.g. try a wider date range, confirm which column holds "business date", check server timezone vs business calendar).
- Do not show full SQL. Do not invent numbers that are not in the sample.`;

  const userMsg = `User question:\n${q}\n\nRow count: ${rowCount}\n${rowsPreview}\n\nSQL (context only, truncated):\n${safeSql}`;

  const completion = await openai.chat.completions.create({
    model: model || "gpt-4o-mini",
    messages: [
      { role: "system", content: system },
      { role: "user", content: userMsg },
    ],
    temperature: 0.35,
    max_tokens: 450,
  });
  const content = completion.choices[0]?.message?.content?.trim();
  return content || null;
}

/**
 * Detect if a follow-up question is analytical (about existing data) rather than a new DB query.
 * Returns true when the user is asking to analyze/discuss the previously fetched result.
 */
function isFollowUpQuestion(question) {
  const q = String(question || "").toLowerCase().trim();
  // Strong follow-up signals
  const followUpPhrases = [
    /^(what|why|how|which|who|where|when)\b/,
    /\b(above|previous|this data|these results?|the results?|that data|shown above|you just|you generated|just fetched|last query)\b/,
    /\b(analyze|analysis|analyse|explain|summarize|summarise|what do you think|opinion|insight|interpret|comment|review|evaluate)\b/,
    /\b(based on (this|that|above|the|these))\b/,
    /\b(from (this|the|above|these) (data|result|table|numbers?))\b/,
    /\b(can you (tell|explain|say|describe|give))\b/,
    /\b(overall|trend|pattern|observation)\b/,
    /^(so |and |but |also |now |tell me)\b/,
    /\?$/,
  ];
  // Strong NEW-query signals — if present, it's not a follow-up
  const newQuerySignals = [
    /\b(show me|get me|fetch|load|list|find|give me|display)\b.*\b(from|in|for|between|last|this|today|yesterday|week|month|year)\b/,
    /\b(top \d+|sum of|count of|total sales|purchase order|sales report)\b/,
    /\b(today'?s?|yesterday'?s?|this (week|month|year)|last (week|month|\d+ days?))\b.*\b(order|sale|invoice|purchase|stock)\b/,
  ];
  // If it has new-query signals, treat as new query
  for (const sig of newQuerySignals) {
    if (sig.test(q)) return false;
  }
  // If it has follow-up signals, treat as follow-up
  for (const pat of followUpPhrases) {
    if (pat.test(q)) return true;
  }
  // Short questions (< 8 words) without table/date references are likely follow-up
  const wordCount = q.split(/\s+/).length;
  if (wordCount < 8 && !/\b(invoice|purchase|sales|stock|order|branch|product|customer|vendor)\b/.test(q)) {
    return true;
  }
  return false;
}

/**
 * Analyze an already-fetched result set using AI — no SQL generated, just insight.
 * @param {{ apiKey:string, model?:string, question:string, previousQuestion:string, previousSQL:string, data:object[] }} opts
 * @returns {Promise<string>}
 */
async function analyzeDataResult({ apiKey, model, question, previousQuestion, previousSQL, data }) {
  const openai = new OpenAI({ apiKey });
  const rows = Array.isArray(data) ? data : [];
  const preview = rows.length === 0
    ? "No rows were returned by the previous query."
    : `${rows.length} row(s) returned. Sample (up to 30 rows):\n${JSON.stringify(rows.slice(0, 30)).slice(0, 4000)}`;

  const system = `You are an intelligent ERP business analytics assistant. The user previously ran a database query.
They are now asking a follow-up question about those results. Your job:
- Directly answer the follow-up using ONLY the data provided — cite numbers, totals, and trends.
- Be concise but specific. Use bullet points for multi-part answers.
- If the data is insufficient to fully answer, say what you can from the data and note the limitation.
- Do NOT generate SQL. Do NOT say you cannot access the database. Just answer from the data given.
- Keep your reply under 250 words unless the user asks for more detail.`;

  const userMsg = [
    `Original question: ${String(previousQuestion || "").slice(0, 500)}`,
    previousSQL ? `SQL that ran: ${String(previousSQL).slice(0, 800)}` : "",
    `\nData:\n${preview}`,
    `\nFollow-up: ${String(question).slice(0, 1000)}`,
  ].filter(Boolean).join("\n");

  const completion = await openai.chat.completions.create({
    model: model || "gpt-4o-mini",
    messages: [
      { role: "system", content: system },
      { role: "user", content: userMsg },
    ],
    temperature: 0.4,
    max_tokens: 600,
  });
  return completion.choices[0]?.message?.content?.trim() || "I could not generate an analysis.";
}


// ================================================
// INTENT CLASSIFIER
// classifyQueryIntent(question) -> { type, chartPolicy, description, ... }
// Detects: trend | ranking | distribution | kpi | aov | period_dashboard | generic
// ================================================
function classifyQueryIntent(question) {
  var q = String(question || "").toLowerCase();
  function has(re) { return re.test(q); }

  // KPI / single aggregate (no grouping dimension)
  if (
    has(/\b(total|sum|overall|grand total|aggregate)\b/) &&
    has(/\b(sales?|revenue|amount|purchase|invoice|transaction)\b/) &&
    !has(/\b(by |per |each |group |branch|month|day|week|year|quarter|category|dept|department|product|vendor|customer|trend|top\s*\d|ranking)\b/)
  ) {
    return { type: "kpi", chartPolicy: "kpi_card",
      description: "Single aggregate KPI -- total/sum without dimension grouping" };
  }

  // Trend / time-series
  if (
    has(/\b(trend|monthly|daily|weekly|yearly|annual|over time|time.?series|month.?wise|day.?wise|week.?wise|per month|per day|per week)\b/) ||
    has(/\b(by month|by day|by week|by year|by quarter|month on month|mom|yoy)\b/)
  ) {
    return { type: "trend", chartPolicy: "line",
      description: "Time-series trend -- needs date/period label + at least one metric",
      requiredLabel: /date|month|day|week|year|period|saledate|salemonth/i, minRows: 2 };
  }

  // Ranking / top N
  if (has(/\b(top\s*\d+|highest|best performing|most sold|most popular|largest|leading|rank by|ranking)\b/)) {
    return { type: "ranking", chartPolicy: "bar",
      description: "Ranking -- top N entities by a metric", minRows: 1 };
  }

  // Average Order Value
  if (has(/\b(average order value|aov|avg order|average basket|average transaction|avg transaction)\b/)) {
    return { type: "aov", chartPolicy: "bar",
      description: "Average Order Value -- avg per group or overall" };
  }

  // Period dashboard
  if (
    has(/\b(today|mtd|ytd|qtd|this month|this year|this quarter|last \d+ months?|last 6|last six|yesterday)\b/) &&
    has(/\b(sales?|revenue|invoice|transaction)\b/)
  ) {
    return { type: "period_dashboard", chartPolicy: "line",
      description: "Period-scoped sales dashboard with trend + breakdowns" };
  }

  // Distribution / grouped breakdown
  if (
    has(/\b(by branch|by category|by dept|by department|by product|by customer|by vendor|by supplier|by region|by store|by outlet|by salesperson|by rep|breakdown|distribution|split)\b/) &&
    !has(/\b(trend|monthly|daily|weekly)\b/)
  ) {
    return { type: "distribution", chartPolicy: "bar",
      description: "Distribution -- grouped breakdown by a dimension", minRows: 1 };
  }

  // Generic
  return { type: "generic", chartPolicy: "auto",
    description: "General query -- chart type auto-detected from result shape" };
}

// validateResultContract(intent, rows) -> { passed, issues[], warnings[] }
// Checks that query results match the expected shape for the detected intent.
function validateResultContract(intent, rows) {
  if (!intent || intent.type === "generic" || !Array.isArray(rows)) {
    return { passed: true, issues: [], warnings: [] };
  }
  var issues = [];
  var warnings = [];

  if (rows.length === 0) {
    warnings.push("Query returned 0 rows -- chart will be empty. Try a wider date range or remove filters.");
    return { passed: true, issues: issues, warnings: warnings };
  }

  var keys = Object.keys(rows[0]);

  // Must have at least one numeric column
  var numericKeys = keys.filter(function(k) {
    var v = rows[0][k];
    return typeof v === "number" ||
      (v !== null && v !== "" && !isNaN(parseFloat(String(v))) && isFinite(parseFloat(String(v))));
  });
  if (numericKeys.length === 0) {
    issues.push("No numeric/metric column found -- chart would show no data. Regenerating with metric requirement.");
  }

  // Trend checks
  if (intent.type === "trend") {
    var labelRe = intent.requiredLabel || /date|month|day|week|year|period|saledate|salemonth/i;
    var hasDateLabel = keys.some(function(k) { return labelRe.test(k); });
    if (!hasDateLabel) {
      issues.push(
        "Trend query must have a date/time label column (e.g. SaleDate, SaleMonth). " +
        "Regenerating to include time-based grouping."
      );
    }
    if (rows.length < 2) {
      warnings.push(
        "Trend has only " + rows.length + " data point(s) -- not enough for a trend line. " +
        "Consider widening the date range."
      );
    }
    // Single-period dominance check
    if (rows.length >= 4 && numericKeys.length > 0) {
      var nk = numericKeys[0];
      var values = rows.map(function(r) { return Math.abs(parseFloat(String(r[nk] != null ? r[nk] : 0)) || 0); });
      var total = values.reduce(function(s, v) { return s + v; }, 0);
      var maxVal = Math.max.apply(null, values);
      if (total > 0 && maxVal / total > 0.98) {
        warnings.push(
          "One period accounts for 98%+ of the total -- possible date filter mismatch or data gap. " +
          "Verify the trend query covers the expected range."
        );
      }
    }
  }

  // AOV check
  if (intent.type === "aov") {
    var hasAvgCol = keys.some(function(k) { return /avg|average|aov|mean/i.test(k); });
    if (!hasAvgCol) {
      issues.push(
        "AOV query should return an AVG column (e.g. AvgOrderValue). " +
        "Found: " + keys.slice(0, 6).join(", ") + ". Regenerating with explicit AVG instruction."
      );
    }
  }

  // Negative-only totals check
  if (numericKeys.length > 0 && rows.length > 2) {
    var nk0 = numericKeys[0];
    var allNeg = rows.every(function(r) {
      return (parseFloat(String(r[nk0] != null ? r[nk0] : 0)) || 0) < 0;
    });
    if (allNeg) {
      warnings.push(
        "All metric values are negative -- this may indicate a returns/credits view. " +
        "Check you are querying the correct view for sales (not returns)."
      );
    }
  }

  return { passed: issues.length === 0, issues: issues, warnings: warnings };
}

// tagColumns(rows) -> { [colName]: "money"|"count"|"ratio"|"date"|"id"|"text" }
// Assigns semantic metric tags for deterministic formatting.
function tagColumns(rows) {
  if (!rows || !rows.length) return {};
  var keys = Object.keys(rows[0]);
  var tags = {};
  keys.forEach(function(k) {
    // Date
    if (/date|dt$|\bday\b|month$|year$|period$|created|modified|saledate|salemonth|invoicedt/i.test(k)) {
      tags[k] = "date"; return;
    }
    // ID / code
    if (/(\bid$|^id\b|_id$|code$|no$|num$|number$)/i.test(k)) {
      tags[k] = "id"; return;
    }
    // Ratio / percentage
    if (/pct$|percent|ratio|rate$|share$|growth$|margin/i.test(k)) {
      tags[k] = "ratio"; return;
    }
    // Count / quantity
    if (/count$|qty$|quantity$|invoicescount|invoicecount|orderscount|transactioncount|txcount|rowcount|units?$|billscount/i.test(k)) {
      tags[k] = "count"; return;
    }
    // Numeric check on first 5 rows
    var samples = rows.slice(0, 5).map(function(r) { return r[k]; });
    var isNumeric = samples.some(function(v) {
      return typeof v === "number" ||
        (v !== null && v !== "" && !isNaN(parseFloat(String(v))) && isFinite(parseFloat(String(v))));
    });
    if (isNumeric) {
      tags[k] = /amount|net|sales?|revenue|total|value|cost|price|avg|average|aov|profit|earning/i.test(k)
        ? "money" : "count";
    } else {
      tags[k] = "text";
    }
  });
  return tags;
}

module.exports = {
  buildSchemaCatalog,
  extractSqlFromLlmText,
  assertSafeSelectSql,
  fixCommonTsqlMistakes,
  nlToSelectSql,
  adaptiveSummaryEnabled,
  summarizeAdaptiveResult,
  isFollowUpQuestion,
  analyzeDataResult,
  classifyQueryIntent,
  validateResultContract,
  tagColumns,
};
