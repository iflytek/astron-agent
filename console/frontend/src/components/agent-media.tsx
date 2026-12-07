import { useEffect, useState } from 'react';
import { Button } from 'antd';
import { PaperClipOutlined } from '@ant-design/icons';
import http, { downloadFileWithHeaders } from '@/utils/http';
import type { AgentFile } from '@/services/agents';

import type { ModelCapabilities } from '@/types/model';

export function attachmentSupport(
  files: AgentFile[],
  capabilities?: ModelCapabilities
) {
  const unknown = new Set<string>();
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
    else if (capabilities?.[kind] !== 'supported') unknown.add(label);
  }
  if (unsupported.size)
    return {
      blocked: true,
      message: `当前模型不支持${[...unsupported].join('、')}输入，请移除该类附件或更换模型。`,
    };
  return {
    blocked: false,
    message: unknown.size
      ? `${[...unknown].join('、')}输入能力待验证，可以发送试用。`
      : '',
  };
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

export function AgentMedia({
  file,
  url = file.downloadUrl,
  preview = false,
}: {
  file: AgentFile;
  url?: string;
  preview?: boolean;
}) {
  const [open, setOpen] = useState(preview);
  const [src, setSrc] = useState('');
  const [error, setError] = useState('');
  const type = file.contentType || '';
  const image = /^image\/(jpeg|png|webp)$/.test(type);
  const audio = /^audio\/(wav|mpeg)$/.test(type);
  const path = url?.startsWith('/console-api/')
    ? url.slice('/console-api'.length)
    : undefined;
  useEffect(() => {
    if (!open || !path || !(image || audio)) return;
    const controller = new AbortController();
    let objectUrl = '';
    setError('');
    setSrc('');
    http
      .get<unknown, { data: Blob }>(path, {
        responseType: 'blob',
        signal: controller.signal,
      })
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        if (data.type.split(';')[0] !== type) throw new Error();
        objectUrl = URL.createObjectURL(data);
        setSrc(objectUrl);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('无法预览文件');
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path, type, open, image, audio]);
  if (!url || !path)
    return (
      <span>
        <PaperClipOutlined /> {file.name}
      </span>
    );
  return (
    <span className="inline-flex max-w-full flex-col items-start gap-1">
      <span>
        {(image || audio) && (
          <Button
            type="link"
            size="small"
            aria-expanded={open}
            onClick={() => setOpen(x => !x)}
          >
            {open ? '收起预览' : '预览'} {file.name}
          </Button>
        )}
        <Button
          type="link"
          size="small"
          onClick={() => downloadFileWithHeaders(url, file.name)}
        >
          下载 {file.name}
        </Button>
      </span>
      {open &&
        (image || audio) &&
        (error ? (
          <span role="alert">{error}</span>
        ) : !src ? (
          <span role="status">正在加载预览…</span>
        ) : image ? (
          <img
            src={src}
            alt={file.name}
            className="max-h-64 max-w-full object-contain rounded-lg"
          />
        ) : (
          <audio
            controls
            src={src}
            aria-label={file.name}
            className="max-w-full"
          />
        ))}
    </span>
  );
}
