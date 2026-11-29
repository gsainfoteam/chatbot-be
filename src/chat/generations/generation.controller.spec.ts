import { EventEmitter } from 'node:events';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { GenerationController } from './generation.controller';
import type { GenerationRepository } from './generation.repository';
import type { GenerationWorker } from './generation.worker';
import type { PlatformImageService } from '../../platform-chat/platform-image.service';
import type { ChatStreamTransport } from '../services/chat-stream.transport';

describe('generation SSE subscriber isolation', () => {
  it('disconnects a slow subscriber without cancelling the generation or retaining a pending event queue', async () => {
    const raw = Object.assign(new EventEmitter(), {
      write: jest.fn(() => false),
      destroy: jest.fn(),
      end: jest.fn(),
      headersSent: true,
      destroyed: false,
      writableEnded: false,
    });
    const repository = {
      replay: jest.fn(async () => ({
        row: { status: 'running', lastEventId: 1 },
        events: [{ eventId: 1, type: 'content', data: { delta: '안내.' } }],
      })),
      cancel: jest.fn(),
    };
    const controller = new GenerationController(
      repository as unknown as GenerationRepository,
      {} as PlatformImageService,
      {} as GenerationWorker,
      { prepareSse: jest.fn() } as unknown as ChatStreamTransport,
    );
    await controller.events(
      { sessionId: 'session', widgetKeyId: 'key' },
      'generation',
      undefined,
      { headers: {} } as FastifyRequest,
      { raw } as unknown as FastifyReply,
    );
    expect(raw.destroy).toHaveBeenCalledTimes(1);
    expect(repository.replay).toHaveBeenCalledTimes(1);
    expect(repository.cancel).not.toHaveBeenCalled();
    expect(raw.listenerCount('close')).toBe(0);
  });
});
