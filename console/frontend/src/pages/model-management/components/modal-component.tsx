import { shouldShowRequestError } from '@/utils/http-error';
import React, {
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
  JSX,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Input, Button, message, Select, Modal, Alert, Skeleton } from 'antd';
import {
  modelCreate,
  deleteModelAPI,
  getModelDetail,
  revealModelCredential,
} from '@/services/model';
import SavedCredentialInput from '@/components/saved-credential-input';
import useSpaceStore from '@/store/space-store';
import ModelParamsTable from './model-params-table';
import { v4 as uuid } from 'uuid';
import { PlusOutlined } from '@ant-design/icons';
import {
  ModelInfo,
  CategoryNode,
  ModelFormData,
  ModelConfigParam,
  ModelCreateParams,
  LLMSource,
  ModelProviderType,
} from '@/types/model';
import i18next from 'i18next';
import {
  DEFAULT_MODEL_PROVIDER,
  normalizeModelProvider,
} from '../utils/provider';
import { getEndpointModelAvatar } from '../utils/model-avatar';
import { mapProviderToVendor } from '../utils/provider-group';
import workspaceStyles from '../model-workspace.module.scss';

const { TextArea } = Input;

// 工具函数
const checkNameConventions = (string: string): boolean => {
  const regex = /^[a-zA-Z0-9_-]+$/;
  return regex.test(string);
};

const checkParamsTable = (modelParams: ModelConfigParam[]): boolean => {
  let flag = true;
  modelParams.forEach(item => {
    if (!item?.key) {
      item.keyErrMsg = i18next.t('model.pleaseEnterParameterName');
      flag = false;
    } else if (!item?.name) {
      item.nameErrMsg = i18next.t('model.pleaseEnterParameterDescription');
      flag = false;
    } else if (!checkNameConventions(item?.key)) {
      item.keyErrMsg = i18next.t('model.onlyLettersNumbersDashUnderscore');
      flag = false;
    } else {
      item.keyErrMsg = '';
      item.nameErrMsg = '';
    }
  });
  return flag;
};

const hasDuplicateKeys = (
  arr: ModelConfigParam[],
  key: keyof ModelConfigParam = 'key'
): boolean => {
  const seen = new Set();
  return arr.some(obj => {
    if (seen.has(obj[key])) {
      return true;
    }
    seen.add(obj[key]);
    return false;
  });
};

// 验证表单数据
const validateFormData = (modelParams: ModelConfigParam[]): boolean => {
  const flag = checkParamsTable(modelParams);
  if (!flag) {
    message.warning(i18next.t('model.parameterValidationFailed'));
    return false;
  }
  if (hasDuplicateKeys(modelParams)) {
    message.warning(i18next.t('model.parameterNameCannotBeRepeated'));
    return false;
  }
  return true;
};

// 构建基本提交参数
interface BuildSubmitParamsArgs {
  modelInfo: ModelFormData;
  tags: string[];
  modelParams: ModelConfigParam[];
}

const buildSubmitParams = (args: BuildSubmitParamsArgs): ModelCreateParams => {
  const { modelInfo, tags, modelParams } = args;
  return {
    operation: modelInfo.operation ?? 'chat',
    endpoint: modelInfo?.interfaceAddress,
    authMode: modelInfo.authMode,
    ...(modelInfo.authMode === 'api_key' && { apiKey: modelInfo.apiKEY }),
    modelName: modelInfo.modelName.trim() || modelInfo.domain.trim(),
    description: modelInfo?.modelDesc,
    provider: normalizeModelProvider(modelInfo?.provider),
    domain: modelInfo.domain.trim(),
    tag: tags,
    config: modelParams?.map(item => ({
      id: item?.id,
      constraintType: item?.fieldType === 'boolean' ? 'switch' : 'range',
      default: item?.default,
      constraintContent:
        item?.fieldType === 'boolean'
          ? []
          : [{ name: item?.min || 0 }, { name: item?.max || 0 }],
      name: item?.name,
      fieldType: item?.fieldType,
      initialValue: item?.fieldType === 'boolean' ? false : item?.min || 0,
      key: item?.key,
      required: item?.required,
      precision: item?.precision,
    })),
  };
};

// 构建模型分类请求数据
interface BuildModelCategoryReqArgs {
  modelTypes: number[];
  modelTypeOtherText: string;
  languageSystemId?: number;
  contextLengthSystemId?: number;
  modelScenes?: number[];
  modelSceneOtherText?: string;
  categoryTree?: CategoryNode[];
}

const buildModelCategoryReq = (
  args: BuildModelCategoryReqArgs
): Record<string, unknown> => {
  const {
    modelTypes,
    modelTypeOtherText,
    languageSystemId,
    contextLengthSystemId,
    modelScenes,
    modelSceneOtherText,
    categoryTree,
  } = args;
  const modelCategoryReq: Record<string, unknown> = {};

  const otherCategoryId = categoryTree
    ?.find(t => t.key === 'modelCategory')
    ?.children?.find(c => c.name === '其他')?.id;

  if (modelTypes) {
    modelCategoryReq.categorySystemIds = modelTypes.filter(
      id => id !== otherCategoryId
    );
  }
  if (modelTypeOtherText) {
    modelCategoryReq.categoryCustom = {
      pid: otherCategoryId,
      customName: modelTypeOtherText,
    };
  }
  if (languageSystemId) {
    modelCategoryReq.languageSystemId = languageSystemId;
  }
  if (contextLengthSystemId) {
    modelCategoryReq.contextLengthSystemId = contextLengthSystemId;
  }

  const otherSceneId = categoryTree
    ?.find(t => t.key === 'modelScenario')
    ?.children?.find(c => c.name === '其他')?.id;

  if (modelScenes) {
    modelCategoryReq.sceneSystemIds = modelScenes.filter(
      id => id !== otherSceneId
    );
  }
  if (modelSceneOtherText) {
    modelCategoryReq.sceneCustom = {
      pid: otherSceneId,
      customName: modelSceneOtherText,
    };
  }

  return modelCategoryReq;
};

// 表单提交处理
const handleSubmitForm = async (params: {
  modelParams: ModelConfigParam[];
  modelInfo: ModelFormData;
  tags: string[];
  modelId?: string;
  beforeModelKeys: string;
  modelTypes: number[];
  modelTypeOtherText: string;
  languageSystemId?: number;
  contextLengthSystemId?: number;
  modelScenes: number[];
  modelSceneOtherText: string;
  categoryTree?: CategoryNode[];
  setLoading: (loading: boolean) => void;
  setCreateModal: (visible: boolean) => void;
  getModels?: () => void;
}): Promise<void> => {
  const {
    modelParams,
    modelInfo,
    tags,
    modelId,
    beforeModelKeys,
    modelTypes,
    modelTypeOtherText,
    languageSystemId,
    contextLengthSystemId,
    modelScenes,
    modelSceneOtherText,
    categoryTree,
    setLoading,
    setCreateModal,
    getModels,
  } = params;
  // 验证表单数据
  if (!validateFormData(modelParams)) return;

  try {
    const submitParams = buildSubmitParams({
      modelInfo,
      tags,
      modelParams,
    });

    if (modelId) {
      submitParams.id = parseInt(modelId);
      if (modelInfo.authMode === 'api_key') {
        submitParams.apiKeyMasked = beforeModelKeys !== modelInfo.apiKEY;
        if (!submitParams.apiKeyMasked) delete submitParams.apiKey;
      }
    }

    // 构建分类数据
    submitParams.modelCategoryReq = buildModelCategoryReq({
      modelTypes,
      modelTypeOtherText,
      languageSystemId,
      contextLengthSystemId,
      modelScenes,
      modelSceneOtherText,
      categoryTree,
    });

    setLoading(true);
    await modelCreate(submitParams);
    message.success(
      i18next.t(
        modelId ? 'model.modelUpdateSuccess' : 'model.modelCreateSuccess'
      )
    );
    setCreateModal(false);
    if (getModels) getModels();
  } catch (error) {
    const errorMessage =
      error instanceof Error
        ? error.message
        : i18next.t('model.modelCreateFailed');
    shouldShowRequestError(error) && message.error(errorMessage);
  } finally {
    setLoading(false);
  }
};

// 创建模型弹窗属性
interface CreateModalProps {
  setCreateModal: (visible: boolean) => void;
  getModels?: () => void;
  modelId?: string;
  categoryTree?: CategoryNode[];
  setModels?: (models: ModelInfo[]) => void;
  initialProvider?: ModelProviderType | string;
  initialEndpoint?: string;
  lockProvider?: boolean;
  showCategoryForm?: boolean;
}

// 删除模型弹窗属性
interface DeleteModalProps {
  currentModel: ModelInfo;
  setDeleteModal: (visible: boolean) => void;
  getModels?: () => void;
  msg?: string;
}

// 模型基本信息表单组件
const ModelBasicForm = ({
  modelInfo,
  setModelInfo,
  lockProvider = false,
  modelId,
  busy,
}: {
  modelInfo: ModelFormData;
  setModelInfo: (info: ModelFormData) => void;
  lockProvider?: boolean;
  modelId?: string;
  busy: boolean;
}): JSX.Element => {
  const { t } = useTranslation();
  const spaceId = useSpaceStore(state => state.spaceId);
  const enterpriseId = useSpaceStore(state => state.enterpriseId);
  const currentProvider = mapProviderToVendor(modelInfo.provider);
  function updateConnection(nextEndpoint: string, nextProvider: string): void {
    let sameOrigin = false;
    try {
      sameOrigin =
        new URL(nextEndpoint).origin ===
        new URL(modelInfo.interfaceAddress).origin;
    } catch {
      // An incomplete URL has no credential origin.
    }
    setModelInfo({
      ...modelInfo,
      interfaceAddress: nextEndpoint,
      provider: nextProvider,
      operation:
        nextProvider === ModelProviderType.OPENAI
          ? modelInfo.operation
          : 'chat',
      apiKEY:
        sameOrigin && nextProvider === currentProvider ? modelInfo.apiKEY : '',
      authMode:
        nextProvider === ModelProviderType.OPENAI
          ? modelInfo.authMode
          : 'api_key',
    });
  }

  return (
    <>
      <div className="flex flex-col gap-2 font-normal text-sm">
        <div className="flex items-center justify-between">
          <div>{t('model.protocol')}：</div>
        </div>
        <Select
          aria-label={t('model.protocol')}
          value={currentProvider}
          disabled={
            lockProvider || (Boolean(modelId) && modelInfo.operation !== 'chat')
          }
          style={{ width: '100%' }}
          options={[
            {
              label: t('model.openAICompatible'),
              value: ModelProviderType.OPENAI,
            },
            {
              label: t('model.providerAnthropic'),
              value: ModelProviderType.ANTHROPIC,
            },
            {
              label: t('model.providerGoogle'),
              value: ModelProviderType.GOOGLE,
            },
          ]}
          onChange={value =>
            updateConnection(modelInfo.interfaceAddress, value)
          }
        />
      </div>
      <label className="flex flex-col gap-2 text-sm">
        {t('model.purpose')}
        <Select
          aria-label={t('model.purpose')}
          value={modelInfo.operation ?? 'chat'}
          disabled={
            Boolean(modelId) || currentProvider !== ModelProviderType.OPENAI
          }
          options={(['chat', 'image', 'speech'] as const).map(value => ({
            value,
            label: t('model.' + value),
          }))}
          onChange={operation => setModelInfo({ ...modelInfo, operation })}
        />
      </label>
      <div className="flex flex-col gap-2 font-normal text-sm">
        <div className="flex items-center justify-between">
          <div>{t('model.displayNameOptional')}</div>
        </div>
        <div className="flex items-center gap-2">
          <img
            src={getEndpointModelAvatar(modelInfo.interfaceAddress)}
            alt=""
            className="w-10 h-10 rounded-lg object-contain shrink-0"
          />
          <Input
            aria-label={t('model.modelName')}
            placeholder={modelInfo.domain || t('model.defaultsToId')}
            className="global-input w-full"
            maxLength={255}
            showCount
            value={modelInfo?.modelName}
            onChange={e =>
              setModelInfo({ ...modelInfo, modelName: e.target.value })
            }
          />
        </div>
      </div>
      <div className="flex flex-col gap-2 font-normal text-sm">
        <div className="flex items-center justify-between">
          <div>
            <span className="text-[#F74E43]">*</span> {t('model.modelId')}
          </div>
        </div>
        <Input
          maxLength={100}
          showCount
          aria-label={t('model.modelId')}
          placeholder={t('model.enterModelFieldValue')}
          className="global-input w-full"
          value={modelInfo?.domain}
          onChange={e => setModelInfo({ ...modelInfo, domain: e.target.value })}
        />
      </div>
      <div className="flex flex-col gap-2 font-normal text-sm">
        <div className="flex items-center justify-between">
          <div>
            <span className="text-[#F74E43]">* </span>{' '}
            {t('model.interfaceAddress')}：
          </div>
        </div>
        <Input
          maxLength={1024}
          showCount
          aria-label={t('model.interfaceAddress')}
          placeholder={
            modelInfo.operation === 'chat'
              ? t('model.endpointHint')
              : 'https://api.openai.com/v1'
          }
          className="global-input w-full"
          value={modelInfo?.interfaceAddress}
          onChange={e => updateConnection(e.target.value, currentProvider)}
        />
      </div>
      {currentProvider === ModelProviderType.OPENAI && (
        <div className="flex flex-col gap-2 text-sm">
          <div>{t('model.authMode')}</div>
          <Select
            aria-label={t('model.authMode')}
            value={modelInfo.authMode}
            options={[
              { label: t('model.apiKey'), value: 'api_key' },
              { label: t('model.authNone'), value: 'none' },
            ]}
            onChange={authMode =>
              setModelInfo({ ...modelInfo, authMode, apiKEY: '' })
            }
          />
        </div>
      )}
      {modelInfo.authMode === 'api_key' && (
        <div className="flex flex-col gap-2 font-normal text-sm">
          <div className="flex items-center justify-between">
            <div>
              <span className="text-[#F74E43]">*</span> {t('model.apiKey')}：
            </div>
          </div>
          <SavedCredentialInput
            key={`${enterpriseId}:${spaceId}:${modelId}`}
            aria-label={t('model.apiKey')}
            maxLength={1024}
            placeholder={
              modelId
                ? t('model.enterServiceKey')
                : t('common.inputPlaceholder')
            }
            className="global-input w-full"
            value={modelInfo?.apiKEY}
            disabled={busy}
            maskedValue="********"
            loadSaved={
              modelId
                ? signal => revealModelCredential(modelId, signal)
                : undefined
            }
            onChange={e =>
              setModelInfo({ ...modelInfo, apiKEY: e.target.value })
            }
          />
        </div>
      )}
    </>
  );
};

// 模型分类表单组件
interface ModelCategoryFormProps {
  modelTypes: number[];
  handleTypeChange: (next: number[]) => void;
  categoryOptions?: Array<{ label: string; value: number }>;
  hasOtherSelected: boolean;
  modelTypeOtherText: string;
  setModelTypeOtherText: (text: string) => void;
  languageSystemId?: number;
  setLanguageSystemId: (id: number | undefined) => void;
  languageSupportOptions?: Array<{ label: string; value: number }>;
  contextLengthSystemId?: number;
  setContextLengthSystemId: (id: number | undefined) => void;
  contextLengthOptions?: Array<{ label: string; value: number }>;
  modelScenes: number[];
  handleSceneChange: (next: number[]) => void;
  sceneOptions?: Array<{ label: string; value: number }>;
  hasSceneOtherSelected: boolean;
  modelSceneOtherText: string;
  setModelSceneOtherText: (text: string) => void;
}

const ModelCategoryForm = ({
  modelTypes,
  handleTypeChange,
  categoryOptions,
  hasOtherSelected,
  modelTypeOtherText,
  setModelTypeOtherText,
  languageSystemId,
  setLanguageSystemId,
  languageSupportOptions,
  contextLengthSystemId,
  setContextLengthSystemId,
  contextLengthOptions,
  modelScenes,
  handleSceneChange,
  sceneOptions,
  hasSceneOtherSelected,
  modelSceneOtherText,
  setModelSceneOtherText,
}: ModelCategoryFormProps): JSX.Element => {
  const { t } = useTranslation();
  return (
    <>
      <div className="flex flex-col gap-2 font-normal text-sm">
        <div className="flex items-center justify-between">
          <div>
            <span className="text-[#F74E43]"></span>
            {t('model.modelType')}：
          </div>
        </div>
        <Select
          mode="multiple"
          placeholder={t('model.pleaseSelectModelType')}
          allowClear
          style={{ width: '100%' }}
          aria-label={t('model.modelType')}
          value={modelTypes}
          onChange={handleTypeChange}
          filterOption={(input: string, option?: { label?: string }) =>
            (option?.label ?? '').toLowerCase().includes(input.toLowerCase())
          }
          optionLabelProp="label"
        >
          {categoryOptions?.map((opt: { label: string; value: number }) => (
            <Select.Option key={opt.value} value={opt.value} label={opt.label}>
              {opt.label}
            </Select.Option>
          ))}
        </Select>
        {hasOtherSelected && (
          <Input
            className="mt-2"
            placeholder={t('model.pleaseEnterCustomCategory')}
            maxLength={30}
            showCount
            value={modelTypeOtherText}
            onChange={e => setModelTypeOtherText(e.target.value)}
          />
        )}
      </div>

      <div className="flex flex-col gap-2 font-normal text-sm">
        <div className="flex items-center justify-between">
          <div>
            <span className="text-[#F74E43]"></span>
            {t('model.languageSupport')}：
          </div>
        </div>
        <Select
          placeholder={t('model.pleaseSelectLanageSupport')}
          allowClear
          style={{ width: '100%' }}
          aria-label={t('model.languageSupport')}
          value={languageSystemId}
          onChange={val => setLanguageSystemId(val)}
          filterOption={(input: string, option?: { label?: string }) =>
            (option?.label ?? '').toLowerCase().includes(input.toLowerCase())
          }
          optionLabelProp="label"
        >
          {languageSupportOptions?.map(
            (opt: { label: string; value: number }) => (
              <Select.Option
                key={opt.value}
                value={opt.value}
                label={opt.label}
              >
                {opt.label}
              </Select.Option>
            )
          )}
        </Select>
      </div>

      <div className="flex flex-col gap-2 font-normal text-sm">
        <div className="flex items-center justify-between">
          <div>
            <span className="text-[#F74E43]"></span>
            {t('model.contextLength')}：
          </div>
        </div>
        <Select
          placeholder={t('model.pleaseSelectContextLenght')}
          allowClear
          style={{ width: '100%' }}
          aria-label={t('model.contextLength')}
          value={contextLengthSystemId}
          onChange={val => setContextLengthSystemId(val)}
          filterOption={(input: string, option?: { label?: string }) =>
            (option?.label ?? '').toLowerCase().includes(input.toLowerCase())
          }
          optionLabelProp="label"
        >
          {contextLengthOptions?.map(
            (opt: { label: string; value: number }) => (
              <Select.Option
                key={opt.value}
                value={opt.value}
                label={opt.label}
              >
                {opt.label}
              </Select.Option>
            )
          )}
        </Select>
      </div>

      <div className="flex flex-col gap-2 font-normal text-sm">
        <div className="flex items-center justify-between">
          <div>
            <span className="text-[#F74E43]"></span>
            {t('model.modelScene')}：
          </div>
        </div>
        <Select
          mode="multiple"
          placeholder={t('model.pleaseSelectModelScene')}
          allowClear
          style={{ width: '100%' }}
          aria-label={t('model.modelScene')}
          value={modelScenes}
          onChange={handleSceneChange}
          filterOption={(input: string, option?: { label?: string }) =>
            (option?.label ?? '').toLowerCase().includes(input.toLowerCase())
          }
          optionLabelProp="label"
        >
          {sceneOptions?.map((opt: { label: string; value: number }) => (
            <Select.Option key={opt.value} value={opt.value} label={opt.label}>
              {opt.label}
            </Select.Option>
          ))}
        </Select>
        {hasSceneOtherSelected && (
          <Input
            className="mt-2"
            placeholder={t('model.pleaseEnterCustomScene')}
            maxLength={30}
            showCount
            value={modelSceneOtherText}
            onChange={e => setModelSceneOtherText(e.target.value)}
          />
        )}
      </div>
    </>
  );
};

// 模型基本信息 Hook
const useModelForm = (): {
  t: (key: string) => string;
  modelInfo: ModelFormData;
  setModelInfo: (info: ModelFormData) => void;
  tags: string[];
  setTags: (tags: string[]) => void;
  loading: boolean;
  setLoading: (loading: boolean) => void;
  beforeModelKeys: React.MutableRefObject<string>;
} => {
  const { t } = useTranslation();
  const [modelInfo, setModelInfo] = useState<ModelFormData>({
    modelName: '',
    modelDesc: '',
    interfaceAddress: '',
    apiKEY: '',
    domain: '',
    provider: DEFAULT_MODEL_PROVIDER,
    operation: 'chat',
    authMode: 'api_key',
  });
  const [tags, setTags] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const beforeModelKeys = useRef<string>('');

  return {
    t,
    modelInfo,
    setModelInfo,
    tags,
    setTags,
    loading,
    setLoading,
    beforeModelKeys,
  };
};

// 模型参数 Hook
const useModelParams = (
  modalRef: React.RefObject<HTMLDivElement>
): {
  modelParams: ModelConfigParam[];
  setModelParams: (params: ModelConfigParam[]) => void;
  handleAddData: () => void;
} => {
  const { t } = useTranslation();
  const [modelParams, setModelParams] = useState<ModelConfigParam[]>([
    {
      id: uuid(),
      key: 'temperature',
      name: t('model.temperatureDescription'),
      fieldType: 'float',
      precision: 1,
      min: 0,
      max: 2,
      required: false,
      default: 1,
      standard: true,
      constraintType: 'range',
      constraintContent: [],
      initialValue: 1,
    },
  ]);

  const handleAddData = useCallback(() => {
    const newData: ModelConfigParam = {
      id: uuid(),
      key: '',
      name: '',
      fieldType: 'int',
      precision: 0,
      min: 0,
      max: 10,
      required: false,
      default: 0,
      standard: false,
      constraintType: 'range',
      constraintContent: [],
      initialValue: 0,
    };
    setModelParams([...modelParams, newData]);
    window.setTimeout(() => {
      if (modalRef.current) {
        modalRef.current.scrollTo({
          top: modalRef.current.scrollHeight,
          behavior: 'smooth',
        });
      }
    }, 0);
  }, [modelParams, modalRef]);

  return { modelParams, setModelParams, handleAddData };
};

// 分类管理 Hook
const useModelCategories = (
  categoryTree?: CategoryNode[]
): {
  categoryOptions?: Array<{ label: string; value: number }>;
  languageSupportOptions?: Array<{ label: string; value: number }>;
  contextLengthOptions?: Array<{ label: string; value: number }>;
  sceneOptions?: Array<{ label: string; value: number }>;
  modelTypes: number[];
  setModelTypes: (types: number[]) => void;
  modelTypeOtherText: string;
  setModelTypeOtherText: (text: string) => void;
  languageSystemId?: number;
  setLanguageSystemId: (id: number | undefined) => void;
  contextLengthSystemId?: number;
  setContextLengthSystemId: (id: number | undefined) => void;
  modelScenes: number[];
  setModelScenes: (scenes: number[]) => void;
  modelSceneOtherText: string;
  setModelSceneOtherText: (text: string) => void;
  hasOtherSelected: boolean;
  hasSceneOtherSelected: boolean;
  handleTypeChange: (next: number[]) => void;
  handleSceneChange: (next: number[]) => void;
} => {
  const categoryOptions = categoryTree
    ?.find(t => t.key === 'modelCategory')
    ?.children.map(c => ({ label: c.name, value: c.id }));
  const languageSupportOptions = categoryTree
    ?.find(t => t.key === 'languageSupport')
    ?.children.map(c => ({ label: c.name, value: c.id }));
  const contextLengthOptions = categoryTree
    ?.find(t => t.key === 'contextLengthTag')
    ?.children.map(c => ({ label: c.name, value: c.id }));
  const sceneOptions = categoryTree
    ?.find(t => t.key === 'modelScenario')
    ?.children.map(c => ({ label: c.name, value: c.id }));

  const [modelTypes, setModelTypes] = useState<number[]>([]);
  const [modelTypeOtherText, setModelTypeOtherText] = useState('');
  const [languageSystemId, setLanguageSystemId] = useState<
    number | undefined
  >();
  const [contextLengthSystemId, setContextLengthSystemId] = useState<
    number | undefined
  >();
  const [modelScenes, setModelScenes] = useState<number[]>([]);
  const [modelSceneOtherText, setModelSceneOtherText] = useState('');

  const hasOtherSelected = useMemo(
    () =>
      modelTypes.some(
        v => categoryOptions?.find(o => o.value === v)?.label === '其他'
      ),
    [modelTypes, categoryOptions]
  );

  const hasSceneOtherSelected = useMemo(
    () =>
      modelScenes.some(
        v => sceneOptions?.find(o => o.value === v)?.label === '其他'
      ),
    [modelScenes, sceneOptions]
  );

  const handleTypeChange = (next: number[]): void => {
    setModelTypes(next);
    const stillHasOther = next.some(
      (v: number) => categoryOptions?.find(o => o.value === v)?.label === '其他'
    );
    if (!stillHasOther) setModelTypeOtherText('');
  };

  const handleSceneChange = (next: number[]): void => {
    setModelScenes(next);
    const stillHasOther = next.some(
      (v: number) => sceneOptions?.find(o => o.value === v)?.label === '其他'
    );
    if (!stillHasOther) setModelSceneOtherText('');
  };

  return {
    categoryOptions,
    languageSupportOptions,
    contextLengthOptions,
    sceneOptions,
    modelTypes,
    setModelTypes,
    modelTypeOtherText,
    setModelTypeOtherText,
    languageSystemId,
    setLanguageSystemId,
    contextLengthSystemId,
    setContextLengthSystemId,
    modelScenes,
    setModelScenes,
    modelSceneOtherText,
    setModelSceneOtherText,
    hasOtherSelected,
    hasSceneOtherSelected,
    handleTypeChange,
    handleSceneChange,
  };
};

// 数据提取辅助函数
const extractModelTypes = (categoryTree: CategoryNode[]): number[] =>
  categoryTree
    ?.find(item => item.key === 'modelCategory')
    ?.children.map(child => child.id) || [];

const extractOtherText = (categoryTree: CategoryNode[], key: string): string =>
  categoryTree
    ?.find(item => item.key === key)
    ?.children?.find(item => item.name === '其他')?.children?.[0]?.name || '';

const extractSystemId = (
  categoryTree: CategoryNode[],
  key: string
): number | undefined =>
  categoryTree?.find(item => item.key === key)?.children?.[0]?.id;

const extractModelScenes = (categoryTree: CategoryNode[]): number[] =>
  categoryTree
    ?.find(item => item.key === 'modelScenario')
    ?.children.map(child => child.id) || [];

const updateCategoryStates = (
  data: ModelInfo,
  categoryState: ReturnType<typeof useModelCategories>
): void => {
  categoryState.setModelTypes(extractModelTypes(data.categoryTree || []));
  categoryState.setModelTypeOtherText(
    extractOtherText(data.categoryTree || [], 'modelCategory')
  );
  categoryState.setLanguageSystemId(
    extractSystemId(data.categoryTree || [], 'languageSupport')
  );
  categoryState.setContextLengthSystemId(
    extractSystemId(data.categoryTree || [], 'contextLengthTag')
  );
  categoryState.setModelScenes(extractModelScenes(data.categoryTree || []));
  categoryState.setModelSceneOtherText(
    extractOtherText(data.categoryTree || [], 'modelScenario')
  );
};

const updateBasicInfo = (
  data: ModelInfo,
  formState: ReturnType<typeof useModelForm>
): void => {
  formState.setModelInfo({
    modelName: data?.name || '',
    modelDesc: data?.desc || '',
    interfaceAddress: data?.url || '',
    apiKEY: data?.apiKey || '',
    domain: data?.domain || '',
    provider: normalizeModelProvider(data?.provider),
    operation: data.operation ?? 'chat',
    authMode: data.authMode ?? 'api_key',
  });
  formState.beforeModelKeys.current = data?.apiKey || '';
  formState.setTags(data.tag ?? data.tags ?? []);
};

const updateModelParams = (
  data: ModelInfo,
  paramsState: ReturnType<typeof useModelParams>
): void => {
  paramsState.setModelParams(
    JSON.parse(data?.config || '[]')?.map((item: ModelConfigParam) => ({
      ...item,
      id: uuid(),
      min: item?.constraintContent?.[0]?.name,
      max: item?.constraintContent?.[1]?.name,
    }))
  );
};

// 组合主 Hook
const useCreateModal = (
  modelId?: string,
  categoryTree?: CategoryNode[],
  initialProvider?: ModelProviderType | string,
  initialEndpoint?: string
): ReturnType<typeof useModelForm> &
  ReturnType<typeof useModelParams> &
  ReturnType<typeof useModelCategories> & {
    modalRef: React.RefObject<HTMLDivElement>;
    detailLoading: boolean;
    detailError: string;
    reloadDetail: () => void;
  } => {
  const modalRef = useRef<HTMLDivElement>(null);
  const [detailLoading, setDetailLoading] = useState(Boolean(modelId));
  const [detailError, setDetailError] = useState('');
  const [detailRevision, setDetailRevision] = useState(0);
  const formState = useModelForm();
  const paramsState = useModelParams(modalRef);
  const categoryState = useModelCategories(categoryTree);

  // 编辑模式数据加载
  useEffect(() => {
    if (!modelId) {
      formState.setModelInfo({
        ...formState.modelInfo,
        interfaceAddress:
          initialEndpoint || formState.modelInfo.interfaceAddress,
        provider: mapProviderToVendor(initialProvider),
      });
    }
  }, [initialProvider, initialEndpoint, modelId]);

  useEffect(() => {
    let active = true;
    if (modelId) {
      setDetailLoading(true);
      setDetailError('');
      getModelDetail({
        modelId: parseInt(modelId),
        llmSource: LLMSource.CUSTOM,
      })
        .then(data => {
          if (!active) return;
          updateCategoryStates(data, categoryState);
          updateBasicInfo(data, formState);
          updateModelParams(data, paramsState);
        })
        .catch((error: unknown) => {
          if (active)
            setDetailError(
              error instanceof Error ? error.message : '模型配置加载失败'
            );
        })
        .finally(() => {
          if (active) setDetailLoading(false);
        });
    }
    return () => {
      active = false;
    };
  }, [modelId, detailRevision]);

  return {
    detailLoading,
    detailError,
    reloadDetail: (): void => setDetailRevision(value => value + 1),
    modalRef,
    ...formState,
    ...paramsState,
    ...categoryState,
  };
};

// 模型参数表格组件
const ModelParametersSection = ({
  handleAddData,
  modelParams,
  setModelParams,
}: {
  handleAddData: () => void;
  modelParams: ModelConfigParam[];
  setModelParams: (params: ModelConfigParam[]) => void;
}): JSX.Element => {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-2 font-normal text-sm">
      <div className="w-full flex items-center justify-between">
        <div>{t('model.modelParameters')}：</div>
        <Button type="link" icon={<PlusOutlined />} onClick={handleAddData}>
          {t('model.add')}
        </Button>
      </div>
      <div>
        <ModelParamsTable
          modelParams={modelParams}
          setModelParams={setModelParams}
          checkNameConventions={checkNameConventions}
        />
      </div>
    </div>
  );
};

export function CreateModal({
  setCreateModal,
  getModels,
  modelId,
  categoryTree,
  initialProvider,
  initialEndpoint,
  lockProvider = false,
  showCategoryForm = true,
}: CreateModalProps): JSX.Element {
  const modalState = useCreateModal(
    modelId,
    categoryTree,
    initialProvider,
    initialEndpoint
  );
  const { t } = useTranslation();
  const modalTitle = t(modelId ? 'model.editModel' : 'model.addModel');
  const handleOk = (): void => {
    if (
      modalState.loading ||
      modalState.detailLoading ||
      modalState.detailError
    )
      return;
    handleSubmitForm({
      modelParams: modalState.modelParams,
      modelInfo: modalState.modelInfo,
      tags: modalState.tags,
      modelId,
      beforeModelKeys: modalState.beforeModelKeys.current,
      modelTypes: modalState.modelTypes,
      modelTypeOtherText: modalState.modelTypeOtherText,
      languageSystemId: modalState.languageSystemId,
      contextLengthSystemId: modalState.contextLengthSystemId,
      modelScenes: modalState.modelScenes,
      modelSceneOtherText: modalState.modelSceneOtherText,
      categoryTree,
      setLoading: modalState.setLoading,
      setCreateModal,
      getModels,
    });
  };
  return (
    <Modal
      open
      title={modalTitle}
      width={880}
      footer={null}
      maskClosable={false}
      keyboard={!modalState.loading}
      closable={!modalState.loading}
      onCancel={() => setCreateModal(false)}
    >
      <div className="text-sm" onClick={e => e.stopPropagation()}>
        {modalState.detailError && (
          <Alert
            className={workspaceStyles.feedback}
            type="error"
            showIcon
            message="模型配置加载失败"
            description={modalState.detailError}
            action={<Button onClick={modalState.reloadDetail}>重试</Button>}
          />
        )}
        {modalState.detailLoading && (
          <Skeleton active paragraph={{ rows: 6 }} />
        )}
        <div
          className="flex flex-col gap-6 overflow-auto"
          style={{
            maxHeight: '60vh',
            display:
              modalState.detailLoading || modalState.detailError
                ? 'none'
                : undefined,
          }}
          ref={modalState.modalRef}
        >
          <ModelBasicForm
            modelInfo={modalState.modelInfo}
            setModelInfo={modalState.setModelInfo}
            lockProvider={lockProvider}
            modelId={modelId}
            busy={modalState.loading || modalState.detailLoading}
          />
          <details>
            <summary className="cursor-pointer text-sm">
              {t('model.moreSettings')}
            </summary>
            <div className="flex flex-col gap-6 pt-4">
              <div className="flex flex-col gap-2 text-sm">
                <label htmlFor="model-description">
                  {t('model.modelDescription')}
                </label>
                <TextArea
                  id="model-description"
                  maxLength={1024}
                  showCount
                  value={modalState.modelInfo.modelDesc}
                  onChange={event =>
                    modalState.setModelInfo({
                      ...modalState.modelInfo,
                      modelDesc: event.target.value,
                    })
                  }
                />
              </div>
              {showCategoryForm && (
                <ModelCategoryForm
                  modelTypes={modalState.modelTypes}
                  handleTypeChange={modalState.handleTypeChange}
                  categoryOptions={modalState.categoryOptions}
                  hasOtherSelected={modalState.hasOtherSelected}
                  modelTypeOtherText={modalState.modelTypeOtherText}
                  setModelTypeOtherText={modalState.setModelTypeOtherText}
                  languageSystemId={modalState.languageSystemId}
                  setLanguageSystemId={modalState.setLanguageSystemId}
                  languageSupportOptions={modalState.languageSupportOptions}
                  contextLengthSystemId={modalState.contextLengthSystemId}
                  setContextLengthSystemId={modalState.setContextLengthSystemId}
                  contextLengthOptions={modalState.contextLengthOptions}
                  modelScenes={modalState.modelScenes}
                  handleSceneChange={modalState.handleSceneChange}
                  sceneOptions={modalState.sceneOptions}
                  hasSceneOtherSelected={modalState.hasSceneOtherSelected}
                  modelSceneOtherText={modalState.modelSceneOtherText}
                  setModelSceneOtherText={modalState.setModelSceneOtherText}
                />
              )}
              <ModelParametersSection
                handleAddData={modalState.handleAddData}
                modelParams={modalState.modelParams}
                setModelParams={modalState.setModelParams}
              />
            </div>
          </details>
        </div>
        <div className="flex flex-row-reverse flex-wrap gap-3 mt-7">
          <Button
            loading={modalState.loading}
            type="primary"
            className="px-[48px]"
            onClick={handleOk}
            disabled={
              modalState.detailLoading ||
              Boolean(modalState.detailError) ||
              !modalState.modelInfo.domain.trim() ||
              !modalState.modelInfo.interfaceAddress.trim() ||
              (modalState.modelInfo.authMode === 'api_key' &&
                !modalState.modelInfo.apiKEY.trim())
            }
          >
            {modalState.t('model.saveModel')}
          </Button>
          <Button
            type="text"
            className="origin-btn px-[24px]"
            disabled={modalState.loading}
            onClick={e => {
              e.stopPropagation();
              setCreateModal(false);
            }}
          >
            {modalState.t('common.cancel')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function DeleteModal({
  currentModel,
  setDeleteModal,
  getModels,
  msg,
}: DeleteModalProps): JSX.Element {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(false);

  function handleOk(): void {
    if (loading) return;
    setLoading(true);
    deleteModelAPI(currentModel.modelId)
      .then(() => {
        message.success(t('model.modelDeleteSuccess'));
        setDeleteModal(false);
        getModels?.();
      })
      .catch(error => {
        const errorMessage =
          error instanceof Error ? error.message : t('model.modelDeleteFailed');
        shouldShowRequestError(error) && message.error(errorMessage);
      })
      .finally(() => {
        setLoading(false);
      });
  }

  return (
    <Modal
      open
      title={t('model.confirmDeleteModel')}
      width={440}
      onCancel={() => {
        if (!loading) setDeleteModal(false);
      }}
      maskClosable={false}
      keyboard={!loading}
      closable={!loading}
      onOk={handleOk}
      confirmLoading={loading}
      okButtonProps={{ danger: true }}
      okText={t('model.delete')}
      cancelText={t('common.cancel')}
      cancelButtonProps={{ disabled: loading }}
    >
      <p className="font-medium break-all">{currentModel.name}</p>
      <p className={workspaceStyles.hint}>{msg}</p>
    </Modal>
  );
}
