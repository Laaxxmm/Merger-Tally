# TallyVision

**MIS Dashboard & Analytics Platform for Tally Prime**

TallyVision combines real-time Tally financial data with supplementary Excel uploads (pharma billing, closing stock, revenue reports) to deliver a comprehensive MIS dashboard, interactive analytics, and automated CFO-grade reports — all running locally on your machine.

---

## How It Works

```
 +------------------+          +---------------------+
 |   Tally Prime    |          |   Excel Uploads     |
 |   (XML/HTTP)     |          |  (Drag & Drop UI)   |
 +--------+---------+          +---------+-----------+
          |                              |
    XML over port 9000          File Manager (categories)
          |                              |
          v                              v
 +------------------------------------------------+
 |              TallyVision Server                 |
 |                                                 |
 |  +------------------+  +---------------------+  |
 |  | Tally Sync Engine|  | Excel Parser Engine |  |
 |  | (12 monthly      |  | (Revenue, Stock,    |  |
 |  |  TB chunks)      |  |  Billing, Direct    |  |
 |  +--------+---------+  |  Income)            |  |
 |           |             +---------+-----------+  |
 |           v                       v              |
 |  +------------------------------------------+   |
 |  |         SQLite Database                   |   |
 |  |  (tallyvision.db - WAL mode)              |   |
 |  +------------------------------------------+   |
 |           |                                      |
 |  +------------------------------------------+   |
 |  |     Dynamic TB Engine + Analytics         |   |
 |  |  (In-memory P&L, KPIs, Drill-downs)      |   |
 |  +------------------------------------------+   |
 |           |                                      |
 |  +------------------------------------------+   |
 |  |     Report Generator                      |   |
 |  |  (Word DOCX / Excel / PDF)               |   |
 |  +------------------------------------------+   |
 +------------------------+------------------------+
                          |
                          v
            +----------------------------+
            |   Web Dashboard (SPA)      |
            |   http://localhost:3456     |
            +----------------------------+
```

---

## Dashboard Layout

```
+------------------------------------------------------------------------+
|  HEADER:  TallyVision Logo  |  Type  State  City  Location  |  Date   |
+------------------------------------------------------------------------+
|                                                                        |
|  +----------+  +----------+  +----------+  +----------+  +----------+ |
|  | TOTAL    |  | GROSS    |  | NET      |  | CASH &   |  | CLOSING  | |
|  | REVENUE  |  | PROFIT   |  | PROFIT   |  | BANK     |  | STOCK    | |
|  | 19.25 Cr |  | 5.22 Cr  |  | 90.16 L  |  | 2.27 Cr  |  | 1.04 Cr | |
|  +----+-----+  +----------+  +----------+  +----------+  +----+-----+ |
|       |                                                        |       |
|  +----+-----+  +----------+  +----------+  +----------+       |       |
|  | SALES    |  | DIRECT   |  | INDIRECT |  | PURCHASE |       |       |
|  | 8.24 Cr  |  | INCOME   |  | INCOME   |  | 7.53 Cr  |       |       |
|  +----------+  | 11.01 Cr |  | 11.83 L  |  +----------+       |       |
|                +----------+  +----------+                      |       |
|  +----------+  +----------+                                    |       |
|  | DIRECT   |  | INDIRECT |    Click any KPI card              |       |
|  | EXPENSES |  | EXPENSES |    to drill down into              |       |
|  | 6.93 Cr  |  | 4.44 Cr  |    detailed analysis               |       |
|  +----------+  +----------+                                    |       |
|                                                                |       |
|  +-----------------------+  +--------------------+             |       |
|  | Top Revenue           |  | Top Direct Expenses|             |       |
|  | [===== Doughnut =====]|  | [=== Doughnut ====]|             |       |
|  +-----------------------+  +--------------------+             |       |
|                                                                |       |
|  +-----------------------------------------------------+      |       |
|  | YTD Monthly Trend (Revenue vs Expenses + GP/NP)      |      |       |
|  | [============== Bar + Line Chart =================]  |      |       |
|  +-----------------------------------------------------+      |       |
|                                                                |       |
+----------------------------------------------------------------+-------+
          |                                                      |
          v                                                      v
  +---------------------------+                  +-------------------------------+
  |  DRILL-DOWN OVERLAY       |                  |  CLOSING STOCK ANALYSIS       |
  |  Pie chart + Table        |                  |  Expiry Risk, Slow-Moving,    |
  |  Breadcrumb navigation    |                  |  Stockist/Manufacturer charts |
  |  Multi-level group        |                  |  Tables with batch details    |
  |  hierarchy                |                  +-------------------------------+
  +---------------------------+
```

---

## Features

### Core Financial Dashboard
| Feature | Description |
|---------|-------------|
| **12 KPI Cards** | Revenue, GP, NP, Cash, Sales, Purchases, Direct/Indirect Income & Expenses, Closing Stock |
| **Interactive Charts** | Doughnut charts for Revenue, Direct & Indirect Expenses with click-through |
| **YTD Trend** | Monthly bar chart with Revenue vs Expenses + GP/NP trend lines |
| **Drill-Down** | Click any KPI or chart segment for pie + table with breadcrumb group navigation |
| **Multi-Company** | Geographic filters (Type, State, City, Location) for multi-branch analytics |
| **Date Range** | Flexible period selector with year-to-date and custom date ranges |

### Supplementary Analytics (Excel Uploads)

```
+-------------------------------------------+
|          FILE MANAGER                     |
|  +-------------------------------------+ |
|  | Drag & Drop Zone                     | |
|  |  [Drop Excel files here]            | |
|  +-------------------------------------+ |
|                                           |
|  Categories:                              |
|  +----------+ +----------+ +----------+  |
|  | Revenue  | | Closing  | | Direct   |  |
|  | (Pharma  | | Stock    | | Income   |  |
|  |  billing)| | (Expiry  | | (Health- |  |
|  |          | |  analysis| |  plix)   |  |
|  +----------+ +----------+ +----------+  |
|                                           |
|  Uploaded Files Table:                    |
|  File Name | Category | Period | Actions  |
+-------------------------------------------+
```

| Module | Data Source | Analytics Provided |
|--------|-----------|-------------------|
| **Pharma Revenue** | Monthly billing Excel files | Drug revenue/profit rankings, doctor revenue, bill analysis |
| **Closing Stock** | Stock inventory Excel files | Expiry risk, slow-moving inventory, stockist/manufacturer concentration |
| **Direct Income** | Healthplix/clinic reports | Revenue per branch, doctor-wise income |
| **Revenue (General)** | Branch-wise billing data | Location-wise revenue breakdowns |

### Closing Stock Analysis Dashboard

```
+------------------------------------------------------------------------+
|  As at February 2026 * 2 months uploaded                               |
+------------------------------------------------------------------------+
|  +----------+  +----------+  +----------+  +----------+  +----------+ |
|  | Total    |  | Purchase |  | Margin   |  | Active   |  | Total    | |
|  | Stock    |  | Value    |  |   %      |  | SKUs     |  | Batches  | |
|  | (MRP)    |  |          |  |          |  |          |  |          | |
|  +----------+  +----------+  +----------+  +----------+  +----------+ |
|                                                                        |
|  +---------------------------+  +-----------------------------------+ |
|  | Expiry Risk (Pie)         |  | Stock by Manufacturer (Bar)       | |
|  |   Safe / Near-Expiry /    |  |   Top 10 manufacturers by value   | |
|  |   Expired breakdown       |  |                                   | |
|  +---------------------------+  +-----------------------------------+ |
|                                                                        |
|  +---------------------------+  +-----------------------------------+ |
|  | Monthly Comparison (Bar)  |  | Top Stockists (Bar)               | |
|  |   Stock value across      |  |   Top 10 stockists by value       | |
|  |   uploaded months         |  |                                   | |
|  +---------------------------+  +-----------------------------------+ |
|                                                                        |
|  +------------------------------------------------------------------+ |
|  | Expired Batches Table                                             | |
|  | Product | Manufacturer | Batch | Expiry | Qty | MRP Value        | |
|  +------------------------------------------------------------------+ |
|                                                                        |
|  +------------------------------------------------------------------+ |
|  | Slow-Moving Inventory Table (received > 1 year ago)               | |
|  | Product | Manufacturer | Received | Qty | Value                  | |
|  +------------------------------------------------------------------+ |
+------------------------------------------------------------------------+
```

### CFO Insights Report (Word DOCX)

One-click download of a professional CFO-grade report with 6 sections:

```
+------------------------------------------------------------------+
|                    CFO Insights Report                            |
|                    All Companies                                  |
|                    Period: Feb 2026                                |
+------------------------------------------------------------------+
|                                                                    |
|  1. EXECUTIVE SUMMARY                                             |
|     Revenue, NP, Cash KPIs + narrative bullets                    |
|     + Expired stock alerts, near-expiry warnings                  |
|     + Pharma sales highlights                                     |
|                                                                    |
|  2. PROFITABILITY & OPERATIONS                                    |
|     2.1 P&L Comparison (MoM + YoY)                               |
|     2.2 Geographic P&L Breakdown                                  |
|     2.3 Revenue Concentration (Top 5)                             |
|     2.4 Operating Expense Trends (6 months)                       |
|     2.5 Pharma Sales Insights *NEW*                               |
|         - Drug revenue & profit rankings                          |
|         - Doctor-wise revenue                                     |
|                                                                    |
|  3. INVENTORY & STOCK HEALTH *NEW*                                |
|     3.1 Stock Position Summary                                    |
|     3.2 Expiry Risk Analysis (safe/near-expiry/expired)           |
|     3.3 Slow-Moving Inventory                                     |
|     3.4 Supplier Concentration                                    |
|                                                                    |
|  4. LIQUIDITY & WORKING CAPITAL                                   |
|     Cash Position, AR Ageing, AP Ageing                           |
|                                                                    |
|  5. STATUTORY & TAX COMPLIANCE                                    |
|     GST Summary, TDS/TCS, Compliance Calendar                    |
|                                                                    |
|  6. KEY ACTION ITEMS *NEW*                                        |
|     Auto-generated with priority flags:                           |
|     [HIGH] Expired stock write-off review                         |
|     [HIGH] Near-expiry clearance pricing                          |
|     [MED]  Slow-moving inventory liquidation                      |
|     [MED]  AR overdue recovery escalation                         |
|                                                                    |
+------------------------------------------------------------------+
```

### Financial Reports & Statements
| Report | Formats | Description |
|--------|---------|-------------|
| **CFO Insights** | DOCX (Word) | Full narrative report with tables and action items |
| **Trial Balance** | View + Excel | Monthly period-end balances |
| **AR Ageing** | View + Excel/PDF | Debtor bills with 0-30/31-60/61-90/90+ day buckets |
| **AP Ageing** | View + Excel/PDF | Creditor bills with ageing |
| **Stock Summary** | View | Inventory with opening/closing quantities |
| **P&L Statement** | Excel/PDF | Columnar P&L by geography |

### Data Sync Engine
- **One-click sync** from the Settings panel
- **Smart chunking** — TB extracted month-by-month (12 requests/year)
- **Bare Collection API** — No SYSTEM Formulae (crash-proof)
- **Force Resync** option for full re-extraction
- **Live progress bar** with status updates

---

## Requirements

- **Node.js** v18 or later
- **Tally Prime** running with XML/HTTP server enabled (port 9000)
- Both Tally and TallyVision on the same machine (or LAN-accessible)

### Tally Configuration
1. Open Tally Prime
2. Press **F12** > **Connectivity**
3. Set **Enable ODBC / XML Server** to **Yes**
4. Default port: **9000**

---

## Installation

```bash
# Clone the repository
git clone https://github.com/Laaxxmm/Merger-Tally.git
cd Merger-Tally

# Install dependencies
npm install

# Initialize the database
npm run setup-db

# Start the server
npm start
```

Dashboard opens at **http://localhost:3456**

---

## Quick Start

```
Step 1                Step 2              Step 3              Step 4
+----------+         +----------+        +-----------+       +----------+
| Start    |  --->   | Open     | --->   | Click     | --->  | Explore  |
| Tally    |         | Dashboard|        | Sync in   |       | KPIs,    |
| Prime    |         | :3456    |        | Settings  |       | Charts,  |
+----------+         +----------+        +-----------+       | Reports  |
                                                              +----------+
                                               |
                                               v
                                         +-----------+
                                         | Upload    |
                                         | Excel     |
                                         | files via |
                                         | File Mgr  |
                                         +-----------+
```

1. **Start Tally Prime** with companies open
2. **Run** `npm start` — server on port 3456
3. **Open** http://localhost:3456
4. **Configure & Sync** via Settings (Tally host, port, fiscal dates, company)
5. **Upload Excel files** via File Manager for supplementary analytics
6. **Download Reports** — CFO Insights (Word), Excel, PDF from the Reports dropdown

---

## Project Structure

```
TallyVision_2.0/
+-- package.json
+-- README.md
+-- HANDOFF.md
+-- TODO.md
+-- src/
|   +-- backend/
|   |   +-- server.js                 # Express API + Dynamic TB + Upload handlers (2,979 lines)
|   |   +-- docx-generator.js         # CFO Word report builder (794 lines)
|   |   +-- report-generator.js       # PDF + Excel report engine (535 lines)
|   |   +-- tally-connector.js        # TCP/XML communication with Tally (178 lines)
|   |   +-- run-extraction.js         # CLI extraction runner
|   |   +-- db/
|   |   |   +-- setup.js              # SQLite schema (17 tables, migrations) (444 lines)
|   |   +-- extractors/
|   |       +-- xml-templates.js      # TDL XML templates for Tally (213 lines)
|   |       +-- data-extractor.js     # Chunked extraction engine (730 lines)
|   +-- frontend/
|       +-- dashboard.html            # Single-page app (3,539 lines)
+-- data/
|   +-- tallyvision.db               # SQLite database (auto-created)
|   +-- uploads/                      # Uploaded Excel files (organized by company/category)
+-- .claude/
    +-- launch.json                   # Dev server config
```

---

## Architecture

```
+-----------------+        +------------------+
|  TALLY PRIME    |        |  EXCEL FILES     |
|  (ERP System)   |        |  (User Uploads)  |
+--------+--------+        +--------+---------+
         |                          |
   XML/HTTP:9000            POST /api/upload
         |                          |
+--------v--------------------------v---------+
|            EXPRESS REST API                  |
|                                             |
|  Tally Endpoints       Upload Endpoints     |
|  /api/dashboard/*      /api/upload/*        |
|  /api/sync/*           /api/upload/files    |
|  /api/reports/*        /api/upload/pharma-* |
|                        /api/upload/closing-*|
|                                             |
|  +---------------------------------------+  |
|  |         DYNAMIC TB ENGINE             |  |
|  |  buildLedgerGroupMap()                |  |
|  |  buildPLGroupSets()                   |  |
|  |  computePLFlow() / computeBSClosing() |  |
|  +---------------------------------------+  |
|                                             |
|  +---------------------------------------+  |
|  |         REPORT GENERATORS             |  |
|  |  CFO Word (docx-generator.js)         |  |
|  |  PDF / Excel (report-generator.js)    |  |
|  +---------------------------------------+  |
+---------------------+-----------------------+
                      |
         +------------v-----------+
         |    SQLite Database     |
         |    (17 tables)         |
         |                        |
         |  Tally Data:           |
         |    trial_balance       |
         |    vouchers            |
         |    account_groups      |
         |    bills_outstanding   |
         |    stock_summary       |
         |                        |
         |  Upload Data:          |
         |    excel_data          |
         |    uploaded_files      |
         |                        |
         |  System:               |
         |    companies           |
         |    app_settings        |
         |    sync_log            |
         +------------------------+
```

---

## API Reference

### Dashboard KPIs & Trends
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/dashboard/kpi` | All KPIs: GP, NP, Revenue, Cash, Margins |
| GET | `/api/dashboard/monthly-trend` | Monthly Revenue vs Expenses (TB-based) |
| GET | `/api/dashboard/top-revenue` | Top 10 revenue sources |
| GET | `/api/dashboard/top-direct-expenses` | Top direct expense ledgers |
| GET | `/api/dashboard/top-indirect-expenses` | Top indirect expense ledgers |

### Drill-Down & Breakdown
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/dashboard/group-breakdown` | Hierarchical group drill-down |
| GET | `/api/dashboard/ledger-breakdown` | Drill-down by classType or groupRoot |
| GET | `/api/dashboard/item-monthly-trend` | Per-item YTD monthly trend |

### Financial Statements
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/dashboard/trial-balance` | Period trial balance |
| GET | `/api/dashboard/receivable-ageing` | Debtor ageing with day buckets |
| GET | `/api/dashboard/payable-ageing` | Creditor ageing |
| GET | `/api/dashboard/stock-summary` | Inventory valuation |

### Excel Upload & Analytics
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/upload` | Upload Excel file with company/category/period |
| GET | `/api/upload/files` | List uploaded files with metadata |
| DELETE | `/api/upload/files/:id` | Delete an uploaded file |
| GET | `/api/upload/pharma-analytics` | Drug/doctor revenue & profit analytics |
| GET | `/api/upload/closing-stock-analytics` | Expiry, slow-moving, supplier analysis |
| GET | `/api/upload/direct-income-analytics` | Branch/doctor income breakdowns |

### Reports
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/reports/download?format=docx` | CFO Insights Word report |
| GET | `/api/reports/download?format=xlsx` | Excel report |
| GET | `/api/reports/download?format=pdf` | PDF report |

### Sync & Settings
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/sync/start` | Start Tally data extraction |
| GET | `/api/sync/progress` | Poll sync progress |
| GET | `/api/status` | Tally connection status |
| GET/POST | `/api/settings` | Read/write app settings |
| GET | `/api/companies` | List synced companies |

---

## Tech Stack

| Component | Technology |
|-----------|-----------|
| Backend | Node.js + Express |
| Database | SQLite via better-sqlite3 (WAL mode) |
| XML Parsing | fast-xml-parser |
| Reports | docx (Word), pdfkit (PDF), exceljs (Excel) |
| Frontend | Vanilla JS, Tailwind CSS (CDN) |
| Charts | Chart.js v4 (CDN) |
| File Upload | multer + xlsx parser |
| Icons | Font Awesome (CDN) |

---

## Data Privacy

All data stays on your local machine:
- Local SQLite database (`data/tallyvision.db`)
- No outbound internet connections
- No cloud accounts or API keys required
- Runs entirely offline after `npm install`

---

## Supported Tally Versions

| Version | Status |
|---------|--------|
| Tally Prime (Release 4+) | Fully supported |
| Tally Prime Gold | Fully supported |
| Tally ERP 9 | Basic support |

---

## License

MIT
