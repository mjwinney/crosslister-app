// src/routes/auth/reports/pdf/+server.ts
import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getEbaySoldItemsForReport } from '$lib/server/DatabaseUtils';
import { buildReportLines, getReportRange, parseReportPeriod } from '$lib/reports';
import { renderEbayReportPdf } from '$lib/server/ebayReportPdf';
import { resolveTimezone } from '$lib/timezones';

export const GET: RequestHandler = async ({ url, locals }) => {
    const userId = locals.session?.userId;
    if (!userId) {
        error(401, 'Not signed in');
    }

    const period = parseReportPeriod(url.searchParams.get('period'));
    const timeZone = resolveTimezone(locals.user?.timezone);
    const range = getReportRange(period, new Date(), timeZone);

    const soldResult = await getEbaySoldItemsForReport(userId, range.from, range.to);
    if (!soldResult.ok) {
        error(500, 'Failed to load sales data');
    }

    const lines = buildReportLines(soldResult.data);
    const pdf = await renderEbayReportPdf(range.title, lines, timeZone);
    const fileName = `ebay-sales-${period}-${range.from.getUTCFullYear()}.pdf`;

    return new Response(new Uint8Array(pdf), {
        headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': `attachment; filename="${fileName}"`
        }
    });
};
