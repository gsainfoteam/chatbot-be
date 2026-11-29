import { widgetHistory } from './widget-history';
import { MessageRole } from '../common/dto/chat-message-input.dto';

describe('stored widget image history', () => {
  it('budgets text and image summaries newest first then restores chronological order', () => {
    const history = widgetHistory([
      {
        id: 'new',
        role: MessageRole.USER,
        content: 'n'.repeat(10000),
        metadata: { platform: { imageSummary: 's'.repeat(10000) } },
      },
      {
        id: 'old',
        role: MessageRole.ASSISTANT,
        content: 'o'.repeat(20000),
        metadata: null,
      },
      {
        id: 'oldest',
        role: MessageRole.USER,
        content: 'discard',
        metadata: null,
      },
    ] as Parameters<typeof widgetHistory>[0]);
    expect(history.map((m) => m.id)).toEqual(['old', 'new']);
    expect(history.reduce((n, m) => n + m.content.length, 0)).toBe(32000);
    expect(history[1].content).toContain('[이전 이미지 요약]');
    expect(history[1].content).toContain('s'.repeat(10000));
  });
});
