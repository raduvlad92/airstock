// Amazon marketplaces Airstock can connect (Selling Partner API). The dashboard offers them when
// connecting; packages/amazon sends the seller to the marketplace's Seller Central to approve
// access and calls the region's endpoint.

export type AmazonRegion = 'na' | 'eu' | 'fe';

export interface AmazonMarketplace {
  id: string;
  /** ISO country code. */
  country: string;
  /** Shown in the dashboard, as Amazon names the store. */
  name: string;
  currency: string;
  region: AmazonRegion;
  /** Seller Central for this marketplace: where the seller approves access. */
  sellerCentral: string;
  /** The storefront, for links to a listing. */
  storefront: string;
  /** The language tag of text attributes (title, bullet points) in this marketplace. */
  language: string;
  /**
   * The standard VAT (or GST) rate included in the marketplace's prices; 0 where prices exclude
   * sales tax (the Americas, India). Profit takes it out where Amazon does not say the tax, and a
   * seller can set another rate per marketplace.
   */
  vatRate: number;
}

export const AMAZON_MARKETPLACES: readonly AmazonMarketplace[] = [
  {
    id: 'A1PA6795UKMFR9',
    country: 'DE',
    language: 'de_DE',
    vatRate: 0.19,
    name: 'Amazon.de',
    currency: 'EUR',
    region: 'eu',
    sellerCentral: 'https://sellercentral-europe.amazon.com',
    storefront: 'https://www.amazon.de',
  },
  {
    id: 'A1F83G8C2ARO7P',
    country: 'GB',
    language: 'en_GB',
    vatRate: 0.2,
    name: 'Amazon.co.uk',
    currency: 'GBP',
    region: 'eu',
    sellerCentral: 'https://sellercentral-europe.amazon.com',
    storefront: 'https://www.amazon.co.uk',
  },
  {
    id: 'A13V1IB3VIYZZH',
    country: 'FR',
    language: 'fr_FR',
    vatRate: 0.2,
    name: 'Amazon.fr',
    currency: 'EUR',
    region: 'eu',
    sellerCentral: 'https://sellercentral-europe.amazon.com',
    storefront: 'https://www.amazon.fr',
  },
  {
    id: 'APJ6JRA9NG5V4',
    country: 'IT',
    language: 'it_IT',
    vatRate: 0.22,
    name: 'Amazon.it',
    currency: 'EUR',
    region: 'eu',
    sellerCentral: 'https://sellercentral-europe.amazon.com',
    storefront: 'https://www.amazon.it',
  },
  {
    id: 'A1RKKUPIHCS9HS',
    country: 'ES',
    language: 'es_ES',
    vatRate: 0.21,
    name: 'Amazon.es',
    currency: 'EUR',
    region: 'eu',
    sellerCentral: 'https://sellercentral-europe.amazon.com',
    storefront: 'https://www.amazon.es',
  },
  {
    id: 'A1805IZSGTT6HS',
    country: 'NL',
    language: 'nl_NL',
    vatRate: 0.21,
    name: 'Amazon.nl',
    currency: 'EUR',
    region: 'eu',
    sellerCentral: 'https://sellercentral.amazon.nl',
    storefront: 'https://www.amazon.nl',
  },
  {
    id: 'AMEN7PMS3EDWL',
    country: 'BE',
    language: 'fr_BE',
    vatRate: 0.21,
    name: 'Amazon.com.be',
    currency: 'EUR',
    region: 'eu',
    sellerCentral: 'https://sellercentral.amazon.com.be',
    storefront: 'https://www.amazon.com.be',
  },
  {
    id: 'A1C3SOZRARQ6R3',
    country: 'PL',
    language: 'pl_PL',
    vatRate: 0.23,
    name: 'Amazon.pl',
    currency: 'PLN',
    region: 'eu',
    sellerCentral: 'https://sellercentral.amazon.pl',
    storefront: 'https://www.amazon.pl',
  },
  {
    id: 'A2NODRKZP88ZB9',
    country: 'SE',
    language: 'sv_SE',
    vatRate: 0.25,
    name: 'Amazon.se',
    currency: 'SEK',
    region: 'eu',
    sellerCentral: 'https://sellercentral.amazon.se',
    storefront: 'https://www.amazon.se',
  },
  {
    id: 'A28R8C7NBKEWEA',
    country: 'IE',
    language: 'en_IE',
    vatRate: 0.23,
    name: 'Amazon.ie',
    currency: 'EUR',
    region: 'eu',
    sellerCentral: 'https://sellercentral.amazon.ie',
    storefront: 'https://www.amazon.ie',
  },
  {
    id: 'A33AVAJ2PDY3EV',
    country: 'TR',
    language: 'tr_TR',
    vatRate: 0.2,
    name: 'Amazon.com.tr',
    currency: 'TRY',
    region: 'eu',
    sellerCentral: 'https://sellercentral.amazon.com.tr',
    storefront: 'https://www.amazon.com.tr',
  },
  {
    id: 'A2VIGQ35RCS4UG',
    country: 'AE',
    language: 'en_AE',
    vatRate: 0.05,
    name: 'Amazon.ae',
    currency: 'AED',
    region: 'eu',
    sellerCentral: 'https://sellercentral.amazon.ae',
    storefront: 'https://www.amazon.ae',
  },
  {
    id: 'A17E79C6D8DWNP',
    country: 'SA',
    language: 'ar_SA',
    vatRate: 0.15,
    name: 'Amazon.sa',
    currency: 'SAR',
    region: 'eu',
    sellerCentral: 'https://sellercentral.amazon.sa',
    storefront: 'https://www.amazon.sa',
  },
  {
    id: 'ARBP9OOSHTCHU',
    country: 'EG',
    language: 'ar_EG',
    vatRate: 0.14,
    name: 'Amazon.eg',
    currency: 'EGP',
    region: 'eu',
    sellerCentral: 'https://sellercentral.amazon.eg',
    storefront: 'https://www.amazon.eg',
  },
  {
    id: 'A21TJRUUN4KGV',
    country: 'IN',
    language: 'en_IN',
    vatRate: 0,
    name: 'Amazon.in',
    currency: 'INR',
    region: 'eu',
    sellerCentral: 'https://sellercentral.amazon.in',
    storefront: 'https://www.amazon.in',
  },
  {
    id: 'AE08WJ6YKNBMC',
    country: 'ZA',
    language: 'en_ZA',
    vatRate: 0.15,
    name: 'Amazon.co.za',
    currency: 'ZAR',
    region: 'eu',
    sellerCentral: 'https://sellercentral.amazon.co.za',
    storefront: 'https://www.amazon.co.za',
  },
  {
    id: 'ATVPDKIKX0DER',
    country: 'US',
    language: 'en_US',
    vatRate: 0,
    name: 'Amazon.com',
    currency: 'USD',
    region: 'na',
    sellerCentral: 'https://sellercentral.amazon.com',
    storefront: 'https://www.amazon.com',
  },
  {
    id: 'A2EUQ1WTGCTBG2',
    country: 'CA',
    language: 'en_CA',
    vatRate: 0,
    name: 'Amazon.ca',
    currency: 'CAD',
    region: 'na',
    sellerCentral: 'https://sellercentral.amazon.ca',
    storefront: 'https://www.amazon.ca',
  },
  {
    id: 'A1AM78C64UM0Y8',
    country: 'MX',
    language: 'es_MX',
    vatRate: 0.16,
    name: 'Amazon.com.mx',
    currency: 'MXN',
    region: 'na',
    sellerCentral: 'https://sellercentral.amazon.com.mx',
    storefront: 'https://www.amazon.com.mx',
  },
  {
    id: 'A2Q3Y263D00KWC',
    country: 'BR',
    language: 'pt_BR',
    vatRate: 0,
    name: 'Amazon.com.br',
    currency: 'BRL',
    region: 'na',
    sellerCentral: 'https://sellercentral.amazon.com.br',
    storefront: 'https://www.amazon.com.br',
  },
  {
    id: 'A1VC38T7YXB528',
    country: 'JP',
    language: 'ja_JP',
    vatRate: 0.1,
    name: 'Amazon.co.jp',
    currency: 'JPY',
    region: 'fe',
    sellerCentral: 'https://sellercentral.amazon.co.jp',
    storefront: 'https://www.amazon.co.jp',
  },
  {
    id: 'A39IBJ37TRP1C6',
    country: 'AU',
    language: 'en_AU',
    vatRate: 0.1,
    name: 'Amazon.com.au',
    currency: 'AUD',
    region: 'fe',
    sellerCentral: 'https://sellercentral.amazon.com.au',
    storefront: 'https://www.amazon.com.au',
  },
  {
    id: 'A19VAU5U5O7RUS',
    country: 'SG',
    language: 'en_SG',
    vatRate: 0.09,
    name: 'Amazon.sg',
    currency: 'SGD',
    region: 'fe',
    sellerCentral: 'https://sellercentral.amazon.sg',
    storefront: 'https://www.amazon.sg',
  },
];

const BY_ID = new Map(AMAZON_MARKETPLACES.map((m) => [m.id, m]));

export function amazonMarketplace(id: string): AmazonMarketplace | null {
  return BY_ID.get(id) ?? null;
}

/** The marketplace for a shop's country, for the default choice when connecting. */
export function marketplaceForCountry(country: string | null | undefined): AmazonMarketplace {
  const code = (country ?? '').toUpperCase() === 'UK' ? 'GB' : (country ?? '').toUpperCase();
  return (
    AMAZON_MARKETPLACES.find((m) => m.country === code) ??
    // Other EU countries sell on Amazon.de most often.
    AMAZON_MARKETPLACES[0]!
  );
}

/** The Selling Partner API endpoint of a region. */
export const AMAZON_ENDPOINTS: Record<AmazonRegion, string> = {
  na: 'https://sellingpartnerapi-na.amazon.com',
  eu: 'https://sellingpartnerapi-eu.amazon.com',
  fe: 'https://sellingpartnerapi-fe.amazon.com',
};
