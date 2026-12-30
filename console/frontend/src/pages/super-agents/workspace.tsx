import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Alert, Button, Modal, Spin } from 'antd';
import {
  ArrowLeftOutlined,
  CheckOutlined,
  MessageOutlined,
} from '@ant-design/icons';
import { Link, useBlocker, useParams } from 'react-router-dom';
import EditorPublishMenu from '@/components/publishing/editor-publish-menu';
import SuperAgentIcon from '@/components/super-agent-icon';
import useSpaceStore from '@/store/space-store';
import { errorText } from '@/pages/agents/errors';
import {
  getSuperAgent,
  listRouterModels,
  saveSuperAgent,
  type Draft,
  type SuperAgent,
} from '@/services/super-agents';
import CandidatePicker from './components/candidate-picker';
import ConfigPanel, { validTimeout } from './components/config-panel';
import SuperConversation from './conversation';
import styles from './workspace.module.scss';

const catalog = '/space/super-agents';

function getDraft(agent: SuperAgent): Draft {
  const { name, description, modelId, members, revision, timeoutSeconds } =
    agent;
  return {
    name,
    description,
    modelId,
    members,
    revision,
    timeoutSeconds,
    generationModels: agent.generationModels,
  };
}

function comparable(value: Draft) {
  return JSON.stringify([
    value.name,
    value.description,
    value.modelId,
    value.generationModels,
    value.timeoutSeconds,
    value.members.map(member => [
      member.agentId,
      member.responsibility,
      member.timeoutSeconds,
    ]),
  ]);
}

function reapplyEdits(
  original: Draft,
  local: Draft,
  latest: SuperAgent
): Draft {
  const next = getDraft(latest);
  const byId = new Map(next.members.map(member => [member.agentId, member]));
  for (const member of original.members) {
    const edit = local.members.find(row => row.agentId === member.agentId);
    if (!edit) byId.delete(member.agentId);
    else if (
      edit.responsibility !== member.responsibility ||
      edit.timeoutSeconds !== member.timeoutSeconds
    ) {
      const current = byId.get(member.agentId) || edit;
      byId.set(member.agentId, {
        ...current,
        responsibility:
          edit.responsibility === member.responsibility
            ? current.responsibility
            : edit.responsibility,
        timeoutSeconds:
          edit.timeoutSeconds === member.timeoutSeconds
            ? current.timeoutSeconds
            : edit.timeoutSeconds,
      });
    }
  }
  for (const member of local.members) {
    if (!original.members.some(row => row.agentId === member.agentId))
      byId.set(member.agentId, member);
  }
  return {
    ...next,
    name: original.name === local.name ? next.name : local.name,
    description:
      original.description === local.description
        ? next.description
        : local.description,
    generationModels: Object.fromEntries(
      (['image', 'speech'] as const).map(key => [
        key,
        original.generationModels?.[key] === local.generationModels?.[key]
          ? next.generationModels?.[key]
          : local.generationModels?.[key],
      ])
    ),
    modelId: original.modelId === local.modelId ? next.modelId : local.modelId,
    timeoutSeconds:
      original.timeoutSeconds === local.timeoutSeconds
        ? next.timeoutSeconds
        : local.timeoutSeconds,
    members: [...byId.values()],
  };
}

function readiness(agent: SuperAgent) {
  if (!agent.modelId || agent.modelUnavailableReason)
    return '请选择可用的路由模型。';
  if (!agent.members.some(member => member.available))
    return '请添加可用成员并填写分工，或绑定生成模型。';
  return '请填写至少一个可用成员的分工并保存。';
}

interface WorkspaceProps {
  readonly id: number;
  readonly chat: boolean;
}

function Workspace({ id, chat }: WorkspaceProps): ReactElement {
  const [saved, setSaved] = useState<SuperAgent | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [models, setModels] = useState<{ id: number; name: string }[]>([]);
  const [view, setView] = useState<'config' | 'debug'>('config');
  const [adding, setAdding] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [modelError, setModelError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [nameError, setNameError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [readingRevision, setReadingRevision] = useState(false);
  const [latest, setLatest] = useState<SuperAgent | null>(null);
  const [scopeChange, setScopeChange] = useState<(() => void) | null>(null);
  const addAgent = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const savePending = useRef(false);
  const leaveAllowed = useRef(false);

  const dirty = Boolean(
    saved && draft && comparable(getDraft(saved)) !== comparable(draft)
  );
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty &&
      !leaveAllowed.current &&
      currentLocation.pathname !== nextLocation.pathname
  );

  const load = async () => {
    setLoadError('');
    setLoading(true);
    try {
      const row = await getSuperAgent(id);
      if (mounted.current) {
        setSaved(row);
        setDraft(getDraft(row));
      }
    } catch (reason) {
      if (mounted.current) setLoadError(errorText(reason));
    } finally {
      if (mounted.current) setLoading(false);
    }
  };
  const loadModels = async () => {
    setModelError('');
    try {
      const found = await listRouterModels();
      if (mounted.current) setModels(found);
    } catch (reason) {
      if (mounted.current) setModelError(errorText(reason));
    }
  };

  useEffect(() => {
    mounted.current = true;
    void load();
    if (!chat) void loadModels();
    return () => {
      mounted.current = false;
    };
    // Switching between object IDs or modes remounts this workspace.
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (leaveAllowed.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const beforeScopeChange = (event: Event) => {
      if (leaveAllowed.current) return;
      const transition = (event as CustomEvent<() => void>).detail;
      event.preventDefault();
      setScopeChange(() => transition);
    };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('console-scope-change', beforeScopeChange);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('console-scope-change', beforeScopeChange);
    };
  }, [dirty]);

  const update = (changes: Partial<Draft>) =>
    setDraft(value => (value ? { ...value, ...changes } : value));

  const save = async () => {
    if (!draft || !saved?.canEdit || savePending.current) return false;
    if (!draft.name.trim()) {
      setNameError(true);
      setSaveError('请填写 Super Agent 名称');
      setView('config');
      return false;
    }
    const invalidMember = draft.members.find(
      member => !validTimeout(member.timeoutSeconds)
    );
    if (!validTimeout(draft.timeoutSeconds) || invalidMember) {
      const label = invalidMember
        ? invalidMember.name + ' 执行时限'
        : '整轮执行时限';
      setSaveError(`${label}须为正整数`);
      setView('config');
      return false;
    }
    savePending.current = true;
    setSaving(true);
    setSaveError('');
    try {
      const row = await saveSuperAgent(id, draft);
      if (!mounted.current) return false;
      setSaved(row);
      setDraft(getDraft(row));
      setLatest(null);
      return true;
    } catch (reason) {
      if (mounted.current) setSaveError(errorText(reason));
      return false;
    } finally {
      savePending.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  const readLatest = async () => {
    setReadingRevision(true);
    try {
      const row = await getSuperAgent(id);
      if (mounted.current) setLatest(row);
    } catch (reason) {
      if (mounted.current) setSaveError(errorText(reason));
    } finally {
      if (mounted.current) setReadingRevision(false);
    }
  };

  const leave = () => {
    leaveAllowed.current = true;
    if (scopeChange) scopeChange();
    else if (blocker.state === 'blocked') blocker.proceed();
  };

  if (loading)
    return (
      <main className={styles.centerState}>
        <Spin aria-label="正在读取 Super Agent" />
      </main>
    );
  if (loadError || !saved || !draft)
    return (
      <main className={`${styles.studioPage} ${styles.superScope}`}>
        <header className={styles.chatTopBar}>
          <Link to={catalog} className={styles.topBackLink}>
            <ArrowLeftOutlined /> Super Agent 列表
          </Link>
        </header>
        <div className={styles.errorStateWrap}>
          <Alert
            type="error"
            showIcon
            message="无法读取 Super Agent"
            description={loadError}
            action={<Button onClick={() => void load()}>重试</Button>}
          />
        </div>
      </main>
    );

  const publishMenu = (saved.canPublish || saved.currentVersionId != null) && (
    <EditorPublishMenu
      target={{ kind: 'super-agent', id }}
      name={saved.name}
      className={styles.topPrimaryBtn}
      expectedRevision={saved.revision}
      disabled={dirty || saving || !saved.canPublish}
      disabledReason={
        dirty
          ? '请先保存 Super Agent 配置。'
          : !saved.canPublish
            ? '请完善发布配置。'
            : undefined
      }
      onPublished={(currentVersionId, publishedChat) =>
        setSaved(previous =>
          previous && publishedChat
            ? {
                ...previous,
                ...publishedChat,
                currentVersionId,
                chatReady: true,
              }
            : previous
        )
      }
    />
  );

  if (chat) {
    return (
      <main className={`${styles.chatPage} ${styles.superScope}`}>
        <header className={styles.chatTopBar}>
          <Link to={catalog} className={styles.topBackLink}>
            <ArrowLeftOutlined /> Super Agent 列表
          </Link>
          <div className={styles.topActions}>
            <Link
              to={`${catalog}/${id}/config`}
              className={styles.topActionBtn}
            >
              编辑 Super Agent
            </Link>
            {saved.currentVersionId != null && (
              <span className={styles.syncLabel}>
                当前版本 #{saved.currentVersionId}
              </span>
            )}
            {publishMenu}
          </div>
        </header>
        <section className={styles.chatSurface} aria-label="Super Agent 对话">
          <SuperConversation
            id={id}
            kind="chat"
            mediaCapabilities={saved.chatMediaCapabilities}
            generationOperations={saved.currentGenerationOperations}
            ready={saved.chatReady ?? saved.ready}
            disabledReason={
              saved.currentVersionId == null
                ? '请先发布 Super Agent，然后发起对话。'
                : '当前版本暂不可用，请检查成员与路由模型。'
            }
            agentName={saved.name}
            agentDescription={saved.description}
            memberCount={saved.members.length}
          />
        </section>
      </main>
    );
  }

  return (
    <main className={`${styles.studioPage} ${styles.superScope}`}>
      <header className={styles.studioTopBar}>
        <div className={styles.studioIdentity}>
          <Link
            to={catalog}
            className={styles.backIconLink}
            aria-label="返回 Super Agent 列表"
            title="返回 Super Agent 列表"
          >
            <ArrowLeftOutlined />
          </Link>
          <SuperAgentIcon size="sm" variant="badge" />
          <h1 title={saved.name}>{saved.name}</h1>
          <span
            role="status"
            className={`${styles.syncLabel} ${dirty ? styles.syncDirty : ''}`}
          >
            {dirty ? (
              '有未保存更改'
            ) : (
              <>
                <CheckOutlined /> 已保存
              </>
            )}
          </span>
        </div>
        <div className={styles.topActions}>
          <Link to={`${catalog}/${id}/chat`} className={styles.topActionBtn}>
            <MessageOutlined />
            <span>打开对话</span>
          </Link>
          {saved.currentVersionId != null && (
            <span className={styles.syncLabel}>
              当前版本 #{saved.currentVersionId}
            </span>
          )}
          {publishMenu}
        </div>
      </header>

      {saved.canEdit && (
        <div className={styles.mobileTabs} role="group" aria-label="配置工作区">
          <Button
            type={view === 'config' ? 'primary' : 'text'}
            aria-pressed={view === 'config'}
            onClick={() => setView('config')}
          >
            配置
          </Button>
          <Button
            type={view === 'debug' ? 'primary' : 'text'}
            aria-pressed={view === 'debug'}
            onClick={() => setView('debug')}
          >
            调试与预览
          </Button>
        </div>
      )}

      <div
        className={styles.studioWorkspace}
        data-view={saved.canEdit ? view : 'config'}
        data-readonly={!saved.canEdit || undefined}
      >
        <ConfigPanel
          saved={saved}
          draft={draft}
          dirty={dirty}
          models={models}
          latest={latest}
          saveError={saveError}
          modelError={modelError}
          nameError={nameError}
          saving={saving}
          adding={adding}
          readingRevision={readingRevision}
          addAgentRef={addAgent}
          onUpdate={update}
          onClearNameError={() => setNameError(false)}
          onOpenAddAgent={() => setAdding(true)}
          onReloadModels={() => void loadModels()}
          onReadLatest={() => void readLatest()}
          onMergeLatest={() => {
            if (!latest) return;
            setDraft(reapplyEdits(getDraft(saved), draft, latest));
            setSaved(latest);
            setLatest(null);
            setSaveError('');
          }}
          onSave={() => void save()}
        />

        {saved.canEdit && (
          <section className={styles.debugPane} aria-label="调试与预览">
            {dirty && (
              <div className={styles.draftHintBar} role="status">
                <span>调试使用上一次保存的配置</span>
                <Button
                  size="small"
                  type="primary"
                  onClick={() =>
                    void save().then(ok => {
                      if (ok) setView('debug');
                    })
                  }
                  loading={saving}
                >
                  保存并调试
                </Button>
              </div>
            )}
            <SuperConversation
              id={id}
              kind="debug"
              mediaCapabilities={saved.mediaCapabilities}
              generationOperations={(['image', 'speech'] as const).filter(
                k => saved.generationModels?.[k]
              )}
              ready={saved.ready}
              disabledReason={readiness(saved)}
              agentName={saved.name}
              agentDescription={saved.description}
              memberCount={saved.members.length}
            />
          </section>
        )}
      </div>

      {adding && (
        <CandidatePicker
          members={draft.members}
          onConfirm={chosen =>
            update({
              members: [
                ...draft.members,
                ...chosen
                  .filter(
                    candidate =>
                      !draft.members.some(
                        member => member.agentId === candidate.agentId
                      )
                  )
                  .map(candidate => ({
                    ...candidate,
                    responsibility: candidate.description.slice(0, 500),
                    timeoutSeconds: null,
                  })),
              ],
            })
          }
          onClosed={() => {
            setAdding(false);
            window.requestAnimationFrame(() => addAgent.current?.focus());
          }}
        />
      )}

      <Modal
        title="离开前保存配置？"
        open={blocker.state === 'blocked' || Boolean(scopeChange)}
        onCancel={() => {
          setScopeChange(null);
          if (blocker.state === 'blocked') blocker.reset();
        }}
        footer={[
          <Button
            key="keep"
            disabled={saving}
            onClick={() => {
              setScopeChange(null);
              if (blocker.state === 'blocked') blocker.reset();
            }}
          >
            继续编辑
          </Button>,
          <Button key="discard" disabled={saving} onClick={leave}>
            放弃并离开
          </Button>,
          <Button
            key="save"
            type="primary"
            loading={saving}
            onClick={() =>
              void save().then(ok => {
                if (ok) leave();
              })
            }
          >
            保存并离开
          </Button>,
        ]}
      >
        <p>离开当前页面会丢失未保存的配置。</p>
        {saveError && <Alert type="error" showIcon message={saveError} />}
      </Modal>
    </main>
  );
}

export default function SuperAgentWorkspace(): ReactElement {
  const { id, mode } = useParams();
  const { spaceId, enterpriseId } = useSpaceStore();
  const agentId = Number(id);
  if (!Number.isSafeInteger(agentId) || agentId <= 0)
    return (
      <main className={`${styles.studioPage} ${styles.superScope}`}>
        <header className={styles.chatTopBar}>
          <Link to={catalog} className={styles.topBackLink}>
            <ArrowLeftOutlined /> Super Agent 列表
          </Link>
        </header>
        <div className={styles.errorStateWrap}>
          <Alert type="error" showIcon message="Super Agent 不存在" />
        </div>
      </main>
    );
  return (
    <Workspace
      key={[enterpriseId, spaceId, agentId, mode].join('/')}
      id={agentId}
      chat={mode === 'chat'}
    />
  );
}
