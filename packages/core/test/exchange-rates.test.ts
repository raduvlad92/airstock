import { describe, expect, it } from 'vitest';
import { expectedRateDate, parseEcbRates } from '../src/index.ts';

// The European Central Bank's euro reference rates (ADR 0040), as channel profit converts
// amounts in other currencies.

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
  <gesmes:subject>Reference rates</gesmes:subject>
  <Cube>
    <Cube time='2026-12-11'>
      <Cube currency='USD' rate='1.0512'/>
      <Cube currency='PLN' rate='4.2510'/>
    </Cube>
    <Cube time="2026-12-10">
      <Cube currency="USD" rate="1.0490"/>
      <Cube currency="SEK" rate="11.4825"/>
      <Cube currency="bad" rate="1"/>
      <Cube currency="GBP" rate="0"/>
    </Cube>
  </Cube>
</gesmes:Envelope>`;

describe('ECB reference rates', () => {
  it('reads every day and currency, in either quote style, and skips nonsense', () => {
    expect(parseEcbRates(XML)).toEqual([
      { currency: 'USD', onDate: '2026-12-11', perEur: '1.0512' },
      { currency: 'PLN', onDate: '2026-12-11', perEur: '4.2510' },
      { currency: 'USD', onDate: '2026-12-10', perEur: '1.0490' },
      { currency: 'SEK', onDate: '2026-12-10', perEur: '11.4825' },
    ]);
    expect(parseEcbRates('<html>Service unavailable</html>')).toEqual([]);
  });

  it('expects today’s rates after 16:00 UTC on weekdays, else the last weekday’s', () => {
    expect(expectedRateDate(new Date('2026-12-14T17:00:00Z'))).toBe('2026-12-14'); // Monday
    expect(expectedRateDate(new Date('2026-12-14T09:00:00Z'))).toBe('2026-12-11'); // → Friday
    expect(expectedRateDate(new Date('2026-12-13T18:00:00Z'))).toBe('2026-12-11'); // Sunday
  });
});
