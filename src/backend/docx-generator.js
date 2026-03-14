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

function buildCashPosition(data) {
    const children = [heading('3. Liquidity & Working Capital'), subheading('3.1 Cash Position')];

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

function buildGSTSummary(data) {
    const children = [heading('4. Statutory & Tax Compliance'), subheading('4.1 GST Summary')];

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

function buildTDSNote() {
    return [
        subheading('4.2 TDS / TCS'),
        bodyText('TDS/TCS data is not available in the current sync. Please ensure TDS/TCS data is synced from Tally for complete compliance reporting.', { italics: true, color: '94a3b8' }),
        emptyLine(),
    ];
}

function buildComplianceCalendar(data) {
    const children = [subheading('4.3 Upcoming Compliance Deadlines')];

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

function buildAuditStatus() {
    return [
        subheading('4.4 Audit & Notice Status'),
        bodyText('[To be filled by management — note any pending tax assessments, notices, or audit observations here.]', { italics: true, color: '94a3b8' }),
        emptyLine(),
    ];
}

// ── Main generator ──

async function generateDocx(cfoData, res, filename) {
    const children = [
        ...buildTitleSection(cfoData),
        ...buildExecutiveSummary(cfoData),
        ...buildPLComparison(cfoData),
        ...buildColumnarPL(cfoData),
        ...buildRevenueConcentration(cfoData),
        ...buildOpExTrend(cfoData),
        ...buildCashPosition(cfoData),
        ...buildAgeingTable('Accounts Receivable Ageing', '3.2', cfoData.arAgeing),
        ...buildAgeingTable('Accounts Payable Ageing', '3.3', cfoData.apAgeing),
        ...buildGSTSummary(cfoData),
        ...buildTDSNote(),
        ...buildComplianceCalendar(cfoData),
        ...buildAuditStatus(),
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
