type TransactionLedger = {
	netAmount?: number;
	totalRefunds?: number;
};

/**
 * Returns undefined when the caller must use the existing no-ledger calculation.
 */
export function calculateLedgerProfit(
	ledger: TransactionLedger | undefined,
	purchasePrice?: number | string | null
): number | undefined {
	if (ledger?.netAmount === undefined) return undefined;

	// Match the sold page's existing return definition.
	if (ledger.totalRefunds !== undefined && ledger.totalRefunds !== 0) {
		return ledger.netAmount;
	}

	const purchase = parseFloat(purchasePrice ? String(purchasePrice) : '0');
	return ledger.netAmount - purchase;
}
