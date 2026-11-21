export type SwarmEvent =
  | { kind: 'session_started'; nativeId: string; model: string }
  | { kind: 'user_text'; text: string }
  | { kind: 'assistant_text'; text: string }
  | { kind: 'tool_call'; toolUseId: string; name: string; input: unknown }
  | { kind: 'tool_result'; toolUseId: string; isError: boolean; text: string }
  | { kind: 'turn_done'; isError: boolean; costUsd: number; inputTokens: number; outputTokens: number; errorText?: string }
  | { kind: 'rate_limit'; status: 'allowed' | 'allowed_warning' | 'rejected'; limitType?: string; utilization?: number; resetsAt?: number }
  | { kind: 'permission'; requestId: string; toolName: string; input: unknown; decision?: 'allow' | 'deny' }
  | { kind: 'error'; text: string };

export interface Project { id: number; path: string; name: string; createdAt: number }

export type SessionStatus = 'running' | 'idle' | 'error' | 'stopped';

export interface Session {
  id: number;
  projectId: number;
  character: string;
  provider: 'claude-code';
  nativeId: string | null;
  model: string | null;
  status: SessionStatus;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface StoredEvent { id: number; sessionId: number; ts: number; event: SwarmEvent }

export type Tool = 'claude-code' | 'codex' | 'opencode';

export interface Character {
  name: string;
  tool: Tool;
  model?: string;
  account?: string;
  roles: string[];
  personality: string;
  file: string;
  unsupported: boolean;
}

export interface CharacterError { file: string; message: string }
