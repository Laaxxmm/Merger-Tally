/**
 * TallyVision - REST API Server (v4 - Dynamic TB, Optimized)
 * In-memory ledger→group mapping for fast voucher aggregation
 */

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const { initDatabase, getDbPath, DB_DIR } = require('./db/setup');
const { TallyConnector } = require('./tally-connector');
const { DataExtractor } = require('./extractors/data-extractor');

const app = express();
app.use(cors());
app.use(express.json());

// Serve frontend
app.use(express.static(path.join(__dirname, '..', 'frontend')));
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'frontend', 'dashboard.html'));
});

// Initialize database
const db = initDatabase();

// File upload setup
const UPLOAD_DIR = path.join(DB_DIR, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const uploadTemp = path.join(UPLOAD_DIR, '_temp');
if (!fs.existsSync(uploadTemp)) fs.mkdirSync(uploadTemp, { recursive: true });
const upload = multer({
    dest: uploadTemp,
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (['.xlsx', '.xls'].includes(ext)) cb(null, true);
        else cb(new Error('Only .xlsx and .xls files are allowed'));
    }
});

// State
let syncInProgress = false;
let syncProgress = null;

// Helper: get/set setting
function getSetting(key) {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
    return row ? row.value : null;
}
function setSetting(key, value) {
    db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run(key, value, new Date().toISOString());
}

// ============================================================
//  DYNAMIC TB ENGINE (Optimized - in-memory lookups)
// ============================================================

// ============================================================
//  MULTI-COMPANY ID HELPERS
// ============================================================

/** Build SQL placeholder string for an array of IDs: [1,2,3] → "?,?,?" */
function idPh(ids) { return ids.map(() => '?').join(','); }

/**
 * Resolve company IDs from geographic filters.
 * Any omitted/empty filter is treated as "All" for that dimension.
 */
function resolveCompanyIds(state, city, location, type) {
    let q = 'SELECT id FROM companies WHERE is_active = 1';
    const params = [];
    if (state)    { q += ' AND state = ?';       params.push(state); }
    if (city)     { q += ' AND city = ?';        params.push(city); }
    if (location) { q += ' AND location = ?';    params.push(location); }
    if (type && type !== 'All') { q += ' AND entity_type = ?'; params.push(type); }
    return db.prepare(q).all(...params).map(r => r.id);
}

/**
 * Extract array of company IDs from a request.
 * Priority: companyIds (CSV) > companyId (single) > geographic filters
 * Returns null if no usable filter found.
 */
function resolveIds(req) {
    const { companyId, companyIds, state, city, location, type } = req.query;
    if (companyIds) return companyIds.split(',').map(Number).filter(Boolean);
    if (companyId)  return [Number(companyId)];
    if (state !== undefined || city !== undefined || location !== undefined || type !== undefined) {
        const ids = resolveCompanyIds(state || '', city || '', location || '', type || 'All');
        return ids.length ? ids : null;
    }
    return null;
}

// ============================================================
//  DYNAMIC TB ENGINE (Optimized - in-memory lookups)
// ============================================================

// ── Date helpers for CFO Insights ──
function startOfMonth(dateStr) {
    const d = new Date(dateStr + 'T00:00:00');
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}
function endOfMonth(dateStr) {
    const d = new Date(dateStr + 'T00:00:00');
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
}
function subtractMonth(dateStr, n) {
    const [y, m] = dateStr.split('-').map(Number);
    let nm = m - n;
    let ny = y;
    while (nm < 1) { nm += 12; ny--; }
    while (nm > 12) { nm -= 12; ny++; }
    return `${ny}-${String(nm).padStart(2, '0')}-01`;
}
function subtractYear(dateStr, n) {
    const [y, m, d] = dateStr.split('-');
    return `${Number(y) - n}-${m}-${d}`;
}
function monthLabel(dateStr) {
    const d = new Date(dateStr + 'T00:00:00');
    return d.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
}

/**
 * Get all child groups of a parent (recursive tree walk)
 */
function getGroupTree(ids, parentName) {
    const allGroups = db.prepare(`SELECT DISTINCT group_name, parent_group FROM account_groups WHERE company_id IN (${idPh(ids)})`).all(...ids);
    const result = new Set([parentName]);
    let changed = true;
    while (changed) {
        changed = false;
        for (const g of allGroups) {
            if (result.has(g.parent_group) && !result.has(g.group_name)) {
                result.add(g.group_name);
                changed = true;
            }
        }
    }
    return [...result];
}

/**
 * Build ledger_name → group_name map from trial_balance (fast, ~8ms)
 */
function buildLedgerGroupMap(ids) {
    const rows = db.prepare(`SELECT DISTINCT company_id, ledger_name, group_name FROM trial_balance WHERE company_id IN (${idPh(ids)})`).all(...ids);
    const map = {};
    rows.forEach(r => { map[`${r.company_id}|${r.ledger_name}`] = r.group_name; });
    return map;
}

/**
 * Build P&L group sets using account_groups metadata fields.
 * Catches ALL groups including custom ones not descended from standard Tally names.
 * directCredit  = (PL, C, Y) → Sales Accounts + Direct Incomes + custom
 * directDebit   = (PL, D, Y) → Purchase Accounts + Direct Expenses + custom
 * indirectCredit= (PL, C, N) → Indirect Incomes + custom
 * indirectDebit = (PL, D, N) → Indirect Expenses + custom
 */
function buildPLGroupSets(ids) {
    // FIX: Use majority-vote to resolve conflicts when the same group_name has
    // different (dr_cr, affects_gross_profit) across companies — prevents double-counting
    const groups = db.prepare(
        `SELECT group_name, dr_cr, affects_gross_profit, COUNT(*) as cnt
         FROM account_groups WHERE company_id IN (${idPh(ids)}) AND bs_pl = 'PL'
         GROUP BY group_name, dr_cr, affects_gross_profit`
    ).all(...ids);
    // For each group_name, pick the classification with the highest company count
    const best = {};
    for (const g of groups) {
        if (!best[g.group_name] || g.cnt > best[g.group_name].cnt) {
            best[g.group_name] = g;
        }
    }
    const sets = { directCredit: new Set(), indirectCredit: new Set(), directDebit: new Set(), indirectDebit: new Set() };
    for (const g of Object.values(best)) {
        if      (g.dr_cr === 'C' && g.affects_gross_profit === 'Y') sets.directCredit.add(g.group_name);
        else if (g.dr_cr === 'C' && g.affects_gross_profit === 'N') sets.indirectCredit.add(g.group_name);
        else if (g.dr_cr === 'D' && g.affects_gross_profit === 'Y') sets.directDebit.add(g.group_name);
        else if (g.dr_cr === 'D' && g.affects_gross_profit === 'N') sets.indirectDebit.add(g.group_name);
    }
    return sets;
}

/**
 * FIX-19/FIX-20: TB supplement for P&L ledgers.
 * Returns rows { ledger_name, group_name, net_debit, net_credit } for ALL P&L ledgers
 * found in the trial_balance for [from, to].
 *
 * Caller uses these rows to compute top-up adjustments:
 *   - For zero-voucher ledgers: full TB net is added
 *   - For with-voucher ledgers: only the gap (TB net − voucher contribution) is added
 *   See the TB top-up loop in the KPI handler (/api/dashboard/kpi) for the hybrid formula.
 *
 * FIX-20: April-anomaly guard — if the DB still has stale April data (full-year values
 * FIX-20: TB extraction now uses monthly chunks (generateMonthChunks) with blanket
 * DELETE on force resync, so April data is always correct per-month values.
 * The old isFullFY guard has been removed — all date ranges are safe post-resync.
 */
function getTBSupplement(ids, from, to) {
    // FIX-MULTI: include company_id in GROUP BY so colliding ledger names across companies
    // each retain their own group classification — no resultMap collapse needed.
    return db.prepare(`
        SELECT company_id, ledger_name, group_name,
               SUM(net_debit)  AS net_debit,
               SUM(net_credit) AS net_credit
        FROM trial_balance t
        WHERE company_id IN (${idPh(ids)})
          AND period_from >= ?
          AND period_to   <= ?
          AND group_name IS NOT NULL
          AND NOT EXISTS (
              SELECT 1 FROM trial_balance t2
              WHERE t2.company_id = t.company_id
                AND t2.ledger_name = t.ledger_name
                AND t2.period_from = t.period_from
                AND t2.period_to < t.period_to
          )
        GROUP BY company_id, ledger_name, group_name
    `).all(...ids, from, to);
}

/**
 * Get voucher totals grouped by ledger for a date range (fast, ~15ms, no JOINs)
 */
function getVouchersByLedger(ids, fromDate, toDate) {
    return db.prepare(`
        SELECT company_id, ledger_name, SUM(amount) as total
        FROM vouchers
        WHERE company_id IN (${idPh(ids)}) AND date >= ? AND date <= ? AND ledger_name != ''
        GROUP BY company_id, ledger_name
    `).all(...ids, fromDate, toDate);
}

/**
 * TB-based ledger flows: complete data for ALL companies including those
 * where vouchers only record party/bank side (e.g. Pharma).
 * Returns same format as getVouchersByLedger for drop-in use in charts.
 */
function getLedgerFlowsTB(ids, fromDate, toDate) {
    return db.prepare(`
        SELECT company_id, ledger_name,
               SUM(net_credit) - SUM(net_debit) as total
        FROM trial_balance t
        WHERE company_id IN (${idPh(ids)})
          AND period_from >= ? AND period_to <= ?
          AND group_name IS NOT NULL
          AND NOT EXISTS (
              SELECT 1 FROM trial_balance t2
              WHERE t2.company_id = t.company_id
                AND t2.ledger_name = t.ledger_name
                AND t2.period_from = t.period_from
                AND t2.period_to < t.period_to
          )
        GROUP BY company_id, ledger_name
    `).all(...ids, fromDate, toDate);
}

/**
 * P&L Flow: Sum voucher amounts for ledgers belonging to target groups
 * Uses in-memory map instead of SQL JOIN
 */
function computePLFlow(vouchersByLedger, lgMap, groupSet) {
    let total = 0;
    for (const row of vouchersByLedger) {
        const grp = lgMap[`${row.company_id}|${row.ledger_name}`];
        if (grp && groupSet.has(grp)) {
            total += row.total;
        }
    }
    return total;
}

/**
 * BS Closing Balance: TB opening + voucher movements up to asOfDate
 * Uses in-memory map, no JOINs
 */
function computeBSClosing(ids, asOfDate, groupNames, balanceFilter, lgMap) {
    if (!groupNames.length) return 0;
    const groupSet = new Set(groupNames);
    const grPh = groupNames.map(() => '?').join(',');

    // Find the TB month containing/preceding asOfDate (across all selected companies)
    const tbMonth = db.prepare(`
        SELECT DISTINCT period_from, period_to FROM trial_balance
        WHERE company_id IN (${idPh(ids)}) AND period_from <= ?
        ORDER BY period_from DESC LIMIT 1
    `).get(...ids, asOfDate);

    if (!tbMonth) return 0;

    // Get TB opening balances for target groups
    const tbRows = db.prepare(`
        SELECT ledger_name, SUM(opening_balance) as opening_balance FROM trial_balance
        WHERE company_id IN (${idPh(ids)}) AND period_from = ? AND group_name IN (${grPh})
        GROUP BY ledger_name
    `).all(...ids, tbMonth.period_from, ...groupNames);

    // Get voucher movements (no JOIN - simple query)
    const vRows = db.prepare(`
        SELECT company_id, ledger_name, SUM(amount) as movement
        FROM vouchers
        WHERE company_id IN (${idPh(ids)}) AND date >= ? AND date <= ? AND ledger_name != ''
        GROUP BY company_id, ledger_name
    `).all(...ids, tbMonth.period_from, asOfDate);

    // Filter voucher rows to target groups using in-memory map (company-aware key)
    // movementMap stays ledger_name-keyed to match tbRows GROUP BY ledger_name
    const movementMap = {};
    for (const r of vRows) {
        const grp = lgMap[`${r.company_id}|${r.ledger_name}`];
        if (grp && groupSet.has(grp)) {
            movementMap[r.ledger_name] = (movementMap[r.ledger_name] || 0) + r.movement;
        }
    }

    // Compute per-ledger closing
    let total = 0;
    const ledgersSeen = new Set();

    for (const r of tbRows) {
        ledgersSeen.add(r.ledger_name);
        const closing = r.opening_balance + (movementMap[r.ledger_name] || 0);
        if (balanceFilter === 'debit' && closing < 0) total += closing;
        else if (balanceFilter === 'credit' && closing > 0) total += closing;
        else if (!balanceFilter) total += closing;
    }

    // Voucher-only ledgers (in target groups but no TB row)
    for (const [ledger, movement] of Object.entries(movementMap)) {
        if (!ledgersSeen.has(ledger)) {
            if (balanceFilter === 'debit' && movement < 0) total += movement;
            else if (balanceFilter === 'credit' && movement > 0) total += movement;
            else if (!balanceFilter) total += movement;
        }
    }

    return total;
}

/**
 * Get top ledgers by amount for specific groups (for bar charts)
 */
function getTopLedgers(vouchersByLedger, lgMap, groupSet, limit, negate) {
    // Aggregate across companies by exact ledger_name + same group
    const merged = {};
    for (const row of vouchersByLedger) {
        const grp = lgMap[`${row.company_id}|${row.ledger_name}`];
        if (grp && groupSet.has(grp)) {
            const val = negate ? -row.total : row.total;
            if (val > 0) {
                const key = `${grp}||${row.ledger_name}`;
                if (!merged[key]) {
                    merged[key] = { ledger_name: row.ledger_name, group_name: grp, total: 0 };
                }
                merged[key].total += val;
            }
        }
    }
    const results = Object.values(merged);
    results.sort((a, b) => b.total - a.total);
    return results.slice(0, limit || 10);
}

/**
 * Get totals by group (for pie charts)
 */
function getTotalsByGroup(vouchersByLedger, lgMap, groupSet, negate) {
    const groupTotals = {};
    for (const row of vouchersByLedger) {
        const grp = lgMap[`${row.company_id}|${row.ledger_name}`];
        if (grp && groupSet.has(grp)) {
            groupTotals[grp] = (groupTotals[grp] || 0) + row.total;
        }
    }
    const results = [];
    for (const [category, total] of Object.entries(groupTotals)) {
        const val = negate ? -total : total;
        if (val > 0) results.push({ category, total: val });
    }
    results.sort((a, b) => b.total - a.total);
    return results;
}

/**
 * Get monthly breakdown from vouchers (for trend charts)
 */
function getMonthlyVouchers(ids, fromDate, toDate) {
    return db.prepare(`
        SELECT company_id, strftime('%Y-%m-01', date) as month, ledger_name, SUM(amount) as total
        FROM vouchers
        WHERE company_id IN (${idPh(ids)}) AND date >= ? AND date <= ? AND ledger_name != ''
        GROUP BY company_id, strftime('%Y-%m', date), ledger_name
    `).all(...ids, fromDate, toDate);
}

/**
 * TB-based monthly breakdown: complete data for ALL companies.
 * Returns same format as getMonthlyVouchers for drop-in use in KPI card trends.
 */
function getMonthlyFlowsTB(ids, fromDate, toDate) {
    return db.prepare(`
        SELECT company_id, period_from as month, ledger_name,
               SUM(net_credit) - SUM(net_debit) as total
        FROM trial_balance t
        WHERE company_id IN (${idPh(ids)})
          AND period_from >= ? AND period_to <= ?
          AND group_name IS NOT NULL
          AND NOT EXISTS (
              SELECT 1 FROM trial_balance t2
              WHERE t2.company_id = t.company_id
                AND t2.ledger_name = t.ledger_name
                AND t2.period_from = t.period_from
                AND t2.period_to < t.period_to
          )
        GROUP BY company_id, period_from, ledger_name
    `).all(...ids, fromDate, toDate);
}


// ===== HEALTH & STATUS =====

app.get('/api/status', async (req, res) => {
    const host = getSetting('tally_host') || 'localhost';
    const port = parseInt(getSetting('tally_port') || '9000');
    const tally = new TallyConnector({ host, port });
    const health = await tally.healthCheck();
    const companies = db.prepare('SELECT * FROM companies WHERE is_active = 1 ORDER BY last_full_sync_at DESC').all();
    res.json({
        tally: health,
        database: { path: getDbPath(), companies },
        sync: { inProgress: syncInProgress, progress: syncProgress }
    });
});

// ===== TALLY CONNECTION =====

app.post('/api/tally/connect', async (req, res) => {
    const { host, port } = req.body;
    if (host) setSetting('tally_host', host);
    if (port) setSetting('tally_port', String(port));
    const tally = new TallyConnector({ host: host || getSetting('tally_host'), port: port || parseInt(getSetting('tally_port')) });
    const health = await tally.healthCheck();
    res.json(health);
});

app.get('/api/tally/companies', async (req, res) => {
    try {
        const host = getSetting('tally_host') || 'localhost';
        const port = parseInt(getSetting('tally_port') || '9000');
        const tally = new TallyConnector({ host, port });
        const companies = await tally.getCompanies();
        res.json({ companies });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ===== SYNC MANAGEMENT =====

app.post('/api/sync/start', async (req, res) => {
    if (syncInProgress) return res.status(409).json({ error: 'Sync already in progress' });

    const { companyName, fromDate, toDate, forceResync, state, city, location, entity_type } = req.body;
    if (!companyName || !fromDate || !toDate) {
        return res.status(400).json({ error: 'companyName, fromDate, toDate required' });
    }

    db.prepare('INSERT OR IGNORE INTO companies (name) VALUES (?)').run(companyName);
    // Save geographic metadata
    db.prepare('UPDATE companies SET state=?, city=?, location=?, entity_type=? WHERE name=?')
        .run(state || '', city || '', location || '', entity_type || '', companyName);
    const company = db.prepare('SELECT * FROM companies WHERE name = ?').get(companyName);

    syncInProgress = true;
    syncProgress = { step: 'init', status: 'running', message: 'Starting...' };

    const host = getSetting('tally_host') || 'localhost';
    const port = parseInt(getSetting('tally_port') || '9000');

    const extractor = new DataExtractor(db, {
        host, port,
        onProgress: (p) => { syncProgress = p; }
    });

    // Pre-flight check — fail fast if Tally is not reachable
    const alive = await extractor.tally.ping();
    if (!alive) {
        syncInProgress = false;
        return res.status(503).json({
            error: `Tally is not reachable at ${host}:${port}. Please open Tally Prime and try again.`
        });
    }

    // Read per-company sync modules (optional features)
    const syncModules = JSON.parse(company.sync_modules || '{}');

    extractor.runFullSync(company.id, companyName, fromDate, toDate, { forceResync: !!forceResync, syncModules })
        .then(results => {
            syncInProgress = false;
            syncProgress = { step: 'complete', status: 'done', results };
        })
        .catch(err => {
            syncInProgress = false;
            syncProgress = { step: 'error', status: 'error', message: err.message };
        });

    res.json({ message: 'Sync started', companyId: company.id });
});

app.get('/api/sync/progress', (req, res) => {
    res.json({ inProgress: syncInProgress, progress: syncProgress });
});

app.get('/api/sync/log', (req, res) => {
    const companyId = req.query.companyId || 1;
    const logs = db.prepare('SELECT * FROM sync_log WHERE company_id = ? ORDER BY id DESC LIMIT 100').all(companyId);
    res.json(logs);
});

// ===== DASHBOARD DATA API =====

app.get('/api/companies', (req, res) => {
    const companies = db.prepare('SELECT * FROM companies WHERE is_active = 1 ORDER BY last_full_sync_at DESC').all();
    res.json(companies);
});

// ===== GEOGRAPHIC FILTER DISCOVERY =====

app.get('/api/filters/states', (req, res) => {
    const rows = db.prepare("SELECT DISTINCT state FROM companies WHERE is_active = 1 AND state != '' ORDER BY state").all();
    res.json(rows.map(r => r.state));
});

app.get('/api/filters/cities', (req, res) => {
    const { state } = req.query;
    let q = "SELECT DISTINCT city FROM companies WHERE is_active = 1 AND city != ''";
    const params = [];
    if (state) { q += ' AND state = ?'; params.push(state); }
    q += ' ORDER BY city';
    res.json(db.prepare(q).all(...params).map(r => r.city));
});

app.get('/api/filters/locations', (req, res) => {
    const { state, city } = req.query;
    let q = "SELECT DISTINCT location FROM companies WHERE is_active = 1 AND location != ''";
    const params = [];
    if (state) { q += ' AND state = ?'; params.push(state); }
    if (city)  { q += ' AND city = ?';  params.push(city); }
    q += ' ORDER BY location';
    res.json(db.prepare(q).all(...params).map(r => r.location));
});

app.get('/api/filters/types', (req, res) => {
    const { state, city, location } = req.query;
    let q = "SELECT DISTINCT entity_type FROM companies WHERE is_active = 1 AND entity_type != ''";
    const params = [];
    if (state)    { q += ' AND state = ?';    params.push(state); }
    if (city)     { q += ' AND city = ?';     params.push(city); }
    if (location) { q += ' AND location = ?'; params.push(location); }
    q += ' ORDER BY entity_type';
    res.json(db.prepare(q).all(...params).map(r => r.entity_type));
});

// ===== SHARED KPI COMPUTATION =====
function computeKPIData(ids, from, to) {
    // Build in-memory lookups
    const lgMap = buildLedgerGroupMap(ids);
    const vByLedger = getVouchersByLedger(ids, from, to);

    // Metadata-based sets: catch ALL P&L groups including custom ones (FIX-18)
    const { directCredit, indirectCredit, directDebit, indirectDebit } = buildPLGroupSets(ids);
    // Standard reserved groups for individual card display
    const salesSet    = new Set(getGroupTree(ids, 'Sales Accounts'));
    const purchaseSet = new Set(getGroupTree(ids, 'Purchase Accounts'));

    // Primary: voucher-based P&L flows (trusted, no anomalies)
    const salesFlow    = computePLFlow(vByLedger, lgMap, salesSet);
    const purchaseFlow = computePLFlow(vByLedger, lgMap, purchaseSet);
    let allDCFlow      = computePLFlow(vByLedger, lgMap, directCredit);
    let allDDFlow      = computePLFlow(vByLedger, lgMap, directDebit);
    let allICFlow      = computePLFlow(vByLedger, lgMap, indirectCredit);
    let allIDFlow      = computePLFlow(vByLedger, lgMap, indirectDebit);

    // FIX-19: Hybrid TB top-up
    const voucherMap = new Map(vByLedger.map(r => [`${r.company_id}|${r.ledger_name}`, r.total]));
    const tbSupp = getTBSupplement(ids, from, to);
    for (const r of tbSupp) {
        if (!r.group_name) continue;
        const dr = r.net_debit  || 0;
        const cr = r.net_credit || 0;
        const vs = voucherMap.get(`${r.company_id}|${r.ledger_name}`) || 0;
        if      (directDebit.has(r.group_name))    allDDFlow -= Math.max(0, (dr - cr) + vs);
        else if (directCredit.has(r.group_name))   allDCFlow += Math.max(0, (cr - dr) - vs);
        else if (indirectDebit.has(r.group_name))  allIDFlow -= Math.max(0, (dr - cr) + vs);
        else if (indirectCredit.has(r.group_name)) allICFlow += Math.max(0, (cr - dr) - vs);
    }

    // COGS FIX: Include stock movement in Gross Profit
    // FIX: Per-company aggregation — each company may have different TB sync dates;
    // a single MAX(period_to) across all companies can miss companies at earlier dates.
    const stockGroups = getGroupTree(ids, 'Stock-in-Hand');
    let openingStock = 0, closingStock = 0;

    if (stockGroups.length > 0) {
        const stockPh = stockGroups.map(() => '?').join(',');

        for (const cid of ids) {
            const firstPF = db.prepare(
                `SELECT MIN(period_from) as pf FROM trial_balance
                 WHERE company_id = ? AND group_name IN (${stockPh}) AND period_from >= ?`
            ).get(cid, ...stockGroups, from)?.pf;
            if (firstPF) {
                openingStock += db.prepare(
                    `SELECT SUM(opening_balance) as val FROM trial_balance
                     WHERE company_id = ? AND group_name IN (${stockPh}) AND period_from = ?`
                ).get(cid, ...stockGroups, firstPF)?.val || 0;
            }

            const lastPT = db.prepare(
                `SELECT MAX(period_to) as pt FROM trial_balance
                 WHERE company_id = ? AND group_name IN (${stockPh}) AND period_to <= ?`
            ).get(cid, ...stockGroups, to)?.pt;
            if (lastPT) {
                closingStock += db.prepare(
                    `SELECT SUM(closing_balance) as val FROM trial_balance
                     WHERE company_id = ? AND group_name IN (${stockPh}) AND period_to = ?`
                ).get(cid, ...stockGroups, lastPT)?.val || 0;
            }
        }
    }

    const stockAdjustment = openingStock - closingStock;
    const grossProfit = allDCFlow + allDDFlow + stockAdjustment;
    const netProfit   = grossProfit + allICFlow + allIDFlow;

    // TB-corrected salesFlow / purchaseFlow for individual card display
    let salesFlowFull    = salesFlow;
    let purchaseFlowFull = purchaseFlow;
    for (const r of tbSupp) {
        if (!r.group_name) continue;
        const dr = r.net_debit  || 0;
        const cr = r.net_credit || 0;
        const vs = voucherMap.get(`${r.company_id}|${r.ledger_name}`) || 0;
        if (salesSet.has(r.group_name)) {
            salesFlowFull += Math.max(0, (cr - dr) - vs);
            salesFlowFull -= Math.max(0, (dr - cr) + vs);
        } else if (purchaseSet.has(r.group_name)) {
            purchaseFlowFull -= Math.max(0, (dr - cr) + vs);
            purchaseFlowFull += Math.max(0, (cr - dr) - vs);
        }
    }

    // Card display values (positive amounts)
    const rev            = salesFlowFull;
    const purchaseVal    = -purchaseFlowFull;
    const directExpVal   = -(allDDFlow - purchaseFlowFull);
    const indirectExpVal = -allIDFlow;
    const indirectIncVal = allICFlow;
    const directIncVal   = allDCFlow - salesFlowFull;

    // BS KPIs (closing balance as of toDate)
    const sdGroups       = getGroupTree(ids, 'Sundry Debtors');
    const scGroups       = getGroupTree(ids, 'Sundry Creditors');
    const cashGroups     = getGroupTree(ids, 'Cash-in-Hand');
    const bankGroups     = getGroupTree(ids, 'Bank Accounts');
    const securedGroups  = getGroupTree(ids, 'Secured Loans');
    const unsecuredGroups= getGroupTree(ids, 'Unsecured Loans');

    const sdDebit = computeBSClosing(ids, to, sdGroups, 'debit', lgMap);
    const scDebit = computeBSClosing(ids, to, scGroups, 'debit', lgMap);
    const receivables = -(sdDebit + scDebit);

    const sdCredit = computeBSClosing(ids, to, sdGroups, 'credit', lgMap);
    const scCredit = computeBSClosing(ids, to, scGroups, 'credit', lgMap);
    const payables = sdCredit + scCredit;

    const cashBal = computeBSClosing(ids, to, cashGroups, null, lgMap);
    const bankBal = computeBSClosing(ids, to, bankGroups, null, lgMap);
    const cashBankBalance = -(cashBal + bankBal);

    const securedBal   = computeBSClosing(ids, to, securedGroups, null, lgMap);
    const unsecuredBal = computeBSClosing(ids, to, unsecuredGroups, null, lgMap);
    const loans = securedBal + unsecuredBal;

    return {
        revenue: rev,
        directIncome: directIncVal,
        purchase: purchaseVal,
        directExpenses: directExpVal,
        indirectExpenses: indirectExpVal,
        indirectIncome: indirectIncVal,
        openingStock: Math.abs(openingStock),
        closingStock: Math.abs(closingStock),
        grossProfit,
        netProfit,
        receivables,
        payables,
        cashBankBalance,
        loans,
        period: { from, to }
    };
}

// ===== KPI SUMMARY (Dynamic TB - Optimized) =====
app.get('/api/dashboard/kpi', (req, res) => {
    const ids = resolveIds(req);
    if (!ids) return res.status(400).json({ error: 'companyId, companyIds, or geographic filters required' });

    const from = req.query.fromDate || '2024-04-01';
    const to   = req.query.toDate   || '2025-03-31';

    res.json(computeKPIData(ids, from, to));
});

// ===== MONTHLY TREND (Optimized — uses shared computation) =====
app.get('/api/dashboard/monthly-trend', (req, res) => {
    const ids = resolveIds(req);
    if (!ids) return res.status(400).json({ error: 'companyId, companyIds, or geographic filters required' });

    const from = req.query.fromDate || '2024-04-01';
    const to   = req.query.toDate   || '2025-03-31';

    res.json(computeMonthlyTrendData(ids, from, to));
});

// ===== TOP 10 EXPENSES (TB-based for full company coverage) =====
app.get('/api/dashboard/top-expenses', (req, res) => {
    const ids = resolveIds(req);
    if (!ids) return res.status(400).json({ error: 'companyId or geographic filters required' });
    const from = req.query.fromDate || '2024-04-01';
    const to   = req.query.toDate   || '2025-03-31';

    const lgMap = buildLedgerGroupMap(ids);
    const tbLedgers = getLedgerFlowsTB(ids, from, to);
    const expSet = new Set([
        ...getGroupTree(ids, 'Purchase Accounts'),
        ...getGroupTree(ids, 'Direct Expenses'),
        ...getGroupTree(ids, 'Indirect Expenses')
    ]);

    res.json(getTopLedgers(tbLedgers, lgMap, expSet, 10, true));
});

// ===== TOP 10 DIRECT EXPENSES (by group, TB-based) =====
app.get('/api/dashboard/top-direct-expenses', (req, res) => {
    const ids = resolveIds(req);
    if (!ids) return res.status(400).json({ error: 'companyId or geographic filters required' });
    const from = req.query.fromDate || '2024-04-01';
    const to   = req.query.toDate   || '2025-03-31';

    const lgMap = buildLedgerGroupMap(ids);
    const tbLedgers = getLedgerFlowsTB(ids, from, to);
    const { directDebit } = buildPLGroupSets(ids);

    res.json(getTotalsByGroup(tbLedgers, lgMap, directDebit, true).slice(0, 10));
});

// ===== TOP 10 INDIRECT EXPENSES (by group, TB-based) =====
app.get('/api/dashboard/top-indirect-expenses', (req, res) => {
    const ids = resolveIds(req);
    if (!ids) return res.status(400).json({ error: 'companyId or geographic filters required' });
    const from = req.query.fromDate || '2024-04-01';
    const to   = req.query.toDate   || '2025-03-31';

    const lgMap = buildLedgerGroupMap(ids);
    const tbLedgers = getLedgerFlowsTB(ids, from, to);
    const { indirectDebit } = buildPLGroupSets(ids);

    res.json(getTotalsByGroup(tbLedgers, lgMap, indirectDebit, true).slice(0, 10));
});

// ===== TOP 10 REVENUE (TB-based, includes Sales + Direct Income) =====
app.get('/api/dashboard/top-revenue', (req, res) => {
    const ids = resolveIds(req);
    if (!ids) return res.status(400).json({ error: 'companyId or geographic filters required' });
    const from = req.query.fromDate || '2024-04-01';
    const to   = req.query.toDate   || '2025-03-31';

    const lgMap = buildLedgerGroupMap(ids);
    const tbLedgers = getLedgerFlowsTB(ids, from, to);
    const { directCredit } = buildPLGroupSets(ids);

    res.json(getTopLedgers(tbLedgers, lgMap, directCredit, 10, false));
});

// ===== EXPENSE CATEGORIES (TB-based) =====
app.get('/api/dashboard/expense-categories', (req, res) => {
    const ids = resolveIds(req);
    if (!ids) return res.status(400).json({ error: 'companyId or geographic filters required' });
    const from = req.query.fromDate || '2024-04-01';
    const to   = req.query.toDate   || '2025-03-31';

    const lgMap = buildLedgerGroupMap(ids);
    const tbLedgers = getLedgerFlowsTB(ids, from, to);
    const expSet = new Set([
        ...getGroupTree(ids, 'Purchase Accounts'),
        ...getGroupTree(ids, 'Direct Expenses'),
        ...getGroupTree(ids, 'Indirect Expenses')
    ]);

    res.json(getTotalsByGroup(tbLedgers, lgMap, expSet, true));
});

// ===== REVENUE CATEGORIES (TB-based, includes Sales + Direct Income) =====
app.get('/api/dashboard/revenue-categories', (req, res) => {
    const ids = resolveIds(req);
    if (!ids) return res.status(400).json({ error: 'companyId or geographic filters required' });
    const from = req.query.fromDate || '2024-04-01';
    const to   = req.query.toDate   || '2025-03-31';

    const lgMap = buildLedgerGroupMap(ids);
    const tbLedgers = getLedgerFlowsTB(ids, from, to);
    const { directCredit } = buildPLGroupSets(ids);

    res.json(getTotalsByGroup(tbLedgers, lgMap, directCredit, false));
});

// ===== LEDGER BREAKDOWN (drill-down analysis) =====
app.get('/api/dashboard/ledger-breakdown', (req, res) => {
    const ids = resolveIds(req);
    const { fromDate, toDate, groupRoot, mode, classType } = req.query;
    if (!ids || (!groupRoot && !classType)) return res.status(400).json({ error: 'companyId/filters and groupRoot or classType required' });

    const from = fromDate || '2024-04-01';
    const to   = toDate   || '2025-03-31';

    const lgMap = buildLedgerGroupMap(ids);

    let groupSet;
    if (classType) {
        const { directCredit, indirectCredit, directDebit, indirectDebit } = buildPLGroupSets(ids);
        const salesGroupSet    = new Set(getGroupTree(ids, 'Sales Accounts'));
        const purchaseGroupSet = new Set(getGroupTree(ids, 'Purchase Accounts'));
        const directExpOnly = new Set(directDebit); purchaseGroupSet.forEach(g => directExpOnly.delete(g));
        const directIncOnly = new Set(directCredit); salesGroupSet.forEach(g => directIncOnly.delete(g));
        const classMap = {
            revenue:     salesGroupSet,
            purchase:    purchaseGroupSet,
            directexp:   directExpOnly,
            indirectexp: indirectDebit,
            directinc:   directIncOnly,
            indirectinc: indirectCredit,
        };
        groupSet = classMap[classType] || new Set();
    } else {
        const roots = groupRoot.split(',');
        groupSet = new Set(roots.flatMap(r => getGroupTree(ids, r.trim())));
    }

    if (mode === 'balance') {
        const latestTB = db.prepare(
            `SELECT DISTINCT period_from FROM trial_balance WHERE company_id IN (${idPh(ids)}) AND period_from <= ? ORDER BY period_from DESC LIMIT 1`
        ).get(...ids, to);
        if (!latestTB) return res.json([]);
        const rows = db.prepare(
            `SELECT ledger_name, group_name, SUM(closing_balance) as closing_balance FROM trial_balance WHERE company_id IN (${idPh(ids)}) AND period_from = ? GROUP BY ledger_name, group_name`
        ).all(...ids, latestTB.period_from);
        const result = rows
            .filter(r => groupSet.has(r.group_name) && r.closing_balance !== 0)
            .map(r => ({ ledger_name: r.ledger_name, group_name: r.group_name, amount: Math.abs(r.closing_balance) }))
            .sort((a, b) => b.amount - a.amount);
        return res.json(result);
    }

    // Aggregate same-named ledgers across companies into one entry per (ledger, group)
    const tbSupp = getTBSupplement(ids, from, to);
    const ledgerAgg = {};
    for (const r of tbSupp) {
        if (!r.group_name || !groupSet.has(r.group_name)) continue;
        const amount = Math.abs((r.net_debit || 0) - (r.net_credit || 0));
        if (amount > 0) {
            const key = `${r.group_name}|${r.ledger_name}`;
            ledgerAgg[key] = (ledgerAgg[key] || { ledger_name: r.ledger_name, group_name: r.group_name, amount: 0 });
            ledgerAgg[key].amount += amount;
        }
    }
    const result = Object.values(ledgerAgg).sort((a, b) => b.amount - a.amount);
    res.json(result);
});

// ===== GROUP BREAKDOWN (Tally-style hierarchical drill-down) =====
app.get('/api/dashboard/group-breakdown', (req, res) => {
    const ids = resolveIds(req);
    const { fromDate, toDate, groupRoot, mode, classType, parentGroup } = req.query;
    if (!ids || (!groupRoot && !classType)) return res.status(400).json({ error: 'companyId/filters and groupRoot or classType required' });

    const from = fromDate || '2024-04-01';
    const to   = toDate   || '2025-03-31';

    // 1. Resolve groupSet
    let groupSet;
    if (classType) {
        const { directCredit, indirectCredit, directDebit, indirectDebit } = buildPLGroupSets(ids);
        const salesGroupSet    = new Set(getGroupTree(ids, 'Sales Accounts'));
        const purchaseGroupSet = new Set(getGroupTree(ids, 'Purchase Accounts'));
        const directExpOnly = new Set(directDebit); purchaseGroupSet.forEach(g => directExpOnly.delete(g));
        const directIncOnly = new Set(directCredit); salesGroupSet.forEach(g => directIncOnly.delete(g));
        const classMap = {
            revenue:     salesGroupSet,
            purchase:    purchaseGroupSet,
            directexp:   directExpOnly,
            indirectexp: indirectDebit,
            directinc:   directIncOnly,
            indirectinc: indirectCredit,
        };
        groupSet = classMap[classType] || new Set();
    } else {
        const roots = groupRoot.split(',');
        groupSet = new Set(roots.flatMap(r => getGroupTree(ids, r.trim())));
    }

    // 2. Get all ledger amounts
    let ledgerRows = [];
    if (mode === 'balance') {
        const latestTB = db.prepare(
            `SELECT DISTINCT period_from FROM trial_balance WHERE company_id IN (${idPh(ids)}) AND period_from <= ? ORDER BY period_from DESC LIMIT 1`
        ).get(...ids, to);
        if (!latestTB) return res.json({ parentGroup: parentGroup || null, children: [] });
        const rows = db.prepare(
            `SELECT ledger_name, group_name, SUM(closing_balance) as closing_balance FROM trial_balance WHERE company_id IN (${idPh(ids)}) AND period_from = ? GROUP BY ledger_name, group_name`
        ).all(...ids, latestTB.period_from);
        ledgerRows = rows
            .filter(r => groupSet.has(r.group_name) && r.closing_balance !== 0)
            .map(r => ({ ledger_name: r.ledger_name, group_name: r.group_name, amount: Math.abs(r.closing_balance) }));
    } else {
        // Aggregate same-named ledgers across companies into one entry per (ledger, group)
        const ledgerAgg = {};
        const tbSupp = getTBSupplement(ids, from, to);
        for (const r of tbSupp) {
            if (!r.group_name || !groupSet.has(r.group_name)) continue;
            const amount = Math.abs((r.net_debit || 0) - (r.net_credit || 0));
            if (amount > 0) {
                const key = `${r.group_name}|${r.ledger_name}`;
                ledgerAgg[key] = (ledgerAgg[key] || { ledger_name: r.ledger_name, group_name: r.group_name, amount: 0 });
                ledgerAgg[key].amount += amount;
            }
        }
        ledgerRows = Object.values(ledgerAgg);
    }

    // 3. Fetch group hierarchy and build maps
    const allGroups = db.prepare(`SELECT DISTINCT group_name, parent_group FROM account_groups WHERE company_id IN (${idPh(ids)})`).all(...ids);
    const parentMap = {};   // group_name → parent_group
    const childrenMap = {}; // parent → [child group names]
    const seenChild = new Set();
    allGroups.forEach(g => {
        parentMap[g.group_name] = g.parent_group;
        // Deduplicate: same group can appear under same parent from multiple companies
        const key = `${g.parent_group}|${g.group_name}`;
        if (seenChild.has(key)) return;
        seenChild.add(key);
        if (!childrenMap[g.parent_group]) childrenMap[g.parent_group] = [];
        childrenMap[g.parent_group].push(g.group_name);
    });

    // Group ledgers by their immediate parent group
    const ledgersByGroup = {};
    ledgerRows.forEach(l => {
        if (!ledgersByGroup[l.group_name]) ledgersByGroup[l.group_name] = [];
        ledgersByGroup[l.group_name].push(l);
    });

    // 4. Recursive sum of all descendant ledger amounts within groupSet
    const sumCache = {};
    function sumDescendants(groupName) {
        if (sumCache[groupName] !== undefined) return sumCache[groupName];
        let total = (ledgersByGroup[groupName] || []).reduce((s, l) => s + l.amount, 0);
        (childrenMap[groupName] || []).forEach(child => {
            if (groupSet.has(child)) total += sumDescendants(child);
        });
        sumCache[groupName] = total;
        return total;
    }

    // 5. Determine target parent
    let targetParent;
    if (parentGroup) {
        targetParent = parentGroup;
    } else {
        // Find root(s): groups in groupSet whose parent is NOT in groupSet
        const roots = [...groupSet].filter(g => !groupSet.has(parentMap[g]));
        if (roots.length === 1) {
            targetParent = roots[0];
        } else {
            // Multiple roots — show them as top-level items
            const children = roots
                .map(r => ({ type: 'group', name: r, amount: sumDescendants(r) }))
                .filter(c => c.amount > 0)
                .sort((a, b) => b.amount - a.amount);
            return res.json({ parentGroup: null, children });
        }
    }

    // 6. Build children list for targetParent
    const children = [];

    // Child groups (sub-groups within groupSet)
    (childrenMap[targetParent] || []).forEach(childGroup => {
        if (!groupSet.has(childGroup)) return;
        const amount = sumDescendants(childGroup);
        if (amount > 0) children.push({ type: 'group', name: childGroup, amount });
    });

    // Direct ledgers under this group
    (ledgersByGroup[targetParent] || []).forEach(l => {
        children.push({ type: 'ledger', name: l.ledger_name, amount: l.amount });
    });

    children.sort((a, b) => b.amount - a.amount);
    res.json({ parentGroup: targetParent, children });
});

// ===== ITEM MONTHLY TREND (per-group or per-ledger YTD trend) =====
app.get('/api/dashboard/item-monthly-trend', (req, res) => {
    const ids = resolveIds(req);
    const { fromDate, toDate, groupRoot, mode, classType, parentGroup, ledgerName } = req.query;
    if (!ids || (!groupRoot && !classType)) return res.status(400).json({ error: 'companyId/filters and groupRoot or classType required' });

    const from = fromDate || '2024-04-01';
    const to   = toDate   || '2025-03-31';

    // 1. Resolve groupSet
    let groupSet;
    if (classType) {
        const { directCredit, indirectCredit, directDebit, indirectDebit } = buildPLGroupSets(ids);
        const salesGroupSet    = new Set(getGroupTree(ids, 'Sales Accounts'));
        const purchaseGroupSet = new Set(getGroupTree(ids, 'Purchase Accounts'));
        const directExpOnly = new Set(directDebit); purchaseGroupSet.forEach(g => directExpOnly.delete(g));
        const directIncOnly = new Set(directCredit); salesGroupSet.forEach(g => directIncOnly.delete(g));
        const classMap = {
            revenue: salesGroupSet, purchase: purchaseGroupSet,
            directexp: directExpOnly, indirectexp: indirectDebit,
            directinc: directIncOnly, indirectinc: indirectCredit,
        };
        groupSet = classMap[classType] || new Set();
    } else {
        const roots = groupRoot.split(',');
        groupSet = new Set(roots.flatMap(r => getGroupTree(ids, r.trim())));
    }

    // 2. If parentGroup specified, narrow groupSet to descendants of that group
    if (parentGroup) {
        const descendants = new Set(getGroupTree(ids, parentGroup));
        const narrowed = new Set();
        descendants.forEach(g => { if (groupSet.has(g)) narrowed.add(g); });
        groupSet = narrowed;
    }

    const lgMap = buildLedgerGroupMap(ids);

    // 3. Get monthly data and aggregate
    if (mode === 'balance') {
        const tbRows = db.prepare(
            `SELECT period_from as month, ledger_name, group_name, SUM(closing_balance) as closing_balance
             FROM trial_balance WHERE company_id IN (${idPh(ids)}) AND period_from >= ? AND period_from <= ?
             GROUP BY period_from, ledger_name, group_name ORDER BY period_from`
        ).all(...ids, from, to);

        const months = {};
        for (const r of tbRows) {
            if (!r.group_name || !groupSet.has(r.group_name)) continue;
            if (ledgerName && r.ledger_name !== ledgerName) continue;
            if (!months[r.month]) months[r.month] = 0;
            months[r.month] += Math.abs(r.closing_balance || 0);
        }

        const result = Object.entries(months)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([month, amount]) => ({ month, amount }));
        return res.json(result);
    }

    // P&L items: use TB-based monthly flows (complete for all companies)
    const monthlyRows = getMonthlyFlowsTB(ids, from, to);
    const months = {};
    for (const row of monthlyRows) {
        if (ledgerName) {
            // Single ledger filter
            if (row.ledger_name !== ledgerName) continue;
            const grp = lgMap[`${row.company_id}|${row.ledger_name}`];
            if (!grp || !groupSet.has(grp)) continue;
        } else {
            const grp = lgMap[`${row.company_id}|${row.ledger_name}`];
            if (!grp || !groupSet.has(grp)) continue;
        }
        if (!months[row.month]) months[row.month] = 0;
        months[row.month] += Math.abs(row.total);
    }

    const result = Object.entries(months)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, amount]) => ({ month, amount }));
    res.json(result);
});

// ===== RECEIVABLE AGEING =====
app.get('/api/dashboard/receivable-ageing', (req, res) => {
    const ids = resolveIds(req);
    if (!ids) return res.status(400).json({ error: 'companyId or geographic filters required' });
    const rows = db.prepare(`
        SELECT party_name,
            SUM(CASE WHEN overdue_days <= 30 THEN ABS(outstanding_amount) ELSE 0 END) as "0_30",
            SUM(CASE WHEN overdue_days > 30 AND overdue_days <= 60 THEN ABS(outstanding_amount) ELSE 0 END) as "31_60",
            SUM(CASE WHEN overdue_days > 60 AND overdue_days <= 90 THEN ABS(outstanding_amount) ELSE 0 END) as "61_90",
            SUM(CASE WHEN overdue_days > 90 THEN ABS(outstanding_amount) ELSE 0 END) as "90_plus",
            SUM(ABS(outstanding_amount)) as total
        FROM bills_outstanding WHERE company_id IN (${idPh(ids)}) AND nature = 'receivable'
        GROUP BY party_name ORDER BY total DESC LIMIT 15
    `).all(...ids);
    res.json(rows);
});

// ===== PAYABLE AGEING =====
app.get('/api/dashboard/payable-ageing', (req, res) => {
    const ids = resolveIds(req);
    if (!ids) return res.status(400).json({ error: 'companyId or geographic filters required' });
    const rows = db.prepare(`
        SELECT party_name,
            SUM(CASE WHEN overdue_days <= 30 THEN ABS(outstanding_amount) ELSE 0 END) as "0_30",
            SUM(CASE WHEN overdue_days > 30 AND overdue_days <= 60 THEN ABS(outstanding_amount) ELSE 0 END) as "31_60",
            SUM(CASE WHEN overdue_days > 60 AND overdue_days <= 90 THEN ABS(outstanding_amount) ELSE 0 END) as "61_90",
            SUM(CASE WHEN overdue_days > 90 THEN ABS(outstanding_amount) ELSE 0 END) as "90_plus",
            SUM(ABS(outstanding_amount)) as total
        FROM bills_outstanding WHERE company_id IN (${idPh(ids)}) AND nature = 'payable'
        GROUP BY party_name ORDER BY total DESC LIMIT 15
    `).all(...ids);
    res.json(rows);
});

// ===== STOCK SUMMARY =====
app.get('/api/dashboard/stock-summary', (req, res) => {
    const ids = resolveIds(req);
    if (!ids) return res.status(400).json({ error: 'companyId or geographic filters required' });
    const rows = db.prepare(`
        SELECT item_name, stock_group, SUM(closing_qty) as closing_qty, SUM(closing_value) as closing_value
        FROM stock_summary WHERE company_id IN (${idPh(ids)}) AND period_to = (SELECT MAX(period_to) FROM stock_summary WHERE company_id IN (${idPh(ids)}))
        GROUP BY item_name, stock_group ORDER BY closing_value DESC LIMIT 20
    `).all(...ids, ...ids);
    res.json(rows);
});

// ===== TRIAL BALANCE =====
app.get('/api/dashboard/trial-balance', (req, res) => {
    const ids = resolveIds(req);
    const { fromDate, toDate } = req.query;
    if (!ids) return res.status(400).json({ error: 'companyId or geographic filters required' });
    const rows = db.prepare(`
        SELECT ledger_name, group_name, SUM(opening_balance) as opening, SUM(net_debit) as debit, SUM(net_credit) as credit, SUM(closing_balance) as closing
        FROM trial_balance WHERE company_id IN (${idPh(ids)}) AND period_from <= ? AND period_to >= ?
        GROUP BY ledger_name, group_name ORDER BY ABS(SUM(closing_balance)) DESC
    `).all(...ids, toDate || '2025-03-31', fromDate || '2024-04-01');
    res.json(rows);
});

// ===== SETTINGS =====

app.get('/api/settings', (req, res) => {
    const settings = db.prepare('SELECT key, value FROM app_settings').all();
    const obj = {};
    settings.forEach(s => obj[s.key] = s.value);
    res.json(obj);
});

app.post('/api/settings', (req, res) => {
    const updates = req.body;
    for (const [key, value] of Object.entries(updates)) {
        setSetting(key, String(value));
    }
    res.json({ success: true });
});

// ===== OPTIONAL MODULE MANAGEMENT =====

app.get('/api/companies/:id/modules', (req, res) => {
    const company = db.prepare('SELECT sync_modules FROM companies WHERE id = ?').get(req.params.id);
    if (!company) return res.status(404).json({ error: 'Company not found' });
    res.json(JSON.parse(company.sync_modules || '{}'));
});

app.post('/api/companies/:id/modules', (req, res) => {
    const company = db.prepare('SELECT id FROM companies WHERE id = ?').get(req.params.id);
    if (!company) return res.status(404).json({ error: 'Company not found' });
    db.prepare('UPDATE companies SET sync_modules = ? WHERE id = ?').run(JSON.stringify(req.body), req.params.id);
    res.json({ success: true });
});

// ===== OPTIONAL MODULE REPORTS =====

app.get('/api/dashboard/gst-summary', (req, res) => {
    const { companyId, fromDate, toDate } = req.query;
    if (!companyId) return res.status(400).json({ error: 'companyId required' });
    const from = fromDate || '2024-04-01';
    const to = toDate || '2025-03-31';

    const rows = db.prepare(`
        SELECT voucher_type, COUNT(*) as count, SUM(taxable_value) as taxable,
               SUM(igst) as igst, SUM(cgst) as cgst, SUM(sgst) as sgst, SUM(cess) as cess
        FROM gst_entries
        WHERE company_id = ? AND date >= ? AND date <= ?
        GROUP BY voucher_type
        ORDER BY taxable DESC
    `).all(companyId, from, to);

    const monthly = db.prepare(`
        SELECT substr(date,1,7) as month, SUM(taxable_value) as taxable,
               SUM(igst+cgst+sgst+cess) as total_tax, COUNT(*) as count
        FROM gst_entries
        WHERE company_id = ? AND date >= ? AND date <= ?
        GROUP BY month ORDER BY month
    `).all(companyId, from, to);

    res.json({ byType: rows, monthly });
});

app.get('/api/dashboard/cost-centre-analysis', (req, res) => {
    const { companyId, fromDate, toDate } = req.query;
    if (!companyId) return res.status(400).json({ error: 'companyId required' });
    const from = fromDate || '2024-04-01';
    const to = toDate || '2025-03-31';

    // Cost centre vs expense ledgers (amounts where cost centre allocation exists)
    const byCentre = db.prepare(`
        SELECT cost_centre, SUM(ABS(amount)) as total_amount, COUNT(DISTINCT ledger_name) as ledger_count
        FROM cost_allocations
        WHERE company_id = ? AND date >= ? AND date <= ?
        GROUP BY cost_centre ORDER BY total_amount DESC
    `).all(companyId, from, to);

    const centres = db.prepare('SELECT name, parent, category FROM cost_centres WHERE company_id = ?').all(companyId);

    res.json({ byCentre, centres });
});

app.get('/api/dashboard/payroll-summary', (req, res) => {
    const { companyId, fromDate, toDate } = req.query;
    if (!companyId) return res.status(400).json({ error: 'companyId required' });
    const from = fromDate || '2024-04-01';
    const to = toDate || '2025-03-31';

    const byEmployee = db.prepare(`
        SELECT employee_name, SUM(ABS(amount)) as total, COUNT(DISTINCT date) as payslips
        FROM payroll_entries
        WHERE company_id = ? AND date >= ? AND date <= ? AND employee_name != ''
        GROUP BY employee_name ORDER BY total DESC LIMIT 50
    `).all(companyId, from, to);

    const byPayHead = db.prepare(`
        SELECT pay_head, SUM(ABS(amount)) as total
        FROM payroll_entries
        WHERE company_id = ? AND date >= ? AND date <= ? AND pay_head != ''
        GROUP BY pay_head ORDER BY total DESC
    `).all(companyId, from, to);

    const monthly = db.prepare(`
        SELECT substr(date,1,7) as month, SUM(ABS(amount)) as total
        FROM payroll_entries
        WHERE company_id = ? AND date >= ? AND date <= ?
        GROUP BY month ORDER BY month
    `).all(companyId, from, to);

    res.json({ byEmployee, byPayHead, monthly });
});

// On-demand stock item ledger extraction + retrieval
app.post('/api/sync/stock-item-ledger', async (req, res) => {
    const { companyId, companyName, itemName, fromDate, toDate } = req.body;
    if (!companyId || !itemName || !fromDate || !toDate) {
        return res.status(400).json({ error: 'companyId, itemName, fromDate, toDate required' });
    }
    const host = getSetting('tally_host') || 'localhost';
    const port = parseInt(getSetting('tally_port') || '9000');
    const extractor = new DataExtractor(db, { host, port });
    try {
        const count = await extractor.extractStockItemLedger(companyId, companyName, itemName, fromDate, toDate);
        res.json({ success: true, rowCount: count });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/dashboard/stock-item-ledger', (req, res) => {
    const { companyId, itemName, fromDate, toDate } = req.query;
    if (!companyId || !itemName) return res.status(400).json({ error: 'companyId and itemName required' });
    const from = fromDate || '2024-04-01';
    const to = toDate || '2025-03-31';

    const rows = db.prepare(`
        SELECT date, voucher_type, voucher_number, party_name, quantity, amount
        FROM stock_item_ledger
        WHERE company_id = ? AND item_name = ? AND date >= ? AND date <= ?
        ORDER BY date
    `).all(companyId, itemName, from, to);

    // Running balance
    let runningQty = 0;
    const enriched = rows.map(r => {
        runningQty += r.quantity;
        return { ...r, running_qty: runningQty };
    });

    res.json(enriched);
});

// ===== REPORT DOWNLOAD =====
const { generatePDF, generateExcel, fmtINR, fmtLakhs } = require('./report-generator');
const { generateDocx } = require('./docx-generator');

const PL_LINES = [
    { key: 'revenue',          label: 'Revenue (Sales)',   bold: false },
    { key: 'directIncome',     label: 'Direct Income',     bold: false },
    { key: 'purchase',         label: 'COGS (Purchase)',   bold: false },
    { key: 'directExpenses',   label: 'Direct Expenses',   bold: false },
    { key: 'openingStock',     label: 'Opening Stock',     bold: false },
    { key: 'closingStock',     label: 'Closing Stock',     bold: false },
    { key: 'grossProfit',      label: 'GROSS PROFIT',      bold: true,  line: 'top' },
    { key: 'indirectExpenses', label: 'Indirect Expenses', bold: false },
    { key: 'indirectIncome',   label: 'Indirect Income',   bold: false },
    { key: 'netProfit',        label: 'NET PROFIT',        bold: true,  line: 'both' },
];

function buildFilterLabel(query) {
    const parts = [query.state, query.city, query.location,
                   (query.type && query.type !== 'All') ? query.type : '']
        .filter(v => v && v.trim());
    return parts.length ? parts.join(' > ') : 'All Companies';
}

function buildReportFilename(query, format) {
    const prefix = format === 'docx' ? 'CFO_Insights' : 'TallyVision_Report';
    const parts = [prefix];
    const filters = [query.state, query.city, query.location,
                     (query.type && query.type !== 'All') ? query.type : '']
        .filter(v => v && v.trim())
        .map(v => v.replace(/\s+/g, '-'));
    if (filters.length === 0) filters.push('All');
    parts.push(...filters);
    if (query.fromDate) parts.push(query.fromDate);
    if (query.toDate) parts.push(query.toDate);
    const extMap = { pdf: 'pdf', xlsx: 'xlsx', docx: 'docx' };
    return parts.join('_') + '.' + (extMap[format] || format);
}

/**
 * Build a columnar P&L statement with up to three header levels.
 *
 * Header levels (built dynamically based on what's in the selection):
 *   Level 1 (top):  City          — shown when multiple cities
 *   Level 2 (mid):  Location      — shown when any city has multiple locations
 *   Level 3 (bot):  Stream type   — shown when All Types selected & multiple types exist
 *
 * Scenarios:
 *   A. Multi-city + multi-location + All Types → City > Location > Stream  (3-level)
 *   B. Multi-city + single-loc-each + All Types → City > Stream            (2-level)
 *   C. Single city + multi-location + All Types → Location > Stream        (2-level)
 *   D. Single city + single-loc + All Types     → Stream only              (1-level)
 *   E. Specific type + multi-city/location        → City > Location columns  (1-level or 2-level, no stream sub-level)
 *   F. Specific type + single city + single loc   → Single column
 */
function buildPLStatement(req, ids, from, to) {
    const type = req.query.type || 'All';

    // Fetch company metadata for the matched IDs
    const companies = db.prepare(
        `SELECT id, city, location, entity_type FROM companies
         WHERE id IN (${idPh(ids)}) AND is_active = 1`
    ).all(...ids);

    const cities    = [...new Set(companies.filter(c => c.city).map(c => c.city))].sort();
    const locations = [...new Set(companies.filter(c => c.location).map(c => c.location))].sort();
    const types     = [...new Set(companies.filter(c => c.entity_type).map(c => c.entity_type))].sort();

    const multiCity = cities.length > 1;
    const multiLoc  = locations.length > 1;
    const multiType = (!type || type === 'All') && types.length > 1;

    // Check if any city has multiple locations
    const anyMultiLoc = cities.some(city => {
        const locs = [...new Set(companies.filter(c => c.city === city && c.location).map(c => c.location))];
        return locs.length > 1;
    });

    if (multiType && (multiCity || multiLoc)) {
        // ── Columnar with grouping ──
        const columns = [];
        // Level 1 groups: cities (only when multiple cities)
        const level1 = multiCity ? [] : null;
        // Level 2 groups: locations (only when any city has multiple locations)
        const level2 = anyMultiLoc ? [] : null;

        for (const city of cities) {
            const cityLocs = [...new Set(
                companies.filter(c => c.city === city && c.location).map(c => c.location)
            )].sort();

            let citySpan = 0;

            for (const loc of cityLocs) {
                const locTypes = [...new Set(
                    companies.filter(c => c.city === city && c.location === loc && c.entity_type).map(c => c.entity_type)
                )].sort();

                if (level2) {
                    level2.push({ label: loc, span: locTypes.length });
                }

                for (const et of locTypes) {
                    const etIds = companies.filter(c => c.city === city && c.location === loc && c.entity_type === et).map(c => c.id);
                    if (etIds.length > 0) {
                        columns.push({ name: et, data: computeKPIData(etIds, from, to) });
                        citySpan++;
                    }
                }
            }

            if (level1) {
                level1.push({ label: city, span: citySpan });
            }
        }

        // Total column
        if (level1) level1.push({ label: 'Total', span: 1 });
        if (level2) level2.push({ label: '', span: 1 });
        columns.push({ name: 'Total', data: computeKPIData(ids, from, to) });

        return { columnar: true, level1, level2, columns, lines: PL_LINES };

    } else if (multiType) {
        // ── One-level: Stream only (single city, single location) ──
        const columns = [];
        for (const et of types) {
            const etIds = companies.filter(c => c.entity_type === et).map(c => c.id);
            if (etIds.length > 0) {
                columns.push({ name: et, data: computeKPIData(etIds, from, to) });
            }
        }
        columns.push({ name: 'Total', data: computeKPIData(ids, from, to) });
        return { columnar: true, level1: null, level2: null, columns, lines: PL_LINES };

    } else if (multiCity || multiLoc) {
        // ── Specific type selected but multiple cities/locations → City > Location columns ──
        const columns = [];
        const level1 = multiCity ? [] : null;

        for (const city of cities) {
            const cityLocs = [...new Set(
                companies.filter(c => c.city === city && c.location).map(c => c.location)
            )].sort();

            let citySpan = 0;

            for (const loc of cityLocs) {
                const locIds = companies.filter(c => c.city === city && c.location === loc).map(c => c.id);
                if (locIds.length > 0) {
                    columns.push({ name: loc, data: computeKPIData(locIds, from, to) });
                    citySpan++;
                }
            }

            if (level1) {
                level1.push({ label: city, span: citySpan });
            }
        }

        // Total column
        if (level1) level1.push({ label: 'Total', span: 1 });
        columns.push({ name: 'Total', data: computeKPIData(ids, from, to) });

        return { columnar: true, level1, level2: null, columns, lines: PL_LINES };

    } else {
        // ── Single column (single city, single location, specific type) ──
        const label = type !== 'All' ? type : (types[0] || 'All');
        return { columnar: false, level1: null, level2: null, columns: [{ name: label, data: computeKPIData(ids, from, to) }], lines: PL_LINES };
    }
}

function computeMonthlyTrendData(ids, from, to) {
    const { directCredit, indirectCredit, directDebit, indirectDebit } = buildPLGroupSets(ids);
    const salesSet    = new Set(getGroupTree(ids, 'Sales Accounts'));
    const purchaseSet = new Set(getGroupTree(ids, 'Purchase Accounts'));

    const tbRows = db.prepare(`
        SELECT period_from as month, group_name,
               SUM(net_debit) as net_debit, SUM(net_credit) as net_credit
        FROM trial_balance t
        WHERE company_id IN (${idPh(ids)})
          AND period_from >= ? AND period_to <= ?
          AND group_name IS NOT NULL
          AND NOT EXISTS (
              SELECT 1 FROM trial_balance t2
              WHERE t2.company_id = t.company_id
                AND t2.ledger_name = t.ledger_name
                AND t2.period_from = t.period_from
                AND t2.period_to < t.period_to
          )
        GROUP BY period_from, group_name
    `).all(...ids, from, to);

    const months = {};
    for (const row of tbRows) {
        const grp = row.group_name;
        if (!months[row.month]) months[row.month] = { sales: 0, directInc: 0, purchase: 0, directExp: 0, indirectInc: 0, indirectExp: 0 };
        const m = months[row.month];
        const dr = row.net_debit  || 0;
        const cr = row.net_credit || 0;
        if (salesSet.has(grp))              m.sales      += (cr - dr);
        else if (directCredit.has(grp))     m.directInc  += (cr - dr);
        if (purchaseSet.has(grp))           m.purchase   -= (dr - cr);
        else if (directDebit.has(grp))      m.directExp  -= (dr - cr);
        if (indirectCredit.has(grp))        m.indirectInc += (cr - dr);
        if (indirectDebit.has(grp))         m.indirectExp -= (dr - cr);
    }

    return Object.entries(months)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, d]) => {
            const allDC = d.sales + d.directInc;
            const allDD = d.purchase + d.directExp;
            const grossProfit = allDC + allDD;
            const netProfit   = grossProfit + d.indirectInc + d.indirectExp;
            return {
                month,
                revenue: allDC,
                sales: d.sales,
                directIncome: d.directInc,
                purchase: -d.purchase,
                directExpenses: -d.directExp,
                indirectExpenses: -d.indirectExp,
                indirectIncome: d.indirectInc,
                grossProfit,
                netProfit
            };
        });
}

// ===== CFO INSIGHTS DATA ASSEMBLY =====

function pctChange(current, prior) {
    if (!prior || prior === 0) return current > 0 ? 100 : (current < 0 ? -100 : 0);
    return ((current - prior) / Math.abs(prior)) * 100;
}

function generateNarrativeBullets(cur, prior, ytd, arAgeing, closingStockInsights, pharmaInsights) {
    const bullets = [];
    const revChange = pctChange(cur.revenue, prior.revenue);
    const dir = revChange >= 0 ? 'grew' : 'declined';
    bullets.push(`Revenue ${dir} ${Math.abs(revChange).toFixed(1)}% MoM to ${fmtINR(cur.revenue)}.`);

    const curNPM = cur.revenue ? (cur.netProfit / cur.revenue * 100) : 0;
    const priorNPM = prior.revenue ? (prior.netProfit / prior.revenue * 100) : 0;
    const npmDir = curNPM >= priorNPM ? 'improved' : 'fell';
    bullets.push(`Net Profit margin ${npmDir} from ${priorNPM.toFixed(1)}% to ${curNPM.toFixed(1)}%.`);

    const cashChg = pctChange(cur.cashBankBalance, prior.cashBankBalance);
    const cashDir = cashChg >= 0 ? 'rose' : 'dipped';
    bullets.push(`Cash reserves ${cashDir} ${Math.abs(cashChg).toFixed(1)}% to ${fmtINR(cur.cashBankBalance)}.`);

    if (arAgeing && arAgeing.length > 0) {
        const totalAR = arAgeing.reduce((s, r) => s + (r.total || 0), 0);
        const over90 = arAgeing.reduce((s, r) => s + (r['90_plus'] || 0), 0);
        const pct90 = totalAR > 0 ? (over90 / totalAR * 100).toFixed(0) : 0;
        bullets.push(`Outstanding receivables at ${fmtINR(totalAR)} with ${pct90}% beyond 90 days.`);
    }

    // Supplementary data bullets
    if (closingStockInsights) {
        const k = closingStockInsights.kpis;
        bullets.push(`Closing stock valued at ${fmtLakhs(k.totalStockValue)} L (MRP) with ${k.marginPct}% margin over purchase cost.`);
        if (k.expiredBatchCount > 0) {
            bullets.push(`Expired stock alert: ${fmtLakhs(k.expiredStockValue)} L across ${k.expiredBatchCount} batches — write-off review recommended.`);
        }
        if (k.nearExpiryBatchCount > 0) {
            bullets.push(`Near-expiry warning: ${fmtLakhs(k.nearExpiryStockValue)} L in stock expiring within 3 months (${k.nearExpiryBatchCount} batches).`);
        }
    }

    if (pharmaInsights) {
        const p = pharmaInsights.kpis;
        bullets.push(`Pharma sales: ${fmtLakhs(p.totalSalesAmount)} L across ${p.uniqueBills.toLocaleString('en-IN')} bills (avg bill value: ${fmtINR(p.avgBillValue)}).`);
    }

    return bullets;
}

// ── Supplementary Data Helpers for CFO Report ──

/**
 * Build supplementary Direct Income analytics from uploaded Excel files.
 * Returns KPIs, department breakdown, doctor revenue, weekly trend — or null.
 */
function buildDirectIncomeSupplementary(companyIds, from, to) {
    const periodMonths = [];
    const startD = new Date(from + 'T00:00:00');
    const endD = new Date(to + 'T00:00:00');
    let cur = new Date(startD.getFullYear(), startD.getMonth(), 1);
    while (cur <= endD) {
        periodMonths.push(`${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}`);
        cur.setMonth(cur.getMonth() + 1);
    }
    if (!periodMonths.length) return null;

    const monthPh = periodMonths.map(() => '?').join(',');
    const cPh = companyIds.map(() => '?').join(',');
    const q = `SELECT row_data FROM excel_data WHERE category = 'direct_income' AND period_month IN (${monthPh}) AND (company_id IN (${cPh}) OR company_id IS NULL)`;
    const rawRows = db.prepare(q).all(...periodMonths, ...companyIds);
    if (!rawRows.length) return null;

    const rows = rawRows.map(r => JSON.parse(r.row_data));
    const num = (v) => {
        if (v === null || v === undefined || v === '') return 0;
        if (typeof v === 'object' && v.formula) return Number(v.result) || 0;
        return Number(v) || 0;
    };

    // Order-level rows (have Bill Date)
    const orderRows = rows.filter(r => {
        const bd = r['Bill Date'];
        return bd && bd !== '' && typeof bd !== 'object';
    });

    // KPIs
    let totalBilled = 0, totalCollections = 0, totalRefunds = 0, totalReturns = 0;
    const patientNames = new Set();
    for (const r of orderRows) {
        totalBilled += num(r['Billed']);
        totalCollections += num(r['Paid']);
        const refund = num(r['Refund']);
        totalRefunds += refund;
        if (refund > 0) totalReturns++;
        const name = (r['Name'] || '').toString().trim();
        if (name) patientNames.add(name.toLowerCase());
    }
    const totalOrders = orderRows.length;
    const uniquePatients = patientNames.size;
    const avgBillingValue = totalOrders ? totalBilled / totalOrders : 0;
    const collectionRate = totalBilled ? (totalCollections / totalBilled) * 100 : 0;

    // Department-wise
    const deptMap = {};
    for (const r of rows) {
        const dept = (r['Dept.'] || r['Dept'] || '').toString().trim();
        if (!dept) continue;
        const price = num(r['Item Price']);
        if (!deptMap[dept]) deptMap[dept] = { total: 0, count: 0 };
        deptMap[dept].total += price;
        deptMap[dept].count++;
    }
    const departments = Object.entries(deptMap)
        .map(([name, d]) => ({ name, total: d.total, count: d.count }))
        .sort((a, b) => b.total - a.total).slice(0, 15);

    // Weekly Billing Trend
    function parseDate(val) {
        if (!val) return null;
        if (val instanceof Date) return val;
        const s = String(val).trim();
        const dmyMatch = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
        if (dmyMatch) return new Date(Number(dmyMatch[3]), Number(dmyMatch[2]) - 1, Number(dmyMatch[1]));
        const isoMatch = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
        if (isoMatch) return new Date(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
        const d = new Date(s);
        return isNaN(d.getTime()) ? null : d;
    }
    const weekMap = {};
    for (const r of orderRows) {
        const d = parseDate(r['Bill Date']);
        if (!d) continue;
        const day = d.getDay();
        const diff = d.getDate() - day + (day === 0 ? -6 : 1);
        const weekStart = new Date(d);
        weekStart.setDate(diff);
        const wsKey = weekStart.toISOString().slice(0, 10);
        const wsDay = String(weekStart.getDate()).padStart(2, '0');
        const wsMonth = weekStart.toLocaleString('en-IN', { month: 'short' });
        const label = `${wsDay} ${wsMonth}`;
        if (!weekMap[wsKey]) weekMap[wsKey] = { label, weekStart: wsKey, billed: 0, collected: 0 };
        weekMap[wsKey].billed += num(r['Billed']);
        weekMap[wsKey].collected += num(r['Paid']);
    }
    const weeklyTrend = Object.values(weekMap).sort((a, b) => a.weekStart.localeCompare(b.weekStart));

    // Doctor-wise Revenue
    const docMap = {};
    for (const r of rows) {
        const doc = (r['Billed Doctor'] || '').toString().trim();
        if (!doc) continue;
        const price = num(r['Item Price']);
        if (!docMap[doc]) docMap[doc] = { total: 0, count: 0 };
        docMap[doc].total += price;
        docMap[doc].count++;
    }
    const doctors = Object.entries(docMap)
        .map(([name, d]) => ({ name, total: d.total, itemCount: d.count }))
        .sort((a, b) => b.total - a.total);

    return {
        kpis: {
            totalBilled: Math.round(totalBilled),
            totalCollections: Math.round(totalCollections),
            collectionRate: Math.round(collectionRate * 10) / 10,
            totalOrders,
            uniquePatients,
            avgBillingValue: Math.round(avgBillingValue),
            totalReturns,
            totalRefunds: Math.round(totalRefunds),
        },
        departments,
        weeklyTrend,
        doctors,
    };
}

function buildPharmaInsightsData(companyIds, from, to) {
    const periodMonths = [];
    const startD = new Date(from + 'T00:00:00');
    const endD = new Date(to + 'T00:00:00');
    let cur = new Date(startD.getFullYear(), startD.getMonth(), 1);
    while (cur <= endD) {
        periodMonths.push(`${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}`);
        cur.setMonth(cur.getMonth() + 1);
    }
    if (!periodMonths.length) return null;

    const monthPh = periodMonths.map(() => '?').join(',');
    let q, params;
    if (companyIds && companyIds.length) {
        const cPh = companyIds.map(() => '?').join(',');
        q = `SELECT period_month, row_data FROM excel_data WHERE category = 'revenue' AND period_month IN (${monthPh}) AND (company_id IN (${cPh}) OR company_id IS NULL)`;
        params = [...periodMonths, ...companyIds];
    } else {
        q = `SELECT period_month, row_data FROM excel_data WHERE category = 'revenue' AND period_month IN (${monthPh})`;
        params = [...periodMonths];
    }
    const rawRows = db.prepare(q).all(...params);
    if (!rawRows.length) return null;

    const num = (v) => {
        if (v === null || v === undefined || v === '') return 0;
        if (typeof v === 'number') return v;
        if (typeof v === 'object' && v.formula) return Number(v.result) || 0;
        return Number(v) || 0;
    };

    function normalizePharmaRow(row) {
        if ('Sales Amount' in row) {
            return {
                drugName: String(row['Drug Name'] || ''),
                qty: num(row['Qty']),
                salesAmount: num(row['Sales Amount']),
                purchaseAmount: num(row['Purchase Amount']),
                referredBy: (row['Referred by'] || '').toString().trim(),
                billNo: String(row['Bill No'] || '')
            };
        }
        if ('col_3' in row && typeof row.col_9 === 'number') {
            const keys = Object.keys(row);
            return {
                drugName: String(row.col_3 || ''),
                qty: num(row.col_6),
                salesAmount: num(row.col_9),
                purchaseAmount: num(row.col_13),
                referredBy: '',
                billNo: String(row[keys[0]] || '')
            };
        }
        return null;
    }

    let totalSalesAmount = 0, totalPurchaseAmount = 0, totalQty = 0;
    const billSet = new Set();
    const drugRevMap = {};
    const drugProfMap = {};
    const docMap = {};

    for (const raw of rawRows) {
        const row = JSON.parse(raw.row_data);
        const n = normalizePharmaRow(row);
        if (!n || !n.drugName || n.salesAmount === 0) continue;

        totalSalesAmount += n.salesAmount;
        totalPurchaseAmount += n.purchaseAmount;
        totalQty += n.qty;
        if (n.billNo) billSet.add(n.billNo);

        // Drug revenue
        if (!drugRevMap[n.drugName]) drugRevMap[n.drugName] = { total: 0, qty: 0 };
        drugRevMap[n.drugName].total += n.salesAmount;
        drugRevMap[n.drugName].qty += n.qty;

        // Drug profit
        const profit = n.salesAmount - n.purchaseAmount;
        if (!drugProfMap[n.drugName]) drugProfMap[n.drugName] = { profit: 0, sales: 0, purchase: 0 };
        drugProfMap[n.drugName].profit += profit;
        drugProfMap[n.drugName].sales += n.salesAmount;
        drugProfMap[n.drugName].purchase += n.purchaseAmount;

        // Doctor
        if (n.referredBy) {
            if (!docMap[n.referredBy]) docMap[n.referredBy] = { total: 0, billCount: 0 };
            docMap[n.referredBy].total += n.salesAmount;
            docMap[n.referredBy].billCount++;
        }
    }

    const computedGrossProfit = totalSalesAmount - totalPurchaseAmount;
    const profitMarginPct = totalSalesAmount > 0 ? (computedGrossProfit / totalSalesAmount * 100) : 0;
    const uniqueBills = billSet.size;
    const avgBillValue = uniqueBills > 0 ? Math.round(totalSalesAmount / uniqueBills) : 0;

    const topDrugsByRevenue = Object.entries(drugRevMap)
        .map(([name, v]) => ({ name, ...v }))
        .sort((a, b) => b.total - a.total)
        .slice(0, 10);

    const topDrugsByProfit = Object.entries(drugProfMap)
        .map(([name, v]) => ({ name, ...v, marginPct: v.sales > 0 ? (v.profit / v.sales * 100) : 0 }))
        .sort((a, b) => b.profit - a.profit)
        .slice(0, 10);

    const doctorRevenue = Object.entries(docMap)
        .map(([name, v]) => ({ name, ...v }))
        .sort((a, b) => b.total - a.total)
        .slice(0, 5);

    return {
        kpis: {
            totalSalesAmount: Math.round(totalSalesAmount),
            computedGrossProfit: Math.round(computedGrossProfit),
            profitMarginPct: Math.round(profitMarginPct * 10) / 10,
            totalQtySold: totalQty,
            uniqueBills,
            avgBillValue
        },
        topDrugsByRevenue,
        topDrugsByProfit,
        doctorRevenue
    };
}

function buildClosingStockInsightsData(companyIds, from, to) {
    const periodMonths = [];
    const startD = new Date(from + 'T00:00:00');
    const endD = new Date(to + 'T00:00:00');
    let cur = new Date(startD.getFullYear(), startD.getMonth(), 1);
    while (cur <= endD) {
        periodMonths.push(`${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}`);
        cur.setMonth(cur.getMonth() + 1);
    }
    if (!periodMonths.length) return null;

    const monthPh = periodMonths.map(() => '?').join(',');
    let q, params;
    if (companyIds && companyIds.length) {
        const cPh = companyIds.map(() => '?').join(',');
        q = `SELECT period_month, row_data FROM excel_data WHERE category = 'closing_stock' AND period_month IN (${monthPh}) AND (company_id IN (${cPh}) OR company_id IS NULL)`;
        params = [...periodMonths, ...companyIds];
    } else {
        q = `SELECT period_month, row_data FROM excel_data WHERE category = 'closing_stock' AND period_month IN (${monthPh})`;
        params = [...periodMonths];
    }
    const rawRows = db.prepare(q).all(...params);
    if (!rawRows.length) return null;

    // Find latest month (snapshot)
    const actualMonths = [...new Set(rawRows.map(r => r.period_month))].sort();
    const latestMonth = actualMonths[actualMonths.length - 1];
    const latestRows = rawRows.filter(r => r.period_month === latestMonth);

    const num = (v) => {
        if (v === null || v === undefined || v === '') return 0;
        if (typeof v === 'number') return v;
        if (typeof v === 'object' && v.formula) return Number(v.result) || 0;
        return Number(v) || 0;
    };

    const today = new Date();
    const threeMonthsFromNow = new Date(today);
    threeMonthsFromNow.setMonth(threeMonthsFromNow.getMonth() + 3);
    const oneYearAgo = new Date(today);
    oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);

    function parseDate(str) {
        if (!str) return null;
        const s = String(str).trim();
        const parts = s.split('/');
        if (parts.length === 3) {
            const d = parseInt(parts[0], 10);
            const m = parseInt(parts[1], 10) - 1;
            const y = parseInt(parts[2], 10);
            if (!isNaN(d) && !isNaN(m) && !isNaN(y)) return new Date(y, m, d);
        }
        const dt = new Date(s);
        return isNaN(dt.getTime()) ? null : dt;
    }

    let totalStockValue = 0, totalPurchaseValue = 0, activeSKUs = new Set(), totalBatches = 0;
    let expiredStockValue = 0, expiredBatchCount = 0;
    let nearExpiryStockValue = 0, nearExpiryBatchCount = 0;
    let slowMovingValue = 0, slowMovingBatchCount = 0;
    const stockistMap = {}, mfgMap = {};
    const expiredItems = [], nearExpiryItems = [], slowMovingItems = [];

    for (const raw of latestRows) {
        const row = JSON.parse(raw.row_data);
        const keys = Object.keys(row);
        const productName = (row[keys[0]] || '').toString().trim();
        if (!productName || productName.length < 2) continue;
        if (/^(period|page|printed|address|report|sl\.?\s*no|sr\.?\s*no|s\.no|product)/i.test(productName)) continue;

        const avlQty = num(row.col_8);
        if (avlQty <= 0) continue;

        const manufacturer = (row.col_3 || '').toString().trim();
        const stockist = (row.col_4 || '').toString().trim();
        const batchNo = (row.col_5 || '').toString().trim();
        const receivedDateStr = (row.col_6 || '').toString().trim();
        const expiryDateStr = (row.col_7 || '').toString().trim();
        const purchaseValue = num(row.col_12);
        const stockValue = num(row.col_13);
        const expiryDate = parseDate(expiryDateStr);
        const receivedDate = parseDate(receivedDateStr);

        totalStockValue += stockValue;
        totalPurchaseValue += purchaseValue;
        activeSKUs.add(productName);
        totalBatches++;

        const isExpired = expiryDate && expiryDate < today;
        const isNearExpiry = expiryDate && !isExpired && expiryDate <= threeMonthsFromNow;

        if (isExpired) {
            expiredStockValue += stockValue;
            expiredBatchCount++;
            expiredItems.push({ product: productName, manufacturer, batchNo, expiryDate: expiryDateStr, avlQty, stockValue });
        }
        if (isNearExpiry) {
            nearExpiryStockValue += stockValue;
            nearExpiryBatchCount++;
            nearExpiryItems.push({ product: productName, manufacturer, batchNo, expiryDate: expiryDateStr, avlQty, stockValue, expiryDt: expiryDate });
        }
        if (receivedDate && receivedDate < oneYearAgo) {
            slowMovingValue += stockValue;
            slowMovingBatchCount++;
            slowMovingItems.push({ product: productName, manufacturer, receivedDate: receivedDateStr, avlQty, stockValue });
        }
        if (stockist) {
            if (!stockistMap[stockist]) stockistMap[stockist] = { stockValue: 0, batchCount: 0 };
            stockistMap[stockist].stockValue += stockValue;
            stockistMap[stockist].batchCount++;
        }
        if (manufacturer) {
            if (!mfgMap[manufacturer]) mfgMap[manufacturer] = { stockValue: 0, batchCount: 0 };
            mfgMap[manufacturer].stockValue += stockValue;
            mfgMap[manufacturer].batchCount++;
        }
    }

    expiredItems.sort((a, b) => b.stockValue - a.stockValue);
    nearExpiryItems.sort((a, b) => (a.expiryDt?.getTime() || 0) - (b.expiryDt?.getTime() || 0));
    slowMovingItems.sort((a, b) => b.stockValue - a.stockValue);

    const marginPct = totalStockValue > 0 ? ((totalStockValue - totalPurchaseValue) / totalStockValue) * 100 : 0;
    const safeStockValue = totalStockValue - expiredStockValue - nearExpiryStockValue;

    return {
        latestMonth,
        kpis: {
            totalStockValue: Math.round(totalStockValue),
            totalPurchaseValue: Math.round(totalPurchaseValue),
            marginPct: Math.round(marginPct * 10) / 10,
            activeSKUs: activeSKUs.size,
            totalBatches,
            expiredStockValue: Math.round(expiredStockValue),
            expiredBatchCount,
            nearExpiryStockValue: Math.round(nearExpiryStockValue),
            nearExpiryBatchCount,
            slowMovingValue: Math.round(slowMovingValue),
            slowMovingBatchCount,
            safeStockValue: Math.round(safeStockValue)
        },
        topStockists: Object.entries(stockistMap).map(([name, v]) => ({ name, ...v })).sort((a, b) => b.stockValue - a.stockValue).slice(0, 10),
        topManufacturers: Object.entries(mfgMap).map(([name, v]) => ({ name, ...v })).sort((a, b) => b.stockValue - a.stockValue).slice(0, 10),
        expiredItems: expiredItems.slice(0, 15),
        nearExpiryItems: nearExpiryItems.slice(0, 10).map(({ expiryDt, ...rest }) => rest),
        slowMovingItems: slowMovingItems.slice(0, 10)
    };
}

function buildCFOActionItems(arAgeing, closingStockInsights, pharmaInsights) {
    const items = [];

    if (closingStockInsights) {
        const k = closingStockInsights.kpis;
        if (k.expiredBatchCount > 0) {
            items.push({ priority: 'high', category: 'Inventory', description: `Review ${fmtLakhs(k.expiredStockValue)} L of expired inventory (${k.expiredBatchCount} batches) for potential write-off.` });
        }
        if (k.nearExpiryBatchCount > 0) {
            items.push({ priority: 'high', category: 'Inventory', description: `${fmtLakhs(k.nearExpiryStockValue)} L of stock expiring within 3 months (${k.nearExpiryBatchCount} batches) — consider clearance pricing or returns.` });
        }
        if (k.slowMovingBatchCount > 0) {
            items.push({ priority: 'medium', category: 'Inventory', description: `${fmtLakhs(k.slowMovingValue)} L in slow-moving stock (received >1 year ago, ${k.slowMovingBatchCount} batches) — evaluate for liquidation.` });
        }
        // Supplier concentration
        if (closingStockInsights.topStockists.length > 0 && k.totalStockValue > 0) {
            const topPct = (closingStockInsights.topStockists[0].stockValue / k.totalStockValue * 100).toFixed(0);
            if (topPct > 35) {
                items.push({ priority: 'medium', category: 'Supply Chain', description: `Top stockist "${closingStockInsights.topStockists[0].name}" holds ${topPct}% of total stock value — evaluate supplier diversification.` });
            }
        }
    }

    if (arAgeing && arAgeing.length > 0) {
        const over90 = arAgeing.reduce((s, r) => s + (r['90_plus'] || 0), 0);
        const partiesOver90 = arAgeing.filter(r => (r['90_plus'] || 0) > 0).length;
        if (over90 > 0) {
            items.push({ priority: 'high', category: 'Collections', description: `${fmtLakhs(over90)} L in receivables beyond 90 days from ${partiesOver90} parties — escalate recovery efforts.` });
        }
    }

    return items;
}

function buildCFOInsightsData(req, ids, from, to) {
    // ── Derive date periods ──
    const curMonthEnd = to;
    const curMonthStart = startOfMonth(to);
    const priorEnd = endOfMonth(subtractMonth(to, 1));
    const priorStart = startOfMonth(priorEnd);
    const smlyEnd = endOfMonth(subtractYear(curMonthEnd, 1));
    const smlyStart = startOfMonth(smlyEnd);
    const sixMAgo = startOfMonth(subtractMonth(to, 5));

    // ── Section 1: Executive Summary ──
    const currentKPI  = computeKPIData(ids, curMonthStart, curMonthEnd);
    const priorKPI    = computeKPIData(ids, priorStart, priorEnd);
    const ytdKPI      = computeKPIData(ids, from, to);

    // ── Section 2: P&L Comparison ──
    const smlyKPI     = computeKPIData(ids, smlyStart, smlyEnd);
    const plComparison = {
        currentLabel: monthLabel(curMonthStart),
        priorLabel:   monthLabel(priorStart),
        smlyLabel:    monthLabel(smlyStart),
        current: currentKPI, prior: priorKPI, smly: smlyKPI
    };

    // Columnar P&L (geographic)
    const plStatement = buildPLStatement(req, ids, from, to);
    const isConsolidated = plStatement.columnar && plStatement.columns.length > 2;

    // Revenue Concentration (Top 5, YTD)
    const lgMap = buildLedgerGroupMap(ids);
    const { directCredit, directDebit, indirectDebit } = buildPLGroupSets(ids);
    const tbLedgers = getLedgerFlowsTB(ids, from, to);
    // FIX: Use Sales groups only (not all directCredit) and guard against zero revenue
    const salesGroupSet = new Set(getGroupTree(ids, 'Sales Accounts'));
    const topRevenue = getTopLedgers(tbLedgers, lgMap, salesGroupSet, 5, false);
    const totalRevForConc = Math.abs(ytdKPI.revenue) || 0;
    const revenueConcentration = totalRevForConc === 0 ? [] : topRevenue.map(r => ({
        name: r.ledger_name, amount: r.total,
        pct: Math.min(100, (r.total / totalRevForConc * 100)).toFixed(1)
    }));

    // Direct Income Breakdown (directCredit minus Sales groups — salesGroupSet already computed above)
    const directIncOnly = new Set(directCredit);
    salesGroupSet.forEach(g => directIncOnly.delete(g));
    const directIncByLedger = getTopLedgers(tbLedgers, lgMap, directIncOnly, 10, false);
    const totalDirectInc = directIncByLedger.reduce((s, r) => s + r.total, 0) || 1;
    const directIncomeBreakdown = directIncByLedger.map(r => ({
        name: r.ledger_name, amount: r.total,
        pct: (r.total / totalDirectInc * 100).toFixed(1)
    }));

    // Expense Breakdown by Group (for CFO report)
    const directExpByGroup = getTotalsByGroup(tbLedgers, lgMap, directDebit, true);
    const totalDirectExp = directExpByGroup.reduce((s, r) => s + r.total, 0) || 1;
    const directExpenseBreakdown = directExpByGroup.slice(0, 10).map(r => ({
        name: r.category, amount: r.total,
        pct: (r.total / totalDirectExp * 100).toFixed(1)
    }));

    const indirectExpByGroup = getTotalsByGroup(tbLedgers, lgMap, indirectDebit, true);
    const totalIndirectExp = indirectExpByGroup.reduce((s, r) => s + r.total, 0) || 1;
    const indirectExpenseBreakdown = indirectExpByGroup.slice(0, 10).map(r => ({
        name: r.category, amount: r.total,
        pct: (r.total / totalIndirectExp * 100).toFixed(1)
    }));

    // OpEx Trends (last 6 months × top 3 indirect expense groups)
    const trendData = computeMonthlyTrendData(ids, sixMAgo, to);
    // Build per-group monthly breakdown for indirect expenses
    const indDebitSet = indirectDebit;
    const monthlyTBRows = db.prepare(`
        SELECT period_from as month, group_name,
               SUM(net_debit) - SUM(net_credit) as total
        FROM trial_balance t
        WHERE company_id IN (${idPh(ids)})
          AND period_from >= ? AND period_to <= ?
          AND group_name IS NOT NULL
          AND NOT EXISTS (
              SELECT 1 FROM trial_balance t2
              WHERE t2.company_id = t.company_id
                AND t2.ledger_name = t.ledger_name
                AND t2.period_from = t.period_from
                AND t2.period_to < t.period_to
          )
        GROUP BY period_from, group_name
    `).all(...ids, sixMAgo, to);

    // Aggregate by indirect expense group
    const groupTotals = {};
    const groupMonthly = {};
    for (const row of monthlyTBRows) {
        if (!indDebitSet.has(row.group_name)) continue;
        const g = row.group_name;
        groupTotals[g] = (groupTotals[g] || 0) + Math.abs(row.total);
        if (!groupMonthly[g]) groupMonthly[g] = {};
        groupMonthly[g][row.month] = Math.abs(row.total);
    }
    const top3Groups = Object.entries(groupTotals).sort((a, b) => b[1] - a[1]).slice(0, 3).map(e => e[0]);
    const trendMonths = [...new Set(monthlyTBRows.map(r => r.month))].sort();
    const opexTrend = {
        months: trendMonths.map(m => monthLabel(m)),
        groups: top3Groups.map(g => ({
            name: g,
            values: trendMonths.map(m => groupMonthly[g]?.[m] || 0)
        }))
    };

    // ── Section 3: Liquidity & Working Capital ──
    const cashGroups = getGroupTree(ids, 'Cash-in-Hand');
    const bankGroups = getGroupTree(ids, 'Bank Accounts');
    const openingCash = -(computeBSClosing(ids, subtractMonth(curMonthStart, 0), [...cashGroups, ...bankGroups], null, lgMap));
    // Use prior month end as opening = start of current month
    const priorCashBal = -(computeBSClosing(ids, priorEnd, [...cashGroups, ...bankGroups], null, lgMap));
    const cashPosition = {
        opening: priorCashBal,
        closing: currentKPI.cashBankBalance,
        netChange: currentKPI.cashBankBalance - priorCashBal
    };

    // AR Ageing
    const arAgeing = db.prepare(`
        SELECT party_name,
            SUM(CASE WHEN overdue_days <= 30 THEN ABS(outstanding_amount) ELSE 0 END) as "0_30",
            SUM(CASE WHEN overdue_days > 30 AND overdue_days <= 60 THEN ABS(outstanding_amount) ELSE 0 END) as "31_60",
            SUM(CASE WHEN overdue_days > 60 AND overdue_days <= 90 THEN ABS(outstanding_amount) ELSE 0 END) as "61_90",
            SUM(CASE WHEN overdue_days > 90 THEN ABS(outstanding_amount) ELSE 0 END) as "90_plus",
            SUM(ABS(outstanding_amount)) as total
        FROM bills_outstanding WHERE company_id IN (${idPh(ids)}) AND nature = 'receivable'
        GROUP BY party_name ORDER BY total DESC LIMIT 15
    `).all(...ids);

    // AP Ageing
    const apAgeing = db.prepare(`
        SELECT party_name,
            SUM(CASE WHEN overdue_days <= 30 THEN ABS(outstanding_amount) ELSE 0 END) as "0_30",
            SUM(CASE WHEN overdue_days > 30 AND overdue_days <= 60 THEN ABS(outstanding_amount) ELSE 0 END) as "31_60",
            SUM(CASE WHEN overdue_days > 60 AND overdue_days <= 90 THEN ABS(outstanding_amount) ELSE 0 END) as "61_90",
            SUM(CASE WHEN overdue_days > 90 THEN ABS(outstanding_amount) ELSE 0 END) as "90_plus",
            SUM(ABS(outstanding_amount)) as total
        FROM bills_outstanding WHERE company_id IN (${idPh(ids)}) AND nature = 'payable'
        GROUP BY party_name ORDER BY total DESC LIMIT 15
    `).all(...ids);

    // ── Section 4: Statutory & Tax ──
    let gstSummary = null;
    try {
        const gstRows = db.prepare(`
            SELECT voucher_type, COUNT(*) as count, SUM(taxable_value) as taxable,
                   SUM(igst) as igst, SUM(cgst) as cgst, SUM(sgst) as sgst, SUM(cess) as cess
            FROM gst_entries WHERE company_id IN (${idPh(ids)}) AND date >= ? AND date <= ?
            GROUP BY voucher_type ORDER BY taxable DESC
        `).all(...ids, from, to);
        if (gstRows.length > 0) gstSummary = gstRows;
    } catch (e) { /* GST module not synced */ }

    // Indian tax compliance calendar (static, next 60 days from report date)
    const complianceCalendar = buildComplianceCalendar();

    // ── Supplementary Data (from uploaded Excel files) ──
    let pharmaInsights = null;
    let closingStockInsights = null;
    let directIncomeSupp = null;

    try {
        pharmaInsights = buildPharmaInsightsData(ids, from, to);
    } catch (e) { /* no pharma data — skip */ }

    try {
        closingStockInsights = buildClosingStockInsightsData(ids, from, to);
    } catch (e) { /* no stock data — skip */ }

    try {
        directIncomeSupp = buildDirectIncomeSupplementary(ids, from, to);
    } catch (e) { /* no direct income supplementary data — skip */ }

    // ── Action Items ──
    const actionItems = buildCFOActionItems(arAgeing, closingStockInsights, pharmaInsights);

    // ── Narrative ──
    const narrative = generateNarrativeBullets(currentKPI, priorKPI, ytdKPI, arAgeing, closingStockInsights, pharmaInsights);

    return {
        title: 'CFO Insights Report',
        filterLabel: buildFilterLabel(req.query),
        period: { from, to },
        generatedAt: new Date().toISOString(),
        isConsolidated,
        narrative,
        plComparison,
        plStatement,
        revenueConcentration,
        directIncomeBreakdown,
        directIncomeSupp,
        directExpenseBreakdown,
        indirectExpenseBreakdown,
        opexTrend,
        trendData,
        cashPosition,
        arAgeing,
        apAgeing,
        gstSummary,
        complianceCalendar,
        pharmaInsights,
        closingStockInsights,
        actionItems,
    };
}

function buildComplianceCalendar() {
    const now = new Date();
    const items = [
        { day: 7,  desc: 'TDS/TCS deposit for previous month' },
        { day: 11, desc: 'GSTR-1 filing (monthly filers)' },
        { day: 13, desc: 'GSTR-1 filing (QRMP scheme)' },
        { day: 15, desc: 'Advance Tax installment (Jun 15, Sep 15, Dec 15, Mar 15)' },
        { day: 20, desc: 'GSTR-3B filing (monthly filers)' },
        { day: 25, desc: 'GSTR-3B filing (QRMP scheme)' },
        { day: 30, desc: 'TDS return (Form 24Q/26Q) — quarterly' },
    ];
    const calendar = [];
    for (let m = 0; m < 2; m++) {
        const d = new Date(now.getFullYear(), now.getMonth() + m, 1);
        const mLabel = d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
        for (const item of items) {
            const dt = new Date(d.getFullYear(), d.getMonth(), item.day);
            if (dt >= now && dt <= new Date(now.getTime() + 60 * 86400000)) {
                calendar.push({
                    date: dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
                    description: item.desc
                });
            }
        }
    }
    return calendar;
}

app.get('/api/reports/download', async (req, res) => {
    const format = req.query.format;
    if (!format || !['pdf', 'xlsx', 'docx'].includes(format)) {
        return res.status(400).json({ error: 'format must be pdf, xlsx, or docx' });
    }

    const ids = resolveIds(req);
    if (!ids) return res.status(400).json({ error: 'Geographic filters required' });

    const from = req.query.fromDate || '2024-04-01';
    const to   = req.query.toDate   || '2025-03-31';

    try {
        // Build columnar P&L statement (computes KPI per entity type + total)
        const plStatement = buildPLStatement(req, ids, from, to);

        // Assemble report data
        const reportData = {
            title: 'TallyVision MIS Report',
            filterLabel: buildFilterLabel(req.query),
            period: { from, to },
            generatedAt: new Date().toISOString(),
            plStatement,
        };

        const filename = buildReportFilename(req.query, format);

        if (format === 'docx') {
            const cfoData = buildCFOInsightsData(req, ids, from, to);
            await generateDocx(cfoData, res, filename);
        } else if (format === 'pdf') {
            generatePDF(reportData, res, filename);
        } else {
            await generateExcel(reportData, res, filename);
        }
    } catch (err) {
        console.error('Report generation error:', err);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Failed to generate report: ' + err.message });
        }
    }
});

// ===== EXCEL UPLOAD ENDPOINTS =====

// List upload categories
app.get('/api/upload/categories', (req, res) => {
    const cats = db.prepare(
        'SELECT slug, display_name, description, expected_columns FROM upload_categories WHERE is_active = 1 ORDER BY sort_order'
    ).all();
    res.json(cats.map(c => ({ ...c, expected_columns: JSON.parse(c.expected_columns || '[]') })));
});

// Upload an Excel file
app.post('/api/upload/excel', upload.single('file'), async (req, res) => {
    try {
        const { category, periodMonth } = req.body;
        const companyId = req.body.companyId && req.body.companyId !== '' && req.body.companyId !== '0'
            ? Number(req.body.companyId) : null;
        if (!category || !periodMonth || !req.file) {
            if (req.file?.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
            return res.status(400).json({ error: 'category, periodMonth, and file are required' });
        }

        // Validate category
        const cat = db.prepare('SELECT slug FROM upload_categories WHERE slug = ?').get(category);
        if (!cat) {
            fs.unlinkSync(req.file.path);
            return res.status(400).json({ error: 'Invalid category' });
        }

        // Parse Excel using ExcelJS
        const ExcelJS = require('exceljs');
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(req.file.path);
        const worksheet = workbook.worksheets[0];
        if (!worksheet || worksheet.rowCount < 2) {
            fs.unlinkSync(req.file.path);
            return res.status(400).json({ error: 'Excel file is empty or has no data rows' });
        }

        // Extract headers from row 1
        const headers = [];
        worksheet.getRow(1).eachCell((cell, colNum) => {
            headers[colNum - 1] = String(cell.value && cell.value.richText
                ? cell.value.richText.map(r => r.text).join('')
                : (cell.value || '')).trim();
        });

        // Extract data rows (row 2+)
        const rows = [];
        worksheet.eachRow((row, rowNum) => {
            if (rowNum === 1) return;
            const rowObj = {};
            row.eachCell((cell, colNum) => {
                const key = headers[colNum - 1] || `col_${colNum}`;
                if (cell.type === 4 /* Date */) {
                    rowObj[key] = cell.value instanceof Date
                        ? cell.value.toISOString().slice(0, 10) : cell.value;
                } else if (cell.value && cell.value.richText) {
                    rowObj[key] = cell.value.richText.map(r => r.text).join('');
                } else {
                    rowObj[key] = cell.value;
                }
            });
            if (Object.values(rowObj).some(v => v !== null && v !== undefined && v !== '')) {
                rows.push(rowObj);
            }
        });

        // Move file to permanent location
        const storedFilename = `${uuidv4()}_${req.file.originalname}`;
        const subDir = companyId ? String(companyId) : '_all';
        const companyDir = path.join(UPLOAD_DIR, subDir, category);
        fs.mkdirSync(companyDir, { recursive: true });
        const finalPath = path.join(companyDir, storedFilename);
        fs.renameSync(req.file.path, finalPath);

        // Replace: delete old upload for same company+category+month
        const existing = db.prepare(
            companyId
                ? 'SELECT id, stored_filename FROM excel_uploads WHERE company_id = ? AND category = ? AND period_month = ?'
                : 'SELECT id, stored_filename FROM excel_uploads WHERE company_id IS NULL AND category = ? AND period_month = ?'
        ).get(...(companyId ? [companyId, category, periodMonth] : [category, periodMonth]));

        const replaceTransaction = db.transaction(() => {
            if (existing) {
                db.prepare('DELETE FROM excel_data WHERE upload_id = ?').run(existing.id);
                db.prepare('DELETE FROM excel_uploads WHERE id = ?').run(existing.id);
                const oldPath = path.join(UPLOAD_DIR, subDir, category, existing.stored_filename);
                if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
            }

            const result = db.prepare(`
                INSERT INTO excel_uploads (company_id, category, period_month, original_filename, stored_filename, file_size, sheet_name, row_count)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(companyId, category, periodMonth, req.file.originalname, storedFilename,
                   req.file.size, worksheet.name, rows.length);

            const uploadId = result.lastInsertRowid;
            const insertRow = db.prepare(
                'INSERT INTO excel_data (upload_id, company_id, period_month, category, row_num, row_data) VALUES (?, ?, ?, ?, ?, ?)'
            );
            rows.forEach((row, idx) => {
                insertRow.run(uploadId, companyId, periodMonth, category, idx + 1, JSON.stringify(row));
            });
            return uploadId;
        });

        const uploadId = replaceTransaction();

        res.json({
            success: true, uploadId,
            filename: req.file.originalname,
            rowCount: rows.length, headers,
            sheetName: worksheet.name,
            replaced: !!existing
        });
    } catch (err) {
        if (req.file?.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        console.error('Upload error:', err);
        res.status(500).json({ error: 'Upload failed: ' + err.message });
    }
});

// List uploads (filterable)
app.get('/api/upload/list', (req, res) => {
    const { companyId, category, periodMonth } = req.query;
    let q = `SELECT u.*, c.name as company_name, uc.display_name as category_name
             FROM excel_uploads u
             LEFT JOIN companies c ON c.id = u.company_id
             JOIN upload_categories uc ON uc.slug = u.category
             WHERE 1=1`;
    const params = [];
    if (companyId) { q += ' AND u.company_id = ?'; params.push(companyId); }
    if (category)  { q += ' AND u.category = ?';   params.push(category); }
    if (periodMonth) { q += ' AND u.period_month = ?'; params.push(periodMonth); }
    q += ' ORDER BY u.period_month DESC, u.uploaded_at DESC';
    res.json(db.prepare(q).all(...params));
});

// Grid status: upload status for all months of a category + company
app.get('/api/upload/grid', (req, res) => {
    const { category, companyId } = req.query;
    if (!category) return res.status(400).json({ error: 'category is required' });

    let q, params;
    if (companyId) {
        q = `SELECT id, period_month, original_filename, file_size, row_count, uploaded_at
             FROM excel_uploads WHERE category = ? AND company_id = ?
             ORDER BY period_month`;
        params = [category, Number(companyId)];
    } else {
        q = `SELECT id, period_month, original_filename, file_size, row_count, uploaded_at
             FROM excel_uploads WHERE category = ? AND company_id IS NULL
             ORDER BY period_month`;
        params = [category];
    }
    const rows = db.prepare(q).all(...params);
    const grid = {};
    for (const r of rows) {
        grid[r.period_month] = {
            id: r.id,
            filename: r.original_filename,
            size: r.file_size,
            rowCount: r.row_count,
            uploadedAt: r.uploaded_at
        };
    }
    res.json(grid);
});

// Get parsed data for an upload
app.get('/api/upload/data/:uploadId', (req, res) => {
    const upl = db.prepare('SELECT * FROM excel_uploads WHERE id = ?').get(req.params.uploadId);
    if (!upl) return res.status(404).json({ error: 'Upload not found' });
    const rows = db.prepare('SELECT row_num, row_data FROM excel_data WHERE upload_id = ? ORDER BY row_num').all(upl.id);
    res.json({ upload: upl, data: rows.map(r => ({ row_num: r.row_num, ...JSON.parse(r.row_data) })) });
});

// Delete an upload
app.delete('/api/upload/:uploadId', (req, res) => {
    const upl = db.prepare('SELECT * FROM excel_uploads WHERE id = ?').get(req.params.uploadId);
    if (!upl) return res.status(404).json({ error: 'Upload not found' });
    db.transaction(() => {
        db.prepare('DELETE FROM excel_data WHERE upload_id = ?').run(upl.id);
        db.prepare('DELETE FROM excel_uploads WHERE id = ?').run(upl.id);
    })();
    const subDir = upl.company_id ? String(upl.company_id) : '_all';
    const filePath = path.join(UPLOAD_DIR, subDir, upl.category, upl.stored_filename);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    res.json({ success: true });
});

// Analytics from uploaded Excel data
app.get('/api/upload/analytics', (req, res) => {
    try {
        const { category, fromDate, toDate } = req.query;
        if (!category || !fromDate || !toDate) {
            return res.status(400).json({ error: 'category, fromDate, toDate required' });
        }

        // Resolve company IDs from geo filters
        const companyIds = resolveIds(req);

        // Build list of period months between fromDate and toDate
        const periodMonths = [];
        const startD = new Date(fromDate + 'T00:00:00');
        const endD = new Date(toDate + 'T00:00:00');
        let cur = new Date(startD.getFullYear(), startD.getMonth(), 1);
        while (cur <= endD) {
            periodMonths.push(`${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}`);
            cur.setMonth(cur.getMonth() + 1);
        }
        if (!periodMonths.length) return res.json({ hasData: false });

        // Query excel_data rows for matching category + period months + companies
        const monthPh = periodMonths.map(() => '?').join(',');
        let q, params;
        if (companyIds && companyIds.length) {
            const cPh = companyIds.map(() => '?').join(',');
            q = `SELECT row_data FROM excel_data WHERE category = ? AND period_month IN (${monthPh}) AND (company_id IN (${cPh}) OR company_id IS NULL)`;
            params = [category, ...periodMonths, ...companyIds];
        } else {
            q = `SELECT row_data FROM excel_data WHERE category = ? AND period_month IN (${monthPh})`;
            params = [category, ...periodMonths];
        }
        const rawRows = db.prepare(q).all(...params);
        if (!rawRows.length) return res.json({ hasData: false });

        // Count uploads
        let uq, uParams;
        if (companyIds && companyIds.length) {
            const cPh = companyIds.map(() => '?').join(',');
            uq = `SELECT COUNT(*) as cnt FROM excel_uploads WHERE category = ? AND period_month IN (${monthPh}) AND (company_id IN (${cPh}) OR company_id IS NULL)`;
            uParams = [category, ...periodMonths, ...companyIds];
        } else {
            uq = `SELECT COUNT(*) as cnt FROM excel_uploads WHERE category = ? AND period_month IN (${monthPh})`;
            uParams = [category, ...periodMonths];
        }
        const uploadCount = db.prepare(uq).get(...uParams).cnt;

        // Get actual period months that have uploads
        let amq, amParams;
        if (companyIds && companyIds.length) {
            const cPh = companyIds.map(() => '?').join(',');
            amq = `SELECT DISTINCT period_month FROM excel_uploads WHERE category = ? AND period_month IN (${monthPh}) AND (company_id IN (${cPh}) OR company_id IS NULL) ORDER BY period_month`;
            amParams = [category, ...periodMonths, ...companyIds];
        } else {
            amq = `SELECT DISTINCT period_month FROM excel_uploads WHERE category = ? AND period_month IN (${monthPh}) ORDER BY period_month`;
            amParams = [category, ...periodMonths];
        }
        const actualMonths = db.prepare(amq).all(...amParams).map(r => r.period_month);

        // Parse all rows
        const rows = rawRows.map(r => JSON.parse(r.row_data));

        // Helper: get numeric value, skip formula objects
        const num = (v) => {
            if (v === null || v === undefined || v === '') return 0;
            if (typeof v === 'object' && v.formula) return Number(v.result) || 0;
            return Number(v) || 0;
        };

        // Separate order-level rows (have Bill Date) vs line-item rows
        const orderRows = rows.filter(r => {
            const bd = r['Bill Date'];
            return bd && bd !== '' && typeof bd !== 'object';
        });

        // KPI computations (from order-level rows)
        let totalBilled = 0, totalCollections = 0, totalRefunds = 0, totalReturns = 0;
        const patientNames = new Set();

        for (const r of orderRows) {
            totalBilled += num(r['Billed']);
            totalCollections += num(r['Paid']);
            const refund = num(r['Refund']);
            totalRefunds += refund;
            if (refund > 0) totalReturns++;
            const name = (r['Name'] || '').toString().trim();
            if (name) patientNames.add(name.toLowerCase());
        }

        const totalOrders = orderRows.length;
        const uniquePatients = patientNames.size;
        const avgBillingValue = totalOrders ? totalBilled / totalOrders : 0;
        const collectionRate = totalBilled ? (totalCollections / totalBilled) * 100 : 0;

        // Department-wise Performance (from ALL rows including line items)
        const deptMap = {};
        for (const r of rows) {
            const dept = (r['Dept.'] || r['Dept'] || '').toString().trim();
            if (!dept) continue;
            const price = num(r['Item Price']);
            if (!deptMap[dept]) deptMap[dept] = { total: 0, count: 0 };
            deptMap[dept].total += price;
            deptMap[dept].count++;
        }
        const departments = Object.entries(deptMap)
            .map(([name, d]) => ({ name, total: d.total, count: d.count }))
            .sort((a, b) => b.total - a.total)
            .slice(0, 15);

        // Helper: parse date from DD-MM-YYYY or YYYY-MM-DD or Date object
        function parseDate(val) {
            if (!val) return null;
            if (val instanceof Date) return val;
            const s = String(val).trim();
            // DD-MM-YYYY or DD/MM/YYYY
            const dmyMatch = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
            if (dmyMatch) return new Date(Number(dmyMatch[3]), Number(dmyMatch[2]) - 1, Number(dmyMatch[1]));
            // YYYY-MM-DD
            const isoMatch = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
            if (isoMatch) return new Date(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
            const d = new Date(s);
            return isNaN(d.getTime()) ? null : d;
        }

        // Weekly Billing Trend (from order-level rows)
        const weekMap = {};
        for (const r of orderRows) {
            let bd = r['Bill Date'];
            if (!bd) continue;
            const d = parseDate(bd);
            if (!d) continue;

            // Get ISO week start (Monday)
            const day = d.getDay();
            const diff = d.getDate() - day + (day === 0 ? -6 : 1);
            const weekStart = new Date(d);
            weekStart.setDate(diff);
            const wsKey = weekStart.toISOString().slice(0, 10);

            // Week label based on week-start date: "30 Dec", "06 Jan" etc.
            const wsDay = String(weekStart.getDate()).padStart(2, '0');
            const wsMonth = weekStart.toLocaleString('en-IN', { month: 'short' });
            const label = `${wsDay} ${wsMonth}`;

            if (!weekMap[wsKey]) weekMap[wsKey] = { label, weekStart: wsKey, billed: 0, collected: 0 };
            weekMap[wsKey].billed += num(r['Billed']);
            weekMap[wsKey].collected += num(r['Paid']);
        }
        const weeklyTrend = Object.values(weekMap).sort((a, b) => a.weekStart.localeCompare(b.weekStart));

        // Doctor-wise Revenue (from ALL rows)
        const docMap = {};
        for (const r of rows) {
            const doc = (r['Billed Doctor'] || '').toString().trim();
            if (!doc) continue;
            const price = num(r['Item Price']);
            if (!docMap[doc]) docMap[doc] = { total: 0, count: 0 };
            docMap[doc].total += price;
            docMap[doc].count++;
        }
        const doctors = Object.entries(docMap)
            .map(([name, d]) => ({ name, total: d.total, itemCount: d.count }))
            .sort((a, b) => b.total - a.total);

        res.json({
            hasData: true,
            periodMonths: actualMonths,
            uploadCount,
            kpis: {
                totalBilled: Math.round(totalBilled),
                totalCollections: Math.round(totalCollections),
                collectionRate: Math.round(collectionRate * 10) / 10,
                totalOrders,
                uniquePatients,
                avgBillingValue: Math.round(avgBillingValue),
                totalReturns,
                totalRefunds: Math.round(totalRefunds)
            },
            departments,
            weeklyTrend,
            doctors
        });
    } catch (err) {
        console.error('Upload analytics error:', err);
        res.status(500).json({ error: 'Analytics failed: ' + err.message });
    }
});

// ===== CLOSING STOCK ANALYTICS =====
app.get('/api/upload/closing-stock-analytics', (req, res) => {
    try {
        const { fromDate, toDate } = req.query;
        if (!fromDate || !toDate) {
            return res.status(400).json({ error: 'fromDate, toDate required' });
        }
        const companyIds = resolveIds(req);

        // Build period months
        const periodMonths = [];
        const startD = new Date(fromDate + 'T00:00:00');
        const endD = new Date(toDate + 'T00:00:00');
        let cur = new Date(startD.getFullYear(), startD.getMonth(), 1);
        while (cur <= endD) {
            periodMonths.push(`${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}`);
            cur.setMonth(cur.getMonth() + 1);
        }
        if (!periodMonths.length) return res.json({ hasData: false });

        const monthPh = periodMonths.map(() => '?').join(',');
        let q, params;
        if (companyIds && companyIds.length) {
            const cPh = companyIds.map(() => '?').join(',');
            q = `SELECT period_month, row_data FROM excel_data WHERE category = 'closing_stock' AND period_month IN (${monthPh}) AND (company_id IN (${cPh}) OR company_id IS NULL)`;
            params = [...periodMonths, ...companyIds];
        } else {
            q = `SELECT period_month, row_data FROM excel_data WHERE category = 'closing_stock' AND period_month IN (${monthPh})`;
            params = [...periodMonths];
        }
        const rawRows = db.prepare(q).all(...params);
        if (!rawRows.length) return res.json({ hasData: false });

        // Upload count
        let uq, uParams;
        if (companyIds && companyIds.length) {
            const cPh = companyIds.map(() => '?').join(',');
            uq = `SELECT COUNT(*) as cnt FROM excel_uploads WHERE category = 'closing_stock' AND period_month IN (${monthPh}) AND (company_id IN (${cPh}) OR company_id IS NULL)`;
            uParams = [...periodMonths, ...companyIds];
        } else {
            uq = `SELECT COUNT(*) as cnt FROM excel_uploads WHERE category = 'closing_stock' AND period_month IN (${monthPh})`;
            uParams = [...periodMonths];
        }
        const uploadCount = db.prepare(uq).get(...uParams).cnt;

        // Actual months present
        let amq, amParams;
        if (companyIds && companyIds.length) {
            const cPh = companyIds.map(() => '?').join(',');
            amq = `SELECT DISTINCT period_month FROM excel_uploads WHERE category = 'closing_stock' AND period_month IN (${monthPh}) AND (company_id IN (${cPh}) OR company_id IS NULL) ORDER BY period_month`;
            amParams = [...periodMonths, ...companyIds];
        } else {
            amq = `SELECT DISTINCT period_month FROM excel_uploads WHERE category = 'closing_stock' AND period_month IN (${monthPh}) ORDER BY period_month`;
            amParams = [...periodMonths];
        }
        const actualMonths = db.prepare(amq).all(...amParams).map(r => r.period_month);

        const num = (v) => {
            if (v === null || v === undefined || v === '') return 0;
            if (typeof v === 'number') return v;
            if (typeof v === 'object' && v.formula) return Number(v.result) || 0;
            return Number(v) || 0;
        };

        const today = new Date();
        const threeMonthsFromNow = new Date(today);
        threeMonthsFromNow.setMonth(threeMonthsFromNow.getMonth() + 3);

        // Parse expiry date (DD/MM/YYYY or YYYY-MM-DD or similar)
        function parseDate(str) {
            if (!str) return null;
            const s = String(str).trim();
            // DD/MM/YYYY
            const parts = s.split('/');
            if (parts.length === 3) {
                const d = parseInt(parts[0], 10);
                const m = parseInt(parts[1], 10) - 1;
                const y = parseInt(parts[2], 10);
                if (!isNaN(d) && !isNaN(m) && !isNaN(y)) return new Date(y, m, d);
            }
            // Fallback
            const dt = new Date(s);
            return isNaN(dt.getTime()) ? null : dt;
        }

        // Category detection from product name
        const categoryRegex = /^(TAB|CAP|INJ|SYP|CRM|GEL|DRP|OIN|LOT|PWD|SUP|LIQ|SOL|SUS|SPR|IHL|SAC|PAS|GRN|EYE|EAR|NAS|TUB|BAG|KIT|STR|BAR|WAX|POW|AMP|VIA|PEN|DEV|BND|RSP|NEB|ADS|SHP|FMW|ORS|LOZ|CHW|GUM)/i;

        // Helper: parse one raw row into a normalized object (or null to skip)
        function parseStockRow(raw) {
            const row = JSON.parse(raw.row_data);
            const keys = Object.keys(row);
            const productName = (row[keys[0]] || '').toString().trim();
            if (!productName || productName.length < 2) return null;
            if (/^(period|page|printed|address|report|sl\.?\s*no|sr\.?\s*no|s\.no|product)/i.test(productName)) return null;
            const avlQty = num(row.col_8);
            if (avlQty <= 0) return null;
            return {
                productName,
                manufacturer: (row.col_3 || '').toString().trim(),
                stockist: (row.col_4 || '').toString().trim(),
                batchNo: (row.col_5 || '').toString().trim(),
                receivedDateStr: (row.col_6 || '').toString().trim(),
                expiryDateStr: (row.col_7 || '').toString().trim(),
                avlQty,
                purchaseValue: num(row.col_12),
                stockValue: num(row.col_13),
                periodMonth: raw.period_month
            };
        }

        // ── Closing stock is a SNAPSHOT, not cumulative.
        //    KPIs / charts / tables use ONLY the latest month's data.
        //    Monthly comparison processes each month independently.

        // Determine the latest available month (closest to toDate)
        const latestMonth = actualMonths[actualMonths.length - 1];

        // ── 1. Build monthly comparison (each month processed independently)
        const monthlyMap = {};
        for (const raw of rawRows) {
            const r = parseStockRow(raw);
            if (!r) continue;
            const pm = r.periodMonth;
            if (!monthlyMap[pm]) monthlyMap[pm] = { totalStockValue: 0, totalPurchaseValue: 0, activeBatches: 0, activeSKUs: new Set() };
            monthlyMap[pm].totalStockValue += r.stockValue;
            monthlyMap[pm].totalPurchaseValue += r.purchaseValue;
            monthlyMap[pm].activeBatches++;
            monthlyMap[pm].activeSKUs.add(r.productName);
        }

        // ── 2. Filter to ONLY the latest month for main analysis
        const latestRows = rawRows.filter(r => r.period_month === latestMonth);

        // Aggregation (latest month only)
        let totalStockValue = 0, totalPurchaseValue = 0, activeSKUs = new Set(), totalBatches = 0;
        let expiredStockValue = 0, expiredBatchCount = 0;
        let nearExpiryStockValue = 0, nearExpiryBatchCount = 0;
        let slowMovingValue = 0, slowMovingBatchCount = 0;
        const oneYearAgo = new Date(today);
        oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);

        const stockistMap = {};
        const mfgMap = {};
        const categoryMap = {};
        const expiredItems = [];
        const nearExpiryItems = [];
        const slowMovingItems = [];

        for (const raw of latestRows) {
            const r = parseStockRow(raw);
            if (!r) continue;

            const expiryDate = parseDate(r.expiryDateStr);
            const receivedDate = parseDate(r.receivedDateStr);

            totalStockValue += r.stockValue;
            totalPurchaseValue += r.purchaseValue;
            activeSKUs.add(r.productName);
            totalBatches++;

            // Expired
            const isExpired = expiryDate && expiryDate < today;
            const isNearExpiry = expiryDate && !isExpired && expiryDate <= threeMonthsFromNow;

            if (isExpired) {
                expiredStockValue += r.stockValue;
                expiredBatchCount++;
                expiredItems.push({ product: r.productName, manufacturer: r.manufacturer, batchNo: r.batchNo, expiryDate: r.expiryDateStr, avlQty: r.avlQty, stockValue: r.stockValue });
            }
            if (isNearExpiry) {
                nearExpiryStockValue += r.stockValue;
                nearExpiryBatchCount++;
                nearExpiryItems.push({ product: r.productName, manufacturer: r.manufacturer, batchNo: r.batchNo, expiryDate: r.expiryDateStr, avlQty: r.avlQty, stockValue: r.stockValue, expiryDt: expiryDate });
            }

            // Slow-moving (received > 1 year ago)
            if (receivedDate && receivedDate < oneYearAgo) {
                slowMovingValue += r.stockValue;
                slowMovingBatchCount++;
                slowMovingItems.push({ product: r.productName, manufacturer: r.manufacturer, receivedDate: r.receivedDateStr, avlQty: r.avlQty, stockValue: r.stockValue });
            }

            // Stockist
            if (r.stockist) {
                if (!stockistMap[r.stockist]) stockistMap[r.stockist] = { stockValue: 0, batchCount: 0 };
                stockistMap[r.stockist].stockValue += r.stockValue;
                stockistMap[r.stockist].batchCount++;
            }

            // Manufacturer
            if (r.manufacturer) {
                if (!mfgMap[r.manufacturer]) mfgMap[r.manufacturer] = { stockValue: 0, batchCount: 0 };
                mfgMap[r.manufacturer].stockValue += r.stockValue;
                mfgMap[r.manufacturer].batchCount++;
            }

            // Product category
            const catMatch = r.productName.match(categoryRegex);
            const cat = catMatch ? catMatch[1].toUpperCase() : 'OTHER';
            if (!categoryMap[cat]) categoryMap[cat] = { stockValue: 0, count: 0 };
            categoryMap[cat].stockValue += r.stockValue;
            categoryMap[cat].count++;
        }

        // Sort and limit
        const topStockists = Object.entries(stockistMap)
            .map(([name, v]) => ({ name, ...v }))
            .sort((a, b) => b.stockValue - a.stockValue)
            .slice(0, 15);

        const topManufacturers = Object.entries(mfgMap)
            .map(([name, v]) => ({ name, ...v }))
            .sort((a, b) => b.stockValue - a.stockValue)
            .slice(0, 15);

        const categoryBreakdown = Object.entries(categoryMap)
            .map(([name, v]) => ({ name, ...v }))
            .sort((a, b) => b.stockValue - a.stockValue);

        // Top expired items by stockValue
        expiredItems.sort((a, b) => b.stockValue - a.stockValue);
        const topExpired = expiredItems.slice(0, 30);

        // Near-expiry items sorted by soonest
        nearExpiryItems.sort((a, b) => (a.expiryDt?.getTime() || 0) - (b.expiryDt?.getTime() || 0));
        const topNearExpiry = nearExpiryItems.slice(0, 30).map(({ expiryDt, ...rest }) => rest);

        // Slow-moving by stockValue
        slowMovingItems.sort((a, b) => b.stockValue - a.stockValue);
        const topSlowMoving = slowMovingItems.slice(0, 30);

        // Monthly comparison sorted (each month independent)
        const monthlyComparison = Object.entries(monthlyMap)
            .map(([month, v]) => ({ month, totalStockValue: v.totalStockValue, totalPurchaseValue: v.totalPurchaseValue, activeBatches: v.activeBatches, activeSKUs: v.activeSKUs.size }))
            .sort((a, b) => a.month.localeCompare(b.month));

        const marginPct = totalStockValue > 0 ? ((totalStockValue - totalPurchaseValue) / totalStockValue) * 100 : 0;
        const safeStockValue = totalStockValue - expiredStockValue - nearExpiryStockValue;

        res.json({
            hasData: true,
            periodMonths: actualMonths,
            latestMonth,
            uploadCount,
            kpis: {
                totalStockValue: Math.round(totalStockValue),
                totalPurchaseValue: Math.round(totalPurchaseValue),
                marginPct: Math.round(marginPct * 10) / 10,
                activeSKUs: activeSKUs.size,
                totalBatches,
                expiredStockValue: Math.round(expiredStockValue),
                expiredBatchCount,
                nearExpiryStockValue: Math.round(nearExpiryStockValue),
                nearExpiryBatchCount,
                slowMovingValue: Math.round(slowMovingValue),
                slowMovingBatchCount,
                safeStockValue: Math.round(safeStockValue)
            },
            topStockists,
            topManufacturers,
            categoryBreakdown,
            expiredItems: topExpired,
            nearExpiryItems: topNearExpiry,
            slowMovingItems: topSlowMoving,
            monthlyComparison
        });
    } catch (err) {
        console.error('Closing stock analytics error:', err);
        res.status(500).json({ error: 'Analytics failed: ' + err.message });
    }
});

// ===== PHARMA ANALYTICS =====
app.get('/api/upload/pharma-analytics', (req, res) => {
    try {
        const { category, fromDate, toDate } = req.query;
        if (!category || !fromDate || !toDate) {
            return res.status(400).json({ error: 'category, fromDate, toDate required' });
        }
        const companyIds = resolveIds(req);

        // Build period months
        const periodMonths = [];
        const startD = new Date(fromDate + 'T00:00:00');
        const endD = new Date(toDate + 'T00:00:00');
        let cur = new Date(startD.getFullYear(), startD.getMonth(), 1);
        while (cur <= endD) {
            periodMonths.push(`${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}`);
            cur.setMonth(cur.getMonth() + 1);
        }
        if (!periodMonths.length) return res.json({ hasData: false });

        const monthPh = periodMonths.map(() => '?').join(',');
        let q, params;
        if (companyIds && companyIds.length) {
            const cPh = companyIds.map(() => '?').join(',');
            q = `SELECT period_month, row_data FROM excel_data WHERE category = ? AND period_month IN (${monthPh}) AND (company_id IN (${cPh}) OR company_id IS NULL)`;
            params = [category, ...periodMonths, ...companyIds];
        } else {
            q = `SELECT period_month, row_data FROM excel_data WHERE category = ? AND period_month IN (${monthPh})`;
            params = [category, ...periodMonths];
        }
        const rawRows = db.prepare(q).all(...params);
        if (!rawRows.length) return res.json({ hasData: false });

        // Upload count + actual months
        let uq, uParams;
        if (companyIds && companyIds.length) {
            const cPh = companyIds.map(() => '?').join(',');
            uq = `SELECT COUNT(*) as cnt FROM excel_uploads WHERE category = ? AND period_month IN (${monthPh}) AND (company_id IN (${cPh}) OR company_id IS NULL)`;
            uParams = [category, ...periodMonths, ...companyIds];
        } else {
            uq = `SELECT COUNT(*) as cnt FROM excel_uploads WHERE category = ? AND period_month IN (${monthPh})`;
            uParams = [category, ...periodMonths];
        }
        const uploadCount = db.prepare(uq).get(...uParams).cnt;

        let amq, amParams;
        if (companyIds && companyIds.length) {
            const cPh = companyIds.map(() => '?').join(',');
            amq = `SELECT DISTINCT period_month FROM excel_uploads WHERE category = ? AND period_month IN (${monthPh}) AND (company_id IN (${cPh}) OR company_id IS NULL) ORDER BY period_month`;
            amParams = [category, ...periodMonths, ...companyIds];
        } else {
            amq = `SELECT DISTINCT period_month FROM excel_uploads WHERE category = ? AND period_month IN (${monthPh}) ORDER BY period_month`;
            amParams = [category, ...periodMonths];
        }
        const actualMonths = db.prepare(amq).all(...amParams).map(r => r.period_month);

        // Normalize pharma rows - handle clean and messy formats
        const num = (v) => {
            if (v === null || v === undefined || v === '') return 0;
            if (typeof v === 'number') return v;
            if (typeof v === 'object' && v.formula) return Number(v.result) || 0;
            return Number(v) || 0;
        };

        function normalizePharmaRow(row) {
            if ('Sales Amount' in row) {
                // Clean format (Bangalore/Chennai)
                return {
                    billNo: String(row['Bill No'] || ''),
                    billDate: String(row['Bill Date'] || ''),
                    drugName: String(row['Drug Name'] || ''),
                    qty: num(row['Qty']),
                    salesAmount: num(row['Sales Amount']),
                    purchaseAmount: num(row['Purchase Amount']),
                    referredBy: (row['Referred by'] || '').toString().trim()
                };
            }
            if ('col_3' in row && typeof row.col_9 === 'number') {
                // Messy format (Hyderabad) - data row
                const keys = Object.keys(row);
                return {
                    billNo: String(row[keys[0]] || ''),
                    billDate: String(row[keys[1]] || ''),
                    drugName: String(row.col_3 || ''),
                    qty: num(row.col_6),
                    salesAmount: num(row.col_9),
                    purchaseAmount: num(row.col_13),
                    referredBy: ''
                };
            }
            return null; // Skip header/info rows
        }

        // Process all rows
        let totalSalesAmount = 0, totalGrossProfit = 0, totalQty = 0;
        const billSet = new Set();
        const monthMap = {};   // period_month → { sales, profit }
        const drugRevMap = {}; // drugName → { total, qty }
        const drugProfMap = {}; // drugName → { profit, sales, purchase }
        const docMap = {};     // referredBy → { total, billCount }

        for (const raw of rawRows) {
            const row = JSON.parse(raw.row_data);
            const n = normalizePharmaRow(row);
            if (!n) continue;

            const sales = n.salesAmount;
            const purchase = n.purchaseAmount;
            const gp = sales - purchase;

            totalSalesAmount += sales;
            totalGrossProfit += gp;
            totalQty += n.qty;

            if (n.billNo) billSet.add(`${n.billNo}|${n.billDate}`);

            // Monthly trend
            const pm = raw.period_month;
            if (!monthMap[pm]) monthMap[pm] = { sales: 0, profit: 0 };
            monthMap[pm].sales += sales;
            monthMap[pm].profit += gp;

            // Drug revenue
            if (n.drugName) {
                if (!drugRevMap[n.drugName]) drugRevMap[n.drugName] = { total: 0, qty: 0 };
                drugRevMap[n.drugName].total += sales;
                drugRevMap[n.drugName].qty += n.qty;

                if (!drugProfMap[n.drugName]) drugProfMap[n.drugName] = { profit: 0, sales: 0, purchase: 0 };
                drugProfMap[n.drugName].profit += gp;
                drugProfMap[n.drugName].sales += sales;
                drugProfMap[n.drugName].purchase += purchase;
            }

            // Doctor revenue
            if (n.referredBy) {
                if (!docMap[n.referredBy]) docMap[n.referredBy] = { total: 0, billCount: 0 };
                docMap[n.referredBy].total += sales;
                docMap[n.referredBy].billCount++;
            }
        }

        const uniqueBills = billSet.size;
        const avgBillValue = uniqueBills ? totalSalesAmount / uniqueBills : 0;
        const profitMarginPct = totalSalesAmount ? (totalGrossProfit / totalSalesAmount) * 100 : 0;

        const monthlyTrend = actualMonths.map(m => ({
            month: m,
            sales: Math.round((monthMap[m]?.sales || 0) * 100) / 100,
            profit: Math.round((monthMap[m]?.profit || 0) * 100) / 100
        }));

        const topDrugsByRevenue = Object.entries(drugRevMap)
            .map(([name, d]) => ({ name, total: Math.round(d.total * 100) / 100, qty: d.qty }))
            .sort((a, b) => b.total - a.total).slice(0, 20);

        const topDrugsByProfit = Object.entries(drugProfMap)
            .map(([name, d]) => ({ name, profit: Math.round(d.profit * 100) / 100, sales: Math.round(d.sales * 100) / 100, purchase: Math.round(d.purchase * 100) / 100 }))
            .sort((a, b) => b.profit - a.profit).slice(0, 20);

        const doctorRevenue = Object.entries(docMap)
            .map(([name, d]) => ({ name, total: Math.round(d.total * 100) / 100, billCount: d.billCount }))
            .sort((a, b) => b.total - a.total).slice(0, 20);

        res.json({
            hasData: true,
            periodMonths: actualMonths,
            uploadCount,
            kpis: {
                totalSalesAmount: Math.round(totalSalesAmount),
                computedGrossProfit: Math.round(totalGrossProfit),
                profitMarginPct: Math.round(profitMarginPct * 10) / 10,
                totalQtySold: totalQty,
                avgBillValue: Math.round(avgBillValue),
                uniqueBills
            },
            monthlyTrend,
            topDrugsByRevenue,
            topDrugsByProfit,
            doctorRevenue
        });
    } catch (err) {
        console.error('Pharma analytics error:', err);
        res.status(500).json({ error: 'Pharma analytics failed: ' + err.message });
    }
});

// ===== START SERVER =====
const PORT = parseInt(getSetting('dashboard_port') || process.env.PORT || '3456');
app.listen(PORT, () => {
    console.log(`\n  TallyVision API Server (v4 - Optimized Dynamic TB)`);
    console.log(`  http://localhost:${PORT}`);
    console.log(`  Database: ${getDbPath()}\n`);
});

module.exports = app;