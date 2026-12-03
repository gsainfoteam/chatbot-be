// Synthetic grounded-answer benchmark; no database reads or writes.
// node scripts/benchmark-reasoning.cjs [repetitions=3] [simple|complex]
const { readFileSync } = require('node:fs');
const { parseEnv } = require('node:util');
const env = { ...parseEnv(readFileSync('.env', 'utf8')), ...process.env };
const model = env.LETSUR_AI_GATEWAY_MODEL_HEAVY;
const profile = process.argv[3] || 'simple';
const messages = [
  { role: 'system', content: '테스트용 가상 도서관 안내입니다. 제공된 규정으로만 한국어로 간결하게 답하세요. 확인되지 않은 사실은 만들지 마세요. 대상별 권수와 기간을 구분하세요.' },
  { role: 'user', content: '학부생인데 책 8권을 20일 동안 빌릴 수 있어? 연장 방법도 알려줘.' },
  { role: 'system', content: '[테스트용 가상 도서관 규정; 실제 학교 정보 아님]\n학부생 대출: 최대 7권, 14일. 대학원생: 최대 10권, 30일. 연장: 홈페이지 로그인 후 대출 현황에서 1회, 7일 연장 가능. 예약된 도서는 연장 불가. 연체 중에는 신규 대출 불가.' },
];
if (profile === 'complex') {
  messages[1].content = '학부생이고 책 6권을 빌리고 있어. 일반 도서 2권, 단기대출 1권, 예약된 책 1권을 추가하려고 해. 20일간 전부 이용하려면 무엇을 반납하고 무엇을 연장해야 해? 규정 변경 전후도 구분하고 정확히 알 수 없는 조건은 질문해줘.';
  messages[2].content += '\n2026년 12월 1일 시행 개정: 학부생은 일반 도서 9권까지, 기본 14일. 구 규정의 7권 한도만 대체한다. 단기대출은 일반 도서 권수와 별도로 1권까지 3일, 연장 불가. 다른 사람이 예약한 책은 대출 중인 사람이 연장할 수 없다. 예약 도서도 일반 도서 한도에 포함한다. 특별 프로그램 참가자는 2권 추가 가능하지만 학부생 단기대출에는 적용하지 않는다. 11월 30일 이전 대출의 경과 조치는 자료에 없다. 이용일은 2026년 12월 1일이다. 현재 대출 중인 6권의 종류와 대출일은 알려지지 않았다.\n' + Array.from({length: 50}, (_, i) => `참고 ${i + 1}: 자료실 ${i + 1}은 평일 9시에서 18시까지 운영하며 좌석은 ${20 + i}개다. 이 정보는 대출 조건과 무관하다.`).join('\n');
} else if (profile !== 'simple') throw new Error('profile must be simple or complex');
async function run(effort, round) {
  const started = performance.now();
  let firstContentMs, text = '', usage, finishReason, responseModel;
  const response = await fetch(env.LETSUR_AI_GATEWAY_BASE_URL.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.LETSUR_AI_GATEWAY_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, max_completion_tokens: 2000, stream: true, stream_options: { include_usage: true }, ...(effort === 'default' ? {} : { reasoning_effort: effort }) }),
    signal: AbortSignal.timeout(90000),
  });
  if (!response.ok) { console.log(JSON.stringify({ round, effort, status: response.status })); await response.body?.cancel(); return; }
  let pending = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    const lines = pending.split('\n'); pending = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      const event = JSON.parse(raw);
      responseModel = event.model ?? responseModel;
      if (event.usage) usage = event.usage;
      const choice = event.choices?.[0];
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (choice?.delta?.content) { firstContentMs ??= Math.round(performance.now() - started); text += choice.delta.content; }
    }
  }
  console.log(JSON.stringify({ round, profile, effort, model, responseModel, firstContentMs, totalMs: Math.round(performance.now() - started), finishReason, usage, text }));
}
(async () => {
  const rounds = Number(process.argv[2] || 3);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw new Error('repetitions must be 1–10');
  for (let round = 0; round < rounds; round++) {
    // Alternate ordering to reduce warm-cache/time-of-run bias.
    for (const effort of round % 2 ? ['low', 'default'] : ['default', 'low']) {
      try { await run(effort, round + 1); }
      catch (error) { console.log(JSON.stringify({ round: round + 1, effort, error: error.name })); }
    }
  }
})();
