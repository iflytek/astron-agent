import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ReactFlow, {
  MarkerType,
  Position,
  ReactFlowProvider,
  type ReactFlowInstance,
} from 'reactflow';
import type { AuthoringTurn } from '@/services/workflow-authoring';
import { display, presentChange } from './change-fields';
import { linearWorkflowSteps } from './workflow-path';

/** Keep the candidate in its own diagram. Editing nodes mount live canvas actions. */
export default function ProposalPreview({ turn }: { turn: AuthoringTurn }) {
  const { t } = useTranslation();
  const [diagram, setDiagram] = useState<ReactFlowInstance | null>(null);
  const [focused, setFocused] = useState('');
  const changesPanel = useRef<HTMLDetailsElement>(null);
  const steps = useMemo(
    () => linearWorkflowSteps(turn.candidate),
    [turn.candidate]
  );
  const nodes = useMemo(
    () =>
      (turn.candidate?.nodes || []).map(node => ({
        id: node.id,
        position: node.position,
        data: { label: node.data.label || node.id },
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        className: node.id === focused ? 'authoring-focused-node' : '',
      })),
    [turn.candidate, focused]
  );
  const edges = useMemo(
    () =>
      (turn.candidate?.edges || []).map(edge => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        markerEnd: { type: MarkerType.ArrowClosed },
      })),
    [turn.candidate]
  );
  const names = new Map(nodes.map(node => [node.id, node.data.label]));
  for (const change of turn.diff || [])
    if (change.kind === 'node' && !names.has(change.id))
      names.set(change.id, change.label);
  const nodeName = (id: string) => names.get(id) || id;
  const focus = (id: string) => {
    setFocused(id);
    const node = diagram?.getNode(id);
    if (node)
      void diagram?.fitView({ nodes: [node], maxZoom: 1, padding: 0.35 });
  };
  return (
    <section
      className="workflow-authoring-preview"
      aria-label={t('workflow.authoring.preview')}
    >
      <h3>{t('workflow.authoring.preview')}</h3>
      {steps.length > 0 && <p>{steps.join(' → ')}</p>}
      {nodes.length > 0 && (
        <div className="workflow-authoring-diagram">
          <ReactFlowProvider>
            <ReactFlow
              nodes={nodes}
              edges={edges}
              onInit={setDiagram}
              fitView
              minZoom={0.05}
              nodesDraggable={false}
              nodesConnectable={false}
              elementsSelectable={false}
              nodesFocusable={false}
              edgesFocusable={false}
              deleteKeyCode={null}
              onNodeClick={(_, node) => {
                setFocused(node.id);
                const detail = document.getElementById(
                  'authoring-change-' + node.id
                );
                if (detail instanceof HTMLDetailsElement) {
                  if (changesPanel.current) changesPanel.current.open = true;
                  detail.open = true;
                  detail.scrollIntoView({ block: 'nearest' });
                }
              }}
            />
          </ReactFlowProvider>
        </div>
      )}
      {(turn.summary || !!turn.diff?.length) && (
        <details ref={changesPanel}>
          <summary>{t('workflow.authoring.changes')}</summary>
          {turn.summary && <p>{turn.summary}</p>}
          {turn.diff?.map(change => {
            const { before, after, fields, rebind } = presentChange(
              change,
              nodeName
            );
            return (
              <details
                key={change.kind + change.id}
                id={'authoring-change-' + change.id}
                onToggle={event => {
                  if (
                    event.target === event.currentTarget &&
                    event.currentTarget.open &&
                    change.kind === 'node' &&
                    change.action !== 'removed'
                  )
                    focus(change.id);
                }}
              >
                <summary>
                  <span className={'workflow-diff-' + change.action}>
                    {t('workflow.authoring.' + change.action)}
                  </span>{' '}
                  {t('workflow.authoring.' + change.kind)} ·{' '}
                  {change.kind === 'edge'
                    ? [
                        after.source || before.source,
                        after.target || before.target,
                      ].join(' → ')
                    : change.label || change.id}
                  {rebind && ' · ' + t('workflow.authoring.rebind')}
                </summary>
                <dl className="workflow-authoring-fields">
                  {fields.map(key => (
                    <div key={key}>
                      <dt>{t('workflow.authoring.field.' + key)}</dt>
                      {display(before[key]) && (
                        <dd>
                          <small>{t('workflow.authoring.before')}</small>{' '}
                          {display(before[key])}
                        </dd>
                      )}
                      {display(after[key]) && (
                        <dd>
                          <small>{t('workflow.authoring.after')}</small>{' '}
                          {display(after[key])}
                        </dd>
                      )}
                    </div>
                  ))}
                </dl>
                <details className="workflow-authoring-raw">
                  <summary>{t('workflow.authoring.details')}</summary>
                  {(['before', 'after'] as const).map(
                    side =>
                      change[side] != null && (
                        <div key={side}>
                          <strong>{t('workflow.authoring.' + side)}</strong>
                          <pre>{JSON.stringify(change[side], null, 2)}</pre>
                        </div>
                      )
                  )}
                </details>
              </details>
            );
          })}
        </details>
      )}
    </section>
  );
}
