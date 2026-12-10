import { GenerationBindings } from '@/components/model-generation-select';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Input,
  InputNumber,
  Modal,
  Select,
  Skeleton,
  Switch,
  message,
} from 'antd';
import {
  ArrowLeftOutlined,
  MessageOutlined,
  SettingOutlined,
  HistoryOutlined,
  BulbOutlined,
  CheckOutlined,
  EditOutlined,
  PlusOutlined,
  ReloadOutlined,
  DeleteOutlined,
  FolderOpenOutlined,
} from '@ant-design/icons';
import agentAvatar from '@/assets/imgs/avatars/agent-chat-avatar.svg';
import SavedCredentialInput from '@/components/saved-credential-input';
import {
  Link,
  useNavigate,
  useParams,
  useSearchParams,
  useBlocker,
} from 'react-router-dom';
import useSpaceStore from '@/store/space-store';
import useUserStore from '@/store/user-store';
import {
  getAgent,
  updateAgent,
  buildAgentResourceUpdate,
  getAgentResources,
  listAgentVersions,
  createAgentVersion,
  selectAgentVersion,
  getAgentMemoryConfig,
  revealAgentMemoryCredential,
  saveAgentMemoryConfig,
  listAgentMemories,
  addAgentMemory,
  deleteAgentMemory,
  type AgentDefinition,
  type AgentResourceOptions,
  type AgentMemoryConfig,
  type AgentMemoryItem,
} from '@/services/agents';
import Conversation from './conversation';
import AgentModelPicker from './agent-model-picker';
import EditorPublishMenu from '@/components/publishing/editor-publish-menu';
import SandboxFileBrowser from '@/components/sandbox-file-browser';
import { errorText } from './errors';
import { versionModel, versionPrompt } from './version-summary';
import './style.css';
import {
  CategoryError,
  CategorySelect,
  useCatalogCategories,
} from './categories';

function Memory({
  agentId,
  agentName,
  onGuardChange,
}: {
  agentId: number;
  agentName: string;
  onGuardChange: (reason: string) => void;
}) {
  const [config, setConfig] = useState<AgentMemoryConfig | null>(null);
  const [items, setItems] = useState<AgentMemoryItem[]>([]);
  const [apiKey, setApiKey] = useState('');
  const [memory, setMemory] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [deleteTarget, setDeleteTarget] = useState<
    { kind: 'one'; item: AgentMemoryItem } | { kind: 'all' } | null
  >(null);
  const [revision, setRevision] = useState(0);
  const [configRevision, setConfigRevision] = useState(0);
  const [savedConfig, setSavedConfig] = useState('');
  const [loadingItems, setLoadingItems] = useState(true);
  const [itemsError, setItemsError] = useState('');
  useEffect(() => {
    let active = true;
    getAgentMemoryConfig(agentId)
      .then(value => {
        if (active) {
          setConfig(value);
          setSavedConfig(JSON.stringify(value));
        }
      })
      .catch(reason => {
        if (active) setError(errorText(reason));
      });
    return () => {
      active = false;
    };
  }, [agentId, configRevision]);
  useEffect(() => {
    let active = true;
    setLoadingItems(true);
    setItemsError('');
    listAgentMemories(agentId)
      .then(value => {
        if (active) setItems(value);
      })
      .catch(reason => {
        if (active) setItemsError(errorText(reason));
      })
      .finally(() => {
        if (active) setLoadingItems(false);
      });
    return () => {
      active = false;
    };
  }, [agentId, revision]);
  useEffect(() => {
    onGuardChange(
      (config && JSON.stringify(config) !== savedConfig) ||
        apiKey ||
        memory.trim()
        ? '长期记忆配置或个人偏好尚未保存，离开后会丢失。'
        : ''
    );
    return () => onGuardChange('');
  }, [config, savedConfig, apiKey, memory, onGuardChange]);
  const action = async (fn: () => Promise<unknown>) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      await fn();
      setRevision(value => value + 1);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  return (
    <section className="agents-panel agent-memory-page">
      <div className="agent-page-heading">
        <div>
          <h2>长期记忆</h2>
        </div>
        <span className="agent-scope-note">仅当前空间、用户与 Agent 可用</span>
      </div>
      {error && <Alert type="error" showIcon message={error} />}
      <div className="agent-memory-layout">
        <section className="agent-memory-settings" aria-label="记忆设置">
          <h3>记忆设置</h3>
          {!config &&
            (error ? (
              <Button
                onClick={() => {
                  setError('');
                  setConfigRevision(value => value + 1);
                }}
              >
                重新读取配置
              </Button>
            ) : (
              <Skeleton active />
            ))}
          {config && (
            <form
              onSubmit={event => {
                event.preventDefault();
                void action(async () => {
                  const saved = await saveAgentMemoryConfig(agentId, {
                    provider: config.provider,
                    enabled: config.enabled,
                    autoSearch: config.autoSearch,
                    searchTopK: config.searchTopK,
                    minScore: config.minScore,
                    ...(apiKey ? { apiKey } : {}),
                  });
                  setConfig(saved);
                  setSavedConfig(JSON.stringify(saved));
                  setApiKey('');
                });
              }}
            >
              <div className="agent-setting-row">
                <div>
                  <label htmlFor="agent-memory-enabled">长期记忆</label>
                </div>
                <Switch
                  id="agent-memory-enabled"
                  checked={config.enabled}
                  disabled={busy}
                  onChange={enabled => setConfig({ ...config, enabled })}
                />
              </div>
              <label className="agent-memory-key">
                Mem0 API Key
                <SavedCredentialInput
                  disabled={busy}
                  value={apiKey}
                  maskedValue=""
                  loadSaved={
                    config.hasApiKey
                      ? signal => revealAgentMemoryCredential(agentId, signal)
                      : undefined
                  }
                  placeholder={
                    config.hasApiKey ? '已配置，留空保留' : '输入 API Key'
                  }
                  onChange={event => setApiKey(event.target.value)}
                />
              </label>
              <div className="agent-setting-row">
                <div>
                  <label htmlFor="agent-memory-search">自动检索</label>
                </div>
                <Switch
                  id="agent-memory-search"
                  checked={config.autoSearch}
                  disabled={busy}
                  onChange={autoSearch => setConfig({ ...config, autoSearch })}
                />
              </div>
              <div className="agent-memory-retrieval">
                <label>
                  检索数量
                  <InputNumber
                    min={1}
                    max={20}
                    precision={0}
                    value={config.searchTopK}
                    disabled={busy}
                    onChange={value => {
                      if (value !== null)
                        setConfig({ ...config, searchTopK: value });
                    }}
                  />
                </label>
                <label>
                  最低相关分数
                  <InputNumber
                    min={0}
                    max={1}
                    step={0.01}
                    value={config.minScore}
                    disabled={busy}
                    onChange={value => {
                      if (value !== null)
                        setConfig({ ...config, minScore: value });
                    }}
                  />
                </label>
              </div>
              <div className="agent-memory-save">
                <Button
                  type="primary"
                  htmlType="submit"
                  loading={busy}
                  disabled={JSON.stringify(config) === savedConfig && !apiKey}
                >
                  保存设置
                </Button>
              </div>
            </form>
          )}
        </section>
        <section className="agent-memory-library" aria-label="个人记忆">
          <form
            className="agent-memory-add"
            onSubmit={event => {
              event.preventDefault();
              void action(async () => {
                await addAgentMemory(agentId, memory);
                setMemory('');
              });
            }}
          >
            <label htmlFor="agent-new-memory">添加个人偏好</label>
            <Input.TextArea
              id="agent-new-memory"
              disabled={busy}
              value={memory}
              autoSize={{ minRows: 3, maxRows: 6 }}
              placeholder="例如：回答时优先使用简洁中文。"
              onChange={event => setMemory(event.target.value)}
            />
            <div>
              <Button
                htmlType="submit"
                icon={<PlusOutlined />}
                disabled={busy || !memory.trim()}
              >
                添加记忆
              </Button>
            </div>
          </form>
          <div className="agent-memory-list-heading">
            <h3>
              已保存记忆 <span>{items.length}</span>
            </h3>
            <div>
              <Button
                type="text"
                icon={<ReloadOutlined />}
                disabled={busy || loadingItems}
                onClick={() => setRevision(value => value + 1)}
              >
                刷新
              </Button>
              <Button
                type="text"
                danger
                disabled={busy || !items.length || loadingItems || !!itemsError}
                onClick={() => {
                  setError('');
                  setDeleteTarget({ kind: 'all' });
                }}
              >
                清空
              </Button>
            </div>
          </div>
          {itemsError && (
            <Alert
              type="error"
              showIcon
              message={itemsError}
              action={
                <Button onClick={() => setRevision(value => value + 1)}>
                  重试
                </Button>
              }
            />
          )}
          {loadingItems ? (
            <Skeleton active />
          ) : (
            !itemsError &&
            (items.length ? (
              <div className="agent-memory-list">
                {items.map(item => (
                  <div className="agent-memory-item" key={item.id}>
                    <p>{item.memory}</p>
                    <Button
                      type="text"
                      icon={<DeleteOutlined />}
                      aria-label="删除这条记忆"
                      title="删除记忆"
                      disabled={busy}
                      onClick={() => {
                        setError('');
                        setDeleteTarget({ kind: 'one', item });
                      }}
                    />
                  </div>
                ))}
              </div>
            ) : (
              <div className="agent-page-empty">
                <BulbOutlined />
                <h3>还没有保存记忆</h3>
                <p>添加常用偏好，让之后的回答更贴合你的习惯。</p>
              </div>
            ))
          )}
        </section>
      </div>
      <Modal
        title={
          deleteTarget?.kind === 'all' ? '清空长期记忆' : '删除一条长期记忆'
        }
        open={deleteTarget !== null}
        okText={deleteTarget?.kind === 'all' ? '清空记忆' : '删除这条记忆'}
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
          if (!deleteTarget) return;
          void action(async () => {
            await deleteAgentMemory(
              agentId,
              deleteTarget.kind === 'one' ? deleteTarget.item.id : undefined
            );
            setDeleteTarget(null);
          });
        }}
      >
        <p>
          {deleteTarget?.kind === 'all'
            ? `清空当前用户在 Agent“${agentName}”下的全部长期记忆？`
            : `删除当前用户在 Agent“${agentName}”下的这条长期记忆？`}
        </p>
        {deleteTarget?.kind === 'one' && (
          <p
            style={{ whiteSpace: 'pre-wrap', maxHeight: 200, overflow: 'auto' }}
          >
            {deleteTarget.item.memory}
          </p>
        )}
        {error && (
          <p role="alert" className="agents-error">
            {error}
          </p>
        )}
      </Modal>
    </section>
  );
}

function ResourceSelect({
  title,
  value,
  options,
  onChange,
  disabled,
}: {
  title: string;
  value: number[];
  options: Array<{ id: number; name: string }>;
  onChange: (value: number[]) => void;
  disabled?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="agent-resource-section">
      <div className="agent-resource-heading">
        <h3>
          {title}
          {value.length > 0 && <span>{value.length}</span>}
        </h3>
        <Button
          type="text"
          size="small"
          disabled={disabled}
          onClick={() => setExpanded(current => !current)}
          aria-expanded={expanded}
        >
          {expanded ? '收起' : value.length ? '管理' : '添加'}
        </Button>
      </div>
      {expanded ? (
        <Select
          aria-label={title}
          mode="multiple"
          disabled={disabled}
          allowClear
          optionFilterProp="label"
          value={value}
          placeholder={`选择${title}`}
          onChange={onChange}
          options={[
            ...options.map(option => ({
              value: option.id,
              label: option.name,
            })),
            ...value
              .filter(id => !options.some(option => option.id === id))
              .map(id => ({
                value: id,
                label: `已关联资源 #${id}（当前不可选）`,
              })),
          ]}
          notFoundContent="当前没有可选资源"
        />
      ) : value.length ? (
        <div className="agent-resource-selected">
          {value.map(id => (
            <span key={id}>
              {options.find(option => option.id === id)?.name ||
                `已关联资源 #${id}`}
            </span>
          ))}
        </div>
      ) : (
        <button
          type="button"
          className="agent-resource-empty"
          disabled={disabled}
          onClick={() => setExpanded(true)}
        >
          <span>未添加{title === 'Skill' ? '技能' : title}</span>
        </button>
      )}
    </section>
  );
}

const agentDraftSnapshot = (value: AgentDefinition | null) =>
  value
    ? JSON.stringify({
        botName: value.botName,
        botDesc: value.botDesc,
        botType: value.botType,
        prompt: value.prompt,
        modelId: value.modelId,
        generationModels: value.generationModels,
        tools: value.tools || [],
        skills: value.skills || [],
        mcpServerIds: value.mcpServerIds || [],
        repoIds: value.repoIds || [],
        workflows: value.workflows || [],
        maxLoopCount: value.maxLoopCount,
        promptType: value.promptType,
        promptSections: value.promptSections || [],
      })
    : '';

function Workspace({ id, mode }: { id: number; mode: 'edit' | 'chat' }) {
  const navigate = useNavigate();
  const { spaceId, spaceType } = useSpaceStore();
  const [agent, setAgent] = useState<AgentDefinition | null>(null);
  const [draft, setDraft] = useState<AgentDefinition | null>(null);
  const categories = useCatalogCategories();
  const [knowledgeChanged, setKnowledgeChanged] = useState(false);
  const [workflowsChanged, setWorkflowsChanged] = useState(false);
  const [toolsChanged, setToolsChanged] = useState(false);
  const [skillsChanged, setSkillsChanged] = useState(false);
  const [mcpChanged, setMcpChanged] = useState(false);
  const [resources, setResources] = useState<AgentResourceOptions | null>(null);
  const [tab, setTab] = useState(mode === 'chat' ? 'chat' : 'definition');
  const [filesOpen, setFilesOpen] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [messageApi, messageHolder] = message.useMessage();
  const [metadata, setMetadata] = useState<Pick<
    AgentDefinition,
    'botName' | 'botDesc' | 'botType'
  > | null>(null);
  const [metadataError, setMetadataError] = useState('');
  const [versions, setVersions] = useState<Array<Record<string, unknown>>>([]);
  const [loadRevision, setLoadRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [resourceError, setResourceError] = useState('');
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionsError, setVersionsError] = useState('');
  const [versionsRevision, setVersionsRevision] = useState(0);
  const [contentGuard, setContentGuard] = useState('');
  const [pendingTab, setPendingTab] = useState<string | null>(null);
  const [versionAction, setVersionAction] = useState<
    { kind: 'save' } | { kind: 'select'; versionId: number } | null
  >(null);
  const [versionActionError, setVersionActionError] = useState('');
  const saving = useRef(false);
  const versionSubmitting = useRef(false);
  const [mobilePanel, setMobilePanel] = useState<'configuration' | 'preview'>(
    'configuration'
  );
  const isDirty = useMemo(
    () =>
      mode === 'edit' &&
      (agentDraftSnapshot(agent) !== agentDraftSnapshot(draft) ||
        knowledgeChanged ||
        workflowsChanged ||
        toolsChanged ||
        skillsChanged ||
        mcpChanged),
    [
      agent,
      draft,
      mode,
      knowledgeChanged,
      workflowsChanged,
      toolsChanged,
      skillsChanged,
      mcpChanged,
    ]
  );
  const metadataDirty =
    !!metadata &&
    !!agent &&
    (metadata.botName !== agent.botName ||
      metadata.botDesc !== agent.botDesc ||
      metadata.botType !== agent.botType);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      useUserStore.getState().getIsLogin() &&
      (isDirty || metadataDirty || !!contentGuard) &&
      (currentLocation.pathname !== nextLocation.pathname ||
        currentLocation.search !== nextLocation.search)
  );
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    getAgent(id)
      .then(value => {
        if (active) {
          setAgent(value);
          setDraft(value);
          setKnowledgeChanged(false);
          setWorkflowsChanged(false);
          setToolsChanged(false);
          setSkillsChanged(false);
          setMcpChanged(false);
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
    };
  }, [id, mode, loadRevision]);
  const [resourceRevision, setResourceRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setResourceError('');
    setResources(null);
    if (mode === 'edit')
      getAgentResources(id)
        .then(value => {
          if (active) setResources(value);
        })
        .catch(reason => {
          if (active) setResourceError(errorText(reason));
        });
    return () => {
      active = false;
    };
  }, [id, mode, resourceRevision]);
  useEffect(() => {
    let active = true;
    if (tab === 'versions') {
      setVersionsLoading(true);
      setVersionsError('');
      listAgentVersions(id)
        .then(value => {
          if (active) setVersions(value);
        })
        .catch(reason => {
          if (active) setVersionsError(errorText(reason));
        })
        .finally(() => {
          if (active) setVersionsLoading(false);
        });
    }
    return () => {
      active = false;
    };
  }, [id, tab, versionsRevision]);
  useEffect(() => {
    if (!isDirty && !metadataDirty && !contentGuard) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!useUserStore.getState().getIsLogin()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty, metadataDirty, contentGuard]);
  const patch = (value: Partial<AgentDefinition>) =>
    setDraft(current => (current ? { ...current, ...value } : current));
  const save = async () => {
    if (!draft || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      const saved = await updateAgent(id, {
        botName: draft.botName,
        botDesc: draft.botDesc,
        botType: draft.botType,
        prompt: draft.prompt,
        modelId: draft.modelId,
        generationModels: draft.generationModels,
        ...buildAgentResourceUpdate(draft, {
          tools: toolsChanged,
          skills: skillsChanged,
          mcpServerIds: mcpChanged,
          repoIds: knowledgeChanged,
          workflows: workflowsChanged,
        }),
        maxLoopCount: draft.maxLoopCount,
        revision: draft.revision,
        promptType: draft.promptType,
        promptSections: draft.promptSections,
      });
      setAgent(saved);
      setDraft(saved);
      setKnowledgeChanged(false);
      setWorkflowsChanged(false);
      setToolsChanged(false);
      setSkillsChanged(false);
      setMcpChanged(false);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  const saveMetadata = async () => {
    if (!metadata || !agent || saving.current || !metadata.botName.trim())
      return;
    saving.current = true;
    setBusy(true);
    setMetadataError('');
    try {
      const saved = await updateAgent(id, {
        ...metadata,
        botName: metadata.botName.trim(),
        revision: agent.revision,
      });
      setAgent(saved);
      // Preserve configuration edits while advancing their revision baseline.
      setDraft(current =>
        current
          ? {
              ...current,
              botName: saved.botName,
              botDesc: saved.botDesc,
              botType: saved.botType,
              revision: saved.revision,
            }
          : saved
      );
      setMetadata(null);
    } catch (reason) {
      setMetadataError(errorText(reason));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  const requestNavigation = (to: string) => {
    navigate(to);
  };
  const changeTab = (nextTab: string) => {
    if (nextTab !== tab && contentGuard) setPendingTab(nextTab);
    else setTab(nextTab);
  };
  const isTeamSpace =
    spaceType === 'team' || Boolean(spaceId) || agent?.spaceId != null;
  const openVersionAction = (
    next: { kind: 'save' } | { kind: 'select'; versionId: number }
  ) => {
    if (busy || versionSubmitting.current || !agent) return;
    if (
      next.kind === 'save' &&
      (isDirty || versionsLoading || !!agent.legacyDatasetIds?.length)
    )
      return;
    setVersionActionError('');
    setVersionAction(next);
  };
  const saveVersion = async (): Promise<boolean> => {
    if (
      busy ||
      versionSubmitting.current ||
      isDirty ||
      versionsLoading ||
      !agent
    )
      return false;
    versionSubmitting.current = true;
    setBusy(true);
    setError('');
    setVersionActionError('');
    try {
      const version = await createAgentVersion(id);
      setVersions(current => [version, ...current]);
      setAgent(current =>
        current
          ? { ...current, currentVersionId: version.currentVersionId }
          : current
      );
      void messageApi.success(
        version.approvalRequired
          ? '版本已保存并提交审批'
          : '版本已保存并设为当前版本'
      );
      return true;
    } catch (reason) {
      setVersionActionError(errorText(reason));
      return false;
    } finally {
      versionSubmitting.current = false;
      setBusy(false);
    }
  };
  const applyCurrentVersion = async (versionId: number): Promise<boolean> => {
    if (busy || versionSubmitting.current || !agent) return false;
    versionSubmitting.current = true;
    setBusy(true);
    setError('');
    setVersionActionError('');
    try {
      const result = await selectAgentVersion(id, versionId);
      void messageApi.success(
        result.approvalRequired ? '已提交版本切换审批' : '当前版本已更新'
      );
      setAgent(previous =>
        previous
          ? {
              ...previous,
              currentVersionId: result.currentVersionId,
            }
          : previous
      );
      return true;
    } catch (reason) {
      setVersionActionError(errorText(reason));
      return false;
    } finally {
      versionSubmitting.current = false;
      setBusy(false);
    }
  };
  const confirmVersionAction = async (): Promise<void> => {
    if (!versionAction) return;
    const ok =
      versionAction.kind === 'save'
        ? await saveVersion()
        : await applyCurrentVersion(versionAction.versionId);
    if (ok) setVersionAction(null);
  };

  const sandboxFilesButton = (
    <Button
      aria-label="文件"
      disabled={!agent}
      icon={<FolderOpenOutlined />}
      onClick={() => setFilesOpen(true)}
    >
      文件
    </Button>
  );
  const sandboxFilesModal = (
    <Modal
      title="Agent 文件"
      open={filesOpen}
      onCancel={() => setFilesOpen(false)}
      footer={null}
      width={760}
      centered
      destroyOnClose
      styles={{ body: { maxHeight: '75vh', overflowY: 'auto' } }}
    >
      {agent && <SandboxFileBrowser kind="agent" id={String(id)} />}
    </Modal>
  );

  if (mode === 'chat') {
    return (
      <main className="agents-page agent-chat-page">
        <header className="agent-chat-page-header">
          <button
            className="agents-back-link"
            type="button"
            onClick={() => requestNavigation('/space/agent')}
          >
            <ArrowLeftOutlined /> Agent 列表
          </button>
          <div className="agent-chat-page-actions">
            {sandboxFilesButton}
            <button
              className="button"
              type="button"
              onClick={() => requestNavigation(`/space/config/${id}/base`)}
            >
              编辑 Agent
            </button>
          </div>
        </header>
        {sandboxFilesModal}
        {error && (
          <div className="agents-error agents-error-action" role="alert">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => setLoadRevision(value => value + 1)}
            >
              重新读取 Agent
            </button>
          </div>
        )}
        {loading && <Skeleton active paragraph={{ rows: 6 }} />}
        {agent && (
          <section className="agent-chat-surface" aria-label="Agent 对话">
            <Conversation
              agent={agent}
              kind="chat"
              standalone
              onGuardChange={setContentGuard}
            />
          </section>
        )}
        <Modal
          title="有未完成的对话"
          open={blocker.state === 'blocked'}
          okText="放弃并离开"
          cancelText="继续对话"
          okButtonProps={{ danger: true }}
          onOk={() => {
            if (blocker.state === 'blocked') blocker.proceed();
          }}
          onCancel={() => {
            if (blocker.state === 'blocked') blocker.reset();
          }}
        >
          <p>
            {contentGuard || '当前对话尚未完成，离开后可能丢失输入或运行反馈。'}
          </p>
        </Modal>
      </main>
    );
  }

  const discard = () => {
    setDraft(agent);
    setKnowledgeChanged(false);
    setWorkflowsChanged(false);
    setToolsChanged(false);
    setSkillsChanged(false);
    setMcpChanged(false);
    setError('');
  };
  return (
    <main className={`agents-page agent-studio mobile-${mobilePanel}`}>
      <nav className="agent-workspace-rail" aria-label="Agent 工作区">
        <Button
          type="text"
          icon={<ArrowLeftOutlined />}
          aria-label="返回 Agent 列表"
          title="返回 Agent 列表"
          onClick={() => requestNavigation('/space/agent')}
        />
        <img src={agentAvatar} alt="" className="agent-rail-avatar" />
        {[
          { key: 'definition', label: '配置与调试', icon: <SettingOutlined /> },
          { key: 'memory', label: '长期记忆', icon: <BulbOutlined /> },
          { key: 'versions', label: '版本记录', icon: <HistoryOutlined /> },
        ].map(item => (
          <Button
            key={item.key}
            type="text"
            icon={item.icon}
            title={item.label}
            aria-label={item.label}
            aria-current={tab === item.key ? 'page' : undefined}
            className={tab === item.key ? 'is-active' : ''}
            onClick={() => changeTab(item.key)}
          />
        ))}
        <Button
          type="text"
          className="agent-rail-chat"
          icon={<MessageOutlined />}
          aria-label="打开对话"
          title="打开对话"
          onClick={() => requestNavigation(`/space/bot/${id}/chat`)}
        />
      </nav>
      <header className="agents-header agent-workspace-header">
        <div className="agent-workspace-identity">
          <button
            type="button"
            className="agent-identity-edit"
            aria-label="编辑 Agent 基本信息"
            title="编辑基本信息"
            disabled={!agent || busy}
            onClick={() => {
              if (!agent) return;
              setMetadataError('');
              setMetadata({
                botName: agent.botName,
                botDesc: agent.botDesc,
                botType: agent.botType,
              });
            }}
          >
            <img src={agent?.avatar || agentAvatar} alt="" />
            <h1 title={agent?.botName}>{agent?.botName || 'Agent'}</h1>
            <EditOutlined />
          </button>
          {agent && (
            <span
              className={`agent-sync-label${isDirty ? ' is-dirty' : ''}`}
              role="status"
            >
              {isDirty ? (
                '有未应用修改'
              ) : (
                <>
                  <CheckOutlined /> 已保存
                </>
              )}
            </span>
          )}
        </div>
        <div className="agents-actions">
          {sandboxFilesButton}
          <Button
            className="agent-open-chat"
            onClick={() => requestNavigation(`/space/bot/${id}/chat`)}
            icon={<MessageOutlined />}
          >
            打开对话
          </Button>
          {agent && (
            <EditorPublishMenu
              target={{ kind: 'agent', id }}
              name={agent.botName}
              disabled={busy || isDirty || !!agent.legacyDatasetIds?.length}
              saveVersionDisabled={versionsLoading}
              disabledReason={
                isDirty
                  ? '请先应用配置，再发布或保存版本。'
                  : agent.legacyDatasetIds?.length
                    ? '请先重新关联知识库并保存。'
                    : undefined
              }
              onSaveVersion={() => openVersionAction({ kind: 'save' })}
              onPublishingChange={setBusy}
              onPublished={currentVersionId => {
                setAgent(current =>
                  current ? { ...current, currentVersionId } : current
                );
                setVersionsRevision(value => value + 1);
              }}
            />
          )}
        </div>
      </header>
      {sandboxFilesModal}
      {error && (
        <p className="agents-error" role="alert">
          {error}
        </p>
      )}
      {!!agent?.legacyDatasetIds?.length && (
        <p role="status" className="agents-notice">
          此 Agent 保留了 {agent.legacyDatasetIds.length}{' '}
          个旧知识数据集关联，尚未迁移，暂时无法运行或创建版本快照。请在定义中重新选择知识库并保存。修改名称等其他字段会保留旧关联。
        </p>
      )}
      {messageHolder}
      {loading && <Skeleton active paragraph={{ rows: 6 }} />}
      {!agent && error && (
        <Button onClick={() => setLoadRevision(value => value + 1)}>
          重新读取 Agent
        </Button>
      )}
      {agent && (
        <>
          {isDirty && tab !== 'definition' && (
            <Alert
              type="warning"
              showIcon
              message="配置修改尚未保存；调试、聊天和版本快照使用上次保存的配置。"
              action={
                <Button onClick={() => changeTab('definition')}>
                  返回配置保存
                </Button>
              }
            />
          )}
          {tab === 'definition' && (
            <div
              className="agent-mobile-switch"
              role="group"
              aria-label="切换工作面"
            >
              <Button
                type={mobilePanel === 'configuration' ? 'primary' : 'text'}
                aria-pressed={mobilePanel === 'configuration'}
                onClick={() => setMobilePanel('configuration')}
              >
                配置
              </Button>
              <Button
                type={mobilePanel === 'preview' ? 'primary' : 'text'}
                aria-pressed={mobilePanel === 'preview'}
                onClick={() => setMobilePanel('preview')}
              >
                调试对话
              </Button>
            </div>
          )}
          {tab === 'definition' && draft && (
            <div className="agent-studio-workspace">
              <form
                className="agents-panel agents-definition-panel"
                onSubmit={event => {
                  event.preventDefault();
                  void save();
                }}
              >
                <fieldset disabled={busy} className="agents-definition-fields">
                  <div className="agents-section-heading agent-config-intro">
                    <h2>配置</h2>
                  </div>
                  <AgentModelPicker
                    modelId={draft.modelId}
                    modelName={draft.model}
                    models={resources?.models}
                    busy={busy}
                    loading={!resources && !resourceError}
                    onChange={modelId => patch({ modelId })}
                  />
                  <GenerationBindings
                    value={draft.generationModels}
                    disabled={busy}
                    onChange={generationModels => patch({ generationModels })}
                  />
                  <div className="agent-loop-setting">
                    <div className="agent-loop-heading">
                      <label htmlFor="agent-tool-loop-count">
                        最大工具决策轮数
                      </label>
                      <InputNumber
                        id="agent-tool-loop-count"
                        min={1}
                        precision={0}
                        value={draft.maxLoopCount || 5}
                        disabled={busy}
                        onChange={value => {
                          if (value !== null) patch({ maxLoopCount: value });
                        }}
                      />
                    </div>
                  </div>
                  <label className="agent-prompt-field">
                    <span>提示词</span>
                    <textarea
                      placeholder="定义 Agent 的身份、任务、行为和回答方式…"
                      maxLength={2048}
                      value={draft.prompt || ''}
                      onChange={e => patch({ prompt: e.target.value })}
                      rows={10}
                    />
                  </label>

                  {draft.promptType === 1 && (
                    <div className="agent-structured-prompts">
                      <h3>结构化提示词</h3>
                      {draft.promptSections?.map((section, index) => (
                        <label key={index}>
                          {section.key}
                          <Input.TextArea
                            value={section.value}
                            maxLength={4000}
                            autoSize={{ minRows: 2, maxRows: 8 }}
                            onChange={event =>
                              patch({
                                promptSections: draft.promptSections?.map(
                                  (row, i) =>
                                    i === index
                                      ? { ...row, value: event.target.value }
                                      : row
                                ),
                              })
                            }
                          />
                        </label>
                      ))}
                    </div>
                  )}
                  {resourceError ? (
                    <Alert
                      type="error"
                      showIcon
                      message="资源列表读取失败，已有绑定保持不变。"
                      description={resourceError}
                      action={
                        <Button
                          onClick={() =>
                            setResourceRevision(value => value + 1)
                          }
                        >
                          重试
                        </Button>
                      }
                    />
                  ) : (
                    !resources && <Skeleton active paragraph={{ rows: 2 }} />
                  )}
                  {resources && (
                    <div className="agents-resource-grid">
                      <ResourceSelect
                        disabled={busy}
                        title="插件工具"
                        value={draft.tools || []}
                        options={resources.tools.map(tool => ({
                          ...tool,
                          name: tool.version
                            ? `${tool.name} · ${tool.version}`
                            : tool.name,
                        }))}
                        onChange={tools => {
                          patch({ tools });
                          setToolsChanged(true);
                        }}
                      />
                      <ResourceSelect
                        disabled={busy}
                        title="工作流工具"
                        value={draft.workflows || []}
                        options={resources.workflows || []}
                        onChange={workflows => {
                          patch({ workflows });
                          setWorkflowsChanged(true);
                        }}
                      />
                      <ResourceSelect
                        disabled={busy}
                        title="知识库"
                        value={draft.repoIds || []}
                        options={resources.repos}
                        onChange={repoIds => {
                          patch({ repoIds });
                          setKnowledgeChanged(true);
                        }}
                      />
                      <ResourceSelect
                        disabled={busy}
                        title="Skill"
                        value={draft.skills || []}
                        options={resources.skills}
                        onChange={skills => {
                          patch({ skills });
                          setSkillsChanged(true);
                        }}
                      />
                      <ResourceSelect
                        disabled={busy}
                        title="MCP 服务"
                        value={draft.mcpServerIds || []}
                        options={resources.mcp}
                        onChange={mcpServerIds => {
                          patch({ mcpServerIds });
                          setMcpChanged(true);
                        }}
                      />
                    </div>
                  )}
                  {!!draft.legacyDatasetIds?.length && knowledgeChanged && (
                    <p className="agents-notice">
                      保存后将以当前知识库选择替换旧知识关联。
                    </p>
                  )}
                  {!!draft.configuredMcpCount && !mcpChanged && (
                    <div className="agent-legacy-mcp">
                      <span>保留 {draft.configuredMcpCount} 个旧 MCP 绑定</span>
                      <Button
                        type="text"
                        size="small"
                        disabled={busy}
                        onClick={() => {
                          patch({ mcpServerIds: [] });
                          setMcpChanged(true);
                        }}
                      >
                        移除旧绑定
                      </Button>
                    </div>
                  )}
                </fieldset>
                <div className="agents-actions agents-save-bar">
                  <span className="agent-save-status" role="status">
                    {isDirty ? '待应用的修改' : '配置已保存'}
                  </span>
                  {isDirty && (
                    <Button disabled={busy} onClick={discard}>
                      放弃
                    </Button>
                  )}
                  <Button
                    type="primary"
                    disabled={!isDirty}
                    loading={busy}
                    htmlType="submit"
                  >
                    应用
                  </Button>
                </div>
              </form>
              <section
                className="agent-studio-preview"
                aria-label="Agent 调试预览"
              >
                {isDirty && (
                  <p role="status" className="agent-studio-draft-hint">
                    左侧有未保存的修改，当前调试仍使用上次保存的配置。
                  </p>
                )}
                <Conversation
                  agent={agent}
                  kind="debug"
                  embedded
                  onGuardChange={setContentGuard}
                />
              </section>
            </div>
          )}

          {tab === 'memory' && (
            <Memory
              agentId={id}
              agentName={agent.botName}
              onGuardChange={setContentGuard}
            />
          )}
          {tab === 'versions' && (
            <section className="agents-panel agent-versions-page">
              <div className="agent-page-heading">
                <div>
                  <h2>版本历史</h2>
                </div>
                <Button
                  icon={<PlusOutlined />}
                  disabled={
                    busy ||
                    isDirty ||
                    versionsLoading ||
                    !!agent.legacyDatasetIds?.length
                  }
                  onClick={() => openVersionAction({ kind: 'save' })}
                >
                  保存版本
                </Button>
              </div>
              {versionsError && (
                <Alert
                  type="error"
                  showIcon
                  message={versionsError}
                  action={
                    <Button
                      onClick={() => setVersionsRevision(value => value + 1)}
                    >
                      重试
                    </Button>
                  }
                />
              )}
              {versionsLoading ? (
                <Skeleton active />
              ) : versions.length ? (
                <div className="agent-version-list">
                  {versions.map((version, index) => {
                    const definition = (version.definition ||
                      {}) as Partial<AgentDefinition>;
                    const current =
                      Number(version.id) === agent.currentVersionId;
                    const created = version.createTime
                      ? new Date(String(version.createTime))
                      : null;
                    const date =
                      created && !Number.isNaN(created.getTime())
                        ? created.toLocaleString('zh-CN', { hour12: false })
                        : '创建时间未知';
                    return (
                      <details
                        className="agent-version-row"
                        key={String(version.id || index)}
                      >
                        <summary>
                          <div>
                            <strong>
                              版本 #{String(version.id || index + 1)}
                            </strong>
                            {current && (
                              <span className="agent-version-current">
                                当前版本
                              </span>
                            )}
                            <small>{date}</small>
                          </div>
                          <span className="agent-version-model">
                            {versionModel(definition, resources?.models)}
                          </span>
                        </summary>
                        <div className="agent-version-content">
                          <div className="agent-version-description">
                            <h3>{definition.botName || agent.botName}</h3>
                            {definition.botDesc?.trim() && (
                              <p>{definition.botDesc}</p>
                            )}
                          </div>
                          <dl>
                            <div>
                              <dt>工具决策轮数</dt>
                              <dd>{definition.maxLoopCount || 5}</dd>
                            </div>
                            <div>
                              <dt>关联资源</dt>
                              <dd>
                                {(definition.tools?.length || 0) +
                                  (definition.skills?.length || 0) +
                                  (definition.mcpServerIds?.length || 0) +
                                  (definition.repoIds?.length || 0) +
                                  (definition.workflows?.length || 0)}{' '}
                                项
                              </dd>
                            </div>
                          </dl>
                          <h4>提示词</h4>
                          <p className="agent-version-prompt">
                            {versionPrompt(definition) || '未设置提示词'}
                          </p>
                          <Button
                            disabled={busy || current}
                            onClick={() =>
                              openVersionAction({
                                kind: 'select',
                                versionId: Number(version.id),
                              })
                            }
                          >
                            {current ? '当前版本' : '设为当前版本'}
                          </Button>
                        </div>
                      </details>
                    );
                  })}
                </div>
              ) : (
                !versionsError && (
                  <div className="agent-page-empty">
                    <HistoryOutlined />
                    <h3>还没有已保存的版本</h3>
                    <p>保存第一个版本后，其他资源即可引用此 Agent。</p>
                  </div>
                )
              )}
            </section>
          )}
        </>
      )}
      <Modal
        title="编辑基本信息"
        open={metadata !== null}
        okText="保存"
        cancelText="取消"
        confirmLoading={busy}
        closable={!busy}
        keyboard={!busy}
        maskClosable={!busy}
        okButtonProps={{ disabled: !metadata?.botName.trim() }}
        cancelButtonProps={{ disabled: busy }}
        onCancel={() => {
          if (!saving.current) setMetadata(null);
        }}
        onOk={() => void saveMetadata()}
      >
        {metadata && (
          <div className="agent-metadata-form">
            <label>
              名称
              <Input
                autoFocus
                maxLength={48}
                value={metadata.botName}
                disabled={busy}
                onChange={event =>
                  setMetadata({ ...metadata, botName: event.target.value })
                }
              />
            </label>
            <label>
              分类
              <CategorySelect
                categories={{
                  ...categories,
                  options:
                    metadata.botType != null &&
                    !categories.options.some(
                      option => option.value === metadata.botType
                    )
                      ? [
                          ...categories.options,
                          {
                            value: metadata.botType,
                            label:
                              categories.loading || categories.error
                                ? '原分类（暂未加载）'
                                : '原分类（已不可用）',
                          },
                        ]
                      : categories.options,
                }}
                value={metadata.botType}
                disabled={busy}
                onChange={value =>
                  setMetadata({
                    ...metadata,
                    botType: value === null ? null : Number(value),
                  })
                }
              />
            </label>
            {categories.error && <CategoryError retry={categories.retry} />}
            <label>
              描述
              <Input.TextArea
                maxLength={255}
                autoSize={{ minRows: 3, maxRows: 6 }}
                value={metadata.botDesc || ''}
                disabled={busy}
                onChange={event =>
                  setMetadata({ ...metadata, botDesc: event.target.value })
                }
              />
            </label>
            {metadataError && (
              <Alert type="error" showIcon message={metadataError} />
            )}
          </div>
        )}
      </Modal>
      <Modal
        title={versionAction?.kind === 'select' ? '设为当前版本' : '保存版本'}
        open={versionAction !== null}
        okText={
          versionAction?.kind === 'select' ? '设为当前版本' : '保存并设为当前'
        }
        cancelText="取消"
        confirmLoading={busy}
        closable={!busy}
        keyboard={!busy}
        maskClosable={!busy}
        cancelButtonProps={{ disabled: busy }}
        onCancel={() => {
          if (!versionSubmitting.current && !busy) {
            setVersionAction(null);
            setVersionActionError('');
          }
        }}
        onOk={() => void confirmVersionAction()}
      >
        <p>
          {versionAction?.kind === 'select'
            ? `将版本 #${versionAction.versionId} 设为当前版本，可能影响引用此 Agent 的资源及已启用的发布渠道。`
            : '将基于已保存的配置创建新版本并设为当前版本，可能影响引用此 Agent 的资源及已启用的发布渠道。'}
        </p>
        {isTeamSpace && (
          <p>
            若存在已发布渠道或被已发布资源引用，团队成员提交的切换可能需要审批通过后生效。
          </p>
        )}
        {versionActionError && (
          <Alert type="error" showIcon message={versionActionError} />
        )}
      </Modal>
      <Modal
        title="切换工作区？"
        open={pendingTab !== null}
        okText="继续切换"
        cancelText="留在当前工作区"
        onCancel={() => setPendingTab(null)}
        onOk={() => {
          if (pendingTab) setTab(pendingTab);
          setPendingTab(null);
        }}
      >
        <p>{contentGuard}</p>
      </Modal>
      <Modal
        title="有未保存的修改"
        open={blocker.state === 'blocked'}
        okText="放弃修改并离开"
        cancelText="继续编辑"
        okButtonProps={{ danger: true, disabled: busy }}
        onOk={() => {
          if (blocker.state === 'blocked') blocker.proceed();
        }}
        onCancel={() => {
          if (blocker.state === 'blocked') blocker.reset();
        }}
      >
        {(isDirty || metadataDirty) && (
          <p>离开后当前 Agent 草稿会丢失。继续编辑可保留这些修改。</p>
        )}
        {contentGuard && <p>{contentGuard}</p>}
      </Modal>
    </main>
  );
}

export default function AgentWorkspace({
  mode = 'edit',
}: {
  mode?: 'edit' | 'chat';
}) {
  const params = useParams();
  const [query] = useSearchParams();
  const { spaceId, enterpriseId } = useSpaceStore();
  const id = Number(params.id || params.botId || query.get('botId'));
  if (!Number.isSafeInteger(id) || id < 1)
    return (
      <main className="agents-page">
        <Link to="/space/agent">返回 Agent 列表</Link>
        <p role="alert">请选择一个 Agent。</p>
      </main>
    );
  return (
    <Workspace
      key={`${spaceId}:${enterpriseId}:${id}:${mode}`}
      id={id}
      mode={mode}
    />
  );
}
