import type { AgentStep } from '../agent/agent.types';
import type { NormalizedPlatformImage } from '../../platform-chat/platform-image.service';

export type GenerationStatus =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled';
export const terminal = (status: GenerationStatus) =>
  ['completed', 'failed', 'cancelled'].includes(status);
export interface GenerationSource {
  id: string;
  kind: 'document' | 'notice' | 'web' | 'image';
  title: string;
  url: string;
  official?: boolean;
}
export interface GenerationError {
  code: string;
  message: string;
}
export interface GenerationInput {
  clientRequestId: string;
  /** Stable per browser conversation, scoped by the authenticated session. */
  conversationId?: string;
  kind: 'chat' | 'regenerate';
  question: string;
  originalAnswerMessageId?: string;
  images: Array<{ id: string; hash: string }>;
}
/** Private execution input, removed atomically on every terminal transition. */
export interface GenerationWork {
  conversationId?: string;
  question: string;
  historyBefore: string;
  images: NormalizedPlatformImage[];
}
export interface GenerationSnapshot {
  generationId: string;
  clientRequestId: string;
  kind: 'chat' | 'regenerate';
  originalAnswerMessageId: string | null;
  status: GenerationStatus;
  userMessageId: string | null;
  answerMessageId: string | null;
  text: string;
  sources: GenerationSource[];
  steps: AgentStep[];
  lastEventId: number;
  error: GenerationError | null;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
  expiresAt: Date | null;
}
export type GenerationEventType =
  | 'status'
  | 'step'
  | 'content'
  | 'sources'
  | 'completed'
  | 'failed'
  | 'cancelled';
