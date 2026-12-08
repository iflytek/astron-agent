import { Link } from 'react-router-dom';
import { useRef, useState } from 'react';
import { Alert, Button, Input } from 'antd';
import {
  CheckCircleOutlined,
  CloseOutlined,
  DeleteOutlined,
  ExperimentOutlined,
  PaperClipOutlined,
  SendOutlined,
} from '@ant-design/icons';
import type { ModelCapabilities, ModelInfo } from '@/types/model';
import { LLMSource } from '@/types/model';
import http from '@/utils/http';
import { MediaGeneration } from '@/components/media-generation';
import { mediaAccept } from '@/components/agent-media';
import styles from '../../model-workspace.module.scss';

const CAPABILITY_LABELS = [
  ['textOutput', '文本输出'],
  ['reasoning', '深度思考'],
  ['imageInput', '图片输入'],
  ['audioInput', '音频输入'],
] as const;

const CAPABILITY_STATUS_TEXT = {
  supported: '支持',
  unsupported: '不支持',
  unknown: '待验证',
} as const;

export default function ModelTrial({ model }: { model: ModelInfo }) {
  const [input, setInput] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [turns, setTurns] = useState<
    Array<{ text: string; files: File[]; answer: string }>
  >([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [capabilities, setCapabilities] = useState(model.capabilities);
  const [verified, setVerified] = useState(Boolean(model.verifiedAt));
  const fileInputRef = useRef<HTMLInputElement | null>(null);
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
    if (busy || !input.trim() || unsupported || catalog || !model.enabled)
      return;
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
    <section className={styles.detailCard} aria-label="模型试用">
      <div className={styles.detailCardHeader}>
        <div className={styles.detailCardTitleGroup}>
          <ExperimentOutlined className={styles.detailCardIcon} />
          <h2>模型试用</h2>
          {purpose !== 'chat' && (
            <span
              className={
                verified ? styles.statusPillSuccess : styles.statusPillNeutral
              }
            >
              {verified && <CheckCircleOutlined />}
              {verified ? '已验证生成' : '首次生成后标记已验证'}
            </span>
          )}
        </div>
        {purpose === 'chat' && turns.length > 0 && (
          <Button
            size="small"
            icon={<DeleteOutlined />}
            disabled={busy}
            onClick={() => setTurns([])}
          >
            清空记录
          </Button>
        )}
      </div>

      {!catalog && !model.enabled && (
        <Alert
          className={styles.inlineNotice}
          type="warning"
          showIcon
          message="该模型当前未启用，请在模型列表启用后再进行在线试用。"
        />
      )}

      {purpose !== 'chat' ? (
        <MediaGeneration
          operation={purpose}
          modelId={model.modelId}
          disabled={!model.enabled}
          onVerified={setVerified}
        />
      ) : (
        <div className={styles.trialBody}>
          <div className={styles.capabilityGrid}>
            {CAPABILITY_LABELS.map(([key, label]) => {
              const state = capabilities?.[key] || 'unknown';
              const toneClass =
                state === 'supported'
                  ? styles.capabilitySupported
                  : state === 'unsupported'
                    ? styles.capabilityUnsupported
                    : styles.capabilityUnknown;
              return (
                <span
                  key={key}
                  className={`${styles.capabilityPill} ${toneClass}`}
                >
                  <span className={styles.capabilityDot} aria-hidden="true" />
                  <span>{label}</span>
                  <span className={styles.capabilityState}>
                    {CAPABILITY_STATUS_TEXT[state]}
                  </span>
                </span>
              );
            })}
          </div>

          {catalog ? (
            <div className={styles.catalogBanner}>
              <p>使用自己的模型连接即可在线对话与多模态能力验证。</p>
              <Link to="/management/model/personalModel">
                <Button type="primary" size="small">
                  添加模型连接
                </Button>
              </Link>
            </div>
          ) : (
            <>
              <div
                aria-live="polite"
                className={
                  turns.length > 0 ? styles.chatFeed : styles.chatFeedEmpty
                }
              >
                {turns.length === 0 ? (
                  <p>
                    输入消息开始测试模型响应，支持拖拽或粘贴图片与音频附件。
                  </p>
                ) : (
                  turns.map((turn, index) => (
                    <div key={index} className={styles.chatTurn}>
                      <div className={styles.chatUserRow}>
                        <div className={styles.chatUserBubble}>
                          {turn.files.length > 0 && (
                            <div className={styles.chatTurnFiles}>
                              {turn.files.map((file, fileIndex) => (
                                <span
                                  className={styles.chatFileBadge}
                                  key={fileIndex}
                                >
                                  <PaperClipOutlined />
                                  {file.name}
                                </span>
                              ))}
                            </div>
                          )}
                          <p className={styles.chatTurnText}>{turn.text}</p>
                        </div>
                      </div>
                      <div className={styles.chatAssistantRow}>
                        <div className={styles.chatAssistantBubble}>
                          <p className={styles.chatTurnText}>{turn.answer}</p>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div
                className={`${styles.chatComposer} ${
                  dragging ? styles.chatComposerDragging : ''
                }`}
                onDragOver={event => {
                  if (event.dataTransfer.types.includes('Files')) {
                    event.preventDefault();
                    setDragging(true);
                  }
                }}
                onDragLeave={event => {
                  if (
                    !event.currentTarget.contains(
                      event.relatedTarget as Node | null
                    )
                  ) {
                    setDragging(false);
                  }
                }}
                onDrop={event => {
                  setDragging(false);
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
                {files.length > 0 && (
                  <div className={styles.attachmentChips}>
                    {files.map((file, index) => (
                      <span key={index} className={styles.attachmentChip}>
                        <PaperClipOutlined />
                        <span className={styles.attachmentName}>
                          {file.name}
                        </span>
                        <button
                          type="button"
                          className={styles.attachmentRemove}
                          disabled={busy}
                          aria-label={`移除 ${file.name}`}
                          onClick={() =>
                            setFiles(current =>
                              current.filter((_, i) => i !== index)
                            )
                          }
                        >
                          <CloseOutlined />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                <Input.TextArea
                  rows={3}
                  value={input}
                  maxLength={16000}
                  disabled={busy}
                  variant="borderless"
                  placeholder="输入试用消息，支持粘贴或拖拽图片、音频文件…"
                  onChange={e => setInput(e.target.value)}
                  onPressEnter={e => {
                    if (
                      !e.shiftKey &&
                      !e.nativeEvent.isComposing &&
                      model.enabled
                    ) {
                      e.preventDefault();
                      void test();
                    }
                  }}
                />

                <div className={styles.chatComposerFooter}>
                  <div className={styles.chatComposerLeft}>
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      accept={mediaAccept}
                      disabled={busy}
                      className="hidden"
                      onChange={e => {
                        attach(e.target.files);
                        e.target.value = '';
                      }}
                    />
                    <Button
                      size="small"
                      icon={<PaperClipOutlined />}
                      disabled={busy}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      添加图片或音频
                    </Button>
                    <span className={styles.composerHint}>
                      支持 JPEG / PNG / WAV / MP3
                    </span>
                  </div>
                  <Button
                    type="primary"
                    icon={<SendOutlined />}
                    loading={busy}
                    disabled={
                      Boolean(unsupported) || !input.trim() || !model.enabled
                    }
                    onClick={() => void test()}
                  >
                    发送试用消息
                  </Button>
                </div>
              </div>

              {files.some(file => fileCapability(file) !== 'supported') && (
                <p role="status" className={styles.capabilityWarning}>
                  {unsupported
                    ? '当前模型不支持此附件格式，请更换附件。'
                    : '该输入能力尚待验证，发送样例后可查看结果。'}
                </p>
              )}
              {error && <Alert type="error" showIcon message={error} />}
            </>
          )}
        </div>
      )}
    </section>
  );
}
