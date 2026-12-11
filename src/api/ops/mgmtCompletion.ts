export interface MgmtChatRequest {
  system: string;
  tools: unknown[];
  messages: unknown[];
  maxTokens: number;
}

export interface MgmtChatResponse {
  stopReason: string;
  content: unknown[];
}
