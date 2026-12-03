import { AnswerOutputFilter, safeSources } from './answer-output';

const source = {
  kind: 'notice' as const,
  id: '42',
  title: '장학금 공지',
  url: 'https://ziggle.gistory.me/notice/42',
  opened: true,
};
describe('streamed answer privacy and citations', () => {
  it('masks phone numbers split at every possible boundary', () => {
    for (const phone of [
      '010-1234-5678',
      '+82 10 1234 5678',
      '010 1234 5678',
      '０１０－１２３４－５６７８',
      '𝟘𝟙𝟘-𝟙𝟚𝟛𝟜-𝟝𝟞𝟟𝟠',
      '010\u200b-1234\u200b-5678',
    ]) {
      const text = '담당자 ' + phone + ' 입니다. ' + '후속 설명 '.repeat(60);
      for (let split = 0; split < text.length; split++) {
        const f = new AnswerOutputFilter();
        const result =
          f.push(text.slice(0, split)) +
          f.push(text.slice(split)) +
          f.push('', true);
        expect(result).not.toContain(phone);
        expect(result).toContain('[휴대전화 번호 가림]');
      }
    }
  });
  it('renders only registered citations and records exactly the used sources', () => {
    const f = new AnswerOutputFilter([
      source,
      { ...source, id: '43', url: source.url + '3' },
    ]);
    const result =
      f.push('신청 기간은 내일까지예요. [ci') +
      f.push('te:1] [cite:999]') +
      f.push('', true);
    expect(result).toContain(`[장학금 공지](${source.url})`);
    expect(result).not.toContain('cite:');
    expect(f.usedSources()).toEqual([source]);
  });
  it('preserves unregistered links without adding them to cited sources', () => {
    const f = new AnswerOutputFilter([source]);
    const result = f.push(
      '[학교](https://www.gist.ac.kr) help@gist.ac.kr 062-715-1234',
      true,
    );
    expect(result).toContain('[학교](https://www.gist.ac.kr)');
    expect(result).toContain('help@gist.ac.kr 062-715-1234');
    expect(f.usedSources()).toEqual([]);
  });
  it('rejects unsafe source URLs and sanitizes source titles', () => {
    expect(safeSources([{ ...source, url: 'javascript:alert(1)' }])).toEqual(
      [],
    );
    expect(
      safeSources([{ ...source, title: '연락 010-1234-5678' }])[0].title,
    ).not.toContain('010-1234');
  });
});

describe('low-latency incremental output', () => {
  it.each(['math', 'path', 'with', '[일반 텍스트]'])(
    'preserves ordinary terminal text %s',
    (text) => {
      const f = new AnswerOutputFilter();
      expect([...text].map((c) => f.push(c)).join('') + f.push('', true)).toBe(
        text,
      );
    },
  );
  it('releases a short ordinary sentence immediately', () => {
    expect(
      new AnswerOutputFilter().push('안녕하세요. 바로 안내해 드릴게요.'),
    ).toBe('안녕하세요. 바로 안내해 드릴게요.');
  });
  it('processes a large non-URL delta without quadratic prefix checks', () => {
    const text = 'H'.repeat(100000) + '.';
    const start = performance.now();
    expect(new AnswerOutputFilter().push(text)).toBe(text);
    // Generous margin for CI; the regression takes seconds on this input.
    expect(performance.now() - start).toBeLessThan(1000);
  });
  it.each([
    '연락 900101-1234567 입니다.',
    'abc900101-1234567def',
    'abc20231234def',
    '연락 +82 (0)10 1234 5678 입니다.',
    '명단 20231234, 별도 설명을 아주 길게 합니다. '.repeat(5) +
      '20231235, 20231236 입니다.',
    '일정 [cite:1] 안내입니다.',
    '링크 [학교](https://unverified.example/path) 안내입니다.',
    '링크 https://unverified.example/path 안내입니다.',
    '링크 [학교](https://ziggle.gistory.me/notice/42) 안내입니다.',
  ])(
    'is invariant under every two-chunk split and character chunks: %s',
    (text) => {
      const render = (chunks: string[]) => {
        const filter = new AnswerOutputFilter([source]);
        return (
          chunks.map((c) => filter.push(c)).join('') + filter.push('', true)
        );
      };
      const expected = render([text]);
      for (let at = 0; at <= text.length; at++)
        expect(render([text.slice(0, at), text.slice(at)])).toBe(expected);
      expect(render([...text])).toBe(expected);
      expect(expected).not.toMatch(/900101|1234.?5678|2023123[456]/);
    },
  );
  it('conservatively masks even a single student-ID candidate before a later list exists', () => {
    const f = new AnswerOutputFilter();
    expect(f.push('학번 20231234 입니다.')).toBe('학번 [학번 가림] 입니다.');
  });
  it('bounds unclosed tokens and suppresses their continuation until a safe boundary', () => {
    const f = new AnswerOutputFilter();
    const output =
      f.push('https://' + 'a'.repeat(9000)) +
      f.push('secret.example/path') +
      f.push('\n일반 문장.') +
      f.push('', true);
    expect(output).toBe('[안전하게 표시할 수 없는 긴 항목 생략]\n일반 문장.');
    const unclosed = new AnswerOutputFilter();
    expect(
      unclosed.push('[링크](https://bad') + unclosed.push('', true),
    ).not.toContain('https');
  });
});

describe('standalone answer links', () => {
  it.each([
    [
      'https://example.com)010-1234-5678',
      'https://example.com)[휴대전화 번호 가림]',
    ],
    [
      'https://example.com"010-1234-5678"',
      'https://example.com"[휴대전화 번호 가림]"',
    ],
    [
      "https://example.com'010-1234-5678'",
      "https://example.com'[휴대전화 번호 가림]'",
    ],
    [
      'https://example.com입니다010-1234-5678',
      'https://example.com입니다[휴대전화 번호 가림]',
    ],
    [
      'https://example.com/📚010-1234-5678',
      'https://example.com/📚[휴대전화 번호 가림]',
    ],
    [
      'https://example.com/a_(20231234))010-1234-5678',
      'https://example.com/a_(20231234))[휴대전화 번호 가림]',
    ],
    [`(${source.url})`, `([장학금 공지](${source.url}))`],
    [`${source.url}.`, `[장학금 공지](${source.url}).`],
    [`${source.url}, 다음`, `[장학금 공지](${source.url}), 다음`],
    [
      `${source.url}입니다010-1234-5678`,
      `[장학금 공지](${source.url})입니다[휴대전화 번호 가림]`,
    ],
  ])('separates bare URLs from adjacent prose: %s', (text, expected) => {
    const render = (chunks: string[]) => {
      const filter = new AnswerOutputFilter([source]);
      const output =
        chunks.map((chunk) => filter.push(chunk)).join('') +
        filter.push('', true);
      expect(filter.usedSources()).toEqual(
        text.includes(source.url) ? [source] : [],
      );
      return output;
    };
    expect(render([text])).toBe(expected);
    for (let at = 0; at <= text.length; at++) {
      expect(render([text.slice(0, at), text.slice(at)])).toBe(expected);
    }
    expect(render([...text])).toBe(expected);
  });

  it.each([
    [
      '![안내](https://example.com/image?message=hello)',
      '[안내](https://example.com/image?message=hello)',
    ],
    [
      '안내 !!![그림](https://example.com/image)입니다.',
      '안내 [그림](https://example.com/image)입니다.',
    ],
    [
      '![문의 [010-1234-5678]](http://example.com/20231234 "20241234")010-1234-5678',
      '[문의 [[휴대전화 번호 가림]]](http://example.com/20231234 "[학번 가림]")[휴대전화 번호 가림]',
    ],
    [`![공지](${source.url})`, `[장학금 공지](${source.url})`],
    [
      '[![그림](https://example.com/image?message=hello)](https://www.gist.ac.kr)',
      '[[그림](https://example.com/image?message=hello)](https://www.gist.ac.kr)',
    ],
    ['안내!', '안내!'],
    ['![일반 텍스트]', '![일반 텍스트]'],
  ])(
    'renders inline images as links across every stream boundary: %s',
    (text, expected) => {
      const render = (chunks: string[]) => {
        const filter = new AnswerOutputFilter([source]);
        const output =
          chunks.map((chunk) => filter.push(chunk)).join('') +
          filter.push('', true);
        expect(filter.usedSources()).toEqual(
          text.includes(source.url) ? [source] : [],
        );
        return output;
      };
      expect(render([text])).toBe(expected);
      for (let at = 0; at <= text.length; at++) {
        expect(render([text.slice(0, at), text.slice(at)])).toBe(expected);
      }
      expect(render([...text])).toBe(expected);
    },
  );

  it.each([
    [
      '[문의 [담당자]](https://example.com)010-1234-5678 입니다.',
      '[문의 [담당자]](https://example.com)[휴대전화 번호 가림] 입니다.',
    ],
    [
      '[문의 [담당자 [20231234]]](https://example.com/20241234)900101-1234567 입니다.',
      '[문의 [담당자 [[학번 가림]]]](https://example.com/20241234)[주민등록번호 가림] 입니다.',
    ],
    [
      '[https://example.com/20231234](https://www.gist.ac.kr)',
      '[https://example.com/[학번 가림]](https://www.gist.ac.kr)',
    ],
    [
      '[문의 [https://example.com/010-1234-5678]](https://example.com/?ids[]=20231234)20241234',
      '[문의 [https://example.com/[휴대전화 번호 가림]]](https://example.com/?ids[]=20231234)[학번 가림]',
    ],
    [
      '[문의 [담당자]](https://example.com/20231234 "https://example.com/20241234")010-1234-5678',
      '[문의 [담당자]](https://example.com/20231234 "https://example.com/[학번 가림]")[휴대전화 번호 가림]',
    ],
    [
      `[문의 [담당자]](${source.url})010-1234-5678 입니다.`,
      `[장학금 공지](${source.url})[휴대전화 번호 가림] 입니다.`,
    ],
    [
      '[문의 [담당자]](문서\n010-1234-5678 입니다.',
      '문의 [담당자]\n[휴대전화 번호 가림] 입니다.',
    ],
    [
      '[https://example.com/20231234](문서)010-1234-5678',
      'https://example.com/[학번 가림][휴대전화 번호 가림]',
    ],
    [
      '[안내 [문의](https://example.com)010-1234-5678 입니다.]',
      '[안내 [문의](https://example.com)[휴대전화 번호 가림] 입니다.]',
    ],
  ])('masks Markdown labels and surrounding prose: %s', (text, expected) => {
    const render = (chunks: string[]) => {
      const filter = new AnswerOutputFilter([source]);
      const output =
        chunks.map((chunk) => filter.push(chunk)).join('') +
        filter.push('', true);
      expect(filter.usedSources()).toEqual(
        text.includes(source.url) ? [source] : [],
      );
      return output;
    };
    expect(render([text])).toBe(expected);
    for (let at = 0; at <= text.length; at++) {
      expect(render([text.slice(0, at), text.slice(at)])).toBe(expected);
    }
    expect(render([...text])).toBe(expected);
  });

  it.each([
    'GIST 도서관 공식 홈페이지 주소는 https://library.gist.ac.kr 입니다.',
    'GIST 도서관 공식 홈페이지 주소는 [도서관](https://library.gist.ac.kr/)',
    'http://library.gist.ac.kr/',
    '<HTTPS://library.gist.ac.kr/>',
    'https://example.com/20231234?from=20260101&to=20261231#20241234',
    '[신청](https://example.com/20231234?from=20260101&to=20261231#20241234)',
    'https://example.com/?ids[]=20231234',
    'https://example.com/?ids[0]=20231234&ids[1]=20241234',
    'https://example.com/?ids[nested[0]]=20231234',
    '<https://[::1]/?ids[]=20231234>',
    '[신청](https://example.com/?ids[]=20231234)',
    '[안내](https://example.com/도서관/20231234)',
    'https://example.com/path_(20231234)',
    'https://example.com/path.,',
  ])('preserves links across every stream boundary: %s', (text) => {
    // Both the direct path (no sources) and agent path permit standalone links.
    for (const sources of [[], [source]]) {
      const render = (chunks: string[]) => {
        const filter = new AnswerOutputFilter(sources);
        const output =
          chunks.map((chunk) => filter.push(chunk)).join('') +
          filter.push('', true);
        expect(filter.usedSources()).toEqual([]);
        return output;
      };
      for (let at = 0; at <= text.length; at++) {
        expect(render([text.slice(0, at), text.slice(at)])).toBe(text);
      }
      expect(render([...text])).toBe(text);
    }
  });

  it.each(['"', "'"])(
    'masks personal info in a %s-quoted Markdown title across every stream boundary',
    (quote) => {
      const url = 'https://example.com/20231234?ids[]=20241234';
      const text = `[문의](${url} ${quote}연락 010-1234-5678 학번 20231234 주민 900101-1234567${quote})`;
      const expected = `[문의](${url} ${quote}연락 [휴대전화 번호 가림] 학번 [학번 가림] 주민 [주민등록번호 가림]${quote})`;
      const render = (chunks: string[]) => {
        const filter = new AnswerOutputFilter();
        return (
          chunks.map((chunk) => filter.push(chunk)).join('') +
          filter.push('', true)
        );
      };
      for (let at = 0; at <= text.length; at++) {
        expect(render([text.slice(0, at), text.slice(at)])).toBe(expected);
      }
      expect(render([...text])).toBe(expected);
    },
  );

  it('stops URL protection at unmatched closing brackets and masks following prose', () => {
    const text =
      '[https://example.com/?ids[]=20231234]20241234 ' +
      'https://example.com/>20251234 <https://example.com/>010-1234-5678';
    const expected =
      '[https://example.com/?ids[]=20231234][학번 가림] ' +
      'https://example.com/>[학번 가림] <https://example.com/>[휴대전화 번호 가림]';
    const render = (chunks: string[]) => {
      const filter = new AnswerOutputFilter();
      return (
        chunks.map((chunk) => filter.push(chunk)).join('') +
        filter.push('', true)
      );
    };
    for (let at = 0; at <= text.length; at++) {
      expect(render([text.slice(0, at), text.slice(at)])).toBe(expected);
    }
    expect(render([...text])).toBe(expected);
  });

  it('masks personal info in labels and prose while preserving URL IDs', () => {
    const text =
      '[학번 20231234 연락 010-1234-5678](https://example.com/20231234)' +
      ' 연락 010-1234-5678 학번 20231234 입니다.';
    for (let at = 0; at <= text.length; at++) {
      const filter = new AnswerOutputFilter();
      const output =
        filter.push(text.slice(0, at)) +
        filter.push(text.slice(at)) +
        filter.push('', true);
      expect(output).toBe(
        '[학번 [학번 가림] 연락 [휴대전화 번호 가림]](https://example.com/20231234)' +
          ' 연락 [휴대전화 번호 가림] 학번 [학번 가림] 입니다.',
      );
    }
  });

  it('keeps registered links and citation source tracking', () => {
    const filter = new AnswerOutputFilter([source]);
    const output = filter.push(
      `[공지](${source.url}) ${source.url} [cite:1] https://library.gist.ac.kr`,
      true,
    );
    expect(output).toBe(
      `[장학금 공지](${source.url}) `.repeat(3) + 'https://library.gist.ac.kr',
    );
    expect(filter.usedSources()).toEqual([source]);
  });

  it('resolves citations outside nested labels without leaking internal placeholders', () => {
    const text =
      '[문의 [cite:1] [https://example.com/20231234]](https://example.com/20241234)' +
      ' [cite:1]';
    const expected =
      '[문의  [https://example.com/[학번 가림]]](https://example.com/20241234)' +
      ` [장학금 공지](${source.url})`;
    const render = (chunks: string[]) => {
      const filter = new AnswerOutputFilter([source]);
      const output =
        chunks.map((chunk) => filter.push(chunk)).join('') +
        filter.push('', true);
      expect(filter.usedSources()).toEqual([source]);
      return output;
    };
    for (let at = 0; at <= text.length; at++) {
      expect(render([text.slice(0, at), text.slice(at)])).toBe(expected);
    }
    expect(render([...text])).toBe(expected);
  });
});

describe('malformed links and citation privacy', () => {
  it.each(['[안내](문서\n정상 문단입니다.', '[안내](문서\n정상 문단)입니다.'])(
    'preserves the paragraph after an unclosed link across every chunk boundary',
    (text) => {
      for (let at = 0; at <= text.length; at++) {
        const filter = new AnswerOutputFilter();
        const result =
          filter.push(text.slice(0, at)) +
          filter.push(text.slice(at)) +
          filter.push('', true);
        expect(result).toBe(text.replace('[안내](문서', '안내'));
      }
    },
  );
  it('masks student IDs in citation labels without altering URLs or attribution', () => {
    const filter = new AnswerOutputFilter([
      { ...source, title: '선발 20231234 안내' },
    ]);
    const result = filter.push('[cite:1]', true);
    expect(result).not.toContain('20231234');
    expect(result).toContain('학번 가림');
    expect(result).toContain('](' + source.url + ')');
    expect(filter.usedSources()).toHaveLength(1);
  });
});
