import { apiService, SESSION_ID_STORAGE_KEY } from './userManagementService';

jest.mock('axios', () => ({
  create: () => ({
    interceptors: {
      request: { use: jest.fn() },
      response: { use: jest.fn() },
    },
  }),
}));

const interceptor = apiService.api.interceptors.request.use.mock.calls[0][0];

beforeEach(() => localStorage.clear());

test('unrelated API requests do not create anonymous shopping sessions', () => {
  const config = interceptor({ headers: {} });
  expect(config.headers['X-Session-Id']).toBeUndefined();
  expect(localStorage.getItem(SESSION_ID_STORAGE_KEY)).toBeNull();
});

test('API requests still attach existing shopping sessions', () => {
  localStorage.setItem(SESSION_ID_STORAGE_KEY, 'existing-session');
  const config = interceptor({ headers: {} });
  expect(config.headers['X-Session-Id']).toBe('existing-session');
});
