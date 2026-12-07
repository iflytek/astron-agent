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
import type { GenerationOperation, ModelCapabilities } from '@/types/model';
import useSpaceStore from '@/store/space-store';
import WechatBinding from '@/components/channels/wechat-binding';
import { errorText } from '@/pages/agents/errors';
import { ApiCallDialog, type ApiCallTarget } from './api-call-guide';
import styles from './editor-publish-menu.module.scss';

interface PublishedChat {
  chatMediaCapabilities: ModelCapabilities;
  currentGenerationOperations: GenerationOperation[];
}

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
  onPublished?: (versionId: number, publishedChat?: PublishedChat) => void;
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
  const [channel, setChannel] = useState<'MARKET' | null>(null);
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

  const resolveBotId = async (): Promise<number | string> =>
    isWorkflow
      ? (
          await http.post<unknown, { botId: number }>(
            '/publish/workflows/bind',
            {
              workflowId: target.id,
            }
          )
        ).botId
      : target.id;

  const openApi = async (): Promise<void> => {
    const currentGeneration = generation.current;
    setPublishing(true);
    try {
      const botId = await resolveBotId();
      if (currentGeneration === generation.current) setCalling({ botId });
    } catch (reason) {
      if (currentGeneration === generation.current)
        void message.error(errorText(reason));
    } finally {
      if (currentGeneration === generation.current) setPublishing(false);
    }
  };

  const publish = async (
    selected: Channel,
    initialAppId?: string
  ): Promise<boolean> => {
    if (disabled || submitting.current) return false;
    const currentGeneration = generation.current;
    submitting.current = true;
    setPublishing(true);
    publishingChange.current?.(true);
    setError('');
    try {
      await beforePublish?.();
      if (currentGeneration !== generation.current) return false;
      const botId =
        selected === 'API' && calling ? calling.botId : await resolveBotId();
      if (currentGeneration !== generation.current) return false;
      if (selected === 'WECHAT') {
        setWechatBot(botId);
        return true;
      }
      const result = await http.post<
        unknown,
        {
          approvalRequired?: boolean;
          versionId?: number;
          publishedChat?: PublishedChat;
        }
      >(`/publish/bots/${botId}`, {
        publishType: selected,
        action: 'PUBLISH',
        publishData: { expectedRevision, initialAppId },
      });
      if (currentGeneration !== generation.current) return false;
      setChannel(null);
      if (!result.approvalRequired) {
        if (result.versionId != null)
          onPublished?.(result.versionId, result.publishedChat);
      } else if (selected === 'API') {
        setCalling(null);
      }
      message.success(
        result.approvalRequired
          ? '已提交发布审批，审批通过后新版本生效。'
          : '发布成功，已启用的渠道将使用新版本。'
      );
      return true;
    } catch (reason) {
      if (currentGeneration === generation.current) {
        if (selected === 'API') throw reason;
        if (selected === 'WECHAT') void message.error(errorText(reason));
        else setError(errorText(reason));
      }
      return false;
    } finally {
      if (currentGeneration === generation.current) {
        submitting.current = false;
        setPublishing(false);
        publishingChange.current?.(false);
      }
    }
  };

  const items: MenuProps['items'] = [
    {
      key: 'market',
      label: channelTitles.MARKET,
      icon: isWorkflow ? <ShopOutlined /> : undefined,
      disabled,
      onClick: () => {
        setError('');
        setChannel('MARKET');
      },
    },
    {
      key: 'api',
      label: channelTitles.API,
      icon: isWorkflow ? <ApiOutlined /> : undefined,
      onClick: () => void openApi(),
    },
    {
      key: 'wechat',
      label: channelTitles.WECHAT,
      icon: isWorkflow ? <WechatOutlined /> : undefined,
      disabled,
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
        disabled: disabled || saveVersionDisabled,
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
        disabled={!target.id || publishing}
      >
        <Button
          type="primary"
          className={isWorkflow ? styles.workflowTrigger : className}
          icon={isWorkflow ? <CloudUploadOutlined /> : undefined}
          disabled={!target.id || publishing}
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
        <ApiCallDialog
          target={calling}
          publishDisabled={disabled}
          disabledReason={disabledReason}
          onPublish={appId => publish('API', appId)}
          onClose={() => setCalling(null)}
        />
      )}
    </>
  );
}
