/**
 * OpenAI-compatible chat completions 메시지 형식
 */
export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  name?: string;
  tool_calls?: LlmToolCall[];
}

/**
 * 멀티모달 요청의 content 파트
 */
type LlmContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

/**
 * 요청 메시지 형식. 응답 메시지(LlmMessage)의 content는 항상 문자열입니다.
 */
export interface LlmRequestMessage extends Omit<LlmMessage, 'content'> {
  content: string | LlmContentPart[] | null;
}

/**
 * Function calling tool call 형식
 */
export interface LlmToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string; // JSON string
  };
}

/**
 * OpenAI-compatible chat completions 요청 형식
 */
export interface LlmRequest {
  model: string;
  messages: LlmRequestMessage[];
  tools?: LlmTool[];
  tool_choice?:
    | 'auto'
    | 'none'
    | 'required'
    | { type: 'function'; function: { name: string } };
  parallel_tool_calls?: boolean;
  temperature?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  reasoning_effort?: 'low' | 'medium' | 'high';
  stream?: boolean;
  stream_options?: {
    include_usage?: boolean;
  };
}

export interface LlmTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: string;
      properties?: Record<string, any>;
      required?: string[];
    };
  };
}

export interface LlmUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

/**
 * OpenAI-compatible chat completions 응답 형식
 */
export interface LlmResponse {
  id: string;
  model: string;
  choices: Array<{
    index: number;
    message: LlmMessage;
    finish_reason: 'stop' | 'length' | 'tool_calls' | null;
  }>;
  usage?: LlmUsage;
}

/** 검색 근거의 공통 형식. Google grounding과 Responses 인용을 문장/출처 매핑으로 정규화한다. */
export type GoogleSearchGrounding = {
  queries: string[];
  /** uri는 제공자의 리다이렉트 또는 원문 URL이다. */
  chunks: Array<{ uri: string; title: string }>;
  supports: Array<{ text: string; chunkIndices: number[] }>;
  /** 구글 검색 추천 칩 HTML. 그라운딩 이용 조건상 결과와 함께 보여줘야 할 수 있다. */
  searchEntryPointHtml?: string;
};

export type GroundedSearchResponse = {
  content: string;
  finishReason?: string | null;
  /** 모델이 검색하지 않았거나 프로바이더가 메타데이터를 주지 않으면 null */
  grounding: GoogleSearchGrounding | null;
  usage?: LlmUsage;
};

/** 용도별 모델 티어 (light: 선별, normal: 단순 응답, heavy: 최종 답변) */
export type LlmModelType = 'light' | 'normal' | 'heavy';

export type LlmToolResult = {
  tool_call_id: string;
  name: string;
  content: string;
};
