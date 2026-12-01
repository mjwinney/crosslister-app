<script lang="ts">
	import { deserialize, enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import CurrencyInput from '@canutin/svelte-currency-input';
	import {
		REPORT_PERIODS,
		buildReportTotals,
		formatMoney,
		formatSaleDate,
		getEbayReportProfit,
		sortReportLines,
		summarizeEbayReportProfit
	} from '$lib/reports';
	import type { EbayReportLine, ReportSortOrder } from '$lib/reports';
	import type { PageData, ActionData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	let refreshing = $state(false);
	let sortOrder = $state<ReportSortOrder>('oldest');

	// Edited COGS keyed by itemId; reset whenever the server data reloads.
	let cogsByItem = $state<Record<string, number | undefined>>({});
	let savedCogs = $state<Record<string, number | undefined>>({});
	let savingCogs = $state<Record<string, boolean>>({});
	let cogsErrors = $state<Record<string, string>>({});

	$effect(() => {
		const initial: Record<string, number | undefined> = {};
		for (const line of data.lines) initial[line.itemId] = line.cogs ?? undefined;
		cogsByItem = { ...initial };
		savedCogs = initial;
		savingCogs = {};
		cogsErrors = {};
	});

	const lines = $derived(
		data.lines.map((line) => {
			const cogs = (Object.hasOwn(savedCogs, line.itemId) ? savedCogs[line.itemId] : line.cogs) ?? null;
			return { ...line, cogs, missingCogs: !cogs };
		})
	);
	const salesLines = $derived(lines.filter((line) => line.refundAmount === 0 || line.refundAmount === null));
	const refundedLines = $derived(lines.filter((line) => line.refundAmount !== null && line.refundAmount > 0));
	const salesTotals = $derived(buildReportTotals(salesLines));
	const salesProfit = $derived(summarizeEbayReportProfit(salesLines));
	const refundedProfit = $derived(summarizeEbayReportProfit(refundedLines));
	const combinedProfit = $derived(summarizeEbayReportProfit(lines));
	const sortedSales = $derived(sortReportLines(salesLines, sortOrder));
	const sortedRefunded = $derived(sortReportLines(refundedLines, sortOrder));

	async function saveCogs(itemId: string) {
		const value = cogsByItem[itemId];
		if (savingCogs[itemId]) return;
		if (value === savedCogs[itemId]) {
			delete cogsErrors[itemId];
			return;
		}
		if (value === null || value === undefined || !Number.isFinite(value)) {
			cogsErrors[itemId] = 'Enter a purchase cost to save. The report still uses the last confirmed value.';
			return;
		}

		const formData = new FormData();
		formData.append('itemId', itemId);
		formData.append('metaData', JSON.stringify({ purchasePrice: value }));

		const currentLines = data.lines;
		savingCogs[itemId] = true;
		delete cogsErrors[itemId];
		try {
			const response = await fetch('/auth/active-items?/updateItem', {
				method: 'POST',
				headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
				body: formData
			});
			const result = deserialize(await response.text());
			if (!response.ok || result.type !== 'success' || result.data?.success !== true) {
				throw new Error('Save failed');
			}
			if (data.lines === currentLines) savedCogs[itemId] = value;
		} catch {
			if (data.lines === currentLines) {
				cogsErrors[itemId] = 'Could not confirm purchase cost save. The report still uses the last confirmed value; try again.';
			}
		} finally {
			if (data.lines === currentLines) savingCogs[itemId] = false;
		}
	}
</script>

{#snippet ledgerTransactions(line: EbayReportLine)}
	<div class="ledger-content">
		{#if line.transactions.length > 0}
			<ul>
				{#each line.transactions as transaction (transaction)}
					<li>
						<span>{transaction.description}</span>
						<span class="num">{formatMoney(transaction.amount)}</span>
					</li>
				{/each}
			</ul>
		{:else}
			<p>No transaction details are available for this order.</p>
		{/if}
	</div>
{/snippet}

{#snippet cogsFeedback(line: EbayReportLine)}
	<div class="cogs-feedback screen-only" aria-live="polite">
		{#if savingCogs[line.itemId]}
			<span>Saving; report uses last confirmed cost.</span>
		{:else if cogsErrors[line.itemId]}
			<span class="error">{cogsErrors[line.itemId]}</span>
			<button type="button" onclick={() => saveCogs(line.itemId)}>Retry save</button>
		{/if}
	</div>
	<span class="print-only">{line.cogs === null ? 'Unknown' : formatMoney(line.cogs)}</span>
{/snippet}

<svelte:head>
	<title>{data.title} | eBay sales report</title>
</svelte:head>

<header class="report-header">
	<div>
		<h2 class="mb-0">eBay sales report</h2>
		<p class="subtitle">{data.title}</p>
		<p class="subtitle timezone-note">Dates shown in {data.timeZone}.</p>
	</div>

	<div class="controls">
		<select
			aria-label="Report period"
			value={data.period}
			onchange={(e) =>
				// eslint-disable-next-line svelte/no-navigation-without-resolve -- The literal route is resolved before adding the query.
				goto(`${resolve('/auth/reports')}?period=${encodeURIComponent(e.currentTarget.value)}`, {
					keepFocus: true,
					noScroll: true
				})}
		>
			{#each REPORT_PERIODS as period (period.value)}
				<option value={period.value}>{period.label}</option>
			{/each}
		</select>

		<form
			method="POST"
			action="?/refresh"
			use:enhance={() => {
				refreshing = true;
				return async ({ update }) => {
					await update();
					refreshing = false;
				};
			}}
		>
			<input type="hidden" name="period" value={data.period} />
			<button type="submit" disabled={refreshing}>
				{refreshing ? 'Refreshing...' : 'Refresh data'}
			</button>
		</form>

		<button type="button" onclick={() => window.print()}>Print</button>
		<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- The literal route is resolved before adding the query. -->
		<a href={`${resolve('/auth/reports/pdf')}?period=${encodeURIComponent(data.period)}`} data-sveltekit-reload download>Download PDF</a>
	</div>
</header>

<div class="status" aria-live="polite">
	{#if data.lastRefreshed}
		<p>Last refreshed {new Date(data.lastRefreshed).toLocaleString()}.</p>
	{:else}
		<p>Not refreshed yet. Click Refresh data to import from eBay.</p>
	{/if}
	<p>Profit and totals use last confirmed purchase costs. Edits are submitted when you leave the field.</p>

	{#if form?.message}
		<p class="error">{form.message}</p>
	{:else if form?.success}
		<p class="success">Imported {form.synced} sale(s).</p>
	{/if}

	{#if salesTotals.missingCogsCount > 0}
		<p class="warning">
			{salesTotals.missingCogsCount} sales-section item(s) have a missing or zero purchase price (COGS) and are
			highlighted in red.
		</p>
	{/if}
</div>

{#if lines.length === 0}
	<p class="empty">No sales found for this period. Click Refresh data to import from eBay.</p>
{:else}
	<div class="controls table-sort">
		<label for="sort-order">Sort by sale date</label>
		<select id="sort-order" bind:value={sortOrder}>
			<option value="oldest">Date: oldest first</option>
			<option value="latest">Date: latest first</option>
		</select>
	</div>

	<section aria-labelledby="sales-heading">
		{#if salesLines.length === 0}
			<p class="empty">No sales found for this period.</p>
		{:else}
			<div class="table-wrap">
				<table>
					<thead>
						<tr>
							<th scope="col">Date of sale</th>
							<th scope="col">Item</th>
							<th class="num" scope="col">Sales</th>
							<th class="num" scope="col">COGS</th>
							<th class="num" scope="col">eBay fees</th>
							<th class="num" scope="col">Shipping</th>
							<th class="num" scope="col">Profit</th>
						</tr>
					</thead>
					<tbody>
						{#each sortedSales as line (line.itemId + line.soldTime.toISOString())}
								<tr class:missing={line.missingCogs}>
									<td>{formatSaleDate(line.soldTime, data.timeZone)}</td>
									<td>{line.title}</td>
									<td class="num">{formatMoney(line.sales)}</td>
									<td
										class="num cogs-cell"
										onfocusout={() => saveCogs(line.itemId)}
										onkeydown={(e) => {
											if (e.key === 'Enter') e.currentTarget.querySelector('input')?.blur();
										}}
									>
										<label class="sr-only" for={`sale-cogs-${line.itemId}-${line.soldTime.getTime()}`}>
											COGS for {line.title}
										</label>
										<CurrencyInput
											bind:value={cogsByItem[line.itemId]}
											id={`sale-cogs-${line.itemId}-${line.soldTime.getTime()}`}
											disabled={savingCogs[line.itemId]}
											currency="USD"
											locale="en-US"
											isNegativeAllowed={false}
											inputClasses={{
												unformatted: 'auth-field',
												formatted: 'auth-field',
												formattedPositive: 'auth-field',
												formattedNegative: 'auth-field'
											}}
										/>
										{@render cogsFeedback(line)}
									</td>
									<td class="num">{formatMoney(line.fees)}</td>
									<td class="num">{formatMoney(line.shipping)}</td>
									<td class="num">{formatMoney(getEbayReportProfit(line))}</td>
								</tr>
						{/each}
					</tbody>
					<tfoot>
						<tr>
							<th scope="row">Sales totals</th>
							<th>{salesTotals.count} item(s)</th>
							<th class="num">{formatMoney(salesTotals.sales)}</th>
							<th class="num">{formatMoney(salesTotals.cogs)}</th>
							<th class="num">{formatMoney(salesTotals.fees)}</th>
							<th class="num">{formatMoney(salesTotals.shipping)}</th>
							<th class="num">{formatMoney(salesProfit.profit)}</th>
						</tr>
					</tfoot>
				</table>
			</div>
		{/if}

		<p class="profit-subtotal">
			<strong>Sales-section profit:</strong>
			{formatMoney(salesProfit.profit)}
		</p>
	</section>

	<section class="refund-section" aria-labelledby="refund-heading">
		<h3 id="refund-heading">Refunded orders</h3>
		<p class="section-note">
			These returned/refunded orders are separate from sales totals. Purchase cost is shown as a reference only and
			is not deducted from refunded-order profit.
		</p>

		{#if refundedLines.length === 0}
			<p class="empty">No orders with a recorded refund for this period.</p>
		{:else}
			<div class="table-wrap">
				<table>
					<caption>Orders with a recorded refund, sorted by original sale date</caption>
					<thead>
						<tr>
							<th scope="col">Original sale date</th>
							<th scope="col">Item</th>
							<th class="num" scope="col">Original sale</th>
							<th class="num" scope="col">Refund</th>
							<th class="num" scope="col">Purchase cost reference</th>
							<th class="num" scope="col">Profit</th>
							<th scope="col">Ledger transactions</th>
						</tr>
					</thead>
					<tbody>
						{#each sortedRefunded as line (line.itemId + line.soldTime.toISOString())}
								{@const profit = getEbayReportProfit(line)}
								<tr>
									<td>{formatSaleDate(line.soldTime, data.timeZone)}</td>
									<td>{line.title}</td>
									<td class="num">{formatMoney(line.sales)}</td>
									<td class="num">{line.refundAmount === null ? 'Unknown' : formatMoney(line.refundAmount)}</td>
									<td
										class="num cogs-cell"
										onfocusout={() => saveCogs(line.itemId)}
										onkeydown={(e) => {
											if (e.key === 'Enter') e.currentTarget.querySelector('input')?.blur();
										}}
									>
										<label
											class="sr-only"
											for={`refund-cogs-${line.itemId}-${line.soldTime.getTime()}`}
										>
											Purchase cost reference for {line.title}; not deducted from refunded-order profit
										</label>
										<CurrencyInput
											bind:value={cogsByItem[line.itemId]}
											id={`refund-cogs-${line.itemId}-${line.soldTime.getTime()}`}
											disabled={savingCogs[line.itemId]}
											currency="USD"
											locale="en-US"
											isNegativeAllowed={false}
											inputClasses={{
												unformatted: 'auth-field',
												formatted: 'auth-field',
												formattedPositive: 'auth-field',
												formattedNegative: 'auth-field'
											}}
										/>
										{@render cogsFeedback(line)}
									</td>
									<td class="num">{formatMoney(profit)}</td>
									<td>
										<details class="screen-only">
											<summary>
												View {line.transactions.length} transaction{line.transactions.length === 1 ? '' : 's'}
											</summary>
											{@render ledgerTransactions(line)}
										</details>
										<div class="print-only">{@render ledgerTransactions(line)}</div>
									</td>
								</tr>
						{/each}
					</tbody>
					<tfoot>
						<tr>
							<th scope="row" colspan="5">Refunded-order profit subtotal</th>
							<th class="num">{formatMoney(refundedProfit.profit)}</th>
							<th>For returned orders with recorded refunds</th>
						</tr>
					</tfoot>
				</table>
			</div>
		{/if}
	</section>

	<aside class="combined-summary" aria-labelledby="combined-heading" aria-live="polite">
		<h3 id="combined-heading">Combined profit</h3>
		<p class="combined-amount">{formatMoney(combinedProfit.profit)}</p>
		<p>Includes sales and refunded orders; items without a usable ledger net use the sold-page profit fallback.</p>
	</aside>
{/if}

<style>
	.report-header {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: flex-start;
		gap: 1rem;
	}

	.report-header h2 {
		margin: 0;
		font-size: clamp(1.35rem, 2vw, 1.8rem);
		letter-spacing: 0;
	}

	.subtitle {
		margin: 0;
		opacity: 0.7;
	}

	.timezone-note {
		font-size: 0.85rem;
	}

	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		padding: 0;
		margin: -1px;
		overflow: hidden;
		clip: rect(0, 0, 0, 0);
		white-space: nowrap;
		border: 0;
	}

	.controls {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
	}

	.controls form {
		display: contents;
	}

	.table-sort {
		justify-content: flex-end;
		margin-top: 1rem;
	}

	.controls select {
		border: 1px solid var(--panel-border);
		border-radius: 0.375rem;
		padding: 0.5rem 0.75rem;
		background: var(--panel-strong);
		color: var(--text);
		font: inherit;
		line-height: 1.25;
	}

	.controls :is(button, a) {
		border: 1px solid var(--panel-border);
		border-radius: 0.375rem;
		padding: 0.5rem 0.75rem;
		background: var(--panel-strong);
		color: var(--text);
		font: inherit;
		line-height: 1.25;
		text-decoration: none;
		cursor: pointer;
		transition: background-color 120ms ease, border-color 120ms ease;
	}

	.controls :is(button, a):hover:not(:disabled) {
		border-color: var(--primary-2);
		background: rgba(34, 211, 238, 0.12);
	}

	.controls :is(button, a):focus-visible {
		outline: 2px solid var(--primary-2);
		outline-offset: 2px;
	}

	.controls button:disabled {
		cursor: not-allowed;
		opacity: 0.6;
	}

	:global(html[data-theme='light']) .controls :is(button, a, select) {
		border-color: rgba(100, 116, 139, 0.6);
		background: #ffffff;
		color: #0f172a;
	}

	:global(html[data-theme='light']) .controls :is(button, a):hover:not(:disabled) {
		border-color: #0284c7;
		background: #f0f9ff;
	}

	:global(html[data-theme='light']) .controls :is(button, a):focus-visible {
		outline-color: #0284c7;
	}

	.status p {
		margin: 0.25rem 0;
	}

	.ledger-note,
	.section-note {
		max-width: 80ch;
	}

	.error {
		color: #c62828;
	}

	.success {
		color: #2e7d32;
	}

	.warning {
		color: #b26a00;
	}

	section {
		margin-top: 1.75rem;
	}

	section h3,
	.combined-summary h3 {
		margin: 0 0 0.35rem;
	}

	.section-note {
		margin: 0.25rem 0 0.75rem;
		opacity: 0.8;
	}

	.table-wrap {
		width: 100%;
		overflow-x: auto;
	}

	table {
		width: 100%;
		border-collapse: collapse;
		margin-top: 1rem;
	}

	caption {
		padding: 0.4rem 0.6rem;
		text-align: left;
		font-weight: 600;
	}

	th,
	td {
		padding: 0.4rem 0.6rem;
		border-bottom: 1px solid rgba(128, 128, 128, 0.3);
		text-align: left;
		vertical-align: top;
	}

	tbody tr {
		background: var(--auth-surface);
	}

	tbody tr:nth-child(even) {
		background: var(--auth-surface-hover);
	}

	.num {
		text-align: right;
		white-space: nowrap;
	}

	.cogs-cell :global(input) {
		width: 7rem;
		text-align: right;
	}

	.cogs-feedback {
		max-width: 16rem;
		white-space: normal;
		font-size: 0.8rem;
	}

	.cogs-feedback span {
		display: block;
	}

	.print-only {
		display: none;
	}

	tfoot th {
		border-top: 2px solid rgba(128, 128, 128, 0.5);
	}

	tr.missing td {
		background: rgba(220, 38, 38, 0.15);
		color: rgba(185, 28, 28, 1);
	}

	details {
		min-width: 10rem;
	}

	summary {
		cursor: pointer;
	}

	summary:focus-visible {
		outline: 2px solid var(--primary-2);
		outline-offset: 2px;
	}

	.ledger-content ul {
		margin: 0.5rem 0;
		padding-left: 1rem;
	}

	.ledger-content li {
		display: flex;
		justify-content: space-between;
		gap: 1rem;
		padding: 0.15rem 0;
	}

	.ledger-content p {
		min-width: 14rem;
	}

	.profit-subtotal {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 0.35rem 0.75rem;
		margin-top: 0.75rem;
	}

	.refund-section tfoot th[colspan] {
		text-align: left;
	}

	.combined-summary {
		margin-top: 1.5rem;
		padding: 1rem;
		border: 1px solid var(--panel-border);
		border-radius: 0.5rem;
		background: var(--auth-surface);
	}

	.combined-summary p {
		margin: 0.25rem 0 0;
	}

	.combined-amount {
		font-size: 1.5rem;
		font-weight: 700;
	}

	@media print {
		:global(.nav-shell),
		:global(.sidebar-panel),
		:global(.busy-overlay) {
			display: none !important;
		}

		:global(.grid:has(> .sidebar-panel)) {
			display: block !important;
		}

		:global(main),
		:global(.auth-app),
		:global(.items-container) {
			background: #fff !important;
			color: #000 !important;
		}

		:global(.items-container::before) {
			display: none;
		}

		.report-header .controls,
		.table-sort {
			display: none !important;
		}

		.table-wrap {
			overflow: visible;
		}

		table {
			font-size: 10pt;
			break-inside: auto;
		}

		thead {
			display: table-header-group;
		}

		tr {
			break-inside: avoid;
		}

		/* Avoid the default repeating table-footer behavior across printed pages. */
		tfoot {
			display: table-row-group;
		}

		.screen-only,
		.cogs-cell :global(input) {
			display: none !important;
		}

		.print-only {
			display: block;
		}

		tr.missing td {
			background: rgba(220, 38, 38, 0.08);
		}
	}
</style>
