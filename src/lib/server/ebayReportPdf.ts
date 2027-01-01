import PDFDocument from 'pdfkit';
import {
    buildReportTotals,
    formatMoney,
    formatSaleDate,
    getEbayReportProfit,
    summarizeEbayReportProfit,
    type EbayReportLine
} from '$lib/reports';

const ROW_HEIGHT = 16;
const TABLE_WIDTH = 540;
type Column = { title: string; width: number; align: 'left' | 'right' };
const SALES_COLUMNS: Column[] = [
    { title: 'Date', width: 60, align: 'left' },
    { title: 'Item', width: 150, align: 'left' },
    { title: 'Sales', width: 66, align: 'right' },
    { title: 'COGS', width: 66, align: 'right' },
    { title: 'eBay fees', width: 66, align: 'right' },
    { title: 'Shipping', width: 66, align: 'right' },
    { title: 'Profit', width: 66, align: 'right' }
];
const REFUND_COLUMNS: Column[] = [
    { title: 'Date', width: 60, align: 'left' },
    { title: 'Item / ledger entry', width: 250, align: 'left' },
    { title: 'Original sale', width: 75, align: 'right' },
    { title: 'Refund', width: 75, align: 'right' },
    { title: 'Profit / entry', width: 80, align: 'right' }
];

export function renderEbayReportPdf(
    title: string,
    lines: EbayReportLine[],
    timeZone: string
): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'LETTER', margin: 36 });
        const chunks: Buffer[] = [];
        doc.on('data', (chunk: Buffer) => chunks.push(chunk));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        const left = doc.page.margins.left;
        const bottom = doc.page.height - doc.page.margins.bottom;
        let y = doc.page.margins.top;
        let columns = SALES_COLUMNS;

        const cells = (values: string[], bold = false, background?: string) => {
            if (background) doc.rect(left, y, TABLE_WIDTH, ROW_HEIGHT).fill(background);
            doc.fillColor('black').font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
            let x = left;
            columns.forEach((column, index) => {
                doc.text(values[index], x + 4, y + 4, {
                    width: column.width - 8,
                    align: column.align,
                    lineBreak: false,
                    ellipsis: true
                });
                x += column.width;
            });
            y += ROW_HEIGHT;
        };
        const header = () => cells(columns.map((column) => column.title), true, '#e5e7eb');
        const row = (values: string[], bold = false) => {
            if (y + ROW_HEIGHT > bottom) {
                doc.addPage();
                y = doc.page.margins.top;
                header();
            }
            cells(values, bold, bold ? '#f3f4f6' : undefined);
        };
        const section = (heading: string, sectionColumns: Column[]) => {
            if (y + ROW_HEIGHT * 3 > bottom) {
                doc.addPage();
                y = doc.page.margins.top;
            }
            doc.fillColor('black').font('Helvetica-Bold').fontSize(11).text(heading, left, y);
            y += ROW_HEIGHT;
            columns = sectionColumns;
            header();
        };
        const summary = (selected: EbayReportLine[]) => {
            const result = summarizeEbayReportProfit(selected);
            row(['Profit', '', '', '', '', '', formatMoney(result.profit)], true);
        };

        const sales = lines.filter((line) => line.refundAmount === 0 || line.refundAmount === null);
        const refunds = lines.filter((line) => line.refundAmount !== null && line.refundAmount !== 0);
        const totals = buildReportTotals(sales);
        doc.font('Helvetica-Bold').fontSize(16).text(`eBay Sales Report: ${title}`, left, y);
        y = doc.y + 4;
        doc.font('Helvetica').fontSize(9)
            .text(`Period based on sale date (${timeZone}). Without ledger data, profit may not reflect refunds.`, left, y);
        y = doc.y + 2;
        doc.text('Missing purchase costs are treated as $0 in profit calculations.', left, y);
        y = doc.y + 2;
        doc.text('Refunds: one label before the refund assumes the buyer kept the item; purchase cost is deducted.', left, y);
        y = doc.y + 2;
        doc.text('Other refunded orders do not deduct purchase cost. Label evidence is not proof of a return.', left, y);
        y = doc.y + 2;
        doc.text('Refresh is limited to recent orders (90 days); older ledger data may be out of date.', left, y);
        y = doc.y + 8;

        section('Sales', SALES_COLUMNS);
        for (const line of sales) {
            const profit = getEbayReportProfit(line);
            row([
                formatSaleDate(line.soldTime, timeZone),
                line.title,
                formatMoney(line.sales),
                line.missingCogs ? 'Missing' : formatMoney(line.cogs ?? 0),
                formatMoney(line.fees),
                formatMoney(line.shipping),
                formatMoney(profit)
            ]);
        }
        row([
            'Total', `${totals.count} item(s)`, formatMoney(totals.sales), formatMoney(totals.cogs),
            formatMoney(totals.fees), formatMoney(totals.shipping), ''
        ], true);
        summary(sales);
        y += 12;

        section('Refunded orders', REFUND_COLUMNS);
        for (const line of refunds) {
            const profit = getEbayReportProfit(line);
            row([
                formatSaleDate(line.soldTime, timeZone), line.title, formatMoney(line.sales),
                line.refundAmount === null ? 'Unknown' : formatMoney(line.refundAmount),
                formatMoney(profit)
            ]);
            for (const transaction of line.transactions) {
                row(['', `Ledger: ${transaction.description}`, '', '', formatMoney(transaction.amount)]);
            }
        }
        const refundProfit = summarizeEbayReportProfit(refunds);
        row(['Profit', `${refunds.length} refunded item(s)`, '', '', formatMoney(refundProfit.profit)], true);
        const combined = summarizeEbayReportProfit(lines);
        row([
            'Combined', 'Profit / loss',
            '', '', formatMoney(combined.profit)
        ], true);
        doc.end();
    });
}
