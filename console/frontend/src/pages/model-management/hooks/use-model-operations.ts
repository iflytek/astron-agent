import { useCallback, useEffect, useRef } from 'react';
import { message } from 'antd';
import {
  executeModelToggle,
  useModelContext,
  type ModelEnabledIdentity,
  type ToggleModelEnabledOptions,
} from '../context/model-context';
import { getAllModels } from '@/services/model';
import { shouldShowRequestError } from '@/utils/http-error';
import { ModelInfo, ModelType, ShelfStatus } from '@/types/model';

export type { ToggleModelEnabledOptions };

const getListErrorMessage = (error: unknown, fallback: string): string => {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (
    error &&
    typeof error === 'object' &&
    'message' in error &&
    typeof error.message === 'string' &&
    error.message
  ) {
    return error.message;
  }
  return fallback;
};

interface UseModelOperationsResult {
  refreshModels: () => Promise<void>;
  toggleModelEnabled: (
    model: ModelEnabledIdentity,
    enabled: boolean,
    options?: ToggleModelEnabledOptions
  ) => Promise<boolean>;
  setModels: (models: ModelInfo[]) => void;
  handleQuickFilter: () => void;
  handleCloseQuickFilter: () => void;
  handleCreateModel: () => void;
  handleEditModel: (modelId: number) => void;
  handleDeleteModel: (modelId: number) => void;
  handleCloseCreateModal: () => void;
  handleCloseDeleteModal: () => void;
  handleModelSaveSuccess: () => void;
  handleModelDeleteSuccess: () => void;
}

const getShelfFilterStorageKey = (modelType: ModelType): string =>
  modelType === 1 ? 'officialModelQueckFilter' : 'personalModelQueckFilter';

/**
 * 模型操作Hook
 * 负责模型的增删改查等基本操作
 */
export const useModelOperations = (
  modelType: ModelType = 1,
  spaceScope = '',
  getCurrentSpaceScope?: () => string
): UseModelOperationsResult => {
  const {
    state,
    actions,
    modelRequest,
    modelRequestSeq,
    pendingToggleKeys,
    registerRefreshHandler,
    toggleModelEnabled: contextToggleModelEnabled,
  } = useModelContext();
  const fallbackRequestSeq = useRef(0);
  const requestSeqRef = modelRequestSeq ?? fallbackRequestSeq;
  const fallbackPendingToggleKeys = useRef<Set<string>>(new Set());
  const pendingToggleKeysRef = pendingToggleKeys ?? fallbackPendingToggleKeys;
  const ownedRequest = useRef<AbortController | null>(null);
  const contextKey = `${modelType}:${spaceScope}`;
  const activeContextKey = useRef<string | null>(null);

  useEffect(() => {
    activeContextKey.current = contextKey;
    return (): void => {
      activeContextKey.current = null;
      ownedRequest.current?.abort();
      ownedRequest.current = null;
    };
  }, [contextKey]);

  const isActiveContext = useCallback(
    (): boolean =>
      activeContextKey.current === contextKey &&
      (!getCurrentSpaceScope || getCurrentSpaceScope() === spaceScope),
    [contextKey, spaceScope, getCurrentSpaceScope]
  );

  // 刷新模型列表
  const refreshModels = useCallback(async (): Promise<void> => {
    if (!isActiveContext()) return;
    modelRequest.current?.abort();
    const controller = new AbortController();
    const requestSeq = requestSeqRef.current + 1;
    requestSeqRef.current = requestSeq;
    modelRequest.current = controller;
    ownedRequest.current = controller;

    const isCurrentRequest = (): boolean =>
      !controller.signal.aborted &&
      requestSeqRef.current === requestSeq &&
      isActiveContext();

    try {
      actions.setLoading(true);
      actions.setError('');
      const records = await getAllModels(
        { type: modelType, filter: 0 },
        controller.signal
      );
      if (!isCurrentRequest()) return;

      actions.setModels(records);
      actions.setShelfOffModels(
        records.filter(m => m.shelfStatus === ShelfStatus.WAIT_OFF_SHELF)
      );
    } catch (error) {
      if (!isCurrentRequest()) return;
      const errMsg = getListErrorMessage(error, '模型列表加载失败');
      actions.setError(errMsg);
      if (shouldShowRequestError(error)) {
        message.error(errMsg);
      }
    } finally {
      if (isCurrentRequest()) actions.setLoading(false);
    }
  }, [modelType, actions, modelRequest, requestSeqRef, isActiveContext]);

  // 将当前挂载列表的刷新能力注册到模型管理共享路由上下文，以便返回列表后在途 toggle 结算时立即刷新
  useEffect(() => {
    if (!registerRefreshHandler) return;
    return registerRefreshHandler(refreshModels);
  }, [registerRefreshHandler, refreshModels]);

  // 切换模型启用/禁用状态（优先复用共享路由 Provider 的在途锁、状态收敛与错误提示）
  const toggleModelEnabled = useCallback(
    (
      model: ModelEnabledIdentity,
      enabled: boolean,
      options?: ToggleModelEnabledOptions
    ): Promise<boolean> =>
      contextToggleModelEnabled
        ? contextToggleModelEnabled(model, enabled, options)
        : executeModelToggle({
            model,
            enabled,
            options,
            isActiveContext,
            pendingToggleKeysRef,
            requestSeqRef,
            modelRequest,
            ownedRequest,
            setModelTogglePending: actions.setModelTogglePending,
            clearModelTogglePending: actions.clearModelTogglePending,
            updateModelEnabled: actions.updateModelEnabled,
            refreshModels,
          }),
    [
      contextToggleModelEnabled,
      isActiveContext,
      pendingToggleKeysRef,
      requestSeqRef,
      modelRequest,
      actions,
      refreshModels,
    ]
  );

  const handleQuickFilter = useCallback((): void => {
    actions.setShowShelfOnly(true);
    sessionStorage.setItem(getShelfFilterStorageKey(modelType), '1');
  }, [modelType, actions]);

  const handleCloseQuickFilter = useCallback((): void => {
    actions.setShowShelfOnly(false);
    sessionStorage.removeItem(getShelfFilterStorageKey(modelType));
  }, [modelType, actions]);

  const handleCreateModel = useCallback((): void => {
    actions.setCurrentEditModel(undefined);
    actions.setCreateModal(true);
  }, [actions]);

  const openModelModal = useCallback(
    (modelId: number, mode: 'edit' | 'delete'): void => {
      const model = state.models.find(m => m.id === modelId);
      if (!model) return;
      actions.setCurrentEditModel(model);
      if (mode === 'edit') {
        actions.setCreateModal(true);
      } else {
        actions.setDeleteModal(true);
      }
    },
    [state.models, actions]
  );

  const handleEditModel = useCallback(
    (modelId: number): void => openModelModal(modelId, 'edit'),
    [openModelModal]
  );

  const handleDeleteModel = useCallback(
    (modelId: number): void => openModelModal(modelId, 'delete'),
    [openModelModal]
  );

  const handleCloseCreateModal = useCallback((): void => {
    actions.setCreateModal(false);
    actions.setCurrentEditModel(undefined);
  }, [actions]);

  const handleCloseDeleteModal = useCallback((): void => {
    actions.setDeleteModal(false);
    actions.setCurrentEditModel(undefined);
  }, [actions]);

  const handleModelSaveSuccess = useCallback((): void => {
    handleCloseCreateModal();
    refreshModels();
  }, [handleCloseCreateModal, refreshModels]);

  const handleModelDeleteSuccess = useCallback((): void => {
    handleCloseDeleteModal();
    refreshModels();
  }, [handleCloseDeleteModal, refreshModels]);

  const setModels = useCallback(
    (models: ModelInfo[]): void => {
      actions.setModels(models);
    },
    [actions]
  );

  return {
    refreshModels,
    toggleModelEnabled,
    setModels,
    handleQuickFilter,
    handleCloseQuickFilter,
    handleCreateModel,
    handleEditModel,
    handleDeleteModel,
    handleCloseCreateModal,
    handleCloseDeleteModal,
    handleModelSaveSuccess,
    handleModelDeleteSuccess,
  };
};
