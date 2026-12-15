import {
  AgentMedia,
  validateAttachments,
  attachmentSupport,
} from '@/components/agent-media';
import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import copy from 'copy-to-clipboard';
import { v4 as uuid } from 'uuid';
import { Alert, Button, Drawer, Modal, Skeleton } from 'antd';
import {
  PaperClipOutlined,
  DeleteOutlined,
  HistoryOutlined,
  PlusOutlined,
  UserOutlined,
  ReloadOutlined,
  CopyOutlined,
  CheckOutlined,
  LoadingOutlined,
} from '@ant-design/icons';
import MarkdownRender from '@/components/markdown-render';
import agentAvatar from '@/assets/imgs/avatars/agent-chat-avatar.svg';
import agentDebugIcon from '@/assets/imgs/avatars/agent-debug-robot-icon.svg';
import {
  createAgentSession,
  deleteAgentSession,
  getAgentMessages,
  listAgentSessions,
  steerAgentRun,
  stopAgentRun,
  streamAgentRun,
  uploadAgentFile,
  type AgentDefinition,
  type AgentFile,
  type AgentKind,
  type AgentRun,
  type AgentSession,
  type AgentSteering,
} from '@/services/agents';
import AgentComposer from './composer';
import { errorText } from './errors';
import { isFileAvailable, inputFiles, needsFileUpload } from './files';
import {
  canRegenerateRun,
  hasPersistedRequest,
  hasReceivedSteering,
  interruptRun,
  mergeStreamRun,
  recoveryNotice,
  reduceRun,
  regenerateAction,
  resolveAgentRequest,
  statusText,
  type PendingAgentRequest,
  type RunEvent,
} from './run-state';

function SteeringMessage({
  input,
  status,
}: {
  input: AgentSteering;
  status: string;
}) {
  return (
    <div className="agents-question-row agent-steering-message">
      <div className="agents-question">
        <span className="agent-sr-only">你</span>
        <span role="status">{status}</span>
        <p>{input.message}</p>
      </div>
      <span
        className="agent-message-avatar agent-user-avatar"
        aria-hidden="true"
      >
        <UserOutlined />
      </span>
    </div>
  );
}

function AnswerRow({
  agentName,
  children,
  actions,
}: {
  agentName: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="agents-answer-row">
      <img className="agent-message-avatar" src={agentAvatar} alt="" />
      <div className="agents-answer-content">
        <div className="agents-answer">
          <strong className="agent-sr-only">{agentName}</strong>
          {children}
        </div>
        {actions}
      </div>
    </div>
  );
}

function Attachment({ agentId, file }: { agentId: number; file: AgentFile }) {
  if (!isFileAvailable(file))
    return (
      <span className="agents-muted">
        <PaperClipOutlined /> {file.name}（历史附件不可下载，请重新上传）
      </span>
    );
  return (
    <AgentMedia
      file={file}
      url={`/console-api/agents/${agentId}/files/${file.id}`}
      preview={file.direction === 'output'}
    />
  );
}

interface KnowledgeSource {
  source_id: string;
  chunk: Array<{ chunk_context: string }>;
}

function isKnowledgeSource(value: unknown): value is KnowledgeSource {
  if (!value || typeof value !== 'object') return false;
  const source = value as Record<string, unknown>;
  return (
    typeof source.source_id === 'string' &&
    !!source.source_id &&
    Array.isArray(source.chunk) &&
    source.chunk.length > 0 &&
    source.chunk.every(
      chunk =>
        chunk &&
        typeof chunk.chunk_context === 'string' &&
        !!chunk.chunk_context.trim()
    )
  );
}

function KnowledgeReferences({ references }: { references: unknown }) {
  if (!Array.isArray(references) || !references.every(isKnowledgeSource))
    return (
      <p role="alert" className="agents-error">
        知识引用格式无效，无法显示来源片段。
      </p>
    );
  return (
    <details open>
      <summary>
        知识引用 ·{' '}
        {references.reduce((count, source) => count + source.chunk.length, 0)}{' '}
        个片段
      </summary>
      {!references.length && (
        <p className="agents-muted">本次检索未返回引用。</p>
      )}
      <ol className="agents-references">
        {references.flatMap((source, sourceIndex) =>
          source.chunk.map((chunk, chunkIndex) => {
            // Core builds chunk_context as source title + newline + retrieved text.
            const separator = chunk.chunk_context.indexOf('\n');
            const title =
              separator < 0 ? '' : chunk.chunk_context.slice(0, separator);
            const excerpt =
              separator < 0
                ? chunk.chunk_context
                : chunk.chunk_context.slice(separator + 1);
            return (
              <li key={`${sourceIndex}:${chunkIndex}`}>
                <strong>{title || '未命名来源'}</strong>
                <p>{excerpt}</p>
              </li>
            );
          })
        )}
      </ol>
    </details>
  );
}

type AgentEvent = NonNullable<AgentRun['events']>[number];

function eventData(event: AgentEvent): Record<string, unknown> {
  return event.data && typeof event.data === 'object'
    ? (event.data as Record<string, unknown>)
    : event;
}

export function EventDetails({ events }: { events: AgentRun['events'] }) {
  if (!events?.length) return null;
  return (
    <div className="agents-events">
      {events.map((event, index) => {
        const data = eventData(event);
        if (event.type === 'error')
          return (
            <p role="alert" className="agents-error" key={index}>
              {String(data.message || '执行失败')}
            </p>
          );
        if (event.type === 'tool')
          return <ToolCallDetails key={index} data={data} />;
        if (event.type === 'knowledge')
          return (
            <KnowledgeReferences key={index} references={data.references} />
          );
        return null;
      })}
    </div>
  );
}

function formatToolValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  return JSON.stringify(value, null, 2);
}

function ToolCallDetails({ data }: { data: Record<string, unknown> }) {
  const tool =
    data.function && typeof data.function === 'object'
      ? (data.function as Record<string, unknown>)
      : data;
  const name =
    typeof tool.name === 'string' && tool.name.trim()
      ? tool.name
      : '未命名工具';
  const request = formatToolValue(tool.arguments);
  const response = formatToolValue(tool.response ?? data.result);
  return (
    <details className="agent-tool-call">
      <summary className="agent-tool-name">{name}</summary>
      <div className="agent-tool-exchange agent-tool-request">
        <h4>REQUEST</h4>
        {request === null ? (
          <p className="agents-muted">此记录未保存请求参数。</p>
        ) : (
          <pre>{request}</pre>
        )}
      </div>
      <div className="agent-tool-exchange agent-tool-response">
        <h4>RESPONSE</h4>
        {response === null ? (
          <p className="agents-muted">此记录未保存返回结果。</p>
        ) : (
          <pre>{response}</pre>
        )}
      </div>
    </details>
  );
}

function RunEventDetails({
  events,
  running,
}: {
  events: AgentEvent[];
  running: boolean;
}) {
  const tools = events.filter(event => event.type === 'tool');
  return (
    <>
      <EventDetails events={events.filter(event => event.type === 'error')} />
      {tools.length > 0 && (
        <details className="agent-tool-trace">
          <summary className="agent-run-progress">
            {running && <LoadingOutlined spin aria-hidden="true" />}
            Thinking
          </summary>
          <EventDetails events={tools} />
        </details>
      )}
      <EventDetails
        events={events.filter(event => event.type === 'knowledge')}
      />
    </>
  );
}

interface RunSegment {
  key: string;
  events: AgentEvent[];
  nextInput?: AgentSteering;
}

function splitRunEvents(events: AgentRun['events']): RunSegment[] {
  let current: RunSegment = { key: 'start', events: [] };
  const segments = [current];
  for (const event of events || []) {
    if (event.type !== 'steering') {
      if (['tool', 'knowledge', 'error'].includes(String(event.type)))
        current.events.push(event);
      continue;
    }
    const data = eventData(event);
    if (typeof data.id !== 'string' || typeof data.message !== 'string')
      continue;
    current.nextInput = {
      id: data.id,
      message: data.message,
      previousAnswer:
        typeof data.previousAnswer === 'string'
          ? data.previousAnswer
          : undefined,
    };
    current = { key: `after-${data.id}`, events: [] };
    segments.push(current);
  }
  return segments;
}

export function RunEvents({
  run,
  agentName,
  children,
  actions,
}: {
  run: AgentRun;
  agentName: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <>
      {splitRunEvents(run.events).map(({ key, events, nextInput }) => (
        <Fragment key={key}>
          {(events.length > 0 ||
            nextInput?.previousAnswer ||
            (!nextInput && children)) && (
            <AnswerRow
              agentName={agentName}
              actions={nextInput ? undefined : actions}
            >
              <RunEventDetails
                events={events}
                running={!nextInput && run.status === 'running'}
              />
              {nextInput?.previousAnswer && (
                <details className="agent-tool-trace">
                  <summary className="agent-run-progress">调整前的回答</summary>
                  <MarkdownRender
                    content={nextInput.previousAnswer}
                    isSending={false}
                  />
                </details>
              )}
              {!nextInput && children}
            </AnswerRow>
          )}
          {nextInput && (
            <SteeringMessage input={nextInput} status="已接收指令" />
          )}
        </Fragment>
      ))}
      {run.pendingSteering?.map(input => (
        <SteeringMessage
          key={input.id}
          input={input}
          status={run.status === 'running' ? '等待接收指令' : '未接收指令'}
        />
      ))}
    </>
  );
}

export function hasVisibleRunOutput(run: AgentRun): boolean {
  return Boolean(
    run.answer ||
      run.status !== 'running' ||
      run.files?.some(file => file.direction === 'output') ||
      run.pendingSteering?.length ||
      run.events?.some(event =>
        ['tool', 'knowledge', 'error', 'steering'].includes(String(event.type))
      )
  );
}

export function SessionMessages({
  agent,
  session,
  onChanged,
  onGuardChange,
  refreshRevision,
  onRefreshStateChange,
}: {
  agent: AgentDefinition;
  session: AgentSession;
  onChanged: () => void;
  onGuardChange: (reason: string) => void;
  refreshRevision: number;
  onRefreshStateChange: (disabled: boolean) => void;
}) {
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [question, setQuestion] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [steering, setSteering] = useState(false);
  const [steeringError, setSteeringError] = useState('');
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [files, setFiles] = useState<AgentFile[]>([]);
  const capabilities =
    session.kind === 'debug'
      ? agent.mediaCapabilities
      : agent.chatMediaCapabilities;
  const attachmentState = attachmentSupport(files, capabilities);
  const stream = useRef<AbortController | null>(null);
  const readSequence = useRef(0);
  const runId = useRef('');
  const alive = useRef(true);
  const sending = useRef(false);
  const pendingRequest = useRef<PendingAgentRequest | null>(null);
  const steeringInFlight = useRef<string | null>(null);
  const retrySteering = useRef<
    (AgentSteering & { runId: string; draft: string }) | null
  >(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const messageList = useRef<HTMLDivElement>(null);
  const followsLatest = useRef(true);
  const [copiedId, setCopiedId] = useState('');
  const confirmSteering = useCallback((runId: string, inputId: string) => {
    const pending = retrySteering.current;
    if (!pending || pending.runId !== runId || pending.id !== inputId) return;
    retrySteering.current = null;
    if (steeringInFlight.current === inputId) {
      steeringInFlight.current = null;
      setSteering(false);
    }
    setQuestion(current => (current === pending.draft ? '' : current));
    setSteeringError('');
  }, []);
  const reconcilePendingRequest = useCallback((rows: AgentRun[]) => {
    const pending = pendingRequest.current;
    if (!pending || pending.acknowledged || !hasPersistedRequest(rows, pending))
      return;
    pendingRequest.current = null;
    if (!pending.regenerateId) {
      setQuestion(current =>
        current.trim() === pending.message ? '' : current
      );
      setFiles(current =>
        JSON.stringify(current.map(file => file.id)) === pending.attachments
          ? []
          : current
      );
    }
  }, []);
  const reconcileSteering = useCallback(
    (rows: AgentRun[]) => {
      const pending = retrySteering.current;
      if (!pending) return;
      const row = rows.find(run => run.id === pending.runId);
      if (
        row &&
        (hasReceivedSteering(row, pending.id) ||
          row.pendingSteering?.some(input => input.id === pending.id))
      ) {
        confirmSteering(row.id, pending.id);
      }
    },
    [confirmSteering]
  );
  useEffect(() => {
    if (followsLatest.current && messageList.current) {
      messageList.current.scrollTop = messageList.current.scrollHeight;
    }
  }, [runs, loading]);

  useEffect(() => {
    alive.current = true;
    let active = true;
    setLoading(true);
    setHistoryError('');
    getAgentMessages(agent.id, session.id)
      .then(result => {
        if (active) {
          reconcilePendingRequest(result);
          reconcileSteering(result);
          setRuns(result);
          setHistoryError('');
          setHistoryLoaded(true);
        }
      })
      .catch(reason => {
        if (active) setHistoryError(errorText(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      alive.current = false;
      readSequence.current++;
      stream.current?.abort();
    };
  }, [
    agent.id,
    session.id,
    historyRevision,
    refreshRevision,
    reconcilePendingRequest,
    reconcileSteering,
  ]);

  useEffect(() => {
    onRefreshStateChange(busy || steering || stopping || loading);
  }, [busy, steering, stopping, loading, onRefreshStateChange]);

  const activeRun = runs.find(run => run.status === 'running');
  const running = Boolean(activeRun);
  const steerableRunId =
    activeRun && !activeRun.id.startsWith('pending-') ? activeRun.id : '';
  useEffect(() => {
    if (busy || stopping || loading || !steerableRunId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async (): Promise<void> => {
      try {
        const result = await getAgentMessages(agent.id, session.id);
        if (active) {
          reconcilePendingRequest(result);
          reconcileSteering(result);
          setRuns(result);
        }
      } catch {
        // The next poll can recover a transient history request failure.
      }
      if (active) timer = setTimeout(poll, 1500);
    };
    timer = setTimeout(poll, 1500);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [
    agent.id,
    session.id,
    busy,
    stopping,
    loading,
    steerableRunId,
    reconcilePendingRequest,
    reconcileSteering,
  ]);
  useEffect(() => {
    onGuardChange(
      busy || steering || stopping || running
        ? '离开会断开当前运行的反馈连接；服务端运行状态可在历史中重新读取。'
        : question.trim() || files.length || uploading
          ? '当前消息或附件尚未发送，离开后会丢失。'
          : ''
    );
    return () => onGuardChange('');
  }, [
    busy,
    steering,
    stopping,
    running,
    question,
    files.length,
    uploading,
    onGuardChange,
  ]);

  const refresh = async () => {
    const sequence = ++readSequence.current;
    try {
      const result = await getAgentMessages(agent.id, session.id);
      if (!alive.current || sequence !== readSequence.current) return;
      reconcilePendingRequest(result);
      reconcileSteering(result);
      setRuns(result);
      setHistoryError('');
      setHistoryLoaded(true);
      setError('');
      onChanged();
    } catch (reason) {
      if (alive.current && sequence === readSequence.current) throw reason;
    }
  };

  const send = async (previous?: AgentRun) => {
    const trimmedQuestion = question.trim();
    if (
      sending.current ||
      steeringInFlight.current ||
      stopping ||
      uploading ||
      loading ||
      !historyLoaded ||
      running ||
      (!previous && !trimmedQuestion)
    )
      return;
    const supported = previous
      ? attachmentSupport(inputFiles(previous), capabilities)
      : attachmentState;
    if (supported.blocked) {
      setError(supported.message);
      return;
    }
    if (previous && needsFileUpload(previous)) {
      setQuestion(previous.question);
      setFiles([]);
      setError(
        '此历史问题包含不可访问的旧附件。问题已填入输入框，请重新上传原文件后发送；本次未发起重答。'
      );
      return;
    }
    const sentFiles = previous ? inputFiles(previous) : files;
    const fileIds = sentFiles.map(file => file.id);
    const request = resolveAgentRequest(
      pendingRequest.current,
      {
        sessionId: session.id,
        message: previous ? previous.question.trim() : trimmedQuestion,
        fileIds,
        regenerateId: previous?.id ?? null,
        knownRunIds: runs
          .filter(row => !row.id.startsWith('pending-'))
          .map(row => row.id),
      },
      uuid
    );
    pendingRequest.current = request;
    sending.current = true;
    const controller = new AbortController();
    stream.current = controller;
    runId.current = '';
    let acknowledged = false;
    let attempt: AgentRun = {
      id: `pending-${Date.now()}`,
      question: previous?.question || trimmedQuestion,
      answer: '',
      reasoning: '',
      events: [],
      status: 'running',
      createdAt: new Date().toISOString(),
      files: sentFiles,
    };
    const pendingId = attempt.id;
    setError('');
    setSteeringError('');
    setBusy(true);
    setStopping(false);
    setRuns(current => [...current, attempt]);
    if (!previous) {
      setQuestion('');
      setFiles([]);
    }
    followsLatest.current = true;
    const apply = (event: RunEvent) => {
      if (controller.signal.aborted) return;
      attempt = reduceRun(attempt, event);
      const next = attempt;
      if (event.type === 'run') {
        acknowledged = true;
        runId.current = next.id;
        pendingRequest.current = null;
      }
      if (alive.current) {
        if (event.type === 'steering')
          confirmSteering(next.id, String(event.data.id));
        setRuns(current => mergeStreamRun(current, pendingId, next));
      }
    };
    try {
      await streamAgentRun(
        agent.id,
        session.id,
        {
          message: attempt.question,
          files: fileIds,
          requestId: request.requestId,
          ...(previous ? { regenerateId: previous.id } : {}),
        },
        {
          onRun: data => apply({ type: 'run', data }),
          onDelta: data => apply({ type: 'delta', data }),
          onTool: data => apply({ type: 'tool', data }),
          onKnowledge: data => apply({ type: 'knowledge', data }),
          onSteering: data => apply({ type: 'steering', data: { ...data } }),
          onError: data => apply({ type: 'error', data }),
          onEnd: data => apply({ type: 'end', data }),
        },
        controller.signal
      );
      pendingRequest.current = null;
      // A history read failure after SSE end is not a stream interruption.
      if (alive.current && !controller.signal.aborted) {
        await refresh().catch(reason => setHistoryError(errorText(reason)));
      }
    } catch (reason) {
      if (alive.current && !controller.signal.aborted) {
        const message = errorText(reason);
        if (acknowledged) {
          attempt = interruptRun(attempt, message);
          setRuns(current => mergeStreamRun(current, pendingId, attempt));
          // A disconnected stream after run acknowledgement must refresh history before sending again.
          setHistoryLoaded(false);
        } else {
          setRuns(current => current.filter(row => row.id !== pendingId));
          if (!previous) {
            setQuestion(current => current || attempt.question);
            setFiles(current => (current.length ? current : sentFiles));
          }
        }
        setError(message);
        try {
          await refresh();
          if (!acknowledged && pendingRequest.current) setError(message);
        } catch (readError) {
          if (alive.current) setHistoryError(errorText(readError));
        }
      }
    } finally {
      sending.current = false;
      if (alive.current) {
        setBusy(false);
      }
    }
  };

  const steer = async (): Promise<void> => {
    const message = question.trim();
    if (!message || !steerableRunId || stopping || steeringInFlight.current)
      return;
    const previous = retrySteering.current;
    const id =
      previous?.runId === steerableRunId && previous.message === message
        ? previous.id
        : uuid();
    retrySteering.current = {
      id,
      message,
      runId: steerableRunId,
      draft: question,
    };
    steeringInFlight.current = id;
    setSteering(true);
    setSteeringError('');
    try {
      const accepted = await steerAgentRun(
        agent.id,
        session.id,
        steerableRunId,
        {
          id,
          message,
        }
      );
      if (!alive.current) return;
      confirmSteering(steerableRunId, accepted.id);
      followsLatest.current = true;
      setRuns(current =>
        current.map(row => {
          const pending = row.pendingSteering || [];
          if (
            row.id !== steerableRunId ||
            hasReceivedSteering(row, accepted.id) ||
            pending.some(item => item.id === accepted.id)
          )
            return row;
          return { ...row, pendingSteering: [...pending, accepted] };
        })
      );
    } catch (reason) {
      if (alive.current && retrySteering.current?.id === id)
        setSteeringError(errorText(reason));
    } finally {
      if (steeringInFlight.current === id) {
        steeringInFlight.current = null;
        if (alive.current) setSteering(false);
      }
    }
  };

  const stop = async () => {
    const targetId =
      runs.find(
        run => run.status === 'running' && !run.id.startsWith('pending-')
      )?.id || (sending.current ? runId.current : '');
    if (!targetId || stopping) return;
    runId.current = targetId;
    setStopping(true);
    setError('');
    try {
      await stopAgentRun(agent.id, targetId);
      if (!alive.current) return;
      // The stop poll supersedes any in-flight end-of-stream refresh.
      readSequence.current++;
      stream.current?.abort();
      // Wait for the server checkpoint after upstream cancellation; do not label a pending stop as cancelled.
      for (let retry = 0; retry < 40 && alive.current; retry++) {
        const result = await getAgentMessages(agent.id, session.id);
        if (!alive.current) return;
        reconcilePendingRequest(result);
        reconcileSteering(result);
        setRuns(result);
        const stopped = result.find(row => row.id === targetId);
        if (stopped && stopped.status !== 'running') {
          setHistoryLoaded(true);
          setHistoryError('');
          setError('');
          onChanged();
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (alive.current)
        setError('停止请求已提交，终态尚未确认，请刷新历史查看。');
    } catch (reason) {
      if (alive.current) setError(errorText(reason));
    } finally {
      if (alive.current) setStopping(false);
    }
  };

  const upload = async (selected: FileList | null) => {
    if (!selected) return;
    setUploading(true);
    setError('');
    try {
      validateAttachments(selected, files);
      for (const file of Array.from(selected)) {
        const uploaded = await uploadAgentFile(agent.id, file);
        if (!alive.current) return;
        setFiles(current => [...current, uploaded]);
      }
    } catch (reason) {
      if (alive.current) setError(errorText(reason));
    } finally {
      if (alive.current) {
        setUploading(false);
        if (fileInput.current) fileInput.current.value = '';
      }
    }
  };

  return (
    <section className="agents-conversation">
      <div
        className="agents-message-list"
        aria-live="polite"
        ref={messageList}
        onScroll={event => {
          const element = event.currentTarget;
          followsLatest.current =
            element.scrollHeight - element.scrollTop - element.clientHeight <
            80;
        }}
      >
        {loading && <Skeleton active paragraph={{ rows: 4 }} />}
        {historyError && (
          <div role="alert" className="agents-error agents-error-action">
            <span>历史读取失败：{historyError}</span>
            <button
              type="button"
              disabled={busy || stopping || loading}
              onClick={() => setHistoryRevision(value => value + 1)}
            >
              重试读取历史
            </button>
          </div>
        )}
        {!loading && !historyError && !runs.length && (
          <div className="agents-empty agent-conversation-welcome">
            <img src={agentAvatar} alt="" />
            <h3>今天有什么可以帮你？</h3>
            {session.kind !== 'debug' && agent.botDesc?.trim() && (
              <p>{agent.botDesc}</p>
            )}
          </div>
        )}
        {runs.map((run, index) => (
          <article className="agents-run" key={run.id}>
            <div className="agents-question-row">
              <div className="agents-question">
                <span className="agent-sr-only">你</span>
                <p>{run.question}</p>
                <div className="attachment-strip">
                  {inputFiles(run).map(file => (
                    <Attachment key={file.id} agentId={agent.id} file={file} />
                  ))}
                </div>
              </div>
              <span
                className="agent-message-avatar agent-user-avatar"
                aria-hidden="true"
              >
                <UserOutlined />
              </span>
            </div>
            {(hasVisibleRunOutput(run) || !busy) && (
              <RunEvents
                run={run}
                agentName={agent.botName}
                actions={
                  (run.answer || run.status !== 'running') && (
                    <div className="agent-answer-actions">
                      {run.answer && (
                        <Button
                          type="text"
                          size="small"
                          icon={
                            copiedId === run.id ? (
                              <CheckOutlined />
                            ) : (
                              <CopyOutlined />
                            )
                          }
                          aria-label={
                            copiedId === run.id ? '已复制回答' : '复制回答'
                          }
                          title={copiedId === run.id ? '已复制' : '复制回答'}
                          onClick={() => {
                            if (copy(run.answer, { format: 'text/plain' }))
                              setCopiedId(run.id);
                            else setError('无法复制，请选择回答文本后复制。');
                          }}
                        />
                      )}
                      {canRegenerateRun(run) &&
                        (() => {
                          const action = regenerateAction(
                            run,
                            needsFileUpload(run)
                          );
                          return (
                            <Button
                              type="text"
                              size="small"
                              icon={<ReloadOutlined />}
                              aria-label={action.label}
                              title={action.label}
                              disabled={
                                busy ||
                                stopping ||
                                loading ||
                                running ||
                                !historyLoaded
                              }
                              onClick={() => void send(run)}
                            >
                              {action.showText ? action.label : null}
                            </Button>
                          );
                        })()}
                    </div>
                  )
                }
              >
                {(run.answer ||
                  run.status !== 'running' ||
                  !busy ||
                  run.files?.some(file => file.direction === 'output')) && (
                  <>
                    {run.status !== 'completed' && run.status !== 'running' && (
                      <div className="agents-answer-meta">
                        <span className={`agents-status ${run.status}`}>
                          {statusText[run.status] || run.status}
                        </span>
                      </div>
                    )}
                    {recoveryNotice(run) && (
                      <p role="alert" className="agents-recovery-warning">
                        {recoveryNotice(run)}
                      </p>
                    )}
                    {run.answer && (
                      <MarkdownRender
                        content={run.answer}
                        isSending={busy && index === runs.length - 1}
                      />
                    )}
                    <div className="attachment-strip">
                      {run.files
                        ?.filter(file => file.direction === 'output')
                        .map(file => (
                          <Attachment
                            key={file.id}
                            agentId={agent.id}
                            file={file}
                          />
                        ))}
                    </div>
                    {!run.answer &&
                      !run.files?.some(file => file.direction === 'output') &&
                      run.status !== 'running' && (
                        <p className="agents-muted">本次执行未生成文本回答。</p>
                      )}
                    {run.status === 'running' && !busy && (
                      <p className="agents-muted">
                        运行尚未结束，可在会话历史中刷新，或停止生成。
                      </p>
                    )}
                  </>
                )}
              </RunEvents>
            )}
          </article>
        ))}
      </div>
      {error && (
        <div role="alert" className="agents-error agents-error-action">
          <span>{error}</span>
          <button
            type="button"
            disabled={busy || stopping || loading}
            onClick={() =>
              void refresh().catch(reason => setError(errorText(reason)))
            }
          >
            刷新历史
          </button>
        </div>
      )}
      {steeringError && (
        <div role="alert" className="agents-error">
          {steeringError}
        </div>
      )}
      <AgentComposer
        value={question}
        onChange={value => {
          setQuestion(value);
          setSteeringError('');
        }}
        onSend={() => void (busy || running ? steer() : send())}
        onStop={() => void stop()}
        active={busy || stopping || running}
        steerable
        stopping={stopping}
        disabled={loading}
        sendDisabled={
          loading ||
          !historyLoaded ||
          attachmentState.blocked ||
          uploading ||
          stopping ||
          steering ||
          ((busy || running) && !steerableRunId) ||
          !question.trim()
        }
        stopDisabled={
          !runId.current &&
          !runs.some(
            run => run.status === 'running' && !run.id.startsWith('pending-')
          )
        }
        attachmentHint={attachmentState.message}
        uploading={uploading}
        files={files}
        mediaUrl={file => `/console-api/agents/${agent.id}/files/${file.id}`}
        fileInput={fileInput}
        uploadDisabled={busy || stopping || running}
        onUpload={selected => void upload(selected)}
        onRemove={id =>
          setFiles(current => current.filter(item => item.id !== id))
        }
        debug={session.kind === 'debug'}
      />
    </section>
  );
}

export default function Conversation({
  agent,
  kind,
  onGuardChange,
  embedded = false,
  standalone = false,
}: {
  agent: AgentDefinition;
  kind: AgentKind;
  embedded?: boolean;
  standalone?: boolean;
  onGuardChange: (reason: string) => void;
}) {
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [selected, setSelected] = useState<AgentSession | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AgentSession | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sessionGuard, setSessionGuard] = useState('');
  const [pendingChange, setPendingChange] = useState<(() => void) | null>(null);
  const submitting = useRef(false);
  const [revision, setRevision] = useState(0);
  const [messageRevision, setMessageRevision] = useState(0);
  const [refreshDisabled, setRefreshDisabled] = useState(true);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    let active = true;
    setLoading(true);
    setError('');
    listAgentSessions(agent.id, kind)
      .then(result => {
        if (active) {
          setSessions(result);
          setSelected(current => current || result[0] || null);
        }
      })
      .catch(reason => {
        if (active) setError(errorText(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      alive.current = false;
    };
  }, [agent.id, kind, revision]);
  useEffect(() => {
    onGuardChange(sessionGuard);
    return () => onGuardChange('');
  }, [onGuardChange, sessionGuard]);
  const requestChange = (action: () => void) => {
    if (sessionGuard) setPendingChange(() => action);
    else action();
  };
  const create = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const session = await createAgentSession(agent.id, kind, '新会话');
      if (alive.current) {
        setSessions(current => [session, ...current]);
        setSelected(session);
        setShowHistory(false);
      }
    } catch (reason) {
      if (alive.current) setError(errorText(reason));
    } finally {
      submitting.current = false;
      if (alive.current) setBusy(false);
    }
  };
  const remove = async (session: AgentSession) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      await deleteAgentSession(agent.id, session.id);
      if (alive.current) {
        setSessions(current => current.filter(row => row.id !== session.id));
        setSelected(current => (current?.id === session.id ? null : current));
        setDeleteTarget(null);
      }
    } catch (reason) {
      if (alive.current) setError(errorText(reason));
    } finally {
      submitting.current = false;
      if (alive.current) setBusy(false);
    }
  };
  return (
    <div
      className={`agents-chat-layout${embedded ? ' agents-chat-embedded' : ''}${standalone ? ' agents-chat-standalone' : ''}`}
    >
      <div className="agent-preview-toolbar">
        <div className="agent-chat-identity">
          {standalone && (
            <img className="agent-chat-avatar" src={agentAvatar} alt="" />
          )}
          {!standalone && (
            <img className="agent-debug-icon" src={agentDebugIcon} alt="" />
          )}
          <h2 title={agent.botName}>
            {standalone ? agent.botName : '调试与预览'}
          </h2>
        </div>
        <Button
          type="text"
          icon={<HistoryOutlined />}
          aria-label="会话历史"
          title="会话历史"
          aria-expanded={showHistory}
          onClick={() => setShowHistory(value => !value)}
        />
        <Button
          type="text"
          icon={<PlusOutlined />}
          disabled={busy || loading}
          onClick={() => requestChange(() => void create())}
        >
          新对话
        </Button>
      </div>
      <Drawer
        title="会话历史"
        placement="right"
        width={320}
        open={showHistory}
        onClose={() => setShowHistory(false)}
        rootClassName="agent-history-drawer"
      >
        <aside className="agents-session-list">
          <div className="agent-history-actions">
            <Button
              type="text"
              size="small"
              icon={<ReloadOutlined />}
              disabled={
                busy || loading || (Boolean(selected) && refreshDisabled)
              }
              onClick={() => {
                setRevision(value => value + 1);
                setMessageRevision(value => value + 1);
              }}
            >
              刷新历史
            </Button>
          </div>
          {error && (
            <Alert
              type="error"
              showIcon
              message={error}
              action={
                <Button
                  disabled={busy || loading}
                  onClick={() => setRevision(value => value + 1)}
                >
                  重试读取会话
                </Button>
              }
            />
          )}
          <button
            className="primary"
            disabled={busy || loading}
            onClick={() => requestChange(() => void create())}
          >
            新建{kind === 'debug' ? '调试' : '聊天'}会话
          </button>
          {loading && <Skeleton active paragraph={{ rows: 3 }} />}
          {!loading && !error && !sessions.length && (
            <p className="agents-muted">暂无会话</p>
          )}
          {sessions.map(session => (
            <div
              className={`agents-session ${selected?.id === session.id ? 'selected' : ''}`}
              key={session.id}
            >
              <button
                disabled={busy}
                aria-current={selected?.id === session.id ? 'true' : undefined}
                onClick={() => {
                  if (selected?.id !== session.id)
                    requestChange(() => {
                      setSelected(session);
                      setShowHistory(false);
                    });
                }}
              >
                {session.title || '未命名会话'}
                <small>{session.updatedAt}</small>
              </button>
              <button
                aria-label={`删除会话 ${session.title}`}
                disabled={busy}
                onClick={() => {
                  setError('');
                  setDeleteTarget(session);
                }}
              >
                <DeleteOutlined />
              </button>
            </div>
          ))}
        </aside>
      </Drawer>
      <div className="agents-chat-main">
        {loading && !selected && <Skeleton active paragraph={{ rows: 4 }} />}
        {error && (
          <div role="alert" className="agents-error agents-error-action">
            <span>{error}</span>
            <button
              type="button"
              disabled={busy}
              onClick={() => setRevision(value => value + 1)}
            >
              重试读取会话
            </button>
          </div>
        )}
        {selected ? (
          <SessionMessages
            key={selected.id}
            agent={agent}
            session={selected}
            onChanged={() => setRevision(value => value + 1)}
            onGuardChange={setSessionGuard}
            refreshRevision={messageRevision}
            onRefreshStateChange={setRefreshDisabled}
          />
        ) : (
          !loading &&
          !error && (
            <div className="agents-empty">
              {embedded || standalone ? (
                <>
                  <img
                    src={agentAvatar}
                    alt=""
                    className="agent-preview-empty-avatar"
                  />
                  <h3>
                    {kind === 'debug'
                      ? '开始调试你的 Agent'
                      : '开始与 Agent 对话'}
                  </h3>
                  <p>
                    {kind === 'debug'
                      ? '创建会话，测试提示词、工具调用与知识检索。'
                      : '发送一条消息，开始使用这个 Agent。'}
                  </p>
                  <button
                    className="primary"
                    disabled={busy || loading}
                    onClick={() => requestChange(() => void create())}
                  >
                    <PlusOutlined /> 新建{kind === 'debug' ? '调试' : '聊天'}
                    会话
                  </button>
                </>
              ) : (
                '创建或选择一个会话。调试与聊天的历史分别保存。'
              )}
            </div>
          )
        )}
      </div>
      <Modal
        title="离开当前会话？"
        open={pendingChange !== null}
        okText="继续切换"
        cancelText="留在会话"
        onCancel={() => setPendingChange(null)}
        onOk={() => {
          const action = pendingChange;
          setPendingChange(null);
          action?.();
        }}
      >
        <p>{sessionGuard}</p>
      </Modal>
      <Modal
        title={kind === 'debug' ? '删除调试会话' : '删除聊天会话'}
        open={deleteTarget !== null}
        okText="删除会话"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        cancelButtonProps={{ disabled: busy }}
        confirmLoading={busy}
        closable={!busy}
        keyboard={!busy}
        maskClosable={!busy}
        onCancel={() => {
          if (!submitting.current) setDeleteTarget(null);
        }}
        onOk={() => {
          if (deleteTarget) void remove(deleteTarget);
        }}
      >
        <p>
          删除 Agent“{agent.botName}”的{kind === 'debug' ? '调试' : '聊天'}会话“
          {deleteTarget?.title || '未命名会话'}”？
        </p>
        {deleteTarget?.id === selected?.id && sessionGuard && (
          <p>{sessionGuard}</p>
        )}
        {error && (
          <p role="alert" className="agents-error">
            {error}
          </p>
        )}
      </Modal>
    </div>
  );
}
