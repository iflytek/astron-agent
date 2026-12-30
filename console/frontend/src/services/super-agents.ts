import type {
  GenerationModels,
  GenerationOperation,
  ModelCapabilities,
} from '@/types/model';
import {
  type AgentFile,
  type AgentKind,
  type AgentSession,
} from '@/services/agents';
import useSpaceStore from '@/store/space-store';
import http, { getLanguageCode } from '@/utils/http';
import { fetchSseWithContext } from '@/utils/sse-request';

export interface Candidate {
  agentId: number;
  name: string;
  description: string;
  available: boolean;
  unavailableReason?: string;
}

export interface Member extends Candidate {
  responsibility: string;
  timeoutSeconds: number | null;
}

export interface SuperAgent {
  id: number;
  name: string;
  description: string;
  modelId: number | null;
  generationModels?: GenerationModels;
  mediaCapabilities?: ModelCapabilities;
  chatMediaCapabilities?: ModelCapabilities;
  currentGenerationOperations?: GenerationOperation[];
  modelUnavailableReason?: string;
  members: Member[];
  timeoutSeconds: number | null;
  timeoutDefaults: {
    runSeconds: number;
    memberSeconds: number;
  };
  revision: number;
  currentVersionId?: number | null;
  ready: boolean;
  chatReady?: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canPublish: boolean;
}

export interface Draft {
  name: string;
  description: string;
  modelId: number | null;
  generationModels?: GenerationModels;
  members: Member[];
  timeoutSeconds: number | null;
  revision: number;
}

export type RunStatus =
  | 'running'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export interface Dispatch {
  taskId: string;
  agentId: number;
  name: string;
  task: string;
  reason: string;
  status: string;
  dependsOn?: string[];
  hasWorkspace?: boolean;
}

export type MemberActivity = { taskId: string } & (
  | { kind: 'tool'; name?: string }
  | { kind: 'knowledge' | 'limit' }
  | { kind: 'result'; content: string }
);

export interface RoutingMessage {
  id: string;
  content: string;
}

export interface Events {
  run: { id: string; sessionId: string; question?: string };
  dispatch: Dispatch;
  memberActivity: MemberActivity;
  routingMessage: RoutingMessage;
  stage: { stage: string };
  delta: { content?: string };
  error: { code?: string; message?: string };
  end: { id: string; status: RunStatus };
}

export type RunEvent = {
  [K in keyof Events]: { type: K; data: Events[K] };
}[keyof Events];

export interface Run {
  files?: AgentFile[];
  id: string;
  question: string;
  answer: string;
  events: RunEvent[];
  status: RunStatus;
  createdAt: string;
}

const base = '/super-agents';
const item = (id: number) => base + '/' + id;
const sessionPath = (id: number, sid: string) =>
  item(id) + '/sessions/' + encodeURIComponent(sid);
const runPath = (id: number, rid: string) =>
  item(id) + '/runs/' + encodeURIComponent(rid);

export const listSuperAgents = (name: string, page: number, pageSize: number) =>
  http.get<
    unknown,
    { records: SuperAgent[]; total: number; canCreate: boolean }
  >(base, { params: { name, page, pageSize } });

export const getSuperAgent = (id: number) =>
  http.get<unknown, SuperAgent>(item(id));

export const createSuperAgent = (name: string, description: string) =>
  http.post<unknown, SuperAgent>(base, { name, description });

export const saveSuperAgent = (id: number, draft: Draft) =>
  http.put<unknown, SuperAgent>(item(id), {
    ...draft,
    members: draft.members.map(
      ({ agentId, responsibility, timeoutSeconds }) => ({
        agentId,
        responsibility,
        timeoutSeconds,
      })
    ),
  });

export const deleteSuperAgent = (id: number) => http.delete(item(id));

export const listCandidates = (name: string, page: number, pageSize: number) =>
  http.get<unknown, { records: Candidate[]; total: number }>(
    base + '/candidates',
    {
      params: { name, page, pageSize },
    }
  );

export const listRouterModels = () =>
  http.get<unknown, { id: number; name: string }[]>(base + '/models');

export const listSuperAgentSessions = (id: number, kind: AgentKind) =>
  http.get<unknown, AgentSession[]>(item(id) + '/sessions', {
    params: { kind },
  });

export const createSuperAgentSession = (id: number, kind: AgentKind) =>
  http.post<unknown, AgentSession>(item(id) + '/sessions', { kind });

export const deleteSuperAgentSession = (id: number, session: string) =>
  http.delete(sessionPath(id, session));

export const getSuperAgentMessages = (id: number, session: string) =>
  http.get<unknown, Run[]>(sessionPath(id, session) + '/messages');

export const stopSuperAgentRun = (id: number, run: string) =>
  http.post(runPath(id, run) + '/stop');

const streamTurn = async (
  path: string,
  payload: { message: string; files?: string[]; requestId: string } | undefined,
  onEvent: (event: RunEvent) => void,
  signal: AbortSignal
): Promise<void> => {
  let ended = false;
  const { spaceId, spaceType, enterpriseId } = useSpaceStore.getState();
  const context = {
    spaceId,
    spaceType,
    enterpriseId,
    languageCode: getLanguageCode(),
  };
  if (signal.aborted) return;
  await fetchSseWithContext('/console-api' + path, {
    getContext: () => context,
    method: 'POST',
    body: payload ? JSON.stringify(payload) : '{}',
    headers: {
      Accept: 'text/event-stream',
      'Content-Type': 'application/json',
    },
    openWhenHidden: true,
    signal,
    onopen: async response => {
      if (!response.ok) {
        const detail = await response.json().catch(() => null);
        throw new Error(detail?.message || '无法发送消息，请重试');
      }
      if (!response.headers.get('content-type')?.includes('text/event-stream'))
        throw new Error('无法读取执行进度');
    },
    onmessage: ({ event, data }) => {
      if (!data.trim()) return;
      switch (event) {
        case 'run':
        case 'delta':
        case 'dispatch':
        case 'memberActivity':
        case 'routingMessage':
        case 'stage':
        case 'error':
        case 'end':
          ended ||= event === 'end';
          onEvent({ type: event, data: JSON.parse(data) } as RunEvent);
          break;
      }
    },
    onclose: () => {
      if (!ended && !signal.aborted)
        throw new Error('连接已中断，请刷新核对本轮结果');
    },
    onerror: error => {
      throw error;
    },
  });
};

export const streamSuperAgent = (
  id: number,
  session: string,
  payload: { message: string; files?: string[]; requestId: string },
  onEvent: (event: RunEvent) => void,
  signal: AbortSignal
): Promise<void> =>
  streamTurn(sessionPath(id, session) + '/stream', payload, onEvent, signal);

export const summarizeSuperAgentRun = (
  id: number,
  run: string,
  onEvent: (event: RunEvent) => void,
  signal: AbortSignal
): Promise<void> =>
  streamTurn(runPath(id, run) + '/summarize', undefined, onEvent, signal);
