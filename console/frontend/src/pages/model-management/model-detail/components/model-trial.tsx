import { Link } from 'react-router-dom';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isCancel } from 'axios';
import { Alert, Button, Input } from 'antd';
import {
  CloseOutlined,
  DeleteOutlined,
  ExperimentOutlined,
  PaperClipOutlined,
  SendOutlined,
} from '@ant-design/icons';
import type { ModelCapabilities, ModelInfo } from '@/types/model';
import { LLMSource } from '@/types/model';
import { getModelDetail } from '@/services/model';
import http from '@/utils/http';
import { MediaGeneration } from '@/components/media-generation';
import { mediaAccept } from '@/components/agent-media';
import styles from '../../model-workspace.module.scss';

const isAudioFile = (file: File): boolean => /\.(mp3|wav)$/i.test(file.name);

export type ModelIdentityShape = Partial<
  Pick<ModelInfo, 'modelId' | 'id' | 'llmSource' | 'operation' | 'modelType'>
>;

export interface ModelSyncMeta {
  requestSeq?: number;
  expectedModel?: ModelIdentityShape;
}

export const resolveModelId = (
  model: ModelIdentityShape | null | undefined
): number | undefined => {
  const raw = model?.modelId ?? model?.id;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
};

export const getModelIdentityKey = (
  model: ModelIdentityShape | null | undefined
): string => {
  const modelId = resolveModelId(model);
  const llmSource =
    typeof model?.llmSource === 'number' && Number.isFinite(model.llmSource)
      ? model.llmSource
      : '';
  const operation = model?.operation || 'chat';
  const modelType =
    typeof model?.modelType === 'number' && Number.isFinite(model.modelType)
      ? model.modelType
      : '';
  return `${llmSource}:${modelId ?? ''}:${operation}:${modelType}`;
};

export const matchesModelIdentity = (
  target: ModelIdentityShape | null | undefined,
  candidate: ModelIdentityShape | null | undefined
): boolean => {
  if (!target || !candidate) return false;
  const targetId = resolveModelId(target);
  const candidateId = resolveModelId(candidate);
  if (
    targetId === undefined ||
    candidateId === undefined ||
    targetId !== candidateId
  ) {
    return false;
  }
  if (
    target.llmSource !== undefined &&
    (candidate.llmSource === undefined ||
      target.llmSource !== candidate.llmSource)
  ) {
    return false;
  }
  if (
    target.operation !== undefined &&
    candidate.operation !== undefined &&
    target.operation !== candidate.operation
  ) {
    return false;
  }
  if (
    target.modelType !== undefined &&
    candidate.modelType !== undefined &&
    target.modelType !== candidate.modelType
  ) {
    return false;
  }
  return true;
};

type MediaModality = 'image' | 'audio';

const getUnsupportedModalities = (
  caps: ModelCapabilities | undefined,
  attachedFiles: File[]
): MediaModality[] =>
  (['image', 'audio'] as const).filter(kind => {
    const capKey = kind === 'image' ? 'imageInput' : 'audioInput';
    return (
      caps?.[capKey] === 'unsupported' &&
      attachedFiles.some(file =>
        kind === 'audio' ? isAudioFile(file) : !isAudioFile(file)
      )
    );
  });

const mergeModalities = (
  draftModalities: MediaModality[],
  historyModalities: MediaModality[]
): MediaModality[] =>
  (['image', 'audio'] as const).filter(
    kind => draftModalities.includes(kind) || historyModalities.includes(kind)
  );

const formatUnsupportedMessage = (
  draftModalities: MediaModality[],
  historyModalities: MediaModality[],
  t: (key: string) => string
): string => {
  const hasDraft = draftModalities.length > 0;
  const hasHistory = historyModalities.length > 0;
  if (!hasDraft && !hasHistory) return '';
  const modalities = mergeModalities(draftModalities, historyModalities);
  if (hasDraft && hasHistory) {
    return modalities.length === 2
      ? t('model.trialUnsupportedDraftAndHistoryMedia')
      : modalities[0] === 'image'
        ? t('model.trialUnsupportedDraftAndHistoryImage')
        : t('model.trialUnsupportedDraftAndHistoryAudio');
  }
  if (hasHistory) {
    return modalities.length === 2
      ? t('model.trialUnsupportedHistoryMedia')
      : modalities[0] === 'image'
        ? t('model.trialUnsupportedHistoryImage')
        : t('model.trialUnsupportedHistoryAudio');
  }
  return modalities.length === 2
    ? t('model.trialUnsupportedMedia')
    : modalities[0] === 'image'
      ? t('model.trialUnsupportedImage')
      : t('model.trialUnsupportedAudio');
};

const trialErrorMessage = (reason: unknown, fallback: string): string =>
  reason &&
  typeof reason === 'object' &&
  'message' in reason &&
  typeof reason.message === 'string' &&
  reason.message.trim()
    ? reason.message
    : fallback;

const trialErrorCode = (reason: unknown): number | undefined =>
  reason && typeof reason === 'object' && 'code' in reason
    ? Number(reason.code)
    : undefined;

export default function ModelTrial({
  model,
  onModelSync,
}: {
  model: ModelInfo;
  onModelSync?: (model: ModelInfo, meta?: ModelSyncMeta) => void;
}) {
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
  const purpose = model.operation || 'chat';
  const catalog = model.llmSource === LLMSource.OFFICIAL;
  const modelIdentityKey = getModelIdentityKey(model);
  const mountedRef = useRef(true);
  const modelIdentityRef = useRef(modelIdentityKey);
  const requestSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const previousIdentity = modelIdentityRef.current;
    modelIdentityRef.current = modelIdentityKey;
    if (previousIdentity !== modelIdentityKey) {
      requestSeqRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      setBusy(false);
      setError('');
      setCapabilities(model.capabilities);
    }
  }, [modelIdentityKey, model.capabilities]);

  useEffect(() => {
    setCapabilities(model.capabilities);
  }, [model.capabilities]);

  const activeHistoryTurns = turns.slice(-5);
  const activeHistoryFiles = activeHistoryTurns.flatMap(turn => turn.files);
  const draftUnsupportedModalities = getUnsupportedModalities(
    capabilities,
    files
  );
  const historyUnsupportedModalities = getUnsupportedModalities(
    capabilities,
    activeHistoryFiles
  );
  const hasDraftUnsupported = draftUnsupportedModalities.length > 0;
  const hasHistoryUnsupported = historyUnsupportedModalities.length > 0;
  const unsupported = hasDraftUnsupported || hasHistoryUnsupported;
  const unsupportedMessage = formatUnsupportedMessage(
    draftUnsupportedModalities,
    historyUnsupportedModalities,
    t
  );

  const clearHistory = (): void => {
    if (busy) return;
    setTurns([]);
    setError(currentError =>
      draftUnsupportedModalities.length > 0 &&
      (Boolean(currentError) || historyUnsupportedModalities.length > 0)
        ? formatUnsupportedMessage(draftUnsupportedModalities, [], t)
        : ''
    );
  };

  const clearHistoryAlertAction = (
    <Button
      size="small"
      icon={<DeleteOutlined />}
      disabled={busy}
      onClick={clearHistory}
    >
      {t('model.trialClearHistory')}
    </Button>
  );
  const showClearHistoryAlertAction =
    purpose === 'chat' && !catalog && hasHistoryUnsupported;

  const attach = (selected: FileList | null) => {
    if (!selected?.length || busy) return;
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
  const test = async () => {
    if (busy || !input.trim() || unsupported || catalog || !model.enabled)
      return;
    const text = input.trim();
    const submittedFiles = files;
    const submittedHistoryTurns = turns.slice(-5);
    const submittedHistoryFiles = submittedHistoryTurns.flatMap(
      turn => turn.files
    );
    const current = [
      ...submittedHistoryTurns,
      { text, files: submittedFiles, answer: '' },
    ];
    const size = current
      .flatMap(turn => turn.files)
      .reduce((sum, file) => sum + file.size, 0);
    if (size > 19 * 1024 * 1024) {
      setError(t('model.trialFileSizeLimit'));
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
    const requestSeq = ++requestSeqRef.current;
    const expectedModel: ModelIdentityShape = {
      id: model.id,
      modelId: model.modelId,
      llmSource: model.llmSource,
      operation: model.operation,
      modelType: model.modelType,
    };
    const expectedIdentityKey = getModelIdentityKey(expectedModel);
    const controller = new AbortController();
    abortControllerRef.current?.abort();
    abortControllerRef.current = controller;
    const isCurrentRequest = (): boolean =>
      mountedRef.current &&
      requestSeqRef.current === requestSeq &&
      modelIdentityRef.current === expectedIdentityKey;

    setBusy(true);
    setError('');
    try {
      const result = await http.post<
        unknown,
        { answer: string; capabilities: ModelCapabilities }
      >('/model/chat-trial', data, {
        timeout: 150000,
        headers: { 'Content-Type': 'multipart/form-data' },
        signal: controller.signal,
        suppressErrorToast: true,
      });
      if (!isCurrentRequest()) return;
      setTurns([
        ...turns.slice(-5),
        { text, files: submittedFiles, answer: result.answer },
      ]);
      setInput('');
      setFiles([]);
      setCapabilities(result.capabilities);
      if (result.capabilities) {
        onModelSync?.(
          {
            ...model,
            capabilities: result.capabilities,
          },
          { requestSeq, expectedModel }
        );
      }
    } catch (reason) {
      if (!isCurrentRequest() || isCancel(reason)) return;
      const rawMessage = trialErrorMessage(reason, t('model.trialFailed'));
      let feedbackMessage = rawMessage;
      if (
        trialErrorCode(reason) === 400 &&
        current.some(turn => turn.files.length > 0)
      ) {
        try {
          const refreshed = await getModelDetail(
            {
              modelId: model.modelId,
              llmSource: model.llmSource,
            },
            {
              signal: controller.signal,
              suppressErrorToast: true,
            }
          );
          if (!isCurrentRequest()) return;
          if (
            refreshed?.capabilities &&
            matchesModelIdentity(expectedModel, refreshed)
          ) {
            setCapabilities(refreshed.capabilities);
            onModelSync?.(refreshed, { requestSeq, expectedModel });
            const confirmedDraftUnsupported = getUnsupportedModalities(
              refreshed.capabilities,
              submittedFiles
            );
            const confirmedHistoryUnsupported = getUnsupportedModalities(
              refreshed.capabilities,
              submittedHistoryFiles
            );
            const nextUnsupportedMessage = formatUnsupportedMessage(
              confirmedDraftUnsupported,
              confirmedHistoryUnsupported,
              t
            );
            if (nextUnsupportedMessage) {
              feedbackMessage = nextUnsupportedMessage;
            }
          }
        } catch {
          if (!isCurrentRequest()) return;
          // Keep existing capabilities and raw error message if detail refresh fails.
        }
      }
      if (!isCurrentRequest()) return;
      setError(feedbackMessage);
    } finally {
      if (mountedRef.current && requestSeqRef.current === requestSeq) {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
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
        {purpose === 'chat' &&
          turns.length > 0 &&
          !showClearHistoryAlertAction && (
            <Button
              size="small"
              icon={<DeleteOutlined />}
              disabled={busy}
              onClick={clearHistory}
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
          message={t('model.trialModelDisabled')}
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
              <p>{t('model.trialCatalogHint')}</p>
              <Link to="/management/model/personalModel">
                <Button type="primary" size="small">
                  {t('model.trialAddConnection')}
                </Button>
              </Link>
            </div>
          ) : (
            <>
              {turns.length > 0 && (
                <div aria-live="polite" className={styles.chatFeed}>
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
              )}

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
                            const nextFiles = files.filter(
                              (_, i) => i !== index
                            );
                            setFiles(nextFiles);
                            const nextDraftUnsupported =
                              getUnsupportedModalities(capabilities, nextFiles);
                            if (
                              error &&
                              nextDraftUnsupported.length > 0 &&
                              !hasHistoryUnsupported
                            ) {
                              setError(
                                formatUnsupportedMessage(
                                  nextDraftUnsupported,
                                  [],
                                  t
                                )
                              );
                            } else {
                              setError('');
                            }
                          }}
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
                  placeholder={t('model.trialPlaceholder')}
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
                      {t('model.trialAttachMedia')}
                    </Button>
                    <span className={styles.composerHint}>
                      {t('model.trialAttachmentLimits')}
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
                    {t('model.trialSend')}
                  </Button>
                </div>
              </div>

              {error ? (
                <Alert
                  type="error"
                  showIcon
                  message={error}
                  action={
                    hasHistoryUnsupported ? clearHistoryAlertAction : undefined
                  }
                />
              ) : hasHistoryUnsupported ? (
                <Alert
                  type="error"
                  showIcon
                  message={unsupportedMessage}
                  action={clearHistoryAlertAction}
                />
              ) : hasDraftUnsupported ? (
                <p role="alert" className={styles.capabilityWarning}>
                  {unsupportedMessage}
                </p>
              ) : null}
            </>
          )}
        </div>
      )}
    </section>
  );
}
