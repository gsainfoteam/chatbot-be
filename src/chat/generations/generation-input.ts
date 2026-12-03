import { BadRequestException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { createHash } from 'node:crypto';
import {
  parsePlatformPayload,
  type PlatformImageFile,
} from '../../platform-chat/platform-input';
import type { GenerationInput } from './generation.types';

export function parseGenerationInput(
  payload: unknown,
  files: PlatformImageFile[],
  sessionId: string,
): GenerationInput {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw new BadRequestException('Expected an object');
  const p = payload as Record<string, unknown>;
  if (
    Object.keys(p).some(
      (k) =>
        ![
          'clientRequestId',
          'conversationId',
          'kind',
          'question',
          'images',
          'originalAnswerMessageId',
        ].includes(k),
    )
  )
    throw new BadRequestException('Unknown field');
  if (
    p.conversationId !== undefined &&
    (typeof p.conversationId !== 'string' || !isUUID(p.conversationId))
  )
    throw new BadRequestException('conversationId must be a UUID');
  if (
    typeof p.clientRequestId !== 'string' ||
    !isUUID(p.clientRequestId) ||
    (p.kind !== 'chat' && p.kind !== 'regenerate')
  )
    throw new BadRequestException(
      'clientRequestId (UUID) and kind are required',
    );
  if (
    p.kind === 'regenerate'
      ? typeof p.originalAnswerMessageId !== 'string' ||
        !isUUID(p.originalAnswerMessageId)
      : p.originalAnswerMessageId !== undefined
  )
    throw new BadRequestException('Invalid regeneration target');
  const parsed = parsePlatformPayload(
    { question: p.question, images: p.images },
    p.kind === 'regenerate',
    sessionId,
  );
  if (
    files.length !== parsed.images.length ||
    parsed.images.some(
      (ref) => !files.some((f) => f.id.toLowerCase() === ref.id.toLowerCase()),
    )
  )
    throw new BadRequestException('Image manifest does not match files');
  const images = parsed.images
    .map((ref) => ({
      id: ref.id.toLowerCase(),
      hash: createHash('sha256')
        .update(
          files.find((f) => f.id.toLowerCase() === ref.id.toLowerCase())!.bytes,
        )
        .digest('hex'),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (new Set(images.map((i) => i.id)).size !== images.length)
    throw new BadRequestException('Duplicate image ID');
  return {
    clientRequestId: p.clientRequestId.toLowerCase(),
    ...(typeof p.conversationId === 'string'
      ? { conversationId: p.conversationId.toLowerCase() }
      : {}),
    kind: p.kind,
    question: parsed.question,
    ...(p.originalAnswerMessageId
      ? {
          originalAnswerMessageId: (
            p.originalAnswerMessageId as string
          ).toLowerCase(),
        }
      : {}),
    images,
  };
}
export function generationFingerprint(input: GenerationInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        // Omit for legacy requests so already-accepted fingerprints still match.
        ...(input.conversationId
          ? { conversationId: input.conversationId }
          : {}),
        kind: input.kind,
        question: input.question,
        originalAnswerMessageId: input.originalAnswerMessageId ?? null,
        images: input.images,
      }),
    )
    .digest('hex');
}

export function eventCursor(after: unknown, lastEventId: unknown): number {
  const parse = (value: unknown): number | undefined => {
    if (value === undefined) return undefined;
    if (
      typeof value !== 'string' ||
      !/^\d+$/.test(value) ||
      !Number.isSafeInteger(Number(value))
    )
      throw new BadRequestException('Invalid event cursor');
    return Number(value);
  };
  const query = parse(after),
    header = parse(lastEventId);
  if (query !== undefined && header !== undefined && query !== header)
    throw new BadRequestException('after and Last-Event-ID disagree');
  return query ?? header ?? 0;
}
