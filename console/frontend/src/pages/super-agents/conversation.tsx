import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Alert, Button, Drawer, Empty, Input, Modal, Skeleton } from 'antd';
import {
  ApartmentOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  CopyOutlined,
  DeleteOutlined,
  FolderOpenOutlined,
  HistoryOutlined,
  LoadingOutlined,
  MessageOutlined,
  PlusOutlined,
  RightOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { v4 as uuid } from 'uuid';
import copy from 'copy-to-clipboard';
import MarkdownRender from '@/components/markdown-render';
import SandboxFileBrowser from '@/components/sandbox-file-browser';
import SuperAgentAnswers from '@/components/super-agent-answers';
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
import styles from './workspace.module.scss';

const statuses: Record<string, string> = {
  queued: '待执行',
  pending: '待执行',
  running: '执行中',
  completed: '已完成',
  partial: '部分完成',
  failed: '失败',
  timeout: '已超时',
  unavailable: '不可用',
  blocked: '前置任务未完成',
  cancelled: '已停止',
  interrupted: '连接已中断，请核对本轮结果',
};

function isPendingStatus(status: string): boolean {
  return status === 'queued' || status === 'pending' || status === 'running';
}

function TaskIcon({ status }: { status: string }): ReactElement {
  if (status === 'completed') return <CheckCircleOutlined />;
  if (status === 'running') return <LoadingOutlined />;
  if (status === 'queued' || status === 'pending')
    return <ClockCircleOutlined />;
  return <WarningOutlined />;
}

function MemberTrace({
  task,
  members,
  activity,
  openFiles,
}: {
  task: Dispatch;
  members: Map<string, Dispatch>;
  activity: MemberActivity[];
  openFiles: (task: Dispatch) => void;
}): ReactElement {
  const dependencies = task.dependsOn || [];
  const waitingForInput = dependencies.some(id => {
    const source = members.get(id);
    return !source || isPendingStatus(source.status);
  });
  const result = activity.find(item => item.kind === 'result');
  const steps = activity.filter(item => item.kind !== 'result');
  const status =
    task.status === 'queued' && waitingForInput
      ? '等待前置任务'
      : task.status === 'interrupted'
        ? '已中断'
        : statuses[task.status] || task.status;

  return (
    <li className={styles.traceItem}>
      <details>
        <summary className={styles.traceSummary}>
          <RightOutlined className={styles.chevron} />
          <strong>{task.name}</strong>
          <span className={styles.taskStatus} data-status={task.status}>
            <TaskIcon status={task.status} />
            {status}
          </span>
        </summary>
        <div className={styles.traceBody}>
          {dependencies.length > 0 && (
            <div className={styles.dependency}>
              <ApartmentOutlined /> {waitingForInput ? '依赖' : '结果来源'}{' '}
              {dependencies.map(id => members.get(id)?.name || id).join('、')}
            </div>
          )}
          {task.task && <p className={styles.assignment}>{task.task}</p>}
          {task.reason && <p className={styles.muted}>{task.reason}</p>}
          {steps.length > 0 && (
            <ol className={styles.steps} aria-label="工具活动">
              {steps.map((step, index) => (
                <li key={index}>
                  {step.kind === 'tool' ? (
                    <>使用工具 {step.name && <code>{step.name}</code>}</>
                  ) : step.kind === 'knowledge' ? (
                    '检索知识库'
                  ) : (
                    '已达到工具活动显示上限'
                  )}
                </li>
              ))}
            </ol>
          )}
          {result?.kind === 'result' && (
            <div className={styles.memberResult}>
              <h4>成员结果</h4>
              <MarkdownRender content={result.content} isSending={false} />
            </div>
          )}
          {task.hasWorkspace && (
            <Button
              type="link"
              size="small"
              icon={<FolderOpenOutlined />}
              onClick={() => openFiles(task)}
            >
              打开成员工作区
            </Button>
          )}
        </div>
      </details>
    </li>
  );
}

function Turn({
  run,
  openFiles,
  onSummarize,
  summarizing,
}: {
  run: Run;
  openFiles: (task: Dispatch) => void;
  onSummarize: (id: string) => void;
  summarizing: boolean;
}): ReactElement {
  const members = new Map<string, Dispatch>();
  const activity = new Map<string, MemberActivity[]>();
  const routingMessages = new Map<string, RoutingMessage>();
  let stage = '';
  let possiblySummarize = false;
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
      possiblySummarize ||= item.data.code === 'summary_failed';
    }
  }
  const [copied, setCopied] = useState(false);
  const active = run.status === 'running';
  const pendingCount = [...members.values()].filter(task =>
    isPendingStatus(task.status)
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

  return (
    <article className={styles.turn}>
      <div className={styles.question}>{run.question}</div>
      <div className={styles.answer}>
        {active && (
          <p aria-live="polite" className={styles.progress}>
            {progress}
          </p>
        )}
        {members.size > 0 && (
          <section className={styles.trace} aria-label="成员执行">
            <h3>
              <ApartmentOutlined /> 成员执行
            </h3>
            <ol className={styles.traceList}>
              {[...members.values()].map(task => (
                <MemberTrace
                  key={task.taskId}
                  task={task}
                  members={members}
                  activity={activity.get(task.taskId) || []}
                  openFiles={openFiles}
                />
              ))}
            </ol>
          </section>
        )}
        <SuperAgentAnswers
          messages={[...routingMessages.values()]}
          answer={run.answer}
          isSending={active}
        />
        {!active && run.status !== 'completed' && (
          <p role="status" className={styles.progress}>
            {statuses[run.status]}
          </p>
        )}
        {[...errors].map(detail => (
          <Alert type="warning" showIcon message={detail} key={detail} />
        ))}
        {!active && run.answer && (
          <Button
            type="text"
            size="small"
            icon={<CopyOutlined />}
            onClick={() => setCopied(copy(run.answer))}
          >
            {copied ? '已复制' : '复制答复'}
          </Button>
        )}
        {!active && possiblySummarize && (
          <Button
            size="small"
            loading={summarizing}
            onClick={() => onSummarize(run.id)}
          >
            重新汇总
          </Button>
        )}
      </div>
    </article>
  );
}

export default function SuperConversation({
  id,
  kind,
  ready,
  disabledReason,
}: {
  id: number;
  kind: AgentKind;
  ready: boolean;
  disabledReason: string;
}): ReactElement {
  const debug = kind === 'debug';
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [session, setSession] = useState<string | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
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
  const retry = useRef<{
    message: string;
    requestId: string;
    session: string;
  } | null>(null);
  const readSequence = useRef(0);
  const scroll = useRef<HTMLDivElement>(null);
  const followOutput = useRef(true);
  const historyButton = useRef<HTMLButtonElement>(null);

  const activeRun = runs.find(run => run.status === 'running');
  const busy = sending || Boolean(activeRun);

  const readMessages = async (sid: string) => {
    const sequence = ++readSequence.current;
    setReading(true);
    setReadError('');
    try {
      const found = await getSuperAgentMessages(id, sid);
      if (
        mounted.current &&
        sequence === readSequence.current &&
        sessionRef.current === sid
      )
        setRuns(found);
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
    sessionRef.current = sid;
    setSession(sid);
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
          current.some(item => item.id === receivedId)
            ? current
            : [
                ...current,
                {
                  id: receivedId,
                  question,
                  answer: '',
                  status: 'running',
                  events: summary
                    ? [{ type: 'stage', data: { stage: 'summarizing' } }]
                    : [],
                  createdAt: new Date().toISOString(),
                },
              ]
        );
        return;
      }
      if (!runId) return;
      const receivedId = runId;
      setRuns(current =>
        current.map(item => {
          if (item.id !== receivedId) return item;
          if (event.type === 'delta')
            return {
              ...item,
              answer: item.answer + (event.data.content || ''),
            };
          if (event.type === 'end')
            return { ...item, status: event.data.status };
          return { ...item, events: [...item.events, event] };
        })
      );
    };
    return { onEvent, acknowledged: () => runId !== null };
  };

  const send = async () => {
    const message = draft.trim();
    if (!message || !ready || busy || reading || readError || action.current)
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
      selected = sessionRef.current || (await createSession());
      if (controller.signal.aborted) return;
      const earlier = retry.current;
      const request =
        earlier?.message === message && earlier.session === selected
          ? earlier
          : { message, session: selected, requestId: uuid() };
      retry.current = request;
      await streamSuperAgent(
        id,
        selected,
        { message, requestId: request.requestId },
        consumer.onEvent,
        controller.signal
      );
      retry.current = null;
    } catch (cause) {
      if (mounted.current && !controller.signal.aborted) {
        if (!consumer.acknowledged()) setDraft(current => current || message);
        setActionError(errorText(cause));
      }
    } finally {
      stream.current = null;
      if (
        mounted.current &&
        selected &&
        (consumer.acknowledged() || retry.current)
      )
        await readMessages(selected);
      action.current = false;
      if (mounted.current) setSending(false);
    }
  };

  const stop = async () => {
    if (!activeRun || stopping) return;
    setStopping(true);
    setActionError('');
    try {
      await stopSuperAgentRun(id, activeRun.id);
      if (mounted.current && !sending && sessionRef.current)
        await readMessages(sessionRef.current);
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
        if (sessionRef.current && consumer.acknowledged())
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

  const sendDisabled =
    !ready ||
    reading ||
    Boolean(readError) ||
    busy ||
    starting ||
    Boolean(summarizing);
  const historyList = sessions.length ? (
    <ul className={styles.historyList}>
      {sessions.map(row => (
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
            <MessageOutlined />
            <span>{row.title}</span>
          </button>
          <Button
            type="text"
            size="small"
            icon={<DeleteOutlined />}
            aria-label={'删除会话 ' + row.title}
            disabled={busy}
            onClick={() => setRemove(row)}
          />
        </li>
      ))}
    </ul>
  ) : (
    <p className={styles.historyEmpty}>还没有会话</p>
  );

  return (
    <section
      className={styles.conversation}
      data-mode={kind}
      aria-label={debug ? '调试' : '对话'}
    >
      {!debug && (
        <aside className={styles.historyRail} aria-label="会话历史">
          <div className={styles.historyHeader}>
            <h2>会话历史</h2>
            <Button
              type="text"
              icon={<PlusOutlined />}
              aria-label="新建会话"
              title="新建会话"
              disabled={busy || reading}
              loading={starting}
              onClick={() => void newChat()}
            />
          </div>
          {historyList}
        </aside>
      )}
      <div className={styles.chatPane}>
        <header className={styles.conversationHeader}>
          <h2>{debug ? '调试' : '对话'}</h2>
          <div className={styles.compactHistory}>
            <Button
              ref={historyButton}
              icon={<HistoryOutlined />}
              aria-label="历史"
              onClick={() => setHistoryOpen(true)}
            >
              历史
            </Button>
            <Button
              icon={<PlusOutlined />}
              disabled={busy || reading}
              loading={starting}
              onClick={() => void newChat()}
            >
              新建会话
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
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                debug
                  ? '发送测试消息，查看任务分配和成员执行过程'
                  : '发送消息开始对话'
              }
            />
          )}
          {runs.map(run => (
            <Turn
              key={run.id}
              run={run}
              openFiles={setFileMember}
              onSummarize={rid => void summarize(rid)}
              summarizing={summarizing === run.id}
            />
          ))}
        </div>
        <footer className={styles.composer}>
          {actionError && <Alert type="error" showIcon message={actionError} />}
          {!ready && <p className={styles.progress}>{disabledReason}</p>}
          <Input.TextArea
            aria-label={debug ? '测试消息' : '消息'}
            placeholder={debug ? '输入一条测试消息' : '输入消息'}
            autoSize={{ minRows: 2, maxRows: 5 }}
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
          <div className={styles.composerActions}>
            {busy ? (
              <>
                {!sending && session && (
                  <Button onClick={() => void readMessages(session)}>
                    刷新进度
                  </Button>
                )}
                <Button
                  disabled={!activeRun}
                  loading={stopping}
                  onClick={() => void stop()}
                >
                  停止
                </Button>
              </>
            ) : (
              <Button
                type="primary"
                disabled={sendDisabled || !draft.trim()}
                onClick={() => void send()}
              >
                发送
              </Button>
            )}
          </div>
        </footer>
      </div>
      <Drawer
        title={debug ? '调试历史' : '对话历史'}
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        afterOpenChange={open => {
          if (!open) historyButton.current?.focus();
        }}
      >
        {historyList}
      </Drawer>
      <Drawer
        title={fileMember ? fileMember.name + ' 的沙箱文件' : '沙箱文件'}
        open={!!fileMember}
        onClose={() => setFileMember(null)}
        width={640}
        styles={{ wrapper: { maxWidth: '100vw' } }}
      >
        {fileMember && (
          <>
            <p className={styles.workspaceNote}>
              这里显示成员固定工作区中的文件。
            </p>
            <SandboxFileBrowser
              kind="agent"
              id={String(fileMember.agentId)}
              readOnly
            />
          </>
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
