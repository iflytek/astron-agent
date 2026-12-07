import {
  AgentMedia,
  validateAttachments,
  attachmentSupport,
} from '@/components/agent-media';
import { MediaGeneration } from '@/components/media-generation';
import type { GenerationOperation, ModelCapabilities } from '@/types/model';
import type { AgentFile } from '@/services/agents';
import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Drawer, Skeleton } from 'antd';
import {
  HistoryOutlined,
  PlusOutlined,
  SendOutlined,
  StopOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { v4 as uuid } from 'uuid';
import agentAvatar from '@/assets/imgs/avatars/agent-chat-avatar.svg';
import superAgentAvatar from '@/assets/imgs/avatars/super-agent-avatar.svg';
import AgentComposer from '@/pages/agents/composer';
import { errorText } from '@/pages/agents/errors';
import { statusText } from '@/pages/agents/run-state';
import MarkdownRender from '@/components/markdown-render';
import SuperAgentAnswers from '@/components/super-agent-answers';
import WorkflowInputs from '@/components/workflow/drawer/chat-debugger/components/chat-input';
import { FlowTextArea } from '@/components/workflow/ui';
import type { StartNodeType } from '@/components/workflow/types';
import type { RoutingMessage } from '@/services/super-agents';
import http, { getLanguageCode } from '@/utils/http';
import { fetchSseWithContext } from '@/utils/sse-request';
import useSpaceStore from '@/store/space-store';
import '@/pages/agents/style.css';
import '@/components/workflow/drawer/chat-debugger/index.scss';
import styles from './index.module.scss';

interface Detail {
  name: string;
  description: string;
  kind: 'agent' | 'workflow' | 'super-agent';
  prologue: string;
  supportUpload: boolean;
  mediaCapabilities?: ModelCapabilities;
  generationOperations?: GenerationOperation[];
  inputs: (Pick<
    StartNodeType,
    'name' | 'type' | 'required' | 'description' | 'fileType' | 'uploadPolicy'
  > & { allowedFileType?: string[] })[];
}

type PublishedFile = AgentFile;

interface Run {
  id: string;
  sessionId: string;
  question: string | Record<string, unknown>;
  answer: string;
  status: string;
  files?: PublishedFile[];
  interrupt?: Interrupt | null;
  progress?: string;
  routingMessages?: RoutingMessage[];
}

interface Interrupt {
  prompt: string;
  needsReply: boolean;
  options: { id: string; text: string }[];
}

function workflowValues(params: StartNodeType[]): Record<string, unknown> {
  return Object.fromEntries(
    params.flatMap(({ name, type, required, fileType, default: value }) => {
      if (fileType) {
        const uploaded = Array.isArray(value) ? value : [];
        const references = uploaded.flatMap(file => {
          if (typeof file === 'string') return [];
          if (file.loading) throw new Error(`请等待 ${name} 上传完成`);
          return file.url ? [file.url] : [];
        });
        if (!references.length) {
          if (required) throw new Error(`请上传 ${name}`);
          return [];
        }
        return [
          [
            name,
            type === 'array' || type === 'array-string'
              ? references
              : references[0],
          ],
        ];
      }
      if ((typeof value === 'string' && !value.trim()) || value == null) {
        if (required) throw new Error(`请输入 ${name}`);
        return [];
      }
      if (type === 'object' || type.startsWith('array')) {
        try {
          return [
            [name, typeof value === 'string' ? JSON.parse(value) : value],
          ];
        } catch {
          throw new Error(`${name} 的 JSON 格式无效`);
        }
      }
      return [[name, value]];
    })
  );
}

function Question({ value }: { value: Run['question'] }) {
  if (typeof value === 'string') return <p>{value}</p>;
  return (
    <dl className={styles.chatArguments}>
      {Object.entries(value).map(([name, item]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{typeof item === 'string' ? item : JSON.stringify(item)}</dd>
        </div>
      ))}
    </dl>
  );
}

function Attachment({ file }: { file: PublishedFile }) {
  return <AgentMedia file={file} preview={file.direction === 'output'} />;
}

function PublishedConversation({
  botId,
  shareKey,
  detail,
}: {
  botId: string;
  shareKey?: string;
  detail: Detail;
}) {
  const workflow = detail.kind === 'workflow';
  const superAgent = detail.kind === 'super-agent';
  const botAvatar = superAgent ? superAgentAvatar : agentAvatar;
  const emptyParams = () =>
    detail.inputs.map(({ allowedFileType, ...input }) => {
      const fileType =
        input.fileType === 'file' ? allowedFileType?.[0] : undefined;
      return {
        ...input,
        fileType,
        default: fileType ? [] : '',
        validationSchema: null,
        errorMsg: '',
        originErrorMsg: '',
      };
    });
  const [params, setParams] = useState<StartNodeType[]>(emptyParams);
  const [message, setMessage] = useState('');
  const [resume, setResume] = useState('');
  const [files, setFiles] = useState<PublishedFile[]>([]);
  const attachmentState = attachmentSupport(files, detail.mediaCapabilities);
  const [history, setHistory] = useState<Run[]>([]);
  const [current, setCurrent] = useState<Run>();
  const [session, setSession] = useState<string>();
  const [showHistory, setShowHistory] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  const alive = useRef(true);
  const stopRequested = useRef(false);
  const runId = useRef('');
  const attemptedTurn = useRef<{
    session: string;
    attachments: string;
    message: string;
    requestId: string;
  }>();
  const fileInput = useRef<HTMLInputElement>(null);
  const messageList = useRef<HTMLDivElement>(null);
  const followsLatest = useRef(true);
  const selectedHistory = history.filter(run => run.sessionId === session);
  const runs = current
    ? [...selectedHistory.filter(run => run.id !== current.id), current]
    : selectedHistory;
  const latest = runs.at(-1);
  const paused = latest?.status === 'paused';
  const interrupt = paused ? latest?.interrupt : undefined;
  const running = latest?.status === 'running' || latest?.status === 'resuming';

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      controller.current?.abort();
    };
  }, []);

  useEffect(() => {
    let active = true;
    setHistoryLoading(true);
    setHistoryError('');
    http
      .get<unknown, Run[]>(`/published/${botId}/history`, {
        params: { shareKey },
      })
      .then(rows => {
        if (!active) return;
        setHistory(rows);
        setSession(previous => previous ?? rows.at(-1)?.sessionId ?? uuid());
        setCurrent(previous =>
          previous &&
          previous.status !== 'running' &&
          rows.some(
            row => row.id === previous.id && row.status === previous.status
          )
            ? undefined
            : previous
        );
      })
      .catch(reason => {
        if (!active) return;
        setHistoryError(errorText(reason));
        setSession(previous => previous ?? uuid());
      })
      .finally(() => {
        if (active) setHistoryLoading(false);
      });
    return () => {
      active = false;
    };
  }, [botId, shareKey, revision]);

  useEffect(() => {
    if (!superAgent || !running || busy || !latest?.id) return;
    const controller = new AbortController();
    let polling = false;
    const timer = window.setInterval(() => {
      if (polling) return;
      polling = true;
      void http
        .get<unknown, Run[]>(`/published/${botId}/history`, {
          params: { shareKey },
          signal: controller.signal,
        })
        .then(rows => {
          if (controller.signal.aborted) return;
          setHistory(rows);
          if (
            rows.some(
              run =>
                run.id === latest.id &&
                run.status !== 'running' &&
                run.status !== 'resuming'
            )
          ) {
            setCurrent(previous =>
              previous?.id === latest.id ? undefined : previous
            );
          }
        })
        .catch(() => undefined)
        .finally(() => {
          polling = false;
        });
    }, 2500);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [botId, busy, latest?.id, running, shareKey, superAgent]);

  useEffect(() => {
    if (messageList.current && followsLatest.current) {
      messageList.current.scrollTop = messageList.current.scrollHeight;
    }
  }, [session, history, current]);

  const requestStop = async (id: string) => {
    try {
      const result = await http.post<unknown, { status: string }>(
        `/published/runs/${id}/stop`
      );
      if (!alive.current) return;
      if (
        ['completed', 'failed', 'cancelled', 'interrupted'].includes(
          result.status
        )
      ) {
        setCurrent(previous =>
          previous?.id === id
            ? { ...previous, status: result.status }
            : previous
        );
        controller.current?.abort();
      }
    } catch (reason) {
      if (alive.current) setError(errorText(reason));
    } finally {
      if (alive.current) {
        stopRequested.current = false;
        setStopping(false);
        setRevision(value => value + 1);
      }
    }
  };

  const stop = () => {
    if (stopRequested.current) return;
    const id = runId.current || latest?.id;
    if (!controller.current && !id) return;
    setStopping(true);
    stopRequested.current = true;
    if (id) void requestStop(id);
  };

  const execute = async (resumeContent?: string) => {
    const resuming = resumeContent !== undefined;
    if (
      !session ||
      controller.current ||
      stopping ||
      uploading ||
      attachmentState.blocked
    )
      return;
    if (
      resuming
        ? !paused || (interrupt?.needsReply !== false && !resumeContent.trim())
        : paused || running || (!workflow && !message.trim())
    )
      return;
    setError('');
    let question: Run['question'];
    try {
      question =
        resuming && latest
          ? latest.question
          : workflow
            ? workflowValues(params)
            : message.trim();
    } catch (reason) {
      setError(errorText(reason));
      return;
    }

    let requestId: string | undefined;
    if (superAgent && typeof question === 'string') {
      const previous = attemptedTurn.current;
      const attachments = JSON.stringify(files.map(file => file.id));
      requestId =
        previous?.session === session &&
        previous.message === question &&
        previous.attachments === attachments
          ? previous.requestId
          : uuid();
      attemptedTurn.current = {
        session,
        message: question,
        requestId,
        attachments,
      };
    }
    const abort = new AbortController();
    controller.current = abort;
    stopRequested.current = false;
    runId.current = (resuming && latest?.id) || '';
    setBusy(true);
    followsLatest.current = true;
    setCurrent(
      resuming && latest
        ? { ...latest, status: 'running' }
        : {
            id: '',
            sessionId: session,
            question: workflow
              ? Object.fromEntries(
                  Object.entries(question).map(([name, value]) => [
                    name,
                    params.find(param => param.name === name)?.fileType
                      ? '已上传文件'
                      : value,
                  ])
                )
              : question,
            answer: '',
            status: 'running',
            progress: superAgent ? '正在分配任务' : undefined,
            files,
          }
    );
    let ended = false;
    let acknowledged = false;
    let workflowOutput = '';
    let hasStructuredOutput = false;
    let pendingInterrupt: Interrupt | undefined;
    const space = useSpaceStore.getState();
    try {
      await fetchSseWithContext(
        resuming
          ? `/console-api/published/runs/${runId.current}/resume`
          : `/console-api/published/${botId}/chat`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
          },
          getContext: () => ({
            languageCode: getLanguageCode(),
            spaceId: space.spaceId,
            spaceType: space.spaceType,
            enterpriseId: space.enterpriseId,
          }),
          body: JSON.stringify(
            resuming
              ? { content: resumeContent }
              : {
                  ...(workflow
                    ? { inputs: question }
                    : {
                        message: question,
                        ...(superAgent && { requestId }),
                        files: files.map(file => file.id),
                      }),
                  sessionId: session,
                  shareKey,
                }
          ),
          signal: abort.signal,
          openWhenHidden: true,
          onopen: async response => {
            if (
              !response.ok ||
              !response.headers
                .get('content-type')
                ?.includes('text/event-stream')
            ) {
              const value = await response.json().catch(() => null);
              throw new Error(value?.message || '无法开始执行');
            }
          },
          onmessage: event => {
            if (!alive.current || !event.data || event.data === '[DONE]')
              return;
            const data = JSON.parse(event.data);
            if (event.event === 'run') {
              acknowledged = true;
              const id = data.runId || data.id;
              runId.current = id;
              setCurrent(
                previous =>
                  previous && {
                    ...previous,
                    id,
                    answer:
                      typeof data.output === 'string'
                        ? data.output
                        : previous.answer,
                  }
              );
              if (resuming) setResume('');
              else if (!workflow) {
                setMessage('');
                setFiles([]);
              }
              if (stopRequested.current) void requestStop(id);
              return;
            }
            if (event.event === 'end' || event.event === 'run-end') {
              ended = true;
              attemptedTurn.current = undefined;
              setCurrent(
                previous =>
                  previous && {
                    ...previous,
                    answer: hasStructuredOutput
                      ? previous.answer + workflowOutput
                      : previous.answer || workflowOutput,
                    status: data.status,
                    interrupt:
                      data.status === 'paused' ? pendingInterrupt : null,
                  }
              );
              return;
            }
            if (superAgent && event.event === 'routingMessage') {
              const { id, content } = data;
              if (typeof id === 'string' && typeof content === 'string') {
                setCurrent(previous => {
                  if (
                    !previous ||
                    previous.routingMessages?.some(message => message.id === id)
                  )
                    return previous;
                  return {
                    ...previous,
                    routingMessages: [
                      ...(previous.routingMessages || []),
                      { id, content },
                    ],
                  };
                });
              }
              return;
            }
            if (
              superAgent &&
              (event.event === 'stage' || event.event === 'progress')
            ) {
              setCurrent(previous => {
                if (!previous) return previous;
                if (data.stage === 'summarizing')
                  return { ...previous, progress: '正在整理结果' };
                if (data.stage === 'replanning')
                  return { ...previous, progress: '正在评估成员结果' };
                if (typeof data.count === 'number' && data.count > 0)
                  return {
                    ...previous,
                    progress: '已分配 ' + data.count + ' 项任务',
                  };
                if (data.stage === 'executing')
                  return { ...previous, progress: '正在等待成员结果' };
                return previous;
              });
              return;
            }
            if (event.event === 'error' || Number(data.code)) {
              setError(data.message || '执行失败');
              return;
            }
            if (workflow) {
              const node = data.workflow_step?.node;
              if (
                node?.id?.startsWith('node-end::') &&
                node.outputs &&
                Object.keys(node.outputs).length
              ) {
                hasStructuredOutput = node.ext?.answer_mode === 0;
                workflowOutput =
                  '\n\n```json\n' +
                  JSON.stringify(node.outputs, null, 2) +
                  '\n```';
                if (hasStructuredOutput) return;
              }
              if (
                hasStructuredOutput &&
                (node?.id === 'flow_obj' || !node?.id) &&
                data.choices?.some(
                  (choice: { finish_reason?: string }) =>
                    choice.finish_reason === 'stop'
                )
              )
                return;
              const value = data.event_data?.value;
              if (
                value &&
                data.choices?.some(
                  (choice: { finish_reason?: string }) =>
                    choice.finish_reason === 'interrupt'
                )
              ) {
                pendingInterrupt = {
                  prompt: value.content || '',
                  needsReply: data.event_data.need_reply !== false,
                  options: (value.option || []).filter(
                    (item: { id?: string }) =>
                      typeof item?.id === 'string' && item.id !== 'default'
                  ),
                };
              }
            }
            const delta =
              event.event === 'delta'
                ? data.content
                : data.choices
                    ?.map(
                      (choice: { delta?: { content?: string } }) =>
                        choice.delta?.content || ''
                    )
                    .join('');
            if (typeof delta === 'string' && delta) {
              setCurrent(
                previous =>
                  previous && { ...previous, answer: previous.answer + delta }
              );
            }
          },
          onclose: () => {
            if (!ended && !abort.signal.aborted)
              throw new Error('连接在执行结束前断开');
          },
          onerror: reason => {
            throw reason;
          },
        }
      );
    } catch (reason) {
      if (alive.current && !abort.signal.aborted) {
        setError(errorText(reason));
        setCurrent(previous =>
          acknowledged && previous
            ? { ...previous, status: 'interrupted' }
            : resuming
              ? latest
              : undefined
        );
      }
    } finally {
      if (alive.current) {
        controller.current = null;
        if (!runId.current && stopRequested.current) {
          stopRequested.current = false;
          setStopping(false);
        }
        runId.current = '';
        setBusy(false);
        if (acknowledged) setRevision(value => value + 1);
      }
    }
  };

  const upload = async (selected: FileList | null) => {
    if (!selected?.length) return;
    setUploading(true);
    setError('');
    try {
      validateAttachments(selected, files);
      for (const file of Array.from(selected)) {
        const form = new FormData();
        form.append('file', file);
        if (shareKey) form.append('shareKey', shareKey);
        const uploaded = await http.post<unknown, PublishedFile>(
          `/published/${botId}/files`,
          form,
          {
            headers: { 'Content-Type': 'multipart/form-data' },
          }
        );
        if (!alive.current) return;
        setFiles(previous => [...previous, uploaded]);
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

  const uploadWorkflowFile = async (
    file: File,
    field: string
  ): Promise<string> => {
    const form = new FormData();
    form.append('file', file);
    form.append('field', field);
    if (shareKey) form.append('shareKey', shareKey);
    const result = await http.post<unknown, { reference: string }>(
      `/published/${botId}/workflow-files`,
      form,
      {
        headers: { 'Content-Type': 'multipart/form-data' },
        params: { uploadId: uuid() },
      }
    );
    return result.reference;
  };

  const changeSession = (id: string) => {
    setSession(id);
    setCurrent(undefined);
    setMessage('');
    setResume('');
    setParams(emptyParams());
    setFiles([]);
    setError('');
    setShowHistory(false);
    runId.current = '';
    followsLatest.current = true;
  };

  const sessions = Array.from(
    new Map(history.map(run => [run.sessionId, run])).values()
  ).reverse();
  const locked = busy || stopping || uploading;
  const loading = !session && historyLoading;
  const toolbar = (
    <>
      <Button
        type="text"
        icon={<HistoryOutlined />}
        aria-label="会话历史"
        title="会话历史"
        aria-expanded={showHistory}
        onClick={() => setShowHistory(true)}
      />
      <Button
        type="text"
        icon={<PlusOutlined />}
        disabled={locked || loading}
        aria-label="新对话"
        onClick={() => changeSession(uuid())}
      >
        新对话
      </Button>
    </>
  );

  return (
    <div
      className={
        workflow
          ? `workflow-debugger agents-chat-layout agents-chat-standalone ${styles.workflowChat}`
          : 'agents-chat-layout agents-chat-standalone'
      }
    >
      <div
        className={
          workflow ? 'workflow-debugger-header' : 'agent-preview-toolbar'
        }
      >
        <div className="agent-chat-identity">
          {!workflow && (
            <img src={botAvatar} alt="" className="agent-chat-avatar" />
          )}
          <h2 title={detail.name}>{detail.name}</h2>
        </div>
        <div className={styles.chatTools}>{toolbar}</div>
        <Link to="/store/agent">返回市场</Link>
      </div>
      <Drawer
        title="会话历史"
        placement="right"
        width={320}
        open={showHistory}
        onClose={() => setShowHistory(false)}
        rootClassName={`agent-history-drawer ${styles.chatHistory}`}
      >
        <aside className="agents-session-list">
          <Button
            type="text"
            disabled={locked || historyLoading}
            onClick={() => setRevision(value => value + 1)}
          >
            刷新历史
          </Button>
          {historyLoading && <Skeleton active paragraph={{ rows: 2 }} />}
          {historyError && (
            <Alert type="error" showIcon message={historyError} />
          )}
          {!historyLoading && !historyError && sessions.length === 0 && (
            <p>暂无会话</p>
          )}
          {sessions.map(run => (
            <div
              className={`agents-session${run.sessionId === session ? ' selected' : ''}`}
              key={run.sessionId}
            >
              <button
                type="button"
                disabled={locked}
                aria-current={run.sessionId === session ? 'true' : undefined}
                onClick={() =>
                  run.sessionId === session
                    ? setShowHistory(false)
                    : changeSession(run.sessionId)
                }
              >
                {typeof run.question === 'string'
                  ? run.question
                  : Object.values(run.question).map(String).join(' · ') ||
                    '工作流运行'}
              </button>
            </div>
          ))}
        </aside>
      </Drawer>
      <div className={`agents-chat-main ${styles.chatBody}`}>
        <section className="agents-conversation">
          <div
            className="agents-message-list"
            ref={messageList}
            aria-live="polite"
            onScroll={event => {
              const list = event.currentTarget;
              followsLatest.current =
                list.scrollHeight - list.scrollTop - list.clientHeight < 64;
            }}
          >
            {loading && <Skeleton active paragraph={{ rows: 3 }} />}
            {!loading && !runs.length && (
              <div
                className={
                  workflow
                    ? styles.workflowWelcome
                    : 'agent-conversation-welcome'
                }
              >
                {!workflow && <img src={botAvatar} alt="" />}
                <strong>{detail.name}</strong>
                {(detail.prologue || detail.description) && (
                  <MarkdownRender
                    content={detail.prologue || detail.description}
                    isSending={false}
                  />
                )}
              </div>
            )}
            {runs.map(run => (
              <article className="agents-run" key={run.id || 'pending'}>
                <div className="agents-question-row">
                  <div className="agents-question">
                    <Question value={run.question} />
                    {run.files
                      ?.filter(file => file.direction !== 'output')
                      .map(file => (
                        <Attachment key={file.id} file={file} />
                      ))}
                  </div>
                  {!workflow && (
                    <span className="agent-message-avatar agent-user-avatar">
                      <UserOutlined />
                    </span>
                  )}
                </div>
                <div className="agents-answer-row">
                  {!workflow && (
                    <img
                      className="agent-message-avatar"
                      src={botAvatar}
                      alt=""
                    />
                  )}
                  <div className="agents-answer-content">
                    <div className="agents-answer">
                      <SuperAgentAnswers
                        messages={run.routingMessages}
                        answer={run.answer}
                        isSending={busy && run === latest}
                      />
                      {run.files
                        ?.filter(file => file.direction === 'output')
                        .map(file => (
                          <Attachment key={file.id} file={file} />
                        ))}
                      {run.status !== 'completed' && (
                        <span
                          role="status"
                          className={`agents-status ${run.status}`}
                        >
                          {run.status === 'paused'
                            ? '等待补充输入'
                            : run.status === 'partial'
                              ? '部分完成'
                              : run.status === 'running' && run.progress
                                ? run.progress
                                : statusText[
                                    run.status as keyof typeof statusText
                                  ] || run.status}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </article>
            ))}
          </div>
          {error && <Alert type="error" showIcon message={error} />}
          {workflow ? (
            <form
              onSubmit={event => {
                event.preventDefault();
                void execute(paused ? resume : undefined);
              }}
            >
              {paused ? (
                <div className="workflow-debugger-composer mx-5">
                  {interrupt?.prompt && (
                    <MarkdownRender
                      content={interrupt.prompt}
                      isSending={false}
                    />
                  )}
                  {interrupt?.options.map(option => (
                    <Button
                      key={option.id}
                      disabled={locked}
                      onClick={() => void execute(option.id)}
                    >
                      {option.text || option.id}
                    </Button>
                  ))}
                  {!interrupt?.options.length && (
                    <FlowTextArea
                      className="user-chat-input"
                      aria-label="补充内容"
                      placeholder="输入补充内容以继续运行"
                      value={resume}
                      disabled={locked}
                      onChange={event => setResume(event.target.value)}
                    />
                  )}
                </div>
              ) : (
                <fieldset
                  disabled={locked || running}
                  className={styles.workflowInputs}
                >
                  <WorkflowInputs
                    startNodeParams={params}
                    setStartNodeParams={setParams}
                    userInput={
                      typeof params[0]?.default === 'string'
                        ? params[0].default
                        : ''
                    }
                    setUserInput={() => undefined}
                    singleText={
                      params.length === 1 &&
                      params[0]?.type === 'string' &&
                      !params[0].fileType
                    }
                    uploadFile={uploadWorkflowFile}
                    disabled={locked || running}
                    inputLabel={params[0]?.name || '运行输入'}
                    handleEnterKey={event => {
                      if (
                        event.key === 'Enter' &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        void execute();
                      }
                    }}
                  />
                </fieldset>
              )}
              <div className="workflow-debugger-footer">
                {(busy || running || paused) && (
                  <Button
                    icon={<StopOutlined />}
                    disabled={stopping}
                    loading={stopping}
                    onClick={stop}
                  >
                    停止运行
                  </Button>
                )}
                {paused && interrupt?.needsReply === false && (
                  <Button
                    aria-label="跳过"
                    disabled={locked || loading}
                    onClick={() => void execute('')}
                  >
                    跳过
                  </Button>
                )}
                {!interrupt?.options.length && (
                  <Button
                    htmlType="submit"
                    type="primary"
                    aria-label={paused ? '恢复运行' : '发送'}
                    icon={<SendOutlined />}
                    disabled={
                      locked || running || loading || (paused && !resume.trim())
                    }
                  >
                    {paused ? '恢复运行' : '发送'}
                  </Button>
                )}
              </div>
            </form>
          ) : (
            <>
              <MediaGeneration
                key={session}
                operations={detail.generationOperations}
                endpoint={() => `/published/${botId}/generate`}
                context={{ sessionId: session, shareKey }}
                disabled={!session || locked || running}
                onResult={() => setRevision(n => n + 1)}
              />
              <AgentComposer
                value={message}
                onChange={setMessage}
                onSend={() => void execute()}
                onStop={stop}
                active={busy || running || stopping}
                stopping={stopping}
                disabled={busy || running || stopping || loading}
                sendDisabled={
                  locked ||
                  loading ||
                  attachmentState.blocked ||
                  !message.trim()
                }
                stopDisabled={!busy && !running}
                attachmentHint={attachmentState.message}
                uploading={uploading}
                files={files}
                fileInput={detail.supportUpload ? fileInput : undefined}
                uploadDisabled={files.length >= 10}
                onUpload={selected => void upload(selected)}
                onRemove={id =>
                  setFiles(previous => previous.filter(file => file.id !== id))
                }
              />
            </>
          )}
        </section>
      </div>
    </div>
  );
}

function PublishedPage({
  botId,
  shareKey,
}: {
  botId: string;
  shareKey?: string;
}) {
  const [detail, setDetail] = useState<Detail>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setError('');
    http
      .get<unknown, Detail>(`/published/${botId}`, { params: { shareKey } })
      .then(data => {
        if (active) setDetail(data);
      })
      .catch(reason => {
        if (active) setError(errorText(reason));
      });
    return () => {
      active = false;
    };
  }, [botId, shareKey, revision]);

  return (
    <main className={`agents-page agent-chat-page ${styles.publishedChat}`}>
      {detail ? (
        <PublishedConversation
          botId={botId}
          shareKey={shareKey}
          detail={detail}
        />
      ) : (
        <div className={styles.chatLoading}>
          <Link to="/store/agent">返回市场</Link>
          {error ? (
            <Alert
              type="error"
              showIcon
              message="无法打开已发布版本"
              description={error}
              action={
                <Button onClick={() => setRevision(value => value + 1)}>
                  重试
                </Button>
              }
            />
          ) : (
            <Skeleton active paragraph={{ rows: 3 }} />
          )}
        </div>
      )}
    </main>
  );
}

export default function PublishedChat() {
  const { botId = '' } = useParams();
  const { spaceId, enterpriseId } = useSpaceStore();
  const [params] = useSearchParams();
  const shareKey = params.get('shareKey') || undefined;
  return (
    <PublishedPage
      key={JSON.stringify([botId, shareKey, spaceId, enterpriseId])}
      botId={botId}
      shareKey={shareKey}
    />
  );
}
