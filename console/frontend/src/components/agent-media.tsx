import { useEffect, useState } from 'react';
import { Button, Modal } from 'antd';
import {
  CloseOutlined,
  DownloadOutlined,
  FileImageOutlined,
  LoadingOutlined,
  PaperClipOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import './agent-media.css';
import http, { downloadFileWithHeaders } from '@/utils/http';
import type { AgentFile } from '@/services/agents';

import type { ModelCapabilities } from '@/types/model';

export function attachmentSupport(
  files: AgentFile[],
  capabilities?: ModelCapabilities
) {
  const unsupported = new Set<string>();
  for (const file of files) {
    const kind = file.contentType?.startsWith('image/')
      ? 'imageInput'
      : file.contentType?.startsWith('audio/')
        ? 'audioInput'
        : undefined;
    if (!kind) continue;
    const label = kind === 'imageInput' ? '图片' : '音频';
    if (capabilities?.[kind] === 'unsupported') unsupported.add(label);
  }
  if (unsupported.size)
    return {
      blocked: true,
      message: `当前模型不支持${[...unsupported].join('、')}输入，请移除该类附件或更换模型。`,
    };
  return { blocked: false, message: '' };
}

export const mediaAccept = '.jpg,.jpeg,.png,.mp3,.wav';
export const attachmentAccept = '.txt,.md,.csv,.json,.pdf,.docx,' + mediaAccept;
export function validateAttachments(selected: FileList, files: AgentFile[]) {
  if (selected.length + files.length > 10)
    throw new Error('每条消息最多添加 10 个文件');
  const size = [...files, ...Array.from(selected)].reduce(
    (sum, file) =>
      sum + (/\.(jpe?g|png|mp3|wav)$/i.test(file.name) ? file.size || 0 : 0),
    0
  );
  if (size > 19 * 1024 * 1024)
    throw new Error('图片和音频总大小不能超过 19 MiB');
}

const draftMediaTypes: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  bmp: 'image/bmp',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  aac: 'audio/aac',
};

// Draft workflow uploads keep their opaque execution reference separate from local preview bytes.
export function AgentMedia({
  file,
  url = file.downloadUrl,
  localFile,
  preview,
  onRemove,
  removeDisabled = false,
  uploading = false,
}: {
  file: AgentFile;
  url?: string;
  localFile?: File;
  preview?: boolean;
  onRemove?: () => void;
  removeDisabled?: boolean;
  uploading?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [media, setMedia] = useState<{
    source: string | File;
    src?: string;
    failed?: boolean;
  }>();
  const [attempt, setAttempt] = useState(0);
  const type =
    file.contentType ||
    (localFile &&
      draftMediaTypes[localFile.name.split('.').pop()?.toLowerCase() || '']) ||
    '';
  const image = /^image\/(jpeg|png|webp|bmp)$/.test(type);
  const audio = /^audio\/(wav|x-wav|mpeg|flac|mp4|ogg|aac)$/.test(type);
  const path = url?.startsWith('/console-api/')
    ? url.slice('/console-api'.length)
    : undefined;
  const source = localFile ?? path;
  const current = media?.source === source ? media : undefined;
  useEffect(() => {
    if (!source || !(image || audio)) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    const show = (blob: Blob): void => {
      if (controller.signal.aborted) return;
      if (!localFile && blob.type.split(';')[0] !== type) throw new Error();
      objectUrl = URL.createObjectURL(blob);
      setMedia({ source, src: objectUrl });
    };
    if (localFile) show(localFile);
    else if (path) {
      http
        .get<unknown, { data: Blob }>(path, {
          responseType: 'blob',
          signal: controller.signal,
        })
        .then(({ data }) => show(data))
        .catch(() => {
          if (!controller.signal.aborted) setMedia({ source, failed: true });
        });
    }
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [source, path, type, image, audio, localFile, attempt]);
  const download =
    path && url ? (
      <Button
        type="text"
        size="small"
        className="attachment-action"
        icon={<DownloadOutlined />}
        aria-label={`下载 ${file.name}`}
        title={`下载 ${file.name}`}
        onClick={() => downloadFileWithHeaders(url, file.name)}
      />
    ) : null;
  const action = onRemove && (
    <Button
      type="text"
      size="small"
      className="attachment-remove"
      disabled={removeDisabled}
      icon={<CloseOutlined />}
      aria-label={`移除 ${file.name}`}
      title={`移除 ${file.name}`}
      onClick={onRemove}
    />
  );
  const progress = uploading && (
    <span
      className="attachment-progress"
      role="status"
      aria-label={`正在上传 ${file.name}`}
    >
      <LoadingOutlined />
    </span>
  );
  const retry = current?.failed && (
    <Button
      type="text"
      size="small"
      icon={<ReloadOutlined />}
      title="重新加载附件"
      aria-label={`重新加载 ${file.name}`}
      onClick={() => {
        setMedia(undefined);
        setAttempt(n => n + 1);
      }}
    />
  );
  const generatedImage =
    file.direction === 'output' || (preview && !onRemove && !file.direction);
  if (image && source)
    return (
      <span
        className={
          'attachment-image' + (generatedImage ? ' attachment-output' : '')
        }
      >
        <Button
          type="text"
          className="attachment-thumbnail"
          aria-label={`查看大图 ${file.name}`}
          title={file.name}
          disabled={!current?.src}
          onClick={() => setExpanded(true)}
        >
          {current?.src ? (
            <img src={current.src} alt={file.name} />
          ) : current?.failed ? (
            <FileImageOutlined aria-label="图片加载失败" />
          ) : (
            <LoadingOutlined aria-label="加载图片" />
          )}
        </Button>
        {action}
        {progress}
        {retry && <span className="attachment-retry">{retry}</span>}
        {expanded && current?.src && (
          <Modal
            open
            centered
            footer={null}
            title={file.name}
            onCancel={() => setExpanded(false)}
            width="min(960px, 94vw)"
            className="attachment-viewer"
          >
            <img src={current.src} alt={file.name} />
            {generatedImage && download}
          </Modal>
        )}
      </span>
    );
  return (
    <span className={'attachment-file' + (audio ? ' attachment-audio' : '')}>
      <span className="attachment-file-header">
        <PaperClipOutlined />
        <span className="attachment-filename" title={file.name}>
          {file.name}
        </span>
        {retry}
        {!onRemove && download}
      </span>
      {audio &&
        source &&
        (current?.src ? (
          <audio
            controls
            preload="metadata"
            src={current.src}
            aria-label={file.name}
          />
        ) : (
          <span role="status">
            {current?.failed ? '音频加载失败' : '正在加载音频…'}
          </span>
        ))}
      {action}
      {progress}
    </span>
  );
}
