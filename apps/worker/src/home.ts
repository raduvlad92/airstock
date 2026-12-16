import { contentSecurityPolicy, html, type SafeHtml } from './html.ts';

/**
 * The public home page at /: what Airstock is, how it works, and who it is for, with screenshots
 * of the real app (a demo shop, Linden & Oak). Signed-in visitors never see it: / sends them to
 * /app. The pictures live in public/assets/home; apps/web/home-shots remakes them.
 */

const TITLE = 'Airstock: one catalog and one stock count for your online shop';
const DESCRIPTION =
  'Airstock keeps your products and stock in one place: across your own shelves, rented warehouses and fulfilment partners, in step with Shopify and Amazon, with phone scanning and ChatGPT access.';

interface Step {
  title: string;
  text: string;
}

const STEPS: Step[] = [
  {
    title: 'Bring in your catalog',
    text: 'Import a spreadsheet or connect your Shopify store. Edit products the way you edit a spreadsheet, with pictures, variants, pack sizes and fields of your own. A SKU or barcode that already exists is caught before it is saved.',
  },
  {
    title: 'Put stock where it really is',
    text: 'Add your shelves, a rented storage unit or a fulfilment partner’s warehouse. Receive deliveries, move stock and count shelves by scanning barcodes with any phone, and print labels for products and shelves.',
  },
  {
    title: 'Sell from one stock count',
    text: 'A Shopify order reserves its units the moment it arrives, and Airstock sends the quantity you can still sell back to Shopify. Your Amazon listings, prices and fees sit next to it, per marketplace.',
  },
  {
    title: 'Reorder before you run out',
    text: 'Set a reorder point for each product and warehouse. When stock drops below it you get an alert in the app and by email, and one click drafts a purchase order for your usual supplier.',
  },
];

interface Audience {
  who: string;
  why: string;
}

const AUDIENCES: Audience[] = [
  {
    who: 'Shops selling on Shopify and Amazon',
    why: 'One catalog and one stock count behind every channel, so a sale in one place is never sold again in another.',
  },
  {
    who: 'Brands with stock in more than one place',
    why: 'Your studio, a rented unit and a fulfilment partner each keep their own count. Transfers between them are tracked until they arrive.',
  },
  {
    who: 'Food, cosmetics and anything with a date',
    why: 'Lot numbers and expiry dates travel with the stock. Orders get the lot that expires first, and you are warned before a lot runs out of time.',
  },
  {
    who: 'Teams with people in the warehouse',
    why: 'Staff scan with the phone they already have, no scanner hardware needed, and each person sees only the warehouses they work in.',
  },
  {
    who: 'Owners who want the numbers',
    why: 'Stock value at average cost, cost of goods sold, and profit per product and sales channel, ready to export as a spreadsheet.',
  },
];

const PROMPTS = [
  'What is running low in the Berlin warehouse?',
  'Which coffee lots expire in the next 30 days, and where are they?',
  'Receive 24 sage mugs onto shelf A1 from today’s delivery.',
];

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
<link rel="preload" as="image" href="/assets/home/catalog-1920.webp" imagesrcset="/assets/home/catalog-1000.webp 1000w, /assets/home/catalog-1920.webp 1920w" imagesizes="(min-width: 1100px) 1040px, 92vw">
<link rel="stylesheet" href="/assets/home.css">
</head>
<body class="home">
<a class="skip" href="#main">Skip to content</a>
<header class="site">
  <a class="mark" href="/" aria-label="Airstock home"><img src="/assets/icon.svg" alt="" width="28" height="28"><span>Airstock</span></a>
  <nav class="nav" aria-label="Sections">
    <a href="#how">How it works</a>
    <a href="#who">Who it’s for</a>
    <a href="#ai">ChatGPT</a>
  </nav>
  <a class="signin" href="/auth/login">Sign in</a>
</header>
<main id="main">
<section class="hero" aria-labelledby="hero-title">
  <div class="hero-copy">
    <h1 id="hero-title">Know what you have, where it is, and what you can still sell.</h1>
    <p class="lede">Airstock is the product catalog and stock system for online shops. Every product, picture and variant in one visual table, stock counted on every shelf you use, and Shopify and Amazon kept in step.</p>
    <div class="actions">
      ${signIn('Create your shop')}
      <a class="quiet" href="#how">See how it works</a>
    </div>
    <p class="fine">Early access. Sign in with Google, Microsoft or an email code.</p>
  </div>
  <div class="stage">
    <figure class="browser">
      <div class="chrome" aria-hidden="true"><i></i><i></i><i></i><span>airstock.deletecookies.dev/app</span></div>
      <img src="/assets/home/catalog-1920.webp" srcset="/assets/home/catalog-1000.webp 1000w, /assets/home/catalog-1920.webp 1920w" sizes="(min-width: 1100px) 1040px, 92vw" width="1920" height="1200" alt="The Airstock catalog in gallery view: twelve homeware products with pictures, SKUs, prices and how many are in stock.">
    </figure>
    <figure class="phone">
      <img src="/assets/home/scan-600.webp" width="600" height="1299" alt="Airstock on a phone: the camera reads a barcode on a mug and shows 178 available, 120 in Berlin and 64 on shelf A1 in Bucharest.">
    </figure>
  </div>
</section>

<section class="how" id="how" aria-labelledby="how-title">
  <h2 id="how-title">How it works</h2>
  <p class="intro">Set it up in an afternoon. After that, every sale, delivery and count changes the same numbers, wherever it happens.</p>
  <ol class="steps">
    ${STEPS.map((s) => html`<li><h3>${s.title}</h3><p>${s.text}</p></li>`)}
  </ol>
  <figure class="strip">
    <picture>
      <source media="(max-width: 640px)" srcset="/assets/home/alerts-900.webp" width="900" height="442">
      <img src="/assets/home/alerts-1600.webp" width="1600" height="489" loading="lazy" alt="The Alerts page: three products below their reorder point at the Bucharest studio, each with a button to draft a purchase order.">
    </picture>
    <figcaption>Low stock shows up before customers notice. Each alert can draft the purchase order for you.</figcaption>
  </figure>
</section>

<section class="who" id="who" aria-labelledby="who-title">
  <h2 id="who-title">Made for shops that have outgrown the spreadsheet</h2>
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
  <h2 id="closing-title">Try it with your own products</h2>
  <p>Create a shop, import your catalog and invite your team. It takes a few minutes.</p>
  ${signIn('Create your shop', ' on-dark')}
</section>
</main>
<footer class="site">
  <span>Airstock</span>
  <a href="/openapi.json">API reference</a>
  <a href="/auth/login">Sign in</a>
</footer>
</body>
</html>`;
  return new Response(doc.value, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': contentSecurityPolicy(),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      // Not cached: the same address sends signed-in visitors to /app.
      'cache-control': 'no-store',
    },
  });
}
