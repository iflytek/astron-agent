import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useParams, useSearchParams, useLocation } from 'react-router-dom';
import { isCancel } from 'axios';
import { Alert, Button, Skeleton } from 'antd';
import styles from '../model-workspace.module.scss';
import { getModelDetail } from '@/services/model';
import dayjs from 'dayjs';
import ModelDetailHeader from './components/model-detail-header';
import ModelInfoDisplay from './components/model-info-display';
import ModelTrial, {
  getModelIdentityKey,
  matchesModelIdentity,
  type ModelIdentityShape,
  type ModelSyncMeta,
} from './components/model-trial';
import ModelConfigSection from './components/model-config-section';
import {
  ModelInfo,
  CategoryNode,
  ModelConfigParam,
  LLMSource,
} from '@/types/model';
import {
  matchesModelEnabledIdentity,
  useOptionalModelContext,
  type ModelEnabledConfirmedEvent,
} from '../context/model-context';

import { v4 as uuid } from 'uuid';

// 辅助函数
function collectNames(nodes: CategoryNode[] = []): string[] {
  const res: string[] = [];
  function dfs(list: CategoryNode[]): void {
    list.forEach(item => {
      res.push(item.name);
      if (item.children?.length) {
        dfs(item.children);
      }
    });
  }
  dfs(nodes);
  return res;
}

const formatDate = (d: Date): string => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

const maskKey = (key = ''): string =>
  key.length <= 8
    ? key.replace(/./g, '*') // 太短直接全打码
    : `${key.slice(0, 4)}******${key.slice(-4)}`;

function index(): React.JSX.Element {
  const { state } = useLocation();
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const llmSource = searchParams.get('llmSource');
  const modelIcon = searchParams.get('modelIcon');
  const [detailState, setDetailState] = useState<{
    model: ModelInfo | null;
    sessionId: number;
  }>({ model: null, sessionId: 0 });
  const modelDetail = detailState.model;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);

  /* 控制提示框是否已手动关闭 */
  const [closed, setClosed] = useState(false);

  const model = state?.model;

  const bottomTexts = state?.bottomTexts || [];

  const [modelParams, setModelParams] = useState<ModelConfigParam[]>([]);

  const modelContext = useOptionalModelContext();
  const providerSpaceScope = modelContext?.spaceScope;
  const subscribeModelEnabledConfirmed =
    modelContext?.subscribeModelEnabledConfirmed;

  const mountedRef = useRef(true);
  const detailSessionRef = useRef(0);
  const activeContextRef = useRef<{
    sessionId: number;
    spaceScope?: string;
    loaded: boolean;
    identity: ModelIdentityShape | null;
    latestSyncSeq: number;
    latestEnabledConfirmSeq: number;
    pendingEnabledConfirmations: ModelEnabledConfirmedEvent[];
  }>({
    sessionId: 0,
    spaceScope: undefined,
    loaded: false,
    identity: null,
    latestSyncSeq: 0,
    latestEnabledConfirmSeq: 0,
    pendingEnabledConfirmations: [],
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      detailSessionRef.current += 1;
      activeContextRef.current = {
        sessionId: detailSessionRef.current,
        spaceScope: undefined,
        loaded: false,
        identity: null,
        latestSyncSeq: 0,
        latestEnabledConfirmSeq: 0,
        pendingEnabledConfirmations: [],
      };
    };
  }, []);

  useEffect(() => {
    if (!subscribeModelEnabledConfirmed) return;
    return subscribeModelEnabledConfirmed(event => {
      if (!mountedRef.current) return;
      const activeContext = activeContextRef.current;
      if (
        activeContext.sessionId === 0 ||
        activeContext.sessionId !== detailSessionRef.current
      ) {
        return;
      }
      if (
        event.spaceScope !== providerSpaceScope ||
        activeContext.spaceScope !== providerSpaceScope
      ) {
        return;
      }
      if (event.confirmSeq <= activeContext.latestEnabledConfirmSeq) {
        return;
      }
      activeContext.latestEnabledConfirmSeq = event.confirmSeq;
      if (!activeContext.loaded) {
        activeContext.pendingEnabledConfirmations.push(event);
      }

      setDetailState(current => {
        if (
          current.sessionId !== activeContext.sessionId ||
          !current.model ||
          !matchesModelEnabledIdentity(current.model, event.model)
        ) {
          return current;
        }
        if (current.model.enabled === event.enabled) {
          return current;
        }
        return {
          sessionId: current.sessionId,
          model: {
            ...current.model,
            enabled: event.enabled,
          },
        };
      });
    });
  }, [subscribeModelEnabledConfirmed, providerSpaceScope]);

  useEffect(() => {
    let active = true;
    const sessionId = ++detailSessionRef.current;
    const controller = new AbortController();
    const parsedModelId = id ? parseInt(id, 10) : undefined;
    const parsedLlmSource =
      llmSource !== null && llmSource !== ''
        ? parseInt(llmSource, 10)
        : undefined;
    const requestedIdentity: ModelIdentityShape = {
      modelId: Number.isFinite(parsedModelId) ? parsedModelId : undefined,
      llmSource: Number.isFinite(parsedLlmSource) ? parsedLlmSource : undefined,
    };

    activeContextRef.current = {
      sessionId,
      spaceScope: providerSpaceScope,
      loaded: false,
      identity: requestedIdentity,
      latestSyncSeq: 0,
      latestEnabledConfirmSeq: 0,
      pendingEnabledConfirmations: [],
    };
    setLoading(true);
    setError('');
    setDetailState({ model: null, sessionId: 0 });
    setModelParams([]);
    const params = {
      modelId: requestedIdentity.modelId,
      llmSource: requestedIdentity.llmSource,
    };

    const isCurrentSession = (): boolean =>
      active && mountedRef.current && detailSessionRef.current === sessionId;

    getModelDetail(params, { signal: controller.signal })
      .then(data => {
        if (!isCurrentSession()) return;
        if (!data) throw new Error('未找到该模型');
        if (
          requestedIdentity.modelId !== undefined &&
          !matchesModelIdentity(requestedIdentity, data)
        ) {
          return;
        }
        const confirmedEnabled =
          activeContextRef.current.pendingEnabledConfirmations
            .filter(
              event =>
                event.spaceScope === providerSpaceScope &&
                matchesModelEnabledIdentity(data, event.model)
            )
            .at(-1)?.enabled;
        const formattedDetail: ModelInfo = {
          ...data,
          enabled: confirmedEnabled ?? data.enabled,
          updateTime: data?.updateTime
            ? dayjs(data.updateTime).format('YYYY-MM-DD HH:mm:ss')
            : '',
        };
        activeContextRef.current = {
          sessionId,
          spaceScope: providerSpaceScope,
          loaded: true,
          identity: {
            id: data.id,
            modelId: data.modelId,
            llmSource: data.llmSource,
            operation: data.operation,
            modelType: data.modelType,
          },
          latestSyncSeq: 0,
          latestEnabledConfirmSeq:
            activeContextRef.current.latestEnabledConfirmSeq,
          pendingEnabledConfirmations: [],
        };
        setDetailState({ model: formattedDetail, sessionId });

        if (data?.llmSource === LLMSource.CUSTOM) {
          setModelParams(
            (data.config ? JSON.parse(data.config) : [])?.map(
              (item: ModelConfigParam) => ({
                ...item,
                id: uuid(),
                min: item?.constraintContent?.[0]?.name,
                max: item?.constraintContent?.[1]?.name,
              })
            )
          );
        }
      })
      .catch((err: unknown) => {
        if (!isCurrentSession() || isCancel(err)) return;
        setError(err instanceof Error ? err.message : '模型详情加载失败');
      })
      .finally(() => {
        if (isCurrentSession()) setLoading(false);
      });
    return (): void => {
      active = false;
      controller.abort();
      detailSessionRef.current += 1;
      activeContextRef.current = {
        sessionId: detailSessionRef.current,
        spaceScope: undefined,
        loaded: false,
        identity: null,
        latestSyncSeq: 0,
        latestEnabledConfirmSeq: 0,
        pendingEnabledConfirmations: [],
      };
    };
  }, [id, llmSource, revision, providerSpaceScope]);

  const createModelSyncHandler = useCallback(
    (boundSessionId: number, boundModel: ModelInfo) =>
      (next: ModelInfo, meta?: ModelSyncMeta): void => {
        if (!mountedRef.current) return;
        const activeContext = activeContextRef.current;
        if (
          detailSessionRef.current !== boundSessionId ||
          activeContext.sessionId !== boundSessionId
        ) {
          return;
        }
        if (
          meta?.expectedModel &&
          !matchesModelIdentity(activeContext.identity, meta.expectedModel)
        ) {
          return;
        }
        if (
          !matchesModelIdentity(boundModel, next) ||
          !matchesModelIdentity(activeContext.identity, next)
        ) {
          return;
        }
        if (
          typeof meta?.requestSeq === 'number' &&
          meta.requestSeq <= activeContext.latestSyncSeq
        ) {
          return;
        }
        if (typeof meta?.requestSeq === 'number') {
          activeContext.latestSyncSeq = meta.requestSeq;
        }
        setDetailState(current => {
          if (
            current.sessionId !== boundSessionId ||
            !current.model ||
            !matchesModelIdentity(current.model, next)
          ) {
            return current;
          }
          return {
            sessionId: current.sessionId,
            model: {
              ...current.model,
              capabilities: next.capabilities,
              verifiedAt:
                next.verifiedAt !== undefined
                  ? next.verifiedAt
                  : current.model.verifiedAt,
            },
          };
        });
      },
    []
  );

  const modelCategoryTags = useMemo(() => {
    const tags: string[] = [];
    ['modelCategory'].forEach(key => {
      let categoryTree: CategoryNode[] = [];
      if (model && model.categoryTree) {
        categoryTree = model.categoryTree;
      } else if (modelDetail?.categoryTree) {
        categoryTree = modelDetail.categoryTree;
      }
      const node = categoryTree?.find((n: CategoryNode) => n.key === key);
      if (node) {
        tags.push(...collectNames(node.children));
      }
    });
    return tags.filter((v, i, arr) => arr.indexOf(v) === i);
  }, [modelDetail, model]);

  const modelScenarioTags = useMemo(() => {
    const tags: string[] = [];
    ['modelScenario'].forEach(key => {
      let categoryTree: CategoryNode[] = [];
      if (model && model.categoryTree) {
        categoryTree = model.categoryTree;
      } else if (modelDetail?.categoryTree) {
        categoryTree = modelDetail.categoryTree;
      }
      const node = categoryTree?.find((n: CategoryNode) => n.key === key);
      if (node) {
        tags.push(...collectNames(node.children));
      }
    });
    return tags.filter((v, i, arr) => arr.indexOf(v) === i);
  }, [modelDetail, model]);

  const isCustomModel = modelDetail?.llmSource === LLMSource.CUSTOM;

  return (
    <div className={`${styles.page} ${styles.detailPage}`}>
      <div className={styles.detailInner}>
        <ModelDetailHeader
          modelDetail={modelDetail}
          closed={closed}
          setClosed={setClosed}
          formatDate={formatDate}
        />
        {loading ? (
          <div className={styles.detailCard}>
            <Skeleton active paragraph={{ rows: 8 }} />
          </div>
        ) : error ? (
          <Alert
            className={styles.feedback}
            type="error"
            showIcon
            message="模型详情加载失败"
            description={error}
            action={
              <Button onClick={() => setRevision(value => value + 1)}>
                重试
              </Button>
            }
          />
        ) : (
          <div className={styles.detail}>
            <ModelInfoDisplay
              modelDetail={modelDetail}
              modelIcon={modelIcon}
              modelCategoryTags={modelCategoryTags}
              modelScenarioTags={modelScenarioTags}
              bottomTexts={bottomTexts}
              llmSource={llmSource}
            />

            <div
              className={
                isCustomModel
                  ? styles.detailWorkspaceGrid
                  : styles.detailWorkspaceSingle
              }
            >
              {modelDetail && (
                <ModelTrial
                  key={getModelIdentityKey(modelDetail)}
                  model={modelDetail}
                  onModelSync={createModelSyncHandler(
                    detailState.sessionId,
                    modelDetail
                  )}
                />
              )}
              <ModelConfigSection
                modelDetail={modelDetail}
                modelParams={modelParams}
                maskKey={maskKey}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default memo(index);
