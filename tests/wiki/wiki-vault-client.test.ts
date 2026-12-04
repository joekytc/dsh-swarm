import { describe, it, expect, vi, afterEach } from 'vitest';
import { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';

function mockFetch(status: number, body: unknown) {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  })));
}

describe('WikiVaultClient', () => {
  afterEach(() => vi.unstubAllGlobals());
  const cfg = { baseUrl: 'http://kb.example.local:3000', pagePrefix: 'projects/' };

  it('reads a page', async () => {
    mockFetch(200, { path: 'projects/x', rawMd: '# X' });
    const client = new WikiVaultClient(() => cfg);
    const page = await client.read('projects/x');
    expect(page.rawMd).toBe('# X');
  });
  it('normalizes a singleton path array returned by wiki-server', async () => {
    mockFetch(200, { path: ['projects/x'], rawMd: '# X' });
    await expect(new WikiVaultClient(() => cfg).read('projects/x')).resolves.toEqual({ path: 'projects/x', rawMd: '# X' });
  });
  it.each([[], ['projects/x', 'projects/y'], [42], null])('rejects invalid readback path %j', async path => {
    mockFetch(200, { path, rawMd: '# X' });
    await expect(new WikiVaultClient(() => cfg).read('projects/x')).rejects.toMatchObject({ code: 'kb-rejected' });
  });
  it('searches', async () => {
    mockFetch(200, { query: 'q', results: [{ path: 'p', title: 't', score: 1 }] });
    const client = new WikiVaultClient(() => cfg);
    const r = await client.search('kb');
    expect(r[0].path).toBe('p');
  });
  it('writes a page with pagePrefix check', async () => {
    mockFetch(200, { path: 'projects/x' });
    const client = new WikiVaultClient(() => cfg);
    await expect(client.write('projects/x', 'content')).resolves.toEqual({ path: 'projects/x' });
  });
  it('throws WikiError on unreachable', async () => {
    mockFetch(503, {});
    const client = new WikiVaultClient(() => cfg);
    await expect(client.read('projects/x')).rejects.toMatchObject({ code: 'kb-unreachable' });
  });
  it('aborts an in-flight write when the caller signal is cancelled', async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      requestSignal = init?.signal as AbortSignal | undefined;
      return await new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener('abort', () => reject(requestSignal?.reason), { once: true });
      });
    }));
    const client = new WikiVaultClient(() => cfg);
    const pending = client.write('projects/x', 'content', controller.signal);
    controller.abort(new Error('write cancelled'));
    const outcome = await Promise.race([
      pending.then(() => 'resolved', error => `rejected:${error instanceof Error ? error.message : String(error)}`),
      new Promise<string>(resolve => setTimeout(() => resolve('pending'), 0)),
    ]);

    expect(outcome).toBe('rejected:write cancelled');
    expect(requestSignal?.aborted).toBe(true);
  });
  it('search surfaces mtime', async () => {
    mockFetch(200, { query: 'q', results: [{ path: 'p', title: 't', score: 1, mtime: 1700000000000 }] });
    const client = new WikiVaultClient(() => cfg);
    const r = await client.search('kb');
    expect(r[0].mtime).toBe(1700000000000);
  });
});

describe('WikiVaultClient getter 热生效', () => {
  it('构造后改写 getCfg 返回新 baseUrl（无需重建实例）', () => {
    let cfg = { baseUrl: 'http://a', pagePrefix: 'projects/' };
    const c = new WikiVaultClient(() => cfg);
    expect(c.baseUrl).toBe('http://a');
    cfg = { baseUrl: 'http://b', pagePrefix: 'projects/' };
    expect(c.baseUrl).toBe('http://b');
  });
});
