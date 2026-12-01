import { describe, expect, it } from 'vitest';
import { calculateLedgerProfit } from './soldProfit';

describe('calculateLedgerProfit', () => {
	it('does not deduct purchase cost for a ledger with a nonzero refund', () => {
		expect(calculateLedgerProfit({ netAmount: -10.96, totalRefunds: -205.3 }, 40)).toBe(-10.96);
		expect(calculateLedgerProfit({ netAmount: 12, totalRefunds: 5 }, 40)).toBe(12);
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
});
