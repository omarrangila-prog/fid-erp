import ExcelJS from 'exceljs';
import { dec, toMoney } from '@/lib/money';
import { getConsolidatedPoRate, getReportUsdRate } from '@/lib/services/management-fx';
import { getCogsReport } from '@/lib/services/profitability';
import { getReceivables } from '@/lib/services/receivables';
import { getInventoryValuation } from '@/lib/services/stock';
import { getFigureCheck } from '@/lib/services/figure-check';

/**
 * The audit workbook (client, 16 Dec): the lines behind each headline figure
 * with live Excel formulas — the rate is =AVERAGE of the orders' rates, every
 * total is =SUM of its lines and every dollar figure is =local ÷ that rate —
 * so an accountant can check the arithmetic in Excel itself. Read-only.
 */
export async function buildAuditWorkbook(params: { companyId: string; companyName: string }): Promise<Buffer> {
  const { companyId } = params;
  const [fx, usdRate, cogs, receivables, valuation, check] = await Promise.all([
    getConsolidatedPoRate(companyId),
    getReportUsdRate(companyId),
    getCogsReport({ companyId }),
    getReceivables({ companyId, onlyOutstanding: true }),
    getInventoryValuation(companyId),
    getFigureCheck(companyId),
  ]);
  const local = check.localCurrency;
  const money = '#,##0.00;[Red]-#,##0.00';
  const wb = new ExcelJS.Workbook();
  wb.creator = 'FID ERP';

  const sheet = (name: string, title: string, note: string, headers: string[], widths: number[]) => {
    const ws = wb.addWorksheet(name);
    ws.addRow([`${params.companyName} — ${title}`]).font = { bold: true, size: 13 };
    ws.addRow([note]).font = { italic: true, color: { argb: 'FF666666' } };
    ws.addRow([]);
    const h = ws.addRow(headers);
    h.font = { bold: true };
    h.eachCell((c) => (c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFE7D2' } }));
    widths.forEach((w, i) => (ws.getColumn(i + 1).width = w));
    ws.views = [{ state: 'frozen', ySplit: 4 }];
    return ws;
  };
  const first = 5;

  // --- Rate ----------------------------------------------------------------
  let rateRef: string | null = null;
  if (usdRate) {
    const ws = sheet('Rate', 'Dollar rate used on the reports', `Each approved purchase order once; the rate is their plain average. Every USD figure in this file = ${local} ÷ this rate.`, ['Order', 'Order date', `Rate (${local} per USD)`], [26, 14, 22]);
    fx.orders.forEach((o) => ws.addRow([o.reference, o.contractDate, o.rate.toNumber()]));
    const last = first + fx.orders.length - 1;
    ws.getColumn(2).numFmt = 'dd/mm/yyyy';
    ws.getColumn(3).numFmt = '0.00000000';
    ws.addRow([]);
    ws.addRow([`Sum of ${fx.orders.length} rates`, null, { formula: `SUM(C${first}:C${last})` }]).font = { bold: true };
    ws.addRow(['Number of orders', null, { formula: `COUNT(C${first}:C${last})` }]).font = { bold: true };
    const r = ws.addRow(['Rate used = sum ÷ number', null, { formula: `AVERAGE(C${first}:C${last})` }]);
    r.font = { bold: true, color: { argb: 'FF8A5A00' } };
    rateRef = `Rate!$C$${r.number}`;
  }
  const usdCell = (cell: string) => (rateRef ? { formula: `IFERROR(${cell}/${rateRef},0)` } : null);
  const usdHeader = rateRef ? ['≈ USD (= ÷ rate)'] : [];

  const totals = (ws: ExcelJS.Worksheet, last: number, label: string, cols: string[], labelCol = 1) => {
    ws.addRow([]);
    const row = ws.addRow([]);
    row.getCell(labelCol).value = label;
    for (const c of cols) row.getCell(c).value = { formula: `SUM(${c}${first}:${c}${last})` };
    row.font = { bold: true };
    return row.number;
  };

  // --- Sales and cost of goods sold, line by line ------------------------
  {
    const ws = sheet(
      'Sales and COGS',
      'Sales and cost of goods sold, every invoice line',
      `Sales are before VAT. Cost = KG × the batch's landed cost per KG (coffee + its share of the shipment's charges and any shipment loss). Credit notes are negative.`,
      ['Invoice', 'Date', 'Customer', 'Order', 'Batch', 'Item', 'KG', `Sales (${local})`, `Cost per KG (${local})`, `Cost of goods sold (${local})`, `Gross profit (${local})`, ...(rateRef ? ['Sales ≈ USD', 'COGS ≈ USD'] : [])],
      [16, 12, 30, 20, 18, 24, 12, 18, 16, 20, 18, 16, 16],
    );
    for (const l of cogs) {
      const n = ws.rowCount + 1;
      ws.addRow([
        l.invoiceNumber,
        l.invoiceDate,
        l.customerName,
        l.contractReference,
        l.batchNumber,
        l.itemName,
        l.quantityKg.toNumber(),
        toMoney(l.revenueLocal).toNumber(),
        l.quantityKg.isZero() ? 0 : dec(l.cogsLocal).dividedBy(l.quantityKg).toDecimalPlaces(6).toNumber(),
        toMoney(l.cogsLocal).toNumber(),
        { formula: `H${n}-J${n}` },
        ...(rateRef ? [usdCell(`H${n}`), usdCell(`J${n}`)] : []),
      ]);
    }
    const last = Math.max(first, ws.rowCount);
    totals(ws, last, 'Total', ['G', 'H', 'J', 'K', ...(rateRef ? ['L', 'M'] : [])]);
    ws.getColumn(2).numFmt = 'dd/mm/yyyy';
    ws.getColumn(7).numFmt = '#,##0.00';
    ws.getColumn(9).numFmt = '#,##0.000000';
    for (const c of [8, 10, 11, 12, 13]) ws.getColumn(c).numFmt = money;
  }

  // --- Still owed ----------------------------------------------------------
  {
    const ws = sheet(
      'Still owed',
      'Invoices still owed by customers',
      'Invoice less money received, discounts and credit notes against it.',
      ['Invoice', 'Date', 'Due', 'Customer', `Invoiced (${local})`, `Received / credited (${local})`, `Still owed (${local})`, ...usdHeader],
      [16, 12, 12, 32, 18, 22, 18, 18],
    );
    for (const r of receivables) {
      const n = ws.rowCount + 1;
      const inLocal = r.currency === local;
      const original = inLocal ? r.originalAmount : r.originalAmountUsd.times(r.rateLocalPerUsd);
      const owed = inLocal ? r.outstandingAmount : r.outstandingAmountUsd.times(r.rateLocalPerUsd);
      ws.addRow([r.invoiceNumber, r.invoiceDate, r.dueDate, r.customerName, toMoney(original).toNumber(), { formula: `E${n}-G${n}` }, toMoney(owed).toNumber(), ...(rateRef ? [usdCell(`G${n}`)] : [])]);
    }
    totals(ws, Math.max(first, ws.rowCount), 'Total', ['E', 'F', 'G', ...(rateRef ? ['H'] : [])]);
    for (const c of [2, 3]) ws.getColumn(c).numFmt = 'dd/mm/yyyy';
    for (const c of [5, 6, 7, 8]) ws.getColumn(c).numFmt = money;
  }

  // --- Stock ---------------------------------------------------------------
  {
    const ws = sheet(
      'Stock',
      'Coffee in stock at cost, batch by batch',
      'Value = KG on hand × the batch’s landed cost per KG.',
      ['Warehouse', 'Item', 'Batch', 'Container', 'KG on hand', `Landed cost per KG (${local})`, `Value (${local})`, ...usdHeader],
      [22, 26, 18, 16, 14, 22, 18, 18],
    );
    for (const l of valuation) {
      const n = ws.rowCount + 1;
      ws.addRow([l.warehouseName, l.itemName, l.batchNumber, l.containerNumber ?? '', l.onHandKg.toNumber(), dec(l.landedUnitCostLocal).toNumber(), toMoney(l.valueLocal).toNumber(), ...(rateRef ? [usdCell(`G${n}`)] : [])]);
    }
    totals(ws, Math.max(first, ws.rowCount), 'Total', ['E', 'G', ...(rateRef ? ['H'] : [])]);
    ws.getColumn(5).numFmt = '#,##0.00';
    ws.getColumn(6).numFmt = '#,##0.000000';
    for (const c of [7, 8]) ws.getColumn(c).numFmt = money;
  }

  // --- Every screen side by side ------------------------------------------
  {
    const ws = sheet(
      'Screens',
      'The same figure on every screen',
      `Checked ${check.checkedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC, since the books started. Difference = this screen − the first screen for that figure.`,
      ['Figure', 'Screen', `Amount (${local})`, `Difference (${local})`, 'Same?'],
      [28, 62, 20, 18, 10],
    );
    for (const f of check.figures) {
      const top = ws.rowCount + 1;
      f.screens.forEach((s, i) => {
        const n = ws.rowCount + 1;
        ws.addRow([i === 0 ? f.label : '', s.screen, toMoney(s.local).toNumber(), { formula: `C${n}-C$${top}` }, { formula: `IF(ABS(D${n})<0.01,"✓","✗")` }]);
      });
      ws.addRow([]);
    }
    for (const c of [3, 4]) ws.getColumn(c).numFmt = money;
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}
