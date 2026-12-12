import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  Alert,
  Button,
  Descriptions,
  Modal,
  Popconfirm,
  Select,
  Skeleton,
  Space,
  Typography,
} from 'antd';
import {
  listApiApplications,
  publishedApiInfo,
  updateApiApplication,
  type ApiApplicationAccess,
  type PublishedApiInfo,
} from '@/services/published-api';
import { errorText } from '@/pages/agents/errors';
import CreateApplication from '@/pages/bot-api/components/create-application';
import Credential from '@/pages/bot-api/components/credential';
import styles from './api-call-guide.module.scss';

const shellQuote = (value: string): string =>
  "'" + value.replace(/'/g, "'\\''") + "'";

function ApiCallGuide({ info }: { info: PublishedApiInfo }): ReactElement {
  const command = [
    'curl --no-buffer --request POST ' + shellQuote(info.serviceUrl),
    "  -H 'Authorization: Bearer <API_KEY>:<API_SECRET>'",
    "  -H 'Content-Type: application/json'",
    '  --data-raw ' + shellQuote(JSON.stringify(info.requestExample, null, 2)),
  ].join(' \\\n');
  const workflow = info.resourceKind === 'workflow';
  const authorization =
    info.appKey && info.appSecret
      ? `Bearer ${info.appKey}:${info.appSecret}`
      : '';

  return (
    <section className={styles.guide} aria-label="API 调用方式">
      <Descriptions column={1} size="small">
        <Descriptions.Item label="当前版本">
          #{info.versionId}
        </Descriptions.Item>
        <Descriptions.Item label="请求地址">
          <Typography.Text copyable>{info.serviceUrl}</Typography.Text>
        </Descriptions.Item>
        {authorization && (
          <>
            <Descriptions.Item label="API Key">
              <Credential value={info.appKey || ''} />
            </Descriptions.Item>
            <Descriptions.Item label="API Secret">
              <Credential value={info.appSecret || ''} />
            </Descriptions.Item>
            <Descriptions.Item label="Authorization">
              <Typography.Text
                copyable={{
                  text: authorization,
                  tooltips: ['复制 Authorization 值', '已复制'],
                }}
              >
                Bearer &lt;API_KEY&gt;:&lt;API_SECRET&gt;
              </Typography.Text>
            </Descriptions.Item>
          </>
        )}
      </Descriptions>
      {authorization && <p>复制鉴权值或带凭据的 cURL，在服务端发起调用。</p>}
      <div className={styles.example}>
        <Typography.Text
          copyable={{ text: command, tooltips: ['复制 cURL', '已复制'] }}
        >
          cURL 示例
        </Typography.Text>
        {authorization && (
          <Typography.Text
            className={styles.copyCommand}
            copyable={{
              text: command.replace(
                shellQuote('Authorization: Bearer <API_KEY>:<API_SECRET>'),
                () => shellQuote('Authorization: ' + authorization)
              ),
              tooltips: ['复制带凭据的 cURL', '已复制'],
            }}
          >
            带凭据的 cURL
          </Typography.Text>
        )}
        <pre>
          <code>{command}</code>
        </pre>
      </div>
      {workflow && info.inputs.length > 0 && (
        <div className={styles.parameters}>
          <strong>工作流输入</strong>
          <ul>
            {info.inputs.map(input => (
              <li key={input.name}>
                <code>{input.name}</code>
                <span>
                  {input.type} · {input.required ? '必填' : '选填'}
                </span>
                {input.description && <span>{input.description}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <p>
        <code>stream: true</code> 返回 SSE 事件。设置为 <code>false</code>{' '}
        可等待 JSON 格式的运行结果。
      </p>
      {!workflow && (
        <p>
          每次发送一条用户消息。需要连续对话时，使用同一个 <code>user</code>{' '}
          和自行生成的 <code>sessionId</code>。
        </p>
      )}
      {workflow && (
        <p>
          工作流暂停后，使用同一应用凭据请求{' '}
          <code>POST /workflow/v1/resume</code>， 在正文中提交原运行的{' '}
          <code>runId</code> 和补充的 <code>content</code>。
        </p>
      )}
      <p>
        使用同一应用凭据请求 <code>POST /workflow/v1/stop</code> 并提交{' '}
        <code>runId</code> 可停止运行，以返回的状态或原 SSE 终态确认结果。
      </p>
    </section>
  );
}

export interface ApiCallTarget {
  botId: string | number;
  appId?: string;
}

export function ApiCallDialog({
  target,
  onClose,
  onPublish,
  publishDisabled = false,
  requiresApproval = false,
  disabledReason,
}: {
  target: ApiCallTarget;
  onClose: () => void;
  onPublish?: (appId?: string) => Promise<boolean>;
  publishDisabled?: boolean;
  requiresApproval?: boolean;
  disabledReason?: string;
}): ReactElement {
  const { botId, appId } = target;
  const [access, setAccess] = useState<ApiApplicationAccess | null>(null);
  const [selected, setSelected] = useState(appId || '');
  const [newApp, setNewApp] = useState('');
  const [info, setInfo] = useState<PublishedApiInfo | null>(null);
  const [infoError, setInfoError] = useState('');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const pending = useRef(false);
  const desired = useRef(appId || '');

  useEffect(() => {
    let active = true;
    setError('');
    setAccess(null);
    void listApiApplications(botId)
      .then(result => {
        if (!active) return;
        setAccess(result);
        const candidates = result.applications.filter(app =>
          result.enabled ? app.authorized : app.owned
        );
        const selection =
          candidates.find(app => app.appId === desired.current) ||
          (result.enabled
            ? candidates.find(app => app.owned) || candidates[0]
            : candidates.length === 1
              ? candidates[0]
              : undefined);
        const selectionId = selection?.appId || '';
        setSelected(selectionId);
        desired.current = selectionId;
      })
      .catch(reason => {
        if (active) setError(errorText(reason));
      });
    return (): void => {
      active = false;
    };
  }, [botId, revision]);

  const currentApp = access?.applications.find(app => app.appId === selected);
  const enabled = access?.enabled ?? false;
  const needsApproval = access?.requiresApproval ?? requiresApproval;
  const cannotPublish = publishDisabled || access?.pendingApproval;
  const publishReason = access?.pendingApproval
    ? '已有 API 发布申请正在审批。'
    : disabledReason;
  const credentialAppId =
    currentApp?.owned && currentApp.authorized ? selected : undefined;
  useEffect(() => {
    let active = true;
    setInfo(null);
    setInfoError('');
    if (!enabled) return;
    void publishedApiInfo(botId, {
      appId: credentialAppId,
      metadataOnly: !credentialAppId,
    })
      .then(data => {
        if (!active) return;
        if (data) setInfo(data);
        else setInfoError('所选应用或 API 已不可用，请刷新。');
      })
      .catch(reason => {
        if (active) setInfoError(errorText(reason));
      });
    return (): void => {
      active = false;
    };
  }, [botId, credentialAppId, enabled, revision, selected]);

  const reload = (): void => {
    setAccess(null);
    setInfo(null);
    setRevision(value => value + 1);
  };

  const perform = async (operation: () => Promise<boolean>): Promise<void> => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      if (await operation()) reload();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const changeAccess = (
    id: string,
    action: 'GRANT' | 'REVOKE'
  ): Promise<void> =>
    perform(async () => {
      await updateApiApplication(botId, id, action);
      if (action === 'GRANT') {
        desired.current = id;
        setNewApp('');
        setShowAdd(false);
      }
      return true;
    });

  const options = (
    enabled
      ? access?.applications.filter(app => app.authorized)
      : access?.applications.filter(app => app.owned)
  )?.map(app => ({ value: app.appId, label: app.appName }));
  const available = access?.applications
    .filter(app => app.owned && !app.authorized)
    .map(app => ({ value: app.appId, label: app.appName }));

  const publishButton = onPublish && (!enabled || !cannotPublish) && (
    <Button
      type={enabled ? 'default' : 'primary'}
      loading={busy}
      disabled={cannotPublish || !access || (!enabled && !selected)}
      onClick={
        enabled ? undefined : () => void perform(() => onPublish(selected))
      }
    >
      {needsApproval ? '提交审批' : enabled ? '发布新版本' : '发布并授权'}
    </Button>
  );

  return (
    <>
      <Modal
        title={enabled ? 'API 调用与应用授权' : '发布为 API'}
        open
        width={640}
        centered
        styles={{ body: { maxHeight: 'min(65dvh, 640px)', overflowY: 'auto' } }}
        closable={!busy}
        keyboard={!busy && !creating}
        maskClosable={false}
        onCancel={onClose}
        footer={
          <>
            <Button onClick={onClose} disabled={busy}>
              关闭
            </Button>
            {enabled && onPublish && publishButton ? (
              <Popconfirm
                title={needsApproval ? '提交新版本审批？' : '发布新版本？'}
                description="新版本生效后，所有已启用渠道的后续调用都会使用它。"
                okText={needsApproval ? '提交审批' : '确认发布'}
                cancelText="取消"
                disabled={busy || cannotPublish}
                onConfirm={() => perform(() => onPublish())}
              >
                {publishButton}
              </Popconfirm>
            ) : (
              publishButton
            )}
          </>
        }
      >
        {error && (
          <Alert
            type="error"
            showIcon
            message={error}
            action={
              <Button disabled={busy} onClick={reload}>
                刷新
              </Button>
            }
          />
        )}
        {cannotPublish && publishReason && (
          <Alert type="info" showIcon message={publishReason} />
        )}
        {!access && !error && <Skeleton active paragraph={{ rows: 3 }} />}
        {access && (
          <div className={styles.dialogBody}>
            {!enabled && (
              <p>
                {needsApproval
                  ? '选择一个应用，审批通过后开放 API 并授权该应用调用。'
                  : '选择一个应用，发布后即可用它的密钥调用当前版本。'}
              </p>
            )}
            <div className={styles.appField}>
              <label htmlFor="published-api-app">
                {enabled ? '调用应用' : '授权应用'}
              </label>
              <Space wrap>
                <Select
                  id="published-api-app"
                  aria-label={enabled ? '调用应用' : '授权应用'}
                  className={styles.appSelect}
                  placeholder={enabled ? '暂无已授权应用' : '选择应用'}
                  value={selected || undefined}
                  options={options}
                  showSearch
                  optionFilterProp="label"
                  disabled={busy || !options?.length}
                  onChange={(value: string) => {
                    desired.current = value;
                    setSelected(value);
                    if (value !== selected) setInfo(null);
                  }}
                />
                {!enabled && (
                  <Button disabled={busy} onClick={() => setCreating(true)}>
                    创建应用
                  </Button>
                )}
                {enabled && access.canManage && (
                  <Button
                    onClick={() => setShowAdd(value => !value)}
                    disabled={busy}
                  >
                    {showAdd ? '收起' : '添加应用'}
                  </Button>
                )}
                {enabled &&
                  access.canManage &&
                  selected &&
                  currentApp?.authorized && (
                    <Popconfirm
                      title={`撤销“${currentApp.appName}”的访问权限？`}
                      description="使用这个应用密钥的现有集成将无法调用此资源。"
                      okText="撤销授权"
                      cancelText="取消"
                      onConfirm={() => changeAccess(selected, 'REVOKE')}
                    >
                      <Button danger disabled={busy}>
                        撤销授权
                      </Button>
                    </Popconfirm>
                  )}
              </Space>
            </div>
            {enabled && showAdd && (
              <div className={styles.appField}>
                <label htmlFor="published-api-add-app">要授权的应用</label>
                <Space wrap>
                  <Select
                    id="published-api-add-app"
                    aria-label="要授权的应用"
                    className={styles.appSelect}
                    placeholder="选择应用"
                    value={newApp || undefined}
                    options={available}
                    showSearch
                    optionFilterProp="label"
                    onChange={setNewApp}
                    disabled={busy || !available?.length}
                  />
                  <Button
                    type="primary"
                    disabled={!newApp || busy}
                    onClick={() => void changeAccess(newApp, 'GRANT')}
                  >
                    授权应用
                  </Button>
                  <Button disabled={busy} onClick={() => setCreating(true)}>
                    创建应用
                  </Button>
                </Space>
              </div>
            )}
            {enabled && !selected && <p>添加应用后即可获取调用凭据。</p>}
            {enabled && currentApp && !currentApp.owned && (
              <p>此应用的密钥可由应用所有者查看。</p>
            )}
            {enabled && !info && !infoError && (
              <Skeleton active paragraph={{ rows: 3 }} />
            )}
            {infoError && (
              <Alert
                type="error"
                showIcon
                message={infoError}
                action={<Button onClick={reload}>重试</Button>}
              />
            )}
            {info && <ApiCallGuide info={info} />}
          </div>
        )}
      </Modal>
      {creating && (
        <CreateApplication
          onClose={() => setCreating(false)}
          onCreated={created => {
            setCreating(false);
            if (enabled) setNewApp(created);
            else desired.current = created;
            reload();
          }}
        />
      )}
    </>
  );
}
