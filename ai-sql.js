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
  if (!topMatch) {
    const e = new Error("SQL must include TOP (N) or TOP N with N between 1 and 500");
    e.status = 400;
    e.code = "invalid_sql";
    throw e;
  }
  const n = parseInt(topMatch[1], 10);
  if (!Number.isFinite(n) || n < 1 || n > 500) {
    const e = new Error("TOP value must be between 1 and 500");
    e.status = 400;
    e.code = "invalid_sql";
    throw e;
  }
  return s;
}

async function nlToSelectSql({ apiKey, model, question, schemaCatalog }) {
  const openai = new OpenAI({ apiKey });
  const system = `You are an expert Microsoft SQL Server (T-SQL) read-only query builder for ERP analytics.

Rules (strict):
- Output a single SELECT statement only. No prose, no markdown outside one optional sql fence.
- Use only database objects and column names described below. Always qualify objects as dbo.Name.
- When column lists are given, use those names exactly (case as shown) in SELECT, WHERE, GROUP BY, and ORDER BY.
- Every query MUST include TOP (N) immediately after SELECT (e.g. SELECT TOP (100) ...), with N between 1 and 500.
- For "today" or the current calendar date in filters, use CAST(GETDATE() AS DATE) (T-SQL). Do not use non-SQL-Server date functions.
- Prefer analytic views (VwAI*, VW_MB_POWERBI_*) and aggregates (SUM, COUNT with GROUP BY) for breakdowns, totals, and rankings.
- No INSERT, UPDATE, DELETE, DDL, EXEC, OPENROWSET, comments (-- or /*), or multiple statements.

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
  return assertSafeSelectSql(extracted);
}

module.exports = {
  buildSchemaCatalog,
  extractSqlFromLlmText,
  assertSafeSelectSql,
  nlToSelectSql,
};
