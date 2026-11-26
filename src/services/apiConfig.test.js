describe('catalog API routing', () => {
  const original = { ...process.env };
  afterEach(() => {
    process.env = { ...original };
    jest.resetModules();
  });
  const config = () => {
    let value;
    jest.isolateModules(() => { value = require('./apiConfig'); });
    return value.CATALOG_API_BASE_URL;
  };
  test('production catalog reads use the same-origin proxy', () => {
    process.env.NODE_ENV = 'production';
    process.env.REACT_APP_OLD_CS_API_URL = 'https://override.example/catalog';
    expect(config()).toBe('/api/cs');
  });
  test('npm start works without a signing secret', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.REACT_APP_OLD_CS_API_URL;
    delete process.env.RATE_LIMIT_SIGNING_SECRET;
    expect(config()).toBe('https://obkg1pw61g.execute-api.us-west-2.amazonaws.com/prod/cs');
  });
  test('localhost retains the catalog API override', () => {
    process.env.NODE_ENV = 'development';
    process.env.REACT_APP_OLD_CS_API_URL = 'http://localhost:4000/cs';
    expect(config()).toBe('http://localhost:4000/cs');
  });
});
