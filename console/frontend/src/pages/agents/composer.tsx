import { attachmentAccept, AgentMedia } from '@/components/agent-media';
import type { AgentFile } from '@/services/agents';
import { Button } from 'antd';
import {
  ArrowUpOutlined,
  CloseOutlined,
  PaperClipOutlined,
  StopOutlined,
} from '@ant-design/icons';
import type { RefObject } from 'react';

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  active: boolean;
  steerable?: boolean;
  stopping: boolean;
  disabled: boolean;
  sendDisabled: boolean;
  stopDisabled: boolean;
  uploading: boolean;
  attachmentHint?: string;
  files: AgentFile[];
  mediaUrl?: (file: AgentFile) => string | undefined;
  fileInput?: RefObject<HTMLInputElement>;
  uploadDisabled?: boolean;
  onUpload: (files: FileList | null) => void;
  onRemove: (id: string) => void;
  debug?: boolean;
}

export default function AgentComposer({
  value,
  onChange,
  onSend,
  onStop,
  active,
  steerable,
  stopping,
  disabled,
  sendDisabled,
  stopDisabled,
  uploading,
  attachmentHint,
  files,
  mediaUrl,
  fileInput,
  uploadDisabled,
  onUpload,
  onRemove,
  debug,
}: ComposerProps) {
  const canSend = !sendDisabled && (!active || steerable);
  const sendLabel = active && steerable ? '追加指令' : '发送消息';
  return (
    <form
      className="agents-composer"
      onDragOver={event => {
        if (fileInput && event.dataTransfer.types.includes('Files'))
          event.preventDefault();
      }}
      onDrop={event => {
        if (!fileInput || !event.dataTransfer.files.length) return;
        event.preventDefault();
        if (!disabled && !uploading && !uploadDisabled)
          onUpload(event.dataTransfer.files);
      }}
      onPaste={event => {
        if (!fileInput || !event.clipboardData.files.length) return;
        event.preventDefault();
        if (!disabled && !uploading && !uploadDisabled)
          onUpload(event.clipboardData.files);
      }}
      onSubmit={event => {
        event.preventDefault();
        if (canSend) onSend();
      }}
    >
      <label className="agent-message-input">
        <span className="agent-sr-only">消息</span>
        <textarea
          aria-label={debug ? '调试消息' : '聊天消息'}
          value={value}
          disabled={disabled}
          onChange={event => onChange(event.target.value)}
          placeholder={
            active && steerable
              ? '追加指令，调整当前运行…'
              : debug
                ? '发送消息，测试你的 Agent…'
                : '发送消息…'
          }
          rows={2}
          onKeyDown={event => {
            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            ) {
              event.preventDefault();
              if (canSend) onSend();
            }
          }}
        />
      </label>
      {attachmentHint && <p role="status">{attachmentHint}</p>}
      {files.length > 0 && (
        <div className="agents-files">
          {files.map(file => (
            <span key={file.id}>
              <AgentMedia
                file={file}
                preview
                url={mediaUrl?.(file) || file.downloadUrl}
              />
              <button
                type="button"
                aria-label={`移除 ${file.name}`}
                disabled={disabled || uploading}
                onClick={() => onRemove(file.id)}
              >
                <CloseOutlined />
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="agents-actions agent-composer-actions">
        {fileInput && (
          <>
            <input
              ref={fileInput}
              className="agents-file-input"
              type="file"
              accept={attachmentAccept}
              multiple
              disabled={disabled || uploading || uploadDisabled}
              onChange={event => onUpload(event.target.files)}
            />
            <Button
              type="text"
              icon={<PaperClipOutlined />}
              aria-label="添加文件"
              title="添加文件"
              loading={uploading}
              disabled={disabled || uploading || uploadDisabled}
              onClick={() => fileInput.current?.click()}
            />
          </>
        )}
        {active && (
          <button
            className="danger"
            type="button"
            disabled={stopping || stopDisabled}
            onClick={onStop}
          >
            <StopOutlined aria-hidden="true" />{' '}
            <span>{stopping ? '正在停止…' : '停止生成'}</span>
          </button>
        )}
        {(!active || steerable) && (
          <button
            className="primary agent-send-button"
            aria-label={sendLabel}
            title={sendLabel}
            type="submit"
            disabled={sendDisabled}
          >
            <ArrowUpOutlined aria-hidden="true" />
          </button>
        )}
      </div>
    </form>
  );
}
