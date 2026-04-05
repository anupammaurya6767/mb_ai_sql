/**
 * Whitelist: dataset key → dbo table/view (matches zRetailHQ0 discovery).
 * filterPrefix drives env vars:
 *   {PREFIX}_FILTER_DATE_COLUMN, _BRANCH_, _STATUS_, _DEPARTMENT_, _CATEGORY_
 * Optional: {PREFIX}_FILTER_BRANCH_MATCH=like (same for DEPARTMENT, CATEGORY) for contains-style match.
 * API query: ?from=&to= (yyyy-mm-dd or dd.mm.yyyy), ?fy=FY26 (India Apr–Mar), ?branch=&department=&category=
 * envOverride: optional process.env key that replaces defaultTable (e.g. SALES_VIEW).
 */
module.exports.DATASET_REGISTRY = [
  // Core (env overrides kept for backward compatibility)
  {
    key: "sales",
    defaultTable: "dbo.VwAISalesData",
    envOverride: "SALES_VIEW",
    label: "Sales",
    filterPrefix: "SALES",
  },
  {
    key: "stock",
    defaultTable: "dbo.VwAIStockData",
    envOverride: "STOCK_VIEW",
    label: "Stock",
    filterPrefix: "STOCK",
  },
  {
    key: "customers",
    defaultTable: "dbo.VwAICustomerDetails",
    envOverride: "CUSTOMER_VIEW",
    label: "Customers",
    filterPrefix: "CUSTOMERS",
  },
  {
    key: "branches",
    defaultTable: "dbo.VwAIBranch",
    envOverride: "BRANCH_VIEW",
    label: "Branches",
    filterPrefix: "BRANCHES",
  },
  {
    key: "salesperson",
    defaultTable: "dbo.MstSalesPerson",
    envOverride: "SALESPERSON_TABLE",
    label: "Salesperson (master table)",
    filterPrefix: "SALESPERSON",
  },
  {
    key: "stock_units",
    defaultTable: "dbo.MstStockUnit",
    envOverride: "STOCK_TABLE",
    label: "Stock units (master table)",
    filterPrefix: "STOCK_UNITS",
  },
  // Other VwAI / VwMst views (same DB as discover_all.py)
  {
    key: "vw_ai_supplier",
    defaultTable: "dbo.VwAISupplier",
    label: "Supplier (VwAI)",
    filterPrefix: "VW_AI_SUPPLIER",
  },
  {
    key: "vw_aimst_items",
    defaultTable: "dbo.VwAIMstItems",
    label: "Items (VwAIMstItems)",
    filterPrefix: "VW_AIMST_ITEMS",
  },
  {
    key: "vw_ai_salesperson",
    defaultTable: "dbo.VwAISalesPerson",
    label: "Salesperson (VwAISalesPerson view)",
    filterPrefix: "VW_AI_SALESPERSON",
  },
  {
    key: "vw_mst_branch_entry",
    defaultTable: "dbo.VwMstBranchEntry",
    label: "Branch entry (VwMst)",
    filterPrefix: "VW_MST_BRANCH_ENTRY",
  },
  {
    key: "vw_mst_items",
    defaultTable: "dbo.VwMstItems",
    label: "Items (VwMstItems)",
    filterPrefix: "VW_MST_ITEMS",
  },
  // Power BI views (dbo.VW_MB_POWERBI_*)
  {
    key: "mb_powerbi_app_report",
    defaultTable: "dbo.VW_MB_POWERBI_APP_REPORT",
    label: "Power BI: APP report",
    filterPrefix: "MB_POWERBI_APP_REPORT",
  },
  {
    key: "mb_powerbi_apr_report",
    defaultTable: "dbo.VW_MB_POWERBI_APR_REPORT",
    label: "Power BI: APR report",
    filterPrefix: "MB_POWERBI_APR_REPORT",
  },
  {
    key: "mb_powerbi_branch_list",
    defaultTable: "dbo.VW_MB_POWERBI_BRANCH_LIST",
    label: "Power BI: Branch list",
    filterPrefix: "MB_POWERBI_BRANCH_LIST",
  },
  {
    key: "mb_powerbi_category_master",
    defaultTable: "dbo.VW_MB_POWERBI_CATEGORY_MASTER",
    label: "Power BI: Category master",
    filterPrefix: "MB_POWERBI_CATEGORY_MASTER",
  },
  {
    key: "mb_powerbi_cbs_with_git",
    defaultTable: "dbo.VW_MB_POWERBI_CBS_WITH_GIT",
    label: "Power BI: CBS with GIT",
    filterPrefix: "MB_POWERBI_CBS_WITH_GIT",
  },
  {
    key: "mb_powerbi_mis_supplier_sls_data",
    defaultTable: "dbo.VW_MB_POWERBI_MIS_SUPPLIER_SLS_DATA",
    label: "Power BI: MIS supplier sales",
    filterPrefix: "MB_POWERBI_MIS_SUPPLIER_SLS_DATA",
  },
  {
    key: "mb_powerbi_product_master",
    defaultTable: "dbo.VW_MB_POWERBI_PRODUCT_MASTER",
    label: "Power BI: Product master",
    filterPrefix: "MB_POWERBI_PRODUCT_MASTER",
  },
  {
    key: "mb_powerbi_prt_report",
    defaultTable: "dbo.VW_MB_POWERBI_PRT_REPORT",
    label: "Power BI: PRT report",
    filterPrefix: "MB_POWERBI_PRT_REPORT",
  },
  {
    key: "mb_powerbi_pur_qty_with_cost",
    defaultTable: "dbo.VW_MB_POWERBI_PUR_QTY_WITH_COST",
    label: "Power BI: Purchase qty & cost",
    filterPrefix: "MB_POWERBI_PUR_QTY_WITH_COST",
  },
  {
    key: "mb_powerbi_pur_report",
    defaultTable: "dbo.VW_MB_POWERBI_PUR_REPORT",
    label: "Power BI: Purchase report",
    filterPrefix: "MB_POWERBI_PUR_REPORT",
  },
  {
    key: "mb_powerbi_purxns_report",
    defaultTable: "dbo.VW_MB_POWERBI_PURXNS_REPORT",
    label: "Power BI: PUR xns report",
    filterPrefix: "MB_POWERBI_PURXNS_REPORT",
  },
  {
    key: "mb_powerbi_sls_article_report",
    defaultTable: "dbo.VW_MB_POWERBI_SLS_ARTICLE_REPORT",
    label: "Power BI: Sales article",
    filterPrefix: "MB_POWERBI_SLS_ARTICLE_REPORT",
  },
  {
    key: "mb_powerbi_sls_billcount",
    defaultTable: "dbo.VW_MB_POWERBI_SLS_BILLCOUNT",
    label: "Power BI: Sales bill count",
    filterPrefix: "MB_POWERBI_SLS_BILLCOUNT",
  },
  {
    key: "mb_powerbi_sls_report",
    defaultTable: "dbo.VW_MB_POWERBI_SLS_REPORT",
    label: "Power BI: Sales report",
    filterPrefix: "MB_POWERBI_SLS_REPORT",
  },
  {
    key: "mb_powerbi_slsxns_report",
    defaultTable: "dbo.VW_MB_POWERBI_SLSXNS_REPORT",
    label: "Power BI: Sales xns report",
    filterPrefix: "MB_POWERBI_SLSXNS_REPORT",
  },
  {
    key: "mb_powerbi_sti_report",
    defaultTable: "dbo.VW_MB_POWERBI_STI_REPORT",
    label: "Power BI: STI report",
    filterPrefix: "MB_POWERBI_STI_REPORT",
  },
  {
    key: "mb_powerbi_sto_report",
    defaultTable: "dbo.VW_MB_POWERBI_STO_REPORT",
    label: "Power BI: STO report",
    filterPrefix: "MB_POWERBI_STO_REPORT",
  },
  {
    key: "mb_powerbi_stock_report",
    defaultTable: "dbo.VW_MB_POWERBI_STOCK_REPORT",
    label: "Power BI: Stock report",
    filterPrefix: "MB_POWERBI_STOCK_REPORT",
  },
  {
    key: "mb_powerbi_supplier_pur_report",
    defaultTable: "dbo.VW_MB_POWERBI_SUPPLIER_PUR_REPORT",
    label: "Power BI: Supplier purchase",
    filterPrefix: "MB_POWERBI_SUPPLIER_PUR_REPORT",
  },
  {
    key: "mb_powerbi_vendor_master",
    defaultTable: "dbo.VW_MB_POWERBI_VENDOR_MASTER",
    label: "Power BI: Vendor master",
    filterPrefix: "MB_POWERBI_VENDOR_MASTER",
  },
];

module.exports.DATASET_KEYS = module.exports.DATASET_REGISTRY.map((r) => r.key);
