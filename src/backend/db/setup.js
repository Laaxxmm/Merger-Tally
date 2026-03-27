/**
 * TallyVision - SQLite Database Setup & Migration
 * All data stored locally on client machine
 */

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_DIR = process.env.TALLYVISION_DATA || path.join(__dirname, '..', '..', '..', 'data');

function getDbPath() {
    if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });
    return path.join(DB_DIR, 'tallyvision.db');
}

function initDatabase(dbPath) {
    const db = new Database(dbPath || getDbPath());

    // Performance settings for SQLite
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('cache_size = -64000');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');

    createSchema(db);
    runMigrations(db);
    return db;
}

function createSchema(db) {
    db.exec(`
        -- ============================================
        -- CONFIGURATION & SETTINGS
        -- ============================================
        CREATE TABLE IF NOT EXISTS app_settings (
            key TEXT PRIMARY KEY,
            value TEXT,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        -- ============================================
        -- LICENSE MANAGEMENT (Simple Key for V1)
        -- ============================================
        CREATE TABLE IF NOT EXISTS license (
            id INTEGER PRIMARY KEY DEFAULT 1,
            license_key TEXT,
            max_companies INTEGER DEFAULT 1,
            valid_until DATE,
            activated_at DATETIME,
            CHECK (id = 1)
        );

        -- ============================================
        -- COMPANY METADATA
        -- ============================================
        CREATE TABLE IF NOT EXISTS companies (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            guid TEXT,
            fy_start_month INTEGER DEFAULT 4,
            fy_from DATE,
            fy_to DATE,
            tally_version TEXT,
            last_full_sync_at DATETIME,
            last_incremental_sync_at DATETIME,
            sync_from_date DATE,
            sync_to_date DATE,
            is_active INTEGER DEFAULT 1,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        -- ============================================
        -- CHART OF ACCOUNTS (Group Hierarchy)
        -- ============================================
        CREATE TABLE IF NOT EXISTS account_groups (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            group_name TEXT NOT NULL,
            parent_group TEXT,
            bs_pl TEXT CHECK (bs_pl IN ('BS', 'PL')),
            dr_cr TEXT CHECK (dr_cr IN ('D', 'C')),
            affects_gross_profit TEXT CHECK (affects_gross_profit IN ('Y', 'N')),
            UNIQUE(company_id, group_name)
        );

        -- ============================================
        -- LEDGER MASTER LIST
        -- ============================================
        CREATE TABLE IF NOT EXISTS ledgers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            group_name TEXT,
            parent_group TEXT,
            UNIQUE(company_id, name)
        );

        -- ============================================
        -- TRIAL BALANCE (Monthly Snapshots)
        -- ============================================
        CREATE TABLE IF NOT EXISTS trial_balance (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            period_from DATE NOT NULL,
            period_to DATE NOT NULL,
            ledger_name TEXT NOT NULL,
            group_name TEXT,
            opening_balance REAL DEFAULT 0,
            net_debit REAL DEFAULT 0,
            net_credit REAL DEFAULT 0,
            closing_balance REAL DEFAULT 0,
            synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(company_id, period_from, period_to, ledger_name)
        );
        CREATE INDEX IF NOT EXISTS idx_tb_company_period ON trial_balance(company_id, period_from, period_to);
        CREATE INDEX IF NOT EXISTS idx_tb_group ON trial_balance(group_name);

        -- ============================================
        -- PROFIT & LOSS (Monthly Snapshots)
        -- ============================================
        CREATE TABLE IF NOT EXISTS profit_loss (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            period_from DATE NOT NULL,
            period_to DATE NOT NULL,
            ledger_name TEXT NOT NULL,
            group_name TEXT,
            amount REAL DEFAULT 0,
            synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(company_id, period_from, period_to, ledger_name)
        );
        CREATE INDEX IF NOT EXISTS idx_pl_company_period ON profit_loss(company_id, period_from, period_to);
        CREATE INDEX IF NOT EXISTS idx_pl_group ON profit_loss(group_name);

        -- ============================================
        -- BALANCE SHEET (Monthly End Snapshots)
        -- ============================================
        CREATE TABLE IF NOT EXISTS balance_sheet (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            as_on_date DATE NOT NULL,
            ledger_name TEXT NOT NULL,
            group_name TEXT,
            closing_balance REAL DEFAULT 0,
            synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(company_id, as_on_date, ledger_name)
        );
        CREATE INDEX IF NOT EXISTS idx_bs_company_date ON balance_sheet(company_id, as_on_date);

        -- ============================================
        -- VOUCHERS / DAYBOOK (Transaction Level)
        -- ============================================
        CREATE TABLE IF NOT EXISTS vouchers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            date DATE NOT NULL,
            voucher_type TEXT NOT NULL,
            voucher_number TEXT,
            ledger_name TEXT,
            amount REAL NOT NULL,
            party_name TEXT,
            narration TEXT,
            sync_month TEXT,
            synced_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_vch_company_date ON vouchers(company_id, date);
        CREATE INDEX IF NOT EXISTS idx_vch_type ON vouchers(voucher_type);
        CREATE INDEX IF NOT EXISTS idx_vch_ledger ON vouchers(ledger_name);
        CREATE INDEX IF NOT EXISTS idx_vch_sync_month ON vouchers(sync_month);

        -- ============================================
        -- STOCK SUMMARY (Monthly Snapshots)
        -- ============================================
        CREATE TABLE IF NOT EXISTS stock_summary (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            period_from DATE NOT NULL,
            period_to DATE NOT NULL,
            item_name TEXT NOT NULL,
            stock_group TEXT,
            opening_qty REAL DEFAULT 0,
            opening_value REAL DEFAULT 0,
            inward_qty REAL DEFAULT 0,
            inward_value REAL DEFAULT 0,
            outward_qty REAL DEFAULT 0,
            outward_value REAL DEFAULT 0,
            closing_qty REAL DEFAULT 0,
            closing_value REAL DEFAULT 0,
            synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(company_id, period_from, period_to, item_name)
        );

        -- ============================================
        -- BILLS OUTSTANDING (Periodic Snapshots)
        -- ============================================
        CREATE TABLE IF NOT EXISTS bills_outstanding (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            as_on_date DATE NOT NULL,
            nature TEXT CHECK (nature IN ('receivable', 'payable')),
            bill_date DATE,
            reference_number TEXT,
            outstanding_amount REAL DEFAULT 0,
            party_name TEXT,
            overdue_days INTEGER DEFAULT 0,
            synced_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_bills_company ON bills_outstanding(company_id, as_on_date, nature);

        -- ============================================
        -- COST CENTRES (Optional Module)
        -- ============================================
        CREATE TABLE IF NOT EXISTS cost_centres (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            parent TEXT,
            category TEXT,
            UNIQUE(company_id, name)
        );

        -- ============================================
        -- COST ALLOCATIONS (Optional Module)
        -- ============================================
        CREATE TABLE IF NOT EXISTS cost_allocations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            date DATE NOT NULL,
            voucher_type TEXT NOT NULL DEFAULT '',
            voucher_number TEXT NOT NULL DEFAULT '',
            ledger_name TEXT NOT NULL DEFAULT '',
            cost_centre TEXT NOT NULL DEFAULT '',
            amount REAL DEFAULT 0,
            sync_month TEXT,
            UNIQUE(company_id, date, voucher_type, voucher_number, ledger_name, cost_centre)
        );
        CREATE INDEX IF NOT EXISTS idx_costalloc_company ON cost_allocations(company_id, date);

        -- ============================================
        -- GST ENTRIES (Optional Module)
        -- ============================================
        CREATE TABLE IF NOT EXISTS gst_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            date DATE NOT NULL,
            voucher_type TEXT NOT NULL DEFAULT '',
            voucher_number TEXT NOT NULL DEFAULT '',
            party_name TEXT NOT NULL DEFAULT '',
            gstin TEXT,
            supply_type TEXT,
            hsn_sac TEXT,
            taxable_value REAL DEFAULT 0,
            igst REAL DEFAULT 0,
            cgst REAL DEFAULT 0,
            sgst REAL DEFAULT 0,
            cess REAL DEFAULT 0,
            sync_month TEXT,
            UNIQUE(company_id, date, voucher_number, party_name)
        );
        CREATE INDEX IF NOT EXISTS idx_gst_company ON gst_entries(company_id, date);

        -- ============================================
        -- PAYROLL ENTRIES (Optional Module)
        -- ============================================
        CREATE TABLE IF NOT EXISTS payroll_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            date DATE NOT NULL,
            voucher_number TEXT NOT NULL DEFAULT '',
            employee_name TEXT NOT NULL DEFAULT '',
            employee_group TEXT,
            pay_head TEXT NOT NULL DEFAULT '',
            amount REAL DEFAULT 0,
            sync_month TEXT,
            UNIQUE(company_id, date, voucher_number, employee_name, pay_head)
        );
        CREATE INDEX IF NOT EXISTS idx_payroll_company ON payroll_entries(company_id, date);

        -- ============================================
        -- STOCK ITEM LEDGER (Optional Module, on-demand)
        -- ============================================
        CREATE TABLE IF NOT EXISTS stock_item_ledger (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            date DATE NOT NULL,
            item_name TEXT NOT NULL DEFAULT '',
            voucher_type TEXT NOT NULL DEFAULT '',
            voucher_number TEXT NOT NULL DEFAULT '',
            party_name TEXT,
            quantity REAL DEFAULT 0,
            amount REAL DEFAULT 0,
            sync_month TEXT,
            UNIQUE(company_id, item_name, date, voucher_type, voucher_number)
        );
        CREATE INDEX IF NOT EXISTS idx_stockledger_item ON stock_item_ledger(company_id, item_name, date);

        -- ============================================
        -- SYNC LOG (Track extraction progress)
        -- ============================================
        CREATE TABLE IF NOT EXISTS sync_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            report_type TEXT NOT NULL,
            period_from DATE,
            period_to DATE,
            row_count INTEGER DEFAULT 0,
            status TEXT CHECK (status IN ('running', 'success', 'error', 'partial')),
            error_message TEXT,
            started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            completed_at DATETIME,
            duration_ms INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_sync_log_company ON sync_log(company_id, report_type);
    `);

    // Insert default settings
    const insertSetting = db.prepare(
        'INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)'
    );
    const defaults = {
        'tally_host': 'localhost',
        'tally_port': '9000',
        'sync_interval_minutes': '60',
        'auto_sync': 'true',
        'dashboard_port': '3456',
        'dashboard_password': '',
        'lan_access': 'false',
        'theme': 'dark',
        'active_company_group': '',
        'modules_toggle': 'off',
        'location_tag_toggle': 'off'
    };
    for (const [key, value] of Object.entries(defaults)) {
        insertSetting.run(key, value);
    }

    console.log('Database schema initialized successfully');
}

function runMigrations(db) {
    // Migration M1: Deduplicate vouchers (keep lowest rowid per unique entry)
    const dupeCount = db.prepare(
        "SELECT COUNT(*) as n FROM vouchers WHERE rowid NOT IN (SELECT MIN(rowid) FROM vouchers GROUP BY company_id, date, voucher_type, COALESCE(voucher_number,''), COALESCE(ledger_name,''), amount)"
    ).get().n;
    if (dupeCount > 0) {
        console.log(`[Migration] Removing ${dupeCount} duplicate voucher rows...`);
        db.prepare(
            "DELETE FROM vouchers WHERE rowid NOT IN (SELECT MIN(rowid) FROM vouchers GROUP BY company_id, date, voucher_type, COALESCE(voucher_number,''), COALESCE(ledger_name,''), amount)"
        ).run();
        console.log('[Migration] Voucher deduplication complete.');
    }

    // Migration M2: Unique index on vouchers to prevent future duplicates
    db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_vch_unique
        ON vouchers(company_id, date, voucher_type, COALESCE(voucher_number,''), COALESCE(ledger_name,''), amount)
    `);

    // Migration M3: Add sync_modules column to companies
    const cols = db.pragma('table_info(companies)').map(c => c.name);
    if (!cols.includes('sync_modules')) {
        db.exec("ALTER TABLE companies ADD COLUMN sync_modules TEXT DEFAULT '{}'");
        console.log('[Migration M3] Added sync_modules column to companies.');
    }

    // Migration M4: Geographic metadata columns
    const cols2 = db.pragma('table_info(companies)').map(c => c.name);
    if (!cols2.includes('state'))       { db.exec("ALTER TABLE companies ADD COLUMN state TEXT DEFAULT ''");       console.log('[Migration M4] Added state column.'); }
    if (!cols2.includes('city'))        { db.exec("ALTER TABLE companies ADD COLUMN city TEXT DEFAULT ''");        console.log('[Migration M4] Added city column.'); }
    if (!cols2.includes('location'))    { db.exec("ALTER TABLE companies ADD COLUMN location TEXT DEFAULT ''");    console.log('[Migration M4] Added location column.'); }
    if (!cols2.includes('entity_type')) { db.exec("ALTER TABLE companies ADD COLUMN entity_type TEXT DEFAULT ''"); console.log('[Migration M4] Added entity_type column.'); }

    // Migration M5: Excel Upload Tables
    const hasExcelUploads = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='excel_uploads'"
    ).get();
    if (!hasExcelUploads) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS upload_categories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                slug TEXT NOT NULL UNIQUE,
                display_name TEXT NOT NULL,
                description TEXT,
                expected_columns TEXT DEFAULT '[]',
                is_active INTEGER DEFAULT 1,
                sort_order INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS excel_uploads (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                company_id INTEGER REFERENCES companies(id) ON DELETE CASCADE,
                category TEXT NOT NULL,
                period_month TEXT NOT NULL,
                original_filename TEXT NOT NULL,
                stored_filename TEXT NOT NULL,
                file_size INTEGER DEFAULT 0,
                sheet_name TEXT,
                row_count INTEGER DEFAULT 0,
                uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_excel_uploads_slot
                ON excel_uploads(COALESCE(company_id, 0), category, period_month);
            CREATE INDEX IF NOT EXISTS idx_excel_uploads_company
                ON excel_uploads(company_id, category, period_month);

            CREATE TABLE IF NOT EXISTS excel_data (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                upload_id INTEGER NOT NULL REFERENCES excel_uploads(id) ON DELETE CASCADE,
                company_id INTEGER REFERENCES companies(id) ON DELETE CASCADE,
                period_month TEXT NOT NULL,
                category TEXT NOT NULL,
                row_num INTEGER NOT NULL,
                row_data TEXT NOT NULL,
                UNIQUE(upload_id, row_num)
            );
            CREATE INDEX IF NOT EXISTS idx_excel_data_lookup
                ON excel_data(company_id, category, period_month);
            CREATE INDEX IF NOT EXISTS idx_excel_data_upload
                ON excel_data(upload_id);
        `);

        // Seed default upload categories
        const insertCat = db.prepare(
            'INSERT OR IGNORE INTO upload_categories (slug, display_name, description, expected_columns, sort_order) VALUES (?, ?, ?, ?, ?)'
        );
        const categories = [
            ['revenue', 'Revenue', 'Bill-wise revenue with patient and doctor details', '["Date","Bill No","Patient Name","Doctor","Department","Amount","Payment Mode"]', 1],
            ['direct_income', 'Direct Income', 'Direct income breakdowns', '["Date","Description","Amount","Source"]', 2],
            ['purchase', 'Purchases', 'Purchase details and stock transfers', '["Date","Invoice No","Supplier","Item","Quantity","Amount"]', 3],
            ['direct_expenses', 'Direct Expenses', 'Doctor consultancy fees and direct costs', '["Date","Doctor Name","Department","Consultations","Amount"]', 4],
            ['indirect_expenses', 'Indirect Expenses', 'Administrative and overhead expenses', '["Date","Description","Category","Amount"]', 5],
            ['indirect_income', 'Indirect Income', 'Other income sources', '["Date","Description","Amount","Source"]', 6],
            ['opening_stock', 'Opening Stock', 'Opening stock position', '["Item Name","Stock Group","Quantity","Value"]', 7],
            ['closing_stock', 'Closing Stock', 'Closing stock position', '["Item Name","Stock Group","Quantity","Value"]', 8],
            ['loans', 'Loans', 'Loan details and schedules', '["Lender","Loan Type","Outstanding","EMI","Due Date"]', 9],
            ['custom', 'Custom Data', 'Any other supplementary Excel data', '[]', 99],
        ];
        for (const c of categories) insertCat.run(...c);

        console.log('[Migration M5] Created Excel upload tables and seeded categories.');
    }

    // Migration M6: Company Groups
    const hasCompanyGroups = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='company_groups'"
    ).get();
    if (!hasCompanyGroups) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS company_groups (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                name        TEXT NOT NULL UNIQUE,
                description TEXT DEFAULT '',
                created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS company_group_members (
                group_id   INTEGER NOT NULL REFERENCES company_groups(id) ON DELETE CASCADE,
                company_id INTEGER NOT NULL REFERENCES companies(id)      ON DELETE CASCADE,
                PRIMARY KEY (group_id, company_id)
            );
            CREATE INDEX IF NOT EXISTS idx_cgm_group   ON company_group_members(group_id);
            CREATE INDEX IF NOT EXISTS idx_cgm_company ON company_group_members(company_id);
        `);
        console.log('[Migration M6] Created company_groups and company_group_members tables.');
    }

    // Migration M7: Allocation Rules
    const hasAllocationRules = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='allocation_rules'"
    ).get();
    if (!hasAllocationRules) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS allocation_rules (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                group_id    INTEGER NOT NULL REFERENCES company_groups(id) ON DELETE CASCADE,
                rule_name   TEXT NOT NULL,
                rule_type   TEXT NOT NULL CHECK (rule_type IN ('ratio', 'fixed', 'percent_income')),
                config      TEXT NOT NULL DEFAULT '{}',
                is_active   INTEGER DEFAULT 1,
                sort_order  INTEGER DEFAULT 0,
                created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_alloc_group ON allocation_rules(group_id, is_active);
        `);
        console.log('[Migration M7] Created allocation_rules table.');
    }
    // Migration M8: Add affects_dashboard flag to allocation_rules
    try {
        const allocCols = db.prepare("PRAGMA table_info(allocation_rules)").all().map(c => c.name);
        if (allocCols.length && !allocCols.includes('affects_dashboard')) {
            db.exec("ALTER TABLE allocation_rules ADD COLUMN affects_dashboard INTEGER DEFAULT 0");
            console.log('[Migration M8] Added affects_dashboard column to allocation_rules.');
        }
    } catch (e) { /* table may not exist yet */ }

    // Migration M9: Budgets table
    const hasBudgets = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='budgets'").get();
    if (!hasBudgets) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS budgets (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                group_id    INTEGER NOT NULL,
                company_id  INTEGER,
                period_month TEXT NOT NULL,
                line_item   TEXT NOT NULL,
                amount      REAL DEFAULT 0,
                created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(group_id, company_id, period_month, line_item)
            );
            CREATE INDEX IF NOT EXISTS idx_budget_group ON budgets(group_id, period_month);
        `);
        console.log('[Migration M9] Created budgets table.');
    }
    // Migration M10: Forecast Items + Values (LivePlan-style ledger-level budgeting)
    const hasForecastItems = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='forecast_items'").get();
    if (!hasForecastItems) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS forecast_items (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                group_id    INTEGER NOT NULL,
                category    TEXT NOT NULL,
                item_name   TEXT NOT NULL,
                is_custom   INTEGER DEFAULT 0,
                sort_order  INTEGER DEFAULT 0,
                created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(group_id, category, item_name)
            );
            CREATE TABLE IF NOT EXISTS forecast_values (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                item_id     INTEGER NOT NULL REFERENCES forecast_items(id) ON DELETE CASCADE,
                period_month TEXT NOT NULL,
                amount      REAL DEFAULT 0,
                updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(item_id, period_month)
            );
            CREATE INDEX IF NOT EXISTS idx_fi_group ON forecast_items(group_id, category);
            CREATE INDEX IF NOT EXISTS idx_fv_item ON forecast_values(item_id, period_month);
        `);
        console.log('[Migration M10] Created forecast_items + forecast_values tables.');
    }
    // Migration M11: Forecast methods + item details (qty/rate)
    try {
        const fiCols = db.prepare("PRAGMA table_info(forecast_items)").all().map(c => c.name);
        if (fiCols.length && !fiCols.includes('forecast_method')) {
            db.exec("ALTER TABLE forecast_items ADD COLUMN forecast_method TEXT DEFAULT 'flat'");
            console.log('[Migration M11] Added forecast_method column.');
        }
    } catch (e) { /* table may not exist */ }

    const hasFID = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='forecast_item_details'").get();
    if (!hasFID) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS forecast_item_details (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                item_id     INTEGER NOT NULL REFERENCES forecast_items(id) ON DELETE CASCADE,
                period_month TEXT NOT NULL,
                quantity    REAL DEFAULT 0,
                rate        REAL DEFAULT 0,
                updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(item_id, period_month)
            );
            CREATE INDEX IF NOT EXISTS idx_fid_item ON forecast_item_details(item_id, period_month);
        `);
        console.log('[Migration M11] Created forecast_item_details table.');
    }

    // Migration M12: Client Users (read-only dashboard access)
    const hasClientUsers = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='client_users'").get();
    if (!hasClientUsers) {
        db.exec(`
            CREATE TABLE client_users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE,
                password_hash TEXT NOT NULL,
                display_name TEXT DEFAULT '',
                is_active INTEGER DEFAULT 1,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE client_company_access (
                client_id INTEGER NOT NULL REFERENCES client_users(id) ON DELETE CASCADE,
                company_id INTEGER NOT NULL,
                PRIMARY KEY (client_id, company_id)
            );
            CREATE INDEX idx_cca_client ON client_company_access(client_id);
        `);
        console.log('[Migration M12] Created client_users and client_company_access tables.');
    }

    // ── M13: Write-off / Add-back rules ──
    const hasWriteoffRules = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='writeoff_rules'").get();
    if (!hasWriteoffRules) {
        db.exec(`
            CREATE TABLE writeoff_rules (
                id               INTEGER PRIMARY KEY AUTOINCREMENT,
                group_id         INTEGER NOT NULL REFERENCES company_groups(id) ON DELETE CASCADE,
                rule_name        TEXT NOT NULL,
                rule_type        TEXT NOT NULL CHECK (rule_type IN ('expense_addback', 'income_deduction')),
                company_ids      TEXT NOT NULL DEFAULT '[]',
                ledger_names     TEXT NOT NULL DEFAULT '[]',
                config           TEXT NOT NULL DEFAULT '{}',
                affects_dashboard INTEGER DEFAULT 1,
                is_active        INTEGER DEFAULT 1,
                sort_order       INTEGER DEFAULT 0,
                created_at       DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at       DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX idx_writeoff_group ON writeoff_rules(group_id, is_active);
        `);
        console.log('[Migration M13] Created writeoff_rules table.');
    } else {
        // M13b: migrate old single company_id to company_ids + add config column
        const cols = db.prepare("PRAGMA table_info(writeoff_rules)").all().map(c => c.name);
        if (cols.includes('company_id') && !cols.includes('company_ids')) {
            db.exec(`ALTER TABLE writeoff_rules ADD COLUMN company_ids TEXT NOT NULL DEFAULT '[]'`);
            db.exec(`ALTER TABLE writeoff_rules ADD COLUMN config TEXT NOT NULL DEFAULT '{}'`);
            // Migrate existing rows
            const rows = db.prepare('SELECT id, company_id FROM writeoff_rules').all();
            const upd = db.prepare('UPDATE writeoff_rules SET company_ids = ? WHERE id = ?');
            for (const r of rows) upd.run(JSON.stringify([r.company_id]), r.id);
            console.log('[Migration M13b] Migrated writeoff_rules to company_ids + config.');
        } else if (!cols.includes('config')) {
            db.exec(`ALTER TABLE writeoff_rules ADD COLUMN config TEXT NOT NULL DEFAULT '{}'`);
            console.log('[Migration M13b] Added config column to writeoff_rules.');
        }
    }
    // ── M14: Client feature toggles ──
    const hasClientFeatures = db.prepare("SELECT COUNT(*) as cnt FROM pragma_table_info('client_users') WHERE name='features'").get();
    if (!hasClientFeatures.cnt) {
        db.exec("ALTER TABLE client_users ADD COLUMN features TEXT DEFAULT '{}'");
        console.log('[Migration M14] Added features column to client_users.');
    }
}

module.exports = { initDatabase, getDbPath, DB_DIR };
