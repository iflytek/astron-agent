import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useReducer,
  useMemo,
  useRef,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { isCancel } from 'axios';
import { message } from 'antd';
import { Outlet } from 'react-router-dom';
import { enabledModelAPI } from '@/services/model';
import useSpaceStore from '@/store/space-store';
import { ModelInfo, CategoryNode } from '@/types/model';

export type ModelEnabledIdentity = Pick<ModelInfo, 'id' | 'llmSource'> & {
  modelId?: ModelInfo['modelId'];
};

export interface ToggleModelEnabledOptions {
  successMessage?: string;
}

export interface ModelEnabledConfirmedEvent {
  model: ModelEnabledIdentity;
  enabled: boolean;
  spaceScope: string;
  confirmSeq: number;
}

export const getModelIdentityKey = (model: ModelEnabledIdentity): string =>
  `${model.id}:${model.modelId ?? ''}:${model.llmSource}`;

export const matchesModelEnabledIdentity = (
  target:
    | Partial<Pick<ModelInfo, 'id' | 'modelId' | 'llmSource'>>
    | null
    | undefined,
  candidate:
    | Partial<Pick<ModelInfo, 'id' | 'modelId' | 'llmSource'>>
    | null
    | undefined
): boolean => {
  if (!target || !candidate) {
    return false;
  }
  if (
    typeof target.llmSource !== 'number' ||
    !Number.isFinite(target.llmSource) ||
    typeof candidate.llmSource !== 'number' ||
    !Number.isFinite(candidate.llmSource) ||
    target.llmSource !== candidate.llmSource
  ) {
    return false;
  }
  const targetHasId =
    typeof target.id === 'number' && Number.isFinite(target.id);
  const candidateHasId =
    typeof candidate.id === 'number' && Number.isFinite(candidate.id);
  const targetHasModelId =
    typeof target.modelId === 'number' && Number.isFinite(target.modelId);
  const candidateHasModelId =
    typeof candidate.modelId === 'number' && Number.isFinite(candidate.modelId);

  if (targetHasId && candidateHasId && target.id !== candidate.id) {
    return false;
  }
  if (
    targetHasModelId &&
    candidateHasModelId &&
    target.modelId !== candidate.modelId
  ) {
    return false;
  }
  const targetResolvedId = targetHasModelId
    ? target.modelId
    : targetHasId
      ? target.id
      : undefined;
  const candidateResolvedId = candidateHasModelId
    ? candidate.modelId
    : candidateHasId
      ? candidate.id
      : undefined;
  if (
    targetResolvedId === undefined ||
    candidateResolvedId === undefined ||
    targetResolvedId !== candidateResolvedId
  ) {
    return false;
  }
  return true;
};

export const formatModelSpaceScope = (
  enterpriseId?: string,
  spaceId?: string
): string => `${enterpriseId || ''}:${spaceId || ''}`;

const GLOBAL_HANDLED_TOGGLE_CODES = new Set([
  101, // HTTP 401 login redirect
  10003, // 24h ban toast + redirect
  10004, // permanent ban redirect
  80000, // login redirect
  80001, // space not found toast + redirect
  80004, // space not found toast + redirect
  90000, // login redirect
  99900, // spark account cancellation redirect
]);

const getErrorStringField = (
  error: unknown,
  field: 'message' | 'desc'
): string => {
  if (error && typeof error === 'object' && field in error) {
    const value = (error as Record<string, unknown>)[field];
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
  }
  return '';
};

export const getModelRequestErrorMessage = (
  error: unknown,
  fallback: string
): string => {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return (
    getErrorStringField(error, 'message') ||
    getErrorStringField(error, 'desc') ||
    fallback
  );
};

export const shouldShowSuppressedToggleError = (error: unknown): boolean => {
  if (isCancel(error)) {
    return false;
  }
  if (error && typeof error === 'object') {
    const code =
      'code' in error && typeof error.code === 'number'
        ? error.code
        : undefined;
    if (code !== undefined && GLOBAL_HANDLED_TOGGLE_CODES.has(code)) {
      return false;
    }
    const errMessage = getErrorStringField(error, 'message');
    const errDesc = getErrorStringField(error, 'desc');
    if (errMessage === '空间不存在' || errDesc === '空间不存在') {
      return false;
    }
  }
  return true;
};

export interface ExecuteModelToggleParams {
  model: ModelEnabledIdentity;
  enabled: boolean;
  options?: ToggleModelEnabledOptions;
  isActiveContext: () => boolean;
  pendingToggleKeysRef: MutableRefObject<Set<string>>;
  requestSeqRef: MutableRefObject<number>;
  modelRequest: MutableRefObject<AbortController | null>;
  ownedRequest?: MutableRefObject<AbortController | null>;
  setModelTogglePending?: (modelKey: string, enabled: boolean) => void;
  clearModelTogglePending?: (modelKey: string) => void;
  updateModelEnabled?: (model: ModelEnabledIdentity, enabled: boolean) => void;
  onModelEnabledConfirmed?: (
    model: ModelEnabledIdentity,
    enabled: boolean
  ) => void;
  refreshModels?: () => Promise<void> | void;
}

export const executeModelToggle = async ({
  model,
  enabled,
  options,
  isActiveContext,
  pendingToggleKeysRef,
  requestSeqRef,
  modelRequest,
  ownedRequest,
  setModelTogglePending,
  clearModelTogglePending,
  updateModelEnabled,
  onModelEnabledConfirmed,
  refreshModels,
}: ExecuteModelToggleParams): Promise<boolean> => {
  if (!isActiveContext()) {
    return false;
  }

  const modelKey = getModelIdentityKey(model);
  if (pendingToggleKeysRef.current.has(modelKey)) {
    return false;
  }

  pendingToggleKeysRef.current.add(modelKey);
  setModelTogglePending?.(modelKey, enabled);

  try {
    await enabledModelAPI(
      model.id,
      model.llmSource,
      enabled ? 'enable' : 'disable',
      { suppressErrorToast: true }
    );
    pendingToggleKeysRef.current.delete(modelKey);
    if (!isActiveContext()) {
      return false;
    }

    requestSeqRef.current += 1;
    modelRequest.current?.abort();
    modelRequest.current = null;
    if (ownedRequest?.current) {
      ownedRequest.current.abort();
      ownedRequest.current = null;
    }
    clearModelTogglePending?.(modelKey);
    updateModelEnabled?.(model, enabled);
    onModelEnabledConfirmed?.(model, enabled);
    message.success(
      options?.successMessage ?? (enabled ? '模型启用成功' : '模型禁用成功')
    );
    void refreshModels?.();
    return true;
  } catch (error: unknown) {
    pendingToggleKeysRef.current.delete(modelKey);
    if (!isActiveContext()) {
      return false;
    }

    clearModelTogglePending?.(modelKey);
    if (shouldShowSuppressedToggleError(error)) {
      message.error(getModelRequestErrorMessage(error, '操作失败，请稍后重试'));
    }
    return false;
  }
};

// 定义状态类型
interface ModelState {
  // 模型数据相关
  models: ModelInfo[];
  pendingModelToggles: Record<string, boolean>;
  categoryList: CategoryNode[];
  loading: boolean;
  error: string;
  shelfOffModels: ModelInfo[];

  // 筛选状态
  checkedLeaves: CategoryNode[];
  contextLength?: number;
  contextMaxLength?: number;
  searchInput: string;
  providerFilter: string;
  showShelfOnly: boolean;

  // UI状态
  createModalOpen: boolean;
  deleteModalOpen: boolean;
  currentEditModel?: ModelInfo;
}

// 定义Action类型
type ModelAction =
  | { type: 'SET_MODELS'; payload: ModelInfo[] }
  | {
      type: 'UPDATE_MODEL_ENABLED';
      payload: { model: ModelEnabledIdentity; enabled: boolean };
    }
  | {
      type: 'SET_MODEL_TOGGLE_PENDING';
      payload: { modelKey: string; enabled: boolean };
    }
  | {
      type: 'CLEAR_MODEL_TOGGLE_PENDING';
      payload: { modelKey: string };
    }
  | { type: 'SET_CATEGORY_LIST'; payload: CategoryNode[] }
  | { type: 'SET_LOADING'; payload: boolean }
  | { type: 'SET_ERROR'; payload: string }
  | { type: 'SET_SHELF_OFF_MODELS'; payload: ModelInfo[] }
  | { type: 'SET_CHECKED_LEAVES'; payload: CategoryNode[] }
  | { type: 'SET_CONTEXT_LENGTH'; payload?: number }
  | { type: 'SET_CONTEXT_MAX_LENGTH'; payload: number }
  | { type: 'SET_SEARCH_INPUT'; payload: string }
  | { type: 'SET_PROVIDER_FILTER'; payload: string }
  | { type: 'SET_SHOW_SHELF_ONLY'; payload: boolean }
  | { type: 'SET_CREATE_MODAL'; payload: boolean }
  | { type: 'SET_DELETE_MODAL'; payload: boolean }
  | { type: 'SET_CURRENT_EDIT_MODEL'; payload?: ModelInfo }
  | { type: 'RESET_STATE' };

// 初始状态
const initialState: ModelState = {
  models: [],
  pendingModelToggles: {},
  categoryList: [],
  loading: true,
  error: '',
  shelfOffModels: [],
  checkedLeaves: [],
  contextLength: undefined,
  contextMaxLength: 100,
  searchInput: '',
  providerFilter: '',
  showShelfOnly: false,
  createModalOpen: false,
  deleteModalOpen: false,
  currentEditModel: undefined,
};

// Reducer
const modelReducer = (state: ModelState, action: ModelAction): ModelState => {
  switch (action.type) {
    case 'SET_MODELS':
      return { ...state, models: action.payload };
    case 'UPDATE_MODEL_ENABLED': {
      const targetKey = getModelIdentityKey(action.payload.model);
      const patchList = (list: ModelInfo[]): ModelInfo[] => {
        let changed = false;
        const next = list.map(item => {
          if (
            getModelIdentityKey(item) !== targetKey ||
            item.enabled === action.payload.enabled
          ) {
            return item;
          }
          changed = true;
          return { ...item, enabled: action.payload.enabled };
        });
        return changed ? next : list;
      };

      const nextModels = patchList(state.models);
      const nextShelfOffModels = patchList(state.shelfOffModels);
      const nextCurrentEditModel =
        state.currentEditModel &&
        getModelIdentityKey(state.currentEditModel) === targetKey &&
        state.currentEditModel.enabled !== action.payload.enabled
          ? { ...state.currentEditModel, enabled: action.payload.enabled }
          : state.currentEditModel;

      if (
        nextModels === state.models &&
        nextShelfOffModels === state.shelfOffModels &&
        nextCurrentEditModel === state.currentEditModel
      ) {
        return state;
      }

      return {
        ...state,
        models: nextModels,
        shelfOffModels: nextShelfOffModels,
        currentEditModel: nextCurrentEditModel,
      };
    }
    case 'SET_MODEL_TOGGLE_PENDING':
      if (
        state.pendingModelToggles[action.payload.modelKey] ===
        action.payload.enabled
      ) {
        return state;
      }
      return {
        ...state,
        pendingModelToggles: {
          ...state.pendingModelToggles,
          [action.payload.modelKey]: action.payload.enabled,
        },
      };
    case 'CLEAR_MODEL_TOGGLE_PENDING': {
      if (!(action.payload.modelKey in state.pendingModelToggles)) {
        return state;
      }
      const nextPendingModelToggles = { ...state.pendingModelToggles };
      delete nextPendingModelToggles[action.payload.modelKey];
      return {
        ...state,
        pendingModelToggles: nextPendingModelToggles,
      };
    }
    case 'SET_CATEGORY_LIST':
      return { ...state, categoryList: action.payload };
    case 'SET_ERROR':
      return { ...state, error: action.payload };
    case 'SET_LOADING':
      return { ...state, loading: action.payload };
    case 'SET_SHELF_OFF_MODELS':
      return { ...state, shelfOffModels: action.payload };
    case 'SET_CHECKED_LEAVES':
      return { ...state, checkedLeaves: action.payload };
    case 'SET_CONTEXT_LENGTH':
      return { ...state, contextLength: action.payload };
    case 'SET_CONTEXT_MAX_LENGTH':
      return { ...state, contextMaxLength: action.payload };
    case 'SET_SEARCH_INPUT':
      return { ...state, searchInput: action.payload };
    case 'SET_PROVIDER_FILTER':
      return { ...state, providerFilter: action.payload };
    case 'SET_SHOW_SHELF_ONLY':
      return { ...state, showShelfOnly: action.payload };
    case 'SET_CREATE_MODAL':
      return { ...state, createModalOpen: action.payload };
    case 'SET_DELETE_MODAL':
      return { ...state, deleteModalOpen: action.payload };
    case 'SET_CURRENT_EDIT_MODEL':
      return { ...state, currentEditModel: action.payload };
    case 'RESET_STATE':
      return initialState;
    default:
      return state;
  }
};

// Context类型定义
interface ModelContextValue {
  spaceScope?: string;
  modelRequest: React.MutableRefObject<AbortController | null>;
  modelRequestSeq?: React.MutableRefObject<number>;
  pendingToggleKeys?: React.MutableRefObject<Set<string>>;
  registerRefreshHandler?: (handler: () => Promise<void>) => () => void;
  subscribeModelEnabledConfirmed?: (
    listener: (event: ModelEnabledConfirmedEvent) => void
  ) => () => void;
  toggleModelEnabled?: (
    model: ModelEnabledIdentity,
    enabled: boolean,
    options?: ToggleModelEnabledOptions
  ) => Promise<boolean>;
  state: ModelState;
  actions: {
    setModels: (models: ModelInfo[]) => void;
    updateModelEnabled?: (
      model: ModelEnabledIdentity,
      enabled: boolean
    ) => void;
    setModelTogglePending?: (modelKey: string, enabled: boolean) => void;
    clearModelTogglePending?: (modelKey: string) => void;
    setCategoryList: (categories: CategoryNode[]) => void;
    setLoading: (loading: boolean) => void;
    setError: (error: string) => void;
    setShelfOffModels: (models: ModelInfo[]) => void;
    setCheckedLeaves: (leaves: CategoryNode[]) => void;
    setContextLength: (length?: number) => void;
    setContextMaxLength: (length: number) => void;
    setSearchInput: (input: string) => void;
    setProviderFilter: (provider: string) => void;
    setShowShelfOnly: (show: boolean) => void;
    setCreateModal: (open: boolean) => void;
    setDeleteModal: (open: boolean) => void;
    setCurrentEditModel: (model?: ModelInfo) => void;
    resetState: () => void;
    refreshModels?: () => void; // 用于模态框回调
  };
}

// 创建Context
const ModelContext = createContext<ModelContextValue | undefined>(undefined);

// Provider组件
interface ModelProviderProps {
  children: ReactNode;
  spaceScope?: string;
  getCurrentSpaceScope?: () => string;
}

export const ModelProvider: React.FC<ModelProviderProps> = ({
  children,
  spaceScope = '',
  getCurrentSpaceScope,
}) => {
  const [state, dispatch] = useReducer(modelReducer, initialState);
  // Initialization and modal/card refreshes share one active list request.
  const modelRequest = useRef<AbortController | null>(null);
  const modelRequestSeq = useRef(0);
  const pendingToggleKeys = useRef<Set<string>>(new Set());
  const refreshHandlers = useRef<Set<() => Promise<void>>>(new Set());
  const enabledConfirmSeq = useRef(0);
  const enabledConfirmListeners = useRef<
    Set<(event: ModelEnabledConfirmedEvent) => void>
  >(new Set());
  const activeScopeRef = useRef<string | null>(spaceScope);

  useEffect(() => {
    activeScopeRef.current = spaceScope;
    return (): void => {
      activeScopeRef.current = null;
      modelRequest.current?.abort();
      modelRequest.current = null;
    };
  }, [spaceScope]);

  const isActiveProvider = useCallback(
    (): boolean =>
      activeScopeRef.current === spaceScope &&
      (!getCurrentSpaceScope || getCurrentSpaceScope() === spaceScope),
    [spaceScope, getCurrentSpaceScope]
  );

  const registerRefreshHandler = useCallback(
    (handler: () => Promise<void>): (() => void) => {
      refreshHandlers.current.add(handler);
      return (): void => {
        refreshHandlers.current.delete(handler);
      };
    },
    []
  );

  const triggerActiveRefresh = useCallback((): void => {
    const latestRefresh = Array.from(refreshHandlers.current).at(-1);
    if (latestRefresh) {
      void latestRefresh();
    }
  }, []);

  const subscribeModelEnabledConfirmed = useCallback(
    (listener: (event: ModelEnabledConfirmedEvent) => void): (() => void) => {
      enabledConfirmListeners.current.add(listener);
      return (): void => {
        enabledConfirmListeners.current.delete(listener);
      };
    },
    []
  );

  const notifyModelEnabledConfirmed = useCallback(
    (model: ModelEnabledIdentity, enabled: boolean): void => {
      if (!isActiveProvider()) {
        return;
      }
      const confirmSeq = enabledConfirmSeq.current + 1;
      enabledConfirmSeq.current = confirmSeq;
      const event: ModelEnabledConfirmedEvent = {
        model,
        enabled,
        spaceScope,
        confirmSeq,
      };
      enabledConfirmListeners.current.forEach(listener => {
        listener(event);
      });
    },
    [isActiveProvider, spaceScope]
  );

  const actions = useMemo(
    () => ({
      setModels: (models: ModelInfo[]): void =>
        dispatch({ type: 'SET_MODELS', payload: models }),
      updateModelEnabled: (
        model: ModelEnabledIdentity,
        enabled: boolean
      ): void =>
        dispatch({
          type: 'UPDATE_MODEL_ENABLED',
          payload: { model, enabled },
        }),
      setModelTogglePending: (modelKey: string, enabled: boolean): void =>
        dispatch({
          type: 'SET_MODEL_TOGGLE_PENDING',
          payload: { modelKey, enabled },
        }),
      clearModelTogglePending: (modelKey: string): void =>
        dispatch({
          type: 'CLEAR_MODEL_TOGGLE_PENDING',
          payload: { modelKey },
        }),
      setCategoryList: (categories: CategoryNode[]): void =>
        dispatch({ type: 'SET_CATEGORY_LIST', payload: categories }),
      setError: (error: string): void =>
        dispatch({ type: 'SET_ERROR', payload: error }),
      setLoading: (loading: boolean): void =>
        dispatch({ type: 'SET_LOADING', payload: loading }),
      setShelfOffModels: (models: ModelInfo[]): void =>
        dispatch({ type: 'SET_SHELF_OFF_MODELS', payload: models }),
      setCheckedLeaves: (leaves: CategoryNode[]): void =>
        dispatch({ type: 'SET_CHECKED_LEAVES', payload: leaves }),
      setContextLength: (length?: number): void =>
        dispatch({ type: 'SET_CONTEXT_LENGTH', payload: length }),
      setContextMaxLength: (length: number): void =>
        dispatch({ type: 'SET_CONTEXT_MAX_LENGTH', payload: length }),
      setSearchInput: (input: string): void =>
        dispatch({ type: 'SET_SEARCH_INPUT', payload: input }),
      setProviderFilter: (provider: string): void =>
        dispatch({ type: 'SET_PROVIDER_FILTER', payload: provider }),
      setShowShelfOnly: (show: boolean): void =>
        dispatch({ type: 'SET_SHOW_SHELF_ONLY', payload: show }),
      setCreateModal: (open: boolean): void =>
        dispatch({ type: 'SET_CREATE_MODAL', payload: open }),
      setDeleteModal: (open: boolean): void =>
        dispatch({ type: 'SET_DELETE_MODAL', payload: open }),
      setCurrentEditModel: (model?: ModelInfo): void =>
        dispatch({ type: 'SET_CURRENT_EDIT_MODEL', payload: model }),
      resetState: (): void => dispatch({ type: 'RESET_STATE' }),
    }),
    []
  );

  const toggleModelEnabled = useCallback(
    (
      model: ModelEnabledIdentity,
      enabled: boolean,
      options?: ToggleModelEnabledOptions
    ): Promise<boolean> =>
      executeModelToggle({
        model,
        enabled,
        options,
        isActiveContext: isActiveProvider,
        pendingToggleKeysRef: pendingToggleKeys,
        requestSeqRef: modelRequestSeq,
        modelRequest,
        setModelTogglePending: actions.setModelTogglePending,
        clearModelTogglePending: actions.clearModelTogglePending,
        updateModelEnabled: actions.updateModelEnabled,
        onModelEnabledConfirmed: notifyModelEnabledConfirmed,
        refreshModels: triggerActiveRefresh,
      }),
    [
      isActiveProvider,
      actions,
      notifyModelEnabledConfirmed,
      triggerActiveRefresh,
    ]
  );

  const value = useMemo(
    () => ({
      spaceScope,
      state,
      actions,
      modelRequest,
      modelRequestSeq,
      pendingToggleKeys,
      registerRefreshHandler,
      subscribeModelEnabledConfirmed,
      toggleModelEnabled,
    }),
    [
      spaceScope,
      state,
      actions,
      registerRefreshHandler,
      subscribeModelEnabledConfirmed,
      toggleModelEnabled,
    ]
  );

  return (
    <ModelContext.Provider value={value}>{children}</ModelContext.Provider>
  );
};

// Hook
export const useModelContext = (): ModelContextValue => {
  const context = useContext(ModelContext);
  if (context === undefined) {
    throw new Error('useModelContext must be used within a ModelProvider');
  }
  return context;
};

export const useOptionalModelContext = (): ModelContextValue | undefined =>
  useContext(ModelContext);

const getCurrentModelSpaceScope = (): string => {
  const { enterpriseId, spaceId } = useSpaceStore.getState();
  return formatModelSpaceScope(enterpriseId, spaceId);
};

// 模型管理路由公共布局：在列表与详情页之间保持同空间在途锁、状态收敛与错误提示连续性
export const ModelManagementLayout: React.FC = () => {
  const spaceId = useSpaceStore(state => state.spaceId);
  const enterpriseId = useSpaceStore(state => state.enterpriseId);
  const spaceScope = formatModelSpaceScope(enterpriseId, spaceId);

  return (
    <ModelProvider
      key={spaceScope}
      spaceScope={spaceScope}
      getCurrentSpaceScope={getCurrentModelSpaceScope}
    >
      <Outlet />
    </ModelProvider>
  );
};
