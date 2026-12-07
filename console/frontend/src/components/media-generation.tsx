import { useRef, useState } from 'react';
import { Alert, Button, Input, Modal } from 'antd';
import { v4 as uuid } from 'uuid';
import http from '@/utils/http';
import type { GenerationOperation } from '@/types/model';
import type { AgentFile } from '@/services/agents';
import { AgentMedia } from './agent-media';
import { generationLabels } from './model-generation-select';

interface GenerationResult {
  status:
    | 'completed'
    | 'failed'
    | 'unknown'
    | 'running'
    | 'archive_failed'
    | 'expired'
    | 'cancelled';
  message?: string;
  files: AgentFile[];
}

export function MediaGeneration({
  operations,
  endpoint,
  context,
  disabled,
  onResult,
}: {
  operations?: GenerationOperation[];
  endpoint: () => string | Promise<string>;
  context?: { sessionId?: string; shareKey?: string };
  disabled?: boolean;
  onResult?: (result: GenerationResult) => void;
}) {
  const [operation, setOperation] = useState<GenerationOperation>();
  const [input, setInput] = useState('');
  const [option, setOption] = useState('');
  const [format, setFormat] = useState('mp3');
  const [result, setResult] = useState<GenerationResult>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const attempt = useRef<{ fingerprint: string; id: string }>();
  async function generate(fresh: boolean) {
    if (!operation || !input.trim() || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const path = await endpoint();
      const payload = {
        ...context,
        ...(operation === 'speech' && { format }),
        operation,
        input: input.trim(),
        [operation === 'image' ? 'size' : 'voice']: option.trim() || undefined,
      };
      const fingerprint = JSON.stringify([path, payload]);
      if (fresh || attempt.current?.fingerprint !== fingerprint)
        attempt.current = { fingerprint, id: uuid() };
      const response = await http.post<unknown, GenerationResult>(
        path,
        { ...payload, requestId: attempt.current.id },
        { timeout: 210000 }
      );
      setResult(response);
      onResult?.(response);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : '未能确认生成结果，请查询本次请求'
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const terminal = result && !['unknown', 'running'].includes(result.status);
  const lookup = Boolean(error || (result && !terminal));
  if (!operations?.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {operations.map(kind => (
        <Button
          key={kind}
          size="small"
          disabled={disabled}
          onClick={() => {
            if (kind !== operation) {
              setInput('');
              setOption('');
              setResult(undefined);
              setError('');
            }
            setOperation(kind);
          }}
        >
          {generationLabels[kind]}
        </Button>
      ))}
      {operation && (
        <Modal
          open
          title={generationLabels[operation]}
          footer={null}
          maskClosable={!busy}
          keyboard={!busy}
          closable={!busy}
          onCancel={() => setOperation(undefined)}
        >
          <div className="flex flex-col gap-3">
            <label>
              {operation === 'image' ? '图片描述' : '朗读文本'}
              <Input.TextArea
                value={input}
                disabled={busy}
                maxLength={16000}
                rows={4}
                onChange={e => {
                  setInput(e.target.value);
                  setResult(undefined);
                  setError('');
                }}
              />
            </label>
            <label>
              {operation === 'image' ? '尺寸（选填）' : '音色（选填）'}
              <Input
                value={option}
                disabled={busy}
                placeholder={
                  operation === 'image' ? '例如 1024x1024' : '例如 alloy'
                }
                onChange={e => {
                  setOption(e.target.value);
                  setResult(undefined);
                  setError('');
                }}
              />
            </label>
            {operation === 'speech' && (
              <label>
                音频格式
                <select
                  value={format}
                  disabled={busy}
                  onChange={event => {
                    setFormat(event.target.value);
                    setResult(undefined);
                    setError('');
                  }}
                >
                  <option value="mp3">MP3</option>
                  <option value="wav">WAV</option>
                </select>
              </label>
            )}
            {error && <Alert showIcon type="error" message={error} />}
            {result && result.status !== 'completed' && (
              <Alert
                showIcon
                type={result.status === 'running' ? 'info' : 'warning'}
                message={
                  result.message ||
                  (result.status === 'running'
                    ? '正在生成，可查询本次请求。'
                    : '生成未完成')
                }
              />
            )}
            {result?.files.map(file => (
              <AgentMedia key={file.id} file={file} preview />
            ))}
            <Button
              type="primary"
              loading={busy}
              disabled={(disabled && !lookup) || !input.trim()}
              onClick={() => void generate(Boolean(terminal))}
            >
              {terminal ? '再次生成' : lookup ? '查询本次请求' : '生成'}
            </Button>
            {result?.status === 'unknown' && (
              <Button
                disabled={disabled || busy}
                onClick={() => void generate(true)}
              >
                重新生成（可能再次计费）
              </Button>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
