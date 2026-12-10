import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Empty, Input, Modal, Pagination, Spin } from 'antd';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { Link, useNavigate } from 'react-router-dom';
import SuperAgentIcon from '@/components/super-agent-icon';
import useSpaceStore from '@/store/space-store';
import {
  createSuperAgent,
  deleteSuperAgent,
  listSuperAgents,
  type SuperAgent,
} from '@/services/super-agents';
import { errorText } from '@/pages/agents/errors';
import styles from '@/pages/agents/catalog.module.scss';
import workspace from './workspace.module.scss';

const pageSize = 20;
const base = '/space/super-agents';

function Catalog() {
  const navigate = useNavigate();
  const mounted = useRef(true);
  const pending = useRef(false);
  const [rows, setRows] = useState<SuperAgent[]>([]);
  const [total, setTotal] = useState(0);
  const [canCreate, setCanCreate] = useState(false);
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [input, setInput] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<SuperAgent | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [nameError, setNameError] = useState('');

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    listSuperAgents(search, page, pageSize)
      .then(result => {
        if (!active) return;
        const lastPage = Math.max(1, Math.ceil(result.total / pageSize));
        if (page > lastPage) {
          setPage(lastPage);
          return;
        }
        setRows(result.records);
        setTotal(result.total);
        setCanCreate(result.canCreate);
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
  }, [page, refresh, search]);

  const reload = () => setRefresh(value => value + 1);
  const find = (value: string) => {
    setPage(1);
    setSearch(value.trim());
  };
  const action = async (apply: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setActionError('');
    try {
      await apply();
    } catch (reason) {
      if (mounted.current) setActionError(errorText(reason));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const openCreate = () => {
    setName('');
    setDescription('');
    setNameError('');
    setActionError('');
    setCreating(true);
  };
  const create = () => {
    if (!name.trim()) {
      setNameError('请输入 Super Agent 名称');
      return;
    }
    void action(async () => {
      const created = await createSuperAgent(name.trim(), description.trim());
      if (mounted.current) navigate(base + '/' + created.id + '/config');
    });
  };
  const remove = () => {
    if (!deleting) return;
    const target = deleting.id;
    void action(async () => {
      await deleteSuperAgent(target);
      if (!mounted.current) return;
      setDeleting(null);
      reload();
    });
  };

  return (
    <main className={`${styles.page} ${workspace.superScope}`}>
      <div className={styles.content}>
        <header className={styles.header}>
          <div className={styles.heading}>
            <h1>Super Agent</h1>
          </div>
          {canCreate && (
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              创建 Super Agent
            </Button>
          )}
        </header>
        <nav className={styles.tabs} aria-label="应用类型">
          <Link to="/space/agent">Agent</Link>
          <Link to="/space/workflows">工作流</Link>
          <Link to={base} aria-current="page" className={styles.activeTab}>
            Super Agent
          </Link>
        </nav>
        <div className={styles.toolbar}>
          <div className={styles.actions}>
            <Input.Search
              className={styles.search}
              aria-label="搜索 Super Agent"
              placeholder="搜索 Super Agent 名称"
              allowClear
              value={input}
              onChange={event => {
                const value = event.target.value;
                setInput(value);
                if (!value) find('');
              }}
              onSearch={find}
            />
            <Button
              icon={<ReloadOutlined />}
              disabled={loading}
              aria-label="刷新 Super Agent"
              title="刷新 Super Agent"
              onClick={reload}
            />
          </div>
          {!loading && !error && (
            <span className={styles.count}>{total} 个 Super Agent</span>
          )}
        </div>
        {loading ? (
          <div className={styles.state}>
            <Spin aria-label="正在读取 Super Agent" />
          </div>
        ) : error ? (
          <Alert
            className={styles.notice}
            type="error"
            showIcon
            message="无法读取 Super Agent"
            description={error}
            action={<Button onClick={reload}>重试</Button>}
          />
        ) : rows.length ? (
          <div className={styles.grid}>
            {rows.map(row => {
              const config = base + '/' + row.id + '/config';
              const chat = base + '/' + row.id + '/chat';
              const unavailable = row.members.filter(
                member => !member.available
              ).length;
              return (
                <article className={styles.card} key={row.id}>
                  <header
                    className={`${styles.cardTop} ${workspace.catalogCardTop}`}
                  >
                    <SuperAgentIcon size="md" variant="badge" />
                    <div className={styles.details}>
                      <h2>
                        <Link
                          className={styles.cardLink}
                          to={row.ready ? chat : config}
                        >
                          {row.name}
                        </Link>
                      </h2>
                      <span className={styles.tag}>
                        {row.members.length} 个成员 Agent
                      </span>
                    </div>
                  </header>
                  {row.description?.trim() && (
                    <p className={styles.description} title={row.description}>
                      {row.description}
                    </p>
                  )}
                  <div className={styles.resources}>
                    <span
                      className={`${workspace.statusChip} ${
                        row.ready
                          ? workspace.statusReady
                          : workspace.statusDraft
                      }`}
                    >
                      <span
                        className={workspace.statusDot}
                        aria-hidden="true"
                      />
                      {row.ready ? '可对话' : '待配置'}
                    </span>
                    {unavailable > 0 && (
                      <span
                        className={`${workspace.statusChip} ${workspace.statusWarn}`}
                      >
                        {unavailable} 个成员不可用
                      </span>
                    )}
                  </div>
                  <footer className={styles.footer}>
                    <div className={styles.cardActions}>
                      <Link to={config}>配置</Link>
                      {row.ready && <Link to={chat}>对话</Link>}
                      {row.canDelete && (
                        <Button
                          type="text"
                          danger
                          onClick={() => {
                            setActionError('');
                            setDeleting(row);
                          }}
                        >
                          删除
                        </Button>
                      )}
                    </div>
                  </footer>
                </article>
              );
            })}
          </div>
        ) : (
          <div className={styles.state}>
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                search ? '未找到匹配的 Super Agent' : '还没有 Super Agent'
              }
            >
              {search ? (
                <Button
                  onClick={() => {
                    setInput('');
                    find('');
                  }}
                >
                  清空搜索
                </Button>
              ) : (
                canCreate && (
                  <Button type="primary" onClick={openCreate}>
                    创建 Super Agent
                  </Button>
                )
              )}
            </Empty>
          </div>
        )}
        {!loading && !error && total > pageSize && (
          <Pagination
            className={styles.pagination}
            current={page}
            total={total}
            pageSize={pageSize}
            onChange={setPage}
            showSizeChanger={false}
          />
        )}
      </div>
      <Modal
        title="创建 Super Agent"
        rootClassName={workspace.superModal}
        open={creating}
        okText="创建"
        cancelText="取消"
        confirmLoading={busy}
        onOk={create}
        onCancel={() => !busy && setCreating(false)}
      >
        {actionError && <Alert type="error" showIcon message={actionError} />}
        <div className={styles.form}>
          <label>
            名称
            <Input
              autoFocus
              value={name}
              maxLength={48}
              required
              status={nameError ? 'error' : undefined}
              aria-invalid={!!nameError}
              aria-describedby={
                nameError ? 'super-agent-create-name-error' : undefined
              }
              onChange={event => {
                setName(event.target.value);
                setNameError('');
              }}
              onPressEnter={event => {
                if (!event.nativeEvent.isComposing) create();
              }}
            />
            {nameError && (
              <span id="super-agent-create-name-error" role="alert">
                {nameError}
              </span>
            )}
          </label>
          <label>
            用途描述（选填）
            <Input.TextArea
              value={description}
              maxLength={255}
              onChange={event => setDescription(event.target.value)}
              rows={3}
            />
          </label>
        </div>
      </Modal>
      <Modal
        title="删除 Super Agent"
        open={!!deleting}
        okText="删除"
        okButtonProps={{ danger: true }}
        cancelText="取消"
        confirmLoading={busy}
        onCancel={() => !busy && setDeleting(null)}
        onOk={remove}
      >
        <p>删除「{deleting?.name}」后，将无法继续配置或发起对话。</p>
        {actionError && <Alert type="error" showIcon message={actionError} />}
      </Modal>
    </main>
  );
}

export default function SuperAgentCatalog() {
  const { spaceId, enterpriseId } = useSpaceStore();
  return <Catalog key={enterpriseId + '/' + spaceId} />;
}
