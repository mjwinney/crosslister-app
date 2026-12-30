import { getEbayListingStart, markRelistFailure, StatusCodes, updateEbayMetadata, type MetaDataModel } from '$lib/server/DatabaseUtils';
import { prepareRelistDiscountUpdate } from '$lib/relistDiscount';
import { getRelistAt } from '$lib/relistSchedule';
import { readMetadataRequest } from '$lib/server/metadataRequest';
import { getActiveInventory } from '$lib/server/activeInventory';
import { findItemsByKeywords, relistEbayItemsWithPriceChange } from '$lib/server/ebayUtils';
import { error, fail } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import type { Actions } from './$types';

export const load = (async ({ url, locals }): Promise<{
    post: Awaited<ReturnType<typeof getActiveInventory>> & { currentSearchTerm: string; sortOrder: 'newest' | 'oldest' };
}> => {
    const userId = locals.session?.userId;
    if (!userId) throw error(401, 'Sign in to view active inventory');
    const pageParam = url.searchParams.get('page');
    const parsedPage = pageParam ? parseInt(pageParam, 10) : 1;
    const pageNumber = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
    const searchParam = url.searchParams.get('search') ?? '';
    const sortOrder = url.searchParams.get('sort') === 'oldest' ? 'oldest' : 'newest';
    const inventory = await getActiveInventory(userId, pageNumber, sortOrder, searchParam);
    return {
        post: {
            ...inventory,
            currentSearchTerm: searchParam,
            sortOrder
        }
    };
}) satisfies PageServerLoad;

export const actions: Actions = {
    updateItem: async ({ request, locals }) => {
        console.log('updateItem: ENTER');
        console.log('updateItem: request:', request);

        const formData = await request.formData();
        console.log('updateItem: request JSON:', JSON.stringify(formData));

        const parsed = readMetadataRequest<MetaDataModel>(formData, locals);
        if (!parsed.ok) {
            return parsed.failure;
        }
        const { userId, itemId } = parsed;
        let metaData = parsed.metaData;

        const relistAtInput = metaData.relist?.at;
        if (relistAtInput !== undefined && relistAtInput !== null && Number.isNaN(new Date(relistAtInput).getTime())) {
            return fail(400, { message: 'relist.at must be a valid date string or null' });
        }

        if (metaData.relist?.enabled === false) {
            metaData.relist.at = null;
        }

        const existingRecord = await (await import('$lib/server/models/ebay-item-metadata')).EbayItemMetadata.findOne({ itemId }).select('userId relist.enabled relist.at relist.discount').lean().exec();
        if (existingRecord && existingRecord.userId !== userId) {
            return fail(403, { message: 'You do not own this eBay item' });
        }

        if (metaData.relist?.enabled === true && !existingRecord?.relist?.enabled) {
            const startTime = await getEbayListingStart(userId, itemId);
            if (!startTime || Number.isNaN(startTime.getTime())) {
                return fail(400, { message: 'A valid eBay listing start time is required to enable relisting' });
            }
            metaData.relist.at = getRelistAt(startTime);
        } else if (existingRecord?.relist?.enabled && metaData.relist?.enabled !== false && metaData.relist) {
            delete metaData.relist.at;
        }
        const discountUpdate = prepareRelistDiscountUpdate(metaData, existingRecord);
        if (!discountUpdate.ok) {
            return fail(400, { message: discountUpdate.message });
        }
        metaData = discountUpdate.data;

        console.log('updateItem: userId:', userId);

        const response = await updateEbayMetadata(userId, itemId, metaData, true);

        if (response !== StatusCodes.OK) {
            return fail(500, { message: "Failed to update eBay item metadata" });
        }

        console.log('eBay API request successful, success');
        return { success: true, message: 'Operation complete!', relist: { at: metaData.relist?.at ?? (metaData.relist?.enabled === false ? null : existingRecord?.relist?.at ?? null) } };
    },

    searchKeywords: async ({ request, locals }) => {
        console.log('searchKeywords: ENTER');
        const formData = await request.formData();
        const keywords = formData.get('keywords') as string;
        const page = parseInt(formData.get('page') as string) || 1;

        console.log('searchKeywords: keywords:', keywords, 'page:', page);

        const response = await findItemsByKeywords(locals, keywords, page, 'BEST_MATCH');

        if (response.status !== 200) {
            console.log('searchKeywords: search failed');
            return fail(500, { message: "Failed to search eBay items" });
            // return new Response('Failed to search eBay items', {
            //     status: response.status,
            //     headers: { 'Content-Type': 'application/json' }
            // });
        }

        console.log('searchKeywords: search successful');
        return { 
            success: true, 
            // data: response.data,
            // itemCount: response.data?.FindItemsByKeywordsResponse?.searchResult?.item 
            //     ? (Array.isArray(response.data.FindItemsByKeywordsResponse.searchResult.item) 
            //         ? response.data.FindItemsByKeywordsResponse.searchResult.item.length 
            //         : 1)
            //     : 0
        };
    },
    relistEbayItemsWithPriceChange: async ({ request, locals }) => {
        console.log('page.server.ts: relistEbayItemsWithPriceChange: ENTER');
        const userId = locals.session?.userId;
        if (!userId) return fail(401, { message: 'Sign in to relist an item' });
        const formData = await request.formData();
        const itemId = formData.get('itemId');
        if (typeof itemId !== 'string' || !itemId.trim()) return fail(400, { message: 'An item ID is required' });

        console.log('page.server.ts: relistEbayItemsWithPriceChange: itemID:', itemId);

        const recordFailure = async () => {
            const status = await markRelistFailure(userId, itemId, 'failed: manual relist');
            if (status !== StatusCodes.OK) {
                console.error(`Failed to record manual relist failure for itemId:${itemId} userId:${userId}, status:${status}`);
            }
        };
        let response: Awaited<ReturnType<typeof relistEbayItemsWithPriceChange>>;
        try {
            response = await relistEbayItemsWithPriceChange(locals, itemId, 10);
        } catch (error) {
            await recordFailure();
            throw error;
        }

        if (response.status !== 200 || ('data' in response && response.data?.idSwapped === false)) {
            await recordFailure();
            console.log('page.server.ts: relistEbayItemsWithPriceChange: failed');
            return fail(500, { message: 'Relist failed or could not be saved. Check eBay before retrying.' });
        }

        console.log('page.server.ts: relistEbayItemsWithPriceChange: successful');
        return { success: true, message: 'Operation complete!' };
    }
};
