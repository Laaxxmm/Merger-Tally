/**
 * CFO Insights — Word Document Generator
 * Uses the 'docx' npm package to build a professional .docx report.
 */

const {
    Document, Packer, Paragraph, Table, TableRow, TableCell,
    TextRun, HeadingLevel, AlignmentType, BorderStyle,
    WidthType, ShadingType, PageOrientation, convertInchesToTwip,
    TableLayoutType
} = require('docx');
const { fmtINR, fmtLakhs, formatDate, formatMonth } = require('./report-generator');

// ── Colour palette ──
const NAVY   = '1e293b';
const WHITE  = 'FFFFFF';
const GREY   = 'f1f5f9';
const BORDER = 'cbd5e1';

// ── Reusable helpers ──
function heading(text, level = HeadingLevel.HEADING_1) {
    return new Paragraph({
        children: [new TextRun({ text, bold: true, color: NAVY, size: level === HeadingLevel.HEADING_1 ? 28 : 24, font: 'Calibri' })],
        heading: level,
        spacing: { before: 240, after: 120 },
    });
}

function subheading(text) {
    return heading(text, HeadingLevel.HEADING_2);
}

function bodyText(text, opts = {}) {
    return new Paragraph({
        children: [new TextRun({ text, size: 20, font: 'Calibri', ...opts })],
        spacing: { after: 80 },
    });
}

function bulletPoint(text) {
    return new Paragraph({
        children: [new TextRun({ text, size: 20, font: 'Calibri' })],
        bullet: { level: 0 },
        spacing: { after: 60 },
    });
}

function emptyLine() {
    return new Paragraph({ children: [], spacing: { after: 120 } });
}

const thinBorder = { style: BorderStyle.SINGLE, size: 1, color: BORDER };
const noBorder   = { style: BorderStyle.NONE, size: 0, color: WHITE };
const cellBorders = { top: thinBorder, bottom: thinBorder, left: thinBorder, right: thinBorder };

function headerCell(text, width) {
    return new TableCell({
        children: [new Paragraph({
            children: [new TextRun({ text, bold: true, color: WHITE, size: 18, font: 'Calibri' })],
            alignment: AlignmentType.CENTER,
            spacing: { before: 40, after: 40 },
        })],
        shading: { type: ShadingType.SOLID, color: NAVY },
        borders: cellBorders,
        ...(width ? { width: { size: width, type: WidthType.PERCENTAGE } } : {}),
    });
}

function dataCell(text, opts = {}) {
    const align = opts.right ? AlignmentType.RIGHT : (opts.center ? AlignmentType.CENTER : AlignmentType.LEFT);
    return new TableCell({
        children: [new Paragraph({
            children: [new TextRun({
                text: String(text ?? ''),
                bold: !!opts.bold,
                size: 18,
                font: 'Calibri',
            })],
            alignment: align,
            spacing: { before: 30, after: 30 },
        })],
        shading: opts.shaded ? { type: ShadingType.SOLID, color: GREY } : undefined,
        borders: cellBorders,
        ...(opts.width ? { width: { size: opts.width, type: WidthType.PERCENTAGE } } : {}),
    });
}

function currCell(num, opts = {}) {
    return dataCell(fmtINR(num || 0), { right: true, ...opts });
}

function pctCell(num, opts = {}) {
    return dataCell(num != null ? `${Number(num).toFixed(1)}%` : '-', { right: true, ...opts });
}

// ── Section Builders ──

function buildTitleSection(data) {
    return [
        new Paragraph({
            children: [new TextRun({ text: data.title, bold: true, color: NAVY, size: 36, font: 'Calibri' })],
            alignment: AlignmentType.CENTER,
            spacing: { after: 80 },
        }),
        new Paragraph({
            children: [new TextRun({ text: data.filterLabel, size: 22, color: '475569', font: 'Calibri' })],
            alignment: AlignmentType.CENTER,
            spacing: { after: 40 },
        }),
        new Paragraph({
            children: [
                new TextRun({ text: `Period: ${formatMonth(data.period.from)} – ${formatMonth(data.period.to)}`, size: 20, color: '64748b', font: 'Calibri' }),
                new TextRun({ text: `     Generated: ${formatDate(data.generatedAt)}`, size: 20, color: '64748b', font: 'Calibri' }),
            ],
            alignment: AlignmentType.CENTER,
            spacing: { after: 200 },
        }),
        new Paragraph({
            children: [],
            border: { bottom: { style: BorderStyle.SINGLE, size: 2, color: NAVY } },
            spacing: { after: 200 },
        }),
    ];
}

function buildExecutiveSummary(data) {
    const children = [heading('1. Executive Summary')];

    // Narrative bullets
    if (data.narrative && data.narrative.length) {
        children.push(bodyText('Key highlights for the reporting period:', { bold: true }));
        for (const b of data.narrative) {
            children.push(bulletPoint(b));
        }
        children.push(emptyLine());
    }

    // Big-3 KPI table
    const cur = data.plComparison.current;
    const pri = data.plComparison.prior;
    const pctChange = (c, p) => p ? ((c - p) / Math.abs(p) * 100) : 0;

    const rows = [
        new TableRow({ children: [headerCell('Metric', 30), headerCell(data.plComparison.currentLabel, 25), headerCell(data.plComparison.priorLabel, 25), headerCell('MoM %', 20)] }),
        kpiRow('Revenue', cur.revenue, pri.revenue, pctChange, false),
        kpiRow('Net Profit', cur.netProfit, pri.netProfit, pctChange, false),
        kpiRow('Cash & Bank', cur.cashBankBalance, pri.cashBankBalance, pctChange, true),
    ];

    children.push(new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }));
    children.push(emptyLine());
    return children;
}

function kpiRow(label, curVal, priVal, pctFn, shaded) {
    const chg = pctFn(curVal, priVal);
    const chgStr = `${chg >= 0 ? '+' : ''}${chg.toFixed(1)}%`;
    return new TableRow({
        children: [
            dataCell(label, { bold: true, width: 30, shaded }),
            currCell(curVal, { width: 25, shaded }),
            currCell(priVal, { width: 25, shaded }),
            dataCell(chgStr, { right: true, width: 20, shaded }),
        ],
    });
}

// ── Section 2: Profitability & Operations ──

function buildPLComparison(data) {
    const children = [heading('2. Profitability & Operations'), subheading('2.1 Profit & Loss Comparison')];

    const PL_LINES = [
        { key: 'revenue',          label: 'Revenue (Sales)' },
        { key: 'directIncome',     label: 'Direct Income' },
        { key: 'purchase',         label: 'COGS (Purchase)' },
        { key: 'directExpenses',   label: 'Direct Expenses' },
        { key: 'openingStock',     label: 'Opening Stock' },
        { key: 'closingStock',     label: 'Closing Stock' },
        { key: 'grossProfit',      label: 'GROSS PROFIT', bold: true },
        { key: 'indirectExpenses', label: 'Indirect Expenses' },
        { key: 'indirectIncome',   label: 'Indirect Income' },
        { key: 'netProfit',        label: 'NET PROFIT', bold: true },
    ];

    const { current, prior, smly } = data.plComparison;
    const rows = [
        new TableRow({ children: [
            headerCell('Particulars', 30),
            headerCell(data.plComparison.currentLabel, 23),
            headerCell(data.plComparison.priorLabel, 23),
            headerCell(data.plComparison.smlyLabel, 24),
        ]}),
    ];

    PL_LINES.forEach((line, i) => {
        const shaded = i % 2 === 1;
        rows.push(new TableRow({ children: [
            dataCell(line.label, { bold: line.bold, width: 30, shaded }),
            currCell(current[line.key], { bold: line.bold, width: 23, shaded }),
            currCell(prior[line.key],   { bold: line.bold, width: 23, shaded }),
            currCell(smly[line.key],    { bold: line.bold, width: 24, shaded }),
        ]}));
    });

    children.push(new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }));
    children.push(emptyLine());
    return children;
}

function buildColumnarPL(data) {
    const children = [];
    const pl = data.plStatement;
    if (!pl || !pl.columnar || !pl.columns || pl.columns.length <= 1) return children;

    children.push(subheading('2.2 Geographic P&L Breakdown'));

    // Build header rows
    const headerRow1Children = [headerCell('Particulars')];
    if (pl.level1) {
        for (const l1 of pl.level1) {
            headerRow1Children.push(headerCell(l1.label));
            // Add empty cells for span > 1
            for (let s = 1; s < l1.span; s++) {
                headerRow1Children.push(headerCell(''));
            }
        }
    } else {
        for (const col of pl.columns) {
            headerRow1Children.push(headerCell(col.name));
        }
    }

    const rows = [new TableRow({ children: headerRow1Children })];

    // If we have level1 spanning, add level2 sub-header row
    if (pl.level1) {
        const subRow = [headerCell('')];
        for (const col of pl.columns) {
            subRow.push(headerCell(col.name));
        }
        rows.push(new TableRow({ children: subRow }));
    }

    // Data rows
    const lines = pl.lines || [];
    lines.forEach((line, i) => {
        const shaded = i % 2 === 1;
        const rowCells = [dataCell(line.label, { bold: line.bold, shaded })];
        for (const col of pl.columns) {
            rowCells.push(currCell(col.data?.[line.key], { bold: line.bold, shaded }));
        }
        rows.push(new TableRow({ children: rowCells }));
    });

    children.push(new Table({
        rows,
        width: { size: 100, type: WidthType.PERCENTAGE },
        layout: TableLayoutType.AUTOFIT,
    }));
    children.push(emptyLine());
    return children;
}

function buildRevenueConcentration(data) {
    const children = [];
    if (!data.revenueConcentration || data.revenueConcentration.length === 0) return children;

    children.push(subheading('2.3 Revenue Concentration (Top 5 – YTD)'));

    const rows = [
        new TableRow({ children: [headerCell('Ledger', 50), headerCell('Amount (₹)', 30), headerCell('% of Total', 20)] }),
    ];
    data.revenueConcentration.forEach((r, i) => {
        const shaded = i % 2 === 1;
        rows.push(new TableRow({ children: [
            dataCell(r.name, { shaded }),
            currCell(r.amount, { shaded }),
            pctCell(r.pct, { shaded }),
        ]}));
    });

    children.push(new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }));
    children.push(emptyLine());
    return children;
}

function buildOpExTrend(data) {
    const children = [];
    if (!data.opexTrend || !data.opexTrend.groups || data.opexTrend.groups.length === 0) return children;

    children.push(subheading('2.4 Operating Expense Trends (Last 6 Months)'));

    const months = data.opexTrend.months;
    const hdrCells = [headerCell('Expense Group', 25)];
    for (const m of months) hdrCells.push(headerCell(m));

    const rows = [new TableRow({ children: hdrCells })];
    data.opexTrend.groups.forEach((g, i) => {
        const shaded = i % 2 === 1;
        const cells = [dataCell(g.name, { bold: true, shaded })];
        for (const v of g.values) cells.push(currCell(v, { shaded }));
        rows.push(new TableRow({ children: cells }));
    });

    children.push(new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }));
    children.push(emptyLine());
    return children;
}

// ── Section 3: Liquidity & Working Capital ──

function buildCashPosition(data, sn) {
    const children = [heading(`${sn || 3}. Liquidity & Working Capital`), subheading(`${sn || 3}.1 Cash Position`)];

    const cp = data.cashPosition;
    const rows = [
        new TableRow({ children: [headerCell('Metric', 60), headerCell('Amount (₹)', 40)] }),
        new TableRow({ children: [dataCell('Opening Balance (Start of Month)'), currCell(cp.opening)] }),
        new TableRow({ children: [dataCell('Closing Balance (End of Month)', { shaded: true }), currCell(cp.closing, { shaded: true })] }),
        new TableRow({ children: [dataCell('Net Change', { bold: true }), currCell(cp.netChange, { bold: true })] }),
    ];

    children.push(new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }));
    children.push(emptyLine());
    return children;
}

function buildAgeingTable(title, sectionNum, ageData) {
    const children = [subheading(`${sectionNum} ${title}`)];

    if (!ageData || ageData.length === 0) {
        children.push(bodyText('No outstanding bills found for this period.'));
        return children;
    }

    const rows = [
        new TableRow({ children: [
            headerCell('Party', 28), headerCell('0-30 days', 15), headerCell('31-60 days', 15),
            headerCell('61-90 days', 14), headerCell('90+ days', 14), headerCell('Total', 14),
        ]}),
    ];

    let grandTotal = 0;
    ageData.forEach((r, i) => {
        const shaded = i % 2 === 1;
        grandTotal += r.total || 0;
        rows.push(new TableRow({ children: [
            dataCell(r.party_name, { shaded }),
            currCell(r['0_30'], { shaded }),
            currCell(r['31_60'], { shaded }),
            currCell(r['61_90'], { shaded }),
            currCell(r['90_plus'], { shaded }),
            currCell(r.total, { bold: true, shaded }),
        ]}));
    });

    // Grand total row
    rows.push(new TableRow({ children: [
        dataCell('TOTAL', { bold: true, shaded: true }),
        dataCell('', { shaded: true }), dataCell('', { shaded: true }),
        dataCell('', { shaded: true }), dataCell('', { shaded: true }),
        currCell(grandTotal, { bold: true, shaded: true }),
    ]}));

    children.push(new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }));
    children.push(emptyLine());
    return children;
}

// ── Section 4: Statutory & Tax Compliance ──

function buildGSTSummary(data, sn) {
    const children = [heading(`${sn || 4}. Statutory & Tax Compliance`), subheading(`${sn || 4}.1 GST Summary`)];

    if (!data.gstSummary || data.gstSummary.length === 0) {
        children.push(bodyText('GST module not synced — no GST data available for this period.', { italics: true, color: '94a3b8' }));
        children.push(emptyLine());
        return children;
    }

    const rows = [
        new TableRow({ children: [
            headerCell('Voucher Type', 22), headerCell('Count', 10), headerCell('Taxable (₹)', 17),
            headerCell('IGST (₹)', 17), headerCell('CGST (₹)', 17), headerCell('SGST (₹)', 17),
        ]}),
    ];

    data.gstSummary.forEach((r, i) => {
        const shaded = i % 2 === 1;
        rows.push(new TableRow({ children: [
            dataCell(r.voucher_type, { shaded }),
            dataCell(String(r.count || 0), { right: true, shaded }),
            currCell(r.taxable, { shaded }),
            currCell(r.igst, { shaded }),
            currCell(r.cgst, { shaded }),
            currCell(r.sgst, { shaded }),
        ]}));
    });

    children.push(new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }));
    children.push(emptyLine());
    return children;
}

function buildTDSNote(sn) {
    return [
        subheading(`${sn || 4}.2 TDS / TCS`),
        bodyText('TDS/TCS data is not available in the current sync. Please ensure TDS/TCS data is synced from Tally for complete compliance reporting.', { italics: true, color: '94a3b8' }),
        emptyLine(),
    ];
}

function buildComplianceCalendar(data, sn) {
    const children = [subheading(`${sn || 4}.3 Upcoming Compliance Deadlines`)];

    if (!data.complianceCalendar || data.complianceCalendar.length === 0) {
        children.push(bodyText('No upcoming deadlines in the next 60 days.'));
        return children;
    }

    const rows = [
        new TableRow({ children: [headerCell('Due Date', 30), headerCell('Compliance Item', 70)] }),
    ];
    data.complianceCalendar.forEach((c, i) => {
        const shaded = i % 2 === 1;
        rows.push(new TableRow({ children: [
            dataCell(c.date, { shaded }),
            dataCell(c.description, { shaded }),
        ]}));
    });

    children.push(new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }));
    children.push(emptyLine());
    return children;
}

function buildAuditStatus(sn) {
    return [
        subheading(`${sn}.4 Audit & Notice Status`),
        bodyText('[To be filled by management — note any pending tax assessments, notices, or audit observations here.]', { italics: true, color: '94a3b8' }),
        emptyLine(),
    ];
}

// ── Section: Pharma Sales Insights (conditional) ──

function buildPharmaInsights(data, subNum) {
    const children = [];
    const p = data.pharmaInsights;
    if (!p) return children;

    children.push(subheading(`${subNum} Pharma Sales Insights`));

    // KPI summary table
    const k = p.kpis;
    const kpiRows = [
        new TableRow({ children: [
            headerCell('Total Sales', 20), headerCell('Gross Profit', 20), headerCell('Margin %', 15),
            headerCell('Avg Bill Value', 20), headerCell('Unique Bills', 12), headerCell('Qty Sold', 13),
        ]}),
        new TableRow({ children: [
            currCell(k.totalSalesAmount), currCell(k.computedGrossProfit),
            pctCell(k.profitMarginPct), currCell(k.avgBillValue),
            dataCell(k.uniqueBills.toLocaleString('en-IN'), { right: true }),
            dataCell(k.totalQtySold.toLocaleString('en-IN'), { right: true }),
        ]}),
    ];
    children.push(new Table({ rows: kpiRows, width: { size: 100, type: WidthType.PERCENTAGE } }));
    children.push(emptyLine());

    // Top drugs by revenue
    if (p.topDrugsByRevenue?.length) {
        children.push(bodyText('Top 10 Drugs by Revenue:', { bold: true }));
        const drugRevRows = [
            new TableRow({ children: [headerCell('Drug Name', 50), headerCell('Revenue (₹)', 30), headerCell('Qty', 20)] }),
        ];
        p.topDrugsByRevenue.forEach((d, i) => {
            const shaded = i % 2 === 1;
            drugRevRows.push(new TableRow({ children: [
                dataCell(d.name, { shaded }), currCell(d.total, { shaded }),
                dataCell(Math.round(d.qty).toLocaleString('en-IN'), { right: true, shaded }),
            ]}));
        });
        children.push(new Table({ rows: drugRevRows, width: { size: 100, type: WidthType.PERCENTAGE } }));
        children.push(emptyLine());
    }

    // Top drugs by profit
    if (p.topDrugsByProfit?.length) {
        children.push(bodyText('Top 10 Drugs by Gross Profit:', { bold: true }));
        const drugProfRows = [
            new TableRow({ children: [headerCell('Drug Name', 50), headerCell('Profit (₹)', 25), headerCell('Margin %', 25)] }),
        ];
        p.topDrugsByProfit.forEach((d, i) => {
            const shaded = i % 2 === 1;
            drugProfRows.push(new TableRow({ children: [
                dataCell(d.name, { shaded }), currCell(d.profit, { shaded }),
                pctCell(d.marginPct, { shaded }),
            ]}));
        });
        children.push(new Table({ rows: drugProfRows, width: { size: 100, type: WidthType.PERCENTAGE } }));
        children.push(emptyLine());
    }

    // Doctor revenue
    if (p.doctorRevenue?.length) {
        children.push(bodyText('Top 5 Doctors by Revenue:', { bold: true }));
        const docRows = [
            new TableRow({ children: [headerCell('Doctor', 50), headerCell('Revenue (₹)', 30), headerCell('Bills', 20)] }),
        ];
        p.doctorRevenue.forEach((d, i) => {
            const shaded = i % 2 === 1;
            docRows.push(new TableRow({ children: [
                dataCell(d.name, { shaded }), currCell(d.total, { shaded }),
                dataCell(d.billCount.toLocaleString('en-IN'), { right: true, shaded }),
            ]}));
        });
        children.push(new Table({ rows: docRows, width: { size: 100, type: WidthType.PERCENTAGE } }));
        children.push(emptyLine());
    }

    return children;
}

// ── Section: Inventory & Stock Health (conditional) ──

function buildStockHealth(data, sn) {
    const children = [];
    const s = data.closingStockInsights;
    if (!s) return children;

    const k = s.kpis;

    // Section heading with snapshot month
    const monthLabel = s.latestMonth
        ? new Date(s.latestMonth + '-01').toLocaleString('en-IN', { month: 'long', year: 'numeric' })
        : '';
    children.push(heading(`${sn}. Inventory & Stock Health`));
    if (monthLabel) {
        children.push(bodyText(`Snapshot as at ${monthLabel}`, { italics: true, color: '64748b' }));
    }

    // 3.1 Stock Position Summary
    children.push(subheading(`${sn}.1 Stock Position Summary`));
    const posRows = [
        new TableRow({ children: [headerCell('Metric', 40), headerCell('Value', 30), headerCell('', 30)] }),
        new TableRow({ children: [dataCell('Total Stock Value (MRP)'), currCell(k.totalStockValue), dataCell('')] }),
        new TableRow({ children: [dataCell('Purchase Value', { shaded: true }), currCell(k.totalPurchaseValue, { shaded: true }), dataCell('', { shaded: true })] }),
        new TableRow({ children: [dataCell('Margin %'), dataCell(`${k.marginPct}%`, { right: true }), dataCell('')] }),
        new TableRow({ children: [dataCell('Active SKUs', { shaded: true }), dataCell(k.activeSKUs.toLocaleString('en-IN'), { right: true, shaded: true }), dataCell('', { shaded: true })] }),
        new TableRow({ children: [dataCell('Total Batches'), dataCell(k.totalBatches.toLocaleString('en-IN'), { right: true }), dataCell('')] }),
    ];
    children.push(new Table({ rows: posRows, width: { size: 100, type: WidthType.PERCENTAGE } }));
    children.push(emptyLine());

    // 3.2 Expiry Risk Analysis
    children.push(subheading(`${sn}.2 Expiry Risk Analysis`));

    const totalVal = k.totalStockValue || 1;
    const safePct = (k.safeStockValue / totalVal * 100).toFixed(1);
    const nearPct = (k.nearExpiryStockValue / totalVal * 100).toFixed(1);
    const expPct = (k.expiredStockValue / totalVal * 100).toFixed(1);

    const expiryRows = [
        new TableRow({ children: [headerCell('Category', 30), headerCell('Value (₹)', 25), headerCell('% of Total', 20), headerCell('Batches', 25)] }),
        new TableRow({ children: [dataCell('Safe Stock'), currCell(k.safeStockValue), pctCell(parseFloat(safePct)), dataCell('-', { right: true })] }),
        new TableRow({ children: [dataCell('Near-Expiry (within 3 months)', { shaded: true }), currCell(k.nearExpiryStockValue, { shaded: true }), pctCell(parseFloat(nearPct), { shaded: true }), dataCell(String(k.nearExpiryBatchCount), { right: true, shaded: true })] }),
        new TableRow({ children: [dataCell('Expired', { bold: true }), currCell(k.expiredStockValue, { bold: true }), pctCell(parseFloat(expPct), { bold: true }), dataCell(String(k.expiredBatchCount), { right: true, bold: true })] }),
    ];
    children.push(new Table({ rows: expiryRows, width: { size: 100, type: WidthType.PERCENTAGE } }));
    children.push(emptyLine());

    // Expired items table
    if (s.expiredItems?.length) {
        children.push(bodyText('Top Expired Batches (by value):', { bold: true }));
        const expItemRows = [
            new TableRow({ children: [headerCell('Product', 30), headerCell('Manufacturer', 20), headerCell('Batch', 12), headerCell('Expiry', 13), headerCell('Qty', 10), headerCell('Value (₹)', 15)] }),
        ];
        s.expiredItems.forEach((item, i) => {
            const shaded = i % 2 === 1;
            expItemRows.push(new TableRow({ children: [
                dataCell(item.product.length > 30 ? item.product.slice(0, 28) + '..' : item.product, { shaded }),
                dataCell(item.manufacturer.length > 20 ? item.manufacturer.slice(0, 18) + '..' : item.manufacturer, { shaded }),
                dataCell(item.batchNo, { shaded }),
                dataCell(item.expiryDate, { shaded }),
                dataCell(String(item.avlQty), { right: true, shaded }),
                currCell(item.stockValue, { shaded }),
            ]}));
        });
        children.push(new Table({ rows: expItemRows, width: { size: 100, type: WidthType.PERCENTAGE } }));
        children.push(emptyLine());
    }

    // Near-expiry items table
    if (s.nearExpiryItems?.length) {
        children.push(bodyText('Near-Expiry Batches (expiring within 3 months):', { bold: true }));
        const neItemRows = [
            new TableRow({ children: [headerCell('Product', 30), headerCell('Manufacturer', 20), headerCell('Batch', 12), headerCell('Expiry', 13), headerCell('Qty', 10), headerCell('Value (₹)', 15)] }),
        ];
        s.nearExpiryItems.forEach((item, i) => {
            const shaded = i % 2 === 1;
            neItemRows.push(new TableRow({ children: [
                dataCell(item.product.length > 30 ? item.product.slice(0, 28) + '..' : item.product, { shaded }),
                dataCell(item.manufacturer.length > 20 ? item.manufacturer.slice(0, 18) + '..' : item.manufacturer, { shaded }),
                dataCell(item.batchNo, { shaded }),
                dataCell(item.expiryDate, { shaded }),
                dataCell(String(item.avlQty), { right: true, shaded }),
                currCell(item.stockValue, { shaded }),
            ]}));
        });
        children.push(new Table({ rows: neItemRows, width: { size: 100, type: WidthType.PERCENTAGE } }));
        children.push(emptyLine());
    }

    // 3.3 Slow-Moving Inventory
    if (s.slowMovingItems?.length) {
        children.push(subheading(`${sn}.3 Slow-Moving Inventory`));
        children.push(bodyText(`Total slow-moving value: ${fmtINR(k.slowMovingValue)} across ${k.slowMovingBatchCount} batches (received over 1 year ago).`));
        const smRows = [
            new TableRow({ children: [headerCell('Product', 30), headerCell('Manufacturer', 22), headerCell('Received', 15), headerCell('Qty', 13), headerCell('Value (₹)', 20)] }),
        ];
        s.slowMovingItems.forEach((item, i) => {
            const shaded = i % 2 === 1;
            smRows.push(new TableRow({ children: [
                dataCell(item.product.length > 30 ? item.product.slice(0, 28) + '..' : item.product, { shaded }),
                dataCell(item.manufacturer.length > 22 ? item.manufacturer.slice(0, 20) + '..' : item.manufacturer, { shaded }),
                dataCell(item.receivedDate, { shaded }),
                dataCell(String(item.avlQty), { right: true, shaded }),
                currCell(item.stockValue, { shaded }),
            ]}));
        });
        children.push(new Table({ rows: smRows, width: { size: 100, type: WidthType.PERCENTAGE } }));
        children.push(emptyLine());
    }

    // 3.4 Supplier Concentration
    const hasStockists = s.topStockists?.length > 0;
    const hasMfg = s.topManufacturers?.length > 0;
    if (hasStockists || hasMfg) {
        children.push(subheading(`${sn}.4 Supplier Concentration`));

        if (hasStockists) {
            children.push(bodyText('Top Stockists by Stock Value:', { bold: true }));
            const stRows = [
                new TableRow({ children: [headerCell('Stockist', 50), headerCell('Stock Value (₹)', 30), headerCell('Batches', 20)] }),
            ];
            s.topStockists.forEach((st, i) => {
                const shaded = i % 2 === 1;
                stRows.push(new TableRow({ children: [
                    dataCell(st.name, { shaded }), currCell(st.stockValue, { shaded }),
                    dataCell(String(st.batchCount), { right: true, shaded }),
                ]}));
            });
            children.push(new Table({ rows: stRows, width: { size: 100, type: WidthType.PERCENTAGE } }));
            children.push(emptyLine());
        }

        if (hasMfg) {
            children.push(bodyText('Top Manufacturers by Stock Value:', { bold: true }));
            const mfgRows = [
                new TableRow({ children: [headerCell('Manufacturer', 50), headerCell('Stock Value (₹)', 30), headerCell('Batches', 20)] }),
            ];
            s.topManufacturers.forEach((m, i) => {
                const shaded = i % 2 === 1;
                mfgRows.push(new TableRow({ children: [
                    dataCell(m.name, { shaded }), currCell(m.stockValue, { shaded }),
                    dataCell(String(m.batchCount), { right: true, shaded }),
                ]}));
            });
            children.push(new Table({ rows: mfgRows, width: { size: 100, type: WidthType.PERCENTAGE } }));
            children.push(emptyLine());
        }
    }

    return children;
}

// ── Section: Key Action Items (conditional) ──

const ACTION_COLORS = { high: 'dc2626', medium: 'f59e0b' };

function buildActionItemsSection(data, sn) {
    const children = [];
    const items = data.actionItems;
    if (!items || items.length === 0) return children;

    children.push(heading(`${sn}. Key Action Items`));
    children.push(bodyText('Auto-generated action items requiring management attention:', { italics: true, color: '64748b' }));
    children.push(emptyLine());

    const rows = [
        new TableRow({ children: [headerCell('Priority', 12), headerCell('Category', 18), headerCell('Action Required', 70)] }),
    ];

    items.forEach((item, i) => {
        const shaded = i % 2 === 1;
        const prioColor = ACTION_COLORS[item.priority] || '64748b';
        rows.push(new TableRow({ children: [
            new TableCell({
                children: [new Paragraph({
                    children: [new TextRun({ text: item.priority.toUpperCase(), bold: true, size: 16, color: prioColor, font: 'Calibri' })],
                    alignment: AlignmentType.CENTER,
                    spacing: { before: 30, after: 30 },
                })],
                shading: shaded ? { type: ShadingType.SOLID, color: GREY } : undefined,
                borders: cellBorders,
            }),
            dataCell(item.category, { bold: true, shaded }),
            dataCell(item.description, { shaded }),
        ]}));
    });

    children.push(new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }));
    children.push(emptyLine());
    return children;
}

// ── Main generator ──

async function generateDocx(cfoData, res, filename) {
    // Dynamic section numbering
    let sn = 1;

    const hasStockHealth = !!cfoData.closingStockInsights;
    const hasActionItems = cfoData.actionItems && cfoData.actionItems.length > 0;

    // Section 1: Executive Summary (always sn=1)
    // Section 2: Profitability & Operations (always sn=2)
    const profitSn = 2;
    const pharmaSubNum = `${profitSn}.5`;

    // Section 3 (or next): Inventory (conditional)
    sn = 3;
    const stockSn = hasStockHealth ? sn++ : null;

    // Next: Liquidity & Working Capital
    const liqSn = sn++;

    // Next: Statutory & Tax
    const taxSn = sn++;

    // Next: Action Items (conditional)
    const actionSn = hasActionItems ? sn++ : null;

    const children = [
        ...buildTitleSection(cfoData),
        ...buildExecutiveSummary(cfoData),
        ...buildPLComparison(cfoData),
        ...buildColumnarPL(cfoData),
        ...buildRevenueConcentration(cfoData),
        ...buildOpExTrend(cfoData),
        ...buildPharmaInsights(cfoData, pharmaSubNum),
        ...(stockSn ? buildStockHealth(cfoData, stockSn) : []),
        ...buildCashPosition(cfoData, liqSn),
        ...buildAgeingTable('Accounts Receivable Ageing', `${liqSn}.2`, cfoData.arAgeing),
        ...buildAgeingTable('Accounts Payable Ageing', `${liqSn}.3`, cfoData.apAgeing),
        ...buildGSTSummary(cfoData, taxSn),
        ...buildTDSNote(taxSn),
        ...buildComplianceCalendar(cfoData, taxSn),
        ...buildAuditStatus(taxSn),
        ...(actionSn ? buildActionItemsSection(cfoData, actionSn) : []),
        // Footer
        new Paragraph({
            children: [],
            border: { bottom: { style: BorderStyle.SINGLE, size: 2, color: NAVY } },
            spacing: { before: 200, after: 80 },
        }),
        new Paragraph({
            children: [new TextRun({ text: 'Generated by TallyVision · CFO Insights Report', size: 16, color: '94a3b8', font: 'Calibri', italics: true })],
            alignment: AlignmentType.CENTER,
            spacing: { after: 40 },
        }),
    ];

    const doc = new Document({
        sections: [{
            properties: {
                page: {
                    size: { orientation: PageOrientation.PORTRAIT, width: convertInchesToTwip(8.27), height: convertInchesToTwip(11.69) },
                    margin: { top: convertInchesToTwip(0.8), right: convertInchesToTwip(0.8), bottom: convertInchesToTwip(0.8), left: convertInchesToTwip(0.8) },
                },
            },
            children,
        }],
    });

    const buffer = await Packer.toBuffer(doc);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
}

module.exports = { generateDocx };
