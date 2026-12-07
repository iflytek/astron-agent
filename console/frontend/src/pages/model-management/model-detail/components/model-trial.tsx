import { Link } from 'react-router-dom';
import { useState } from 'react';
import { Alert, Button, Input } from 'antd';
import type { ModelCapabilities, ModelInfo } from '@/types/model';
import { LLMSource } from '@/types/model';
import http from '@/utils/http';
import { MediaGeneration } from '@/components/media-generation';
import { mediaAccept } from '@/components/agent-media';

export default function ModelTrial({ model }: { model: ModelInfo }) {
  const [input, setInput] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [turns, setTurns] = useState<
    Array<{ text: string; files: File[]; answer: string }>
  >([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [capabilities, setCapabilities] = useState(model.capabilities);
  const [verified, setVerified] = useState(Boolean(model.verifiedAt));
  const purpose = model.operation || 'chat';
  const catalog = model.llmSource === LLMSource.OFFICIAL;
  const fileCapability = (file: File) =>
    capabilities?.[
      /\.(mp3|wav)$/i.test(file.name) ? 'audioInput' : 'imageInput'
    ] ?? 'unknown';
  const unsupported = files.some(
    file => fileCapability(file) === 'unsupported'
  );
  const attach = (selected: FileList | null) => {
    if (!selected?.length || busy) return;
    const additions = Array.from(selected);
    if (additions.some(item => !/\.(jpe?g|png|wav|mp3)$/i.test(item.name))) {
      setError('请选择 JPEG、PNG、WAV 或 MP3 文件');
      return;
    }
    if (files.length + additions.length > 10) {
      setError('每条消息最多添加 10 个文件');
      return;
    }
    setFiles(current => [...current, ...additions]);
    setError('');
  };
  const test = async () => {
    if (busy || !input.trim() || unsupported || catalog) return;
    const text = input.trim();
    const current = [...turns.slice(-5), { text, files, answer: '' }];
    const size = current
      .flatMap(turn => turn.files)
      .reduce((sum, file) => sum + file.size, 0);
    if (size > 19 * 1024 * 1024) {
      setError('当前对话附件合计超过 19 MiB，请移除附件或清空试用记录。');
      return;
    }
    const data = new FormData();
    data.append('modelId', String(model.modelId));
    data.append('source', 'personal');
    let index = 0;
    const messages = current.flatMap(turn => {
      const fileIndexes = turn.files.map(file => {
        data.append('files', file);
        return index++;
      });
      return [
        { role: 'user', text: turn.text, fileIndexes },
        ...(turn.answer
          ? [{ role: 'assistant', text: turn.answer, fileIndexes: [] }]
          : []),
      ];
    });
    data.append('messages', JSON.stringify(messages));
    setBusy(true);
    setError('');
    try {
      const result = await http.post<
        unknown,
        { answer: string; capabilities: ModelCapabilities }
      >('/model/chat-trial', data, {
        timeout: 150000,
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      setTurns([...turns.slice(-5), { text, files, answer: result.answer }]);
      setInput('');
      setFiles([]);
      setCapabilities(result.capabilities);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '试用失败');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      className="flex flex-col gap-3 rounded-xl bg-white p-5"
      aria-label="模型试用"
    >
      <h2 className="text-base font-semibold">模型试用</h2>
      {purpose !== 'chat' ? (
        <>
          <p>
            {verified ? '已验证生成' : '已保存，首次成功生成后标记为已验证。'}
          </p>
          <MediaGeneration
            operations={[purpose]}
            endpoint={() => `/api/model/${model.modelId}/generate`}
            disabled={!model.enabled}
            onResult={result => {
              if (result.status === 'completed') setVerified(true);
            }}
          />
        </>
      ) : (
        <>
          <div className="flex flex-wrap gap-x-4 text-sm">
            {(
              [
                ['textOutput', '文本输出'],
                ['reasoning', '思考'],
                ['imageInput', '图片输入'],
                ['audioInput', '音频输入'],
              ] as const
            ).map(([key, label]) => (
              <span key={key}>
                {label} ·{' '}
                {
                  {
                    supported: '支持',
                    unsupported: '不支持',
                    unknown: '待验证',
                  }[capabilities?.[key] || 'unknown']
                }
              </span>
            ))}
          </div>
          {catalog ? (
            <p>
              使用自己的模型连接即可试用。{' '}
              <Link to="/management/model/personalModel">添加模型连接</Link>
            </p>
          ) : (
            <>
              {turns.length > 0 && (
                <div aria-live="polite" className="flex flex-col gap-3">
                  {turns.map((turn, index) => (
                    <div key={index}>
                      <p>
                        <strong>你</strong> · {turn.text}
                      </p>
                      {turn.files.map((file, index) => (
                        <span className="mr-2 text-sm" key={index}>
                          {file.name}
                        </span>
                      ))}
                      <p className="whitespace-pre-wrap">{turn.answer}</p>
                    </div>
                  ))}
                  <Button
                    size="small"
                    className="self-start"
                    disabled={busy}
                    onClick={() => setTurns([])}
                  >
                    清空试用记录
                  </Button>
                </div>
              )}
              <div
                className="flex flex-col gap-3"
                onDragOver={event => {
                  if (event.dataTransfer.types.includes('Files'))
                    event.preventDefault();
                }}
                onDrop={event => {
                  if (event.dataTransfer.files.length) {
                    event.preventDefault();
                    attach(event.dataTransfer.files);
                  }
                }}
                onPaste={event => {
                  if (event.clipboardData.files.length) {
                    event.preventDefault();
                    attach(event.clipboardData.files);
                  }
                }}
              >
                <label>
                  试用消息
                  <Input.TextArea
                    rows={2}
                    value={input}
                    maxLength={16000}
                    disabled={busy}
                    onChange={e => setInput(e.target.value)}
                  />
                </label>
                <label>
                  图片或音频（选填）{' '}
                  <input
                    type="file"
                    multiple
                    accept={mediaAccept}
                    disabled={busy}
                    onChange={e => {
                      attach(e.target.files);
                      e.target.value = '';
                    }}
                  />
                </label>
                {files.map((file, index) => (
                  <div key={index}>
                    {file.name}{' '}
                    <Button
                      size="small"
                      disabled={busy}
                      aria-label={`移除 ${file.name}`}
                      onClick={() =>
                        setFiles(current =>
                          current.filter((_, i) => i !== index)
                        )
                      }
                    >
                      移除
                    </Button>
                  </div>
                ))}
              </div>
              {files.some(file => fileCapability(file) !== 'supported') && (
                <p role="status">
                  {unsupported
                    ? '当前模型不支持此附件格式，请更换附件。'
                    : '该输入能力尚待验证，发送样例后可查看结果。'}
                </p>
              )}
              <Button
                className="self-start"
                type="primary"
                loading={busy}
                disabled={
                  Boolean(unsupported) || !input.trim() || !model.enabled
                }
                onClick={() => void test()}
              >
                发送试用消息
              </Button>
              {error && <Alert type="error" showIcon message={error} />}
            </>
          )}
        </>
      )}
    </section>
  );
}
