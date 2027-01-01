import { describe, expect, it } from 'vitest';
import { calculateLedgerProfit, normalizeTransactionLedger } from './soldProfit';

describe('calculateLedgerProfit', () => {
	it('does not deduct purchase cost for a ledger with a nonzero refund', () => {
		expect(calculateLedgerProfit({ netAmount: -10.96, totalRefunds: -205.3 }, 40)).toBe(-10.96);
		expect(calculateLedgerProfit({ netAmount: 12, totalRefunds: 5 }, 40)).toBe(12);
	});

	it('deducts purchase cost when only one outbound label predates the refund', () => {
		const ledger = {
			netAmount: 2.72, totalRefunds: -2.18,
			transactions: [
				{ transactionType: 'REFUND', amount: -2.18, transactionDate: '2026-02-25T19:42:46Z' },
				{ transactionType: 'SHIPPING_LABEL', amount: -7.52, transactionDate: new Date('2026-02-20T00:18:25Z') }
			]
		};
		expect(calculateLedgerProfit(ledger, 3)).toBeCloseTo(-0.28);
		expect(calculateLedgerProfit(ledger)).toBe(2.72);
	});

	it('does not assume the buyer kept the item when label evidence is ambiguous', () => {
		const label = { transactionType: 'SHIPPING_LABEL', amount: -7.52, transactionDate: '2026-02-20T00:18:25Z' };
		const refund = { transactionType: 'REFUND', amount: -2.18, transactionDate: '2026-02-25T19:42:46Z' };
		const cases = [
			[refund],
			[label, refund, { ...label, transactionDate: '2026-02-26T00:00:00Z' }],
			[label, refund, { transactionType: 'NON_SALE_CHARGE', feeType: 'RETURN_LABEL_CHARGE', amount: -5 }],
			[{ ...label, transactionDate: '2026-02-26T00:00:00Z' }, refund],
			[{ ...label, amount: 7.52 }, refund],
			[{ ...label, transactionDate: 'invalid' }, refund],
			[label, { ...refund, transactionDate: 'invalid' }]
		];
		for (const transactions of cases) {
			expect(calculateLedgerProfit({ netAmount: 2.72, totalRefunds: -2.18, transactions }, 3)).toBe(2.72);
		}
	});

	it('deducts purchase cost for a ledger without a return', () => {
		expect(calculateLedgerProfit({ netAmount: 45, totalRefunds: 0 }, '20')).toBe(25);
		expect(calculateLedgerProfit({ netAmount: 45 }, 20)).toBe(25);
	});

	it('treats a missing purchase cost as zero', () => {
		expect(calculateLedgerProfit({ netAmount: 45, totalRefunds: 0 })).toBe(45);
		expect(calculateLedgerProfit({ netAmount: -10, totalRefunds: -5 })).toBe(-10);
	});

	it('signals the caller to use the unchanged fallback without a ledger net', () => {
		expect(calculateLedgerProfit(undefined, 20)).toBeUndefined();
		expect(calculateLedgerProfit({ totalRefunds: -5 }, 20)).toBeUndefined();
	});

	it('corrects version 2 refund funding once without excluding other transfers', () => {
		const ledger = {
			calculationVersion: 2, netAmount: 98.04, totalOtherAmount: 165.47, totalRefunds: -182.55,
			transactions: [
				{ transactionType: 'TRANSFER', transactionId: 'REFUND_CHARGE-123', amount: 160.47 },
				{ transactionType: 'TRANSFER', transactionId: 'OTHER-123', amount: 5 }
			]
		};
		const normalized = normalizeTransactionLedger(ledger);
		expect(normalized).toMatchObject({ calculationVersion: 3, netAmount: -62.43, totalOtherAmount: 5 });
		expect(normalizeTransactionLedger(normalized)).toEqual(normalized);
		expect(calculateLedgerProfit(ledger, 21)).toBe(-62.43);
		expect(ledger.netAmount).toBe(98.04);
	});
});
