# TallyVision — Developer Handoff Document

**Version:** 3.0.0
**Date:** March 2026
**Repo:** https://github.com/Laaxxmm/Merger-Tally
**Stack:** Node.js + Express, better-sqlite3, Chart.js, Tailwind CSS, docx/pdfkit/exceljs
**Dashboard:** http://localhost:3456
**Tally Port:** 9000 (default)
**Total Source:** ~9,400 lines across 8 files

---

## 1. System Architecture (End-to-End)

```
+-------------------+                    +--------------------+
|   TALLY PRIME     |                    |   EXCEL FILES      |
|   (ERP System)    |                    |  (User Uploads)    |
+--------+----------+                    +---------+----------+
         |                                         |
   XML/HTTP:9000                           POST /api/upload
   UTF-16LE encoded                        (multer + xlsx)
         |                                         |
         v                                         v
+----------------------------------------------------------+
|                  server.js (2,979 lines)                  |
|                                                           |
|   TALLY PIPELINE              UPLOAD PIPELINE             |
|   +-----------------+         +---------------------+     |
|   | DataExtractor   |         | Excel Parser        |     |
|   | 12 monthly TB   |         | Revenue / Stock /   |     |
|   | Bare Collection |         | Billing / Direct    |     |
|   +---------+-------+         | Income categories   |     |
|             |                 +----------+----------+     |
|             v                            v                |
|   +--------------------------------------------+         |
|   |         SQLite Database (WAL)               |         |
|   |  17 tables: trial_balance, vouchers,        |         |
|   |  account_groups, excel_data, uploaded_files  |         |
|   +--------------------------------------------+         |
|             |                            |                |
|   +---------v----------+   +-------------v-----------+    |
|   | Dynamic TB Engine  |   | Upload Analytics        |    |
|   | buildLedgerGroupMap|   | pharma-analytics        |    |
|   | buildPLGroupSets   |   | closing-stock-analytics |    |
|   | computePLFlow      |   | direct-income-analytics |    |
|   +--------------------+   +-------------------------+    |
|             |                            |                |
|   +---------v----------------------------v-----------+    |
|   |           REPORT GENERATORS                      |    |
|   |  docx-generator.js  |  report-generator.js       |    |
|   |  (Word DOCX 794 ln) |  (PDF+Excel 535 ln)        |    |
|   +------------------------------------------------------+
|                          |                                |
+--------------------------v--------------------------------+
                           |
              +------------v-----------+
              |    dashboard.html      |
              |    (3,539 lines SPA)   |
              |    Chart.js + Tailwind |
              +------------------------+
```

---

## 2. File-by-File Guide

### `src/backend/server.js` (2,979 lines)

The main Express API server. Contains **four major subsystems:**

```
server.js
+-- Tally Sync & Connection (~200 lines)
|   POST /api/sync/start, GET /api/sync/progress, /api/status
|
+-- Dynamic TB Engine (~400 lines)
|   buildLedgerGroupMap(), buildPLGroupSets(), getGroupTree()
|   computePLFlow(), computeBSClosing(), getTBSupplement()
|
+-- Dashboard API Endpoints (~500 lines)
|   /api/dashboard/kpi, /monthly-trend, /group-breakdown
|   /trial-balance, /receivable-ageing, /payable-ageing
|
+-- Multi-Company & Geographic Filtering (~200 lines)
|   Company type/state/city/location filters on all endpoints
|   buildCompanyFilter(), geographic P&L rollups
|
+-- Excel Upload System (~600 lines)
|   POST /api/upload (multer + xlsx parser)
|   GET /api/upload/files, DELETE /api/upload/files/:id
|   GET /api/upload/pharma-analytics
|   GET /api/upload/closing-stock-analytics
|   GET /api/upload/direct-income-analytics
|
+-- CFO Report Data Builder (~500 lines)
|   buildCFOInsightsData() - gathers all data for reports
|   buildPharmaInsightsData() - pharma analytics for report
|   buildClosingStockInsightsData() - stock analytics for report
|   buildCFOActionItems() - auto-generated action items
|   generateNarrativeBullets() - executive summary text
|
+-- Report Download Endpoint (~100 lines)
    GET /api/reports/download?format=docx|xlsx|pdf
```

**Key engine functions:**
| Function | Purpose | Performance |
|----------|---------|-------------|
| `buildLedgerGroupMap(companyId)` | Maps ledger names to groups from TB | ~8ms |
| `buildPLGroupSets(companyId)` | Classifies P&L groups into 4 sets | Uses account_groups metadata |
| `getGroupTree(companyId, parent)` | Recursive group descendants | For drill-down navigation |
| `computePLFlow()` | Sums voucher amounts for a P&L group set | Core KPI computation |
| `computeBSClosing()` | TB opening + voucher movements for BS | Cash, Receivables, etc. |
| `parseStockRow(row)` | Normalizes Excel stock data rows | Handles format variations |
| `normalizeRevRow(row)` | Normalizes pharma billing rows | Handles clean/messy formats |

### `src/backend/docx-generator.js` (794 lines)

Word document generator for CFO Insights Report using the `docx` npm package.

```
docx-generator.js
+-- generateDocx(cfoData)          # Main entry, assembles all sections
+-- buildTitleSection()            # Report header with period/date
+-- buildExecutiveSummary()        # Section 1: KPIs + narrative bullets
+-- buildPLComparison()            # Section 2.1: P&L MoM/YoY table
+-- buildColumnarPL()              # Section 2.2: Geographic P&L
+-- buildRevenueConcentration()    # Section 2.3: Top revenue ledgers
+-- buildOpExTrend()               # Section 2.4: 6-month expense trend
+-- buildPharmaInsights()          # Section 2.5: Drug/doctor tables *NEW*
+-- buildStockHealth()             # Section 3: Full inventory section *NEW*
+-- buildCashPosition()            # Section 4.1: Cash & bank
+-- buildAgeingTable()             # Section 4.2/4.3: AR/AP ageing
+-- buildGSTSummary()              # Section 5.1: GST breakdown
+-- buildComplianceCalendar()      # Section 5.3: Upcoming deadlines
+-- buildActionItemsSection()      # Section 6: Priority action items *NEW*
```

**Dynamic section numbering:** Sections auto-renumber based on available data. If no closing stock data exists, Liquidity becomes Section 3 instead of 4.

### `src/backend/report-generator.js` (535 lines)

PDF and Excel report generators.

| Function | Output | Description |
|----------|--------|-------------|
| `generatePDF(cfoData)` | PDF buffer | CFO report as PDF using pdfkit |
| `generateExcel(cfoData)` | XLSX buffer | P&L + KPIs as Excel using exceljs |
| `fmtINR(value)` | String | Indian currency format (1,23,456.78) |
| `fmtLakhs(value)` | String | Lakhs notation (12.34 L / 1.23 Cr) |

### `src/backend/db/setup.js` (444 lines)

SQLite schema with **17 tables** and **6 migrations**.

```
DATABASE TABLES
+-----------------------------------------------+
| TALLY DATA (synced from Tally)                |
|  account_groups    - CoA hierarchy + metadata |
|  ledgers           - GL master list           |
|  trial_balance     - Monthly period balances  |
|  vouchers          - Transaction details      |
|  stock_summary     - Quarterly inventory      |
|  bills_outstanding - AR/AP with overdue days  |
|  gst_entries       - GST tax breakdown        |
|  cost_allocations  - Cost centre data         |
|  payroll_entries   - Payroll data             |
+-----------------------------------------------+
| UPLOAD DATA (from Excel files)                |
|  excel_data        - Parsed Excel row data    |
|  uploaded_files    - File metadata tracking   |
+-----------------------------------------------+
| SYSTEM TABLES                                 |
|  companies         - Company profiles + config|
|  app_settings      - Key-value config store   |
|  sync_log          - Sync audit trail         |
|  sync_months       - Tracks synced periods    |
|  licenses          - License stub (unused)    |
|  migrations        - Schema version tracking  |
+-----------------------------------------------+
```

**Key table: `excel_data`**
```sql
CREATE TABLE excel_data (
    id INTEGER PRIMARY KEY,
    company_id INTEGER,
    category TEXT,        -- 'revenue', 'closing_stock', 'direct_income'
    period_month TEXT,    -- '2026-02'
    row_data TEXT,        -- JSON blob of parsed Excel row
    file_id TEXT,         -- Links to uploaded_files
    created_at TEXT
)
```

### `src/backend/extractors/data-extractor.js` (730 lines)

Chunked extraction engine for Tally data.

```
Extraction Flow:
  extractChartOfAccounts()  --> 1 request   --> account_groups
  extractLedgers()          --> 1 request   --> ledgers
  extractTrialBalance()     --> 12 requests --> trial_balance (monthly)
  extractVouchers()         --> 12 requests --> vouchers (monthly, bare API)
  extractStockSummary()     --> 4 requests  --> stock_summary (quarterly)
  extractBillsOutstanding() --> 2 requests  --> bills_outstanding
  [optional] extractGstEntries()    --> 12 requests
  [optional] extractCostAllocations() --> 1 request
  [optional] extractPayroll()       --> 12 requests

  Total: ~32 requests per full sync (+ optional modules)
```

### `src/frontend/dashboard.html` (3,539 lines)

Single-page application with no framework.

```
Dashboard Sections:
+-- Header Bar (company filters, date range, connection status)
+-- KPI Grid (12 dynamic cards with click-through)
+-- Charts Row (3 doughnut charts)
+-- YTD Monthly Trend (bar + line chart)
+-- Tally Data Grid (Trial Balance, Ageing, Stock views)
+-- Analysis Overlay (pie + table + breadcrumb drill-down)
+-- Closing Stock Supplementary (6 KPI cards + 4 charts + 2 tables)
+-- Pharma Analytics Supplementary (charts + tables)
+-- File Manager Modal (drag-drop upload, file listing)
+-- Settings Modal (Tally config, sync controls)
+-- Report Download Controls
```

---

## 3. Multi-Company & Geographic System

```
Company Structure:
  company_type    = "Tally" | "Connected"
  company_state   = "Tamil Nadu" | "Karnataka" | "Telangana" | ...
  company_city    = "Chennai" | "Bangalore" | "Hyderabad" | ...
  company_location = "T Nagar" | "Koramangala" | "Jubilee Hills" | ...

Filter Cascade:
  Type --> State --> City --> Location

  "All" at any level includes everything below it.
  KPIs, charts, and reports aggregate across selected companies.
```

---

## 4. P&L / KPI Formulas

```
                                          Sign in DB
Revenue (Sales Accounts)               =  credit (positive)
Direct Incomes                         =  credit
Purchases                              =  debit  (negative)
Direct Expenses                        =  debit

Gross Profit  = Revenue + Direct Incomes + Purchases + Direct Expenses
Net Profit    = Gross Profit + Indirect Incomes + Indirect Expenses

Group Classification (buildPLGroupSets):
  account_groups WHERE bs_pl = 'PL'
  +-- dr_cr='C' + affects_gross_profit='Y' --> directCredit  (Revenue, Direct Income)
  +-- dr_cr='D' + affects_gross_profit='Y' --> directDebit   (Purchases, Direct Expenses)
  +-- dr_cr='C' + affects_gross_profit='N' --> indirectCredit (Indirect Income)
  +-- dr_cr='D' + affects_gross_profit='N' --> indirectDebit  (Indirect Expenses)
```

---

## 5. Critical Tally API Behaviors

| # | Behavior | Impact | Workaround |
|---|----------|--------|-----------|
| 1 | Collection API ignores `SVFROMDATE/SVTODATE` | Returns all-period data | Post-filter in JS by date |
| 2 | Purchase vouchers lack `AllLedgerEntries` expansion | Party names (BS) instead of P&L groups | Use TB data for Purchase amounts |
| 3 | SYSTEM Formulae crash certain companies | "Bad formula!" error | Bare Collection API (no filters) |
| 4 | UTF-16LE encoding mandatory | UTF-8 silently ignored | All requests/responses in UTF-16LE |
| 5 | Tally is single-threaded | HTTP blocks during exports | Suppress "offline" badge during sync |

---

## 6. Excel Upload Data Formats

### Pharma Revenue (category: `revenue`)
Two formats handled automatically:

**Clean format** (Bangalore/Chennai):
```
Bill No | Bill Date | Drug Name | Drug Mfg | Doctor Name | Qty | MRP | Amount | Cost | Profit
```

**Messy format** (Hyderabad):
```
Bill Date | Bill No | ... | Drug Name | Drug Mfg | HSN | Batch | Expiry | Pack | Qty | Free | Gross | Disc | Tax | Net
```

### Closing Stock (category: `closing_stock`)
```
Product Name | Manufacturer | Stockist | Batch | Expiry | Received | Qty | MRP Amount | Purchase Amount
```

**Point-in-time snapshot:** Only the latest month's data is used for KPIs/charts. Monthly comparison processes each month independently.

### Direct Income (category: `direct_income`)
```
Doctor Name | Amount | Date | ...
```

---

## 7. CFO Report Generation Pipeline

```
GET /api/reports/download?format=docx&fromDate=...&toDate=...&companyIds=...
    |
    v
buildCFOInsightsData()
    |-- Fetch KPIs (current, prior month, YTD)
    |-- Fetch P&L comparison data
    |-- Fetch geographic P&L breakdown
    |-- Fetch revenue concentration
    |-- Fetch operating expense trends (6 months)
    |-- Fetch AR/AP ageing
    |-- Fetch GST summary
    |-- buildPharmaInsightsData()     <-- From excel_data
    |-- buildClosingStockInsightsData() <-- From excel_data
    |-- buildCFOActionItems()          <-- Auto-generated flags
    |-- generateNarrativeBullets()     <-- Executive summary text
    |
    v
generateDocx(cfoData)  -->  Word buffer  -->  HTTP download
```

---

## 8. Version History

### v3.0.0 — March 2026 (Current)
- **Supplementary Excel Upload System** — File Manager with drag-drop, category management
- **Closing Stock Analysis Dashboard** — Expiry risk, slow-moving, supplier concentration
- **Pharma Sales Analytics** — Drug/doctor revenue/profit breakdowns
- **Direct Income Analytics** — Healthplix/clinic revenue parsing
- **Enhanced CFO Report (DOCX)** — 6 sections with pharma, inventory, action items
- **Dynamic section numbering** in reports (adapts to available data)
- **Multi-company geographic filters** (Type/State/City/Location)
- **KPI card improvements** — Chevron arrows, click-through to supplementary views
- **Chart x-axis decimal removal**
- Database: `excel_data` + `uploaded_files` tables, 3 new migrations

### v2.1.0 (FIX-23) — March 2026
- Bare Collection API for vouchers (crash-proof)
- TB-based monthly trend (fixes Purchase understating)
- 12 monthly requests per sync
- GST/Payroll: fetch-all-then-filter pattern

### v2.0.0 — March 2026
- Dynamic TB engine (in-memory, no SQL JOINs)
- Redesigned dashboard with doughnut charts
- GP/NP analysis with drill-down
- Hybrid TB + voucher KPI computation

### v1.0.0 — March 2026
- Initial release with basic extraction and dashboard

---

## 9. Environment & Configuration

| Setting | Default | Location |
|---------|---------|----------|
| Tally host | `localhost` | `app_settings.tally_host` |
| Tally port | `9000` | `app_settings.tally_port` |
| Dashboard port | `3456` | `app_settings.dashboard_port` |
| DB path | `data/tallyvision.db` | `setup.js` |
| Upload dir | `data/uploads/` | `server.js` (multer config) |

---

## 10. Dependencies

| Package | Purpose |
|---------|---------|
| `express` | HTTP server + REST API |
| `better-sqlite3` | Synchronous SQLite |
| `fast-xml-parser` | Tally XML parsing |
| `cors` | Cross-origin requests |
| `multer` | File upload handling |
| `xlsx` | Excel file parsing |
| `docx` | Word document generation |
| `pdfkit` | PDF generation |
| `exceljs` | Excel report generation |
| `node-cron` | Scheduled sync (imported, not yet active) |

**Frontend (CDN):** Chart.js v4, Tailwind CSS, Font Awesome

---

## 11. Development Tips

### Running locally
```bash
npm start                    # Start server on port 3456
node src/backend/server.js   # Same thing
```

### Adding a new upload category
1. Add category constant in `server.js` POST `/api/upload` handler
2. Add row parser for the new Excel format
3. Add analytics endpoint (e.g., `/api/upload/new-category-analytics`)
4. Add section builder in `docx-generator.js` if needed for CFO report
5. Wire into `buildCFOInsightsData()` and `generateDocx()` children array

### Adding a new CFO report section
1. Create `buildNewSection(data, sectionNumber)` in `docx-generator.js`
2. Add data gatherer in `buildCFOInsightsData()` in `server.js`
3. Wire into `generateDocx()` children array with dynamic numbering
4. Update section counter variables (`sn`, `nextSn`, etc.)

---

*Document generated: March 2026 — covers v1.0.0 through v3.0.0*
