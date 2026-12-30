import type { WorkflowSnapshot } from '@/components/workflow/types/domain';

/** A text path is meaningful only when every node belongs to one straight chain. */
export function linearWorkflowSteps(graph?: WorkflowSnapshot): string[] {
  if (!graph || graph.edges.length !== graph.nodes.length - 1) return [];
  const labels = new Map(graph.nodes.map(node => [node.id, node.data.label]));
  const next = new Map<string, string>();
  const targets = new Set<string>();
  for (const { source, target } of graph.edges) {
    if (next.has(source) || targets.has(target)) return [];
    next.set(source, target);
    targets.add(target);
  }
  const steps: string[] = [];
  let id = graph.nodes.find(node => !targets.has(node.id))?.id;
  while (id) {
    const label = labels.get(id);
    if (!label) return [];
    steps.push(label);
    id = next.get(id);
  }
  return steps.length === graph.nodes.length ? steps : [];
}
