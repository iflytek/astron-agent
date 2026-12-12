import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Drawer,
  Input,
  Select,
  Space,
  Popconfirm,
  message,
} from 'antd';
import { FormOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { v4 as uuid } from 'uuid';
import useFlowsManager from '@/components/workflow/store/use-flows-manager';
import useFlowStore from '@/components/workflow/store/use-flow-store';
import { useAuthoringDrawerStyle } from '@/components/workflow/hooks/use-authoring-drawer-style';
import useSpaceStore from '@/store/space-store';
import { getFlowDetailAPI } from '@/services/flow';
import { normalizeWorkflowResponse } from '@/services/workflow-response';
import {
  workflowAuthoring,
  type AuthoringRequest,
  type AuthoringTurn,
} from '@/services/workflow-authoring';
import { errorText } from '@/pages/agents/errors';
import ProposalPreview from './preview';
import ClarificationPreview from './clarification';
import './style.css';

const manager = useFlowsManager.getState;

export default function NaturalLanguageAuthoring({ busy }: { busy: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const flow = useFlowsManager(state => state.currentFlow);
  const disabled = useFlowsManager(state => state.canvasesDisabled);
  const history = useFlowsManager(state => state.historyVersion);
  const loaded = useFlowsManager(state => state.draftLoaded);
  const space = useSpaceStore(state => state.spaceId);
  const eligible = Boolean(
    flow?.id && flow.canAuthor && loaded && !history && !busy
  );
  useEffect(() => setOpen(false), [flow?.id, space, eligible]);
  if (!eligible || !flow?.id) return null;
  return (
    <>
      <Button
        icon={<FormOutlined />}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {t('workflow.authoring.title')}
      </Button>
      {open && (
        <AuthoringDrawer
          key={String(flow.id) + '/' + space}
          workflowId={flow.id}
          space={space}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}

function AuthoringDrawer({
  workflowId,
  space,
  close,
}: {
  workflowId: string;
  space: string;
  close: () => void;
}) {
  const { t } = useTranslation();
  const label = (key: string) => t('workflow.authoring.' + key);
  const rootStyle = useAuthoringDrawerStyle();
  const flow = useFlowsManager(state => state.currentFlow);
  const models = useFlowsManager(state => state.sparkLlmModels);
  const disabled = useFlowsManager(state => state.canvasesDisabled);
  const nodes = useFlowStore(state => state.nodes);
  useFlowStore(state => state.edges);
  const [model, setModel] = useState<number | undefined>();
  const [instruction, setInstruction] = useState('');
  const [bindings, setBindings] = useState<Record<string, number>>({});
  const [turn, setTurn] = useState<AuthoringTurn>();
  const [phase, setPhase] = useState<
    'generate' | 'apply' | 'validate' | 'reload' | null
  >(null);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [replaceLocal, setReplaceLocal] = useState(false);
  const [lastInstruction, setLastInstruction] = useState('');
  const active = useRef(0);
  const inFlight = useRef(false);
  const remoteId = useRef('');
  const retry = useRef<AuthoringRequest>();
  const generation = useRef(manager().draftSaveGeneration);
  const request = workflowAuthoring(workflowId);
  const selected = nodes.filter(node => node.selected);
  const modelId = models.some(item => item.id === model)
    ? model
    : models.length === 1
      ? models[0]?.id
      : undefined;
  const current = (ticket: number) =>
    active.current === ticket &&
    manager().draftSaveGeneration === generation.current &&
    manager().currentFlow?.id === workflowId &&
    !manager().historyVersion &&
    useSpaceStore.getState().spaceId === space;
  const stale = Boolean(
    turn &&
      (turn.baseRevision !== flow?.draftRevision ||
        manager().hasUnsavedCurrentFlow())
  );
  useEffect(() => {
    const stored = Number(sessionStorage.getItem('authoring-model/' + space));
    if (stored) setModel(stored);
    return () => {
      active.current++;
    };
  }, [space]);
  const missing = turn?.missingModelNodes || [];
  const start = (state: NonNullable<typeof phase>) => {
    inFlight.current = true;
    setPhase(state);
    setError('');
    return ++active.current;
  };
  const finish = (ticket: number) => {
    if (ticket === active.current) {
      inFlight.current = false;
      setPhase(null);
    }
  };
  const fail = (reason: unknown) => {
    setError(errorText(reason));
    if (
      reason &&
      typeof reason === 'object' &&
      'code' in reason &&
      reason.code === 409
    )
      setConflict(true);
  };
  const cancel = () => {
    const id = remoteId.current;
    remoteId.current = '';
    retry.current = undefined;
    finish(active.current);
    active.current++;
    if (id) void request.cancel(id).catch(() => undefined);
    setInstruction(value => value || lastInstruction);
    setTurn(undefined);
    setError('');
  };
  const send = async (
    choice?: { value: string; label: string },
    executionModelBindings?: Record<string, number>
  ) => {
    if (inFlight.current || !modelId || disabled || conflict) return;
    const content = executionModelBindings
      ? label('confirmModels')
      : choice
        ? [instruction.trim(), choice.label + ' [' + choice.value + ']']
            .filter(Boolean)
            .join('\n')
        : instruction.trim();
    if (!content) return;
    const ticket = start('generate');
    try {
      await manager().flushCurrentFlow();
      if (!current(ticket)) return;
      const baseRevision = manager().currentFlow?.draftRevision;
      if (
        baseRevision === undefined ||
        (turn && turn.baseRevision !== baseRevision)
      ) {
        setConflict(true);
        return;
      }
      const selectedNodeIds = useFlowStore
        .getState()
        .nodes.filter(node => node.selected)
        .map(node => node.id);
      const previous = retry.current;
      const payload: AuthoringRequest = {
        requestId: uuid(),
        instruction: content,
        modelId,
        baseRevision,
        selectedNodeIds,
        ...(turn ? { parentTurnId: turn.turnId } : {}),
        ...(executionModelBindings ? { executionModelBindings } : {}),
      };
      if (
        previous &&
        JSON.stringify(previous.executionModelBindings) ===
          JSON.stringify(executionModelBindings) &&
        previous.instruction === content &&
        previous.modelId === modelId &&
        previous.baseRevision === baseRevision &&
        previous.parentTurnId === payload.parentTurnId &&
        JSON.stringify(previous.selectedNodeIds) ===
          JSON.stringify(selectedNodeIds)
      )
        payload.requestId = previous.requestId;
      retry.current = payload;
      remoteId.current = payload.requestId;
      if (!executionModelBindings)
        setLastInstruction(
          choice
            ? [instruction.trim(), choice.label].filter(Boolean).join('\n')
            : content
        );
      let result = await request.start(payload);
      while (current(ticket) && result.kind === 'generating') {
        await new Promise(resolve => window.setTimeout(resolve, 1250));
        if (!current(ticket)) return;
        result = await request.get(payload.requestId);
      }
      if (!current(ticket)) return;
      retry.current = undefined;
      if (result.kind !== 'plan' && result.kind !== 'clarification') {
        setTurn(result.kind === 'failed' ? result : undefined);
        setError(result.issues?.join('\n') || label(result.kind));
        return;
      }
      setTurn(result);
      setBindings({});
      if (!executionModelBindings) setInstruction('');
    } catch (reason) {
      if (!current(ticket)) return;
      const id = retry.current?.requestId;
      const code =
        reason && typeof reason === 'object' && 'code' in reason
          ? Number(reason.code)
          : 0;
      if (id && code !== 409 && code !== 403) {
        const recorded = await request.get(id).catch(() => undefined);
        if (!current(ticket)) return;
        if (recorded?.kind === 'failed') {
          retry.current = undefined;
          setTurn(recorded);
        } else if (
          recorded?.kind === 'plan' ||
          recorded?.kind === 'clarification'
        ) {
          retry.current = undefined;
          setTurn(recorded);
          setBindings({});
          if (!executionModelBindings) setInstruction('');
          return;
        }
      }
      fail(reason);
    } finally {
      finish(ticket);
    }
  };
  const apply = async () => {
    if (
      !turn?.applyAllowed ||
      inFlight.current ||
      stale ||
      conflict ||
      disabled
    )
      return;
    const ticket = start('apply');
    const workspace = document.querySelector<HTMLElement>(
      '.workflow-authoring'
    );
    const wasInert = workspace?.inert ?? false;
    if (workspace) workspace.inert = true;
    manager().setCanvasesDisabled(true);
    try {
      await manager().flushCurrentFlow();
      if (!current(ticket)) return;
      if (turn.baseRevision !== manager().currentFlow?.draftRevision) {
        setConflict(true);
        return;
      }
      let result: AuthoringTurn;
      try {
        result = await request.apply(
          turn.turnId,
          turn.baseRevision,
          missing.length > 0
        );
      } catch (reason) {
        if (!current(ticket)) return;
        // If the response was lost, inspect the original commit before offering a retry.
        const receipt = await request.get(turn.turnId).catch(() => undefined);
        if (receipt?.kind !== 'applied') throw reason;
        result = receipt;
      }
      if (!current(ticket)) return;
      if (result.kind !== 'applied') throw new Error(label('failed'));
      const draft = result.draft
        ? normalizeWorkflowResponse(result.draft)
        : await getFlowDetailAPI(workflowId);
      if (!current(ticket)) return;
      if (
        draft.draftRevision !== result.appliedRevision ||
        manager().hasUnsavedCurrentFlow()
      ) {
        setConflict(true);
        return;
      }
      useFlowStore.getState().takeSnapshot();
      manager().adoptWorkflowDraft({
        ...draft,
        canAuthor: draft.canAuthor ?? flow?.canAuthor,
      });
      generation.current = manager().draftSaveGeneration;
      manager().canPublishSetNot();
      remoteId.current = '';
      setTurn(undefined);
      setInstruction('');
      message.success(label('saved'));
    } catch (reason) {
      if (current(ticket)) fail(reason);
    } finally {
      if (workspace) workspace.inert = wasInert;
      if (current(ticket)) manager().setCanvasesDisabled(false);
      finish(ticket);
    }
  };
  const validate = async () => {
    if (!turn || inFlight.current || stale || conflict) return;
    const ticket = start('validate');
    try {
      const result = await request.validate(turn.turnId, turn.baseRevision);
      if (current(ticket)) setTurn(result);
    } catch (reason) {
      if (current(ticket)) fail(reason);
    } finally {
      finish(ticket);
    }
  };
  const reload = async (discardLocal = false) => {
    if (inFlight.current) return;
    const ticket = start('reload');
    try {
      // Never replace unsaved local edits during conflict recovery.
      if (!discardLocal && manager().hasUnsavedCurrentFlow()) {
        try {
          await manager().flushCurrentFlow();
        } catch (reason) {
          if (
            current(ticket) &&
            reason &&
            typeof reason === 'object' &&
            'code' in reason &&
            reason.code === 409
          )
            setReplaceLocal(true);
          throw reason;
        }
      }
      const draft = await getFlowDetailAPI(workflowId);
      if (
        !current(ticket) ||
        (!discardLocal && manager().hasUnsavedCurrentFlow())
      )
        return;
      manager().adoptWorkflowDraft(draft);
      useFlowStore.getState().setHistorys([]);
      generation.current = manager().draftSaveGeneration;
      setInstruction(value => value || lastInstruction);
      setTurn(undefined);
      setConflict(false);
      setReplaceLocal(false);
      retry.current = undefined;
      remoteId.current = '';
    } catch (reason) {
      if (current(ticket)) fail(reason);
    } finally {
      finish(ticket);
    }
  };
  return (
    <Drawer
      title={label('title')}
      open
      mask={phase === 'apply'}
      rootStyle={rootStyle}
      closable={phase !== 'apply'}
      keyboard={phase !== 'apply'}
      width="min(520px, 100vw)"
      maskClosable={false}
      onClose={() => {
        if (phase !== 'apply') {
          cancel();
          close();
        }
      }}
    >
      <div className="workflow-authoring-form">
        <div className="workflow-authoring-context">{flow?.name}</div>
        <label htmlFor="workflow-authoring-model">{label('model')}</label>
        <Select
          id="workflow-authoring-model"
          aria-label={label('model')}
          value={modelId}
          disabled={!!phase}
          placeholder={label('chooseModel')}
          options={models.map(item => ({ value: item.id, label: item.name }))}
          onChange={value => {
            setModel(value);
            sessionStorage.setItem('authoring-model/' + space, String(value));
          }}
        />
        {models.length === 0 && (
          <p>
            {label('noModel')}{' '}
            <Link to="/management/model/personalModel">
              {label('configure')}
            </Link>
          </p>
        )}
        {lastInstruction && <blockquote>{lastInstruction}</blockquote>}
        {(turn?.kind === 'clarification' ||
          (turn?.kind === 'failed' && !!turn.outline?.length)) && (
          <ClarificationPreview
            turn={turn}
            disabled={!modelId || !!phase || stale || conflict || disabled}
            onChoose={send}
          />
        )}
        {turn?.kind === 'plan' && (
          <>
            <ProposalPreview key={turn.turnId} turn={turn} />
            <Alert
              showIcon
              type={
                turn.validationStatus === 'validated' ? 'success' : 'warning'
              }
              message={label(
                missing.length
                  ? turn.executionModels?.length
                    ? 'askExecutionModel'
                    : 'noExecutionModel'
                  : turn.validationStatus || 'unchecked'
              )}
              description={
                missing.length ? (
                  <div className="workflow-authoring-models">
                    {!!turn.executionModels?.length &&
                      missing.map(id => {
                        const name =
                          turn.candidate?.nodes.find(node => node.id === id)
                            ?.data.label || id;
                        return (
                          <div key={id}>
                            <label htmlFor={'execution-model-' + id}>
                              {name}
                            </label>
                            <Select
                              allowClear
                              id={'execution-model-' + id}
                              value={bindings[id]}
                              placeholder={label('chooseExecutionModel')}
                              options={turn.executionModels}
                              disabled={
                                !!phase || stale || conflict || disabled
                              }
                              onChange={(value?: number) =>
                                setBindings(previous => {
                                  const next = { ...previous };
                                  if (value === undefined) delete next[id];
                                  else next[id] = value;
                                  return next;
                                })
                              }
                            />
                          </div>
                        );
                      })}
                    {turn.executionModels?.length ? (
                      <Button
                        type="primary"
                        disabled={
                          !missing.every(id => bindings[id]) ||
                          !!phase ||
                          stale ||
                          conflict ||
                          disabled
                        }
                        onClick={() => void send(undefined, bindings)}
                      >
                        {label('confirmModels')}
                      </Button>
                    ) : (
                      <Link to="/management/model/personalModel">
                        {label('configure')}
                      </Link>
                    )}
                  </div>
                ) : (
                  turn.issues?.join('\n') || undefined
                )
              }
            />
            <Space wrap>
              <Button
                type={missing.length ? 'default' : 'primary'}
                disabled={
                  (missing.length > 0 && missing.some(id => bindings[id])) ||
                  !turn.applyAllowed ||
                  stale ||
                  conflict ||
                  !!phase ||
                  disabled
                }
                loading={phase === 'apply'}
                onClick={() => void apply()}
              >
                {label(missing.length ? 'applyUnbound' : 'apply')}
              </Button>
              {turn.validationStatus === 'unavailable' && (
                <Button
                  loading={phase === 'validate'}
                  disabled={!!phase || stale || conflict}
                  onClick={() => void validate()}
                >
                  {label('validate')}
                </Button>
              )}
              <Button disabled={!!phase} onClick={cancel}>
                {label('discard')}
              </Button>
            </Space>
          </>
        )}
        {(stale || conflict) && (
          <Alert
            showIcon
            type="warning"
            message={label('conflict')}
            action={
              <Button disabled={!!phase} onClick={() => void reload()}>
                {label('reload')}
              </Button>
            }
          />
        )}
        {replaceLocal && (
          <Popconfirm
            title={label('replaceQuestion')}
            okText={label('replace')}
            cancelText={label('keep')}
            onConfirm={() => void reload(true)}
          >
            <Button danger disabled={!!phase}>
              {label('replace')}
            </Button>
          </Popconfirm>
        )}
        {error && <Alert type="error" showIcon message={error} />}
        <label htmlFor="workflow-authoring-request">
          {label(turn ? 'followup' : 'instruction')}
        </label>
        <Input.TextArea
          id="workflow-authoring-request"
          autoSize={{ minRows: 3, maxRows: 9 }}
          value={instruction}
          disabled={!!phase}
          onChange={event => setInstruction(event.target.value)}
          placeholder={label(
            turn?.kind === 'clarification'
              ? 'clarifyPlaceholder'
              : turn?.kind === 'plan'
                ? 'revisePlaceholder'
                : 'placeholder'
          )}
        />
        {!!selected.length && (
          <span>
            {label('selected')} ·{' '}
            {selected.map(node => node.data.label || node.id).join('、')}
          </span>
        )}
        <Space wrap>
          <Button
            type={turn?.kind === 'plan' ? 'default' : 'primary'}
            disabled={
              !modelId ||
              !instruction.trim() ||
              !!phase ||
              stale ||
              disabled ||
              conflict
            }
            loading={phase === 'generate'}
            onClick={() => void send()}
          >
            {label(
              turn?.kind === 'failed' ? 'retry' : turn ? 'revise' : 'generate'
            )}
          </Button>
          {phase === 'generate' && (
            <Button onClick={cancel}>{label('cancel')}</Button>
          )}
        </Space>
      </div>
    </Drawer>
  );
}
