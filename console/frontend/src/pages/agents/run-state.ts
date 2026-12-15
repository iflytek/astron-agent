import type { AgentRun, AgentSteering } from '@/services/agents';

export type RunEvent = { type: string; data: Record<string, unknown> };

export interface PendingAgentRequest {
  sessionId: string;
  message: string;
  attachments: string;
  regenerateId: string | null;
  requestId: string;
  knownRunIds: string[];
  acknowledged: boolean;
}

export function resolveAgentRequest(
  previous: PendingAgentRequest | null,
  next: {
    sessionId: string;
    message: string;
    fileIds: string[];
    regenerateId?: string | null;
    knownRunIds: string[];
  },
  createId: () => string
): PendingAgentRequest {
  const attachments = JSON.stringify(next.fileIds);
  const regenerateId = next.regenerateId ?? null;
  if (
    previous &&
    !previous.acknowledged &&
    previous.sessionId === next.sessionId &&
    previous.message === next.message &&
    previous.attachments === attachments &&
    previous.regenerateId === regenerateId
  ) {
    return previous;
  }
  return {
    sessionId: next.sessionId,
    message: next.message,
    attachments,
    regenerateId,
    requestId: createId(),
    knownRunIds: [...next.knownRunIds],
    acknowledged: false,
  };
}

export function hasPersistedRequest(
  rows: AgentRun[],
  pending: PendingAgentRequest
): boolean {
  const known = new Set(pending.knownRunIds);
  return rows.some(row => {
    if (known.has(row.id)) return false;
    const rowRegenerateId = row.regenerateId ?? null;
    if (pending.regenerateId !== null) {
      return rowRegenerateId === pending.regenerateId;
    }
    if (rowRegenerateId !== null) return false;
    if (row.question.trim() !== pending.message) return false;
    const attachments = JSON.stringify(
      (row.files || [])
        .filter(file => file.direction !== 'output')
        .map(file => file.id)
    );
    return attachments === pending.attachments;
  });
}

export function mergeStreamRun(
  runs: AgentRun[],
  pendingId: string,
  next: AgentRun
): AgentRun[] {
  const existingIndex = runs.findIndex(row => row.id === next.id);
  const pendingIndex = runs.findIndex(row => row.id === pendingId);
  const source =
    existingIndex >= 0
      ? runs[existingIndex]
      : pendingIndex >= 0
        ? runs[pendingIndex]
        : undefined;
  const merged: AgentRun = {
    ...next,
    pendingSteering: source?.pendingSteering?.filter(
      item => !hasReceivedSteering(next, item.id)
    ),
  };
  if (existingIndex >= 0) {
    return runs
      .filter(row => row.id !== pendingId || row.id === next.id)
      .map(row => (row.id === next.id ? merged : row));
  }
  if (pendingIndex >= 0) {
    return runs.map(row => (row.id === pendingId ? merged : row));
  }
  return [...runs, merged];
}

export function canRegenerateRun(run: AgentRun): boolean {
  if (run.status === 'running') return false;
  if (run.recovery === 'answer_only' || run.recovery === 'uncertain')
    return true;
  return !run.files?.some(
    file =>
      file.direction === 'output' &&
      (file.contentType?.startsWith('image/') ||
        file.contentType?.startsWith('audio/'))
  );
}

export function recoveryNotice(run: AgentRun): string {
  if (run.status === 'running' || run.recovery !== 'uncertain') return '';
  return '本轮可能已触发外部操作，请先核对结果；恢复仅基于已有内容生成回答，不会重跑工具。';
}

export function regenerateAction(
  run: AgentRun,
  needsUpload: boolean
): { label: string; showText: boolean } {
  if (needsUpload) return { label: '重新上传文件后再回答', showText: false };
  if (run.recovery === 'answer_only')
    return { label: '基于已有结果重答', showText: true };
  if (run.recovery === 'uncertain')
    return { label: '仅生成回答', showText: true };
  return { label: '重新回答', showText: false };
}

export function hasReceivedSteering(run: AgentRun, id: string): boolean {
  return Boolean(
    run.events?.some(
      event =>
        event.type === 'steering' && (event.data as AgentSteering)?.id === id
    )
  );
}

/** Events append to the actual attempt; failure never erases already received output. */
export function reduceRun(run: AgentRun, event: RunEvent): AgentRun {
  const data = event.data;
  if (event.type === 'run')
    return {
      ...run,
      id: String(data.id),
      question:
        typeof data.question === 'string' ? data.question : run.question,
      status: 'running',
    };
  if (event.type === 'steering')
    return {
      ...run,
      answer: '',
      pendingSteering: run.pendingSteering?.filter(item => item.id !== data.id),
      events: [...(run.events || []), event],
    };
  if (event.type === 'delta')
    return {
      ...run,
      answer:
        run.answer + (typeof data.content === 'string' ? data.content : ''),
      reasoning:
        (run.reasoning || '') +
        (typeof data.reasoningContent === 'string'
          ? data.reasoningContent
          : ''),
    };
  if (event.type === 'end')
    return {
      ...run,
      id: data.id ? String(data.id) : run.id,
      status: ['completed', 'failed', 'cancelled', 'interrupted'].includes(
        String(data.status)
      )
        ? (data.status as AgentRun['status'])
        : 'interrupted',
    };
  if (event.type === 'error')
    return { ...run, status: 'failed', events: [...(run.events || []), event] };
  if (event.type === 'tool' || event.type === 'knowledge')
    return { ...run, events: [...(run.events || []), event] };
  return run;
}

export function interruptRun(run: AgentRun, message: string): AgentRun {
  if (run.status !== 'running') return run;
  return {
    ...run,
    status: 'interrupted',
    events: [...(run.events || []), { type: 'error', data: { message } }],
  };
}

export const statusText: Record<AgentRun['status'], string> = {
  running: '生成中',
  completed: '已完成',
  failed: '执行失败',
  cancelled: '已停止',
  interrupted: '连接中断',
};
