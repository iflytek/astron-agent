import {
  AgentMedia,
  attachmentAccept,
  attachmentSupport,
  validateAttachments,
} from '@/components/agent-media';
import type { GenerationOperation, ModelCapabilities } from '@/types/model';
import { uploadAgentFile, type AgentFile } from '@/services/agents';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Alert, Button, Drawer, Input, Modal, Skeleton } from 'antd';
import {
  ArrowUpOutlined,
  PaperClipOutlined,
  CheckOutlined,
  CopyOutlined,
  DeleteOutlined,
  HistoryOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  MessageOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { v4 as uuid } from 'uuid';
import copy from 'copy-to-clipboard';
import SandboxFileBrowser from '@/components/sandbox-file-browser';
import SuperAgentAnswers from '@/components/super-agent-answers';
import SuperAgentIcon from '@/components/super-agent-icon';
import { errorText } from '@/pages/agents/errors';
import type { AgentKind, AgentSession } from '@/services/agents';
import {
  createSuperAgentSession,
  deleteSuperAgentSession,
  getSuperAgentMessages,
  listSuperAgentSessions,
  stopSuperAgentRun,
  streamSuperAgent,
  summarizeSuperAgentRun,
  type Dispatch,
  type MemberActivity,
  type RoutingMessage,
  type Run,
  type RunEvent,
} from '@/services/super-agents';
import MemberExecutionPanel, {
  isPendingTaskStatus,
  RUN_STATUS_LABELS,
} from './components/member-execution-panel';
import {
  applySuperRunEvent,
  canSummarizeSuperRun,
  hasPersistedSuperRequest,
  resolveSuperRequest,
  upsertSuperRun,
  type PendingSuperRequest,
} from './run-state';
import styles from './workspace.module.scss';

interface TurnProps {
  readonly agentId: number;
  readonly run: Run;
  readonly openFiles: (task: Dispatch) => void;
  readonly onSummarize: (id: string) => void;
  readonly summarizing: boolean;
  readonly summarizeDisabled?: boolean;
}

function Turn({
  agentId,
  run,
  openFiles,
  onSummarize,
  summarizing,
  summarizeDisabled = false,
}: TurnProps): ReactElement {
  const members = new Map<string, Dispatch>();
  const activity = new Map<string, MemberActivity[]>();
  const routingMessages = new Map<string, RoutingMessage>();
  let stage = '';
  const errors = new Set<string>();
  for (const item of run.events || []) {
    if (item.type === 'dispatch') {
      members.set(item.data.taskId, {
        ...members.get(item.data.taskId),
        ...item.data,
      });
    } else if (item.type === 'memberActivity') {
      const steps = activity.get(item.data.taskId) || [];
      steps.push(item.data);
      activity.set(item.data.taskId, steps);
    } else if (item.type === 'stage') {
      stage = item.data.stage;
    } else if (item.type === 'routingMessage') {
      routingMessages.set(item.data.id, item.data);
    } else if (item.type === 'error') {
      if (item.data.message) errors.add(item.data.message);
    }
  }
  const possiblySummarize = canSummarizeSuperRun(run);

  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const active = run.status === 'running';
  const taskList = [...members.values()];
  const pendingCount = taskList.filter(task =>
    isPendingTaskStatus(task.status)
  ).length;
  const progress =
    stage === 'replanning'
      ? '正在评估成员结果'
      : stage === 'summarizing' || stage === 'summary'
        ? '正在整理结果'
        : pendingCount > 0
          ? `正在等待 ${pendingCount} 项任务完成`
          : stage === 'executing'
            ? '正在等待成员结果'
            : '正在分配任务';

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    []
  );

  const handleCopy = () => {
    const ok = copy(run.answer);
    setCopied(ok);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    if (ok) {
      copyTimer.current = window.setTimeout(() => {
        copyTimer.current = null;
        setCopied(false);
      }, 1800);
    }
  };

  return (
    <article className={styles.turn}>
      <div className={styles.questionRow}>
        <div className={styles.question}>
          {run.question}
          <div className="attachment-strip">
            {run.files
              ?.filter(file => file.direction !== 'output')
              .map(file => (
                <AgentMedia
                  key={file.id}
                  file={file}
                  url={`/console-api/super-agents/${agentId}/files/${file.id}`}
                />
              ))}
          </div>
        </div>
      </div>
      <div className={styles.answer}>
        {active && taskList.length === 0 && (
          <div aria-live="polite" className={styles.routingBanner}>
            <span
              className={styles.pulseDot}
              data-tone="running"
              aria-hidden="true"
            />
            <span>{progress}</span>
          </div>
        )}

        {taskList.length > 0 && (
          <MemberExecutionPanel
            tasks={taskList}
            members={members}
            activityMap={activity}
            active={active}
            progressText={progress}
            openFiles={openFiles}
          />
        )}

        <SuperAgentAnswers
          messages={[...routingMessages.values()]}
          answer={run.answer}
          isSending={active}
        />

        <div className="attachment-strip">
          {run.files
            ?.filter(file => file.direction === 'output')
            .map(file => (
              <AgentMedia
                key={file.id}
                file={file}
                preview
                url={`/console-api/super-agents/${agentId}/files/${file.id}`}
              />
            ))}
        </div>
        {!active && run.status !== 'completed' && (
          <p role="status" className={styles.runTerminalNote}>
            {RUN_STATUS_LABELS[run.status] || run.status}
          </p>
        )}

        {[...errors].map(detail => (
          <Alert type="warning" showIcon message={detail} key={detail} />
        ))}

        {!active && (run.answer || possiblySummarize) && (
          <div className={styles.turnActions}>
            {run.answer && (
              <Button
                type="text"
                size="small"
                icon={copied ? <CheckOutlined /> : <CopyOutlined />}
                onClick={handleCopy}
              >
                {copied ? '已复制' : '复制答复'}
              </Button>
            )}
            {possiblySummarize && (
              <Button
                size="small"
                loading={summarizing}
                disabled={summarizeDisabled && !summarizing}
                onClick={() => onSummarize(run.id)}
              >
                重新汇总
              </Button>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

export interface SuperConversationProps {
  readonly id: number;
  readonly kind: AgentKind;
  readonly ready: boolean;
  readonly mediaCapabilities?: ModelCapabilities;
  readonly generationOperations?: GenerationOperation[];
  readonly disabledReason: string;
  readonly agentName?: string;
  readonly agentDescription?: string;
  readonly memberCount?: number;
}

export default function SuperConversation({
  id,
  kind,
  ready,
  disabledReason,
  generationOperations,
  mediaCapabilities,
  agentName,
  agentDescription,
  memberCount = 0,
}: SuperConversationProps): ReactElement {
  const debug = kind === 'debug';
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [sessionFilter, setSessionFilter] = useState('');
  const [railOpen, setRailOpen] = useState(true);
  const [session, setSession] = useState<string | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [files, setFiles] = useState<AgentFile[]>([]);
  const attachmentState = attachmentSupport(files, mediaCapabilities);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [fileMember, setFileMember] = useState<Dispatch | null>(null);
  const [remove, setRemove] = useState<AgentSession | null>(null);
  const [reading, setReading] = useState(true);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [summarizing, setSummarizing] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const sessionRef = useRef<string | null>(null);
  const mounted = useRef(false);
  const action = useRef(false);
  const stream = useRef<AbortController | null>(null);
  const retry = useRef<PendingSuperRequest | null>(null);
  const readSequence = useRef(0);
  const scroll = useRef<HTMLDivElement>(null);
  const followOutput = useRef(true);
  const historyButton = useRef<HTMLButtonElement>(null);

  const activeRun = runs.find(run => run.status === 'running');
  const busy = sending || stopping || Boolean(activeRun);

  const reconcileRetry = (found: Run[]) => {
    const pending = retry.current;
    if (!pending || !hasPersistedSuperRequest(found, pending)) return;
    retry.current = null;
    setDraft(current => (current.trim() === pending.message ? '' : current));
    setFiles(current =>
      JSON.stringify(current.map(file => file.id)) === pending.attachments
        ? []
        : current
    );
  };

  const readMessages = async (
    sid: string,
    { clearActionError = false }: { clearActionError?: boolean } = {}
  ) => {
    const sequence = ++readSequence.current;
    setReading(true);
    setReadError('');
    try {
      const found = await getSuperAgentMessages(id, sid);
      if (
        mounted.current &&
        sequence === readSequence.current &&
        sessionRef.current === sid
      ) {
        reconcileRetry(found);
        setRuns(found);
        if (clearActionError) setActionError('');
      }
    } catch (cause) {
      if (mounted.current && sequence === readSequence.current)
        setReadError(errorText(cause));
    } finally {
      if (mounted.current && sequence === readSequence.current)
        setReading(false);
    }
  };

  const selectSession = (sid: string | null) => {
    followOutput.current = true;
    retry.current = null;
    sessionRef.current = sid;
    setSession(sid);
    setFiles([]);
    setRuns([]);
    setReadError('');
    setActionError('');
    if (sid) void readMessages(sid);
    else {
      readSequence.current++;
      setReading(false);
    }
  };

  const initialize = async () => {
    const sequence = ++readSequence.current;
    setReadError('');
    setReading(true);
    try {
      const found = await listSuperAgentSessions(id, kind);
      if (!mounted.current || sequence !== readSequence.current) return;
      setSessions(found);
      selectSession(found[0]?.id || null);
    } catch (cause) {
      if (!mounted.current || sequence !== readSequence.current) return;
      setReadError(errorText(cause));
      setReading(false);
    }
  };

  useEffect(() => {
    mounted.current = true;
    void initialize();
    return () => {
      mounted.current = false;
      readSequence.current++;
      stream.current?.abort();
    };
    // A changed Agent or conversation mode remounts this component.
  }, []);
  useEffect(() => {
    const container = scroll.current;
    if (container && followOutput.current)
      container.scrollTop = container.scrollHeight;
  }, [runs, sending]);

  const createSession = async () => {
    const created = await createSuperAgentSession(id, kind);
    if (mounted.current) {
      retry.current = null;
      setSessionFilter('');
      setSessions(previous => [created, ...previous]);
      sessionRef.current = created.id;
      setSession(created.id);
      setRuns([]);
    }
    return created.id;
  };
  const newChat = async () => {
    if (action.current || busy) return;
    action.current = true;
    setStarting(true);
    setActionError('');
    try {
      await createSession();
      if (mounted.current) setHistoryOpen(false);
    } catch (cause) {
      if (mounted.current) setActionError(errorText(cause));
    } finally {
      action.current = false;
      if (mounted.current) setStarting(false);
    }
  };

  const consumeTurn = (message: string, summary = false) => {
    let runId: string | null = null;
    const onEvent = (event: RunEvent) => {
      if (!mounted.current) return;
      if (event.type === 'run') {
        runId = event.data.id;
        const receivedId = runId;
        if (!summary) retry.current = null;
        const question = event.data.question || message;
        const sessionId = event.data.sessionId;
        setSessions(current => {
          const selected = current.find(item => item.id === sessionId);
          if (!selected) return current;
          const title =
            selected.title === '新会话'
              ? Array.from(question).slice(0, 80).join('')
              : selected.title;
          return [
            { ...selected, title, updatedAt: new Date().toISOString() },
            ...current.filter(item => item.id !== sessionId),
          ];
        });
        setRuns(current =>
          upsertSuperRun(current, {
            id: receivedId,
            question,
            files: summary ? [] : files,
            answer: '',
            status: 'running',
            events: summary
              ? [{ type: 'stage', data: { stage: 'summarizing' } }]
              : [],
            createdAt: new Date().toISOString(),
          })
        );
        return;
      }
      if (!runId) return;
      const receivedId = runId;
      setRuns(current => applySuperRunEvent(current, receivedId, event));
    };
    return { onEvent, acknowledged: () => runId !== null };
  };

  const send = async () => {
    const message = draft.trim();
    if (
      !message ||
      attachmentState.blocked ||
      !ready ||
      uploading ||
      busy ||
      reading ||
      readError ||
      action.current
    )
      return;
    action.current = true;
    setActionError('');
    setSending(true);
    setDraft('');
    followOutput.current = true;
    const controller = new AbortController();
    stream.current = controller;
    const consumer = consumeTurn(message);
    let selected: string | null = null;
    try {
      const existingSession = sessionRef.current;
      selected = existingSession || (await createSession());
      if (controller.signal.aborted) return;
      const fileIds = files.map(file => file.id);
      const request = resolveSuperRequest(
        retry.current,
        {
          session: selected,
          message,
          fileIds,
          knownRunIds: existingSession ? runs.map(item => item.id) : [],
        },
        uuid
      );
      retry.current = request;
      await streamSuperAgent(
        id,
        selected,
        {
          message,
          files: fileIds,
          requestId: request.requestId,
        },
        consumer.onEvent,
        controller.signal
      );
      setFiles([]);
      retry.current = null;
    } catch (cause) {
      if (mounted.current && !controller.signal.aborted) {
        if (!consumer.acknowledged()) setDraft(current => current || message);
        else setFiles([]);
        setActionError(errorText(cause));
      }
    } finally {
      if (stream.current === controller) stream.current = null;
      if (
        mounted.current &&
        selected &&
        !controller.signal.aborted &&
        (consumer.acknowledged() || retry.current)
      )
        await readMessages(selected);
      action.current = false;
      if (mounted.current) setSending(false);
    }
  };

  const stop = async () => {
    if (!activeRun || stopping) return;
    const targetId = activeRun.id;
    const sid = sessionRef.current;
    setStopping(true);
    setActionError('');
    try {
      await stopSuperAgentRun(id, targetId);
      if (!mounted.current || !sid || sessionRef.current !== sid) return;
      stream.current?.abort();
      // Superseded reads skip their finally handler. Release the loading
      // state here while the stop poll owns the session.
      setReading(false);
      setReadError('');
      for (let attempt = 0; attempt < 40 && mounted.current; attempt++) {
        const sequence = ++readSequence.current;
        const found = await getSuperAgentMessages(id, sid);
        if (
          !mounted.current ||
          sequence !== readSequence.current ||
          sessionRef.current !== sid
        )
          return;
        reconcileRetry(found);
        setRuns(found);
        const stopped = found.find(row => row.id === targetId);
        if (stopped && stopped.status !== 'running') {
          setActionError('');
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (mounted.current)
        setActionError('停止请求已提交，终态尚未确认，请刷新历史查看。');
    } catch (cause) {
      if (mounted.current) setActionError(errorText(cause));
    } finally {
      if (mounted.current) setStopping(false);
    }
  };

  const summarize = async (run: string) => {
    if (action.current || busy) return;
    action.current = true;
    setSummarizing(run);
    setSending(true);
    setActionError('');
    const consumer = consumeTurn(
      runs.find(item => item.id === run)?.question || '重新汇总',
      true
    );
    const controller = new AbortController();
    stream.current = controller;
    try {
      await summarizeSuperAgentRun(
        id,
        run,
        consumer.onEvent,
        controller.signal
      );
    } catch (cause) {
      if (mounted.current && !controller.signal.aborted)
        setActionError(errorText(cause));
    } finally {
      if (stream.current === controller) stream.current = null;
      if (mounted.current) {
        if (
          sessionRef.current &&
          !controller.signal.aborted &&
          consumer.acknowledged()
        )
          await readMessages(sessionRef.current);
        setSummarizing(null);
        setSending(false);
      }
      action.current = false;
    }
  };

  const removeSession = async () => {
    if (!remove || action.current || busy) return;
    action.current = true;
    setDeleting(true);
    setActionError('');
    try {
      await deleteSuperAgentSession(id, remove.id);
      if (!mounted.current) return;
      const remaining = sessions.filter(row => row.id !== remove.id);
      setSessions(remaining);
      if (session === remove.id) selectSession(remaining[0]?.id || null);
      setRemove(null);
    } catch (cause) {
      if (mounted.current) setActionError(errorText(cause));
    } finally {
      if (mounted.current) setDeleting(false);
      action.current = false;
    }
  };

  const upload = async (selected: FileList | null) => {
    if (!selected?.length || action.current || busy || uploading) return;
    const sid = sessionRef.current;
    action.current = true;
    setUploading(true);
    setActionError('');
    try {
      validateAttachments(selected, files);
      for (const file of Array.from(selected)) {
        const uploaded = await uploadAgentFile(id, file, true);
        if (!mounted.current || sessionRef.current !== sid) return;
        setFiles(current => [...current, uploaded]);
      }
    } catch (reason) {
      if (mounted.current) setActionError(errorText(reason));
    } finally {
      action.current = false;
      if (mounted.current) {
        setUploading(false);
        if (fileInput.current) fileInput.current.value = '';
      }
    }
  };
  const sendDisabled =
    uploading ||
    !ready ||
    reading ||
    Boolean(readError) ||
    busy ||
    starting ||
    Boolean(summarizing);

  const normalizedFilter = sessionFilter.trim().toLowerCase();
  const visibleSessions = normalizedFilter
    ? sessions.filter(row => row.title.toLowerCase().includes(normalizedFilter))
    : sessions;

  const historySearchInput = (
    <div className={styles.historySearchWrap}>
      <Input
        size="small"
        allowClear
        prefix={<SearchOutlined />}
        aria-label="搜索会话历史"
        placeholder="搜索会话..."
        value={sessionFilter}
        onChange={event => setSessionFilter(event.target.value)}
        className={styles.historySearch}
      />
    </div>
  );

  const historyList = visibleSessions.length ? (
    <ul className={styles.historyList}>
      {visibleSessions.map(row => (
        <li key={row.id} data-current={row.id === session || undefined}>
          <button
            type="button"
            className={styles.sessionButton}
            title={row.title}
            aria-label={row.title}
            aria-current={row.id === session ? 'true' : undefined}
            disabled={busy || reading}
            onClick={() => {
              selectSession(row.id);
              setHistoryOpen(false);
            }}
          >
            <MessageOutlined className={styles.sessionIcon} />
            <span className={styles.sessionTitle}>{row.title}</span>
          </button>
          <Button
            type="text"
            size="small"
            className={styles.sessionDelete}
            icon={<DeleteOutlined />}
            aria-label={'删除会话 ' + row.title}
            disabled={busy}
            onClick={() => setRemove(row)}
          />
        </li>
      ))}
    </ul>
  ) : (
    <div className={styles.historyEmptyWrap}>
      <p className={styles.historyEmpty}>
        {normalizedFilter ? '没有匹配的会话' : '还没有会话'}
      </p>
      {normalizedFilter && (
        <Button type="link" size="small" onClick={() => setSessionFilter('')}>
          清空搜索
        </Button>
      )}
    </div>
  );

  return (
    <section
      className={styles.conversation}
      data-mode={kind}
      data-rail={!debug && railOpen ? 'open' : 'closed'}
      aria-label={debug ? '调试与预览' : '对话'}
    >
      {!debug && railOpen && (
        <aside className={styles.historyRail} aria-label="会话历史">
          <div className={styles.historyRailTop}>
            <div className={styles.historyHeader}>
              <h2>会话历史</h2>
              <button
                type="button"
                className={styles.circleAction}
                aria-label="新建会话"
                title="新建会话"
                disabled={busy || reading || starting}
                onClick={() => void newChat()}
              >
                <PlusOutlined />
              </button>
            </div>
            {historySearchInput}
          </div>
          {historyList}
        </aside>
      )}

      <div className={styles.chatPane}>
        <header className={styles.paneToolbar}>
          <div className={styles.paneIdentity}>
            {!debug && (
              <Button
                type="text"
                size="small"
                className={styles.railToggleBtn}
                icon={railOpen ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
                aria-label={railOpen ? '收起会话列表' : '展开会话列表'}
                title={railOpen ? '收起会话列表' : '展开会话列表'}
                aria-expanded={railOpen}
                onClick={() => setRailOpen(open => !open)}
              />
            )}
            <SuperAgentIcon size="sm" variant={debug ? 'plain' : 'badge'} />
            {debug ? (
              <h2>调试与预览</h2>
            ) : (
              <>
                <h1 className={styles.paneTitle}>
                  {agentName || 'Super Agent'}
                </h1>
                {memberCount > 0 && (
                  <span className={styles.paneMetaPill}>
                    {memberCount} 个成员
                  </span>
                )}
              </>
            )}
          </div>
          <div className={styles.paneToolbarActions}>
            {session && (
              <Button
                type="text"
                size="small"
                className={styles.toolbarBtn}
                icon={<ReloadOutlined />}
                disabled={sending || reading || stopping}
                onClick={() =>
                  void readMessages(session, { clearActionError: true })
                }
              >
                刷新历史
              </Button>
            )}
            <Button
              ref={historyButton}
              type="text"
              size="small"
              className={
                !debug && railOpen ? styles.mobileHistoryBtn : styles.toolbarBtn
              }
              icon={<HistoryOutlined />}
              aria-label="历史"
              title={debug ? '调试历史' : '对话历史'}
              onClick={() => setHistoryOpen(true)}
            />
            <Button
              type="text"
              size="small"
              className={styles.toolbarBtn}
              icon={<PlusOutlined />}
              disabled={busy || reading}
              loading={starting}
              onClick={() => void newChat()}
            >
              新对话
            </Button>
          </div>
        </header>

        <div
          className={styles.transcript}
          ref={scroll}
          onScroll={event => {
            const pane = event.currentTarget;
            followOutput.current =
              pane.scrollHeight - pane.scrollTop - pane.clientHeight < 80;
          }}
        >
          {readError && (
            <Alert
              type="error"
              showIcon
              message="无法读取会话记录"
              description={readError}
              action={
                <Button
                  onClick={() =>
                    session ? void readMessages(session) : void initialize()
                  }
                >
                  重试
                </Button>
              }
            />
          )}
          {reading && !sending && (
            <div aria-label="正在读取会话记录" aria-busy="true">
              <Skeleton active title={false} paragraph={{ rows: 3 }} />
            </div>
          )}
          {!reading && !readError && runs.length === 0 && (
            <div className={styles.welcomeState}>
              <SuperAgentIcon size="lg" variant="badge" />
              <h3>
                {debug
                  ? '开始调试你的 Super Agent'
                  : `开始与 ${agentName || 'Super Agent'} 对话`}
              </h3>
              {!debug && agentDescription && <p>{agentDescription}</p>}
              {memberCount > 0 && (
                <span className={styles.welcomeChip}>
                  已配置 {memberCount} 个成员 Agent
                </span>
              )}
            </div>
          )}
          {runs.map(run => (
            <Turn
              key={run.id}
              agentId={id}
              run={run}
              openFiles={setFileMember}
              onSummarize={rid => void summarize(rid)}
              summarizing={summarizing === run.id}
              summarizeDisabled={busy || stopping || reading}
            />
          ))}
        </div>

        <footer className={styles.composerWrap}>
          <div className={styles.composerInner}>
            {actionError && (
              <Alert
                className={styles.composerAlert}
                type="error"
                showIcon
                message={actionError}
                action={
                  session ? (
                    <Button
                      size="small"
                      disabled={sending || reading || stopping}
                      onClick={() =>
                        void readMessages(session, { clearActionError: true })
                      }
                    >
                      刷新历史
                    </Button>
                  ) : undefined
                }
              />
            )}
            {!ready && (
              <p className={styles.readinessBanner}>{disabledReason}</p>
            )}
            <div
              onDragOver={e => {
                if (e.dataTransfer.types.includes('Files')) e.preventDefault();
              }}
              onDrop={e => {
                if (e.dataTransfer.files.length) {
                  e.preventDefault();
                  if (!sendDisabled) void upload(e.dataTransfer.files);
                }
              }}
              onPaste={e => {
                if (e.clipboardData.files.length) {
                  e.preventDefault();
                  if (!sendDisabled) void upload(e.clipboardData.files);
                }
              }}
              className={styles.composerCapsule}
              data-disabled={!ready || undefined}
            >
              <div className="attachment-strip attachment-strip--draft">
                {files.map(file => (
                  <AgentMedia
                    key={file.id}
                    file={file}
                    url={`/console-api/super-agents/${id}/files/${file.id}`}
                    removeDisabled={busy || uploading}
                    onRemove={() =>
                      setFiles(current =>
                        current.filter(item => item.id !== file.id)
                      )
                    }
                  />
                ))}
              </div>
              <Input.TextArea
                className={styles.composerInput}
                variant="borderless"
                aria-label={debug ? '测试消息' : '消息'}
                placeholder={
                  generationOperations?.length
                    ? '描述你希望生成的内容，或输入问题'
                    : debug
                      ? '输入测试消息'
                      : `向 ${agentName || 'Super Agent'} 发送任务`
                }
                autoSize={{ minRows: 1, maxRows: 6 }}
                maxLength={32000}
                value={draft}
                onChange={event => setDraft(event.target.value)}
                onKeyDown={event => {
                  if (
                    event.key === 'Enter' &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing &&
                    event.nativeEvent.keyCode !== 229
                  ) {
                    event.preventDefault();
                    void send();
                  }
                }}
              />
              {attachmentState.message && (
                <p role="status">{attachmentState.message}</p>
              )}
              <div className={styles.composerBottomBar}>
                <input
                  hidden
                  ref={fileInput}
                  type="file"
                  multiple
                  accept={attachmentAccept}
                  onChange={e => void upload(e.target.files)}
                />
                <Button
                  type="text"
                  icon={<PaperClipOutlined />}
                  aria-label="添加文件"
                  title="添加文件"
                  loading={uploading}
                  disabled={sendDisabled || files.length >= 10}
                  onClick={() => fileInput.current?.click()}
                />

                <div className={styles.composerActions}>
                  {busy ? (
                    <>
                      {!sending && !stopping && session && (
                        <Button
                          size="small"
                          className={styles.roundButton}
                          icon={<ReloadOutlined />}
                          onClick={() =>
                            void readMessages(session, {
                              clearActionError: true,
                            })
                          }
                        >
                          刷新进度
                        </Button>
                      )}
                      <Button
                        danger
                        size="small"
                        className={styles.stopButton}
                        icon={<StopOutlined />}
                        disabled={!activeRun}
                        loading={stopping}
                        onClick={() => void stop()}
                      >
                        停止
                      </Button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className={styles.sendCircleButton}
                      aria-label="发送"
                      title="发送"
                      disabled={
                        sendDisabled || attachmentState.blocked || !draft.trim()
                      }
                      onClick={() => void send()}
                    >
                      <ArrowUpOutlined />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </footer>
      </div>

      <Drawer
        title={debug ? '调试历史' : '对话历史'}
        rootClassName={styles.superDrawer}
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        afterOpenChange={open => {
          if (!open) historyButton.current?.focus();
        }}
      >
        <div className={styles.drawerHistoryBody}>
          {historySearchInput}
          {historyList}
        </div>
      </Drawer>

      <Drawer
        title={fileMember ? fileMember.name + ' 的沙箱文件' : '沙箱文件'}
        rootClassName={styles.superDrawer}
        open={!!fileMember}
        onClose={() => setFileMember(null)}
        width={720}
        styles={{ wrapper: { maxWidth: '100vw' } }}
      >
        {fileMember && (
          <div className={styles.sandboxDrawerBody}>
            <SandboxFileBrowser
              kind="agent"
              id={String(fileMember.agentId)}
              readOnly
            />
          </div>
        )}
      </Drawer>

      <Modal
        title="删除会话"
        open={!!remove}
        onOk={() => void removeSession()}
        onCancel={() => !deleting && setRemove(null)}
        confirmLoading={deleting}
        okText="删除"
        cancelText="取消"
        okButtonProps={{ danger: true }}
      >
        <p>删除「{remove?.title}」及其中的对话记录？</p>
        {actionError && <Alert type="error" showIcon message={actionError} />}
      </Modal>
    </section>
  );
}
