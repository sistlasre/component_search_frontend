import axios from 'axios';

// Base API URL - update this with your actual API Gateway URL
const API_BASE_URL = process.env.REACT_APP_NEW_CS_API_URL || '/api';

// Session id lives in localStorage so it survives reloads. Generated lazily
// on first access. Kept stable across logins/logouts (we rotate only on
// explicit reset) so anonymous activity can be merged on login.
export const SESSION_ID_STORAGE_KEY = 'cs_session_id';
const ORDER_TYPES = ["rfqs", "quotes", "sales_orders", "invoices"];

const generateSessionId = () => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
};

export const getExistingSessionId = () => {
  try {
    return localStorage.getItem(SESSION_ID_STORAGE_KEY) || null;
  } catch {
    return null;
  }
};

export const getOrCreateSessionId = () => {
  try {
    let id = localStorage.getItem(SESSION_ID_STORAGE_KEY);
    if (!id) {
      id = generateSessionId();
      localStorage.setItem(SESSION_ID_STORAGE_KEY, id);
    }
    return id;
  } catch {
    // SSR / private-mode fallback
    return generateSessionId();
  }
};

class ApiService {
  constructor() {
    this.api = axios.create({
      baseURL: API_BASE_URL,
      headers: {
        'Content-Type': 'application/json',
      },
    });

    // Request interceptor to add auth token and session header
    this.api.interceptors.request.use(
      (config) => {
        // Skip authorization header when on the register page
        const isOnRegisterPage = window.location.pathname === '/register';

        // Only add token if we're not on the register page
        if (!isOnRegisterPage) {
          const token = localStorage.getItem('token');
          if (token) {
            config.headers.Authorization = `Bearer ${token}`;
          }
        } else {
          // Remove the Authorization header if it already exists
          if (config.headers.Authorization) {
            delete config.headers.Authorization;
          }
        }

        // Reuse shopping state, but do not create it for unrelated requests.
        try {
          const sessionId = getExistingSessionId();
          if (sessionId) {
            config.headers['X-Session-Id'] = sessionId;
          }
        } catch {
          /* ignore */
        }

        return config;
      },
      (error) => {
        return Promise.reject(error);
      }
    );

    // Response interceptor to handle token expiration
    this.api.interceptors.response.use(
      (response) => response,
      (error) => {
        if (error.response?.status === 401) {
          localStorage.removeItem('token');
        }
        return Promise.reject(error);
      }
    );
  }

  setAuthToken(token) {
    if (token) {
      this.api.defaults.headers.common['Authorization'] = `Bearer ${token}`;
    } else {
      delete this.api.defaults.headers.common['Authorization'];
    }
  }

  // Authentication endpoints
  async login(username, password) {
    return this.api.post('/user/signin', { username, password });
  }

  async register(username, password, email='', firstName='', lastName='', parent_user_id='', affiliate_id='') {
    return this.api.post('/user', {
      username,
      password,
      email,
      firstName,
      lastName,
      parent_user_id,
      affiliate_id
    });
  }

  async getUsers(parentUserId = '') {
    const params = parentUserId ? { parentUser: parentUserId } : {};
    return this.api.get('/users', { params });
  }

  async getUser() {
    return this.api.get('/user');
  }

  async updateUser(userId, userData) {
    return this.api.put(`/user/${userId}`, userData);
  }

  async getUserAccess() {
      return this.api.get('/get_user_access');
  }

  async verifyUser(token) {
    return this.api.post('/verify_account', { token });
  }

  async requestPasswordReset(username) {
    return this.api.post('/reset_password', {
      username,
      requestType: 'request'
    });
  }

  async resetPassword(token, password) {
    return this.api.post('/reset_password', {
      token,
      password,
      requestType: 'update'
    });
  }

  // -------------------- Contact Us --------------------
  async submitContactForm(payload) {
    // payload: { name, email, message, company?, phone?, subject?, source? }
    return this.api.post('/contact', payload);
  }

  // -------------------- Inventory Quantities --------------------
  // Fetch per-part quantity + status strings (e.g. "125 can ship today") for
  // a batch of part numbers. Returns { quantities: { part_number: string } };
  // part numbers with no stock are simply omitted.
  async getPartQuantities(partNumbers) {
    return this.api.post('/inventory/quantities', { part_numbers: partNumbers });
  }

  // -------------------- User Inventory Upload --------------------
  // Ask the backend for a presigned PUT URL so the browser can push the
  // user's inventory file (CSV/XLSX) directly to S3. The backend bakes the
  // column mappings, email, and company name into the object's metadata so
  // the admin console can display them later.
  // payload: { email_address, company_name, mpn_field, mfr_field?,
  //            quantity_field?, file_extension, content_type }
  async getUserInventoryUploadUrl(payload) {
    return this.api.post('/user-inventory/upload-url', payload);
  }

  // -------------------- Session --------------------
  async ensureSession() {
    const session_id = getOrCreateSessionId();
    return this.api.post('/session', { session_id });
  }

  // -------------------- Cart --------------------
  async getCart() {
    return this.api.get('/cart');
  }

  async putCart(items) {
    return this.api.put('/cart', { items });
  }

  async addCartItem(item) {
    return this.api.post('/cart/items', item);
  }

  async updateCartItem(partNumber, quantity) {
    return this.api.patch(`/cart/items/${encodeURIComponent(partNumber)}`, { quantity });
  }

  async removeCartItem(partNumber) {
    return this.api.delete(`/cart/items/${encodeURIComponent(partNumber)}`);
  }

  async clearRemoteCart() {
    return this.api.delete('/cart');
  }

  async mergeCart(sessionId) {
    return this.api.post('/cart/merge', { session_id: sessionId });
  }

  // -------------------- Orders & Requests --------------------
  async createOrder({ recordType = 'order', contact, items, notes, purchaseOrder }) {
    return this.api.post('/orders', {
      record_type: recordType,
      contact,
      items,
      notes,
      purchase_order: purchaseOrder,
    });
  }

  async getMyOrders(params = {}) {
    return this.api.get('/orders', { params });
  }

  async getOrder(recordId) {
    return this.api.get(`/orders/${encodeURIComponent(recordId)}`);
  }

  // -------------------- ComponentCRM Contact Documents --------------------
  // Fetch a contact's CRM documents (invoices, quotes, rfqs, sales_orders)
  // by email address. `types` is an optional array of the document types to
  // fetch (defaults to all four server-side); `page` defaults to 1.
  async getContactDocuments(email) {
      const { data: payload } = await this.api.post('/componentcrm/v2/contacts', {
        email_address: email.trim()
      });
      return payload;
  }

  // -------------------- Purchase Order PDF --------------------
  async getPurchaseOrderUploadUrl({ filename } = {}) {
    return this.api.post('/orders/purchase-order-url', {
      filename,
      content_type: 'application/pdf',
    });
  }

  async getPurchaseOrderDownloadUrl(recordId) {
    return this.api.get(`/orders/${encodeURIComponent(recordId)}/purchase-order`);
  }

  // -------------------- Vendor --------------------
  // Vendor profile information (supplier name, address, phone, type, ...).
  async getVendor(vendorId) {
    return this.api.get(`/vendor/${encodeURIComponent(vendorId)}`);
  }

  // Paginated list of a vendor's excess submissions. Shape:
  // { hits, page, pageSize, items: [{ excessNumber, excessName, createdAt }] }
  async getVendorExcess(vendorId, { page = 1 } = {}) {
    return this.api.get(`/vendor/${encodeURIComponent(vendorId)}/excess`, {
      params: { page },
    });
  }

  // Paginated list of a vendor's consignments. Mirrors the excess shape with
  // consignmentNumber/consignmentName. NOTE: the API responds 404 (rather than
  // an empty list) when the vendor has no consignments at all.
  async getVendorConsignment(vendorId, { page = 1 } = {}) {
    return this.api.get(`/vendor/${encodeURIComponent(vendorId)}/consignment`, {
      params: { page },
    });
  }

  // Paginated line items for a single excess submission.
  async getVendorExcessLines(vendorId, excessNumber, { page = 1 } = {}) {
    return this.api.get(
      `/vendor/${encodeURIComponent(vendorId)}/excess/${encodeURIComponent(excessNumber)}`,
      { params: { page } }
    );
  }

  // Paginated line items for a single consignment.
  async getVendorConsignmentLines(vendorId, consignmentNumber, { page = 1 } = {}) {
    return this.api.get(
      `/vendor/${encodeURIComponent(vendorId)}/consignment/${encodeURIComponent(consignmentNumber)}`,
      { params: { page } }
    );
  }

  // Previous RFQs for a part number, relative to an upload date.
  // Returns { hits, page, pageSize, items: [...] }. `mpn` is passed raw here -
  // axios encodes query params, so pre-encoding would double-escape it.
  async getVendorPreviousRfqs(mpn, uploadDate, { page = 1 } = {}) {
    return this.api.get('/vendor/rfqs/previous', {
      params: { mpn, uploadDate, page },
    });
  }

  // Previous Quotes for a part number, relative to an upload date.
  async getVendorPreviousQuotes(mpn, uploadDate, { page = 1 } = {}) {
    return this.api.get('/vendor/quotes/previous', {
      params: { mpn, uploadDate, page },
    });
  }

  /**
   * Convenience: obtain a presigned URL, PUT the file to S3, and return the
   * `purchase_order` payload to attach to an order.
   */
  async uploadPurchaseOrderPdf(file) {
    if (!file) throw new Error('File is required');
    if (file.type !== 'application/pdf') {
      throw new Error('Purchase order must be a PDF');
    }
    const { data } = await this.getPurchaseOrderUploadUrl({ filename: file.name });
    await axios.put(data.presigned_url, file, {
      headers: { 'Content-Type': 'application/pdf' },
    });
    return {
      key: data.upload_key,
      bucket: data.bucket,
      filename: file.name,
    };
  }
}

export const apiService = new ApiService();
