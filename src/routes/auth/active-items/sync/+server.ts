import { json } from '@sveltejs/kit';
import { beginActiveInventorySync, continueActiveInventorySync, InventorySyncError } from '$lib/server/activeInventory';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
	const userId = locals.session?.userId;
	if (!userId) return json({ message: 'Sign in to sync your inventory.' }, { status: 401 });
	if (!locals.ebayAccessToken) return json({ message: 'Reconnect your eBay account before syncing.' }, { status: 401 });

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return json({ message: 'Invalid sync request.' }, { status: 400 });
	}
	if (!body || typeof body !== 'object' || !('action' in body) || (body.action !== 'start' && body.action !== 'continue')) {
		return json({ message: 'Invalid sync action.' }, { status: 400 });
	}

	try {
		const result = body.action === 'start'
			? await beginActiveInventorySync(userId)
			: await continueActiveInventorySync(userId, locals);
		return json(result);
	} catch (cause) {
		console.error('Failed to sync active eBay inventory:', cause);
		return json({ message: cause instanceof InventorySyncError ? cause.message : 'Inventory sync failed. Please try again.' }, { status: 500 });
	}
};
