import { WorkflowNodeIcon } from '@/components/workflow/nodes/node-icon';
import { workflowModelAvatar } from '../model-avatar';
import type { ChangeNodeParameter } from '@/components/workflow/nodes/types';
import type {
  WorkflowInput,
  WorkflowOutput,
  WorkflowNodeData,
} from '@/components/workflow/types/domain';
import type {
  RefInput,
  UploadFileItem,
} from '@/components/workflow/types/drawer/chat-debugger';
import type { UseSingleNodeDebuggingReturn } from '@/components/workflow/types/drawer/single-node-debugging';
import type { NodePropsFor } from '@/components/workflow/nodes/types';
import type { NodeComponentProps } from '@/components/workflow/nodes/types';
import { NodeDebuggingStatus } from '@/components/workflow/nodes/components/node-debugger';
import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
  useMemo,
  memo,
} from 'react';
import {
  FlowTextArea,
  FlowSelect,
  FlowNodeInput,
  FLowCollapse,
  FlowUpload,
  FlowInputNumber,
} from '@/components/workflow/ui';
import { useFlowTypeRender } from '@/components/workflow/hooks/use-flow-type-render';
import {
  SourceHandle,
  TargetHandle,
} from '@/components/workflow/nodes/components/handle';
import { v4 as uuid } from 'uuid';
import { cloneDeep } from 'lodash';
import { Dropdown } from 'antd';
import useFlowsManager from '@/components/workflow/store/use-flows-manager';
import { useTranslation } from 'react-i18next';
import { useNodeCommon } from '@/components/workflow/hooks/use-node-common';
import { Iterator } from '@/components/workflow/nodes/iterator';
import { Loop } from '@/components/workflow/nodes/loop';
import { IfElse } from '@/components/workflow/nodes/if-else';
import { DecisionMaking } from '@/components/workflow/nodes/decision-making';
import { Knowledge } from '@/components/workflow/nodes/knowledge';
import { QuestionAnswer } from '@/components/workflow/nodes/question-answer';
import { Agent } from '@/components/workflow/nodes/agent';
import Remark from '@/components/workflow/nodes/components/remark';
import NodeOperation from '@/components/workflow/nodes/components/node-operation';
import ModelSelect from '@/components/workflow/nodes/components/model-select';
import { AgentMedia } from '@/components/agent-media';
import JsonMonacoEditor from '@/components/monaco-editor/JsonMonacoEditor';
import { generateUploadType } from '@/components/workflow/utils/reactflowUtils';

import dotSvg from '@/assets/imgs/workflow/dot.svg';

export const Inputs = memo(
  ({ label, inputs }: { label: string; inputs: WorkflowInput[] }) => {
    const { t } = useTranslation();
    const elementRef = useRef<HTMLDivElement>(null);
    const [showDropdown, setShowDropdown] = useState(false);

    const ItemBadge = ({
      item,
      size = 'xs',
    }: {
      item: WorkflowOutput;
      size: 'xs' | 'base';
    }): React.ReactElement => {
      const hasError = item?.nameErrMsg || item?.schema?.value?.contentErrMsg;
      const mediaKind =
        item?.fileType === 'image' ||
        (item as { customParameterType?: string })?.customParameterType ===
          'image_understanding' ||
        item?.name === 'SYSTEM_IMAGE'
          ? 'image'
          : item?.fileType === 'audio' ||
              (item as { customParameterType?: string })
                ?.customParameterType === 'audio_input' ||
              item?.name === 'SYSTEM_AUDIO'
            ? 'audio'
            : null;

      const containerStyle: React.CSSProperties = hasError
        ? {
            backgroundColor: '#fff5f5',
            border: '1px solid #f5b4b8',
            color: '#c93545',
          }
        : mediaKind === 'image'
          ? {
              backgroundColor: '#eef3ff',
              border: '1px solid #d5e2ff',
              color: '#1f42b6',
            }
          : mediaKind === 'audio'
            ? {
                backgroundColor: '#e8f7f1',
                border: '1px solid #c4ebd9',
                color: '#156643',
              }
            : {
                backgroundColor: '#f2f5fe',
                border: '1px solid transparent',
                color: '#18243d',
              };

      const labelStyle: React.CSSProperties = {
        color: hasError
          ? '#c93545'
          : mediaKind === 'image'
            ? '#315ff4'
            : mediaKind === 'audio'
              ? '#19714a'
              : '#607089',
        display: 'inline-flex',
        alignItems: 'center',
      };

      const displayName = item?.name?.trim()
        ? item?.name
        : t('workflow.nodes.common.undefined');
      const typeIcon = useFlowTypeRender(item);

      return (
        <div
          key={item?.id}
          className={`flex items-center gap-1 px-1.5 py-0.5 rounded-md text-${size} font-medium`}
          style={containerStyle}
        >
          {typeIcon && <span style={labelStyle}>{typeIcon}</span>}
          <span className="whitespace-nowrap">{displayName}</span>
        </div>
      );
    };

    const items = [
      {
        key: '1',
        label: (
          <div className="p-1 w-[300px] flex items-center gap-1 flex-wrap">
            {inputs?.map(item => (
              <ItemBadge item={item} size="base" />
            ))}
          </div>
        ),
      },
    ];

    useEffect(() => {
      if (elementRef.current) {
        const hasOverflow =
          elementRef.current.scrollHeight > elementRef.current.clientHeight ||
          elementRef.current.scrollWidth > elementRef.current.clientWidth;
        setShowDropdown(hasOverflow);
      }
    }, [inputs]);

    return (
      <>
        <div className="text-xs text-[#333] text-right self-center">
          {label}
        </div>
        <div
          className="flex items-center gap-1.5 overflow-hidden relative"
          ref={elementRef}
        >
          {inputs?.map(item => (
            <ItemBadge item={item} size="xs" />
          ))}
          {showDropdown && (
            <div className="absolute right-0 top-0 flex items-center">
              <div
                className="w-[93px] h-[20px]"
                style={{
                  background:
                    'linear-gradient(90deg, rgba(255, 255, 255, 0) 0px, rgb(252, 252, 255) 78%)',
                }}
              ></div>
              <div className="bg-[#F2F5FE] flex items-center justify-center rounded overflow-hidden absolute right-0 top-[2px]">
                <Dropdown menu={{ items }} placement="bottomRight">
                  <img
                    src={dotSvg}
                    className="w-4 h-4 cursor-pointer hover:bg-[#DDE3F1] rounded"
                    alt=""
                  />
                </Dropdown>
              </div>
            </div>
          )}
        </div>
      </>
    );
  }
);

export const Outputs = memo(
  ({
    data,
    label,
    outputs,
  }: {
    data: WorkflowNodeData;
    label: string;
    outputs: WorkflowOutput[];
  }) => {
    const { t } = useTranslation();
    const elementRef = useRef<HTMLDivElement>(null);
    const [showDropdown, setShowDropdown] = useState(false);

    const ItemBadge = ({
      item,
      size = 'xs',
    }: {
      item: WorkflowOutput;
      size?: 'xs' | 'base';
    }): React.ReactElement => {
      return (
        <div
          key={item?.id}
          className={`flex items-center gap-0.5 px-1 py-0.5 rounded font-medium text-${size}`}
          style={{
            backgroundColor: item?.nameErrMsg ? '#F0AE784D' : '#F2F5FE',
            color: item?.nameErrMsg ? '#ff7300' : '',
          }}
        >
          <span
            style={{
              color: item?.nameErrMsg ? '#f4c69e' : '#7F7F7F',
            }}
          >
            {useFlowTypeRender(item)}
          </span>
          <span className="whitespace-nowrap">
            {item?.name?.trim()
              ? item?.name
              : t('workflow.nodes.common.undefined')}
          </span>
        </div>
      );
    };

    const exceptionHandlingOutput = useMemo(() => {
      return (data?.retryConfig?.errorStrategy === 2 ||
        data?.retryConfig?.errorStrategy === 1) &&
        data?.retryConfig?.shouldRetry
        ? [
            {
              id: uuid(),
              name: 'errorCode',
              schema: {
                type: 'string',
                default: t('workflow.exceptionHandling.errorCode'),
              },
              nameErrMsg: '',
            },
            {
              id: uuid(),
              name: 'errorMessage',
              schema: {
                type: 'string',
                default: t('workflow.exceptionHandling.errorMessage'),
              },
              nameErrMsg: '',
            },
          ]
        : [];
    }, [data?.retryConfig?.errorStrategy, data?.retryConfig?.shouldRetry]);

    const finallyOutputs = useMemo(() => {
      return [...outputs, ...exceptionHandlingOutput];
    }, [outputs, exceptionHandlingOutput]);

    const items = [
      {
        key: '1',
        label: (
          <div className="p-1 w-[300px] flex items-center gap-1 flex-wrap">
            {finallyOutputs?.map(item => (
              <ItemBadge item={item} size="base" />
            ))}
          </div>
        ),
      },
    ];

    useEffect(() => {
      if (elementRef.current) {
        const hasOverflow =
          elementRef.current.scrollHeight > elementRef.current.clientHeight ||
          elementRef.current.scrollWidth > elementRef.current.clientWidth;
        setShowDropdown(hasOverflow);
      }
    }, [finallyOutputs]);

    return (
      <>
        <div className="text-xs text-[#333] text-right self-center">
          {label}
        </div>
        <div
          className="flex items-center gap-1.5 overflow-hidden relative"
          ref={elementRef}
        >
          {finallyOutputs?.map(item => (
            <ItemBadge item={item} size="xs" />
          ))}
          {showDropdown && (
            <div className="absolute right-0 top-0 flex items-center">
              <div
                className="w-[93px] h-[20px]"
                style={{
                  background:
                    'linear-gradient(90deg, rgba(255, 255, 255, 0) 0px, rgb(252, 252, 255) 78%)',
                }}
              ></div>
              <div className="bg-[#F2F5FE] flex items-center justify-center rounded overflow-hidden absolute right-0 top-[2px]">
                <Dropdown menu={{ items }} placement="bottomRight">
                  <img
                    src={dotSvg}
                    className="w-4 h-4 cursor-pointer hover:bg-[#DDE3F1] rounded"
                    alt=""
                  />
                </Dropdown>
              </div>
            </div>
          )}
        </div>
      </>
    );
  }
);

export const Label = memo(
  ({
    data,
    id,
    maxWidth = 130,
    labelInput = 'labelInput',
  }: NodeComponentProps & { maxWidth?: number; labelInput?: string }) => {
    const { isStartOrEndNode } = useNodeCommon({ id, data });
    const getCurrentStore = useFlowsManager(state => state.getCurrentStore);
    const autoSaveCurrentFlow = useFlowsManager(
      state => state.autoSaveCurrentFlow
    );
    const canPublishSetNot = useFlowsManager(state => state.canPublishSetNot);
    const currentStore = getCurrentStore();
    const setNode = currentStore(state => state.setNode);
    const updateNodeNameStatus = currentStore(
      state => state.updateNodeNameStatus
    );

    const handleChangeNodeParam = useCallback<ChangeNodeParameter>(
      (fn, value) => {
        setNode(id, old => {
          fn(old.data, value);
          return {
            ...cloneDeep(old),
          };
        });
        autoSaveCurrentFlow();
        canPublishSetNot();
      },
      [id, autoSaveCurrentFlow]
    );

    const labelInputId = useMemo(() => {
      return id + labelInput;
    }, [id, labelInput]);

    return (
      <>
        {data?.labelEdit ? (
          <FlowNodeInput
            nodeId={id}
            id={labelInputId}
            value={data?.label}
            onChange={value =>
              handleChangeNodeParam(
                (data, value) => (data.label = value),
                value
              )
            }
            onBlur={() => {
              updateNodeNameStatus(id);
              autoSaveCurrentFlow();
            }}
            style={{
              maxWidth: maxWidth,
            }}
          />
        ) : (
          <h2
            className="text-base font-medium text-overflow"
            style={{
              maxWidth: maxWidth,
            }}
            title={data?.label}
            onDoubleClick={() =>
              !isStartOrEndNode && updateNodeNameStatus(id, labelInputId)
            }
          >
            {data?.label}
          </h2>
        )}
      </>
    );
  }
);

export const ExceptionContent = memo(({ id, data }: NodeComponentProps) => {
  const { t } = useTranslation();
  const { isConnectable, exceptionHandleId } = useNodeCommon({ id, data });

  return (
    <>
      {data?.retryConfig?.shouldRetry &&
      data?.retryConfig?.errorStrategy === 2 ? (
        <>
          <div className="text-[333] text-right">
            {t('workflow.exceptionHandling.title')}
          </div>
          <span className="relative exception-handle-edge">
            {t(
              'workflow.exceptionHandling.exceptionMethods.executeExceptionFlow.label'
            )}
            <SourceHandle
              nodeId={id}
              id={exceptionHandleId}
              isConnectable={isConnectable}
            />
          </span>
        </>
      ) : null}
    </>
  );
});

export const Model = memo(({ model }: NodePropsFor<'model'>) => {
  const { t } = useTranslation();
  return (
    <>
      <div className="text-[#333] text-right">
        {t('workflow.nodes.largeModelNode.model')}
      </div>
      <div className="flex items-center gap-1">
        <img
          src={workflowModelAvatar(model)}
          className="w-[14px] h-[14px]"
          alt=""
        />
        <span>{model?.name}</span>
      </div>
    </>
  );
});

interface IteratorChildNodeProps extends NodeComponentProps {}

// 迭代器子节点组件
export const IteratorChildNode = memo<IteratorChildNodeProps>(
  ({ id, data }: NodePropsFor<'id' | 'data'>) => {
    const { isConnectable, isIteratorStart, isIteratorEnd } = useNodeCommon({
      id,
      data,
    });
    const hasTargetHandle = !isIteratorStart;
    const hasSourceHandle = !isIteratorEnd;
    return (
      <div className="px-4 py-2 iterator-child-node">
        <span>{data?.label}</span>
        {hasTargetHandle && <TargetHandle isConnectable={isConnectable} />}
        {hasSourceHandle && (
          <SourceHandle
            nodeId={id}
            isConnectable={isConnectable}
            id={data?.nodeParam?.handlingEdge}
          />
        )}
      </div>
    );
  }
);

interface NodeHeaderProps extends NodeComponentProps {}

// 节点头部组件
export const NodeHeader = memo<NodeHeaderProps>(
  ({ id, data }: NodePropsFor<'id' | 'data'>) => {
    const { hasTargetHandle, hasSourceHandle, isConnectable, sourceHandleId } =
      useNodeCommon({
        id,
        data,
      });

    const { renderTypeOneClickUpdate, nodeIcon, showNodeOperation } =
      useNodeCommon({
        id,
        data,
      });

    return (
      <div className="w-full flex items-center justify-between px-[14px] relative pt-[14px]">
        <div className="flex items-center gap-3">
          <WorkflowNodeIcon
            nodeType={id.split('::')[0] || ''}
            src={nodeIcon}
            className="w-[18px] h-[18px]"
          />
          <Label id={id} data={data} />
          {renderTypeOneClickUpdate()}
        </div>
        {showNodeOperation && (
          <NodeOperation id={id} data={data} labelInput="labelInput" />
        )}
        {hasTargetHandle && <TargetHandle isConnectable={isConnectable} />}
        {hasSourceHandle && (
          <SourceHandle
            id={sourceHandleId}
            nodeId={id}
            isConnectable={isConnectable}
          />
        )}
      </div>
    );
  }
);

interface NodeContentProps extends NodeComponentProps {}

// 节点内容组件
export const NodeContent = memo<NodeContentProps>(
  ({ id, data }: NodePropsFor<'id' | 'data'>) => {
    const {
      model,
      isKnowledgeNode,
      isQuestionAnswerNode,
      isDecisionMakingNode,
      isIfElseNode,
      isIteratorNode,
      isLoopNode,
      isAgentNode,
      showInputs,
      showOutputs,
      showExceptionFlow,
      inputLabel,
      outputLabel,
    } = useNodeCommon({
      id,
      data,
    });

    return (
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'auto minmax(0, 1fr)',
          gap: '6px',
          fontSize: 12,
          marginTop: 8,
          padding: '0 14px',
        }}
      >
        {showInputs && <Inputs inputs={data?.inputs} label={inputLabel} />}
        {showOutputs && (
          <Outputs outputs={data?.outputs} data={data} label={outputLabel} />
        )}
        {model && <Model model={model} />}
        {isKnowledgeNode && (
          <Knowledge data={data} repoList={data?.nodeParam?.repoList} />
        )}
        {isQuestionAnswerNode && <QuestionAnswer id={id} data={data} />}
        {isDecisionMakingNode && <DecisionMaking id={id} data={data} />}
        {isIfElseNode && <IfElse id={id} data={data} />}
        {isIteratorNode && <Iterator id={id} />}
        {isLoopNode && <Loop id={id} />}
        {isAgentNode && <Agent id={id} data={data} />}
        {showExceptionFlow && <ExceptionContent id={id} data={data} />}
      </div>
    );
  }
);

interface NodeWrapperProps extends NodeComponentProps {
  children: React.ReactNode;
  className?: string;
}

// 节点包装器组件
export const NodeWrapper = memo<NodeWrapperProps>(
  ({ id, data, children }: NodePropsFor<'id' | 'data' | 'children'>) => {
    const { handleNodeClick, isIteratorNode, isLoopNode } = useNodeCommon({
      id,
      data,
    });

    return (
      <div
        id={id}
        className="min-w-[360px] pb-[14px]"
        onClick={handleNodeClick}
        style={{
          maxWidth: isIteratorNode || isLoopNode ? '' : '360px',
        }}
      >
        {data?.nodeParam?.remarkVisible && <Remark id={id} data={data} />}
        {data.status && (
          <NodeDebuggingStatus
            id={id}
            status={data.status}
            debuggerResult={data.debuggerResult}
          />
        )}
        {children}
      </div>
    );
  }
);

export const ModelSection = memo(
  ({ id, data }: NodeComponentProps): React.ReactElement => {
    const { t } = useTranslation();
    return (
      <FLowCollapse
        label={
          <h2 className="text-base font-medium">
            {t('workflow.nodes.largeModelNode.model')}
          </h2>
        }
        content={
          <div className="rounded-md px-[18px] pb-3">
            <ModelSelect id={id} data={data} />
          </div>
        }
      />
    );
  }
);

interface DebugInputParameter extends Omit<RefInput, 'id'> {
  schema?: { type?: string };
  description?: string;
}

type DebugInputActions = Pick<
  UseSingleNodeDebuggingReturn,
  'uploadComplete' | 'handleFileUpload' | 'handleDeleteFile'
> & {
  nodeId?: string;
  uploadFile?: (
    file: File,
    field: string,
    index: number,
    fileId: string
  ) => Promise<void>;
  disabled?: boolean;
  handleChangeParam: <Value>(
    index: number,
    update: (data: { default?: unknown }, value: Value) => void,
    value: Value
  ) => void;
};

function isUploadFileItem(value: unknown): value is UploadFileItem {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    'name' in value &&
    typeof value.name === 'string' &&
    'size' in value &&
    typeof value.size === 'number' &&
    'loading' in value &&
    typeof value.loading === 'boolean'
  );
}

const getMaxSize = (fileType: string | undefined): number => {
  if (fileType === 'image') return 3;
  if (fileType === 'video') return 500;
  return 50;
};

const renderFileUpload = (
  params: DebugInputParameter,
  index: number,
  {
    uploadComplete,
    handleFileUpload,
    handleDeleteFile,
    uploadFile,
    nodeId,
    disabled,
  }: DebugInputActions
): React.ReactElement => {
  const multiple = ['array-string', 'array'].includes(
    params.schema?.type || params.type || ''
  );
  const configuredMaxSize = getMaxSize(params.fileType);
  const uploadedFiles = Array.isArray(params.default)
    ? params.default.filter(isUploadFileItem)
    : [];
  const showDropzone = multiple || uploadedFiles.length === 0;

  return (
    <div className="flow-upload-field">
      <div hidden={!showDropzone}>
        <FlowUpload
          {...{
            multiple,
            field: params.name,
            nodeId,
            publicPolicy: params.uploadPolicy,
            removeFile: fileId => handleDeleteFile(index, fileId),
            uploadType: generateUploadType(params.fileType ?? ''),
            uploadComplete: (event, fileId) =>
              uploadComplete(event, index, fileId),
            handleFileUpload: (file, fileId) =>
              handleFileUpload(file, index, multiple, fileId),
            uploadFile: uploadFile
              ? (file, fileId) => uploadFile(file, params.name, index, fileId)
              : undefined,
            disabled,
            maxSize: uploadFile
              ? Math.min(configuredMaxSize, 19)
              : configuredMaxSize,
          }}
        />
      </div>
      {uploadedFiles.length > 0 && (
        <div className="attachment-strip attachment-strip--draft">
          {uploadedFiles.map(file => (
            <AgentMedia
              key={file.id}
              file={{
                id: file.id,
                name: file.name,
                size: file.size,
                contentType: file.localFile?.type,
              }}
              localFile={file.localFile}
              uploading={file.loading}
              onRemove={() => handleDeleteFile(index, file.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
};

const renderString = (
  params: DebugInputParameter,
  index: number,
  handleChangeParam: DebugInputActions['handleChangeParam']
): React.ReactElement => {
  return (
    <FlowTextArea
      style={{
        height: 30,
        minHeight: 30,
        maxHeight: 200,
      }}
      adaptiveHeight={true}
      placeholder={params?.description || '请输入'}
      value={typeof params.default === 'string' ? params.default : ''}
      onChange={e =>
        handleChangeParam(
          index,
          d => (d.default = e.target.value),
          e.target.value
        )
      }
      onKeyDown={e => {
        if (e.key === 'Tab') {
          e.preventDefault();
          handleChangeParam(
            index,
            d =>
              (d.default =
                (typeof params.default === 'string' ? params.default : '') +
                '\t'),
            (typeof params.default === 'string' ? params.default : '') + '\t'
          );
        }
      }}
    />
  );
};

const renderInteger = (
  params: DebugInputParameter,
  index: number,
  handleChangeParam: DebugInputActions['handleChangeParam']
): React.ReactElement => (
  <FlowInputNumber
    step={1}
    precision={0}
    value={typeof params.default === 'number' ? params.default : null}
    className="pt-0.5 w-full"
    onChange={value =>
      handleChangeParam(index, d => (d.default = value), value)
    }
  />
);

const renderNumber = (
  params: DebugInputParameter,
  index: number,
  handleChangeParam: DebugInputActions['handleChangeParam']
): React.ReactElement => (
  <FlowInputNumber
    value={typeof params.default === 'number' ? params.default : null}
    className="pt-0.5 w-full"
    onChange={value =>
      handleChangeParam(index, d => (d.default = value), value)
    }
  />
);

const renderBoolean = (
  params: DebugInputParameter,
  index: number,
  handleChangeParam: DebugInputActions['handleChangeParam']
): React.ReactElement => (
  <FlowSelect
    value={
      typeof params.default === 'boolean' ? String(params.default) : undefined
    }
    options={[
      { label: 'true', value: 'true' },
      { label: 'false', value: 'false' },
    ]}
    onChange={value =>
      handleChangeParam(
        index,
        d => (d.default = value === 'true'),
        value === 'true'
      )
    }
  />
);

const renderJsonEditor = (
  params: DebugInputParameter,
  index: number,
  handleChangeParam: DebugInputActions['handleChangeParam']
): React.ReactElement => (
  <JsonMonacoEditor
    value={
      typeof params.default === 'string'
        ? params.default
        : JSON.stringify(params.default)
    }
    onChange={value =>
      handleChangeParam(index, d => (d.default = value), value)
    }
  />
);

export const renderParamInput = (
  params: DebugInputParameter,
  index: number,
  fnc: DebugInputActions
): React.ReactElement | null => {
  const { handleChangeParam } = fnc;
  const type = params?.schema?.type || params?.type;
  if (params?.fileType) return renderFileUpload(params, index, fnc);

  switch (type) {
    case 'string':
      return renderString(params, index, handleChangeParam);
    case 'integer':
      return renderInteger(params, index, handleChangeParam);
    case 'number':
      return renderNumber(params, index, handleChangeParam);
    case 'boolean':
      return renderBoolean(params, index, handleChangeParam);
    case 'object':
    default:
      if (type?.includes('array') || type === 'object')
        return renderJsonEditor(params, index, handleChangeParam);
      return null;
  }
};
