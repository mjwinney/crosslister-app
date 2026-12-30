<script lang="ts">
	import { beforeNavigate, goto, invalidateAll } from '$app/navigation';
	import { deserialize } from '$app/forms';
	import { resolve } from '$app/paths';
	import { authClient } from '$lib/auth-client';
	import { getContext, onDestroy, onMount, tick } from 'svelte';
	import CurrencyInput from '@canutin/svelte-currency-input';
	import Dropdown from '$lib/components/Dropdown.svelte';
	import CrosslistMenu from '$lib/components/CrosslistMenu.svelte';
	import type { MetaDataModel } from '$lib/server/DatabaseUtils.js';
	import Pagination from '$lib/components/Pagination.svelte';
	import RelistBadge from '$lib/components/RelistBadge.svelte';
	import SearchBar from '$lib/components/SearchBar.svelte';
	import { page } from '$app/state';
	import DatePicker from '$lib/components/DatePicker.svelte';
	import { poshmarkTabOpen, poshmarkTabLoggedInUid } from '$lib/stores/poshmark';
	import { formatInventorySyncTime } from '$lib/timezones';
	import {
		DEFAULT_DISCOUNT_PERCENT,
		DEFAULT_MAX_DISCOUNT_PERCENT,
		MAX_DISCOUNT_PERCENT,
		getRelistDiscountFieldErrors,
		type RelistDiscountFieldErrors
	} from '$lib/relistDiscount';
	import type { PageData } from './$types';

	// show overlay while a client-side navigation / load is in progress
	let isLoading = $state(false);
	let relistClock = $state(Date.now());
	const routeReady = getContext<() => void>('auth-route-ready');
	let poshMarkTabLoggedIn = $derived($poshmarkTabOpen && $poshmarkTabLoggedInUid !== "");
	let initialized = false;
	let searchResults = $state<any>(null);
	let searchQuery = $state<string>('');

	type SnapshotPageData = Omit<PageData, 'post'> & {
		post: PageData['post'] & {
			hasSnapshot: boolean;
			syncedAt: string | null;
			syncInProgress: boolean;
		};
	};
	type SyncResponse = {
		status: 'in_progress' | 'complete' | 'busy';
		page: number;
		totalPages: number | null;
		syncedAt: string | null;
	};

	let { data }: { data: SnapshotPageData } = $props();

	let syncing = $state(false);
	let syncError = $state('');
	let syncPage = $state(0);
	let syncTotalPages = $state<number | null>(null);
	let syncBusy = $state(false);
	let completedSyncedAt = $state<string | null>(null);
	let lastSyncedAt = $derived(completedSyncedAt ?? data.post.syncedAt);
	let syncController: AbortController | undefined;
	let destroyed = false;

	let normalizedItems = $derived(data.post?.normalizedItems ?? []);
	let totalItems = $derived(data.post?.totalItems ?? 0);
	let totalNumberOfPages = $derived(Math.max(1, Math.ceil((data.post?.totalItems ?? 0) / 20)));
	let sortOrder = $derived(data.post.sortOrder);
	// console.log('normalizedItems:', JSON.stringify(normalizedItems));
	// console.log('Page props data:', JSON.stringify(data));
	let editableItems = $state<any[]>([]); // Local writable copy for editing
	$effect(() => {
		editableItems = normalizedItems; // keep in sync when derived changes
	});

	onMount(() => {
		routeReady();
		if (initialized) return;
		initialized = true;

		const session = authClient.getSession();
		session.then((sess) => {
			if (!sess || !sess?.data) {
				goto(resolve('/'));
			}
		});

		relistClockInterval = setInterval(() => {
			relistClock = Date.now();
		}, 60_000);

		if (!data.post.hasSnapshot || data.post.syncInProgress) {
			void syncInventory();
		}
	});

	let relistClockInterval: ReturnType<typeof setInterval> | undefined;

	function waitForSyncRetry(signal: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			if (signal.aborted) {
				resolve();
				return;
			}
			const finish = () => {
				clearTimeout(timer);
				signal.removeEventListener('abort', finish);
				resolve();
			};
			const timer = setTimeout(finish, 2000);
			signal.addEventListener('abort', finish, { once: true });
		});
	}

	async function syncInventory() {
		if (syncing || destroyed) return;
		syncing = true;
		syncError = '';
		syncPage = 0;
		syncTotalPages = null;
		syncBusy = false;
		const controller = new AbortController();
		syncController = controller;
		let action: 'start' | 'continue' = 'start';

		try {
			while (!controller.signal.aborted) {
				const response = await fetch('/auth/active-items/sync', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ action }),
					signal: controller.signal
				});
				const result: unknown = await response.json().catch(() => null);
				if (controller.signal.aborted) return;
				if (!response.ok) {
					const message = result && typeof result === 'object' && 'message' in result
						&& typeof result.message === 'string' && result.message.trim()
						? result.message
						: `Inventory sync failed (HTTP ${response.status}).`;
					throw new Error(message);
				}
				if (!result || typeof result !== 'object' || !('status' in result)
					|| !['in_progress', 'complete', 'busy'].includes(String(result.status))
					|| !('page' in result) || typeof result.page !== 'number'
					|| !('totalPages' in result) || (result.totalPages !== null && typeof result.totalPages !== 'number')
					|| !('syncedAt' in result) || (result.syncedAt !== null && typeof result.syncedAt !== 'string')) {
					throw new Error('The inventory sync returned an invalid response.');
				}
				const progress = result as SyncResponse;
				syncPage = progress.page;
				syncTotalPages = progress.totalPages;
				syncBusy = progress.status === 'busy';

				if (progress.status === 'complete') {
					completedSyncedAt = progress.syncedAt;
					const target = new URL(page.url);
					target.searchParams.set('page', '1');
					if (target.href === page.url.href) {
						await invalidateAll();
					} else {
						await goto(
							`${resolve('/auth/active-items')}${target.search}${target.hash}`,
							{ replaceState: true, invalidateAll: true }
						);
					}
					if (!controller.signal.aborted) completedSyncedAt = null;
					return;
				}
				action = 'continue';
				if (progress.status === 'busy') {
					await waitForSyncRetry(controller.signal);
				}
			}
		} catch (error) {
			if (!controller.signal.aborted) {
				syncError = error instanceof Error && error.message.trim()
					? error.message
					: 'Inventory sync failed unexpectedly.';
			}
		} finally {
			if (!controller.signal.aborted) {
				syncing = false;
				syncController = undefined;
			}
		}
	}

	function relistDaysRemaining(relistAt: unknown, currentTime: number): number {
		const relistTimestamp = relistAt instanceof Date
			? relistAt.getTime()
			: typeof relistAt === 'string'
				? Date.parse(relistAt)
				: NaN;

		if (!Number.isFinite(relistTimestamp)) return 30;

		const daysRemaining = Math.ceil((relistTimestamp - currentTime) / (24 * 60 * 60 * 1000));
		return Math.min(30, Math.max(1, daysRemaining));
	}

	// action handlers
	async function crosslistTo(market: string, item: any) {
		console.log('Crosslist request:', market, item);

		if (market === 'poshmark') {
			await sendPoshmarkCreateItemsRequest(item);
		}
	}

	async function sendPoshmarkCreateItemsRequest(item: any) {
        console.log("sendPoshmarkCreateItemsRequest called with:", JSON.stringify(item));

		const marketplaceItemId = item.itemId ?? item.ItemID ?? item.sourceItem?.ItemID ?? '';
		const formData = new FormData();
		formData.append('itemId', String(marketplaceItemId));

		const res = await fetch('/auth/active-items/get-ebay-item-details', {
			method: 'POST',
			body: formData
		});

		const ebayData = await res.json();

		if (!res.ok) {
			console.error('Failed to send sold items to server', JSON.stringify(ebayData));
			return {
				status: 'error',
				message: ebayData
			};
		}

		console.log('Received data from server', JSON.stringify(ebayData));

        window.postMessage({
			type: "CREATE_POSHMARK_LISTING",
			ebayId: marketplaceItemId,
			title: ebayData.itemDetails.title,
			description: ebayData.itemDetails.description,
			imageUrls: ebayData.itemDetails.pictureURL,
			condition: ebayData.itemDetails.condition,
			category: ebayData.itemDetails.category,
			price: ebayData.itemDetails.price
		}, "*");
    }

	function formatCurrency(amountStr: string): string {
		const amount = parseFloat(amountStr);
		if (isNaN(amount)) {
			throw new Error("Invalid number input");
		}
		return amount.toFixed(2);
	}

	async function postMetaData(itemID: string, metaData: MetaDataModel) {
		// console.log('postMetaData called:', itemID, metaData);

		// The server takes the user from the session, so only the item and its metadata are sent.
		const formData = new FormData();
		formData.append('itemId', itemID);
		formData.append('metaData', JSON.stringify(metaData));

		const response = await fetch('/auth/active-items?/updateItem', {
			method: 'POST',
			body: formData
		});
		const result = deserialize(await response.text());
		if (!response.ok || result.type !== 'success' || result.data?.success !== true) {
			throw new Error(result.type === 'failure' && typeof result.data?.message === 'string'
				? result.data.message
				: 'Failed to save item settings');
		}
		const relistAt = (result.data.relist as { at?: unknown } | undefined)?.at;
		if (relistAt !== null && !(relistAt instanceof Date) && typeof relistAt !== 'string') {
			throw new Error('Failed to save item settings');
		}
		return relistAt;
	}

	let relistSaving = $state<Record<string, boolean>>({});
	let relistErrors = $state<Record<string, string>>({});

	function isRelistBlocked(item: any): boolean {
		return !!item.relistBlockedReason && !item.metadata?.relist?.enabled;
	}

	async function handleRelistToggle(item: any, checked: boolean, checkbox: HTMLInputElement) {
		const itemId = String(item.itemId);
		checkbox.checked = !!item.metadata?.relist?.enabled;
		relistSaving[itemId] = true;
		delete relistErrors[itemId];
		try {
			const updatedMetaData: MetaDataModel = {
				...item.metadata,
				relist: {
					...item.metadata?.relist,
					enabled: checked,
					...(!checked ? { at: null } : {}),
					...(checked ? {} : {
						discount: {
							...item.metadata?.relist?.discount,
							enabled: false,
							basePrice: null,
							lastPrice: null
						}
					})
				}
			};
			updatedMetaData.relist!.at = await postMetaData(itemId, updatedMetaData);
			item.metadata = updatedMetaData;
		} catch (error) {
			console.error('Failed to save relist setting:', error);
			relistErrors[itemId] = error instanceof Error ? error.message : 'Failed to save item settings';
		} finally {
			delete relistSaving[itemId];
		}
	}

	// Text drafts per item so the user can clear/retype a field before it is validated.
	let discountDrafts = $state<Record<string, { percent?: string; max?: string }>>({});
	let discountErrors = $state<Record<string, RelistDiscountFieldErrors>>({});

	function discountPercentText(item: any): string {
		return discountDrafts[item.itemId]?.percent ?? String(item.metadata?.relist?.discount?.percent ?? DEFAULT_DISCOUNT_PERCENT);
	}

	function discountMaxText(item: any): string {
		return discountDrafts[item.itemId]?.max ?? String(item.metadata?.relist?.discount?.maxPercent ?? DEFAULT_MAX_DISCOUNT_PERCENT);
	}

	function handleDiscountInput(item: any, field: 'percent' | 'max', event: Event & { currentTarget: HTMLInputElement }) {
		const digits = event.currentTarget.value.replace(/\D/g, '').slice(0, 2);
		event.currentTarget.value = digits;
		discountDrafts[item.itemId] = { ...discountDrafts[item.itemId], [field]: digits };
		if (discountErrors[item.itemId]) {
			discountErrors[item.itemId] = { ...discountErrors[item.itemId], [field]: undefined };
		}
	}

	function validateDiscountDrafts(item: any): RelistDiscountFieldErrors {
		const percentText = discountPercentText(item);
		const maxText = discountMaxText(item);
		return getRelistDiscountFieldErrors(percentText === '' ? NaN : Number(percentText), maxText === '' ? NaN : Number(maxText));
	}

	// Only the blurred field and fields the user has already edited get an error, so untouched defaults stay quiet.
	function handleDiscountBlur(item: any, field: 'percent' | 'max') {
		const result = validateDiscountDrafts(item);
		const edited = discountDrafts[item.itemId] ?? {};
		discountErrors[item.itemId] = {
			percent: field === 'percent' || edited.percent !== undefined ? result.percent : undefined,
			max: field === 'max' || edited.max !== undefined ? result.max : undefined
		};
	}

	async function handleDiscountToggle(item: any, checked: boolean, checkbox: HTMLInputElement) {
		const itemId = String(item.itemId);
		checkbox.checked = !!item.metadata?.relist?.discount?.enabled;
		const percentText = discountPercentText(item);
		const maxText = discountMaxText(item);
		const percent = percentText === '' ? NaN : Number(percentText);
		const max = maxText === '' ? NaN : Number(maxText);

		if (checked) {
			const result = validateDiscountDrafts(item);
			if (result.percent || result.max) {
				discountErrors[itemId] = result;
				checkbox.checked = false;
				return;
			}
		}
		delete discountErrors[itemId];

		relistSaving[itemId] = true;
		delete relistErrors[itemId];
		try {
			const updatedMetaData: MetaDataModel = {
				...item.metadata,
				relist: {
					...item.metadata?.relist,
					...(checked ? { enabled: true } : {}),
					discount: {
						...item.metadata?.relist?.discount,
						enabled: checked,
						percent: checked ? percent : item.metadata?.relist?.discount?.percent,
						maxPercent: checked ? max : item.metadata?.relist?.discount?.maxPercent,
						// A fresh enable recaptures the price anchors at the next relist.
						...(checked ? { basePrice: null, lastPrice: null } : {})
					}
				}
			};
			updatedMetaData.relist!.at = await postMetaData(itemId, updatedMetaData);
			item.metadata = updatedMetaData;
		} catch (error) {
			console.error('Failed to save relist discount setting:', error);
			relistErrors[itemId] = error instanceof Error ? error.message : 'Failed to save item settings';
		} finally {
			delete relistSaving[itemId];
		}
	}

	function handleOnblur(itemID: string, metaData: MetaDataModel) {
		// console.log('Blur event received:', itemID, metaData);
		postMetaData(itemID, metaData).catch((error) => console.error('Failed to save item metadata:', error));
	}

	// function openPoshmarkTab() {
	// 	window.postMessage({ type: "OPEN_POSHMARK_TAB" }, "*");
	// }

	beforeNavigate(() => {
		// clearInterval(interval);
	});

	onDestroy(() => {
		destroyed = true;
		syncController?.abort();
		if (relistClockInterval) clearInterval(relistClockInterval);
		initialized = false;
	});

	async function handleTestRelistWithPriceChange(itemID: string) {
		console.log('handleTestRelistWithPriceChange called with itemID:', itemID);
		// We need to call the relistEbayItemsWithPriceChange function from the server-side utility
		try {
			const formData = new FormData();
			formData.append('itemId', itemID);

			const response = await fetch('/auth/active-items?/relistEbayItemsWithPriceChange', {
				method: 'POST',
				body: formData
			});

			const result = await response.json();
			console.log('handleTestRelistWithPriceChange result:', result);
		} catch (error) {
			console.error('Error testing relist with price change:', error);
		}
	}

	function activeItemsQuery(pageNumber: number, sort: 'newest' | 'oldest', search: string | null) {
		const params = new URLSearchParams();
		if (search) params.set('search', search);
		params.set('page', String(pageNumber));
		params.set('sort', sort);
		return params.toString();
	}

	async function navigateActiveItems(query: string, replaceState = true) {
		const target = new URL(`${resolve('/auth/active-items')}?${query}`, page.url);
		if (target.href === page.url.href) {
			await invalidateAll();
		} else {
			await goto(`${resolve('/auth/active-items')}?${query}`, { replaceState });
		}
	}

	async function handleSortChange(event: Event & { currentTarget: HTMLSelectElement }) {
		const select = event.currentTarget;
		const sort = select.value === 'oldest' ? 'oldest' : 'newest';
		isLoading = true;
		try {
			await navigateActiveItems(activeItemsQuery(1, sort, page.url.searchParams.get('search')), false);
		} catch (error) {
			select.value = sortOrder;
			console.error('Error changing sort order:', error);
		} finally {
			isLoading = false;
		}
	}

	async function handleSearch(query: string) {
		console.log('handleSearch called with query:', query);
		searchQuery = query;
		isLoading = true;

		try {
			await navigateActiveItems(activeItemsQuery(1, sortOrder, query));
			await tick();
			const container = document.querySelector('.items-container') as HTMLElement | null;

			if (container) {
				container.scrollTo({ top: 0, behavior: 'smooth' });
			} else if (typeof window !== 'undefined') {
				window.scrollTo({ top: 0, behavior: 'smooth' });
			}

			isLoading = false;
		} catch (error) {
			console.error('Error performing search:', error);
		} finally {
			isLoading = false;
		}
	}

	async function handleClearSearch() {
		console.log('handleClearSearch called');
		searchQuery = '';
		isLoading = true;

		try {
			await navigateActiveItems(activeItemsQuery(1, sortOrder, null));
			await tick();
			const container = document.querySelector('.items-container') as HTMLElement | null;

			if (container) {
				container.scrollTo({ top: 0, behavior: 'smooth' });
			} else if (typeof window !== 'undefined') {
				window.scrollTo({ top: 0, behavior: 'smooth' });
			}

			isLoading = false;
		} catch (error) {
			console.error('Error clearing search:', error);
			isLoading = false;
		}
	}

    async function handlePageChange(newPage: number) {

		isLoading = true;

		try {
			const searchParam = page.url.searchParams.get('search');
			await navigateActiveItems(activeItemsQuery(newPage, sortOrder, searchParam));
			await tick();
			const container = document.querySelector('.items-container') as HTMLElement | null;

			if (container) {
				container.scrollTo({ top: 0, behavior: 'smooth' });
			} else if (typeof window !== 'undefined') {
				window.scrollTo({ top: 0, behavior: 'smooth' });
			}
		} catch (error) {
			console.error('Error changing page:', error);
		} finally {
			isLoading = false;
		}
    }

    // Figure out pagination
    let currentPage = $derived(parseInt(page.url.searchParams.get('page') || '1', 10));

    let marketplaces = $derived([
        {
            id: 'poshmark',
            name: 'Poshmark',
            enabled: $poshmarkTabOpen && poshMarkTabLoggedIn,
            warning: !poshMarkTabLoggedIn || !$poshmarkTabOpen,
            warningText: !$poshmarkTabOpen ? 'Open Poshmark tab first' : 'Please login to Poshmark'
        },
        { id: 'etsy', name: 'Etsy', enabled: false },
        { id: 'mercari', name: 'Mercari', enabled: false },
        { id: 'depop', name: 'Depop', enabled: false },
    ]);

</script>

<!-- full-screen busy overlay shown during client-side navigation to active-items -->
{#if isLoading}
    <div class="busy-overlay" aria-hidden={!isLoading}>
        <div class="text-center">
			<div class="auth-spinner" role="status">
				<span class="sr-only">Loading...</span>
            </div>
			<div class="mt-2 overlay-label">Loading…</div>
        </div>
    </div>
{/if}

 <div class="items-container">
	<div class="items-header mb-3 gap-3">
		<div class="heading-row">
			<h2 class="mb-0">Active Items ({totalItems})</h2>
			<div class="sync-controls">
				<div class="auth-muted sync-time">
					{#if lastSyncedAt}
						Last synced: <time datetime={lastSyncedAt}>{formatInventorySyncTime(lastSyncedAt, data.userTimezone)}</time>
					{:else}
						Not synced yet
					{/if}
				</div>
				<button type="button" class="sync-button" onclick={syncInventory} disabled={syncing}>
					{syncing ? 'Refreshing inventory…' : 'Refresh inventory'}
				</button>
			</div>
		</div>
		<SearchBar placeholder="Search items..." onSearch={handleSearch} onClear={handleClearSearch} />
		{#if editableItems.length !== 0}
			<Pagination page={currentPage} totalPages={totalNumberOfPages} onPageChange={handlePageChange} />
		{/if}
		<div class="sort-control">
			<label for="active-items-sort">Order by</label>
			<select id="active-items-sort" value={sortOrder} onchange={handleSortChange}>
				<option value="newest">Listed date: newest</option>
				<option value="oldest">Listed date: oldest</option>
			</select>
		</div>
		{#if editableItems.length !== 0}
			<div class="auth-muted">
				Showing {currentPage} of {totalNumberOfPages} pages
			</div>
		{/if}
	</div>
	{#if syncing}
		<div class="sync-status" role="status" aria-live="polite">
			{#if syncBusy}
				Another inventory sync is working. Retrying shortly…
			{:else if syncPage > 0}
				Syncing inventory: page {syncPage}{syncTotalPages !== null ? ` of ${syncTotalPages}` : ''}…
			{:else}
				Starting inventory sync…
			{/if}
			{#if data.post.hasSnapshot} Your existing inventory remains available. {/if}
		</div>
	{/if}
	{#if syncError}
		<div class="sync-error" role="alert">
			<p>Inventory sync failed: {syncError}</p>
			<button type="button" class="sync-button" onclick={syncInventory}>Retry sync</button>
		</div>
	{/if}
	{#if editableItems.length === 0}
		<div class="empty-state">
			{#if !data.post.hasSnapshot}
				<p class="auth-muted">
					{syncing ? 'Your inventory will appear here when the first sync completes.' : 'No inventory snapshot yet. Start or retry the sync to load your items.'}
				</p>
			{:else}
				<p class="auth-muted">No items found</p>
			{/if}
		</div>
	{:else}
		<div class="items-list">
			{#each editableItems as item (item.itemId)}
				<div class="item-row flex items-start border-b p-2">
					<div class="col-image mr-3 flex items-center justify-center p-3">
<!-- <input type="button" onclick={() => handleTestRelistWithPriceChange(item.itemId)} value="Relist" /> -->
						<img
							src={item.imageUrl}
							class="border item-image"
							alt={item.title}
						/>
					</div>

					<div class="col-info mr-3">
						<p class="item-title text-base m-0">{item.title}</p>
						<p class="auth-muted text-sm m-0">Item ID: {item.itemId}</p>
						<p class="auth-positive text-sm m-0 price-line">
							${formatCurrency(item.price)}
							<RelistBadge
								enabled={!!item.metadata?.relist?.enabled}
								daysRemaining={relistDaysRemaining(item.metadata?.relist?.at, relistClock)}
								lastRelistResult={item.metadata?.relist?.lastResult}
							/>
							{#if item.metadata?.relist?.discount?.enabled}
								<img src="/relist-discount-30.svg" class="relist-badge" alt="Relists with discount every 30 days" title="Relists with discount every 30 days" />
							{/if}
						</p>
					</div>

					<div class="col-right flex-col ml-auto">
						<div class="row-fields">
							<div class="col-field purchase-price-field" onfocusout={() => handleOnblur(item.itemId, item.metadata)}>
								<span class="field-label">Purchase Price</span>
								<CurrencyInput
									bind:value={item.metadata.purchasePrice}
									currency="USD"
									locale="en-US"
									inputClasses={{
										unformatted: "auth-field",
										formatted: "auth-field",
										formattedPositive: "auth-field",
										formattedNegative: "auth-field",
									}}
								/>
							</div>

							<div class="col-field">
								<span class="field-label">Purchase Date</span>
								<DatePicker bind:selectedDate={item.metadata.purchaseDate} on:blur={() => handleOnblur(item.itemId, item.metadata)} />
							</div>

							<div class="col-field">
								<span class="field-label">Purchase Location</span>
								<input type="text" class="auth-field" bind:value={item.metadata.purchaseLocation} onblur={() => handleOnblur(item.itemId, item.metadata)} />
							</div>

							<div class="col-field">
								<span class="field-label">Storage Location</span>
								<input type="text" class="auth-field" bind:value={item.metadata.storageLocation} onblur={() => handleOnblur(item.itemId, item.metadata)} />
							</div>
							<div class="col-actions">
								<Dropdown>
									<li>
										<button class="dropdown-item submenu-trigger" type="button">Prelist</button>
										<ul class="dropdown-menu submenu-content">
											<CrosslistMenu itemId={item.itemId} onCrosslist={crosslistTo} {marketplaces} item={item} />
										</ul>
									</li>
									<li>
										<!-- An existing schedule stays reachable so it can still be turned off. -->
										<button
											class="dropdown-item submenu-trigger"
											class:relist-blocked={isRelistBlocked(item)}
											type="button"
											aria-disabled={isRelistBlocked(item)}
											aria-describedby={item.relistBlockedReason ? `relist-blocked-${item.itemId}` : undefined}
										>
											<span class="relist-label">Relist</span>
											{#if item.relistBlockedReason}
												<span class="relist-warning" role="img" aria-label="Cannot relist">
													&#9888;
													<span id="relist-blocked-{item.itemId}" class="discount-tooltip" role="tooltip">{item.relistBlockedReason}</span>
												</span>
											{/if}
										</button>
										<ul class="dropdown-menu submenu-content relist-submenu">
											<li class="dropdown-item relist-option">
												<label class="flex items-center gap-2 m-0">
													<input
														type="checkbox"
														checked={!!item.metadata?.relist?.enabled}
														disabled={!!relistSaving[item.itemId]}
														onchange={(event) => handleRelistToggle(item, event.currentTarget.checked, event.currentTarget)}
													/>
													<span>Relist every 30 days</span>
												</label>
											</li>
											<li class="dropdown-item relist-option relist-discount">
												<label class="flex items-center gap-2 m-0">
													<input
														type="checkbox"
														checked={!!item.metadata?.relist?.discount?.enabled}
														disabled={!!relistSaving[item.itemId]}
														onchange={(event) => handleDiscountToggle(item, event.currentTarget.checked, event.currentTarget)}
													/>
													<span>Discount on relist</span>
												</label>
												<div class="discount-fields">
													<label class="discount-field">
														<span class="discount-label">
															{@render discountWarning(discountErrors[item.itemId]?.percent)}
															Discount %
														</span>
														<input
															type="text"
															inputmode="numeric"
															maxlength="2"
															class="auth-field"
															aria-label="Discount percent, maximum {MAX_DISCOUNT_PERCENT}"
															value={discountPercentText(item)}
															disabled={!!item.metadata?.relist?.discount?.enabled}
															oninput={(event) => handleDiscountInput(item, 'percent', event)}
															onblur={() => handleDiscountBlur(item, 'percent')}
														/>
													</label>
													<label class="discount-field">
														<span class="discount-label">
															{@render discountWarning(discountErrors[item.itemId]?.max)}
															Maximum %
														</span>
														<input
															type="text"
															inputmode="numeric"
															maxlength="2"
															class="auth-field"
															aria-label="Maximum discount percent, maximum {MAX_DISCOUNT_PERCENT}"
															value={discountMaxText(item)}
															disabled={!!item.metadata?.relist?.discount?.enabled}
															oninput={(event) => handleDiscountInput(item, 'max', event)}
															onblur={() => handleDiscountBlur(item, 'max')}
														/>
													</label>
												</div>
											</li>
												{#if relistErrors[item.itemId]}
													<li class="dropdown-item" role="alert">{relistErrors[item.itemId]}</li>
												{/if}
										</ul>
									</li>

								</Dropdown>
							</div>
						</div>
					</div>
				</div>
			{/each}
		</div>

		<div class="my-3 flex justify-center">
			<Pagination page={currentPage} totalPages={totalNumberOfPages} onPageChange={handlePageChange} />
		</div>
	{/if}
</div>

{#snippet discountWarning(message: string | undefined)}
	<span class="discount-warning" class:visible={!!message} role={message ? 'img' : undefined} aria-label={message} aria-hidden={message ? undefined : 'true'}>
		&#9888;
		{#if message}
			<span class="discount-tooltip" role="tooltip">{message}</span>
		{/if}
	</span>
{/snippet}

<style>
	.items-container {
		position: relative;
		padding: clamp(1rem, 2vw, 2rem);
		scrollbar-width: thin;
	}
	.items-container > * { position: relative; z-index: 1; }
	.items-container > .items-header { flex-wrap: wrap; padding: 0.25rem 0 1rem; }
	.heading-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; width: 100%; }
	.items-container > .items-header .heading-row h2 { width: auto; min-width: 0; overflow-wrap: anywhere; font-size: clamp(1.35rem, 2vw, 1.8rem); letter-spacing: 0; }
	.sync-controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 0.75rem; margin-left: auto; min-width: 0; max-width: 100%; }
	.sync-time { min-width: 0; overflow-wrap: anywhere; text-align: right; }
	.sync-controls .sync-button { flex-shrink: 0; max-width: 100%; overflow-wrap: anywhere; }
	.sync-button {
		min-height: 38px;
		padding: 0.375rem 0.75rem;
		border: 1px solid var(--auth-border, rgba(148, 163, 184, 0.25));
		border-radius: 6px;
		color: var(--auth-text, #edf6ff);
		background: var(--auth-input-bg, #0f172a);
		cursor: pointer;
	}
	.sync-button:disabled { cursor: wait; opacity: 0.65; }
	.sync-button:focus-visible { outline: 2px solid var(--auth-accent-2, #22d3ee); outline-offset: 2px; }
	.sync-status, .sync-error { margin-bottom: 1rem; }
	.sync-error { color: var(--auth-danger, #fca5a5); }
	.sync-error p { margin: 0 0 0.5rem; }
	.sort-control { display: flex; align-items: center; gap: 0.5rem; }
	.sort-control select {
		min-height: 38px;
		padding: 0.375rem 0.75rem;
		border: 1px solid var(--auth-border, rgba(148, 163, 184, 0.25));
		border-radius: 6px;
		color: var(--auth-text, #edf6ff);
		background: var(--auth-input-bg, #0f172a);
	}
	.sort-control select:focus-visible { outline: 2px solid var(--auth-accent-2, #22d3ee); outline-offset: 2px; }

	.item-row {
		gap: 0.75rem;
		flex-wrap: nowrap;
		min-width: 1040px;
		overflow-x: hidden;
		align-items: center;
		border-radius: 10px;
		transition: background-color 180ms ease, box-shadow 180ms ease;
	}
	.item-image { width: 80px; height: 80px; border-radius: 8px; }

	.items-list { display: flex; flex-direction: column; gap: 0.75rem; }
	.col-image { flex: 0 0 80px; }
	.col-info { flex: 0 0 200px; min-width: 150px; }
	.col-info p { font-size: 1rem; margin: 0; }
	.col-info .item-title { font-weight: 700; }
	.price-line { display: flex; align-items: center; gap: 0.4rem; }
	.relist-badge { width: 22px; height: 22px; }
	.col-info .auth-muted { font-size: 0.85rem; }
	.col-info .auth-positive { font-weight: 700; }
	.col-field { flex: 0 0 140px; min-width: 0; }
	.col-right { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; }
	.row-fields { display: flex; gap: 0.75rem; flex-wrap: nowrap; overflow-x: hidden; align-items: flex-start; width: 100%; }
	.row-fields .col-field { display: flex; flex: 1 1 0; flex-direction: column; min-width: 0; }
	.row-fields .purchase-price-field { flex: 0 1 120px; width: 120px; max-width: 120px; }
	.field-label { display: block; height: 2rem; margin-bottom: 0.3rem; font-size: 0.72rem; font-weight: 700; line-height: 1rem; letter-spacing: 0.04em; text-transform: uppercase; }
	.col-field .auth-field,
	.col-field input { width: 100%; box-sizing: border-box; min-height: 38px; font-size: 0.86rem; border-radius: 6px; }
	.row-fields .purchase-price-field :global(.currencyInput),
	.row-fields .purchase-price-field :global(.currencyInput input) { width: 100%; max-width: 100%; min-width: 0; box-sizing: border-box; }

	.col-actions { flex: 0 0 48px; visibility: visible; align-items: flex-start; justify-content: center; position: relative; margin-top: 2.3rem; }
	.item-row:hover .col-actions, .col-actions:focus-within { visibility: visible; }
	.col-actions :global(.dropdown-trigger) { display: inline-flex; width: 35px; height: 35px; align-items: center; justify-content: center; padding: 0; font-size: 1.35rem; line-height: 1; border: 0 !important; border-radius: 7px; box-shadow: none; text-decoration: none !important; }
	.col-actions :global(.dropdown-trigger:hover), .col-actions :global(.dropdown-trigger:focus-visible) { box-shadow: 0 0 0 2px color-mix(in srgb, var(--auth-accent) 20%, transparent); text-decoration: none !important; }
	.relist-submenu { min-width: 210px; padding: 0.5rem 0.75rem; }
	.relist-option { padding: 0.25rem 0; }
	.relist-option label { width: 100%; font-size: 0.9rem; cursor: pointer; }
	.relist-discount { border-top: 1px solid color-mix(in srgb, currentColor 15%, transparent); margin-top: 0.25rem; padding-top: 0.5rem; }
	.discount-fields { display: flex; flex-direction: column; gap: 0.35rem; margin: 0.4rem 0 0 1.6rem; }
	.discount-field { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; cursor: default; }
	.discount-field input { width: 3.5rem; min-height: 30px; text-align: right; }
	.discount-field input:disabled { background: color-mix(in srgb, currentColor 8%, transparent); border-style: dashed; color: color-mix(in srgb, currentColor 55%, transparent); font-weight: 600; cursor: not-allowed; opacity: 0.85; }
	.discount-field:has(input:disabled) .discount-label { opacity: 0.6; }
	.discount-label { display: inline-flex; align-items: center; gap: 0.3rem; }
	/* Always reserves its width so the menu does not resize when an error appears. */
	.discount-warning { position: relative; display: inline-block; width: 1rem; text-align: center; line-height: 1; color: #d97706; visibility: hidden; cursor: help; }
	.discount-warning.visible { visibility: visible; }
	.discount-tooltip { position: absolute; left: 0; bottom: calc(100% + 8px); z-index: 20; display: none; width: max-content; max-width: 14rem; padding: 0.35rem 0.55rem; border-radius: 6px; background: #1f2937; color: #fff; font-size: 0.78rem; line-height: 1.25; box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25); pointer-events: none; }
	.discount-tooltip::after { content: ''; position: absolute; left: 0.35rem; top: 100%; border: 6px solid transparent; border-top-color: #1f2937; }
	.discount-warning:hover .discount-tooltip { display: block; }
	.relist-blocked { cursor: not-allowed !important; }
	.relist-blocked::before { visibility: hidden; }
	.relist-blocked .relist-label { opacity: 0.45; }
	.relist-blocked + .relist-submenu { display: none !important; }
	.relist-warning { position: relative; margin-left: auto; padding-left: 0.5rem; line-height: 1; color: #d97706; cursor: help; }
	.relist-warning .discount-tooltip { white-space: normal; text-align: left; }
	.relist-warning:hover .discount-tooltip, .submenu-trigger:focus-visible .discount-tooltip { display: block; }
	:global(.dropdown-menu.caret-left) .relist-warning .discount-tooltip { left: auto; right: 0; }
	:global(.dropdown-menu.caret-left) .relist-warning .discount-tooltip::after { left: auto; right: 0; }

	@media (max-width: 900px) {
		.items-container { max-height: none; }
		.items-container > .items-header { align-items: flex-start; }
	}
	@media (max-width: 576px) {
		.items-container { padding: 1rem 0.75rem; }
		.items-container > .items-header { gap: 0.75rem; }
	}
</style>
