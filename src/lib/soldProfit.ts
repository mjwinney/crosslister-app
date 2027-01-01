export type LedgerTransaction = {
	transactionType?: string;
	transactionId?: string;
	transactionDate?: Date | string;
	feeType?: string;
	amount: number;
};

type TransactionLedger = {
	calculationVersion?: number;
	netAmount?: number;
	totalRefunds?: number;
	totalOtherAmount?: number;
	transactions?: LedgerTransaction[];
};

function assumesBuyerKeptItem(transactions: LedgerTransaction[] | undefined): boolean {
	if (!transactions) return false;
	const labels = transactions.filter((transaction) =>
		transaction.transactionType === 'SHIPPING_LABEL' || transaction.feeType === 'RETURN_LABEL_CHARGE'
	);
	if (labels.length !== 1 || labels[0].transactionType !== 'SHIPPING_LABEL' ||
		labels[0].feeType === 'RETURN_LABEL_CHARGE' || labels[0].amount >= 0) return false;

	const timestamp = (date: Date | string | undefined) =>
		date instanceof Date ? date.getTime() : date ? Date.parse(date) : NaN;
	const labelTime = timestamp(labels[0].transactionDate);
	const refunds = transactions.filter((transaction) => transaction.transactionType === 'REFUND' && transaction.amount < 0);
	const refundTimes = refunds.map((refund) => timestamp(refund.transactionDate));
	return Number.isFinite(labelTime) && refundTimes.length > 0 &&
		refundTimes.every((time) => Number.isFinite(time) && labelTime < time);
}

export function isRefundFundingTransfer(transaction: {
	transactionType?: string;
	transactionId?: string;
}): boolean {
	return transaction.transactionType === 'TRANSFER' &&
		(transaction.transactionId?.startsWith('REFUND_CHARGE-') ?? false);
}

// Version 2 included refund funding transfers as earnings; retain the entries but exclude their amounts.
export function normalizeTransactionLedger<T extends TransactionLedger>(ledger: T): T {
	if (ledger.calculationVersion !== 2 || !ledger.transactions) return ledger;
	const funding = ledger.transactions
		.filter(isRefundFundingTransfer)
		.reduce((sum, transaction) => sum + Math.round(transaction.amount * 100), 0);
	if (funding === 0) return ledger;
	return {
		...ledger,
		calculationVersion: 3,
		...(ledger.netAmount !== undefined && { netAmount: (Math.round(ledger.netAmount * 100) - funding) / 100 }),
		...(ledger.totalOtherAmount !== undefined && { totalOtherAmount: (Math.round(ledger.totalOtherAmount * 100) - funding) / 100 })
	};
}

/**
 * Returns undefined when the caller must use the existing no-ledger calculation.
 */
export function calculateLedgerProfit(
	ledger: TransactionLedger | undefined,
	purchasePrice?: number | string | null
): number | undefined {
	if (!ledger) return undefined;
	ledger = normalizeTransactionLedger(ledger);
	if (ledger.netAmount === undefined) return undefined;

	if (ledger.totalRefunds !== undefined && ledger.totalRefunds !== 0 &&
		!assumesBuyerKeptItem(ledger.transactions)) {
		return ledger.netAmount;
	}

	const purchase = parseFloat(purchasePrice ? String(purchasePrice) : '0');
	return ledger.netAmount - purchase;
}
