import { EventEmitter } from 'node:events';
import { NotFoundException } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { GenerationController } from './generation.controller';
import type { GenerationRepository } from './generation.repository';
import type { GenerationWorker } from './generation.worker';
import type { PlatformImageService } from '../../platform-chat/platform-image.service';
import type { ChatStreamTransport } from '../services/chat-stream.transport';

describe('generation SSE subscriber isolation', () => {
  const finished = {
    row: { status: 'completed', lastEventId: 0 },
    events: [],
  };
  function fixture(replay = jest.fn(async () => finished)) {
    const repository = { replay };
    const transport = {
      prepareSse: jest.fn((reply) => {
        reply.raw.headersSent = true;
      }),
    };
    const controller = new GenerationController(
      repository as unknown as GenerationRepository,
      {} as PlatformImageService,
      {} as GenerationWorker,
      transport as unknown as ChatStreamTransport,
    );
    const connect = (sessionId = 'session') => {
      const raw = Object.assign(new EventEmitter(), {
        write: jest.fn(() => true),
        destroy: jest.fn(),
        end: jest.fn(),
        headersSent: false,
        destroyed: false,
        writableEnded: false,
      });
      const reply = { raw, header: jest.fn() };
      const request = controller.events(
        { sessionId, widgetKeyId: 'key' },
        'generation',
        undefined,
        { headers: {} } as FastifyRequest,
        reply as unknown as FastifyReply,
      );
      return { request, reply, raw };
    };
    return { connect, repository, transport };
  }

  it.each([
    { limit: 4, session: () => 'same-session' },
    { limit: 128, session: (i: number) => `session-${i}` },
  ])(
    'reserves all $limit slots before replay and rejects excess opens without replaying',
    async ({ limit, session }) => {
      let release!: () => void;
      const pending = new Promise<void>((resolve) => (release = resolve));
      const replay = jest.fn(async () => {
        await pending;
        return finished;
      });
      const { connect } = fixture(replay);
      const connections = Array.from({ length: limit }, (_, i) =>
        connect(session(i)),
      );
      try {
        const extra = connect(session(limit));
        await expect(extra.request).rejects.toMatchObject({
          status: 429,
          response: { code: 'SUBSCRIPTION_LIMIT' },
        });
        expect(extra.reply.header).toHaveBeenCalledWith('Retry-After', '1');
        expect(replay).toHaveBeenCalledTimes(limit);
      } finally {
        release();
        await Promise.all(connections.map(({ request }) => request));
      }
      await expect(connect(session(0)).request).resolves.toBeUndefined();
      expect(replay).toHaveBeenCalledTimes(limit + 1);
    },
  );

  it('releases reservations on initial replay errors and leaves the HTTP response open for the error handler', async () => {
    const error = new NotFoundException('Generation not found');
    const replay = jest.fn(async () => finished).mockRejectedValue(error);
    const { connect, transport } = fixture(replay);
    for (let i = 0; i < 5; i++) {
      const connection = connect();
      await expect(connection.request).rejects.toBe(error);
      expect(connection.raw.end).not.toHaveBeenCalled();
      expect(connection.raw.listenerCount('close')).toBe(0);
    }
    expect(transport.prepareSse).not.toHaveBeenCalled();
    replay.mockResolvedValue(finished);
    await expect(connect().request).resolves.toBeUndefined();
  });

  it('does not start SSE after a disconnect during initial replay and releases its slot', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const { connect, transport, repository } = fixture(
      jest.fn(async () => {
        await pending;
        return finished;
      }),
    );
    const connections = Array.from({ length: 4 }, () => connect());
    connections[0].raw.emit('close');
    try {
      const reconnect = connect();
      await expect(reconnect.request).rejects.toMatchObject({
        status: 429,
        response: { code: 'SUBSCRIPTION_LIMIT' },
      });
      expect(reconnect.reply.header).toHaveBeenCalledWith('Retry-After', '1');
      expect(repository.replay).toHaveBeenCalledTimes(4);
    } finally {
      release();
      await Promise.all(connections.map(({ request }) => request));
    }
    expect(transport.prepareSse).toHaveBeenCalledTimes(3);
    expect(connections[0].raw.listenerCount('close')).toBe(0);

    let releaseReconnections!: () => void;
    const pendingReconnections = new Promise<void>(
      (resolve) => (releaseReconnections = resolve),
    );
    repository.replay.mockImplementation(async () => {
      await pendingReconnections;
      return finished;
    });
    const reconnections = Array.from({ length: 4 }, () => connect());
    const settled = Promise.allSettled(
      reconnections.map(({ request }) => request),
    );
    try {
      const extra = connect();
      await expect(extra.request).rejects.toMatchObject({
        status: 429,
        response: { code: 'SUBSCRIPTION_LIMIT' },
      });
      expect(extra.reply.header).toHaveBeenCalledWith('Retry-After', '1');
    } finally {
      releaseReconnections();
      await settled;
    }
    expect((await settled).map(({ status }) => status)).toEqual(
      Array(4).fill('fulfilled'),
    );
    expect(repository.replay).toHaveBeenCalledTimes(8);
    expect(transport.prepareSse).toHaveBeenCalledTimes(7);
  });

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
