# TallyVision 2.0 - Project Roadmap & Status

**Last Updated:** March 2026 | **Current Version:** 3.0.0

---

## Feature Completion Overview

```
 FEATURE STATUS DASHBOARD
 ========================

 Core Platform          [####################] 100%  COMPLETE
 Tally Integration      [####################] 100%  COMPLETE
 Dashboard UI           [####################] 100%  COMPLETE
 Excel Upload System    [####################] 100%  COMPLETE
 CFO Report (DOCX)      [####################] 100%  COMPLETE
 PDF/Excel Reports      [################----]  80%  IN PROGRESS
 Multi-Company          [####################] 100%  COMPLETE
 Pharma Analytics       [####################] 100%  COMPLETE
 Stock Analytics        [####################] 100%  COMPLETE
 Scheduled Sync         [####----------------]  20%  PLANNED
 User Authentication    [--------------------]   0%  PLANNED
 Cloud Deployment       [--------------------]   0%  PLANNED

 Overall Progress:      [###############-----]  75%
```

---

## Completed Features

### v3.0.0 (Current Release - March 2026)

```
 +------------------------------------------------------------------+
 |                    v3.0.0 FEATURE MAP                             |
 +------------------------------------------------------------------+
 |                                                                    |
 |  SUPPLEMENTARY EXCEL UPLOAD SYSTEM                                |
 |  +--------------------+  +---------------------+  +-----------+  |
 |  | File Manager       |  | Category System     |  | Parser    |  |
 |  | - Drag & drop      |  | - revenue           |  | - Clean   |  |
 |  | - Multi-file       |  | - closing_stock     |  | - Messy   |  |
 |  | - Delete/manage    |  | - direct_income     |  | - Auto    |  |
 |  +--------------------+  +---------------------+  +-----------+  |
 |                                                                    |
 |  CLOSING STOCK ANALYSIS           PHARMA SALES ANALYTICS          |
 |  +-------------------------+      +-------------------------+     |
 |  | - Expiry risk (3 tiers) |      | - Drug revenue/profit   |     |
 |  | - Slow-moving detection |      | - Doctor revenue        |     |
 |  | - Supplier concentration|      | - Bill analytics        |     |
 |  | - 6 KPI cards + charts  |      | - Margin analysis       |     |
 |  +-------------------------+      +-------------------------+     |
 |                                                                    |
 |  ENHANCED CFO REPORT (DOCX)                                      |
 |  +------------------------------------------------------------+  |
 |  | Sec 1: Executive Summary (enhanced with supplementary)     |  |
 |  | Sec 2: Profitability + 2.5 Pharma Sales Insights           |  |
 |  | Sec 3: Inventory & Stock Health (NEW - expiry/slow/suppl)  |  |
 |  | Sec 4: Liquidity & Working Capital                         |  |
 |  | Sec 5: Statutory & Tax Compliance                          |  |
 |  | Sec 6: Key Action Items (NEW - auto-generated)             |  |
 |  +------------------------------------------------------------+  |
 |                                                                    |
 |  OTHER IMPROVEMENTS                                               |
 |  - Multi-company geographic filters (Type/State/City/Location)   |
 |  - Dynamic section numbering in reports                          |
 |  - KPI card chevron arrows + click-through navigation            |
 |  - Chart x-axis decimal removal                                  |
 |  - Closing stock snapshot logic (latest month, not cumulative)   |
 |  - Direct income analytics dashboard                             |
 +------------------------------------------------------------------+
```

### v2.1.0 (FIX-23)
- [x] Bare Collection API for vouchers (crash-proof extraction)
- [x] TB-based monthly trend (fixes Purchase understating)
- [x] 12 monthly requests per sync cycle
- [x] GST/Payroll: fetch-all-then-filter pattern

### v2.0.0
- [x] Dynamic TB engine (in-memory, no SQL JOINs, ~8ms queries)
- [x] Redesigned dashboard with doughnut charts
- [x] GP/NP analysis with drill-down navigation
- [x] Hybrid TB + voucher KPI computation

### v1.0.0
- [x] Initial Tally data extraction (Chart of Accounts, Ledgers, TB, Vouchers)
- [x] SQLite database with WAL mode
- [x] Basic dashboard with KPI cards
- [x] Connection status monitoring

---

## Known Issues & Limitations

```
 ISSUE TRACKER
 =============

 PRIORITY   ISSUE                                    STATUS
 --------   -----                                    ------
 [HIGH]     Purchase vouchers lack P&L expansion     WORKAROUND (use TB data)
 [HIGH]     Tally SYSTEM Formulae crash some DBs     WORKAROUND (Bare API)
 [MEDIUM]   PDF report missing supplementary data    TODO
 [MEDIUM]   Excel report missing supplementary data  TODO
 [LOW]      node-cron imported but not active         DEFERRED
 [LOW]      Licenses table unused                     DEFERRED
 [LOW]      TDS section is placeholder only           DEFERRED
 [LOW]      Audit status section is placeholder       DEFERRED
```

### Detail on Workarounds

| # | Issue | Root Cause | Current Workaround |
|---|-------|-----------|-------------------|
| 1 | Purchase vouchers missing P&L groups | Tally API returns BS ledgers (party names) instead of P&L groups in `AllLedgerEntries` | Use Trial Balance data for Purchase amounts instead of voucher aggregation |
| 2 | SYSTEM Formulae crashes | Certain Tally company DBs reject formula-based queries | Bare Collection API with no filters — fetch all, filter in JS |
| 3 | Collection API ignores date filters | `SVFROMDATE`/`SVTODATE` not respected | Post-filter results in JavaScript by date range |
| 4 | UTF-16LE encoding required | Tally silently ignores UTF-8 requests | All XML requests/responses encoded as UTF-16LE |

---

## Pending Tasks (TODO)

### High Priority

```
 +---------------------------------------------------------------+
 |  HIGH PRIORITY TASKS                                          |
 +---------------------------------------------------------------+
 |                                                                 |
 |  1. PDF Report Enhancement                                    |
 |     +-- Add pharma sales section to PDF output                |
 |     +-- Add closing stock section to PDF output               |
 |     +-- Add action items section to PDF output                |
 |     +-- Match DOCX report structure (6 sections)              |
 |                                                                 |
 |  2. Excel Report Enhancement                                  |
 |     +-- Add pharma analytics sheet                            |
 |     +-- Add closing stock analytics sheet                     |
 |     +-- Add action items sheet                                |
 |                                                                 |
 |  3. Direct Income Dashboard Integration                       |
 |     +-- Wire direct_income analytics into CFO report          |
 |     +-- Add Healthplix/clinic revenue section to DOCX         |
 |     +-- Create dashboard supplementary view                   |
 |                                                                 |
 +---------------------------------------------------------------+
```

### Medium Priority

- [ ] **Scheduled Auto-Sync** - Activate `node-cron` for automatic Tally sync at configurable intervals
- [ ] **Data Validation on Upload** - Warn users about missing columns, invalid dates, or suspicious values in Excel uploads
- [ ] **Export Dashboard as PDF** - One-click PDF export of the current dashboard view with all charts
- [ ] **Comparison Reports** - Side-by-side comparison of two periods (e.g., Feb vs Jan, Q4 vs Q3)
- [ ] **Budget vs Actual** - Upload budget data and compare against Tally actuals

### Low Priority

- [ ] **User Authentication** - Login system for multi-user access
- [ ] **Cloud Deployment** - Docker containerization + cloud hosting support
- [ ] **Email Reports** - Scheduled email delivery of CFO reports
- [ ] **TDS Section** - Complete TDS compliance section in reports (currently placeholder)
- [ ] **Audit Status** - Complete audit status section in reports (currently placeholder)
- [ ] **Dark Mode** - Dashboard theme toggle
- [ ] **Mobile Responsive** - Optimize dashboard for tablet/mobile viewing

---

## Future Roadmap

```
 ROADMAP TIMELINE
 ================

 Q1 2026 (DONE)
 +------------------------------------------------------------------+
 | v1.0  Basic extraction + dashboard                               |
 | v2.0  Dynamic TB engine + redesigned dashboard                   |
 | v2.1  Bare Collection API + crash-proof extraction               |
 | v3.0  Supplementary uploads + enhanced CFO report                |
 +------------------------------------------------------------------+
                                    |
                                    v
 Q2 2026 (PLANNED)
 +------------------------------------------------------------------+
 | v3.1  PDF/Excel report parity with DOCX                         |
 | v3.2  Scheduled auto-sync + data validation                     |
 | v3.3  Comparison reports + budget vs actual                      |
 +------------------------------------------------------------------+
                                    |
                                    v
 Q3 2026 (PLANNED)
 +------------------------------------------------------------------+
 | v4.0  User authentication + multi-tenant support                 |
 | v4.1  Cloud deployment (Docker + CI/CD)                          |
 | v4.2  Email report delivery                                      |
 +------------------------------------------------------------------+
                                    |
                                    v
 Q4 2026 (PLANNED)
 +------------------------------------------------------------------+
 | v5.0  Mobile responsive dashboard                                |
 | v5.1  AI-powered insights (trend prediction, anomaly detection)  |
 | v5.2  Multi-branch consolidation                                 |
 +------------------------------------------------------------------+
```

---

## Architecture Decisions Log

| Date | Decision | Rationale |
|------|----------|-----------|
| Mar 2026 | SQLite over PostgreSQL | Single-user desktop app, no network DB needed |
| Mar 2026 | No frontend framework | Dashboard is a single SPA, complexity doesn't warrant React/Vue |
| Mar 2026 | In-memory TB engine over SQL JOINs | ~8ms query time vs ~200ms with complex SQL joins |
| Mar 2026 | Bare Collection API | SYSTEM Formulae crash on some Tally DBs |
| Mar 2026 | Snapshot logic for closing stock | Prevents duplicate accumulation across months |
| Mar 2026 | Dynamic section numbering in DOCX | Sections are conditional; prevents gaps in numbering |
| Mar 2026 | `docx` npm package over raw XML | Faster development, type-safe, well-maintained |

---

## Contributing

```
 DEVELOPMENT WORKFLOW
 ====================

 1. Clone repo
    git clone https://github.com/Laaxxmm/Merger-Tally.git

 2. Install dependencies
    npm install

 3. Start Tally Prime on port 9000

 4. Run server
    npm start

 5. Open dashboard
    http://localhost:3456

 6. Make changes and test

 7. Push to master
    git add <files>
    git commit -m "feat: description"
    git push origin master
```

### Key Files to Know

```
 src/
 +-- backend/
 |   +-- server.js              # 2,979 lines - Main API server
 |   +-- docx-generator.js      #   794 lines - Word report generator
 |   +-- report-generator.js    #   535 lines - PDF/Excel generators
 |   +-- db/
 |   |   +-- setup.js           #   444 lines - Database schema
 |   +-- extractors/
 |       +-- data-extractor.js  #   730 lines - Tally data extraction
 +-- frontend/
     +-- dashboard.html         # 3,539 lines - Single-page dashboard
```

---

*Document generated: March 2026 — TallyVision v3.0.0*
