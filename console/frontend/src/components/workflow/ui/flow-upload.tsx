import React, { useEffect, useState } from 'react';
import http from '@/utils/http';
import useSpaceStore from '@/store/space-store';
import type { UploadPolicy } from '../types/drawer/chat-debugger';
import { Upload, message, type UploadProps } from 'antd';
import { CloudUploadOutlined } from '@ant-design/icons';
import useFlowsManager from '@/components/workflow/store/use-flows-manager';
import { v4 as uuid } from 'uuid';
import { getFixedUrl, getCsrfToken } from '@/components/workflow/utils';

const { Dragger } = Upload;

interface FlowUploadProps {
  multiple?: boolean;
  field: string;
  removeFile: (fileId: string) => void;
  nodeId?: string;
  publicPolicy?: UploadPolicy;
  uploadType?: string[];
  uploadComplete?: (event: ProgressEvent<EventTarget>, fileId: string) => void;
  handleFileUpload: (file: File, fileId: string) => void;
  uploadFile?: (file: File, fileId: string) => Promise<void>;
  disabled?: boolean;
  maxSize: number;
}

const FlowUpload: React.FC<FlowUploadProps> = ({
  multiple = false,
  field,
  removeFile,
  nodeId,
  publicPolicy,
  uploadType = [],
  uploadComplete = (): void => {},
  handleFileUpload,
  uploadFile,
  disabled,
  maxSize,
}): React.ReactElement => {
  const flowId = useFlowsManager(state => state.currentFlow?.flowId);
  const version = useFlowsManager(state =>
    state.historyVersion ? state.historyVersionData?.versionNum : undefined
  );
  const [canvasPolicy, setCanvasPolicy] = useState<UploadPolicy>();
  const published = Boolean(uploadFile);
  useEffect(() => {
    if (published || !flowId) return;
    let active = true;
    setCanvasPolicy(undefined);
    http
      .get<unknown, UploadPolicy>('/workflow/upload-formats', {
        params: { flowId, field, nodeId, version },
      })
      .then(policy => {
        if (active) setCanvasPolicy(policy);
      })
      .catch(() => {
        if (active)
          setCanvasPolicy({
            extensions: [],
            maxMiB: 0,
            error: '无法读取输入格式，请保存工作流并重新打开调试。',
          });
      });
    return () => {
      active = false;
    };
  }, [flowId, field, nodeId, version, published]);
  const policy = uploadFile ? publicPolicy : canvasPolicy;
  const extensions = policy?.extensions ?? uploadType;
  const limit = policy?.maxMiB ?? maxSize;
  const unavailable =
    disabled || Boolean(policy?.error) || (!uploadFile && !canvasPolicy);

  const beforeUpload = (file: File): boolean => {
    if (!file.size) {
      message.error('上传文件不能为空！');
      return false;
    } else if (file.size > limit * 1024 * 1024) {
      message.error(`上传文件大小不能超出${limit}M！`);
      return false;
    }
    const infoArr = file.name.split('.');
    const type = infoArr?.pop()?.toLowerCase();
    const isValid = extensions.includes(type || '');
    if (!isValid) message.error('文件格式不正确');
    return isValid;
  };

  const fileUpload: NonNullable<UploadProps['customRequest']> = event => {
    if (!(event.file instanceof File)) {
      event.onError?.(new Error('Expected a browser File for upload'));
      return;
    }
    const file = event.file;
    const fileId = uuid();
    handleFileUpload(file, fileId);
    if (uploadFile) {
      void uploadFile(file, fileId)
        .then(() => event.onSuccess?.({}))
        .catch(reason => {
          const error =
            reason instanceof Error
              ? reason
              : new Error(
                  reason && typeof reason === 'object' && 'message' in reason
                    ? String(reason.message)
                    : '文件上传失败'
                );
          removeFile(fileId);
          event.onError?.(error);
          message.error(error.message);
        });
      return;
    }
    const url = getFixedUrl('/workflow/upload-file');
    const form = new FormData();
    form.append('files', file);
    form.append('flowId', String(flowId || ''));
    form.append('field', field);
    if (nodeId) form.append('nodeId', nodeId);
    if (version) form.append('version', version);
    const xhr = new XMLHttpRequest();
    xhr.open('post', url);
    xhr.setRequestHeader('X-CSRFToken', getCsrfToken());
    const scope = useSpaceStore.getState();
    if (scope.spaceId) xhr.setRequestHeader('space-id', scope.spaceId);
    if (scope.spaceType === 'team' && scope.enterpriseId)
      xhr.setRequestHeader('enterprise-id', scope.enterpriseId);
    const reject = (detail: string): void => {
      removeFile(fileId);
      message.error(detail);
      event.onError?.(new Error(detail));
    };
    xhr.onerror = () => reject('上传连接失败，请重试');
    xhr.onload = (responseEvent: ProgressEvent<EventTarget>): void => {
      if (xhr.status < 200 || xhr.status >= 300) {
        let detail = '上传失败，请重试';
        try {
          detail = JSON.parse(xhr.responseText).message || detail;
        } catch {
          /* non-JSON proxy error */
        }
        reject(detail);
        return;
      }
      uploadComplete(responseEvent, fileId);
      event.onSuccess?.({});
    };
    xhr.send(form);
  };

  const fileProps = {
    name: 'file',
    showUploadList: false,
    accept: extensions.map(item => `.${item}`).join(','),
    beforeUpload,
    customRequest: fileUpload,
    multiple,
    disabled: unavailable,
  };

  const compactHint =
    policy?.error ||
    (!uploadFile && !canvasPolicy
      ? '读取格式中…'
      : `${extensions.slice(0, 4).join('/')}${
          extensions.length > 4 ? '…' : ''
        } · ≤${limit}MiB`);

  return (
    <Dragger {...fileProps} className="flow-upload-compact">
      <div className="flow-upload-compact-row">
        <span className="flow-upload-compact-main">
          <CloudUploadOutlined className="flow-upload-compact-icon" />
          <span className="flow-upload-compact-label">拖拽或点击上传</span>
        </span>
        <span
          className={`flow-upload-compact-hint${
            policy?.error ? ' is-error' : ''
          }`}
          title={
            policy?.error ||
            (extensions.length
              ? `支持 ${extensions.join('、')}，最多 ${limit} MiB`
              : undefined)
          }
        >
          {compactHint}
        </span>
      </div>
    </Dragger>
  );
};

export default FlowUpload;
