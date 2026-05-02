/**
 * ai-agentic-query.js
 *
 * Agentic SQL engine: OpenAI uses function-calling to DISCOVER the schema
 * from the live database before writing any SQL.
 *
 * MCP parity: mcp/erp-database-server.js exposes the same tools over stdio
 * so Cursor / Claude Desktop can query the ERP DB directly.
 */
"use strict";

const OpenAI = require("openai");
const { dispatchAgenticTool } = require("./services/agentic-db-tools");

const AGENTIC_TOOLS = [
  {
    type: "function",
    function: {
      name: "find_views_for_question",
      description:
        "Given a business question, returns the most relevant database views. " +
        "Call this FIRST before any other tool. Returns view names grouped by domain.",
      parameters: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "The user question in plain English",
          },
        },
        required: ["question"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_view_columns",
      description:
        "Get EXACT column names and data types for one or more views. " +
        "ALWAYS call this before writing any SQL — never guess column names. " +
        "When passing multiple views, the response also includes common columns that are safe join keys.",
      parameters: {
        type: "object",
        properties: {
          view_names: {
            type: "array",
            items: { type: "string" },
            description: "One or more view names to inspect",
          },
        },
        required: ["view_names"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_sample_rows",
      description:
        "Get a few sample rows from a view to understand actual data format and values. " +
        "Useful for checking date formats, branch names, category labels, etc.",
      parameters: {
        type: "object",
        properties: {
          view_name: { type: "string" },
          limit: { type: "number", description: "Max rows to return (default 5, max 20)" },
        },
        required: ["view_name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_distinct_values",
      description:
        "Get distinct values for a specific column in a view. " +
        "Use before filtering on branch/supplier/category names to avoid WHERE mismatches. " +
        "Example: call before WHERE BranchAlias = '?' to find the actual branch name string.",
      parameters: {
        type: "object",
        properties: {
          view_name: { type: "string" },
          column_name: { type: "string" },
          limit: { type: "number", description: "Max distinct values (default 50, max 200)" },
        },
        required: ["view_name", "column_name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_select",
      description:
        "Execute a T-SQL SELECT query against the database and return results as JSON. " +
        "Only SELECT is allowed. Returns up to 1000 rows. " +
        "If this fails with an invalid column error, call get_view_columns again and rewrite the query.",
      parameters: {
        type: "object",
        properties: {
          sql: {
            type: "string",
            description: "Valid T-SQL SELECT statement (no semicolons at end, no comments)",
          },
          description: {
            type: "string",
            description: "One-sentence description of what this query computes",
          },
        },
        required: ["sql"],
      },
    },
  },
];

function buildUserDateRangeBlock(range) {
  const from = range?.from ? String(range.from).trim() : "";
  const to = range?.to ? String(range.to).trim() : "";
  if (!from && !to) return "";
  const lines = ["\n[USER DATE RANGE — must respect this once you identify the correct date column]"];
  if (from && to) {
    lines.push(`Filter transaction/activity dates: >= '${from}' AND <= '${to}' (YYYY-MM-DD), inclusive unless the question says otherwise.`);
  } else if (from) {
    lines.push(`Lower bound on the appropriate date column: >= '${from}'.`);
  } else {
    lines.push(`Upper bound on the appropriate date column: <= '${to}'.`);
  }
  lines.push("If zero rows: consider widening dates or verifying the date column name from get_view_columns.");
  return lines.join("\n");
}

/**
 * @param {{ apiKey: string, model?: string, question: string, pool: object, dateContext?: string, userDateRange?: { from?: string, to?: string }, tableHint?: string }} opts
 */
async function runAgenticQuery({
  apiKey,
  model,
  question,
  pool,
  dateContext,
  userDateRange,
  tableHint: tableHintOpt,
}) {
  const openai = new OpenAI({ apiKey });
  const mdl = model || "gpt-4o-mini";

  const tableHint = tableHintOpt && String(tableHintOpt).trim() ? String(tableHintOpt).trim() : "";

  const hintPrefix = tableHint
    ? `[Table hint — use this view/table if it matches the question: ${tableHint}]\n\n`
    : "";

  const userDateBlock = buildUserDateRangeBlock(userDateRange || {});

  const systemPrompt = `You are a retail fashion ERP business analytics assistant.
Answer the user's question by querying a Microsoft SQL Server database using the tools provided.

══ WORKFLOW — follow EVERY time ══
1. Call find_views_for_question to discover which views are relevant
2. Call get_view_columns on those views (pass all at once to also get safe JOIN keys)
3. If the question filters by a named value (e.g. "branch name", "supplier", "category"),
   call get_distinct_values to find actual values in the DB before writing SQL
4. Call run_select with the SQL you've written
5. If run_select returns an error, fix the column names (call get_view_columns again if needed) and retry
6. Once you have data, answer in plain English — highlight key numbers

══ STRICT SQL RULES ══
- NEVER guess column names — call get_view_columns first, every time
- Use ONLY columns returned by get_view_columns — if a column is not in that list, it does not exist
- For date arithmetic: DATEADD(day,-N,CAST(GETDATE() AS DATE)) — NEVER subtract integers from dates
- Revenue: NetAmount in VW_MB_POWERBI_* views; SaleNetAmount in VwAI* views
- Branch identifier: BranchAlias (text) in VW_MB_POWERBI_* views; BranchId (numeric) in VwAI* views — NEVER mix
- Always alias aggregates: SUM(x) AS TotalX
- Always use TOP N for non-aggregate queries
- No SQL comments, no semicolons at end
- Birthdays/anniversaries: filter by MONTH(col) only, never by YEAR(col)

══ ANSWER FORMAT ══
- 2–4 sentences in plain English
- Lead with the key number/finding
- If 0 rows: explain likely reason (date range, wrong view?) and suggest next step

${userDateBlock}
${dateContext || ""}`;

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: hintPrefix + String(question || "").trim() },
  ];

  const toolCallLog = [];
  let generatedSQL = null;
  let finalData = [];
  let finalAnswer = null;
  const MAX_TURNS = 14;

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await openai.chat.completions.create({
      model: mdl,
      temperature: 0,
      tools: AGENTIC_TOOLS,
      tool_choice: "auto",
      messages,
      max_tokens: 1400,
    });

    const msg = response.choices[0].message;
    messages.push(msg);

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      finalAnswer = msg.content;
      break;
    }

    for (const toolCall of msg.tool_calls) {
      const toolName = toolCall.function.name;
      let toolArgs;
      try {
        toolArgs = JSON.parse(toolCall.function.arguments);
      } catch {
        toolArgs = {};
      }

      console.log(`[agentic] turn=${turn} tool=${toolName}`, JSON.stringify(toolArgs).slice(0, 150));

      let toolResult;
      try {
        if (toolName === "run_select" && toolArgs.sql) generatedSQL = toolArgs.sql;

        toolResult = await dispatchAgenticTool(pool, toolName, toolArgs, question, tableHint);

        if (toolName === "run_select" && !toolResult.error && Array.isArray(toolResult.data)) {
          finalData = toolResult.data;
        }
      } catch (toolErr) {
        console.warn(`[agentic] tool error in ${toolName}:`, toolErr.message);
        toolResult = {
          error: `Tool execution error: ${toolErr.message}`,
          ...(toolName === "run_select"
            ? { hint: "Call get_view_columns to verify column names and rewrite the query." }
            : {}),
        };
      }

      toolCallLog.push({ tool: toolName, args: toolArgs, result: toolResult });

      messages.push({
        role: "tool",
        tool_call_id: toolCall.id,
        content: JSON.stringify(toolResult),
      });
    }
  }

  return {
    answer: finalAnswer,
    sql: generatedSQL,
    data: finalData,
    rowCount: finalData.length,
    toolCalls: toolCallLog,
    turnsUsed: toolCallLog.length,
  };
}

module.exports = { runAgenticQuery, AGENTIC_TOOLS };
