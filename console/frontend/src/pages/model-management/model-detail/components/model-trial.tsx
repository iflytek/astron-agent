import { Link } from 'react-router-dom';
import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Input } from 'antd';
import {
  CloseOutlined,
  DeleteOutlined,
  ExperimentOutlined,
  PaperClipOutlined,
  SendOutlined,
} from '@ant-design/icons';
import { useTranslation } from 'react-i18next';
import type { ModelCapabilities, ModelInfo } from '@/types/model';
import { LLMSource } from '@/types/model';
import http from '@/utils/http';
import { getModelDetail } from '@/services/model';
import { MediaGeneration } from '@/components/media-generation';
import { mediaAccept } from '@/components/agent-media';
import styles from '../../model-workspace.module.scss';

function trialErrorMessage(reason: unknown, fallback: string): string {
  if (reason instanceof Error && reason.message) return reason.message;
  if (
    reason &&
    typeof reason === 'object' &&
    'message' in reason &&
    typeof reason.message === 'string' &&
    reason.message
  ) {
    return reason.message;
  }
  return fallback;
}

const ATTACHMENT_REJECTION_PATTERNS = [
  /模型明确拒绝了此输入类型/,
  /模型不支持此类输入/,
  /rejected\s+this\s+input\s+type|unsupported\s+(?:image|audio|media|attachment|input)/i,
];

function structuredRejectedKind(
  reason: unknown
): 'imageInput' | 'audioInput' | null {
  if (!reason || typeof reason !== 'object') return null;
  const value = (reason as Record<string, unknown>).unsupportedInput;
  if (value === 'image') return 'imageInput';
  if (value === 'audio') return 'audioInput';
  return null;
}

function isAttachmentRejectionError(reason: unknown, message: string): boolean {
  if (structuredRejectedKind(reason)) return true;
  if (reason && typeof reason === 'object') {
    const record = reason as Record<string, unknown>;
    const code = 'code' in record ? Number(record.code) : undefined;
    if (code !== undefined && !Number.isNaN(code) && code !== 400) {
      return false;
    }
  }
  return ATTACHMENT_REJECTION_PATTERNS.some(pattern => pattern.test(message));
}

function attachmentKindOf(file: File): 'audioInput' | 'imageInput' {
  return /\.(mp3|wav)$/i.test(file.name) ? 'audioInput' : 'imageInput';
}

export default function ModelTrial({ model }: { model: ModelInfo }) {
  const { t } = useTranslation();
  const [input, setInput] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [turns, setTurns] = useState<
    Array<{ text: string; files: File[]; answer: string }>
  >([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [capabilities, setCapabilities] = useState(model.capabilities);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mounted = useRef(true);
  const submitting = useRef(false);
  const syncSeq = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      submitting.current = false;
      syncSeq.current += 1;
    };
  }, []);
  useEffect(() => {
    setCapabilities(model.capabilities);
  }, [model.capabilities]);

  const purpose = model.operation || 'chat';
  const catalog = model.llmSource === LLMSource.OFFICIAL;
  const unsupportedKindsOf = (list: File[]): string[] =>
    Array.from(
      new Set(
        list.flatMap(file => {
          const kind = attachmentKindOf(file);
          if (capabilities?.[kind] !== 'unsupported') return [];
          return [
            kind === 'audioInput'
              ? t('model.trialKindAudio')
              : t('model.trialKindImage'),
          ];
        })
      )
    );
  const activeHistoryTurns = turns.slice(-5);
  const activeHistoryFiles = activeHistoryTurns.flatMap(turn => turn.files);
  const draftUnsupportedKinds = unsupportedKindsOf(files);
  const historyUnsupportedKinds = unsupportedKindsOf(activeHistoryFiles);
  const hasUnsupportedDraft = draftUnsupportedKinds.length > 0;
  const hasUnsupportedHistory = historyUnsupportedKinds.length > 0;
  const unsupported = hasUnsupportedDraft || hasUnsupportedHistory;
  const unsupportedNotice =
    hasUnsupportedDraft && hasUnsupportedHistory
      ? t('model.trialUnsupportedDraftAndHistoryAttachment', {
          kinds: Array.from(
            new Set([...draftUnsupportedKinds, ...historyUnsupportedKinds])
          ).join(t('model.trialKindSeparator')),
        })
      : hasUnsupportedDraft
        ? t('model.trialUnsupportedAttachment', {
            kinds: draftUnsupportedKinds.join(t('model.trialKindSeparator')),
          })
        : hasUnsupportedHistory
          ? t('model.trialUnsupportedHistoryAttachment', {
              kinds: historyUnsupportedKinds.join(
                t('model.trialKindSeparator')
              ),
            })
          : '';

  const attach = (selected: FileList | null) => {
    if (!selected?.length || busy || submitting.current) return;
    const additions = Array.from(selected);
    if (additions.some(item => !/\.(jpe?g|png|wav|mp3)$/i.test(item.name))) {
      setError(t('model.trialInvalidFileType'));
      return;
    }
    if (files.length + additions.length > 10) {
      setError(t('model.trialTooManyFiles'));
      return;
    }
    setFiles(current => [...current, ...additions]);
    setError('');
  };

  const syncCapabilitiesFromDetail = async (
    seq: number
  ): Promise<ModelCapabilities | null> => {
    try {
      const detail = await getModelDetail(
        {
          modelId: model.modelId,
          llmSource: model.llmSource,
        },
        { suppressErrorToast: true }
      );
      if (mounted.current && seq === syncSeq.current && detail?.capabilities) {
        setCapabilities(detail.capabilities);
        return detail.capabilities;
      }
      return null;
    } catch {
      return null;
    }
  };

  const test = async () => {
    if (
      busy ||
      submitting.current ||
      !input.trim() ||
      unsupported ||
      catalog ||
      !model.enabled
    )
      return;
    const text = input.trim();
    const sentFiles = files;
    const sentHistoryTurns = turns.slice(-5);
    const sentHistoryFiles = sentHistoryTurns.flatMap(turn => turn.files);
    const current = [
      ...sentHistoryTurns,
      { text, files: sentFiles, answer: '' },
    ];
    const size = current
      .flatMap(turn => turn.files)
      .reduce((sum, file) => sum + file.size, 0);
    if (size > 19 * 1024 * 1024) {
      setError(t('model.trialTotalSizeExceeded'));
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
    const seq = ++syncSeq.current;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await http.post<
        unknown,
        { answer: string; capabilities: ModelCapabilities }
      >('/model/chat-trial', data, {
        timeout: 150000,
        headers: { 'Content-Type': 'multipart/form-data' },
        suppressErrorToast: true,
      });
      if (!mounted.current || seq !== syncSeq.current) return;
      setTurns([
        ...sentHistoryTurns,
        { text, files: sentFiles, answer: result.answer },
      ]);
      setInput('');
      setFiles([]);
      setCapabilities(result.capabilities);
    } catch (reason) {
      if (!mounted.current || seq !== syncSeq.current) return;
      const rawMessage = trialErrorMessage(reason, t('model.trialFailed'));
      const hasSentDraftFiles = sentFiles.length > 0;
      const hasSentHistoryFiles = sentHistoryFiles.length > 0;
      const attachmentRejected =
        (hasSentDraftFiles || hasSentHistoryFiles) &&
        isAttachmentRejectionError(reason, rawMessage);
      setError(
        attachmentRejected
          ? hasSentDraftFiles && hasSentHistoryFiles
            ? t('model.trialRejectedDraftAndHistoryAttachment')
            : hasSentDraftFiles
              ? t('model.trialRejectedDraftAttachment')
              : t('model.trialRejectedHistoryAttachment')
          : rawMessage
      );
      if (attachmentRejected) {
        const sentKinds = Array.from(
          new Set([...sentHistoryFiles, ...sentFiles].map(attachmentKindOf))
        );
        const explicitKind = structuredRejectedKind(reason);
        const synced = await syncCapabilitiesFromDetail(seq);
        if (!mounted.current || seq !== syncSeq.current) return;
        const confirmedKind =
          explicitKind && sentKinds.includes(explicitKind)
            ? explicitKind
            : !synced && sentKinds.length === 1
              ? sentKinds[0]
              : null;
        if (confirmedKind && synced?.[confirmedKind] !== 'unsupported') {
          setCapabilities(current => ({
            ...(synced ?? current),
            [confirmedKind]: 'unsupported',
          }));
        }
      }
    } finally {
      if (mounted.current && seq === syncSeq.current) {
        submitting.current = false;
        setBusy(false);
      }
    }
  };

  return (
    <section className={styles.detailCard} aria-label={t('model.trialTitle')}>
      <div className={styles.detailCardHeader}>
        <div className={styles.detailCardTitleGroup}>
          <ExperimentOutlined className={styles.detailCardIcon} />
          <h2>{t('model.trialTitle')}</h2>
        </div>
        {purpose === 'chat' && turns.length > 0 && (
          <Button
            size="small"
            icon={<DeleteOutlined />}
            disabled={busy}
            onClick={() => {
              if (busy || submitting.current) return;
              setTurns([]);
              setError('');
            }}
          >
            {t('model.trialClearHistory')}
          </Button>
        )}
      </div>

      {!catalog && !model.enabled && (
        <Alert
          className={styles.inlineNotice}
          type="warning"
          showIcon
          message={t('model.trialDisabledNotice')}
        />
      )}

      {purpose !== 'chat' ? (
        <MediaGeneration
          operation={purpose}
          modelId={model.modelId}
          disabled={!model.enabled}
          onVerified={() => undefined}
        />
      ) : (
        <div className={styles.trialBody}>
          {catalog ? (
            <div className={styles.catalogBanner}>
              <p>{t('model.trialCatalogNotice')}</p>
              <Link to="/management/model/personalModel">
                <Button type="primary" size="small">
                  {t('model.trialAddConnection')}
                </Button>
              </Link>
            </div>
          ) : (
            <>
              <div
                aria-live="polite"
                aria-atomic={false}
                className={
                  turns.length > 0
                    ? styles.chatFeed
                    : styles.chatFeedEmptyRegion
                }
              >
                {turns.map((turn, index) => (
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
                ))}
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
                          aria-label={t('model.trialRemoveAttachment', {
                            name: file.name,
                          })}
                          onClick={() => {
                            if (busy || submitting.current) return;
                            setFiles(current =>
                              current.filter((_, i) => i !== index)
                            );
                            setError('');
                          }}
                        >
                          <CloseOutlined />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {unsupported && (
                  <p role="alert" className={styles.capabilityWarning}>
                    {unsupportedNotice}
                  </p>
                )}

                <Input.TextArea
                  rows={3}
                  value={input}
                  maxLength={16000}
                  disabled={busy}
                  variant="borderless"
                  aria-label={t('model.trialTitle')}
                  placeholder={t('model.trialMessagePlaceholder')}
                  onChange={e => setInput(e.target.value)}
                  onPressEnter={e => {
                    if (
                      !busy &&
                      !submitting.current &&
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
                      {t('model.trialAddAttachment')}
                    </Button>
                    <span className={styles.composerHint}>
                      {t('model.trialAttachmentLimitHint')}
                    </span>
                  </div>
                  <Button
                    type="primary"
                    icon={<SendOutlined />}
                    loading={busy}
                    disabled={
                      busy || unsupported || !input.trim() || !model.enabled
                    }
                    onClick={() => void test()}
                  >
                    {t('model.trialSendMessage')}
                  </Button>
                </div>
              </div>

              {error && <Alert type="error" showIcon message={error} />}
            </>
          )}
        </div>
      )}
    </section>
  );
}
