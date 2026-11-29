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
});
