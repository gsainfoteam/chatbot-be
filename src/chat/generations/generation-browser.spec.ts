import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createContext, runInContext } from 'node:vm';

function browser() {
  const elements = new Map<
    string,
    { textContent: string; onclick?: () => Promise<void> }
  >();
  const storage = new Map<string, string>();
  const fetch = jest.fn();
  const context = createContext({
    document: {
      querySelector: (id: string) => {
        if (!elements.has(id)) elements.set(id, { textContent: '' });
        return elements.get(id);
      },
    },
    localStorage: {
      getItem: (key: string) => storage.get(key),
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    fetch,
    crypto: { randomUUID },
    TextDecoder,
    location: { reload: jest.fn() },
  });
  const html = readFileSync('test/fixtures/generation-reconnect.html', 'utf8');
  runInContext(html.match(/<script>([\s\S]*?)<\/script>/)![1], context);
  return { context, elements, storage, fetch };
}

describe('browser recovery harness races', () => {
  it('ignores an older cancellation snapshot after a terminal SSE cursor', () => {
    const { context, elements } = browser();
    runInContext(
      "apply({generationId:'g',lastEventId:5,status:'cancelled',text:'partial'}); apply({generationId:'g',lastEventId:4,status:'cancelling',text:''});",
      context,
    );
    expect(elements.get('#status')!.textContent).toBe('cancelled');
    expect(elements.get('#answer')!.textContent).toBe('partial');
    expect(runInContext('last', context)).toBe(5);
  });
  it('preserves the request ID during pending admission and active generation', async () => {
    const { context, elements, storage, fetch } = browser();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    let accept!: (value: unknown) => void;
    fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          accept = resolve;
        }),
    );
    fetch.mockResolvedValueOnce({
      body: { getReader: () => ({ read: async () => ({ done: true }) }) },
    });
    const first = elements.get('#start')!.onclick!();
    const requestId = [...storage.values()][0];
    expect(requestId).toBeTruthy();
    await elements.get('#start')!.onclick!();
    expect([...storage.values()]).toEqual([requestId]);
    expect(fetch).toHaveBeenCalledTimes(1);
    accept({
      ok: true,
      json: async () => ({
        generationId: 'g',
        clientRequestId: requestId,
        lastEventId: 1,
        status: 'queued',
        text: '',
      }),
    });
    await first;
    await elements.get('#start')!.onclick!();
    expect([...storage.values()]).toEqual([requestId]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(runInContext('snapshot.generationId', context)).toBe('g');
  });
  it('reuses an unconfirmed new request after a completed snapshot and a lost response', async () => {
    const { context, elements, storage, fetch } = browser();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    runInContext(
      "apply({generationId:'old',clientRequestId:'old-request',lastEventId:5,status:'completed',text:'previous answer'});",
      context,
    );
    fetch.mockRejectedValueOnce(new Error('acceptance response lost'));
    await elements.get('#start')!.onclick!();
    const requestId = [...storage.values()][0];
    expect(requestId).toBeTruthy();
    expect(runInContext('snapshot.generationId', context)).toBe('old');
    expect(runInContext('pendingAdmission', context)).toBe(requestId);

    fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        generationId: 'new',
        clientRequestId: requestId,
        lastEventId: 1,
        status: 'queued',
        text: '',
      }),
    });
    fetch.mockResolvedValueOnce({
      body: { getReader: () => ({ read: async () => ({ done: true }) }) },
    });
    await elements.get('#start')!.onclick!();
    expect(JSON.parse(fetch.mock.calls[0][1].body).clientRequestId).toBe(
      requestId,
    );
    expect(JSON.parse(fetch.mock.calls[1][1].body).clientRequestId).toBe(
      requestId,
    );
    expect([...storage.values()]).toEqual([requestId]);
    expect(runInContext('snapshot.generationId', context)).toBe('new');
    expect(runInContext('pendingAdmission', context)).toBeUndefined();

    runInContext(
      "apply({...snapshot, lastEventId: 4, status: 'completed'});",
      context,
    );
    fetch.mockRejectedValueOnce(new Error('next acceptance response lost'));
    await elements.get('#start')!.onclick!();
    expect([...storage.values()][0]).not.toBe(requestId);
  });
});
