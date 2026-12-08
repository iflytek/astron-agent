import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Input } from 'antd';
import { v4 as uuid } from 'uuid';
import http from '@/utils/http';
import { errorText } from '@/pages/agents/errors';
import type { GenerationOperation } from '@/types/model';
import type { AgentFile } from '@/services/agents';
import useSpaceStore from '@/store/space-store';
import useUserStore from '@/store/user-store';
import { AgentMedia } from './agent-media';

const IMAGE_SIZE_PRESETS = [
  { label: '默认', value: '' },
  { label: '1024x1024', value: '1024x1024' },
  { label: '1024x1792', value: '1024x1792' },
  { label: '1792x1024', value: '1792x1024' },
  { label: '2048x2048', value: '2048x2048' },
] as const;

const SPEECH_FORMATS = [
  { label: 'MP3', value: 'mp3' },
  { label: 'WAV', value: 'wav' },
] as const;

interface GenerationResult {
  status:
    | 'completed'
    | 'failed'
    | 'output_failed'
    | 'unknown'
    | 'running'
    | 'archive_failed'
    | 'expired'
    | 'cancelled'
    | 'not_found';
  message?: string;
  modelVerified?: boolean;
  canResume?: boolean;
  files: AgentFile[];
}

interface TrialProps {
  operation: GenerationOperation;
  modelId: number;
  disabled: boolean;
  onVerified: (verified: boolean) => void;
}

export function MediaGeneration(props: TrialProps) {
  const uid = useUserStore(state => state.user.uid);
  const space = useSpaceStore(state => state.spaceId);
  const enterprise = useSpaceStore(state => state.enterpriseId);
  const storageKey =
    'model-trial:' +
    JSON.stringify([uid, enterprise, space, props.modelId, props.operation]);
  return <GenerationForm key={storageKey} {...props} storageKey={storageKey} />;
}

function GenerationForm({
  operation,
  modelId,
  disabled,
  onVerified,
  storageKey,
}: TrialProps & { storageKey: string }) {
  const [input, setInput] = useState('');
  const [option, setOption] = useState('');
  const [format, setFormat] = useState('mp3');
  const [result, setResult] = useState<GenerationResult>();
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [paused, setPaused] = useState(false);
  const reconnect = useRef(false);
  const controller = useRef<AbortController>();
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const verified = useRef(onVerified);
  verified.current = onVerified;
  const base = '/api/model/' + modelId;
  const image = operation === 'image';

  function clearRequest() {
    reconnect.current = false;
    controller.current?.abort();
    controller.current = undefined;
    clearTimeout(timer.current);
  }

  function settle(value: GenerationResult) {
    if (value.status === 'unknown' && value.canResume) {
      pause('服务仍未确认本次生成，可以继续等待。', true);
      return;
    }
    clearRequest();
    setPaused(false);
    setBusy(false);
    setFeedback('');
    setResult(value);
    if (typeof value.modelVerified === 'boolean')
      verified.current(value.modelVerified);
    if (value.status !== 'completed' && value.status !== 'unknown')
      sessionStorage.removeItem(storageKey);
  }

  function pause(message: string, resumeOnConnect: boolean) {
    clearRequest();
    reconnect.current = resumeOnConnect;
    setPaused(true);
    setBusy(false);
    setResult(undefined);
    setFeedback(message);
  }

  function recover(id: string, signal: AbortSignal) {
    const deadline = Date.now() + 5 * 60_000;
    let attempts = 0;
    async function readStatus() {
      if (signal.aborted) return;
      attempts++;
      try {
        const state = await http.get<unknown, GenerationResult>(
          base + '/generation-status/' + id,
          { signal, timeout: 15_000 }
        );
        if (signal.aborted) return;
        if (state.status === 'not_found' && attempts >= 4) {
          settle({ ...state, message: '服务未找到这次请求，请重新提交。' });
          return;
        }
        if (state.status !== 'running' && state.status !== 'not_found') {
          settle(state);
          return;
        }
        setFeedback('正在等待生成结果…');
      } catch (reason) {
        if (signal.aborted) return;
        if (!isTransient(reason)) {
          settle({ status: 'failed', message: errorText(reason), files: [] });
          return;
        }
        if (navigator.onLine === false) {
          pause('网络已断开，连接恢复后会继续查询本次结果。', true);
          return;
        }
        setFeedback('连接暂时中断，正在恢复本次请求…');
      }
      if (Date.now() >= deadline) {
        pause('等待超时，可继续查询本次结果。', true);
        return;
      }
      timer.current = setTimeout(
        () => void readStatus(),
        Math.min(attempts * 1000, 5000)
      );
    }
    void readStatus();
  }

  function resume() {
    if (controller.current) return;
    const id = sessionStorage.getItem(storageKey);
    if (id) {
      const request = new AbortController();
      controller.current = request;
      reconnect.current = false;
      setResult(undefined);
      setPaused(false);
      setBusy(true);
      setFeedback('正在恢复试用结果…');
      recover(id, request.signal);
    }
  }

  useEffect(() => {
    const online = () => {
      if (reconnect.current) resume();
    };
    window.addEventListener('online', online);
    resume();
    return () => {
      window.removeEventListener('online', online);
      clearRequest();
    };
    // The scoped form remounts whenever the user, space, model or purpose changes.
  }, []);

  async function generate() {
    if (controller.current || !input.trim() || disabled) return;
    const request = new AbortController();
    controller.current = request;
    const id = uuid();
    sessionStorage.setItem(storageKey, id);
    setResult(undefined);
    setPaused(false);
    setBusy(true);
    setFeedback(image ? '正在生成图片…' : '正在合成语音…');
    try {
      const state = await http.post<unknown, GenerationResult>(
        base + '/generate',
        {
          requestId: id,
          operation,
          input: input.trim(),
          ...(image
            ? { size: option.trim() || undefined }
            : { voice: option.trim() || undefined, format }),
        },
        { signal: request.signal, timeout: 210000 }
      );
      if (request.signal.aborted) return;
      if (state.status === 'running') recover(id, request.signal);
      else settle(state);
    } catch (reason) {
      if (request.signal.aborted) return;
      if (isTransient(reason)) {
        setFeedback('连接暂时中断，正在恢复本次请求…');
        recover(id, request.signal);
      } else {
        settle({ status: 'failed', message: errorText(reason), files: [] });
      }
    }
  }

  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={event => {
        event.preventDefault();
        void generate();
      }}
    >
      <label className="flex flex-col gap-2 text-sm font-medium text-[#18243d]">
        <span>{image ? '图片描述' : '朗读文本'}</span>
        <Input.TextArea
          value={input}
          disabled={busy}
          maxLength={16000}
          rows={4}
          className="rounded-xl"
          placeholder={
            image ? '描述画面中的主体、风格和细节' : '输入希望合成为语音的文字'
          }
          onChange={event => setInput(event.target.value)}
        />
      </label>

      {image ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {IMAGE_SIZE_PRESETS.map(preset => {
              const active = option.trim() === preset.value;
              return (
                <button
                  key={preset.label}
                  type="button"
                  disabled={busy}
                  onClick={() => setOption(preset.value)}
                  className={`h-8 rounded-full border px-3.5 text-xs font-medium transition-colors ${
                    active
                      ? 'border-[#315ff4] bg-[#315ff4] text-white'
                      : 'border-[#dfe6f1] bg-[#f7f9fd] text-[#4e5f7a] hover:border-[#8aa5f5] hover:text-[#18243d]'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <label className="min-w-[220px] flex-1">
              <span className="sr-only">尺寸（选填）</span>
              <Input
                value={option}
                disabled={busy}
                aria-label="尺寸（选填）"
                placeholder="自定义尺寸（选填，例如 1024x1024）"
                onChange={event => setOption(event.target.value)}
              />
            </label>
            <Button
              type={paused ? 'default' : 'primary'}
              htmlType="submit"
              loading={busy}
              disabled={disabled || !input.trim()}
            >
              {paused || result?.status === 'unknown'
                ? '重新生成（可能再次计费）'
                : '生成图片'}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5 text-sm font-medium text-[#18243d]">
              <span>音色（选填）</span>
              <Input
                value={option}
                disabled={busy}
                placeholder="例如 alloy"
                onChange={event => setOption(event.target.value)}
              />
            </label>
            <div className="flex flex-col gap-1.5 text-sm font-medium text-[#18243d]">
              <span>音频格式</span>
              <div
                className="inline-flex h-8 w-fit items-center rounded-lg border border-[#dfe6f1] bg-[#f7f9fd] p-0.5"
                role="radiogroup"
                aria-label="音频格式"
              >
                {SPEECH_FORMATS.map(item => {
                  const active = format === item.value;
                  return (
                    <button
                      key={item.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={busy}
                      onClick={() => setFormat(item.value)}
                      className={`h-7 rounded-md px-4 text-xs font-semibold transition-colors ${
                        active
                          ? 'bg-[#315ff4] text-white shadow-sm'
                          : 'bg-transparent text-[#607089] hover:text-[#18243d]'
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type={paused ? 'default' : 'primary'}
              htmlType="submit"
              loading={busy}
              disabled={disabled || !input.trim()}
            >
              {paused || result?.status === 'unknown'
                ? '重新生成（可能再次计费）'
                : '合成语音'}
            </Button>
          </div>
        </div>
      )}

      {(busy || paused || feedback) && (
        <div className="flex flex-wrap items-center gap-3">
          {busy && (
            <Button
              htmlType="button"
              onClick={() => {
                pause(
                  '已停止等待。服务可能仍在生成，可继续等待本次结果。',
                  false
                );
              }}
            >
              停止等待
            </Button>
          )}
          {paused && (
            <Button type="primary" htmlType="button" onClick={resume}>
              继续等待
            </Button>
          )}
          {feedback && (
            <span role="status" className="text-xs text-[#607089]">
              {feedback}
            </span>
          )}
        </div>
      )}

      {result && result.status !== 'completed' && (
        <Alert
          type={result.status === 'unknown' ? 'warning' : 'error'}
          showIcon
          message={result.message || '生成失败，请检查模型设置后重试。'}
        />
      )}

      {Boolean(result?.files.length) && (
        <div className="flex flex-col gap-3 rounded-xl border border-[#dfe6f1] bg-[#f7f9fd] p-4">
          <div className="text-xs font-semibold text-[#607089]">
            {image ? '生成结果预览' : '语音合成结果'}
          </div>
          <div className="flex flex-wrap gap-3">
            {result?.files.map(file => (
              <AgentMedia key={file.id} file={file} preview />
            ))}
          </div>
        </div>
      )}
    </form>
  );
}

function isTransient(reason: unknown) {
  const code = Number(
    reason && typeof reason === 'object' && 'code' in reason ? reason.code : 100
  );
  return code === 100 || code === 408 || (code >= 500 && code < 600);
}
