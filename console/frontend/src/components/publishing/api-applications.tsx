import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Alert, Button, List, Popconfirm, Skeleton } from 'antd';
import { Link } from 'react-router-dom';
import {
  listApiApplications,
  updateApiApplication,
  type ApiApplication,
  type ApiApplicationAccess,
} from '@/services/published-api';
import { errorText } from '@/pages/agents/errors';

export function ApiApplications({ botId }: { botId: number }): ReactElement {
  const [access, setAccess] = useState<ApiApplicationAccess | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState('');
  const generation = useRef(0);
  const mutation = useRef(false);

  useEffect(() => {
    const current = ++generation.current;
    setAccess(null);
    setError('');
    void listApiApplications(botId)
      .then(result => {
        if (generation.current === current) setAccess(result);
      })
      .catch(reason => {
        if (generation.current === current) setError(errorText(reason));
      });
    return () => {
      generation.current += 1;
    };
  }, [botId, revision]);

  const update = async (app: ApiApplication): Promise<void> => {
    if (mutation.current) return;
    mutation.current = true;
    const current = generation.current;
    setBusy(app.appId);
    setError('');
    try {
      const result = await updateApiApplication(
        botId,
        app.appId,
        app.authorized ? 'REVOKE' : 'GRANT'
      );
      if (generation.current !== current) return;
      setAccess(existing => {
        if (!existing) return existing;
        return {
          ...existing,
          applications: existing.applications
            .map(row =>
              row.appId === result.appId
                ? { ...row, authorized: result.authorized }
                : row
            )
            .filter(row => row.owned || row.authorized),
        };
      });
    } catch (reason) {
      if (generation.current === current) setError(errorText(reason));
    } finally {
      mutation.current = false;
      setBusy('');
    }
  };

  return (
    <>
      <p>授权后，应用可用原有密钥调用此资源的当前版本。</p>
      {error && (
        <Alert
          type="error"
          showIcon
          message={error}
          action={
            <Button
              disabled={!!busy}
              onClick={() => setRevision(value => value + 1)}
            >
              刷新授权
            </Button>
          }
        />
      )}
      {!access && !error && (
        <Skeleton active paragraph={{ rows: 2 }} title={false} />
      )}
      {access && (
        <List
          size="small"
          dataSource={access.applications}
          rowKey="appId"
          locale={{
            emptyText: access.canManage ? (
              <span>
                暂无可用应用。<Link to="/management/app">创建应用</Link>
              </span>
            ) : (
              '暂无可查看的应用授权'
            ),
          }}
          renderItem={app => (
            <List.Item
              actions={
                access.enabled &&
                access.canManage &&
                (app.authorized || app.owned)
                  ? [
                      app.authorized ? (
                        <Popconfirm
                          key="access"
                          title={`撤销“${app.appName}”的访问权限？`}
                          description="撤销仅影响此应用对当前资源的调用。"
                          okText="撤销"
                          cancelText="取消"
                          onConfirm={() => update(app)}
                        >
                          <Button
                            size="small"
                            danger
                            loading={busy === app.appId}
                            disabled={!!busy}
                          >
                            撤销
                          </Button>
                        </Popconfirm>
                      ) : (
                        <Button
                          key="access"
                          size="small"
                          loading={busy === app.appId}
                          disabled={!!busy}
                          onClick={() => void update(app)}
                        >
                          授权
                        </Button>
                      ),
                    ]
                  : undefined
              }
            >
              <List.Item.Meta
                title={app.appName}
                description={`${app.appId} · ${app.authorized ? '已授权' : '未授权'}`}
              />
            </List.Item>
          )}
        />
      )}
    </>
  );
}
