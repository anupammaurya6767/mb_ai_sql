/**
 * ERP SQL Server — Model Context Protocol (stdio) server.
 *
 * Exposes the same read-only tools as ai-agentic-query.js so any MCP client
 * (Cursor IDE, Claude Desktop, etc.) can discover dbo views, inspect columns,
 * and run SELECT queries with the same safety rules as the dashboard agentic path.
 *
 * Wire in Cursor: Settings → MCP → add server:
 *   Command: node
 *   Args:    <absolute-path-to>/mcp/erp-database-server.js
 *   Env:     inherit or set DB_* / DB_ENCRYPT from your .env (this file loads ../.env).
 *
 * Usage (manual test):  npm run mcp:erp-db
 * (stdio mode — do not run interactively; MCP host spawns this process.)
 */
"use strict";

require("dotenv").config({
  path: require("path").join(__dirname, "..", ".env"),
  quiet: true,
});

const path = require("path");
const sql = require("mssql");
const z = require("zod");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { dispatchAgenticTool } = require(path.join(__dirname, "..", "services", "agentic-db-tools.js"));

function envTrim(key) {
  const v = process.env[key];
  if (v == null) return undefined;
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
      requestTimeout: Number.isFinite(requestTimeout) ? requestTimeout : 120000,
      connectTimeout: Number.isFinite(connectTimeout) ? connectTimeout : 60000,
    },
    pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
  };
}

let poolPromise = null;
async function getPool() {
  const cfg = getDbConfig();
  if (!cfg.server || !cfg.user || cfg.password == null || !cfg.database) {
    throw new Error("Missing DB_SERVER, DB_USER, DB_PASSWORD, or DB_NAME in environment / .env");
  }
  if (!poolPromise) {
    poolPromise = sql.connect(cfg).catch((err) => {
      poolPromise = null;
      throw err;
    });
  }
  return poolPromise;
}

function jsonResult(obj) {
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] };
}

async function main() {
  const mcpServer = new McpServer({
    name: "erp-sql-database",
    version: "1.0.0",
  });

  mcpServer.registerTool(
    "find_views_for_question",
    {
      description:
        "Rank dbo views by keyword match to the question. Call first. Optional prefer_view boosts a known view.",
      inputSchema: {
        question: z.string().describe("Business question in plain English"),
        prefer_view: z.string().optional().describe("Optional: dbo view name hint, e.g. VwAISalesData"),
      },
    },
    async ({ question, prefer_view }) => {
      const pool = await getPool();
      const out = await dispatchAgenticTool(pool, "find_views_for_question", { question }, question, prefer_view || "");
      return jsonResult(out);
    }
  );

  mcpServer.registerTool(
    "get_view_columns",
    {
      description:
        "Exact columns and types from INFORMATION_SCHEMA.COLUMNS. Call before writing SQL. Multiple views return safe join hints.",
      inputSchema: {
        view_names: z.array(z.string()).min(1).describe("One or more dbo view/table names"),
      },
    },
    async ({ view_names }) => {
      const pool = await getPool();
      const out = await dispatchAgenticTool(pool, "get_view_columns", { view_names }, "", "");
      return jsonResult(out);
    }
  );

  mcpServer.registerTool(
    "get_sample_rows",
    {
      description: "TOP N sample rows from a view to check date formats and categorical values.",
      inputSchema: {
        view_name: z.string(),
        limit: z.number().int().min(1).max(20).optional(),
      },
    },
    async ({ view_name, limit }) => {
      const pool = await getPool();
      const out = await dispatchAgenticTool(pool, "get_sample_rows", { view_name, limit }, "", "");
      return jsonResult(out);
    }
  );

  mcpServer.registerTool(
    "get_distinct_values",
    {
      description:
        "Distinct values for a column — use before filtering by branch name, supplier, etc.",
      inputSchema: {
        view_name: z.string(),
        column_name: z.string(),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async ({ view_name, column_name, limit }) => {
      const pool = await getPool();
      const out = await dispatchAgenticTool(pool, "get_distinct_values", { view_name, column_name, limit }, "", "");
      return jsonResult(out);
    }
  );

  mcpServer.registerTool(
    "run_select",
    {
      description:
        "Execute a single T-SQL SELECT (read-only). Forbidden: DML, DDL, EXEC. Results capped (see server).",
      inputSchema: {
        sql: z.string().describe("T-SQL SELECT only"),
        description: z.string().optional().describe("What the query is meant to return"),
      },
    },
    async (args) => {
      const pool = await getPool();
      const out = await dispatchAgenticTool(pool, "run_select", args, "", "");
      return jsonResult(out);
    }
  );

  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
