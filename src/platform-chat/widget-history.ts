import type { ChatService } from '../chat/services/chat.service';
import { MessageRole } from '../common/dto/chat-message-input.dto';
import type { PlatformHistoryMessage } from './platform-input';

/** Stored messages arrive newest first; reserve the budget for recent context. */
export function widgetHistory(
  previous: ReadonlyArray<
    Pick<
      Awaited<ReturnType<ChatService['getMessagesForContext']>>[number],
      'id' | 'role' | 'content' | 'metadata'
    >
  >,
): PlatformHistoryMessage[] {
  let remaining = 32000;
  const history: PlatformHistoryMessage[] = [];
  for (const message of previous.slice(0, 20)) {
    if (
      message.role !== MessageRole.USER &&
      message.role !== MessageRole.ASSISTANT
    )
      continue;
    const summary = message.metadata?.platform?.imageSummary;
    const content = (
      message.content +
      (typeof summary === 'string' ? '\n[이전 이미지 요약]\n' + summary : '')
    ).slice(0, remaining);
    if (!content) break;
    remaining -= content.length;
    history.push({ id: message.id, role: message.role, content });
  }
  return history.reverse();
}
