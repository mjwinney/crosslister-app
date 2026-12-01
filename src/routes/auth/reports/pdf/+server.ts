// src/routes/auth/reports/pdf/+server.ts
import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getEbaySoldItemsForReport } from '$lib/server/DatabaseUtils';
    const period = parseReportPeriod(url.searchParams.get('period'));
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
