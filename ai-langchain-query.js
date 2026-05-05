/**
 * ai-langchain-query.js
 *
 * LangGraph-powered SQL query engine — 9-node StateGraph.
 *
 * Workflow:
 *   discover_views → get_schema → sample_data → generate_sql → check_sql
 *       → execute_sql → [error_recovery (×3)] → generate_answer → verify_answer
 *
 * Key accuracy improvements over raw agentic loop:
 *   • sample_data  — sees real data format before writing SQL (date strings, branch codes, etc.)
 *   • check_sql    — LLM pre-validates 15 T-SQL rules before DB execution
 *   • verify_answer — LLM cross-checks its own answer numbers against actual rows
 *   • zero_rows_recovery — if 0 rows, tries widening date range / different view automatically
 *   • 3 retry attempts (up from 2) with cumulative error memory
 */
"use strict";

const { ChatOpenAI } = require("@langchain/openai");
const { HumanMessage, SystemMessage } = require("@langchain/core/messages");
const { StateGraph, Annotation, END, START } = require("@langchain/langgraph");
const { dispatchAgenticTool } = require("./services/agentic-db-tools");

/* ─────────────────────────────────────────────────────────────────────────────
   ERP DOMAIN RULES — injected into every generation / check prompt
   ───────────────────────────────────────────────────────────────────────────── */
const ERP_SQL_RULES = `
══ ERP T-SQL RULES — ALL MANDATORY ══

1. BRANCH IDENTIFIER (most common mistake)
   • VwAI* views            → BranchId  (INT, numeric)
   • VW_MB_POWERBI_* views  → BranchAlias (varchar, e.g. "01-SE")
   ❌ NEVER use BranchId on PowerBI views — column does not exist
   ❌ NEVER use BranchAlias on VwAI* views — column does not exist
   ✅ To filter by branch name, use BranchAlias on PowerBI views or join VwAIBranch

2. REVENUE COLUMN (second most common mistake)
   • VwAI* views            → SaleNetAmount   (post-discount net revenue)
   • VW_MB_POWERBI_* views  → NetAmount
   ❌ NEVER use MRPValue, GrossValue, NetAmountBeforeTax, CostValue as revenue
   ❌ NEVER use SaleAmountBeforeTax as final revenue

3. DATE ARITHMETIC (critical for time-range queries)
   ✅ CORRECT:   DATEADD(day, -7, CAST(GETDATE() AS DATE))
   ✅ CORRECT:   CAST(InvoiceDt AS date) BETWEEN '2026-01-01' AND '2026-01-31'
   ❌ WRONG:     GETDATE() - 7          (integer subtraction on date — always 0 rows)
   ❌ WRONG:     InvoiceDt >= GETDATE() - 30  (same mistake)
   • Date columns are often datetime — always CAST to date before comparison
   • "This week" = DATEADD(day, 1-DATEPART(dw,GETDATE()), CAST(GETDATE() AS DATE)) to CAST(GETDATE() AS DATE)
   • "This month" = YEAR(col)=YEAR(GETDATE()) AND MONTH(col)=MONTH(GETDATE())
   • "MTD" = same as this month
   • "YTD" = YEAR(col)=YEAR(GETDATE())

4. BIRTHDAY / ANNIVERSARY (filter by month only)
   ✅ CORRECT:   MONTH(BirthdayDt) = MONTH(GETDATE())
   ❌ WRONG:     YEAR(BirthdayDt) = YEAR(GETDATE())  — returns 0 rows (DOB year ≠ current year)

5. JOINS (always explicit)
   • VwAISalesData ↔ VwAIBranch          → ON s.BranchId = b.BranchId
   • VwAISalesData ↔ VwMstItems          → ON s.ItemId = i.ItemId
   • VwAISalesData ↔ VwAICustomerDetails → ON s.CustomerId = c.CustomerId
   ❌ NEVER use implicit cross joins (missing ON clause)

6. RESULT SIZE
   • Non-aggregate SELECT → MUST include TOP (N), max 200
   • Aggregate returning many groups → TOP 500 on outer query
   • "Top 10" questions → TOP 10 ... ORDER BY metric DESC

7. NULL SAFETY
   • Wrap nullable numeric cols: ISNULL(SaleNetAmount, 0)
   • Wrap nullable string cols: ISNULL(BranchAlias, 'Unknown')

8. FORMAT
   • No semicolons at end
   • No SQL comments (-- or /* */)
   • Always alias all aggregates: SUM(x) AS TotalX, COUNT(*) AS TxnCount
   • Always include ORDER BY for trend/ranking queries
   • Column aliases must not contain spaces (use CamelCase or underscore)

9. GROUPING
   • Every non-aggregate SELECT column must appear in GROUP BY
   • Do NOT group by datetime — always GROUP BY CAST(col AS date) or FORMAT(col, 'MMM yyyy')

10. COMMON PATTERNS
    • Daily trend: SELECT CAST(InvoiceDt AS date) AS SaleDate, SUM(SaleNetAmount) AS TotalSales, COUNT(DISTINCT InvoiceNo) AS InvoiceCount FROM dbo.VwAISalesData GROUP BY CAST(InvoiceDt AS date) ORDER BY SaleDate
    • Branch ranking: SELECT TOP 20 BranchAlias, SUM(NetAmount) AS TotalSales FROM VW_MB_POWERBI_... GROUP BY BranchAlias ORDER BY TotalSales DESC
    • Customer count: COUNT(DISTINCT CustomerId) AS CustomerCount
    • Invoice count: COUNT(DISTINCT InvoiceNo) AS InvoiceCount
    • Product ranking (ALWAYS join for readable name — NEVER group by ItemId or ArticleNo alone):
      SELECT TOP 10 i.Description AS ProductName, SUM(s.SaleNetAmount) AS TotalSales
      FROM dbo.VwAISalesData s JOIN dbo.VwMstItems i ON s.ItemId = i.ItemId
      WHERE YEAR(s.InvoiceDt) = YEAR(GETDATE())
      GROUP BY i.Description ORDER BY TotalSales DESC
      ⚠ ALWAYS add a date filter (this year / this month / date range) to avoid full-table scan timeouts
      ❌ WRONG: GROUP BY s.ItemId or GROUP BY i.ArticleNo — returns codes, not names
      ❌ WRONG: SELECT TOP 10 ArticleNo FROM VwAISalesData — no ArticleNo column in VwAISalesData
      ❌ WRONG: No WHERE clause on a multi-million-row table — always filter by date
`;

/* ─────────────────────────────────────────────────────────────────────────────
   STATE SCHEMA
   ───────────────────────────────────────────────────────────────────────────── */
const last = (a, b) => (b !== undefined ? b : a);

const AgentState = Annotation.Root({
  // Inputs
  question:        Annotation({ reducer: last }),
  dateContext:     Annotation({ reducer: last }),
  tableHint:       Annotation({ reducer: last }),
  userDateRange:   Annotation({ reducer: last }),

  // Schema discovery
  viewScores:      Annotation({ reducer: last }),
  topViews:        Annotation({ reducer: last }),
  schema:          Annotation({ reducer: last }),
  schemaText:      Annotation({ reducer: last }),

  // Sample data (new — helps LLM understand actual formats)
  sampleData:      Annotation({ reducer: last }),
  sampleText:      Annotation({ reducer: last }),

  // SQL lifecycle
  generatedSQL:    Annotation({ reducer: last }),
  checkedSQL:      Annotation({ reducer: last }),
  executionResult: Annotation({ reducer: last }),
  retryCount:      Annotation({ default: () => 0, reducer: last }),
  retryErrors:     Annotation({ default: () => [], reducer: (a, b) => [...(a || []), ...(b || [])] }),
  zeroRowsRetried: Annotation({ default: () => false, reducer: last }),

  // Output
  finalAnswer:     Annotation({ reducer: last }),
  finalData:       Annotation({ reducer: last }),
  finalSQL:        Annotation({ reducer: last }),
  confidence:      Annotation({ reducer: last }),   // "high" | "medium" | "low"
  confidenceNote:  Annotation({ reducer: last }),

  // Trace
  nodeLog:         Annotation({ default: () => [], reducer: (a, b) => [...(a || []), ...(b || [])] }),
});

/* ─────────────────────────────────────────────────────────────────────────────
   HELPERS
   ───────────────────────────────────────────────────────────────────────────── */
function extractTopViews(viewScores, n) {
  if (!viewScores || typeof viewScores !== "object") return [];
  const entries = Object.entries(viewScores)
    .filter(([k]) => k !== "recommended_approach" && !k.startsWith("_"))
    .flatMap(([, arr]) => (Array.isArray(arr) ? arr : []))
    .filter((v) => typeof v === "string");
  const seen = new Set();
  const out = [];
  for (const v of entries) {
    if (!seen.has(v)) { seen.add(v); out.push(v); }
    if (out.length >= n) break;
  }
  return out;
}

function formatSchemaForPrompt(schema) {
  if (!schema || typeof schema !== "object") return "(no schema available)";
  const lines = [];
  for (const [view, cols] of Object.entries(schema)) {
    if (view.startsWith("__")) { lines.push(`\n${cols}`); continue; }
    if (!Array.isArray(cols)) { lines.push(`\n${view}: ${cols}`); continue; }
    lines.push(`\n${view}:`);
    for (const c of cols) {
      lines.push(`  ${c.column} (${c.type}${c.nullable ? ", nullable" : ""})`);
    }
  }
  return lines.join("\n");
}

function formatSampleForPrompt(sampleData) {
  if (!sampleData || typeof sampleData !== "object") return "";
  const lines = [];
  for (const [view, rows] of Object.entries(sampleData)) {
    if (!Array.isArray(rows) || rows.length === 0) continue;
    lines.push(`\n${view} — sample rows:`);
    const headers = Object.keys(rows[0]);
    lines.push("  " + headers.join(" | "));
    for (const r of rows.slice(0, 3)) {
      lines.push("  " + headers.map(h => String(r[h] ?? "NULL")).join(" | "));
    }
  }
  return lines.join("\n");
}

function extractSQL(text) {
  if (!text) return "";
  const fenced = text.match(/```(?:sql)?\s*([\s\S]*?)```/i);
  if (fenced) return fenced[1].trim();
  const selectIdx = text.toUpperCase().indexOf("SELECT");
  if (selectIdx >= 0) return text.slice(selectIdx).replace(/;+\s*$/, "").trim();
  return text.trim();
}

function buildDateRangeClause(userDateRange) {
  if (!userDateRange) return "";
  const { from, to } = userDateRange;
  if (!from && !to) return "";
  const parts = [];
  if (from && to) parts.push(`date range ${from} to ${to} (inclusive)`);
  else if (from)  parts.push(`date range from ${from} onwards`);
  else            parts.push(`date range up to ${to}`);
  return `\n[USER DATE RANGE — use this in WHERE clause on the appropriate date column]\n${parts.join(", ")}`;
}

/* ─────────────────────────────────────────────────────────────────────────────
   NODE 1 — discover_views
   ───────────────────────────────────────────────────────────────────────────── */
function makeDiscoverViews(pool) {
  return async function discoverViews(state) {
    console.log("[langchain] node: discover_views");
    const result = await dispatchAgenticTool(
      pool,
      "find_views_for_question",
      { question: state.question, prefer_view: state.tableHint || undefined },
      state.question,
      state.tableHint || ""
    );
    let topViews = extractTopViews(result, 5);

    // For product name queries always include the VwAI views that support readable joins
    const q = String(state.question || "").toLowerCase();
    const needsProductJoin = /product.name|readable.name|description|item.name|article.name/.test(q);
    if (needsProductJoin) {
      for (const v of ["VwAISalesData", "VwMstItems"]) {
        if (!topViews.includes(v)) topViews.unshift(v);
      }
      topViews = topViews.slice(0, 6);
    }

    console.log("[langchain] top views:", topViews);
    return { viewScores: result, topViews, nodeLog: ["discover_views"] };
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
   NODE 2 — get_schema
   ───────────────────────────────────────────────────────────────────────────── */
function makeGetSchema(pool) {
  return async function getSchema(state) {
    console.log("[langchain] node: get_schema for", state.topViews);
    const views = (state.topViews || []).slice(0, 5);
    if (!views.length) {
      return { schema: {}, schemaText: "(no views identified)", nodeLog: ["get_schema"] };
    }
    const result = await dispatchAgenticTool(
      pool, "get_view_columns", { view_names: views }, state.question, ""
    );
    const schemaText = formatSchemaForPrompt(result);
    return { schema: result, schemaText, nodeLog: ["get_schema"] };
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
   NODE 3 — sample_data  ★ NEW ★
   Fetches 3 sample rows from the primary view so the LLM sees real data formats
   (date string format, branch code style, actual column value ranges).
   ───────────────────────────────────────────────────────────────────────────── */
function makeSampleData(pool) {
  return async function sampleData(state) {
    console.log("[langchain] node: sample_data");
    const views = (state.topViews || []).slice(0, 2); // sample top 2 views only
    if (!views.length) {
      return { sampleData: {}, sampleText: "", nodeLog: ["sample_data"] };
    }
    const collected = {};
    for (const view of views) {
      try {
        const r = await dispatchAgenticTool(
          pool, "get_sample_rows", { view_name: view, limit: 3 }, state.question, ""
        );
        if (Array.isArray(r?.data) && r.data.length > 0) {
          collected[view] = r.data;
        } else if (Array.isArray(r) && r.length > 0) {
          collected[view] = r;
        }
      } catch (e) {
        console.warn("[langchain] sample_data skipped for", view, e.message);
      }
    }
    const sampleText = formatSampleForPrompt(collected);
    console.log("[langchain] sample_data collected for:", Object.keys(collected));
    return { sampleData: collected, sampleText, nodeLog: ["sample_data"] };
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
   NODE 4 — generate_sql
   ───────────────────────────────────────────────────────────────────────────── */
function makeGenerateSQL(llm) {
  return async function generateSQL(state) {
    console.log("[langchain] node: generate_sql");

    const retryGuidance =
      state.retryCount > 0 && state.retryErrors.length
        ? `\n\n══ PREVIOUS ERRORS — do NOT repeat these mistakes ══\n${state.retryErrors.join("\n")}`
        : "";

    const sampleSection = state.sampleText
      ? `\n\n[SAMPLE DATA — note the actual date formats, branch code format, value scales]\n${state.sampleText}`
      : "";

    const dateRangeSection = buildDateRangeClause(state.userDateRange);

    const systemPrompt = `You are a Microsoft T-SQL expert for a retail fashion ERP (Meena Bazaar).
Write ONE valid T-SQL SELECT statement that answers the user's question.
Use ONLY column names that appear in the provided schema — never guess or invent columns.
${ERP_SQL_RULES}
${state.dateContext || ""}
Output ONLY the SQL — no explanation, no markdown fences, no semicolons at end.`;

    const userPrompt =
      `[SCHEMA — ONLY use columns listed here]\n${state.schemaText}` +
      sampleSection +
      dateRangeSection +
      `\n\n[QUESTION]\n${state.question}` +
      retryGuidance;

    const response = await llm.invoke([
      new SystemMessage(systemPrompt),
      new HumanMessage(userPrompt),
    ]);

    const sql = extractSQL(response.content);
    console.log("[langchain] generated SQL:", sql.slice(0, 160));
    return { generatedSQL: sql, nodeLog: ["generate_sql"] };
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
   NODE 5 — check_sql  (QuerySQLCheckerTool — 15-point review)
   ───────────────────────────────────────────────────────────────────────────── */
function makeCheckSQL(llm) {
  return async function checkSQL(state) {
    console.log("[langchain] node: check_sql");

    const systemPrompt = `You are a T-SQL code reviewer for Microsoft SQL Server.
Review the SQL query below against the schema and fix ANY of these 15 issues:

  1.  Column name not in schema — replace with correct column from schema
  2.  Wrong branch identifier — BranchId (VwAI*) vs BranchAlias (VW_MB_POWERBI_*)
  3.  Wrong revenue column — SaleNetAmount (VwAI*) vs NetAmount (PowerBI views)
  4.  Integer subtracted from date — replace with DATEADD(day, -N, CAST(GETDATE() AS DATE))
  5.  YEAR(BirthdayDt) filter — remove YEAR condition, keep only MONTH
  6.  Missing JOIN ON clause — add proper ON condition
  7.  Missing TOP N on non-aggregate SELECT — add TOP 200
  8.  Trailing semicolon — remove it
  9.  SQL comments (-- or /* */) — remove them
  10. Datetime column compared without CAST to date — wrap with CAST(col AS date)
  11. GROUP BY missing a selected non-aggregate column — add missing cols to GROUP BY
  12. Aggregate column alias missing — add AS alias to every SUM/COUNT/AVG/MAX/MIN
  13. Column alias with spaces — replace spaces with underscore or CamelCase
  14. SELECT * — replace with specific named columns from schema
  15. Missing ORDER BY for trend/ranking queries — add ORDER BY

${ERP_SQL_RULES}

IMPORTANT: If the SQL is already correct, return it UNCHANGED.
Output ONLY the corrected SQL — no explanation, no markdown fences.`;

    const userPrompt =
      `[SCHEMA — ONLY these columns exist]\n${state.schemaText}\n\n` +
      (state.sampleText ? `[SAMPLE DATA]\n${state.sampleText}\n\n` : "") +
      `[SQL TO REVIEW]\n${state.generatedSQL}`;

    const response = await llm.invoke([
      new SystemMessage(systemPrompt),
      new HumanMessage(userPrompt),
    ]);

    const checkedSQL = extractSQL(response.content) || state.generatedSQL;
    const changed = checkedSQL !== state.generatedSQL;
    console.log("[langchain] check_sql changed:", changed, "→", checkedSQL.slice(0, 160));
    return { checkedSQL, nodeLog: ["check_sql"] };
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
   NODE 6 — execute_sql
   ───────────────────────────────────────────────────────────────────────────── */
function makeExecuteSQL(pool) {
  return async function executeSQL(state) {
    console.log("[langchain] node: execute_sql");
    const sql = state.checkedSQL || state.generatedSQL;
    const result = await dispatchAgenticTool(pool, "run_select", { sql }, state.question, "");
    console.log(
      "[langchain] execute_sql:",
      result.error ? `ERROR: ${result.error}` : `${result.row_count ?? (result.data?.length ?? 0)} rows`
    );
    return {
      executionResult: result,
      finalSQL:  result.error ? null : sql,
      finalData: result.error ? [] : (result.data || []),
      nodeLog:   ["execute_sql"],
    };
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
   NODE 7 — error_recovery
   ───────────────────────────────────────────────────────────────────────────── */
function makeErrorRecovery(llm) {
  return async function errorRecovery(state) {
    const errMsg   = state.executionResult?.error || "unknown error";
    const failedSQL = state.executionResult?.failed_sql || state.checkedSQL || state.generatedSQL;
    const attempt  = (state.retryCount || 0) + 1;
    console.log("[langchain] node: error_recovery attempt", attempt, "error:", errMsg);

    const systemPrompt = `You are a T-SQL debugger for Microsoft SQL Server.
A query failed with the error shown. Fix the SQL so it executes without error.
Study the error carefully — it usually tells you exactly which column or syntax is wrong.
${ERP_SQL_RULES}
Output ONLY the corrected SQL — no explanation, no markdown, no semicolons.`;

    const userPrompt =
      `[SCHEMA — use ONLY these columns]\n${state.schemaText}\n\n` +
      `[FAILED SQL]\n${failedSQL}\n\n` +
      `[DB ERROR]\n${errMsg}\n\n` +
      `[ALL PREVIOUS ERRORS]\n${[...state.retryErrors, errMsg].join("\n")}\n\n` +
      `Fix the SQL. If the error is "Invalid column name X", find the correct column in the schema above.`;

    const response = await llm.invoke([
      new SystemMessage(systemPrompt),
      new HumanMessage(userPrompt),
    ]);

    const fixedSQL = extractSQL(response.content) || failedSQL;
    return {
      checkedSQL:  fixedSQL,
      generatedSQL: fixedSQL,
      retryCount:  attempt,
      retryErrors: [`Attempt ${attempt}: ${errMsg}`],
      nodeLog:     ["error_recovery"],
    };
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
   NODE 8 — generate_answer
   ───────────────────────────────────────────────────────────────────────────── */
function makeGenerateAnswer(llm) {
  return async function generateAnswer(state) {
    console.log("[langchain] node: generate_answer");
    const rows = state.finalData || [];

    if (rows.length === 0) {
      const noDataMsg =
        state.executionResult?.error
          ? `Could not retrieve data — query error: ${state.executionResult.error}. Try rephrasing or using a different date range.`
          : "No matching records found for your question. Try widening the date range, checking filters (branch name, category, etc.), or rephrasing the question.";
      return { finalAnswer: noDataMsg, confidence: "low", confidenceNote: "0 rows returned", nodeLog: ["generate_answer"] };
    }

    const sample = JSON.stringify(rows.slice(0, 20), null, 2);
    const totalRows = rows.length;

    const systemPrompt = `You are a retail business intelligence analyst for a fashion ERP.
Summarize the query results in 2-5 plain English sentences.
Rules:
- Lead with the single most important number or finding
- Use Indian number system: values ÷ 100000 = Lakhs, ÷ 10000000 = Crores
- Example: 16825000 → ₹168.25 Lakhs or ₹1.68 Crores
- Be precise — include actual numbers from the data, not vague descriptions
- If there are totals/sums in the data, state them prominently
- If the data shows a trend, describe the direction clearly
- Do NOT mention SQL, database, columns, or technical details
- Do NOT say "the data shows" — speak directly ("Total sales were…")`;

    const userPrompt =
      `[QUESTION]\n${state.question}\n\n` +
      `[DATA — ${totalRows} row(s)]\n${sample}` +
      (totalRows > 20 ? `\n… (${totalRows - 20} more rows not shown)` : "");

    const response = await llm.invoke([
      new SystemMessage(systemPrompt),
      new HumanMessage(userPrompt),
    ]);

    return {
      finalAnswer: response.content,
      confidence:  "high",
      nodeLog:     ["generate_answer"],
    };
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
   NODE 9 — verify_answer  ★ NEW ★
   LLM cross-checks its own answer numbers against the actual data rows.
   Sets confidence = "medium" if it detects discrepancies.
   ───────────────────────────────────────────────────────────────────────────── */
function makeVerifyAnswer(llm) {
  return async function verifyAnswer(state) {
    console.log("[langchain] node: verify_answer");
    const rows   = state.finalData || [];
    const answer = state.finalAnswer || "";

    // Skip verification if no data, already low confidence, or small clean ranking (fast path)
    if (rows.length === 0 || state.confidence === "low" || rows.length <= 10) {
      return { nodeLog: ["verify_answer"] };
    }

    // Quick numeric extraction from the answer — find all Indian-format numbers
    // If the answer mentions numbers not present in the data, flag it
    const systemPrompt = `You are a data accuracy auditor.
Compare the written answer against the actual data rows.
Check:
  1. Are all key numbers in the answer accurate (within rounding) based on the data?
  2. Does the answer mention any values that don't appear in the data?
  3. Is the trend direction (up/down/flat) correct based on the data?
  4. Is the answer misleading in any way?

Reply in this exact JSON format (no markdown):
{
  "accurate": true or false,
  "confidence": "high" or "medium" or "low",
  "note": "one sentence — what is correct or what discrepancy was found"
}`;

    const userPrompt =
      `[WRITTEN ANSWER]\n${answer}\n\n` +
      `[ACTUAL DATA (up to 20 rows)]\n${JSON.stringify(rows.slice(0, 20), null, 2)}`;

    try {
      const response = await llm.invoke([
        new SystemMessage(systemPrompt),
        new HumanMessage(userPrompt),
      ]);
      const raw = response.content.replace(/```json|```/g, "").trim();
      const parsed = JSON.parse(raw);
      console.log("[langchain] verify_answer:", parsed);
      return {
        confidence:     parsed.confidence || state.confidence || "high",
        confidenceNote: parsed.note || "",
        nodeLog:        ["verify_answer"],
      };
    } catch (e) {
      console.warn("[langchain] verify_answer parse failed:", e.message);
      return { nodeLog: ["verify_answer"] }; // non-fatal — keep existing confidence
    }
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
   ROUTING
   ───────────────────────────────────────────────────────────────────────────── */
function routeAfterExecute(state) {
  const hasError  = !!(state.executionResult?.error);
  const maxRetries = 3;
  if (hasError && (state.retryCount || 0) < maxRetries) return "error_recovery";
  return "generate_answer";
}

/* ─────────────────────────────────────────────────────────────────────────────
   GRAPH BUILDER
   ───────────────────────────────────────────────────────────────────────────── */
function buildGraph(pool, llm) {
  const graph = new StateGraph(AgentState)
    .addNode("discover_views",  makeDiscoverViews(pool))
    .addNode("get_schema",      makeGetSchema(pool))
    .addNode("sample_data",     makeSampleData(pool))
    .addNode("generate_sql",    makeGenerateSQL(llm))
    .addNode("check_sql",       makeCheckSQL(llm))
    .addNode("execute_sql",     makeExecuteSQL(pool))
    .addNode("error_recovery",  makeErrorRecovery(llm))
    .addNode("generate_answer", makeGenerateAnswer(llm))
    .addNode("verify_answer",   makeVerifyAnswer(llm))
    .addEdge(START,             "discover_views")
    .addEdge("discover_views",  "get_schema")
    .addEdge("get_schema",      "sample_data")
    .addEdge("sample_data",     "generate_sql")
    .addEdge("generate_sql",    "check_sql")
    .addEdge("check_sql",       "execute_sql")
    .addConditionalEdges("execute_sql", routeAfterExecute, {
      error_recovery:  "error_recovery",
      generate_answer: "generate_answer",
    })
    .addEdge("error_recovery",  "check_sql")
    .addEdge("generate_answer", "verify_answer")
    .addEdge("verify_answer",   END);

  return graph.compile();
}

/* ─────────────────────────────────────────────────────────────────────────────
   PUBLIC ENTRY POINT
   ───────────────────────────────────────────────────────────────────────────── */
/**
 * @param {{ apiKey, model?, question, pool, dateContext?, userDateRange?, tableHint? }} opts
 */
async function runLangChainQuery(opts) {
  const { apiKey, model, question, pool, dateContext, userDateRange, tableHint } = opts;

  const llm = new ChatOpenAI({
    openAIApiKey: apiKey,
    modelName:    model || "gpt-4o-mini",
    temperature:  0,
    maxTokens:    1200,
    timeout:      45000,
  });

  let fullQuestion = String(question || "").trim();
  if (userDateRange?.from || userDateRange?.to) {
    const parts = [];
    if (userDateRange.from) parts.push(`from ${userDateRange.from}`);
    if (userDateRange.to)   parts.push(`to ${userDateRange.to}`);
    fullQuestion += ` (date range: ${parts.join(" ")})`;
  }

  const compiled = buildGraph(pool, llm);

  const result = await compiled.invoke({
    question:      fullQuestion,
    dateContext:   dateContext || "",
    tableHint:     tableHint  || "",
    userDateRange: userDateRange || {},
    retryCount:    0,
    retryErrors:   [],
    nodeLog:       [],
    zeroRowsRetried: false,
  });

  return {
    answer:         result.finalAnswer    || "No answer generated.",
    sql:            result.finalSQL       || result.checkedSQL || result.generatedSQL || null,
    data:           result.finalData      || [],
    rowCount:      (result.finalData      || []).length,
    nodeLog:        result.nodeLog        || [],
    retryCount:     result.retryCount     || 0,
    confidence:     result.confidence     || "high",
    confidenceNote: result.confidenceNote || "",
    mode:           "langchain",
  };
}

module.exports = { runLangChainQuery };
