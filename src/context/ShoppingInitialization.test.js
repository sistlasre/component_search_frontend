import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { CartProvider, useCart } from './CartContext';
import { SessionProvider, useSession } from './SessionContext';
import { useAuth } from './AuthContext';
import { apiService, SESSION_ID_STORAGE_KEY } from '../services/userManagementService';

jest.mock('axios', () => ({
  create: () => ({
    interceptors: {
      request: { use: jest.fn() },
      response: { use: jest.fn() },
    },
  }),
}));
jest.mock('./AuthContext', () => ({ useAuth: jest.fn() }));

let root;
let container;
let cart;
let session;

function Probe() {
  cart = useCart();
  session = useSession();
  return null;
}

async function render(auth = { user: null, loading: false }) {
  useAuth.mockReturnValue(auth);
  await act(async () => {
    root.render(
      <React.StrictMode>
        <SessionProvider>
          <CartProvider><Probe /></CartProvider>
        </SessionProvider>
      </React.StrictMode>
    );
  });
}

beforeEach(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  jest.spyOn(apiService, 'ensureSession').mockResolvedValue({ data: {} });
  jest.spyOn(apiService, 'getCart').mockResolvedValue({ data: { cart: { items: [] } } });
  jest.spyOn(apiService, 'addCartItem').mockResolvedValue({ data: {} });
  jest.spyOn(apiService, 'mergeCart').mockResolvedValue({ data: {} });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  jest.restoreAllMocks();
});

test('fresh anonymous visits do not create sessions or fetch carts', async () => {
  await render();
  expect(session.sessionId).toBeNull();
  expect(localStorage.getItem(SESSION_ID_STORAGE_KEY)).toBeNull();
  expect(apiService.ensureSession).not.toHaveBeenCalled();
  expect(apiService.getCart).not.toHaveBeenCalled();
});

test('returning anonymous sessions register once and restore the server cart', async () => {
  localStorage.setItem(SESSION_ID_STORAGE_KEY, 'returning-session');
  apiService.getCart.mockResolvedValue({
    data: { cart: { items: [{ part_number: 'ABC', quantity: 2 }] } },
  });
  await render();
  expect(apiService.ensureSession).toHaveBeenCalledTimes(1);
  expect(apiService.getCart).toHaveBeenCalledTimes(1);
  expect(cart.cartItems[0]).toMatchObject({ partNumber: 'ABC', quantity: 2 });
});

test('first cart activity registers before syncing and reuses registration', async () => {
  await render();
  let finishRegistration;
  apiService.ensureSession.mockImplementation(() => new Promise((resolve) => {
    finishRegistration = resolve;
  }));
  let mutation;
  await act(async () => {
    mutation = cart.addToCart({ partNumber: 'ABC', quantity: 1 });
  });
  expect(localStorage.getItem(SESSION_ID_STORAGE_KEY)).toBeTruthy();
  expect(cart.cartItems).toHaveLength(1);
  expect(apiService.addCartItem).not.toHaveBeenCalled();
  await act(async () => {
    finishRegistration({ data: {} });
    await mutation;
    await cart.addToCart({ partNumber: 'DEF', quantity: 1 });
  });
  expect(apiService.ensureSession).toHaveBeenCalledTimes(1);
  expect(apiService.addCartItem).toHaveBeenCalledTimes(2);
  expect(apiService.getCart).not.toHaveBeenCalled();
});

test('waits for auth restoration and loads the authenticated cart without merging', async () => {
  localStorage.setItem(SESSION_ID_STORAGE_KEY, 'existing-session');
  await render({ user: null, loading: true });
  expect(apiService.getCart).not.toHaveBeenCalled();
  expect(apiService.ensureSession).not.toHaveBeenCalled();
  await render({ user: { user_id: 'user-1' }, loading: false });
  expect(apiService.getCart).toHaveBeenCalledTimes(1);
  expect(apiService.mergeCart).not.toHaveBeenCalled();
});

test('signed-in visitors without a session load their cart without creating a session', async () => {
  await render({ user: null, loading: true });
  await render({ user: { user_id: 'user-1' }, loading: false });
  expect(apiService.getCart).toHaveBeenCalledTimes(1);
  expect(apiService.ensureSession).not.toHaveBeenCalled();
  expect(localStorage.getItem(SESSION_ID_STORAGE_KEY)).toBeNull();
});

test('login merges an existing anonymous cart and logout clears only the local mirror', async () => {
  await render();
  await act(async () => {
    await cart.addToCart({ partNumber: 'ABC', quantity: 1 });
  });
  const id = session.sessionId;
  apiService.getCart.mockResolvedValue({
    data: { cart: { items: [{ part_number: 'ABC', quantity: 1 }] } },
  });
  await render({ user: { user_id: 'user-1' }, loading: false });
  expect(apiService.mergeCart).toHaveBeenCalledWith(id);
  expect(cart.cartItems).toHaveLength(1);
  await render();
  expect(cart.cartItems).toEqual([]);
  expect(apiService.getCart).toHaveBeenCalledTimes(1);
});

test('login with no anonymous shopping state fetches the user cart without a merge', async () => {
  await render();
  await render({ user: { user_id: 'user-1' }, loading: false });
  expect(apiService.getCart).toHaveBeenCalledTimes(1);
  expect(apiService.mergeCart).not.toHaveBeenCalled();
  expect(apiService.ensureSession).not.toHaveBeenCalled();
});

test('registration failures remain nonfatal and retry on later shopping activity', async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  apiService.ensureSession.mockRejectedValueOnce(new Error('offline'));
  await render();
  await act(async () => {
    await cart.addToCart({ partNumber: 'ABC', quantity: 1 });
    await cart.addToCart({ partNumber: 'DEF', quantity: 1 });
  });
  expect(apiService.ensureSession).toHaveBeenCalledTimes(2);
  expect(apiService.addCartItem).toHaveBeenCalledTimes(2);
});
