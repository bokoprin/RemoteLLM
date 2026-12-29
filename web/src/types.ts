export type SessionState =
  | 'idle'
  | 'queued'
  | 'running'
  | 'waiting'
  | 'stopping'
  | 'complete'
  | 'stopped'
  | 'failed'
  | 'interrupted';

export type SessionKind = 'chat' | 'coding';

export type DispatchMode = 'start' | 'steer' | 'follow_up';

export interface PromptPreset {
  id: string;
  name: string;
  prompt: string;
}

export interface ProjectItem {
  id: string;
  name: string;
  path: string;
}

export interface ModelOption {
  provider: string;
  id: string;
  name: string;
  supportsImage: boolean;
  baseUrl?: string;
  contextWindow?: number | null;
  maxTokens?: number | null;
  reasoning?: boolean;
}

export interface ImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  data: string;
  previewUrl: string;
}

export interface ProjectFileEntry {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  size: number;
}

export interface ProjectFilesResponse {
  path: string;
  entries: ProjectFileEntry[];
  truncated: boolean;
}

export interface ProjectFileContentResponse {
  path: string;
  binary: boolean;
  size: number;
  content: string;
  truncated: boolean;
}

export interface PendingDialog {
  id: string;
  method: 'confirm' | 'select' | 'input' | 'editor';
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  deadline?: number | null;
}

export interface SessionStats {
  tokens?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  } | null;
  cost?: number | null;
  contextUsage?: {
    tokens: number;
    contextWindow: number;
    percent: number;
  } | null;
  userMessages?: number | null;
  assistantMessages?: number | null;
  toolCalls?: number | null;
  totalMessages?: number | null;
}

export interface SessionMetrics {
  phase: 'llm' | 'tool' | 'idle' | 'done';
  llmMs: number;
  toolMs: number;
  toolCount: number;
  activeTool: string | null;
}

export interface SessionSummary {
  id: string;
  project: string;
  title: string;
  state: SessionState;
  updated: string;
  archived: boolean;
  path: string;
  piId: string | null;
  model: string;
  provider: string;
  run: string | null;
  unresolved: boolean;
  cleanupPending: boolean;
  pending: PendingDialog | null;
  canQueue: boolean;
  stats?: SessionStats | null;
  metrics?: SessionMetrics | null;
  kind: SessionKind;
  pinned: boolean;
  webSearch: boolean;
  autoReview: boolean;
  systemPrompt: string;
}

export interface PushStatus {
  subscribed: boolean;
  publicKey?: string;
  error?: string | null;
}

export interface PowerStatus {
  phase: string;
  detail: string;
  model?: string | null;
  time?: string | null;
  active?: boolean;
}

export interface HomeResponse {
  role: 'dev' | 'wake';
  host: string;
  device: string;
  wakeOrigin?: string | null;
  devOrigin?: string | null;
  projects: ProjectItem[];
  sessions: SessionSummary[];
  models?: ModelOption[];
  presets?: PromptPreset[];
  control: boolean;
  manage: boolean;
  projectCreationRoot?: string | null;
  push?: PushStatus;
  power?: PowerStatus | null;
  gpuCanShutdown?: boolean;
}

export interface SessionEvent {
  seq: number;
  time: string;
  kind:
    | 'instruction'
    | 'assistant'
    | 'stream'
    | 'stream_end'
    | 'tool'
    | 'state'
    | 'delivery'
    | 'applied'
    | 'notice'
    | 'model_error'
    | 'dialog'
    | 'dialog_clear'
    | 'metrics';
  body: Record<string, unknown>;
}

export interface HistoryResponse {
  events: SessionEvent[];
  older: boolean;
  more: boolean;
  session: SessionSummary;
}

export interface ReviewFile {
  status: string;
  path: string;
  patch?: string | null;
}

export interface ReviewResponse {
  kind: 'none' | 'git';
  message?: string;
  base?: 'HEAD' | 'index';
  root?: string;
  files?: ReviewFile[];
  truncated?: boolean;
  diff?: string | null;
  staged?: string | null;
}
