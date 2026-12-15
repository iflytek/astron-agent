import type {
  GenerationModels,
  GenerationOperation,
  ModelCapabilities,
} from '@/types/model';
import http from '@/utils/http';
import { fetchSseWithContext } from '@/utils/sse-request';
import { getLanguageCode } from '@/utils/http';
import useSpaceStore from '@/store/space-store';

export type AgentKind = 'chat' | 'debug';

export interface AgentDefinition {
  id: number;
  botName: string;
  botDesc: string;
  botType?: number | null;
  avatar?: string;
  prompt: string;
  modelId?: number | null;
  mediaCapabilities?: ModelCapabilities;
  chatMediaCapabilities?: ModelCapabilities;
  generationModels?: GenerationModels;
  currentGenerationOperations?: GenerationOperation[];
  model?: string;
  readonly supportContext: boolean;
  readonly supportUpload: boolean;
  tools: number[];
  skills: number[];
  mcpServerIds: number[];
  readonly mcpServerUrls: string[];
  repoIds: number[];
  workflows?: number[];
  readonly legacyDatasetIds?: string[];
  maxLoopCount: number;
  revision?: number;
  currentVersionId?: number | null;
  readonly configuredMcpCount?: number;
  promptType?: number;
  promptSections?: Array<{ key: string; value: string }>;
  favorite?: boolean;
  spaceId?: number | null;
  uid?: string;
  createdAt?: string;
  updatedAt?: string;
}

type AgentResourceSelection = Pick<
  AgentDefinition,
  'tools' | 'skills' | 'mcpServerIds' | 'repoIds' | 'workflows'
>;

export type AgentResourceChanges = Partial<
  Record<keyof AgentResourceSelection, boolean>
>;

/** Omitted references retain their stored configuration; an explicit [] clears them. */
export const buildAgentResourceUpdate = (
  draft: AgentResourceSelection,
  changed: AgentResourceChanges
): Partial<AgentResourceSelection> => ({
  ...(changed.tools ? { tools: draft.tools } : {}),
  ...(changed.skills ? { skills: draft.skills } : {}),
  ...(changed.mcpServerIds ? { mcpServerIds: draft.mcpServerIds } : {}),
  ...(changed.repoIds ? { repoIds: draft.repoIds } : {}),
  ...(changed.workflows ? { workflows: draft.workflows || [] } : {}),
});

export interface AgentResourceOptions {
  models: Array<{ id: number; name: string; provider?: string }>;
  tools: Array<{ id: number; name: string; toolId?: string; version?: string }>;
  mcp: Array<{ id: number; name: string; url?: string }>;
  skills: Array<{ id: number; name: string }>;
  repos: Array<{ id: number; name: string }>;
  workflows?: Array<{ id: number; name: string }>;
}

export interface AgentSession {
  id: string;
  agentId: number;
  kind: AgentKind;
  title: string;
  updatedAt: string;
}

export interface AgentFile {
  id: string;
  name: string;
  size?: number;
  contentType?: string;
  downloadUrl?: string;
  direction?: 'input' | 'output';
  legacy?: boolean;
  available?: boolean;
}

export type AgentRunRecovery = 'answer_only' | 'uncertain';

export interface AgentRun {
  id: string;
  question: string;
  answer: string;
  reasoning?: string;
  events?: Array<Record<string, unknown>>;
  status: 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'running';
  createdAt: string;
  files?: AgentFile[];
  regenerateId?: string | null;
  pendingSteering?: AgentSteering[];
  recovery?: AgentRunRecovery;
}

export interface AgentSteering {
  id: string;
  message: string;
  previousAnswer?: string;
}

export interface AgentMemoryConfig {
  provider: string;
  enabled: boolean;
  autoSearch: boolean;
  hasApiKey: boolean;
  searchTopK: number;
  minScore: number;
}

export interface AgentMemoryItem {
  id: string;
  memory: string;
  score?: number | null;
  metadata?: Record<string, unknown>;
}

export interface AgentStreamHandlers {
  onRun?: (data: { id: string; sessionId: string; question?: string }) => void;
  onDelta?: (data: { content?: string; reasoningContent?: string }) => void;
  onTool?: (data: Record<string, unknown>) => void;
  onKnowledge?: (data: { references?: unknown[] }) => void;
  onSteering?: (data: AgentSteering) => void;
  onError?: (data: { code?: number; message?: string }) => void;
  onEnd?: (data: { id: string; status: AgentRun['status'] }) => void;
}

export const listAgents = (params?: {
  search?: string;
  favorite?: boolean;
  category?: number | string | null;
  page?: number;
  pageSize?: number;
  referenceable?: boolean;
}) =>
  http.get<unknown, { records: AgentDefinition[]; total: number }>('/agents', {
    params: {
      name: params?.search,
      category: params?.category || undefined,
      favorite: params?.favorite || undefined,
      page: params?.page,
      pageSize: params?.pageSize,
      referenceable: params?.referenceable || undefined,
    },
  });

export const getAgent = (id: number | string) =>
  http.get<unknown, AgentDefinition>(`/agents/${id}`);

export const createAgent = (payload: Partial<AgentDefinition>) =>
  http.post<unknown, AgentDefinition>('/agents', payload);

export const updateAgent = (
  id: number | string,
  payload: Partial<AgentDefinition>
) => http.put<unknown, AgentDefinition>(`/agents/${id}`, payload);

export const deleteAgent = (id: number | string) =>
  http.delete(`/agents/${id}`);

export const favoriteAgent = (id: number | string, favorite: boolean) =>
  http.post(`/agents/${id}/favorite`, { favorite });

export const listAgentVersions = (id: number | string) =>
  http.get<unknown, Array<Record<string, unknown>>>(`/agents/${id}/versions`);

export const createAgentVersion = (id: number | string) =>
  http.post<
    unknown,
    Record<string, unknown> & {
      currentVersionId?: number | null;
      approvalRequired?: boolean;
    }
  >(`/agents/${id}/versions`);

export const getAgentResources = (id: number | string) =>
  http.get<unknown, AgentResourceOptions>(`/agents/${id}/resources`);

export const getAgentMemoryConfig = (id: number | string) =>
  http.get<unknown, AgentMemoryConfig>(`/agents/${id}/memory/config`);

export const revealAgentMemoryCredential = (id: number, signal: AbortSignal) =>
  http.post<unknown, { value: string }>(
    `/agents/${id}/memory/credential`,
    {},
    { signal }
  );

export const saveAgentMemoryConfig = (
  id: number | string,
  payload: Partial<AgentMemoryConfig> & { apiKey?: string }
) =>
  http.put<unknown, AgentMemoryConfig>(`/agents/${id}/memory/config`, payload);

export const listAgentMemories = (id: number | string) =>
  http.get<unknown, AgentMemoryItem[]>(`/agents/${id}/memory/items`);

export const addAgentMemory = (id: number | string, memory: string) =>
  http.post(`/agents/${id}/memory/items`, { memory });

export const deleteAgentMemory = (id: number | string, memoryId?: string) =>
  http.delete(`/agents/${id}/memory/items`, {
    params: memoryId ? { memoryId } : undefined,
  });

export const listAgentSessions = (id: number | string, kind: AgentKind) =>
  http.get<unknown, AgentSession[]>(`/agents/${id}/sessions`, {
    params: { kind },
  });

export const createAgentSession = (
  id: number | string,
  kind: AgentKind,
  title?: string
) =>
  http.post<unknown, AgentSession>(`/agents/${id}/sessions`, { kind, title });

export const deleteAgentSession = (id: number | string, sessionId: string) =>
  http.delete(`/agents/${id}/sessions/${sessionId}`);

export const getAgentMessages = (id: number | string, sessionId: string) =>
  http.get<unknown, AgentRun[]>(`/agents/${id}/sessions/${sessionId}/messages`);

export const stopAgentRun = (id: number | string, runId: string) =>
  http.post(`/agents/${id}/runs/${runId}/stop`);

export const steerAgentRun = (
  id: number | string,
  sessionId: string,
  runId: string,
  input: AgentSteering
) =>
  http.post<unknown, AgentSteering>(
    `/agents/${id}/sessions/${sessionId}/runs/${runId}/steering`,
    input
  );

export const uploadAgentFile = (
  id: number | string,
  file: File,
  superAgent = false
) => {
  const form = new FormData();
  form.append('file', file);
  return http.post<unknown, AgentFile>(
    `/${superAgent ? 'super-agents' : 'agents'}/${id}/files`,
    form,
    {
      headers: { 'Content-Type': 'multipart/form-data' },
    }
  );
};

export const streamAgentRun = async (
  id: number | string,
  sessionId: string,
  payload: {
    message: string;
    files?: string[];
    regenerateId?: string;
    requestId?: string;
  },
  handlers: AgentStreamHandlers,
  signal: AbortSignal
): Promise<void> => {
  if (
    payload.requestId !== undefined &&
    (typeof payload.requestId !== 'string' ||
      !payload.requestId.trim() ||
      payload.requestId.length > 128)
  ) {
    throw new Error('请求标识无效');
  }
  let ended = false;
  const scope = useSpaceStore.getState();
  const context = {
    languageCode: getLanguageCode(),
    spaceId: scope.spaceId,
    spaceType: scope.spaceType,
    enterpriseId: scope.enterpriseId,
  };
  if (signal.aborted) return;
  await fetchSseWithContext(
    `/console-api/agents/${id}/sessions/${sessionId}/stream`,
    {
      getContext: () => context,
      method: 'POST',
      body: JSON.stringify(payload),
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      openWhenHidden: true,
      signal,
      onopen: async response => {
        if (!response.ok) {
          const detail = await response.json().catch(() => null);
          throw new Error(
            `Agent stream failed (${response.status})${detail?.message ? `: ${detail.message}` : ''}`
          );
        }
        const type = response.headers.get('content-type') || '';
        if (!type.includes('text/event-stream'))
          throw new Error('Agent stream returned an invalid content type');
      },
      onmessage: event => {
        if (!event.data.trim()) return;
        let data: unknown;
        try {
          data = JSON.parse(event.data);
        } catch {
          throw new Error('Agent stream returned invalid JSON');
        }
        const value = (data && typeof data === 'object' ? data : {}) as Record<
          string,
          unknown
        >;
        switch (event.event) {
          case 'run':
            handlers.onRun?.(
              value as { id: string; sessionId: string; question?: string }
            );
            break;
          case 'delta':
            handlers.onDelta?.(
              value as { content?: string; reasoningContent?: string }
            );
            break;
          case 'tool':
            handlers.onTool?.(value);
            break;
          case 'knowledge':
            handlers.onKnowledge?.(value as { references?: unknown[] });
            break;
          case 'steering':
            if (
              typeof value.id === 'string' &&
              typeof value.message === 'string'
            )
              handlers.onSteering?.(value as unknown as AgentSteering);
            break;
          case 'error':
            handlers.onError?.(value as { code?: number; message?: string });
            break;
          case 'end':
            ended = true;
            handlers.onEnd?.(
              value as { id: string; status: AgentRun['status'] }
            );
            break;
          default:
            break;
        }
      },
      onclose: () => {
        if (!ended && !signal.aborted)
          throw new Error('Agent stream closed before end event');
      },
      onerror: error => {
        throw error;
      },
    }
  );
};

export const selectAgentVersion = (id: number | string, versionId: number) =>
  http.put<
    unknown,
    { approvalRequired?: boolean; currentVersionId?: number | null }
  >(`/agents/${id}/current-version`, { versionId });
