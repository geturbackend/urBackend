import { expect, test, vi, beforeEach } from 'vitest';
import urBackend from '../src/index';

const mockApiKey = 'sk_live_test';
const client = urBackend({ apiKey: mockApiKey });

beforeEach(() => {
  vi.resetAllMocks();
});

test('send() sends POST request to mail endpoint', async () => {
  const payload = {
    to: 'user@example.com',
    templateName: 'welcome',
    variables: { name: 'Test', projectName: 'Acme', appUrl: 'https://acme.com' },
  };
  
  const mockResponse = {
    success: true,
    data: { id: 'msg_1', provider: 'default', monthlyUsage: 1, monthlyLimit: 100 },
    message: 'Sent'
  };

  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(mockResponse),
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await client.mail.send(payload);
  
  expect(result).toEqual(mockResponse.data);
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/api/mail/send'),
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  );
});

test('send() supports direct-send payloads', async () => {
  const payload = {
    to: 'user@example.com',
    subject: 'Hello',
    text: 'Direct send body',
  };

  const mockResponse = {
    success: true,
    data: { id: 'msg_2', provider: 'default', monthlyUsage: 2, monthlyLimit: 100 },
    message: 'Sent',
  };

  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(mockResponse),
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await client.mail.send(payload);

  expect(result).toEqual(mockResponse.data);
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/api/mail/send'),
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  );
});

test('sendBatch() posts array payload to /api/mail/send-batch', async () => {
  const payloads = [
    { to: 'a@example.com', subject: 'Hi A', text: 'Hello A' },
    { to: 'b@example.com', subject: 'Hi B', text: 'Hello B' },
  ];
  const mockResponse = { success: true, data: [{ id: 'm1' }, { id: 'm2' }], message: 'Dispatched' };
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(mockResponse),
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await client.mail.sendBatch(payloads);
  expect(result).toEqual(mockResponse.data);
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/api/mail/send-batch'),
    expect.objectContaining({ method: 'POST', body: JSON.stringify(payloads) }),
  );
});

test('getLogs() and getLog() call /api/mail/logs endpoints', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve({ success: true, data: { items: [{ _id: 'l1', to: 'a@example.com' }], total: 1, page: 2, limit: 20 } }),
    })
    .mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve({ success: true, data: { id: 're_123', last_event: 'delivered' } }),
    });
  vi.stubGlobal('fetch', fetchMock);

  const logs = await client.mail.getLogs({ page: 2, limit: 20 });
  expect(logs.items).toHaveLength(1);
  expect(fetchMock.mock.calls[0][0]).toContain('/api/mail/logs?page=2&limit=20');

  const status = await client.mail.getLog('re_123');
  expect(status).toEqual({ id: 're_123', last_event: 'delivered' });
  expect(fetchMock.mock.calls[1][0]).toContain('/api/mail/logs/re_123');
});
