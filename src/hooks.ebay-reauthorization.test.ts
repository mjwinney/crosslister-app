import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	getSession: vi.fn(),
	getTokens: vi.fn(),
	refresh: vi.fn(),
	browse: vi.fn(),
	handler: vi.fn()
}));

vi.mock('$lib/auth', () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock('better-auth/svelte-kit', () => ({ svelteKitHandler: mocks.handler }));
vi.mock('$lib/server/DatabaseUtils', () => ({ getEbayTokensFromDB: mocks.getTokens }));
vi.mock('$lib/server/ebayUtils', () => ({ refreshEbayToken: mocks.refresh, getBrowseApiToken: mocks.browse }));

import { handle } from './hooks.server';

function request(path: string) {
	const event = {
		url: new URL(path, 'https://app.example.test'),
		request: new Request('https://app.example.test'),
		locals: {}
	} as Parameters<typeof handle>[0]['event'];
	return handle({ event, resolve: vi.fn() });
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.getSession.mockResolvedValue({ session: { userId: 'user-1' }, user: { id: 'user-1' } });
	mocks.getTokens.mockResolvedValue({
		status: 'success',
		data: {
			accessToken: 'token', refreshToken: 'refresh', sellerUsername: 'seller',
			refreshTokenStatus: 'expired', browseTokenStatus: 'expired', reauthorizationRequired: true
		}
	});
	mocks.handler.mockResolvedValue(new Response('ok'));
});

describe('eBay reauthorization redirect', () => {
	it('redirects flagged users on a protected page before refreshing tokens', async () => {
		await expect(request('/auth/sold-items?page=2')).rejects.toMatchObject({
			status: 302,
			location: '/ebay-api/auth?returnTo=%2Fauth%2Fsold-items%3Fpage%3D2'
		});
		expect(mocks.refresh).not.toHaveBeenCalled();
		expect(mocks.browse).not.toHaveBeenCalled();
	});

	it.each(['/ebay-api/auth', '/auth/ebay-auth-success-callback'])('allows %s without refresh or redirect', async (path) => {
		expect((await request(path)).status).toBe(200);
		expect(mocks.refresh).not.toHaveBeenCalled();
	});

	it('keeps the existing refresh flow for unflagged users', async () => {
		mocks.getTokens.mockResolvedValue({
			status: 'success',
			data: { accessToken: 'token', refreshToken: 'refresh', refreshTokenStatus: 'expired', browseTokenStatus: 'valid', reauthorizationRequired: false }
		});
		mocks.refresh.mockResolvedValue(true);
		expect((await request('/auth/dashboard')).status).toBe(200);
		expect(mocks.refresh).toHaveBeenCalledOnce();
	});
});
