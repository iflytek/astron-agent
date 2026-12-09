import type { TFunction } from 'i18next';
import type {
  WorkflowModel,
  WorkflowNodeData,
  WorkflowNodeParameters,
} from '@/components/workflow/types/domain';
import {
  readModelSettings,
  writeModelSetting,
} from '@/components/workflow/nodes/model-settings';
interface ModelDisplayProps {
  model: WorkflowModel;
  nodeParam: WorkflowNodeParameters;
  t: TFunction;
}

import type { NodeComponentProps } from '@/components/workflow/nodes/types';
import React, { useState, memo } from 'react';
import { useMemoizedFn } from 'ahooks';
import { cloneDeep } from 'lodash';
import { Tooltip } from 'antd';
import {
  applyModelPorts,
  isImagePort,
  isReasoningPort,
} from '../../model-ports';
import { useTranslation } from 'react-i18next';
import { FlowSelect } from '@/components/workflow/ui';
import useFlowsManager from '@/components/workflow/store/use-flows-manager';
import ModelParams from '../model-params';
import useUserStore from '@/store/user-store';
import {
  checkedNodeOutputData,
  generateOrUpdateObject,
} from '@/components/workflow/utils/reactflowUtils';
import { isJSON } from '@/utils';
import { useNodeCommon } from '@/components/workflow/hooks/use-node-common';
import dayjs from 'dayjs';

import { Button } from 'antd';
import { SlidersOutlined } from '@ant-design/icons';
import { workflowModelAvatar } from '../../model-avatar';
import inputErrorMsg from '@/assets/imgs/plugin/input_error_msg.svg';

// 模型标签
const ModelTags = ({
  tags = [],
}: {
  tags?: string[];
}): React.ReactElement | null => {
  if (!tags?.length) return null;
  return (
    <div className="text-sm flex items-center gap-2">
      {tags?.slice(0, 2).map((item, index) => (
        <span
          key={index}
          className="rounded text-xss bg-[#ecefff] px-2 max-w-[80px] text-overflow"
          title={item}
        >
          {item}
        </span>
      ))}
      {tags?.length > 2 && (
        <Tooltip
          title={
            <div className="flex flex-wrap">
              {tags?.map((item, index) => (
                <span
                  key={index}
                  className="rounded text-xss bg-[#ecefff] mb-1 mr-1 px-2 py-1"
                  title={item}
                >
                  {item}
                </span>
              ))}
            </div>
          }
          overlayClassName="white-tooltip"
        >
          <span className="rounded text-xss bg-[#ecefff] px-2 text-[333] text-sm">
            +{tags?.length - 2}
          </span>
        </Tooltip>
      )}
    </div>
  );
};

// ========== 提取逻辑函数 ==========
const getTooltipTitle = (
  model: WorkflowModel,
  nodeParam: WorkflowNodeParameters,
  t: TFunction
): string => {
  if (nodeParam?.modelEnabled === false && model?.llmId === nodeParam?.llmId) {
    return t('workflow.nodes.modelSelect.modelOffShelf');
  }
  if (model?.shelfStatus === 1) {
    return t('workflow.nodes.modelSelect.modelOffShelfTip', {
      time: dayjs(model?.shelfOffTime).format('YYYY年M月D日H时m分s秒'),
    });
  }
  return '';
};

const ModelStatusBlock = ({
  model,
  nodeParam,
  t,
}: ModelDisplayProps): React.ReactElement | null => {
  const isOffShelf =
    model?.shelfStatus === 1 ||
    (nodeParam?.modelEnabled === false && model?.llmId === nodeParam?.llmId);

  if (!isOffShelf) return null;

  return (
    <div className="flex items-center gap-1">
      <img src={inputErrorMsg} className="w-[14px] h-[14px]" alt="" />
      <p className="text-[#F74E43] text-xs">
        {model?.shelfStatus === 1
          ? t('workflow.nodes.modelSelect.willOffShelf')
          : t('workflow.nodes.modelSelect.offShelf')}
      </p>
    </div>
  );
};

// ========== 主渲染 ==========
const ModelItem = ({
  model,
  nodeParam,
  t,
}: ModelDisplayProps): React.ReactElement => (
  <Tooltip
    title={getTooltipTitle(model, nodeParam, t)}
    overlayClassName="black-tooltip"
  >
    <div className="w-full flex items-start justify-between overflow-hidden">
      <div className="flex items-start gap-2 flex-1 overflow-hidden">
        <div className="flex items-center gap-2">
          <img
            src={workflowModelAvatar(model)}
            className="w-[20px] h-[20px] flex-shrink-0"
          />
          <span
            className="text-xs"
            style={{
              color:
                nodeParam?.modelEnabled === false &&
                model?.llmId === nodeParam?.llmId
                  ? '#F74E43'
                  : '',
            }}
          >
            {model.name || nodeParam?.modelName}
          </span>
          <ModelStatusBlock model={model} nodeParam={nodeParam} t={t} />
        </div>
        <ModelTags tags={model?.tag} />
      </div>
    </div>
  </Tooltip>
);

const useModelSelect = (id: string, models: WorkflowModel[]) => {
  const { currentNode } = useNodeCommon({
    id,
  });
  const { t } = useTranslation();
  const user = useUserStore(state => state.user);
  const currentStore = useFlowsManager(state => state.getCurrentStore());
  const autoSaveCurrentFlow = useFlowsManager(
    state => state.autoSaveCurrentFlow
  );
  const setNode = currentStore(state => state.setNode);
  const handleResetModelParams = useMemoizedFn(
    (currentSelectModel: WorkflowModel) => {
      const configs = readModelSettings(currentSelectModel);
      setNode(id, old => {
        const extraParams: Record<string, number | boolean | null> = {};
        configs.forEach(item => {
          if (currentSelectModel.llmSource === 0) {
            extraParams[item.key] = item.default;
            Reflect.deleteProperty(old.data.nodeParam, item.key);
          } else {
            writeModelSetting(old.data.nodeParam, item.key, item.default);
          }
        });
        old.data.nodeParam.extraParams = extraParams;
        return cloneDeep(old);
      });
      autoSaveCurrentFlow();
    }
  );
  const handleRetryConfig = useMemoizedFn((data: WorkflowNodeData) => {
    if (data.retryConfig?.errorStrategy !== 1 || !currentNode) return;

    if (!checkedNodeOutputData(data?.outputs, currentNode)) {
      data.retryConfig.customOutput = JSON.stringify({ output: '' }, null, 2);
      data.nodeParam.setAnswerContentErrMsg =
        '输出中变量名校验不通过,自动生成JSON失败';
    } else {
      data.retryConfig.customOutput = JSON.stringify(
        generateOrUpdateObject(
          data?.outputs,
          isJSON(data.retryConfig.customOutput ?? '')
            ? JSON.parse(data.retryConfig.customOutput ?? 'null')
            : null
        ),
        null,
        2
      );
      data.nodeParam.setAnswerContentErrMsg = '';
    }
  });

  const updateNodeParams = useMemoizedFn(
    (data: WorkflowNodeData, value: WorkflowModel) => {
      data.nodeParam.uid = user?.uid?.toString();
      data.nodeParam.llmId = value.llmId;
      data.nodeParam.domain = value.domain;
      data.nodeParam.serviceId = value.serviceId;
      data.nodeParam.url = value.url;
      data.nodeParam.modelId = value.id;
      data.nodeParam.isThink = value.isThink;
      data.nodeParam.multiMode =
        value.capabilities?.imageInput === 'supported' || value.multiMode;
      data.nodeParam.modelName = value.name;
      data.nodeParam.modelEnabled = true;
      data.nodeParam.llmIdErrMsg = '';

      data.nodeParam.source = value.provider || 'openai';
    }
  );

  const handleModelChange = useMemoizedFn(
    (data: WorkflowNodeData, value: number | string) => {
      const currentModel = models.find(model => model.id === value);
      if (!currentModel) return;
      if (id?.startsWith('spark-llm')) {
        applyModelPorts(
          data,
          currentModel,
          t('workflow.nodes.modelSelect.modelThinkingProcess')
        );
        handleRetryConfig(data);
      }
      updateNodeParams(data, currentModel);
      setNode(id, old => {
        return {
          ...cloneDeep({
            ...old,
            data,
          }),
        };
      });
      handleResetModelParams(currentModel);
    }
  );

  return {
    handleModelChange,
  };
};

function index({ id, data }: NodeComponentProps): React.ReactElement {
  const {
    handleChangeNodeParam,
    nodeParam,
    models,
    model: currentSelectModel,
  } = useNodeCommon({
    id,
    data,
  });
  const { handleModelChange } = useModelSelect(id, models);
  const { t } = useTranslation();
  const canvasesDisabled = useFlowsManager(state => state.canvasesDisabled);
  const [showModelParmas, setShowModelParmas] = useState(false);

  const catalog = useFlowsManager(state => state.modelCatalog);
  const appId = useFlowsManager(state => state.currentFlow?.appId);
  const reloadModels = useFlowsManager(state => state.setModels);
  const catalogStatus = catalog?.appId === appId ? catalog?.status : undefined;
  const hasReference = Boolean(nodeParam.modelId || nodeParam.llmId);
  const missingModel =
    catalogStatus === 'ready' && hasReference && !currentSelectModel;

  const retainedPorts =
    currentSelectModel &&
    id.startsWith('spark-llm') &&
    ((currentSelectModel.multiMode !== true &&
      currentSelectModel.capabilities?.imageInput !== 'supported' &&
      data.inputs.some(isImagePort)) ||
      (currentSelectModel.isThink !== true &&
        data.outputs.some(isReasoningPort)));
  return (
    <div className="rounded-md relative">
      <div className="flex items-center gap-2">
        <div className="flex-1">
          <FlowSelect
            popupClassName="overscroll-contain flow-model-select-dropdown"
            getPopupContainer={triggerNode =>
              triggerNode.parentElement ?? document.body
            }
            disabled={canvasesDisabled || catalogStatus !== 'ready'}
            loading={catalogStatus === 'loading'}
            value={
              currentSelectModel?.id ??
              (hasReference
                ? nodeParam.modelName ||
                  String(nodeParam.modelId || nodeParam.llmId)
                : undefined)
            }
            onChange={value => handleModelChange(data, value)}
          >
            {models.map(model => (
              <FlowSelect.Option key={model.id} value={model.id}>
                <ModelItem model={model} nodeParam={nodeParam} t={t} />
              </FlowSelect.Option>
            ))}
          </FlowSelect>
        </div>
        {!canvasesDisabled && (
          <Button
            type="text"
            aria-label="模型参数"
            title="模型参数"
            disabled={!currentSelectModel}
            icon={<SlidersOutlined />}
            onClick={e => {
              e.stopPropagation();
              setShowModelParmas(value => !value);
            }}
          />
        )}
        {showModelParmas && currentSelectModel && (
          <ModelParams
            setShowModelParmas={setShowModelParmas}
            currentSelectModel={currentSelectModel}
            nodeParam={nodeParam}
            handleChangeNodeParam={handleChangeNodeParam}
          />
        )}
      </div>
      {catalogStatus === 'error' && (
        <p role="alert" className="text-xs">
          {t('workflow.nodes.modelSelect.loadFailed')}
          <Button
            type="link"
            size="small"
            onClick={() => appId && reloadModels(appId)}
          >
            {t('workflow.nodes.modelSelect.retry')}
          </Button>
        </p>
      )}
      {catalogStatus === 'ready' && retainedPorts && (
        <p role="status" className="text-xs">
          {t('workflow.nodes.modelSelect.retainedPorts')}
        </p>
      )}
      {missingModel && (
        <p role="alert" className="text-xs text-[#F74E43]">
          {t('workflow.nodes.modelSelect.unavailable')}
        </p>
      )}
      {!missingModel && nodeParam?.llmIdErrMsg && (
        <p className="text-xs text-[#F74E43]">{nodeParam?.llmIdErrMsg}</p>
      )}
    </div>
  );
}

export default memo(index);
