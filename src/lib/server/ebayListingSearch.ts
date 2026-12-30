import { env } from '$env/dynamic/private';

type Bucket = 'activeListings' | 'endedListings' | 'scheduledListings';
type Amount = { original?: { value?: string | number | null } | null } | null;
type Listing = {
	__typename?: string;
	listingId: string;
	marketplace?: string | null;
	sellerProduct?: {
		title?: string | null;
		description?: string | null;
		images?: { ebayImageUrl?: string | null; order?: number | null }[] | null;
		itemCondition?: { displayName?: string | null } | null;
		categories?: { primaryCategory?: { id: string; name?: string | null } | null } | null;
	} | null;
	listingTerms?: {
		listingFormat?: string | null;
		lifecycleTerms?: { startAt?: string | null; actualEndAt?: string | null; scheduledEndAt?: string | null } | null;
	} | null;
	items?: {
		itemTerms?: {
			availability?: { quantityAvailable?: number | null; quantitySold?: number | null } | null;
			pricingTerms?: { fixedPrice?: Amount; auctionPrice?: { startingBidPrice?: Amount } | null } | null;
		} | null;
	}[] | null;
};

export type ListingSearchItem = {
	ItemID: string;
	Title?: string;
	Description?: string;
	ConditionDisplayName?: string;
	PrimaryCategory?: { CategoryID: string; CategoryName?: string };
	PictureDetails: { GalleryURL?: string; PictureURL: string[] };
	SellingStatus: { CurrentPrice?: number | string };
	ListingDetails: { StartTime?: string; EndTime?: string };
	listingFormat?: string | null;
	quantitySold: number | null;
	relistBlockedReason: string | null;
	Metadata?: unknown;
};

export type ListingCursor = { value: string; index: number; total: number; totalPages: number };
export type ListingSearchPage = { items: ListingSearchItem[]; total: number; totalPages: number; nextCursor: string | null };
type Result = { ok: true; page: ListingSearchPage } | { ok: false; status: number; message: string };
type SearchData = {
	data?: { sellerListingSearch?: Partial<Record<Bucket, {
		__typename?: string;
		listings?: { listingId: string; listing: Listing | null }[] | null;
		pagination?: { totalElements?: number | null; totalPages?: number | null; nextCursor?: string | null } | null;
		errorCode?: string;
		errorMessage?: string;
	}>> };
	errors?: { message?: string; path?: (string | number)[] }[];
};

function summarizeGraphqlErrors(errors: NonNullable<SearchData['errors']>) {
	const summary = new Map<string, { message: string; path: string; count: number }>();
	for (const error of errors) {
		const message = error.message ?? 'Unknown GraphQL error';
		const path = Array.isArray(error.path)
			? error.path.map((part) => typeof part === 'number' ? '[]' :
				typeof part === 'string' && /^[_A-Za-z][_0-9A-Za-z]*$/.test(part) ? part : '[invalid]').join('.')
			: '(not provided)';
		const key = JSON.stringify([message, path]);
		const entry = summary.get(key);
		if (entry) entry.count++;
		else summary.set(key, { message, path, count: 1 });
	}
	return [...summary.values()];
}

function isOptionalActiveConditionError(error: NonNullable<SearchData['errors']>[number]): boolean {
	const path = error.path;
	return Array.isArray(path) && path.length === 8 &&
		path[0] === 'sellerListingSearch' && path[1] === 'activeListings' &&
		path[2] === 'listings' && typeof path[3] === 'number' && Number.isInteger(path[3]) && path[3] >= 0 &&
		path[4] === 'listing' && path[5] === 'sellerProduct' &&
		path[6] === 'itemCondition' && path[7] === 'displayName';
}

const LISTING_FIELDS = `
	listingId
	marketplace
	sellerProduct {
		title description images { ebayImageUrl order }
		itemCondition { displayName } categories { primaryCategory { id name } }
	}
	listingTerms { listingFormat lifecycleTerms { startAt actualEndAt scheduledEndAt } }
	items {
		itemTerms {
			availability { quantityAvailable quantitySold }
			pricingTerms { fixedPrice { original { value } } auctionPrice { startingBidPrice { original { value } } } }
		}
	}`;

function queryFor(bucket: Bucket): string {
	const input = bucket === 'activeListings' ? 'SellerActiveListingSearchInput' :
		bucket === 'scheduledListings' ? 'SellerScheduledListingSearchInput' : 'SellerEndedListingSearchInput';
	return `query ListingSearch($input: ${input}) {
		sellerListingSearch {
			${bucket}(searchInput: $input) {
				__typename
				... on SellerListings {
					listings {
						listingId
						listing {
							__typename
							... on SingleSkuListing { ${LISTING_FIELDS} }
							... on VariationListing { ${LISTING_FIELDS} }
						}
					}
					pagination { totalElements totalPages nextCursor }
				}
				... on SellerListingSearchInvalidInput { errorCode errorMessage }
			}
		}
	}`;
}

// Mirrors the rules enforced by buildCreateListingInput. Data eBay omits is not treated as a failure,
// because the relist itself checks the live listing again before ending it.
function relistBlockedReason(listing: Listing): string | null {
	const reasons: string[] = [];
	const format = listing.listingTerms?.listingFormat;
	if (format && format !== 'FIXED_PRICE') reasons.push('Only fixed price listings can be relisted.');
	if (listing.marketplace && listing.marketplace !== 'EBAY_US') reasons.push('Only eBay US listings can be relisted.');
	if (listing.__typename === 'VariationListing') {
		reasons.push('Listings with variations cannot be relisted.');
	} else {
		const available = listing.items?.map((item) => item.itemTerms?.availability?.quantityAvailable);
		const sold = listing.items?.map((item) => item.itemTerms?.availability?.quantitySold);
		if (sold?.some((value) => typeof value === 'number' && value > 0)) {
			reasons.push('Listings that have already sold cannot be relisted.');
		}
		if (available?.length && available.every((value) => typeof value === 'number')) {
			const total = available.reduce<number>((sum, value) => sum + (value ?? 0), 0);
			if (total !== 1) reasons.push(`Only listings with 1 available item can be relisted (this one has ${total}).`);
		}
	}
	return reasons.length ? reasons.join(' ') : null;
}

function mapListing(listing: Listing): ListingSearchItem {
	const product = listing.sellerProduct;
	const items = listing.items ?? [];
	const prices = items.map((item) => item.itemTerms?.pricingTerms?.fixedPrice?.original?.value)
		.filter((value): value is string | number => value != null && Number.isFinite(Number(value)));
	const auctionPrice = items[0]?.itemTerms?.pricingTerms?.auctionPrice?.startingBidPrice?.original?.value;
	const images = [...(product?.images ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
		.flatMap((image) => image.ebayImageUrl ? [image.ebayImageUrl] : []);
	const sold = items.map((item) => item.itemTerms?.availability?.quantitySold);
	const quantitySold = items.length && sold.every((value) => typeof value === 'number' && Number.isInteger(value) && value >= 0)
		? sold.reduce<number>((sum, value) => sum + (value ?? 0), 0) : null;
	return {
		ItemID: listing.listingId,
		Title: product?.title ?? undefined,
		Description: product?.description ?? undefined,
		ConditionDisplayName: product?.itemCondition?.displayName ?? undefined,
		...(product?.categories?.primaryCategory ? { PrimaryCategory: {
			CategoryID: product.categories.primaryCategory.id,
			CategoryName: product.categories.primaryCategory.name ?? undefined
		} } : {}),
		PictureDetails: { GalleryURL: images[0], PictureURL: images },
		SellingStatus: { CurrentPrice: prices.length ? Math.min(...prices.map(Number)) : auctionPrice ?? undefined },
		ListingDetails: {
			StartTime: listing.listingTerms?.lifecycleTerms?.startAt ?? undefined,
			EndTime: listing.listingTerms?.lifecycleTerms?.actualEndAt ?? listing.listingTerms?.lifecycleTerms?.scheduledEndAt ?? undefined
		},
		listingFormat: listing.listingTerms?.listingFormat,
		quantitySold,
		relistBlockedReason: relistBlockedReason(listing)
	};
}

export async function fetchListingSearchPage(
	locals: App.Locals, bucket: Bucket, pageSize: number, cursor?: ListingCursor
): Promise<Result> {
	if (!locals.ebayAccessToken) return { ok: false, status: 401, message: 'eBay authorization is required' };
	if ((env.EBAY_API_ENDPOINT ?? '').includes('sandbox') && !env.EBAY_GRAPHQL_ENDPOINT) {
		return { ok: false, status: 500, message: 'Configure EBAY_GRAPHQL_ENDPOINT for eBay Sandbox' };
	}
	const input = {
		pagination: cursor ? { pageCursor: cursor.value, pageIndex: cursor.index } : { maxPageSize: pageSize },
		sort: { field: 'START_TIME', sortOrder: 'DESC' }
	};
	try {
		const response = await fetch(env.EBAY_GRAPHQL_ENDPOINT || 'https://graphqlapi.ebay.com/graphql', {
			method: 'POST',
			headers: { Authorization: `Bearer ${locals.ebayAccessToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ query: queryFor(bucket), variables: { input } })
		});
		if (!response.ok) {
			console.error('eBay listing search failed:', response.status);
			return { ok: false, status: response.status, message: `eBay listing search failed (HTTP ${response.status})` };
		}
		const result: SearchData = await response.json();
		if (result.errors?.length) {
			const errors = summarizeGraphqlErrors(result.errors);
			if (bucket !== 'activeListings' || !result.errors.every(isOptionalActiveConditionError)) {
				console.error('eBay listing search GraphQL errors:', errors);
				return { ok: false, status: 502, message: 'eBay listing search returned GraphQL errors' };
			}
			console.warn('eBay listing search returned unavailable active listing conditions:', errors);
		}
		const data = result.data?.sellerListingSearch?.[bucket];
		if (!data || data.__typename !== 'SellerListings' || (data.listings != null && !Array.isArray(data.listings))) {
			console.error('eBay listing search returned an invalid result:', data?.errorCode, data?.errorMessage);
			return { ok: false, status: 502, message: 'eBay listing search returned an invalid result' };
		}
		const listings = data.listings ?? [];
		const total = data.pagination?.totalElements ?? cursor?.total ?? (listings.length === 0 && !data.pagination ? 0 : null);
		const totalPages = data.pagination?.totalPages ?? cursor?.totalPages ?? (total === 0 ? 0 : null);
		if (total == null || !Number.isInteger(total) || total < 0 ||
			totalPages == null || !Number.isInteger(totalPages) || totalPages < 0 ||
			(cursor != null && (total !== cursor.total || totalPages !== cursor.totalPages)) ||
			(total > 0 && listings.length === 0) || (total === 0 && listings.length > 0) ||
			listings.some((entry) => !entry.listing || !entry.listingId || entry.listing.listingId !== entry.listingId)) {
			console.error('eBay listing search returned incomplete listings or pagination');
			return { ok: false, status: 502, message: 'eBay listing search returned incomplete data' };
		}
		return { ok: true, page: {
			items: listings.map((entry) => mapListing(entry.listing!)),
			total, totalPages, nextCursor: data.pagination?.nextCursor ?? null
		} };
	} catch (error) {
		console.error('eBay listing search request failed:', error);
		return { ok: false, status: 502, message: 'Could not retrieve eBay listings' };
	}
}
