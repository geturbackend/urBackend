import { expect, test, vi, beforeEach } from 'vitest';
import urBackend from '../src/index';

const mockApiKey = 'pk_live_test';
const client = urBackend({ apiKey: mockApiKey });

beforeEach(() => {
  vi.resetAllMocks();
});

test('getAll returns array of typed documents', async () => {
  const mockData = [
    { _id: '1', name: 'Product 1' },
    { _id: '2', name: 'Product 2' },
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve({ success: true, data: { items: mockData, total: 2, page: 1, limit: 50 } }),
    }),
  );

  const items = await client.db.getAll<{ _id: string; name: string }>('products');
  expect(items).toEqual(mockData);
});

test('getAll with query params builds correct query string', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { items: [], total: 0, page: 1, limit: 10 } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  await client.db.getAll('products', {
    page: 2,
    limit: 10,
    sort: 'price:asc',
    populate: 'category',
    filter: { price_gt: 100 }
  });

  const url = fetchMock.mock.calls[0][0] as string;
  const searchParams = new URL(url).searchParams;
  
  expect(searchParams.get('page')).toBe('2');
  expect(searchParams.get('limit')).toBe('10');
  expect(searchParams.get('sort')).toBe('price:asc');
  expect(searchParams.get('populate')).toBe('category');
  expect(searchParams.get('price_gt')).toBe('100');
});

test('getAll forwards Authorization header when token is provided', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { items: [] } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  await client.db.getAll('products', {}, 'user-token');

  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/api/data/products'),
    expect.objectContaining({
      method: 'GET',
      headers: expect.objectContaining({
        Authorization: 'Bearer user-token',
      }),
    }),
  );
});

test('insert returns created document and handles optional token', async () => {
  const payload = { name: 'New Item' };
  const mockCreated = { _id: 'new-id', ...payload };
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: mockCreated }),
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await client.db.insert<{ _id: string; name: string }>('products', payload, 'user-token');
  
  expect(result._id).toBe('new-id');
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/api/data/products'),
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({
        Authorization: 'Bearer user-token',
      }),
    }),
  );
});

test('patch sends PATCH request', async () => {
  const payload = { price: 50 };
  const mockUpdated = { _id: '1', name: 'Original', price: 50 };
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: mockUpdated }),
  });
  vi.stubGlobal('fetch', fetchMock);

  await client.db.patch('products', '1', payload);

  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/api/data/products/1'),
    expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  );
});

test('getOne with populate builds correct query string', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { _id: '1' } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  await client.db.getOne('products', '1', { populate: 'category' });

  const url = fetchMock.mock.calls[0][0] as string;
  expect(url).toContain('?populate=category');
});

test('getOne forwards Authorization header when token is provided', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { _id: '1' } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  await client.db.getOne('products', '1', {}, 'user-token');

  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/api/data/products/1'),
    expect.objectContaining({
      method: 'GET',
      headers: expect.objectContaining({
        Authorization: 'Bearer user-token',
      }),
    }),
  );
});

test('delete returns { deleted: true } and handles token', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { message: 'Document deleted', id: 'id-1' } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await client.db.delete('products', 'id-1', 'admin-token');
  
  expect(result.deleted).toBe(true);
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/api/data/products/id-1'),
    expect.objectContaining({
      method: 'DELETE',
      headers: expect.objectContaining({
        Authorization: 'Bearer admin-token',
      }),
    }),
  );
});

test('count returns total number of documents in a collection', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { count: 42 } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await client.db.count('products');

  expect(result).toBe(42);
  const url = fetchMock.mock.calls[0][0] as string;
  const searchParams = new URL(url).searchParams;
  expect(searchParams.get('count')).toBe('true');
});

test('count with filters builds correct query string', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { count: 7 } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await client.db.count('products', { filter: { status: 'active' } });

  expect(result).toBe(7);
  const url = fetchMock.mock.calls[0][0] as string;
  const searchParams = new URL(url).searchParams;
  expect(searchParams.get('count')).toBe('true');
  expect(searchParams.get('status')).toBe('active');
});

test('count forwards Authorization header when token is provided', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { count: 7 } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  await client.db.count('products', { filter: { status: 'active' } }, 'user-token');

  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/api/data/products'),
    expect.objectContaining({
      method: 'GET',
      headers: expect.objectContaining({
        Authorization: 'Bearer user-token',
      }),
    }),
  );
});

test('count returns 0 when no documents match', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { count: 0 } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await client.db.count('products', { filter: { status: 'deleted' } });

  expect(result).toBe(0);
});

test('getAllPaginated returns items and pagination metadata', async () => {
  const mockItems = [{ _id: '1', name: 'A' }];
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve({
        success: true,
        data: { items: mockItems, total: 25, page: 1, limit: 10, hasMore: true },
      }),
    }),
  );

  const res = await client.db.getAllPaginated<{ _id: string; name: string }>('products', { limit: 10, page: 1 });
  expect(res).toEqual({
    items: mockItems,
    total: 25,
    page: 1,
    limit: 10,
    cursor: null,
    nextCursor: null,
    hasMore: true,
  });
});

test('fetchAllPages iterates until hasMore is false', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve({
        success: true,
        data: { items: [{ _id: '1' }, { _id: '2' }], total: 3, page: 1, limit: 2, hasMore: true },
      }),
    })
    .mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve({
        success: true,
        data: { items: [{ _id: '3' }], total: 3, page: 2, limit: 2, hasMore: false },
      }),
    });
  vi.stubGlobal('fetch', fetchMock);

  const all = await client.db.fetchAllPages<{ _id: string }>('products', {}, undefined, { pageSize: 2 });
  expect(all).toEqual([{ _id: '1' }, { _id: '2' }, { _id: '3' }]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test('findOne returns first matching doc or null', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve({ success: true, data: { items: [{ _id: 'abc', slug: 'hi' }], total: 1, page: 1, limit: 1 } }),
    })
    .mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve({ success: true, data: { items: [], total: 0, page: 1, limit: 1 } }),
    });
  vi.stubGlobal('fetch', fetchMock);

  const found = await client.db.findOne<{ _id: string; slug: string }>('forms', { slug: 'hi' });
  expect(found).toEqual({ _id: 'abc', slug: 'hi' });
  expect(fetchMock.mock.calls[0][0]).toContain('slug=hi');
  expect(fetchMock.mock.calls[0][0]).toContain('limit=1');

  const missing = await client.db.findOne('forms', { slug: 'nope' });
  expect(missing).toBeNull();
});

test('exists returns boolean based on count', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { count: 2 } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  expect(await client.db.exists('forms', { slug: 'hi' })).toBe(true);
});

test('buildQueryString supports operator objects and array values', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { items: [] } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  await client.db.getAll('qr_codes', {
    fields: ['name', 'short_code'],
    filter: {
      total_scans: { gte: 10, $lt: 100 },
      status_in: ['active', 'paused'],
    },
  });

  const sp = new URL(fetchMock.mock.calls[0][0] as string).searchParams;
  expect(sp.get('fields')).toBe('name,short_code');
  expect(sp.get('total_scans_gte')).toBe('10');
  expect(sp.get('total_scans_lt')).toBe('100');
  expect(sp.get('status_in')).toBe('active,paused');
});

test('aggregate posts pipeline to /aggregate endpoint', async () => {
  const pipeline = [{ $group: { _id: '$status', count: { $sum: 1 } } }];
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: [{ _id: 'active', count: 5 }] }),
  });
  vi.stubGlobal('fetch', fetchMock);

  const res = await client.db.aggregate('qr_scans', pipeline, 'tok-1');
  expect(res).toEqual([{ _id: 'active', count: 5 }]);
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/api/data/qr_scans/aggregate'),
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ pipeline }),
      headers: expect.objectContaining({ Authorization: 'Bearer tok-1' }),
    }),
  );
});

test('increment sends PATCH with $inc operator', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { _id: 'q1', total_scans: 11 } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  const res = await client.db.increment<{ _id: string; total_scans: number }>('qr_codes', 'q1', { total_scans: 1 });
  expect(res.total_scans).toBe(11);
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/api/data/qr_codes/q1'),
    expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ $inc: { total_scans: 1 } }),
    }),
  );
});

test('upsert posts filter and data to /upsert endpoint', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { _id: 'u1', key: 'daily', count: 1 } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  const res = await client.db.upsert('stats', { key: 'daily' }, { count: 1 });
  expect(res._id).toBe('u1');
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/api/data/stats/upsert'),
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ filter: { key: 'daily' }, data: { count: 1 } }),
    }),
  );
});

test('buildQueryString serializes Date filters as ISO strings', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({ success: true, data: { items: [] } }),
  });
  vi.stubGlobal('fetch', fetchMock);

  const since = new Date('2026-12-01T00:00:00.000Z');
  await client.db.getAll('events', { filter: { createdAt_gte: since } });

  const sp = new URL(fetchMock.mock.calls[0][0] as string).searchParams;
  expect(sp.get('createdAt_gte')).toBe('2026-12-01T00:00:00.000Z');
});

test('fetchAllPages strips stale cursor from params', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve({
      success: true,
      data: { items: [{ _id: '1' }], total: 1, page: 1, limit: 10, hasMore: false },
    }),
  });
  vi.stubGlobal('fetch', fetchMock);

  await client.db.fetchAllPages('products', { cursor: 'stale_cursor' } as any, undefined, { pageSize: 10 });
  const sp = new URL(fetchMock.mock.calls[0][0] as string).searchParams;
  expect(sp.get('cursor')).toBeNull();
  expect(sp.get('page')).toBe('1');
});
