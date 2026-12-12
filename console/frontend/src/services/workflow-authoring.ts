import type { FlowType } from '@/components/workflow/types';
import type { WorkflowSnapshot } from '@/components/workflow/types/domain';
import http from '@/utils/http';

export interface AuthoringRequest {
  requestId: string;
  modelId: number;
  instruction: string;
  baseRevision: number;
  selectedNodeIds: string[];
  parentTurnId?: string;
  executionModelBindings?: Record<string, number>;
}

export interface AuthoringChange {
  kind: 'node' | 'edge';
  action: 'added' | 'changed' | 'removed';
  id: string;
  label: string;
  before?: unknown;
  after?: unknown;
}

export interface AuthoringTurn {
  turnId: string;
  kind:
    | 'generating'
    | 'clarification'
    | 'plan'
    | 'applied'
    | 'cancelled'
    | 'failed'
    | 'superseded';
  baseRevision: number;
  summary?: string;
  outline?: string[];
  question?: string;
  choices?: Array<{ value: string; label: string }>;
  missingModelNodes?: string[];
  executionModels?: Array<{ value: number; label: string }>;
  candidate?: WorkflowSnapshot;
  diff?: AuthoringChange[];
  issues?: string[];
  validationStatus?:
    | 'needs_binding'
    | 'unchecked'
    | 'unavailable'
    | 'invalid'
    | 'validated';
  applyAllowed?: boolean;
  appliedRevision?: number;
  draft?: FlowType;
}

export function workflowAuthoring(workflowId: string) {
  const base = '/workflow/' + encodeURIComponent(workflowId) + '/authoring';
  const turnPath = (id: string) => base + '/turns/' + encodeURIComponent(id);
  const proposalPath = (id: string) =>
    base + '/proposals/' + encodeURIComponent(id);
  return {
    start: (request: AuthoringRequest): Promise<AuthoringTurn> =>
      http.post(base + '/turns', request, { timeout: 180000 }),
    get: (id: string): Promise<AuthoringTurn> => http.get(turnPath(id)),
    cancel: (id: string): Promise<unknown> => http.delete(turnPath(id)),
    validate: (id: string, baseRevision: number): Promise<AuthoringTurn> =>
      http.post(
        proposalPath(id) + '/validate',
        { baseRevision },
        { timeout: 90000 }
      ),
    apply: (
      id: string,
      expectedRevision: number,
      deferExecutionModels = false
    ): Promise<AuthoringTurn> =>
      http.post(
        proposalPath(id) + '/apply',
        {
          expectedRevision,
          ...(deferExecutionModels && { deferExecutionModels }),
        },
        { timeout: 90000 }
      ),
  };
}
