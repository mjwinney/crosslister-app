// src/lib/reports.test.ts
import { describe, expect, it } from 'vitest';
import { buildReportLines, getDashboardDateRanges, getEbayReportProfit, getReportRange, sortReportLines, startOfYearInZone, summarizeEbayReportProfit, type ReportLine, type ReportRow } from './reports';
import { formatInventorySyncTime, isValidTimezone, resolveTimezone } from './timezones';
import { load as loadRootLayout } from '../routes/+layout.server';

describe('getDashboardDateRanges', () => {
    it('includes all of Sunday in the previous week across a daylight-saving transition', () => {
        const now = new Date('2025-03-10T12:00:00.000Z');
        const ranges = getDashboardDateRanges(now, 'America/Chicago');

        expect(ranges.previousWeek.from.toISOString()).toBe('2025-03-03T06:00:00.000Z');
        expect(ranges.previousWeek.to.toISOString()).toBe('2025-03-10T04:59:59.999Z');
        expect(ranges.currentWeek.from.toISOString()).toBe('2025-03-10T05:00:00.000Z');
        expect(ranges.currentWeek.to).toEqual(now);
    });

    it('uses the user timezone for previous-month and six-month boundaries', () => {
        const ranges = getDashboardDateRanges(new Date('2025-04-15T12:00:00.000Z'), 'America/Chicago');

        expect(ranges.previousMonth.from.toISOString()).toBe('2025-03-01T06:00:00.000Z');
        expect(ranges.previousMonth.to.toISOString()).toBe('2025-04-01T04:59:59.999Z');
        expect(ranges.last6Months.from.toISOString()).toBe('2024-10-01T05:00:00.000Z');
        expect(ranges.last6Months.to).toEqual(ranges.previousMonth.to);
    });
});

describe('startOfYearInZone', () => {
    it('returns local midnight Jan 1 for Chicago (UTC-6 in winter)', () => {
        expect(startOfYearInZone(2025, 'America/Chicago').toISOString()).toBe('2025-01-01T06:00:00.000Z');
    });

    it('returns midnight UTC for UTC', () => {
        expect(startOfYearInZone(2025, 'UTC').toISOString()).toBe('2025-01-01T00:00:00.000Z');
    });

    it('returns local midnight for a zone ahead of UTC', () => {
        expect(startOfYearInZone(2025, 'Asia/Tokyo').toISOString()).toBe('2024-12-31T15:00:00.000Z');
    });
});

describe('getReportRange', () => {
    const now = new Date('2025-06-15T12:00:00.000Z');

    it('uses the supplied timezone for year to date', () => {
        const range = getReportRange('ytd', now, 'UTC');
        expect(range.from.toISOString()).toBe('2025-01-01T00:00:00.000Z');
        expect(range.title).toBe('2025 Year to Date');
    });

    it('computes last year bounds in the supplied timezone', () => {
        const range = getReportRange('lastYear', now, 'America/Chicago');
        expect(range.from.toISOString()).toBe('2024-01-01T06:00:00.000Z');
        expect(range.to.toISOString()).toBe('2025-01-01T05:59:59.999Z');
    });
});

describe('sortReportLines', () => {
    const line = (itemId: string, soldTime: string): ReportLine => ({
        itemId,
        title: itemId,
        soldTime: new Date(soldTime),
        sales: 0,
        cogs: null,
        fees: 0,
        shipping: 0,
        missingCogs: true
    });

    it('sorts by sale instant in both directions without changing the source or tie order', () => {
        const lines = [
            line('middle-a', '2025-03-01T10:00:00Z'),
            line('latest', '2025-03-01T12:00:00Z'),
            line('oldest', '2024-12-31T23:00:00Z'),
            line('middle-b', '2025-03-01T10:00:00Z')
        ];
        const original = [...lines];

        expect(sortReportLines(lines, 'oldest').map((item) => item.itemId))
            .toEqual(['oldest', 'middle-a', 'middle-b', 'latest']);
        expect(sortReportLines(lines, 'latest').map((item) => item.itemId))
            .toEqual(['latest', 'middle-a', 'middle-b', 'oldest']);
        expect(lines).toEqual(original);
    });

    it('handles empty reports', () => {
        expect(sortReportLines([], 'oldest')).toEqual([]);
        expect(sortReportLines([], 'latest')).toEqual([]);
    });
});

describe('eBay report profit', () => {
    const row: ReportRow = {
        itemId: 'item-1', title: 'Jacket', soldTime: new Date('2026-11-06T00:00:00Z'),
        soldPrice: 225, purchasePrice: 5, feePrice: 33.05, addFeeGeneral: 10.28, finalShippingCost: -2.39
    };

    it('uses the ledger net for refunded orders without deducting purchase cost', () => {
        const [line] = buildReportLines([{
            ...row,
            transactionLedger: {
                calculationVersion: 2, netAmount: -21.17, totalRefunds: -205.30,
                transactions: [{ description: 'Refund', amount: -205.30 }]
            }
        }]);
        expect(line).toMatchObject({
            sales: 225, cogs: 5, refundAmount: 205.30, ledgerNet: -21.17,
            transactions: [{ description: 'Refund', amount: -205.30 }]
        });
        expect(getEbayReportProfit(line)).toBe(-21.17);
        expect(getEbayReportProfit({ ...line, cogs: null, missingCogs: true })).toBe(-21.17);
    });

    it('excludes a refund funding transfer from an existing ledger while keeping it visible', () => {
        const [line] = buildReportLines([{
            ...row,
            purchasePrice: 21,
            transactionLedger: {
                calculationVersion: 2, netAmount: 93.04, totalRefunds: -182.55,
                transactions: [
                    { transactionType: 'TRANSFER', transactionId: 'REFUND_CHARGE-6649398870', description: 'TRANSFER', amount: 160.47 },
                    { transactionType: 'CREDIT', description: 'Credit', amount: 213.12 },
                    { transactionType: 'DISPUTE', description: 'DISPUTE', amount: -213.12 }
                ]
            }
        }]);
        expect(line.ledgerNet).toBe(-67.43);
        expect(getEbayReportProfit(line)).toBe(-67.43);
        expect(summarizeEbayReportProfit([line]).profit).toBe(-67.43);
        expect(line.transactions[0]).toEqual(expect.objectContaining({
            description: 'Refund funding transfer (excluded from earnings)', amount: 160.47
        }));
    });

    it('deducts purchase cost from a refunded order with only an outbound label', () => {
        const [line] = buildReportLines([{
            ...row,
            purchasePrice: 3,
            transactionLedger: {
                calculationVersion: 2, netAmount: 4.9, totalRefunds: -2.18,
                transactions: [
                    { transactionType: 'TRANSFER', transactionId: 'REFUND_CHARGE-123', description: 'TRANSFER', amount: 2.18 },
                    { transactionType: 'REFUND', description: 'Refund', amount: -2.18, transactionDate: '2026-02-25T19:42:46Z' },
                    { transactionType: 'SHIPPING_LABEL', description: 'Shipping Label', amount: -7.52, transactionDate: '2026-02-20T00:18:25Z' },
                    { transactionType: 'SALE', description: 'Order Sale', amount: 12.42 }
                ]
            }
        }]);
        expect(line.ledgerNet).toBe(2.72);
        expect(getEbayReportProfit(line)).toBe(-0.28);
        expect(summarizeEbayReportProfit([line]).profit).toBe(-0.28);
        expect(getEbayReportProfit({ ...line, cogs: 5 })).toBe(-2.28);
    });

    it('deducts purchase cost for non-refunded orders and recalculates edits', () => {
        const [line] = buildReportLines([{
            ...row, transactionLedger: { calculationVersion: 2, netAmount: 100, totalRefunds: 0 }
        }]);
        expect(getEbayReportProfit(line)).toBe(95);
        expect(getEbayReportProfit({ ...line, cogs: 10 })).toBe(90);
        expect(getEbayReportProfit({ ...line, cogs: null, missingCogs: true })).toBe(100);
    });

    it('uses the sold-page fallback for absent and obsolete ledgers', () => {
        const lines = buildReportLines([
            { ...row, transactionLedger: { calculationVersion: 2, netAmount: -21.17, totalRefunds: -205.30 } },
            { ...row, transactionLedger: { calculationVersion: 2, netAmount: 100, totalRefunds: 0 } },
            row,
            { ...row, transactionLedger: { calculationVersion: 2, netAmount: 100 } },
            { ...row, transactionLedger: { calculationVersion: 1, netAmount: 100, totalRefunds: 0 } },
            { ...row, purchasePrice: undefined, transactionLedger: { calculationVersion: 2, netAmount: 100, totalRefunds: 0 } }
        ]);
        expect(lines.slice(2, 5).map((line) => line.refundAmount)).toEqual([null, null, null]);
        expect(lines.map(getEbayReportProfit)).toEqual([-21.17, 95, 174.28, 95, 174.28, 100]);
        expect(summarizeEbayReportProfit(lines)).toEqual({ profit: 617.39 });
    });

    it('uses zero purchase cost in the fallback and preserves shipping sign', () => {
        const [line] = buildReportLines([{ ...row, purchasePrice: undefined }]);
        expect(getEbayReportProfit(line)).toBe(179.28);
        expect(getEbayReportProfit({ ...line, cogs: 10, shipping: -5 })).toBe(176.67);
    });
});

describe('timezone validation', () => {
    it('accepts IANA names and UTC', () => {
        expect(isValidTimezone('America/Chicago')).toBe(true);
        expect(isValidTimezone('UTC')).toBe(true);
    });

    describe('inventory sync time', () => {
        it('receives the saved user timezone from the root layout, with the Chicago default', async () => {
            const layout = (timezone?: string) => loadRootLayout({
                locals: { user: timezone ? { timezone } : {} }
            } as Parameters<typeof loadRootLayout>[0]);
            expect(await layout('America/Los_Angeles')).toEqual({ userTimezone: 'America/Los_Angeles' });
            expect(await layout()).toEqual({ userTimezone: 'America/Chicago' });
        });

        it('uses the user timezone and applies daylight saving time', () => {
            expect(formatInventorySyncTime('2026-01-15T14:30:00Z', 'America/Los_Angeles')).toBe('01/15/2026, 6:30 AM PST');
            expect(formatInventorySyncTime('2026-06-15T14:30:00Z', 'America/Los_Angeles')).toBe('06/15/2026, 7:30 AM PDT');
        });

        it('formats in Chicago when the user has no timezone', () => {
            expect(formatInventorySyncTime('2026-06-15T14:30:00Z', resolveTimezone(undefined))).toBe('06/15/2026, 9:30 AM CDT');
        });
    });

    it('rejects unknown values', () => {
        expect(isValidTimezone('Mars/Olympus')).toBe(false);
        expect(isValidTimezone(undefined)).toBe(false);
    });

    it('falls back to the default when unset or invalid', () => {
        expect(resolveTimezone(undefined)).toBe('America/Chicago');
        expect(resolveTimezone('Mars/Olympus')).toBe('America/Chicago');
        expect(resolveTimezone('Europe/London')).toBe('Europe/London');
    });
});
