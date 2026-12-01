import { readPrerenderPartData } from './prerenderData';

function embed(values = {}) {
  const element = document.createElement('script');
  element.id = '__PART_DATA__';
  element.type = 'application/json';
  element.textContent = JSON.stringify({
    partId: 'abc', fetchedAt: Date.now(),
    data: { part_data: { part_number: 'ABC' }, part_pricing_info: [] },
    ...values,
  });
  document.head.appendChild(element);
}

afterEach(() => {
  document.getElementById('__PART_DATA__')?.remove();
});

test('reuses recent matching prerender data', () => {
  embed();
  expect(readPrerenderPartData('abc', null).part_data.part_number).toBe('ABC');
});

test('client navigation and pi overrides still require their own fetch', () => {
  embed();
  expect(readPrerenderPartData('other', null)).toBeNull();
  expect(readPrerenderPartData('abc', 'alternate-record')).toBeNull();
});

test.each([Date.now() - 61000, Date.now() + 60000, null, 'invalid'])(
  'old or invalid timestamps do not suppress fresh pricing requests: %s', (fetchedAt) => {
    embed({ fetchedAt });
    expect(readPrerenderPartData('abc', null)).toBeNull();
  }
);

test('missing, malformed and empty data fall back to fetching', () => {
  expect(readPrerenderPartData('abc', null)).toBeNull();
  embed({ data: { part_data: {} } });
  expect(readPrerenderPartData('abc', null)).toBeNull();
  document.getElementById('__PART_DATA__').textContent = 'not JSON';
  expect(readPrerenderPartData('abc', null)).toBeNull();
});
