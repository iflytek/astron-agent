import { useEffect, useRef, useState, type ReactNode } from 'react';
import copy from 'copy-to-clipboard';
import {
  Alert,
  Button,
  Drawer,
  Input,
  Modal,
  Segmented,
  Select,
  Spin,
  Tag,
  message,
} from 'antd';
import { useSearchParams } from 'react-router-dom';
import type { Member } from '@/services/super-agents';
import {
  ApiOutlined,
  ArrowRightOutlined,
  CheckCircleFilled,
  CopyOutlined,
  DeploymentUnitOutlined,
  LinkOutlined,
  ReloadOutlined,
  SearchOutlined,
  ShopOutlined,
  WechatOutlined,
} from '@ant-design/icons';
import agentAvatar from '@/assets/imgs/avatars/agent-chat-avatar.svg';
import workflowAvatar from '@/assets/imgs/avatars/agent-workflow-avatar.svg';
import http from '@/utils/http';
import useSpaceStore from '@/store/space-store';
import WechatBinding from '@/components/channels/wechat-binding';
import { ApiApplications } from '@/components/publishing/api-applications';
import {
  ApiCallDialog,
  type ApiCallTarget,
} from '@/components/publishing/api-call-guide';
import ApprovalList from '@/pages/release-management/approval-list';
import Analytics from './analytics';
import { errorText } from '@/pages/agents/errors';
import styles from './index.module.scss';

interface Publication {
  id: number;
  channel: string;
  targetId: string;
  hasFrozenDependencies?: boolean;
  memberStatus?: Member[];
}
interface Bot {
  botId: number | null;
  botName: string;
  botDesc: string;
  resourceKind: 'agent' | 'workflow' | 'super-agent';
  resourceId: string;
  workflowId?: number;
  currentVersionId?: number | null;
  avatar?: string;
  publications: Publication[];
  pendingApprovals: { id: number; publish_type: string; target_id: string }[];
  legacyPublicationNeedsReview?: boolean;
  members?: Member[];
  revision?: number;
}
interface Preparation {
  requiresApproval: boolean;
}
const channelName = (channel: string): string =>
  ({ MARKET: '市场', API: 'API', INTERNAL: '内部调用', WECHAT: '微信' })[
    channel
  ] || channel;
const channelMeta = (
  channel: string
): { label: string; desc: string; icon: ReactNode } => {
  if (channel === 'API') {
    return {
      label: 'API',
      desc: '通过接口与应用密钥集成调用',
      icon: <ApiOutlined />,
    };
  }
  if (channel === 'WECHAT') {
    return {
      label: '微信公众号',
      desc: '绑定公众号自动回复消息',
      icon: <WechatOutlined />,
    };
  }
  if (channel === 'INTERNAL') {
    return {
      label: '内部调用',
      desc: '供空间内成员与应用协同调用',
      icon: <DeploymentUnitOutlined />,
    };
  }
  return {
    label: '市场',
    desc: '发布至空间或公开应用市场',
    icon: <ShopOutlined />,
  };
};
const resourceNames: Record<Bot['resourceKind'], string> = {
  agent: 'Agent',
  workflow: '工作流',
  'super-agent': 'Super Agent',
};
const resourceKey = (bot: Bot): string =>
  `${bot.resourceKind}:${bot.resourceId}`;

function ReleaseDetails({
  initial,
  initialChannel,
  onChanged,
}: {
  initial: Bot;
  initialChannel?: string;
  onChanged: () => void;
}) {
  const [bot, setBot] = useState(initial);
  const [preparation, setPreparation] = useState<Preparation | null>(null);
  const [channel, setChannel] = useState(initialChannel || 'MARKET');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [detailTab, setDetailTab] = useState<'channels' | 'analytics'>(
    'channels'
  );
  const [shareKey, setShareKey] = useState('');
  const [calling, setCalling] = useState<ApiCallTarget | null>(null);
  const [publishInApiDialog, setPublishInApiDialog] = useState(false);
  const mounted = useRef(false);
  const submitting = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError('');
    const load = async () => {
      const identity =
        initial.botId === null
          ? await http.post<unknown, Bot>('/publish/workflows/bind', {
              workflowId: initial.resourceId,
            })
          : initial;
      if (!active) return;
      const [current, data] = await Promise.all([
        http.get<unknown, Bot>(`/publish/bots/${identity.botId}`),
        http.get<unknown, Preparation>(
          `/publish/bots/${identity.botId}/prepare`,
          { params: { type: 'API' } }
        ),
      ]);
      if (active) {
        setBot(current);
        setPreparation(data);
      }
    };
    void load()
      .catch(reason => {
        if (active) setLoadError(errorText(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [initial, revision]);
  const act = async (operation: () => Promise<void>) => {
    if (submitting.current || !mounted.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await operation();
      if (mounted.current) {
        setRevision(value => value + 1);
        onChanged();
      }
    } catch (reason) {
      if (mounted.current) {
        setError(errorText(reason));
        if (bot.resourceKind === 'super-agent') setRevision(value => value + 1);
      }
    } finally {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const confirm = (
    title: string,
    content: ReactNode,
    operation: () => Promise<void>,
    danger = false
  ) => {
    Modal.confirm({
      title,
      content,
      okText: '确认',
      cancelText: '取消',
      okButtonProps: { danger },
      onOk: () => (mounted.current ? act(operation) : undefined),
    });
  };
  const superAgent = bot.resourceKind === 'super-agent';
  const market = bot.publications.some(pub => pub.channel === 'MARKET');
  const pending = bot.pendingApprovals.some(
    row => row.publish_type === channel && !row.target_id
  );
  const canPublish = !busy && !loading && !loadError && !!preparation;
  const hasApi = bot.publications.some(pub => pub.channel === 'API');
  const channelOptions = superAgent
    ? ['MARKET', 'API', 'WECHAT', 'INTERNAL']
    : ['MARKET', 'API', 'WECHAT'];
  const shareUrl =
    shareKey && bot.botId !== null
      ? `${window.location.origin}/published/${bot.botId}?shareKey=${encodeURIComponent(shareKey)}`
      : '';
  const editorHref =
    bot.resourceKind === 'workflow'
      ? `/work_flow/${bot.workflowId}/arrange`
      : superAgent
        ? `/space/super-agents/${bot.botId}/config`
        : `/space/config/${bot.botId}/base`;

  const copyShareUrl = async () => {
    if (!shareUrl) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareUrl);
        message.success('已复制分享链接');
        return;
      }
    } catch {
      // Fall back to copy-to-clipboard for non-HTTPS contexts
    }
    if (copy(shareUrl)) {
      message.success('已复制分享链接');
    } else {
      message.error('复制失败，请手动复制');
    }
  };

  return (
    <div className={styles.detail}>
      <div className={styles.objectSummaryCard}>
        <div className={styles.objectSummaryMeta}>
          <div className={styles.objectSummaryBadges}>
            <span className={styles.kindPill}>
              {resourceNames[bot.resourceKind]}
            </span>
            <span
              className={
                bot.currentVersionId == null
                  ? styles.versionPillMuted
                  : styles.versionPillLive
              }
            >
              {bot.currentVersionId == null
                ? '尚未生效'
                : `当前版本 #${bot.currentVersionId}`}
            </span>
          </div>
          <p className={styles.objectSummaryDesc}>
            {bot.botDesc ||
              '暂无描述，发布后会从编辑器已保存配置生成版本快照。'}
          </p>
        </div>
        <Button className={styles.editorLinkBtn} href={editorHref}>
          前往编辑器 <ArrowRightOutlined />
        </Button>
      </div>

      <div className={styles.detailTabBar}>
        <Segmented
          value={detailTab}
          onChange={value => setDetailTab(value as 'channels' | 'analytics')}
          options={[
            { label: '发布渠道', value: 'channels' },
            {
              label: '使用分析',
              value: 'analytics',
              disabled: bot.botId === null,
            },
          ]}
        />
      </div>

      {error && <Alert showIcon type="error" message={error} />}
      {notice && <Alert showIcon type="success" message={notice} />}
      {loadError && (
        <Alert
          showIcon
          type="error"
          message="无法读取发布配置"
          description={loadError}
          action={
            <Button onClick={() => setRevision(value => value + 1)}>
              重试
            </Button>
          }
        />
      )}

      {detailTab === 'analytics' && bot.botId !== null ? (
        <Analytics botId={bot.botId} />
      ) : (
        <div className={styles.detailSections}>
          {bot.legacyPublicationNeedsReview && (
            <Alert
              type="warning"
              showIcon
              message="历史发布缺少可验证快照，请检查配置后重新发布。"
            />
          )}
          {bot.publications.some(
            pub => pub.hasFrozenDependencies === false
          ) && (
            <Alert
              type="warning"
              showIcon
              message="部分旧发布未冻结执行依赖"
              description="请检查历史发布的依赖并重新发布。新调用从当前版本解析依赖。"
            />
          )}

          <section className={styles.detailSection}>
            <div className={styles.sectionHeader}>
              <h2>发布新版本</h2>
              <p className={styles.hint}>
                从编辑器已保存配置创建新版本，生效后所有已启用渠道同步更新。
              </p>
            </div>
            {superAgent && !!bot.members?.length && (
              <ul className={styles.releaseMembers} aria-label="已保存的成员">
                {bot.members.map(member => (
                  <li key={member.agentId}>
                    <strong>{member.name}</strong>
                    <span>{member.responsibility || '待填写分工'}</span>
                    {!member.available && (
                      <span className={styles.memberWarn}>
                        {member.unavailableReason || '成员不可用'}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {loading && (
              <div role="status" className={styles.inlineLoading}>
                <Spin size="small" /> 正在读取发布配置…
              </div>
            )}
            <fieldset disabled={!canPublish} className={styles.publishForm}>
              <div
                className={styles.channelCardGrid}
                role="radiogroup"
                aria-label="发布渠道"
              >
                {channelOptions.map(item => {
                  const meta = channelMeta(item);
                  const active = channel === item;
                  return (
                    <button
                      key={item}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={!canPublish}
                      className={`${styles.channelChoiceCard} ${
                        active ? styles.channelChoiceCardActive : ''
                      }`}
                      onClick={() => setChannel(item)}
                    >
                      <div className={styles.channelChoiceTop}>
                        <span className={styles.channelChoiceIcon}>
                          {meta.icon}
                        </span>
                        {active && (
                          <CheckCircleFilled
                            className={styles.channelChoiceCheck}
                          />
                        )}
                      </div>
                      <strong className={styles.channelChoiceTitle}>
                        {meta.label}
                      </strong>
                      <span className={styles.channelChoiceDesc}>
                        {meta.desc}
                      </span>
                    </button>
                  );
                })}
              </div>
              {preparation?.requiresApproval && (
                <p className={styles.hint}>
                  {channel === 'WECHAT'
                    ? '请由空间管理员完成公众号授权。'
                    : '发布需由空间管理员审批，通过后新版本才会生效。'}
                </p>
              )}
              <div className={styles.formFooter}>
                {channel === 'WECHAT' && bot.botId !== null ? (
                  <WechatBinding
                    key={bot.botId}
                    botId={bot.botId}
                    expectedRevision={superAgent ? bot.revision : undefined}
                    disabled={!canPublish || preparation?.requiresApproval}
                    onChanged={() => {
                      if (!mounted.current) return;
                      setRevision(value => value + 1);
                      onChanged();
                    }}
                  />
                ) : channel === 'API' && bot.botId !== null ? (
                  <Button
                    type="primary"
                    disabled={!canPublish}
                    onClick={() => {
                      if (bot.botId === null) return;
                      setPublishInApiDialog(true);
                      setCalling({ botId: bot.botId });
                    }}
                  >
                    {hasApi ? '管理 API' : '发布为 API'}
                  </Button>
                ) : (
                  <Button
                    type="primary"
                    loading={busy}
                    disabled={!canPublish || pending}
                    onClick={() =>
                      confirm(
                        preparation?.requiresApproval
                          ? '提交发布审批？'
                          : `发布到${channelName(channel)}？`,
                        <>
                          <p>
                            资源为“{bot.botName}”。所有已启用渠道将使用新版本。
                          </p>
                        </>,
                        async () => {
                          const result = await http.post<
                            unknown,
                            { approvalRequired?: boolean }
                          >(`/publish/bots/${bot.botId}`, {
                            publishType: channel,
                            publishData: {
                              expectedRevision: superAgent
                                ? bot.revision
                                : undefined,
                            },
                          });
                          if (mounted.current) {
                            setNotice(
                              result.approvalRequired
                                ? '已提交审批，当前版本保持不变。'
                                : '发布成功，已启用的渠道将使用新版本。'
                            );
                          }
                        }
                      )
                    }
                  >
                    {pending
                      ? '正在审批'
                      : preparation?.requiresApproval
                        ? '提交审批'
                        : '发布新版本'}
                  </Button>
                )}
              </div>
            </fieldset>
          </section>

          <section className={styles.detailSection}>
            <div className={styles.panelHeading}>
              <h2>已发布渠道</h2>
              {market && (
                <Button size="small" href={`/published/${bot.botId}`}>
                  打开市场版本
                </Button>
              )}
            </div>
            {!bot.publications.length ? (
              <div className={styles.channelEmptyCard}>
                尚未发布。选择上方渠道，发布第一个版本。
              </div>
            ) : (
              <ul className={styles.channelList}>
                {bot.publications.map(pub => {
                  const meta = channelMeta(pub.channel);
                  return (
                    <li key={pub.id} className={styles.channelRowCard}>
                      <div className={styles.channelRowInfo}>
                        <span className={styles.channelRowIcon}>
                          {meta.icon}
                        </span>
                        <div className={styles.channelRowText}>
                          <div className={styles.channelRowTitleLine}>
                            <strong>{channelName(pub.channel)}</strong>
                            <span className={styles.channelLivePill}>
                              已上线
                            </span>
                          </div>
                          {pub.channel === 'WECHAT' && pub.targetId && (
                            <small>{pub.targetId}</small>
                          )}
                          {!!pub.memberStatus?.some(
                            member => !member.available
                          ) && (
                            <ul
                              className={styles.releaseMembers}
                              aria-label="渠道不可用成员"
                            >
                              {pub.memberStatus
                                .filter(member => !member.available)
                                .map(member => (
                                  <li key={member.agentId}>
                                    <strong>{member.name}</strong>
                                    <span className={styles.memberWarn}>
                                      {member.unavailableReason || '成员不可用'}
                                    </span>
                                  </li>
                                ))}
                            </ul>
                          )}
                        </div>
                      </div>
                      <div className={styles.channelRowActions}>
                        {pub.channel === 'API' && bot.botId !== null && (
                          <Button
                            size="small"
                            onClick={() => {
                              if (bot.botId !== null) {
                                setPublishInApiDialog(false);
                                setCalling({ botId: bot.botId });
                              }
                            }}
                          >
                            API 调用方式
                          </Button>
                        )}
                        {pub.channel === 'WECHAT' ? (
                          <Button
                            size="small"
                            onClick={() => setChannel('WECHAT')}
                          >
                            管理微信渠道
                          </Button>
                        ) : (
                          <Button
                            size="small"
                            danger
                            disabled={busy || preparation?.requiresApproval}
                            onClick={() =>
                              confirm(
                                `下架${channelName(pub.channel)}渠道？`,
                                `“${bot.botName}”的此渠道将停止接收新调用。`,
                                async () => {
                                  await http.post(
                                    `/publish/bots/${bot.botId}`,
                                    {
                                      publishType: pub.channel,
                                      action: 'OFFLINE',
                                    }
                                  );
                                  if (mounted.current) {
                                    setNotice('已下架此渠道。');
                                    if (pub.channel === 'MARKET')
                                      setShareKey('');
                                  }
                                },
                                true
                              )
                            }
                          >
                            下架
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {!!bot.pendingApprovals.length && (
              <p className={styles.hint}>
                有 {bot.pendingApprovals.length}{' '}
                项待审批申请，请在“发布审批”中查看或撤回。
              </p>
            )}
          </section>

          {hasApi && bot.botId !== null && (
            <section className={styles.detailSection}>
              <div className={styles.sectionHeader}>
                <h2>API 应用授权</h2>
              </div>
              <ApiApplications key={bot.botId} botId={bot.botId} />
            </section>
          )}

          {market && (
            <section className={styles.detailSection}>
              <div className={styles.panelHeading}>
                <h2>分享链接</h2>
                <Button
                  size="small"
                  icon={<LinkOutlined />}
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      const result = await http.post<
                        unknown,
                        { shareAgentKey: string }
                      >('/share/get-share-key', {
                        relateId: bot.botId,
                        relateType: 0,
                      });
                      if (mounted.current) setShareKey(result.shareAgentKey);
                    })
                  }
                >
                  {shareKey ? '刷新分享链接' : '获取分享链接'}
                </Button>
              </div>
              {shareKey ? (
                <div className={styles.shareCard}>
                  <Input
                    aria-label="分享链接"
                    readOnly
                    value={shareUrl}
                    className={styles.shareInput}
                  />
                  <Button
                    icon={<CopyOutlined />}
                    onClick={() => void copyShareUrl()}
                  >
                    复制
                  </Button>
                  <Button
                    danger
                    disabled={busy}
                    onClick={() =>
                      confirm(
                        '撤销分享链接？',
                        '撤销后，此链接将无法继续访问。',
                        async () => {
                          await http.post('/share/revoke', {
                            shareAgentKey: shareKey,
                          });
                          if (mounted.current) {
                            setShareKey('');
                            setNotice('分享链接已撤销。');
                          }
                        },
                        true
                      )
                    }
                  >
                    撤销
                  </Button>
                </div>
              ) : (
                <p className={styles.hint}>
                  点击右上角按钮生成可访问市场版本的专属分享链接。
                </p>
              )}
            </section>
          )}
        </div>
      )}

      {calling && (
        <ApiCallDialog
          target={calling}
          requiresApproval={preparation?.requiresApproval}
          publishDisabled={pending || loading || !!loadError}
          disabledReason={pending ? '已有 API 发布申请正在审批。' : undefined}
          onPublish={
            publishInApiDialog
              ? async initialAppId => {
                  const result = await http
                    .post<unknown, { approvalRequired?: boolean }>(
                      `/publish/bots/${calling.botId}`,
                      {
                        publishType: 'API',
                        publishData: {
                          initialAppId,
                          expectedRevision: superAgent
                            ? bot.revision
                            : undefined,
                        },
                      }
                    )
                    .catch(reason => {
                      if (superAgent && mounted.current) {
                        setLoading(true);
                        setRevision(value => value + 1);
                      }
                      throw reason;
                    });
                  if (!mounted.current) return false;
                  setRevision(value => value + 1);
                  onChanged();
                  setNotice(
                    result.approvalRequired
                      ? '已提交审批，当前版本继续提供服务。'
                      : 'API 已发布。'
                  );
                  if (result.approvalRequired) setCalling(null);
                  return true;
                }
              : undefined
          }
          onClose={() => setCalling(null)}
        />
      )}
    </div>
  );
}

function PublishingCatalog() {
  const { spaceId, enterpriseId, spaceType } = useSpaceStore();
  const [bots, setBots] = useState<Bot[]>([]);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('all');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [revision, setRevision] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState('releases');
  const [selected, setSelected] = useState<Bot | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const launchId = searchParams.get('bot') || searchParams.get('superAgent');
  const launchChannel = searchParams.get('channel');
  const initialChannel =
    launchChannel === 'API' || launchChannel === 'WECHAT'
      ? launchChannel
      : undefined;
  const [launchError, setLaunchError] = useState('');
  const scopeKey = `${spaceId}:${enterpriseId}`;
  useEffect(() => {
    setSelected(null);
    setPage(1);
    setSearch('');
    setQuery('');
  }, [spaceId, enterpriseId]);
  useEffect(() => {
    if (!launchId || !/^\d+$/.test(launchId)) return;
    let active = true;
    setLaunchError('');
    void http
      .get<unknown, Bot>('/publish/bots/' + launchId)
      .then(bot => {
        if (active) {
          setTab('releases');
          setSelected(bot);
        }
      })
      .catch(reason => {
        if (active) setLaunchError(errorText(reason));
      });
    return () => {
      active = false;
    };
  }, [launchId]);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(search.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError('');
    void http
      .get<unknown, { records: Bot[]; total: number }>('/publish/bots', {
        params: {
          page,
          size: 20,
          search: query,
          resourceKind: kind,
          includeWorkflows: true,
        },
      })
      .then(data => {
        if (active) {
          setBots(data.records);
          setTotal(data.total);
          if (page > 1 && !data.records.length) setPage(value => value - 1);
        }
      })
      .catch(reason => {
        if (active) {
          setBots([]);
          setLoadError(errorText(reason));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [spaceId, enterpriseId, page, query, kind, revision]);

  return (
    <main className={styles.page}>
      <div className={styles.pageInner}>
        <header className={styles.header}>
          <div>
            <h1>发布管理</h1>
            <p>管理 Agent、工作流和 Super Agent 的发布渠道。</p>
          </div>
        </header>
        <nav className={styles.tabs} aria-label="发布管理">
          <button
            type="button"
            aria-current={tab === 'releases' ? 'page' : undefined}
            onClick={() => setTab('releases')}
          >
            发布与分享
          </button>
          <button
            type="button"
            aria-current={tab === 'approvals' ? 'page' : undefined}
            onClick={() => setTab('approvals')}
          >
            发布审批
          </button>
        </nav>
        {tab === 'approvals' ? (
          <div className={styles.catalogSurface}>
            <ApprovalList
              key={scopeKey}
              spaceId={spaceId}
              spaceType={spaceType}
            />
          </div>
        ) : (
          <div className={styles.catalogSurface}>
            <div className={styles.catalogToolbar}>
              <Input
                prefix={<SearchOutlined />}
                aria-label="搜索发布对象"
                placeholder="搜索发布对象"
                value={search}
                allowClear
                onChange={event => setSearch(event.target.value)}
              />
              <Select
                aria-label="资源类型"
                value={kind}
                onChange={value => {
                  setKind(value);
                  setPage(1);
                }}
                options={[
                  { value: 'all', label: '全部类型' },
                  { value: 'agent', label: 'Agent' },
                  { value: 'workflow', label: '工作流' },
                  { value: 'super-agent', label: 'Super Agent' },
                ]}
              />
              <span className={styles.resultCount}>
                {loading ? '正在读取…' : `共 ${total} 个对象`}
              </span>
              <Button
                icon={<ReloadOutlined />}
                aria-label="刷新发布列表"
                onClick={() => setRevision(value => value + 1)}
              />
            </div>
            {loadError ? (
              <Alert
                showIcon
                type="error"
                message="无法读取发布列表"
                description={loadError}
                action={
                  <Button onClick={() => setRevision(value => value + 1)}>
                    重试
                  </Button>
                }
              />
            ) : loading ? (
              <div role="status" className={styles.empty}>
                <Spin />
                <p>正在读取发布列表…</p>
              </div>
            ) : !bots.length ? (
              <section className={styles.empty}>
                <h2>
                  {query || kind !== 'all'
                    ? '没有匹配的发布对象'
                    : '从第一个发布版本开始'}
                </h2>
                <p>
                  {query || kind !== 'all'
                    ? '换个关键词，或查看全部类型。'
                    : '创建并保存 Agent 或工作流后，即可在这里管理渠道与版本。'}
                </p>
                {query || kind !== 'all' ? (
                  <Button
                    onClick={() => {
                      setSearch('');
                      setQuery('');
                      setKind('all');
                      setPage(1);
                    }}
                  >
                    清除筛选
                  </Button>
                ) : (
                  <div className={styles.emptyActions}>
                    <Button href="/space/agent">前往 Agent</Button>
                    <Button href="/space/workflows">前往工作流</Button>
                  </div>
                )}
              </section>
            ) : (
              <>
                <div className={styles.releaseTable}>
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">发布对象</th>
                        <th scope="col">类型</th>
                        <th scope="col">当前版本与渠道</th>
                        <th scope="col">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {bots.map(bot => (
                        <tr key={resourceKey(bot)}>
                          <td>
                            <div className={styles.objectCell}>
                              <img
                                className={styles.objectAvatar}
                                src={
                                  bot.avatar ||
                                  (bot.resourceKind === 'workflow'
                                    ? workflowAvatar
                                    : agentAvatar)
                                }
                                alt=""
                                onError={event => {
                                  const fallback =
                                    bot.resourceKind === 'workflow'
                                      ? workflowAvatar
                                      : agentAvatar;
                                  if (
                                    event.currentTarget.getAttribute('src') !==
                                    fallback
                                  ) {
                                    event.currentTarget.src = fallback;
                                  }
                                }}
                              />
                              <div className={styles.objectCellBody}>
                                <button
                                  type="button"
                                  className={styles.objectLink}
                                  onClick={() => setSelected(bot)}
                                >
                                  <span>{bot.botName || '未命名'}</span>
                                </button>
                                <p className={styles.description}>
                                  {bot.botDesc || '暂无描述'}
                                </p>
                              </div>
                            </div>
                          </td>
                          <td>
                            <span className={styles.kindPill}>
                              {resourceNames[bot.resourceKind]}
                            </span>
                          </td>
                          <td>
                            <div className={styles.channelSummary}>
                              <span
                                className={
                                  bot.currentVersionId == null
                                    ? styles.versionMuted
                                    : styles.versionLive
                                }
                              >
                                {bot.currentVersionId == null
                                  ? '未发布'
                                  : `#${bot.currentVersionId}`}
                              </span>
                              {bot.publications.length ? (
                                [
                                  ...new Set(
                                    bot.publications.map(pub => pub.channel)
                                  ),
                                ].map(channel => (
                                  <Tag key={channel} bordered={false}>
                                    {channelName(channel)}
                                  </Tag>
                                ))
                              ) : (
                                <span className={styles.hint}>
                                  无已上线渠道
                                </span>
                              )}
                              {!!bot.pendingApprovals.length && (
                                <Tag color="gold" bordered={false}>
                                  待审批 {bot.pendingApprovals.length}
                                </Tag>
                              )}
                              {bot.legacyPublicationNeedsReview && (
                                <Tag color="orange" bordered={false}>
                                  历史发布需检查
                                </Tag>
                              )}
                            </div>
                          </td>
                          <td>
                            <Button onClick={() => setSelected(bot)}>
                              管理发布
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {total > 20 && (
                  <div className={styles.pagination}>
                    <span>共 {total} 个对象</span>
                    <Button
                      size="small"
                      disabled={page === 1}
                      onClick={() => setPage(value => value - 1)}
                    >
                      上一页
                    </Button>
                    <span>第 {page} 页</span>
                    <Button
                      size="small"
                      disabled={page * 20 >= total}
                      onClick={() => setPage(value => value + 1)}
                    >
                      下一页
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        )}
        {launchError && (
          <Alert
            type="error"
            showIcon
            message="无法打开发布详情"
            description={launchError}
          />
        )}
      </div>

      <Drawer
        title={
          <div className={styles.drawerTitleWrap}>
            <span>{selected?.botName || '发布详情'}</span>
            <span className={styles.drawerTitleSub}>管理发布</span>
          </div>
        }
        open={!!selected}
        onClose={() => {
          setSelected(null);
          if (launchId) {
            setSearchParams(
              previous => {
                const next = new URLSearchParams(previous);
                next.delete('superAgent');
                next.delete('bot');
                next.delete('channel');
                return next;
              },
              { replace: true }
            );
          }
        }}
        width="min(660px, 100vw)"
        destroyOnClose
        rootClassName={styles.releaseDrawer}
      >
        {selected && (
          <ReleaseDetails
            key={`${scopeKey}:${resourceKey(selected)}:${initialChannel || 'MARKET'}`}
            initial={selected}
            initialChannel={initialChannel}
            onChanged={() => setRevision(value => value + 1)}
          />
        )}
      </Drawer>
    </main>
  );
}

export default function Publishing() {
  const { spaceId, enterpriseId } = useSpaceStore();
  return <PublishingCatalog key={`${spaceId}:${enterpriseId}`} />;
}
