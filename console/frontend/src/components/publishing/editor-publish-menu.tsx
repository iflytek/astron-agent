import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Alert, Button, Dropdown, Modal, message } from 'antd';
import type { MenuProps } from 'antd';
import {
  ApiOutlined,
  CloudUploadOutlined,
  DownOutlined,
  SaveOutlined,
  ShopOutlined,
  WechatOutlined,
} from '@ant-design/icons';
import http from '@/utils/http';
import useSpaceStore from '@/store/space-store';
import WechatBinding from '@/components/channels/wechat-binding';
import { errorText } from '@/pages/agents/errors';
import { ApiCallDialog, type ApiCallTarget } from './api-call-guide';
import styles from './editor-publish-menu.module.scss';

interface EditorPublishMenuProps {
  target: { kind: 'workflow' | 'agent' | 'super-agent'; id: string | number };
  name: string;
  className?: string;
  expectedRevision?: number;
  onSaveVersion?: () => void;
  beforePublish?: () => Promise<unknown>;
  disabled?: boolean;
  saveVersionDisabled?: boolean;
  disabledReason?: string;
  onPublishingChange?: (busy: boolean) => void;
  onPublished?: (versionId: number) => void;
}

type Channel = 'MARKET' | 'API' | 'WECHAT';

const channelTitles: Record<Channel, string> = {
  MARKET: '发布到市场',
  API: '发布为 API',
  WECHAT: '发布到微信',
};

export default function EditorPublishMenu({
  target,
  name,
  className,
  expectedRevision,
  onSaveVersion,
  beforePublish,
  disabled = false,
  saveVersionDisabled = false,
  disabledReason,
  onPublishingChange,
  onPublished,
}: EditorPublishMenuProps): ReactElement {
  const isWorkflow = target.kind === 'workflow';
  const spaceId = useSpaceStore(state => state.spaceId);
  const enterpriseId = useSpaceStore(state => state.enterpriseId);
  const [channel, setChannel] = useState<Exclude<Channel, 'WECHAT'> | null>(
    null
  );
  const [wechatBot, setWechatBot] = useState<string | number | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState('');
  const [calling, setCalling] = useState<ApiCallTarget | null>(null);
  const generation = useRef(0);
  const submitting = useRef(false);
  const publishingChange = useRef(onPublishingChange);
  publishingChange.current = onPublishingChange;

  useEffect(() => {
    generation.current += 1;
    submitting.current = false;
    setChannel(null);
    setWechatBot(null);
    setError('');
    setCalling(null);
    setPublishing(false);
    return (): void => {
      generation.current += 1;
      publishingChange.current?.(false);
    };
  }, [target.kind, target.id, spaceId, enterpriseId]);

  const publish = async (selected: Channel): Promise<void> => {
    if (disabled || submitting.current) return;
    const currentGeneration = generation.current;
    submitting.current = true;
    setPublishing(true);
    publishingChange.current?.(true);
    setError('');
    try {
      await beforePublish?.();
      if (currentGeneration !== generation.current) return;
      const bot = isWorkflow
        ? await http.post<unknown, { botId: number }>(
            '/publish/workflows/bind',
            { workflowId: target.id }
          )
        : { botId: target.id };
      if (currentGeneration !== generation.current) return;
      if (selected === 'WECHAT') {
        setWechatBot(bot.botId);
        return;
      }
      const result = await http.post<
        unknown,
        { approvalRequired?: boolean; versionId?: number }
      >(`/publish/bots/${bot.botId}`, {
        publishType: selected,
        action: 'PUBLISH',
        publishData: { expectedRevision },
      });
      if (currentGeneration !== generation.current) return;
      setChannel(null);
      if (!result.approvalRequired) {
        if (result.versionId != null) onPublished?.(result.versionId);
        if (selected === 'API') setCalling({ botId: bot.botId });
      }
      message.success(
        result.approvalRequired
          ? '已提交发布审批，审批通过后新版本生效。'
          : '发布成功，已启用的渠道将使用新版本。'
      );
    } catch (reason) {
      if (currentGeneration === generation.current) {
        if (selected === 'WECHAT') void message.error(errorText(reason));
        else setError(errorText(reason));
      }
    } finally {
      if (currentGeneration === generation.current) {
        submitting.current = false;
        setPublishing(false);
        publishingChange.current?.(false);
      }
    }
  };

  const openChannel = (value: Exclude<Channel, 'WECHAT'>): void => {
    setError('');
    setChannel(value);
  };
  const items: MenuProps['items'] = [
    {
      key: 'market',
      label: channelTitles.MARKET,
      icon: isWorkflow ? <ShopOutlined /> : undefined,
      onClick: () => openChannel('MARKET'),
    },
    {
      key: 'api',
      label: channelTitles.API,
      icon: isWorkflow ? <ApiOutlined /> : undefined,
      onClick: () => openChannel('API'),
    },
    {
      key: 'wechat',
      label: channelTitles.WECHAT,
      icon: isWorkflow ? <WechatOutlined /> : undefined,
      onClick: () => void publish('WECHAT'),
    },
  ];
  if (onSaveVersion) {
    items.push(
      { type: 'divider' },
      {
        key: 'version',
        label: '保存版本',
        icon: isWorkflow ? <SaveOutlined /> : undefined,
        disabled: saveVersionDisabled,
        onClick: onSaveVersion,
      }
    );
  }

  const title = channel ? channelTitles[channel] : '发布';

  return (
    <>
      <Dropdown
        trigger={['click']}
        placement="bottomRight"
        overlayClassName={isWorkflow ? styles.workflowMenu : undefined}
        menu={{ items }}
        disabled={disabled || publishing}
      >
        <Button
          type="primary"
          className={isWorkflow ? styles.workflowTrigger : className}
          icon={isWorkflow ? <CloudUploadOutlined /> : undefined}
          disabled={disabled || publishing}
          title={disabledReason}
        >
          发布 <DownOutlined />
        </Button>
      </Dropdown>
      <Modal
        title={title}
        open={channel !== null}
        confirmLoading={publishing}
        closable={!publishing}
        maskClosable={!publishing}
        keyboard={!publishing}
        cancelButtonProps={{ disabled: publishing }}
        okText={title}
        cancelText="取消"
        okButtonProps={{ disabled }}
        onCancel={() => {
          if (!publishing) setChannel(null);
        }}
        onOk={() => {
          if (channel) void publish(channel);
        }}
      >
        <p>
          从“{name}
          ”的已保存配置创建新版本。发布成功或审批通过后，所有已启用渠道都将使用这个版本。
        </p>
        {channel === 'API' && (
          <p>API 发布后，可以授权应用使用同一组密钥调用该资源。</p>
        )}
        {disabled && disabledReason && (
          <Alert
            className="mt-3"
            type="warning"
            showIcon
            message={disabledReason}
          />
        )}
        {error && (
          <Alert className="mt-3" type="error" showIcon message={error} />
        )}
      </Modal>
      {wechatBot !== null && (
        <WechatBinding
          botId={wechatBot}
          expectedRevision={expectedRevision}
          autoOpen
          onClose={() => setWechatBot(null)}
        />
      )}
      {calling && (
        <ApiCallDialog target={calling} onClose={() => setCalling(null)} />
      )}
    </>
  );
}
