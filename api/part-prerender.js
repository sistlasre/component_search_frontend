const fs = require('fs');
const path = require('path');
const { signHeaders, unavailable } = require('../lib/rate-limit');
const { logCatalogFailure } = require('../lib/catalog-diagnostics');

const API_BASE = 'https://obkg1pw61g.execute-api.us-west-2.amazonaws.com/prod/cs';
const BASE_URL = 'https://www.componentsearch.com';

function escapeAttr(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function scriptJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

module.exports = async (req, res) => {
  const startedAt = Date.now();
  let phase = 'template';
  let upstreamStatus;
  let upstreamRequestId;
  const logFailure = (error) => logCatalogFailure({
    route: 'part-prerender', phase, startedAt, upstreamStatus, upstreamRequestId, error,
  });
  // Read the CRA-built index.html template.
  const htmlPath = path.join(process.cwd(), 'build', 'index.html');
  let html;
  try {
    html = fs.readFileSync(htmlPath, 'utf8');
  } catch (error) {
    logFailure(error);
    return unavailable(res);
  }

  const { partId } = req.query;
  if (typeof partId !== 'string' || !partId || partId === '.' || partId === '..') {
    return unavailable(res, 400, 'Invalid part ID');
  }

  try {
    const rawPath = `/cs/part/${encodeURIComponent(partId)}`;
    phase = 'signing';
    const headers = signHeaders({ ip: '127.0.0.1', kind: 'prerender', method: 'GET', rawPath });
    phase = 'upstream';
    const apiRes = await fetch(`${API_BASE}/part/${encodeURIComponent(partId)}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(29000),
      redirect: 'manual',
    });
    upstreamStatus = apiRes.status;
    upstreamRequestId = apiRes.headers?.get('apigw-requestid') ||
      apiRes.headers?.get('x-amzn-requestid');
    if (apiRes.status === 404) return unavailable(res, 404, 'Part not found');
    if (!apiRes.ok) throw new Error(`API responded ${apiRes.status}`);
    phase = 'decode';
    const apiData = await apiRes.json();
    phase = 'validation';
    if (!apiData || !apiData.part_data || typeof apiData.part_data !== 'object' ||
        Array.isArray(apiData.part_data) || Object.keys(apiData.part_data).length === 0) {
      throw new Error('Invalid part response');
    }

    const raw = apiData.part_data || {};
    phase = 'render';
    const pricingInfo = apiData.part_pricing_info || [];
    const imageUrl = apiData.part_image_url || '';

    const partNumber = raw.part_number || partId.split('__')[0];
    const manufacturer = raw.manufacturer || '';
    const category = raw.category1 || '';
    const subcategory = raw.category2 || '';
    const series = raw.series || '';

    let description = subcategory;
    if (series) {
      description = description
        ? `${description} - ${series} Series`
        : `${series} Series`;
    }

    const priceBreaks =
      pricingInfo.length > 0 ? pricingInfo[0].price_breaks || [] : [];
    const totalQty = pricingInfo.reduce((sum, e) => sum + (e.qty || 0), 0);

    // --- SEO strings ---
    const seoTitle = manufacturer
      ? `${partNumber} - ${manufacturer} | Component Search`
      : `${partNumber} | Component Search`;

    const seoDescription = description
      ? `${partNumber} by ${manufacturer} — ${description}. Check pricing, availability & specs.`
      : `${partNumber} by ${manufacturer}. Check pricing, availability & specs on Component Search.`;

    const seoKeywords = [
      partNumber,
      manufacturer,
      category,
      subcategory,
      'electronic components',
      'buy',
      'datasheet',
      'price',
      'in stock',
    ]
      .filter(Boolean)
      .join(', ');

    const pageUrl = `${BASE_URL}/part/${encodeURIComponent(partId)}`;
    const fullImageUrl = imageUrl
      ? imageUrl.startsWith('http')
        ? imageUrl
        : `${BASE_URL}${imageUrl}`
      : `${BASE_URL}/og-image.jpg`;

    // --- JSON-LD: Product ---
    const validBreaks = priceBreaks.filter(
      (pb) => pb && Number(pb.price) > 0
    );
    const prices = validBreaks.map((pb) => Number(pb.price));

    const product = {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: partNumber,
      sku: partNumber,
      mpn: partNumber,
      description: description || `${partNumber} by ${manufacturer}`,
      image: imageUrl ? fullImageUrl : undefined,
      url: pageUrl,
      brand: manufacturer
        ? { '@type': 'Brand', name: manufacturer }
        : undefined,
      category:
        [category, subcategory].filter(Boolean).join(' > ') || undefined,
    };

    if (prices.length > 1) {
      product.offers = {
        '@type': 'AggregateOffer',
        priceCurrency: 'USD',
        lowPrice: Math.min(...prices).toFixed(4),
        highPrice: Math.max(...prices).toFixed(4),
        offerCount: validBreaks.length,
        availability:
          totalQty > 0
            ? 'https://schema.org/InStock'
            : 'https://schema.org/OutOfStock',
        seller: { '@type': 'Organization', name: 'Component Search' },
      };
    } else if (prices.length === 1) {
      product.offers = {
        '@type': 'Offer',
        priceCurrency: 'USD',
        price: prices[0].toFixed(4),
        availability:
          totalQty > 0
            ? 'https://schema.org/InStock'
            : 'https://schema.org/OutOfStock',
        seller: { '@type': 'Organization', name: 'Component Search' },
      };
    }

    // --- JSON-LD: BreadcrumbList ---
    const crumbs = [
      { name: 'Home', url: `${BASE_URL}/` },
      { name: 'Search', url: `${BASE_URL}/search` },
    ];
    if (category) {
      crumbs.push({
        name: category,
        url: `${BASE_URL}/search?category=${encodeURIComponent(category)}`,
      });
    }
    if (subcategory) {
      crumbs.push({
        name: subcategory,
        url: `${BASE_URL}/search?category=${encodeURIComponent(category)}&subcategory=${encodeURIComponent(subcategory)}`,
      });
    }
    crumbs.push({ name: partNumber, url: pageUrl });

    const breadcrumbList = {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: crumbs.map((c, i) => ({
        '@type': 'ListItem',
        position: i + 1,
        name: c.name,
        item: c.url,
      })),
    };

    // --- Replace default meta tags in index.html ---
    html = html
      .replace(
        /<title>[^<]*<\/title>/,
        `<title>${escapeHtml(seoTitle)}</title>`
      )
      .replace(
        /<meta name="description" content="[^"]*"/,
        `<meta name="description" content="${escapeAttr(seoDescription)}"`
      )
      .replace(
        /<meta name="keywords" content="[^"]*"/,
        `<meta name="keywords" content="${escapeAttr(seoKeywords)}"`
      )
      .replace(
        /<meta property="og:type" content="[^"]*"/,
        `<meta property="og:type" content="product"`
      )
      .replace(
        /<meta property="og:title" content="[^"]*"/,
        `<meta property="og:title" content="${escapeAttr(seoTitle)}"`
      )
      .replace(
        /<meta property="og:description" content="[^"]*"/,
        `<meta property="og:description" content="${escapeAttr(seoDescription)}"`
      )
      .replace(
        /<meta property="twitter:title" content="[^"]*"/,
        `<meta property="twitter:title" content="${escapeAttr(seoTitle)}"`
      )
      .replace(
        /<meta property="twitter:description" content="[^"]*"/,
        `<meta property="twitter:description" content="${escapeAttr(seoDescription)}"`
      );

    // Inject additional tags (OG image, canonical, JSON-LD) before </head>.
    const injected = [
      `<meta property="og:image" content="${escapeAttr(fullImageUrl)}" />`,
      `<meta property="og:url" content="${escapeAttr(pageUrl)}" />`,
      `<meta property="twitter:image" content="${escapeAttr(fullImageUrl)}" />`,
      `<link rel="canonical" href="${escapeAttr(pageUrl)}" />`,
      `<script type="application/ld+json">${scriptJson(product)}</script>`,
      `<script type="application/ld+json">${scriptJson(breadcrumbList)}</script>`,
      // Escape HTML parser delimiters so catalog strings cannot close the script.
      `<script id="__PART_DATA__" type="application/json">${scriptJson({
        partId, fetchedAt: Date.now(), data: apiData,
      })}</script>`,
    ].join('\n    ');

    html = html.replace('</head>', `    ${injected}\n  </head>`);
  } catch (error) {
    logFailure(error);
    // A backend outage must not become cached, generic SEO HTML.
    return unavailable(res);
  }

  // Keep the last good page available during transient upstream failures.
  res.setHeader(
    'Cache-Control',
    'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400, stale-if-error=86400'
  );
  res.setHeader('Content-Type', 'text/html');
  res.send(html);
};
