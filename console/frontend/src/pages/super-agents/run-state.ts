import type { Run, RunEvent } from '@/services/super-agents';

export interface PendingSuperRequest {
  message: string;
  requestId: string;
  attachments: string;
  session: string;
  knownRunIds: string[];
}

export function resolveSuperRequest(
  previous: PendingSuperRequest | null,
  next: {
    session: string;
    message: string;
    fileIds: string[];
    knownRunIds: string[];
  },
  createId: () => string
): PendingSuperRequest {
  const attachments = JSON.stringify(next.fileIds);
  if (
    previous &&
    previous.session === next.session &&
    previous.message === next.message &&
    previous.attachments === attachments
  ) {
    return previous;
  }
  return {
    session: next.session,
    message: next.message,
    attachments,
    requestId: createId(),
    knownRunIds: [...next.knownRunIds],
  };
}

export function hasPersistedSuperRequest(
  rows: Run[],
  pending: PendingSuperRequest
): boolean {
  const known = new Set(pending.knownRunIds);
  return rows.some(row => {
    if (known.has(row.id)) return false;
    if (row.question.trim() !== pending.message) return false;
    const attachments = JSON.stringify(
      (row.files || [])
        .filter(file => file.direction !== 'output')
        .map(file => file.id)
    );
    return attachments === pending.attachments;
  });
}

export function upsertSuperRun(runs: Run[], next: Run): Run[] {
  return runs.some(item => item.id === next.id)
    ? runs.map(item => (item.id === next.id ? next : item))
    : [...runs, next];
}

export function applySuperRunEvent(
  runs: Run[],
  runId: string,
  event: RunEvent
): Run[] {
  return runs.map(item => {
    if (item.id !== runId) return item;
    if (event.type === 'delta')
      return {
        ...item,
        answer: item.answer + (event.data.content || ''),
      };
    if (event.type === 'end') return { ...item, status: event.data.status };
    return { ...item, events: [...item.events, event] };
  });
}

export function canSummarizeSuperRun(run: Run): boolean {
  if (run.status === 'running') return false;
  return (run.events || []).some(
    item => item.type === 'error' && item.data.code === 'summary_failed'
  );
}
