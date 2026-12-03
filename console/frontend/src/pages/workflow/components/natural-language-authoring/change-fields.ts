import type {
  WorkflowNode,
  WorkflowNodeParameters,
  WorkflowEdge,
} from '@/components/workflow/types/domain';
import type { AuthoringChange } from '@/services/workflow-authoring';

function resourceLabel(name: string | undefined, id?: string | number): string {
  return [name, id !== undefined && id !== '' ? '#' + id : undefined]
    .filter(Boolean)
    .join(' · ');
}

function knowledgeBindings(params: WorkflowNodeParameters): string[] {
  const repos = params.repoList || [];
  const selected = params.repoIds ?? params.repoId;
  if (selected == null) {
    return repos.map(repo =>
      resourceLabel(repo.name, repo.coreRepoId || repo.id)
    );
  }
  const ids = Array.isArray(selected) ? selected : [selected];
  return ids.map(id => {
    const repo = repos.find(
      item =>
        String(item.coreRepoId) === String(id) || String(item.id) === String(id)
    );
    return resourceLabel(repo?.name, id);
  });
}

function describeChange(
  kind: AuthoringChange['kind'],
  raw: unknown,
  nodeName: (id: string) => string
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {};
  if (kind === 'edge') {
    const edge = raw as WorkflowEdge;
    return {
      source: nodeName(edge.source),
      target: nodeName(edge.target),
      branch: edge.sourceHandle,
    };
  }
  const node = raw as WorkflowNode;
  const data = node.data || {};
  const params = data.nodeParam || {};
  return {
    name: data.label,
    model: resourceLabel(params.modelName, params.modelId ?? params.llmId),
    knowledge: knowledgeBindings(params),
    prompt: params.prompt,
    topN: params.topN,
    score: params.score,
    tool:
      params.pluginId &&
      [
        resourceLabel(params.toolName, params.pluginId),
        params.operationId,
        params.version,
      ]
        .filter(Boolean)
        .join(' · '),
    inputs: data.inputs?.map(port => {
      const value = port.schema?.value;
      const from =
        value?.type === 'ref'
          ? [nodeName(value.content.nodeId || ''), value.content.name]
              .filter(Boolean)
              .join(' → ')
          : value?.content;
      return [port.name, port.schema?.type, from]
        .filter(v => v !== undefined && v !== '')
        .join(' · ');
    }),
    outputs: data.outputs?.map(port =>
      [port.name, port.schema?.type].filter(Boolean).join(' · ')
    ),
    config: Object.fromEntries(
      Object.entries(params).filter(([key]) =>
        [
          'template',
          'systemTemplate',
          'promptPrefix',
          'instruction',
          'cases',
          'separator',
          'content',
          'mode',
          'directAnswer',
          'answerContent',
          'useTemplate',
          'outputMode',
        ].includes(key)
      )
    ),
  };
}

export const display = (value: unknown): string => {
  if (value === null || value === undefined || value === '') return '';
  if (Array.isArray(value)) return value.map(display).join('\n');
  if (typeof value === 'object')
    return Object.keys(value).length ? JSON.stringify(value, null, 2) : '';
  return String(value);
};

export function presentChange(
  change: AuthoringChange,
  nodeName: (id: string) => string
) {
  const before = describeChange(change.kind, change.before, nodeName);
  const after = describeChange(change.kind, change.after, nodeName);
  const fields = [
    ...new Set([...Object.keys(before), ...Object.keys(after)]),
  ].filter(key => display(before[key]) !== display(after[key]));
  const rebind =
    change.action === 'changed' &&
    fields.some(key => ['model', 'knowledge', 'tool'].includes(key));
  return { before, after, fields, rebind };
}
