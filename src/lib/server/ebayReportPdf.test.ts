import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildReportLines } from '$lib/reports';

const pdf = vi.hoisted(() => ({ text: [] as string[] }));
vi.mock('pdfkit', () => ({
    default: class {
        page = { margins: { left: 36, top: 36, bottom: 36 }, height: 792 };
        y = 36;
        listeners: Record<string, (chunk?: Buffer) => void> = {};
        on(event: string, callback: (chunk?: Buffer) => void) { this.listeners[event] = callback; return this; }
        font() { return this; }
        fontSize() { return this; }
        fillColor() { return this; }
        rect() { return this; }
        fill() { return this; }
        addPage() { return this; }
        text(value: string) { pdf.text.push(value); return this; }
        end() { this.listeners.data?.(Buffer.from('pdf')); this.listeners.end?.(); }
    }
}));

import { renderEbayReportPdf } from './ebayReportPdf';

describe('eBay report PDF', () => {
    beforeEach(() => { pdf.text.length = 0; });

    it('shows refunded orders separately and calculates profit without a ledger', async () => {
        const common = {
            soldTime: new Date('2026-11-06T12:00:00Z'),
            soldPrice: 225, purchasePrice: 5, feePrice: 33.05, addFeeGeneral: 10.28, finalShippingCost: -2.39
        };
        const lines = buildReportLines([
            {
                ...common, itemId: 'refunded', title: 'Returned jacket',
                transactionLedger: {
                    calculationVersion: 2, netAmount: -21.17, totalRefunds: -205.3,
                    transactions: [{ description: 'Refund', amount: -205.3 }]
                }
            },
            { ...common, itemId: 'unknown', title: 'Unknown order' },
            {
                ...common, itemId: 'sold', title: 'Completed order',
                transactionLedger: { calculationVersion: 2, netAmount: 100, totalRefunds: 0 }
            }
        ]);
        await renderEbayReportPdf('2026 Year to Date', lines, 'UTC');

        expect(pdf.text.filter((value) => value === 'Returned jacket')).toHaveLength(1);
        expect(pdf.text).toContain('Refunded orders');
        expect(pdf.text).not.toContain('COGS (ref.)');
        expect(pdf.text).toContain('Ledger: Refund');
        expect(pdf.text).toContain('-$21.17');
        expect(pdf.text).toContain('Unknown order');
        expect(pdf.text).toContain('$174.28');
        expect(pdf.text).toContain('$248.11');
    });

    it('prints the purchase-cost-adjusted profit for a presumed kept item', async () => {
        const lines = buildReportLines([{
            itemId: 'clock', title: 'Clock', soldTime: new Date('2026-02-19T13:20:55Z'),
            soldPrice: 15, purchasePrice: 3, feePrice: 2.58, addFeeGeneral: 0, finalShippingCost: -7.52,
            transactionLedger: {
                calculationVersion: 3, netAmount: 2.72, totalRefunds: -2.18,
                transactions: [
                    { description: 'Shipping Label', transactionType: 'SHIPPING_LABEL', amount: -7.52, transactionDate: '2026-02-20T00:18:25Z' },
                    { description: 'Refund', transactionType: 'REFUND', amount: -2.18, transactionDate: '2026-02-25T19:42:46Z' }
                ]
            }
        }]);
        await renderEbayReportPdf('2026', lines, 'UTC');
        expect(pdf.text).toContain('-$0.28');
    });

    it('renders a real multipage PDF with refund details', async () => {
        vi.resetModules();
        vi.doUnmock('pdfkit');
        const { renderEbayReportPdf: renderRealPdf } = await import('./ebayReportPdf');
        const lines = buildReportLines(Array.from({ length: 60 }, (_, index) => ({
            itemId: String(index), title: `Item ${index}`, soldTime: new Date('2026-11-06T12:00:00Z'),
            soldPrice: 225, purchasePrice: 5, feePrice: 33.05, addFeeGeneral: 10.28, finalShippingCost: -2.39,
            transactionLedger: {
                calculationVersion: 2, netAmount: -21.17, totalRefunds: -205.3,
                transactions: [{ description: 'Refund', amount: -205.3 }]
            }
        })));
        const buffer = await renderRealPdf('2026 Year to Date', lines, 'UTC');
        expect(buffer.subarray(0, 5).toString()).toBe('%PDF-');
        expect(buffer.length).toBeGreaterThan(1000);
    });
});
