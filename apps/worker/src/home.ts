import { contentSecurityPolicy, html, type SafeHtml } from './html.ts';

/**
 * The public home page at /: what Airstock is, how it works, and who it is for, with screenshots
 * of the real app (a demo shop, Linden & Oak). Signed-in visitors never see it: / sends them to
 * /app. The pictures live in public/assets/home; apps/web/home-shots remakes them.
 */

const TITLE = 'Airstock: what every product earns on Shopify and Amazon';
const DESCRIPTION =
  'Airstock reads listings, prices, orders and fees from your Shopify store and every Amazon marketplace you sell in, and shows what each product earns per channel after fees, VAT, refunds and cost of goods, with your stock count underneath.';

interface Step {
  title: string;
  text: string;
}

const STEPS: Step[] = [
  {
    title: 'Connect Shopify and Amazon',
    text: 'Connect your Shopify store, and your Amazon seller account once for all its European marketplaces. Airstock reads listings, prices, orders and fees from both and keeps them up to date.',
  },
  {
    title: 'See every listing side by side',
    text: 'Each product gets one row with a column per storefront: on sale or not, at which price, and how many sold. Listings buyers cannot buy, and listings that match none of your products, are called out.',
  },
  {
    title: 'Know what each sale earned',
    text: 'Revenue, the fees each channel charged, VAT, refunds and the cost of the units, per order, product and storefront. Fees Amazon has not posted yet are estimated, and marked as estimates.',
  },
  {
    title: 'Change Amazon listings everywhere',
    text: 'Change a product’s price, quantity or shipping template in any Amazon marketplace, or list it in a new one, from the same screen.',
  },
];

const STOCK = [
  'A Shopify order reserves its units the moment it arrives, and Airstock sends the quantity you can still sell back to Shopify.',
  'Receive deliveries, move stock and count shelves by scanning barcodes with any phone.',
  'When stock drops below a reorder point you get an alert, and one click drafts the purchase order.',
  'Lot numbers and expiry dates travel with the stock, and orders get the lot that expires first.',
];

interface Audience {
  who: string;
  why: string;
}

const AUDIENCES: Audience[] = [
  {
    who: 'Shops selling on Shopify and Amazon',
    why: 'Both channels in one table, product by product, instead of two dashboards and a spreadsheet to join them.',
  },
  {
    who: 'Amazon sellers in several European countries',
    why: 'One connection covers Amazon.de, .fr, .it, .es, .nl, .pl, .se and the rest. Prices and fees are compared per marketplace, and other currencies are converted to yours.',
  },
  {
    who: 'Owners who want the real margin',
    why: 'Profit per product and storefront after fees, VAT, refunds and cost of goods, not just revenue.',
  },
  {
    who: 'Brands with stock in more than one place',
    why: 'Your studio, a rented unit and a fulfilment partner each keep their own count. Transfers between them are tracked until they arrive.',
  },
  {
    who: 'Teams with people in the warehouse',
    why: 'Staff scan with the phone they already have, no scanner hardware needed, and each person sees only the warehouses they work in.',
  },
];

const PROMPTS = [
  'What is running low in the Berlin warehouse?',
  'Which coffee lots expire in the next 30 days, and where are they?',
  'Receive 24 sage mugs onto shelf A1 from today’s delivery.',
];

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': contentSecurityPolicy(),
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  // Not cached: the same address sends signed-in visitors to /app.
  'cache-control': 'no-store',
};

function signIn(label: string, extra = ''): SafeHtml {
  return html`<a class="cta${extra}" href="/auth/login">${label}</a>`;
}

export function landingPage(publicUrl: string): Response {
  const origin = publicUrl.replace(/\/$/, '');
  const doc = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${TITLE}</title>
<meta name="description" content="${DESCRIPTION}">
<link rel="canonical" href="${origin}/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Airstock">
<meta property="og:title" content="${TITLE}">
<meta property="og:description" content="${DESCRIPTION}">
<meta property="og:url" content="${origin}/">
<meta property="og:image" content="${origin}/assets/home/share.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#174a3a">
<link rel="icon" href="/assets/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/assets/icon-180.png">
<link rel="preload" as="image" href="/assets/home/channels-1920.webp" imagesrcset="/assets/home/channels-1000.webp 1000w, /assets/home/channels-1920.webp 1920w" imagesizes="(min-width: 1100px) 1040px, 92vw">
<link rel="stylesheet" href="/assets/home.css">
</head>
<body class="home">
<a class="skip" href="#main">Skip to content</a>
<header class="site">
  <a class="mark" href="/" aria-label="Airstock home"><img src="/assets/icon.svg" alt="" width="28" height="28"><span>Airstock</span></a>
  <nav class="nav" aria-label="Sections">
    <a href="#how">How it works</a>
    <a href="#stock">Stock</a>
    <a href="#who">Who it’s for</a>
    <a href="#ai">ChatGPT</a>
  </nav>
  <a class="signin" href="/auth/login">Sign in</a>
</header>
<main id="main">
<section class="hero" aria-labelledby="hero-title">
  <div class="hero-copy">
    <h1 id="hero-title">See what every product earns on Shopify and Amazon.</h1>
    <p class="lede">Airstock reads listings, prices, orders and fees from your Shopify store and every Amazon marketplace you sell in, and shows what each product earns per channel after fees, VAT, refunds and cost of goods. Your stock count sits underneath.</p>
    <div class="actions">
      ${signIn('Request access')}
      <a class="quiet" href="#how">See how it works</a>
    </div>
    <p class="fine">Invite-only for now. Sign in with Google, Microsoft or an email code to ask, and we will email you an invitation.</p>
  </div>
  <div class="stage">
    <figure class="browser">
      <div class="chrome" aria-hidden="true"><i></i><i></i><i></i><span>airstock.deletecookies.dev/app</span></div>
      <img src="/assets/home/channels-1920.webp" srcset="/assets/home/channels-1000.webp 1000w, /assets/home/channels-1920.webp 1920w" sizes="(min-width: 1100px) 1040px, 92vw" width="1920" height="1200" alt="The Sales channels page of a demo shop: Shopify, Amazon.de, Amazon.fr and Amazon.it side by side, with how many products each has on sale and what sold in 30 days, then each product’s price and sales per storefront.">
    </figure>
    <figure class="phone">
      <img src="/assets/home/profit-600.webp" width="600" height="1299" alt="The Profit tab on a phone: €14,825.50 revenue, €1,521.91 channel fees, €2,414.23 VAT and refunds, €4,603.88 cost of goods, and €6,285.48 profit at a 50.6% margin.">
    </figure>
  </div>
</section>

<section class="how" id="how" aria-labelledby="how-title">
  <h2 id="how-title">How it works</h2>
  <p class="intro">Connect once. From then on every listing, order and fee from both channels lands in one place, matched to your products by SKU.</p>
  <ol class="steps">
    ${STEPS.map((s) => html`<li><h3>${s.title}</h3><p>${s.text}</p></li>`)}
  </ol>
</section>

<section class="product" aria-labelledby="product-title">
  <div class="product-copy">
    <h2 id="product-title">One product, every storefront</h2>
    <p>Open any product to see what it earned on Shopify and in each Amazon marketplace over the last 30 days, from revenue down to margin.</p>
    <p>Below that is its Amazon listing in every marketplace, with Amazon’s fees at each price. Change a price, tick a country to list it there, and send the changes to Amazon.</p>
  </div>
  <figure class="shot">
    <picture>
      <source media="(max-width: 640px)" srcset="/assets/home/product-900.webp" width="900" height="777">
      <img src="/assets/home/product-1600.webp" width="1600" height="1382" loading="lazy" alt="A product opened on the Sales channels page: the Stoneware mug’s units, revenue, refunds, VAT, fees, cost, profit and margin on Shopify, Amazon.de, Amazon.fr and Amazon.it, then its Amazon price and fees in each marketplace, with a box to list it on Amazon.pl.">
    </picture>
  </figure>
</section>

<section class="stock" id="stock" aria-labelledby="stock-title">
  <div class="stock-copy">
    <h2 id="stock-title">With the stock count underneath</h2>
    <p class="intro">Selling everywhere only works if you can ship what you sell. Airstock counts every product on every shelf you use: your own, a rented unit, or a fulfilment partner’s warehouse.</p>
    <ul class="points">
      ${STOCK.map((p) => html`<li>${p}</li>`)}
    </ul>
  </div>
  <figure class="handset">
    <img src="/assets/home/scan-600.webp" width="600" height="1299" loading="lazy" alt="Airstock on a phone: the camera reads a barcode on a mug and shows 178 available, 120 in Berlin and 64 on shelf A1 in Bucharest.">
  </figure>
</section>

<section class="who" id="who" aria-labelledby="who-title">
  <h2 id="who-title">Made for shops that sell in more than one place</h2>
  <dl class="audiences">
    ${AUDIENCES.map((a) => html`<div><dt>${a.who}</dt><dd>${a.why}</dd></div>`)}
  </dl>
</section>

<section class="ai" id="ai" aria-labelledby="ai-title">
  <div class="ai-copy">
    <h2 id="ai-title">Ask ChatGPT about your stock</h2>
    <p>Connect ChatGPT to your shop and ask in plain words. It follows the same rules as the app: it works in the one shop you choose, changes things only if you allow it, and every request it makes is recorded.</p>
    <p class="fine">You can see what it did in the activity history, and disconnect it from the dashboard at any time.</p>
  </div>
  <ul class="prompts" aria-label="Things you can ask">
    ${PROMPTS.map((p) => html`<li>${p}</li>`)}
  </ul>
</section>

<section class="trust" aria-labelledby="trust-title">
  <h2 id="trust-title" class="visually-hidden">Why you can rely on it</h2>
  <div>
    <h3>Every change on record</h3>
    <p>Each edit, scan, sale and sign-in is kept with who did it, from which app, and what happened. A mistake is undone with a correcting entry, never by rewriting history.</p>
  </div>
  <div>
    <h3>Your data stays in the EU</h3>
    <p>Your database and files are stored in the European Union.</p>
  </div>
  <div>
    <h3>Open from the first day</h3>
    <p>A documented <a href="/openapi.json">API</a> and webhooks let your own tools read and change the same data, with the same permissions.</p>
  </div>
</section>

<section class="closing" aria-labelledby="closing-title">
  <h2 id="closing-title">See your own channels side by side</h2>
  <p>Ask for an invitation, then create a shop and connect your Shopify store or Amazon seller account. Your listings, orders and profit come in on their own.</p>
  ${signIn('Request access', ' on-dark')}
</section>
</main>
<footer class="site">
  <span>Airstock</span>
  <a href="/openapi.json">API reference</a>
  <a href="/auth/login">Sign in</a>
</footer>
</body>
</html>`;
  return new Response(doc.value, { headers: HEADERS });
}

/** What a browser gets for an address that matches no page, in the home page's look. */
export function notFoundPage(): Response {
  const doc = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<meta name="robots" content="noindex">
<title>Page not found · Airstock</title>
<meta name="description" content="There is no Airstock page at this address.">
<meta name="theme-color" content="#174a3a">
<link rel="icon" href="/assets/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/assets/icon-180.png">
<link rel="stylesheet" href="/assets/home.css">
</head>
<body class="home">
<header class="site">
  <a class="mark" href="/" aria-label="Airstock home"><img src="/assets/icon.svg" alt="" width="28" height="28"><span>Airstock</span></a>
  <a class="signin" href="/auth/login">Sign in</a>
</header>
<main id="main">
<section class="hero missing" aria-labelledby="missing-title">
  <h1 id="missing-title">There is no page at this address.</h1>
  <p class="lede">The link may be old or mistyped. Start from the home page, or sign in to your shop.</p>
  <div class="actions">
    <a class="cta" href="/">Go to the home page</a>
    <a class="quiet" href="/auth/login">Sign in</a>
  </div>
</section>
</main>
</body>
</html>`;
  return new Response(doc.value, { status: 404, headers: HEADERS });
}
