import { createHash, randomUUID } from 'node:crypto';
import {
  eventCursor,
  generationFingerprint,
  parseGenerationInput,
} from './generation-input';

describe('generation request identity and cursors', () => {
  const session = randomUUID(),
    request = randomUUID(),
    image = randomUUID();
  const payload = {
    clientRequestId: request,
    kind: 'chat',
    question: ' 안내 ',
    images: [{ id: image }],
  };
  const files = [
    { id: image, mimeType: 'image/png', bytes: Buffer.from('image') },
  ];
  it('separates conversations in the fingerprint while retaining legacy retry identity', () => {
    const legacy = parseGenerationInput(payload, files, session);
    const conversationId = randomUUID();
    const scoped = parseGenerationInput(
      { ...payload, conversationId: conversationId.toUpperCase() },
      files,
      session,
    );
    expect(scoped.conversationId).toBe(conversationId);
    expect(generationFingerprint(scoped)).not.toBe(
      generationFingerprint(legacy),
    );
    expect(generationFingerprint(scoped)).not.toBe(
      generationFingerprint({ ...scoped, conversationId: randomUUID() }),
    );
    expect(generationFingerprint(legacy)).toBe(
      createHash('sha256')
        .update(
          JSON.stringify({
            kind: legacy.kind,
            question: legacy.question,
            originalAnswerMessageId: null,
            images: legacy.images,
          }),
        )
        .digest('hex'),
    );
  });
  it.each([null, '', 5, [], {}, 'not-a-uuid'])(
    'rejects invalid conversationId %p',
    (conversationId) => {
      expect(() =>
        parseGenerationInput({ ...payload, conversationId }, files, session),
      ).toThrow('conversationId');
    },
  );
  it('canonicalizes meaningful input independent of JSON order/whitespace and UUID casing', () => {
    const first = parseGenerationInput(payload, files, session);
    const second = parseGenerationInput(
      {
        images: [{ id: image.toUpperCase() }],
        question: '안내',
        kind: 'chat',
        clientRequestId: request.toUpperCase(),
      },
      files,
      session,
    );
    expect(generationFingerprint(first)).toBe(generationFingerprint(second));
    expect(first.clientRequestId).toBe(second.clientRequestId);
  });
  it('includes file bytes, attachment IDs, target and kind in identity', () => {
    const hash = generationFingerprint(
      parseGenerationInput(payload, files, session),
    );
    expect(
      generationFingerprint(
        parseGenerationInput(
          payload,
          [{ ...files[0], bytes: Buffer.from('different') }],
          session,
        ),
      ),
    ).not.toBe(hash);
    expect(() =>
      parseGenerationInput({ ...payload, history: [] }, files, session),
    ).toThrow();
    expect(() => parseGenerationInput(payload, [], session)).toThrow();
    expect(() =>
      parseGenerationInput(
        {
          ...payload,
          kind: 'regenerate',
          originalAnswerMessageId: randomUUID(),
        },
        files,
        session,
      ),
    ).toThrow();
  });
  it.each([
    { kind: ['chat'] },
    { kind: ['regenerate'] },
    { kind: {} },
    { kind: 1 },
    { kind: null },
    { kind: undefined },
  ])('rejects a non-string kind $kind', ({ kind }) => {
    expect(() =>
      parseGenerationInput({ ...payload, kind }, files, session),
    ).toThrow();
  });
  it('validates both cursor sources before starting SSE', () => {
    expect(eventCursor(undefined, undefined)).toBe(0);
    expect(eventCursor('42', '42')).toBe(42);
    expect(eventCursor(undefined, '42')).toBe(42);
    for (const value of ['-1', '1.5', 'x', '', '9007199254740992', ['1']])
      expect(() => eventCursor(value, undefined)).toThrow();
    expect(() => eventCursor('42', '43')).toThrow();
  });
});
