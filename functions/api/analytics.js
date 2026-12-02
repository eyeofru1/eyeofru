/**
 * Eye Of Ru Enterprises — Cloudflare Pages Edge Function
 * Endpoint: /api/analytics
 *
 * Protected by Cloudflare Zero Trust Access JWT verification (`functions/_middleware.js`).
 * Queries real Cloudflare GraphQL Analytics API (`pagesAnalyticsAdaptiveGroups`) when
 * `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are configured.
 * Never returns fabricated/simulated traffic metrics.
 */

const HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow, noarchive'
};

export async function onRequestGet(context) {
  try {
    if (!context.data?.authenticatedEmail) {
      return new Response(
        JSON.stringify({ status: 'UNAUTHORIZED', message: 'Authentication required.' }),
        { status: 401, headers: HEADERS }
      );
    }

    const url = new URL(context.request.url);
    const rawDays = url.searchParams.get('days');
    const days = rawDays === '30' ? 30 : 7;
    const audience = url.searchParams.get('audience') || 'unique';

    const apiToken = context.env?.CLOUDFLARE_API_TOKEN;
    const accountId = context.env?.CLOUDFLARE_ACCOUNT_ID;

    if (!apiToken || !accountId) {
      return new Response(
        JSON.stringify({
          status: 'UNCONFIGURED',
          isSimulated: false,
          rangeDays: days,
          audience,
          message: 'Live Cloudflare GraphQL analytics not configured. Add CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in Cloudflare Pages Settings.',
          kpis: null,
          timeseries: [],
          referrers: []
        }),
        { status: 200, headers: HEADERS }
      );
    }

    const liveData = await fetchCloudflareGraphQL(apiToken, accountId, days, audience);
    if (!liveData) {
      return new Response(
        JSON.stringify({
          status: 'NO_DATA',
          isSimulated: false,
          rangeDays: days,
          audience,
          message: 'Cloudflare GraphQL returned no traffic records for the selected window.',
          kpis: null,
          timeseries: [],
          referrers: []
        }),
        { status: 200, headers: HEADERS }
      );
    }

    return new Response(JSON.stringify(liveData), {
      status: 200,
      headers: HEADERS
    });
  } catch (_outerError) {
    return new Response(
      JSON.stringify({
        status: 'ERROR',
        isSimulated: false,
        message: 'Unable to retrieve Cloudflare analytics telemetry at this time.'
      }),
      { status: 500, headers: HEADERS }
    );
  }
}

async function fetchCloudflareGraphQL(token, accountTag, days, audience) {
  const until = new Date().toISOString();
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  const query = `
    query GetPagesAnalytics($accountTag: String!, $since: String!, $until: String!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          pagesAnalyticsAdaptiveGroups(
            filter: { datetime_geq: $since, datetime_leq: $until }
            limit: 1000
            orderBy: [datetimeDay_ASC]
          ) {
            dimensions {
              date: datetimeDay
            }
            sum {
              visits
              pageViews
            }
          }
        }
      }
    }
  `;

  const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({
      query,
      variables: { accountTag, since, until }
    })
  });

  if (!response.ok) return null;

  const result = await response.json().catch(() => null);
  if (!result || (result.errors && result.errors.length > 0)) return null;

  const groups = result.data?.viewer?.accounts?.[0]?.pagesAnalyticsAdaptiveGroups;
  if (!Array.isArray(groups) || groups.length === 0) return null;

  const timeseries = groups.map((g) => ({
    date: g.dimensions?.date || '',
    visitors: Number(g.sum?.visits || 0),
    views: Number(g.sum?.pageViews || 0)
  }));

  const totalVisitors = timeseries.reduce((sum, item) => sum + item.visitors, 0);
  const totalPageViews = timeseries.reduce((sum, item) => sum + item.views, 0);
  const viewsPerVisit = totalVisitors > 0 ? (totalPageViews / totalVisitors).toFixed(1) : '0.0';

  return {
    status: 'LIVE',
    isSimulated: false,
    rangeDays: days,
    audience,
    kpis: {
      activeUsers: null,
      uniqueVisitors: totalVisitors,
      pageViews: totalPageViews,
      avgDuration: '—',
      visitorsGrowth: null,
      viewsGrowth: null,
      viewsPerVisit,
      visitorsTitle: 'Visits',
      visitorsSub: `Last ${days} days · Cloudflare GraphQL`,
      viewsTitle: 'Page Views',
      viewsSub: `${viewsPerVisit} views/visit`,
      durationTitle: 'Avg Duration',
      durationSub: 'Not tracked (cookie-less)',
      chartMetric: 'Daily Edge Page Views',
      referrersTitle: 'Referrer Breakdown'
    },
    timeseries,
    referrers: []
  };
}
