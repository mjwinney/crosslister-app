import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import {
    getEbayTokensFromDB,
    getDueRelistGroupsByUser,
    updateEbayMetadata
} from '$lib/server/DatabaseUtils';
import { refreshEbayToken, relistEbayItemsWithPriceChange } from '$lib/server/ebayUtils';
import { validateRelistDiscount, DEFAULT_DISCOUNT_PERCENT, DEFAULT_MAX_DISCOUNT_PERCENT } from '$lib/relistDiscount';
import { getRelistAt } from '$lib/relistSchedule';
import type { RequestHandler } from './$types';

export const config = { maxDuration: 60 };

const USER_BATCH_LIMIT = 10;
const ITEMS_PER_USER_LIMIT = 50;
const TIME_BUDGET_MS = 45_000;

function endpointHost(endpoint: string | undefined): string {
    if (!endpoint) return 'not configured';
    try {
        return new URL(endpoint).host;
    } catch {
        return 'invalid URL';
    }
}

// Vercel Cron invokes this endpoint with a bearer secret; one run processes due listings until its time budget is nearly spent.
export const GET: RequestHandler = async ({ request }) => {
    console.log(`relist-due: RequestHandler ENTER`);
    if (!env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${env.CRON_SECRET}`) {
        console.warn(`relist-due: unauthorized request`);
        return json({ message: 'Unauthorized' }, { status: 401 });
    }

    const now = new Date();
    const deadline = Date.now() + TIME_BUDGET_MS;
    console.log(`relist-due: authorized, now=${now.toISOString()} budget=${TIME_BUDGET_MS}ms userBatch=${USER_BATCH_LIMIT} itemsPerUser=${ITEMS_PER_USER_LIMIT}`);

    // Keep aggregate results for the cron response; failed users are deferred to the next cron run, not retried in this one.
    const handledUserIds: string[] = [];
    let processed = 0;
    let succeeded = 0;
    let failed = 0;

    let batchNumber = 0;
    while (Date.now() < deadline) {
        batchNumber++;
        console.log(`relist-due: fetching batch ${batchNumber}, excluding ${handledUserIds.length} handled user(s), ${deadline - Date.now()}ms left`);
        // Fetch due work oldest-first in bounded groups; database failures stop the run, while an empty batch completes it.
        const batch = await getDueRelistGroupsByUser(now, USER_BATCH_LIMIT, ITEMS_PER_USER_LIMIT, handledUserIds);
        if (!batch.ok) {
            console.error(`relist-due: database unavailable, code=${batch.code}`);
            return json({ message: 'Database unavailable' }, { status: 500 });
        }

        if (batch.data.length === 0){
            console.log(`relist-due: no more due items to process`);
            break;
        }

        console.log(`relist-due: batch ${batchNumber} has ${batch.data.length} user(s), ${batch.data.reduce((n, g) => n + g.items.length, 0)} item(s)`);

        for (const { userId, items } of batch.data) {
            handledUserIds.push(userId);
            console.log(`relist-due: user ${userId} has ${items.length} item(s) due`);

            // Reuse the user's token context for all due items in this group.
            const locals = await buildLocals(userId).catch((error) => {
                console.error(`relist-due: buildLocals failed for user ${userId}`, error);
                return null;
            });

            for (const { itemId, metadata } of items) {
                if (Date.now() >= deadline) {
                    console.warn(`relist-due: time budget exhausted, skipping remaining items for user ${userId}`);
                    break;
                }

                console.log(`relist-due: relisting item ${itemId} for user ${userId} (relistAt=${metadata.relist?.at?.toString()}, attempts=${metadata.relist?.attemptCount ?? 0})`);
                let result = 'unknown error';
                let ok = false;
                let requiresManualReview = false;
                let relistStatus: number | null = null;
                // Relisting creates a new eBay item id; metadata must be updated under it.
                let currentItemId = itemId;
                let listedAt: Date | undefined;
                // Price anchors to persist after a successful discounted relist.
                let discountUpdate: { basePrice: number; lastPrice: number } | undefined;

                const discountEnabled = metadata.relist?.discount?.enabled === true;
                const discountPercent = metadata.relist?.discount?.percent ?? DEFAULT_DISCOUNT_PERCENT;
                const discountMaxPercent = metadata.relist?.discount?.maxPercent ?? DEFAULT_MAX_DISCOUNT_PERCENT;

                // Refuse unsafe discount settings, otherwise ask eBay to create the replacement listing.
                if (!locals) {
                    result = 'missing or unrefreshable eBay tokens';
                } else if (discountEnabled && !validateRelistDiscount(discountPercent, discountMaxPercent).valid) {
                    // Skip rather than relist at an unintended price.
                    result = 'invalid relist discount settings';
                } else {
                    try {
                        const response = await relistEbayItemsWithPriceChange(
                            locals,
                            itemId,
                            discountEnabled ? (discountPercent as number) : 0,
                            discountEnabled
                                ? {
                                      maxPercent: discountMaxPercent as number,
                                      basePrice: metadata.relist?.discount?.basePrice ?? null,
                                      lastPrice: metadata.relist?.discount?.lastPrice ?? null
                                  }
                                : undefined
                        );
                        relistStatus = response.status;
                        ok = response.status === 200;
                        requiresManualReview = 'requiresManualReview' in response && response.requiresManualReview === true;
                        if (ok && 'data' in response && response.data?.newItemId) {
                            const { newItemId, idSwapped, newPrice, basePrice, startTime } = response.data;
                            if (startTime && !Number.isNaN(new Date(startTime).getTime())) {
                                listedAt = new Date(startTime);
                            }
                            console.log(`relist-due: item ${itemId} relisted as ${newItemId}, idSwapped=${idSwapped}, newPrice=${newPrice}`);
                            if (discountEnabled && typeof basePrice === 'number' && typeof newPrice === 'number') {
                                discountUpdate = { basePrice, lastPrice: newPrice };
                            }
                            if (idSwapped) {
                                currentItemId = newItemId;
                                result = 'success';
                            } else {
                                // Row still has the old id; update it so relistAt moves forward and the item is not relisted again.
                                result = `relisted as ${newItemId} but DB itemId swap failed`;
                                console.error(`relist-due: item ${itemId} ${result}`);
                            }
                        } else {
                            result = ok ? 'success' : `failed: ${'message' in response ? response.message : response.status}`;
                        }
                    } catch (error) {
                        result = `error: ${error instanceof Error ? error.message : String(error)}`;
                    }
                }

                const attemptTime = new Date();
                for (const token of [locals?.ebayAccessToken, locals?.ebayRefreshToken]) {
                    if (token) result = result.split(token).join('[REDACTED]');
                }
                const attemptCount = ok ? 0 : (metadata.relist?.attemptCount ?? 0) + 1;
                const diagnostics = {
                    itemId,
                    currentItemId,
                    sellerUsername: locals?.ebaySellerUsername ?? null,
                    accessTokenPresent: Boolean(locals?.ebayAccessToken),
                    accessTokenLast4: locals?.ebayAccessToken && locals.ebayAccessToken.length > 4
                        ? locals.ebayAccessToken.slice(-4)
                        : null,
                    tradingApiHost: endpointHost(env.EBAY_TRADING_API_ENDPOINT),
                    graphqlApiHost: endpointHost(env.EBAY_GRAPHQL_ENDPOINT),
                    relistStatus,
                    requiresManualReview,
                    attemptedAt: attemptTime.toISOString(),
                    attemptNumber: (metadata.relist?.attemptCount ?? 0) + 1
                };
                const lastResult = `${result}\nDiagnostics: ${JSON.stringify(diagnostics)}`;
                console.log(`relist-due: item ${itemId} user ${userId} ok=${ok} result=${result}; updating metadata`);

                // Record every attempt; only successful relists advance the next due date and reset retries.
                const updateStatus = await updateEbayMetadata(userId, currentItemId, {
                    relist: {
                        lastAttemptAt: attemptTime,
                        lastResult,
                        attemptCount,
                        ...(requiresManualReview ? { enabled: false } : {}),
                        ...(ok
                            ? {
                                  at: getRelistAt(listedAt ?? attemptTime, attemptTime),
                                  ...(discountUpdate ? { discount: discountUpdate } : {})
                              }
                            : {})
                    },
                    ...(ok ? { currentListedAt: listedAt ?? attemptTime } : {})
                });
                console.log(`relist-due: item ${itemId} metadata update status=${updateStatus}`);

                processed++;
                if (ok) succeeded++;
                else {
                    failed++;
                    console.error(`relist-due: item ${itemId} user ${userId} ${result}`);
                }
            }

            console.log(`relist-due: finished user ${userId}, running totals processed=${processed} succeeded=${succeeded} failed=${failed}`);
            if (Date.now() >= deadline) break;
        }
    }

    console.log(`relist-due: loop exited after ${batchNumber} batch(es), ${handledUserIds.length} user(s) handled`);
    console.log(`relist-due: processed=${processed} succeeded=${succeeded} failed=${failed}`);
    return json({ processed, succeeded, failed });
};

// Build the per-user eBay request context and refresh credentials when the stored token's expiry check requires it.
async function buildLocals(userId: string): Promise<App.Locals | null> {
    console.log(`relist-due: buildLocals for user ${userId}`);
    const tokens = await getEbayTokensFromDB(userId);
    if (tokens.status !== 'success') {
        console.error(`relist-due: no eBay tokens for user ${userId}: ${tokens.message}`);
        return null;
    }
    console.log(`relist-due: user ${userId} refreshTokenStatus=${tokens.data.refreshTokenStatus}`);

    const locals = {
        session: { userId },
        ebayAccessToken: tokens.data.accessToken,
        ebayRefreshToken: tokens.data.refreshToken,
        ebaySellerUsername: tokens.data.sellerUsername
    } as unknown as App.Locals;

    if (tokens.data.refreshTokenStatus === 'expired') {
        const refreshed = await refreshEbayToken(locals).catch(() => false);
        console.log(`relist-due: token refresh for user ${userId} succeeded=${refreshed}`);
        if (!refreshed) return null;
    }

    return locals;
}
