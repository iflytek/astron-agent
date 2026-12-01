import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Drawer,
  Empty,
  Input,
  Modal,
  Pagination,
  Select,
  Spin,
} from 'antd';
import { ArrowLeftOutlined, PlusOutlined } from '@ant-design/icons';
import { Link, useBlocker, useParams } from 'react-router-dom';
import useSpaceStore from '@/store/space-store';
import { errorText } from '@/pages/agents/errors';
import {
  getSuperAgent,
  listCandidates,
  listRouterModels,
  saveSuperAgent,
  type Candidate,
  type Draft,
  type Member,
  type SuperAgent,
} from '@/services/super-agents';
import SuperConversation from './conversation';
import styles from './workspace.module.scss';

const catalog = '/space/super-agents';
const candidatePageSize = 20;

function getDraft(agent: SuperAgent): Draft {
  const { name, description, modelId, members, revision, timeoutSeconds } =
    agent;
  return { name, description, modelId, members, revision, timeoutSeconds };
}

function comparable(value: Draft) {
  return JSON.stringify([
    value.name,
    value.description,
    value.modelId,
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
    modelId: original.modelId === local.modelId ? next.modelId : local.modelId,
    timeoutSeconds:
      original.timeoutSeconds === local.timeoutSeconds
        ? next.timeoutSeconds
        : local.timeoutSeconds,
    members: [...byId.values()],
  };
}

function validTimeout(value: number | null): boolean {
  return value === null || (Number.isInteger(value) && value >= 1);
}

function TimeoutField({
  label,
  accessibleLabel,
  value,
  defaultValue,
  disabled,
  onChange,
}: {
  label: string;
  accessibleLabel?: string;
  value: number | null;
  defaultValue: number;
  disabled: boolean;
  onChange: (value: number | null) => void;
}) {
  const invalid = !validTimeout(value);
  return (
    <label className={styles.field}>
      {label}（秒）
      <Input
        type="number"
        min={1}
        step={1}
        aria-label={accessibleLabel ? accessibleLabel + '（秒）' : undefined}
        aria-invalid={invalid}
        status={invalid ? 'error' : undefined}
        placeholder={`默认 ${defaultValue} 秒`}
        value={value ?? ''}
        disabled={disabled}
        onChange={event =>
          onChange(
            event.target.value === '' ? null : event.target.valueAsNumber
          )
        }
      />
      <small className={styles.muted}>
        {invalid ? '请输入正整数' : `留空使用默认值 ${defaultValue} 秒`}
      </small>
    </label>
  );
}

function readiness(agent: SuperAgent) {
  if (!agent.modelId || agent.modelUnavailableReason)
    return '请选择可用的路由模型。';
  if (!agent.members.some(member => member.available))
    return '请添加至少一个可用成员。';
  return '请填写至少一个可用成员的分工并保存。';
}

function CandidatePicker({
  members,
  onConfirm,
  onClosed,
}: {
  members: Member[];
  onConfirm: (chosen: Candidate[]) => void;
  onClosed: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [input, setInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<Candidate[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    listCandidates(search, page, candidatePageSize)
      .then(value => {
        if (!active) return;
        setCandidates(value.records);
        setTotal(value.total);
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
  }, [search, page, retry]);

  return (
    <Drawer
      title="添加成员 Agent"
      open={open}
      width="min(480px, 100vw)"
      onClose={() => {
        setOpen(false);
      }}
      afterOpenChange={visible => {
        if (!visible) onClosed();
      }}
      footer={
        <div className={styles.composerActions}>
          <Button
            onClick={() => {
              setOpen(false);
            }}
          >
            取消
          </Button>
          <Button
            type="primary"
            disabled={!selected.length}
            onClick={() => {
              onConfirm(selected);
              setOpen(false);
            }}
          >
            添加{selected.length ? ' ' + selected.length + ' 个 Agent' : ''}
          </Button>
        </div>
      }
    >
      <Input.Search
        allowClear
        aria-label="搜索可添加的 Agent"
        placeholder="搜索 Agent 名称"
        value={input}
        onChange={event => {
          setInput(event.target.value);
          if (!event.target.value) {
            setSearch('');
            setPage(1);
          }
        }}
        onSearch={value => {
          setSearch(value.trim());
          setPage(1);
        }}
      />
      {loading ? (
        <div className={styles.pickerState}>
          <Spin aria-label="正在读取候选 Agent" />
        </div>
      ) : error ? (
        <Alert
          className={styles.pickerState}
          type="error"
          showIcon
          message="无法读取候选 Agent"
          description={error}
          action={
            <Button onClick={() => setRetry(count => count + 1)}>重试</Button>
          }
        />
      ) : candidates.length ? (
        <ul className={styles.candidates}>
          {candidates.map(candidate => {
            const added = members.some(
              member => member.agentId === candidate.agentId
            );
            return (
              <li key={candidate.agentId}>
                <Checkbox
                  checked={
                    added ||
                    selected.some(
                      member => member.agentId === candidate.agentId
                    )
                  }
                  disabled={added || !candidate.available}
                  onChange={event => {
                    const checked = event.target.checked;
                    setSelected(previous =>
                      checked
                        ? [...previous, candidate]
                        : previous.filter(
                            member => member.agentId !== candidate.agentId
                          )
                    );
                  }}
                >
                  <strong>{candidate.name}</strong>
                </Checkbox>
                {candidate.description && <p>{candidate.description}</p>}
                {added ? (
                  <p className={styles.muted}>已添加</p>
                ) : (
                  !candidate.available && (
                    <p className={styles.muted}>
                      {candidate.unavailableReason || '当前不可用'}
                    </p>
                  )
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={
            search ? '未找到匹配的 Agent' : '当前空间还没有普通 Agent'
          }
        >
          <>
            <Link to="/space/agent">前往普通 Agent 目录</Link>
            <Button type="link" onClick={() => setRetry(count => count + 1)}>
              刷新候选
            </Button>
          </>
        </Empty>
      )}
      {!loading && !error && total > candidatePageSize && (
        <Pagination
          current={page}
          pageSize={candidatePageSize}
          total={total}
          showSizeChanger={false}
          onChange={setPage}
        />
      )}
    </Drawer>
  );
}

function Workspace({ id, chat }: { id: number; chat: boolean }) {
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
      <main className={styles.workPage}>
        <Spin aria-label="正在读取 Super Agent" />
      </main>
    );
  if (loadError || !saved || !draft)
    return (
      <main className={styles.workPage}>
        <Link to={catalog}>返回 Super Agent 列表</Link>
        <Alert
          type="error"
          showIcon
          message="无法读取 Super Agent"
          description={loadError}
          action={<Button onClick={() => void load()}>重试</Button>}
        />
      </main>
    );

  return (
    <main className={styles.workPage}>
      <header className={styles.workspaceHeader}>
        <div className={styles.workspaceIdentity}>
          <Link to={catalog} className={styles.back}>
            <ArrowLeftOutlined /> Super Agent 列表
          </Link>
          <h1>{saved.name}</h1>
          {chat && saved.description && <p>{saved.description}</p>}
        </div>
        <div className={styles.controls}>
          {!chat && (
            <span role="status" className={styles.muted}>
              {dirty ? '有未保存更改' : '已保存'}
            </span>
          )}
          <Link to={catalog + '/' + id + (chat ? '/config' : '/chat')}>
            {chat ? '查看配置' : '打开对话'}
          </Link>
          {!chat && saved.canPublish && (
            <Link to={'/management/release?superAgent=' + id}>发布</Link>
          )}
          {!chat && saved.canEdit && (
            <Button
              type="primary"
              disabled={!dirty}
              loading={saving}
              onClick={() => void save()}
            >
              保存
            </Button>
          )}
        </div>
      </header>
      {chat ? (
        <SuperConversation
          id={id}
          kind="chat"
          ready={saved.ready}
          disabledReason={readiness(saved)}
        />
      ) : (
        <>
          {saved.canEdit && (
            <div
              className={styles.mobileTabs}
              role="group"
              aria-label="配置工作区"
            >
              <Button
                type={view === 'config' ? 'primary' : 'default'}
                aria-pressed={view === 'config'}
                onClick={() => setView('config')}
              >
                配置
              </Button>
              <Button
                type={view === 'debug' ? 'primary' : 'default'}
                aria-pressed={view === 'debug'}
                onClick={() => setView('debug')}
              >
                调试
              </Button>
            </div>
          )}
          <div
            className={styles.workspaceGrid}
            data-view={saved.canEdit ? view : 'config'}
            data-readonly={!saved.canEdit || undefined}
          >
            <section className={styles.configuration} aria-label="配置">
              {saveError && (
                <Alert
                  type="error"
                  showIcon
                  message={saveError}
                  action={
                    <Button
                      onClick={() => void readLatest()}
                      loading={readingRevision}
                    >
                      读取已保存的配置
                    </Button>
                  }
                />
              )}
              {latest && (
                <Alert
                  type="info"
                  showIcon
                  message="已保存的配置"
                  description={
                    <div>
                      <p>
                        {latest.name}
                        {latest.description ? ' · ' + latest.description : ''}
                      </p>
                      <p>
                        路由模型 ·{' '}
                        {models.find(model => model.id === latest.modelId)
                          ?.name || '未配置'}
                      </p>
                      <p>
                        整轮执行时限 ·{' '}
                        {latest.timeoutSeconds ??
                          latest.timeoutDefaults.runSeconds}{' '}
                        秒
                      </p>
                      <ul>
                        {latest.members.map(member => (
                          <li key={member.agentId}>
                            {member.name} ·{' '}
                            {member.responsibility || '未填写分工'} ·{' '}
                            {member.timeoutSeconds ??
                              latest.timeoutDefaults.memberSeconds}{' '}
                            秒
                          </li>
                        ))}
                      </ul>
                      <p>
                        仅合并你编辑过的字段。若同一字段也被别人修改，将保留你的值。请核对后再保存。
                      </p>
                      <Button
                        onClick={() => {
                          setDraft(
                            reapplyEdits(getDraft(saved), draft, latest)
                          );
                          setSaved(latest);
                          setLatest(null);
                          setSaveError('');
                        }}
                      >
                        将我的修改合并到最新配置
                      </Button>
                    </div>
                  }
                />
              )}
              <div className={styles.fields}>
                <label>
                  名称
                  <Input
                    required
                    value={draft.name}
                    disabled={!saved.canEdit || saving}
                    maxLength={48}
                    status={nameError ? 'error' : undefined}
                    aria-invalid={nameError}
                    onChange={event => {
                      update({ name: event.target.value });
                      setNameError(false);
                    }}
                  />
                </label>
                <label>
                  用途描述（选填）
                  <Input.TextArea
                    value={draft.description}
                    disabled={!saved.canEdit || saving}
                    maxLength={255}
                    rows={2}
                    onChange={event =>
                      update({ description: event.target.value })
                    }
                  />
                </label>
                <label>
                  路由模型
                  <Select
                    aria-label="路由模型"
                    value={draft.modelId ?? undefined}
                    options={models.map(model => ({
                      label: model.name,
                      value: model.id,
                    }))}
                    placeholder="选择路由模型"
                    disabled={!saved.canEdit || saving || Boolean(modelError)}
                    allowClear
                    onChange={value => update({ modelId: value ?? null })}
                  />
                </label>
                {saved.modelUnavailableReason &&
                  saved.modelId &&
                  draft.modelId === saved.modelId && (
                    <p className={styles.muted}>
                      {saved.modelUnavailableReason}
                    </p>
                  )}
                {modelError && (
                  <Alert
                    type="error"
                    message="无法读取模型"
                    description={modelError}
                    action={
                      <Button onClick={() => void loadModels()}>重试</Button>
                    }
                  />
                )}
                <TimeoutField
                  label="整轮执行时限"
                  value={draft.timeoutSeconds}
                  defaultValue={saved.timeoutDefaults.runSeconds}
                  disabled={!saved.canEdit || saving}
                  onChange={timeoutSeconds => update({ timeoutSeconds })}
                />
                <p className={styles.muted}>
                  整轮时限包含路由和排队。成员从启动时计时，最多使用整轮剩余时间。
                </p>
              </div>
              <div className={styles.membersHeader}>
                <h2>成员 Agent</h2>
                {saved.canEdit && (
                  <Button
                    ref={addAgent}
                    icon={<PlusOutlined />}
                    disabled={saving || adding}
                    onClick={() => setAdding(true)}
                  >
                    添加 Agent
                  </Button>
                )}
              </div>
              <p className={styles.muted}>
                Super Agent 按成员分工分配任务。普通 Agent
                保存后，下一轮使用最新配置。
              </p>
              {draft.members.length ? (
                <ul className={styles.members}>
                  {draft.members.map(member => (
                    <li key={member.agentId}>
                      <div className={styles.memberIdentity}>
                        <strong>{member.name}</strong>
                        {saved.canEdit && (
                          <Button
                            type="text"
                            size="small"
                            disabled={saving}
                            onClick={() =>
                              update({
                                members: draft.members.filter(
                                  item => item.agentId !== member.agentId
                                ),
                              })
                            }
                            aria-label={'移除 ' + member.name}
                          >
                            移除
                          </Button>
                        )}
                      </div>
                      {member.description && (
                        <p className={styles.muted}>{member.description}</p>
                      )}
                      {!member.available && (
                        <p role="status">
                          {member.unavailableReason || '成员不可用'}
                        </p>
                      )}
                      <label className={styles.field}>
                        负责的任务
                        <Input.TextArea
                          value={member.responsibility}
                          placeholder="例如，查找报销政策和对应条款"
                          aria-label={member.name + ' 负责的任务'}
                          disabled={!saved.canEdit || saving}
                          maxLength={500}
                          autoSize={{ minRows: 2, maxRows: 5 }}
                          onChange={event => {
                            const responsibility = event.target.value;
                            update({
                              members: draft.members.map(item =>
                                item.agentId === member.agentId
                                  ? { ...item, responsibility }
                                  : item
                              ),
                            });
                          }}
                        />
                      </label>
                      <TimeoutField
                        label="成员执行时限"
                        accessibleLabel={member.name + ' 执行时限'}
                        value={member.timeoutSeconds}
                        defaultValue={saved.timeoutDefaults.memberSeconds}
                        disabled={!saved.canEdit || saving}
                        onChange={timeoutSeconds =>
                          update({
                            members: draft.members.map(item =>
                              item.agentId === member.agentId
                                ? { ...item, timeoutSeconds }
                                : item
                            ),
                          })
                        }
                      />
                    </li>
                  ))}
                </ul>
              ) : (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="还没有成员 Agent"
                />
              )}
            </section>
            {saved.canEdit && (
              <div className={styles.debug}>
                {dirty && (
                  <Alert
                    type="info"
                    showIcon
                    message="调试使用上一次保存的配置"
                    action={
                      <Button
                        onClick={() =>
                          void save().then(ok => {
                            if (ok) setView('debug');
                          })
                        }
                        loading={saving}
                      >
                        保存并调试
                      </Button>
                    }
                  />
                )}
                <SuperConversation
                  id={id}
                  kind="debug"
                  ready={saved.ready}
                  disabledReason={readiness(saved)}
                />
              </div>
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
        </>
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

export default function SuperAgentWorkspace() {
  const { id, mode } = useParams();
  const { spaceId, enterpriseId } = useSpaceStore();
  const agentId = Number(id);
  if (!Number.isSafeInteger(agentId) || agentId <= 0)
    return <Alert type="error" message="Super Agent 不存在" />;
  return (
    <Workspace
      key={[enterpriseId, spaceId, agentId, mode].join('/')}
      id={agentId}
      chat={mode === 'chat'}
    />
  );
}
