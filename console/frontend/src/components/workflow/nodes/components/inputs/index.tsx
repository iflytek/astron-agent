import type { NodeComponentProps } from '@/components/workflow/nodes/types';
import { inputReference } from '@/components/workflow/nodes/types';
import type { ChangeInputParameter } from '@/components/workflow/nodes/types';
import type {
  WorkflowInput,
  WorkflowReference,
} from '@/components/workflow/types/domain';
import React, { memo } from 'react';
import { Button, Dropdown, Tooltip } from 'antd';
import { modelMediaKind } from '../../model-ports';
import type { ModelCapabilities } from '@/types/model';
import {
  DeleteOutlined,
  PlusOutlined,
  PictureOutlined,
  AudioOutlined,
} from '@ant-design/icons';
import { useTranslation } from 'react-i18next';
import {
  FlowNodeInput,
  FlowSelect,
  FlowCascader,
  FLowCollapse,
} from '@/components/workflow/ui';
import ChatHistory from '@/components/workflow/nodes/components/chat-history';
import useFlowsManager from '@/components/workflow/store/use-flows-manager';
import { useNodeCommon } from '@/components/workflow/hooks/use-node-common';
import { EnabledChatHistory } from '@/components/workflow/nodes/components/single-input';
import { ValidationField } from '@/components/workflow/nodes/components/validation-indicator';

interface InputFieldProps extends NodeComponentProps {
  item: WorkflowInput;
}

interface InputChangeProps {
  id: string;
  item: WorkflowInput;
  handleChangeInputParam: ChangeInputParameter;
}

interface ReferenceFieldProps extends InputChangeProps {
  isFixedInputsNode: boolean;
  references: WorkflowReference[];
}

function NameField({
  id,
  item,
  handleChangeInputParam,
}: InputChangeProps): React.ReactElement {
  const { t } = useTranslation();
  const kind = modelMediaKind(item);
  const Icon = kind === 'image' ? PictureOutlined : AudioOutlined;
  return (
    <ValidationField error={item?.nameErrMsg}>
      <div
        className={`workflow-parameter-name-box${
          kind
            ? ` workflow-parameter-name-media workflow-parameter-name-${kind}`
            : ''
        }`}
      >
        {kind && (
          <Tooltip title={t(`workflow.nodes.common.${kind}Input`)}>
            <span
              className={`workflow-media-kind-badge workflow-media-kind-badge--${kind}`}
              aria-label={t(`workflow.nodes.common.${kind}Input`)}
            >
              <Icon />
            </span>
          </Tooltip>
        )}
        <FlowNodeInput
          nodeId={id}
          id={`${id}-${item.id}-name`}
          className="min-w-0 flex-1"
          aria-label="参数名称"
          aria-invalid={Boolean(item?.nameErrMsg)}
          maxLength={30}
          value={item.name}
          onChange={value =>
            handleChangeInputParam(
              item.id,
              (data, val) => {
                if (kind) {
                  data.fileType = kind;
                  data.customParameterType =
                    kind === 'image' ? 'image_understanding' : 'audio_input';
                }
                data.name = val;
              },
              value
            )
          }
        />
      </div>
    </ValidationField>
  );
}
export function TypeSelector({
  id,
  data,
  item,
}: InputFieldProps): React.ReactElement {
  const { handleChangeInputParam, isIteratorNode, isFixedInputsNode } =
    useNodeCommon({
      id,
      data,
    });
  const { t } = useTranslation();
  if (isIteratorNode) return <>Array</>;

  return (
    <FlowSelect
      aria-label={`${item.name || '参数'}的赋值方式`}
      value={item?.schema?.value?.type}
      options={[
        {
          label: t('workflow.nodes.common.input'),
          value: 'literal',
          disabled: id.startsWith('agent::') && !!modelMediaKind(item),
        },
        { label: t('workflow.nodes.common.reference'), value: 'ref' },
      ]}
      onChange={(value: 'literal' | 'ref') =>
        handleChangeInputParam(
          item.id,
          (data, val) => {
            if (val === 'literal') {
              data.schema.value = {
                ...data.schema.value,
                type: 'literal',
                content: '',
              };
              if (!isFixedInputsNode) {
                data.schema.type = 'string';
              }
            } else {
              data.schema.value = {
                ...data.schema.value,
                type: 'ref',
                content: {},
              };
            }
          },
          value
        )
      }
    />
  );
}

export function ValueField({
  id,
  data,
  item,
}: InputFieldProps): React.ReactElement {
  const { references, handleChangeInputParam, isFixedInputsNode } =
    useNodeCommon({ id, data });
  const valueType = item?.schema?.value?.type;

  if (valueType === 'literal') {
    return (
      <LiteralField
        id={id}
        item={item}
        handleChangeInputParam={handleChangeInputParam}
      />
    );
  }

  return (
    <ReferenceField
      isFixedInputsNode={isFixedInputsNode}
      id={id}
      item={item}
      references={references}
      handleChangeInputParam={handleChangeInputParam}
    />
  );
}

/** 单独拆出 literal 输入 */
export function LiteralField({
  id,
  item,
  handleChangeInputParam,
}: InputChangeProps): React.ReactElement {
  return (
    <ValidationField error={item?.schema?.value?.contentErrMsg}>
      <FlowNodeInput
        nodeId={id}
        aria-label={`${item.name || '参数'}的值`}
        aria-invalid={Boolean(item?.schema?.value?.contentErrMsg)}
        value={
          item.schema.value.type === 'literal'
            ? typeof item.schema.value.content === 'string'
              ? item.schema.value.content
              : JSON.stringify(item.schema.value.content)
            : ''
        }
        onChange={value =>
          handleChangeInputParam(
            item.id,
            (data, val) => (data.schema.value.content = val),
            value
          )
        }
      />
    </ValidationField>
  );
}

function RemoveButton({
  id,
  data,
  item,
}: InputFieldProps): React.ReactElement | null {
  const { allowNoInputParams, canvasesDisabled, handleRemoveInputLine } =
    useNodeCommon({ id, data });
  if (!allowNoInputParams || canvasesDisabled) return null;

  return (
    <Tooltip title="删除参数">
      <Button
        type="text"
        size="small"
        className="workflow-parameter-remove"
        aria-label={`删除参数 ${item.name || ''}`}
        icon={<DeleteOutlined />}
        onClick={() => handleRemoveInputLine(item.id)}
      />
    </Tooltip>
  );
}

/** 单独拆出引用选择 */
function ReferenceField({
  isFixedInputsNode,
  id,
  item,
  references,
  handleChangeInputParam,
}: ReferenceFieldProps): React.ReactElement {
  const currentStore = useFlowsManager(state => state.getCurrentStore());
  const checkNode = currentStore(state => state.checkNode);
  const autoSaveCurrentFlow = useFlowsManager(
    state => state.autoSaveCurrentFlow
  );
  const reference = inputReference(item);
  const cascaderValue =
    reference?.nodeId && reference.name
      ? [reference.nodeId, reference.name]
      : [];

  const handleSelect = (node: WorkflowReference): void =>
    handleChangeInputParam(
      item.id,
      (data, val) => {
        data.schema.value.content = val.content;
        if (!isFixedInputsNode) {
          data.schema.type = val.type ?? data.schema.type;
        }
        data.fileType = modelMediaKind(data) ?? val.fileType;
      },
      {
        content: {
          id: node.id,
          nodeId: node.originId,
          name: node.value,
        },
        type: node.type,
        fileType: node?.fileType,
      }
    );

  return (
    <ValidationField error={item?.schema?.value?.contentErrMsg} hasArrow>
      <FlowCascader
        aria-label={`${item.name || '参数'}引用的变量`}
        value={cascaderValue}
        options={references}
        handleTreeSelect={handleSelect}
        onBlur={() => {
          checkNode(id);
          autoSaveCurrentFlow();
        }}
      />
    </ValidationField>
  );
}

export function ErrorMessages({
  item: _item,
}: {
  item: WorkflowInput;
}): React.ReactElement | null {
  return null;
}

function index({
  id,
  data,
  agentCapabilities,
}: React.PropsWithChildren<NodeComponentProps> & {
  allowAdd?: boolean;
  agentCapabilities?: ModelCapabilities;
}): React.ReactElement {
  const {
    inputs,
    handleAddInputLine,
    handleChangeInputParam,
    allowAddInput,
    nodeType,
    model,
  } = useNodeCommon({ id, data });
  const { t } = useTranslation();

  const isModelNode = nodeType === 'spark-llm' || nodeType === 'agent';
  const capabilities =
    nodeType === 'agent' ? agentCapabilities : model?.capabilities;
  const addButton = (
    <Button
      type="text"
      size="small"
      className="workflow-add-parameter"
      icon={<PlusOutlined />}
      aria-haspopup={isModelNode ? 'menu' : undefined}
      onClick={isModelNode ? undefined : (): void => handleAddInputLine()}
    >
      {t('workflow.nodes.common.add')}
    </Button>
  );
  const addControl = isModelNode ? (
    <Dropdown
      trigger={['click']}
      autoFocus
      menu={{
        items: (['variable', 'image', 'audio'] as const).map(kind => {
          const disabled =
            (kind !== 'variable' &&
              capabilities?.[kind === 'image' ? 'imageInput' : 'audioInput'] ===
                'unsupported') ||
            (kind === 'audio' &&
              nodeType === 'spark-llm' &&
              (model?.provider ?? data.nodeParam.source) === 'anthropic');
          return {
            key: kind,
            label: t(`workflow.nodes.common.${kind}Input`),
            disabled,
            title: disabled
              ? t('workflow.nodes.common.unsupportedInput')
              : undefined,
          };
        }),
        onClick: ({ key }) =>
          handleAddInputLine(
            key === 'audio' || key === 'image' ? key : undefined
          ),
      }}
    >
      {addButton}
    </Dropdown>
  ) : (
    addButton
  );

  return (
    <FLowCollapse
      label={
        <div className="w-full flex items-center cursor-pointer gap-2">
          <div className="flex items-center justify-between text-base font-medium flex-1">
            <div>{t('common.input')}</div>
            <EnabledChatHistory id={id} data={data} />
          </div>
        </div>
      }
      content={
        <div className="workflow-parameter-list">
          {data?.nodeParam?.enableChatHistoryV2?.isEnabled && (
            <ChatHistory id={id} data={data} />
          )}
          {inputs.map(item => (
            <div key={item.id} className="workflow-parameter-field">
              <div className="workflow-parameter-row">
                <div className="workflow-parameter-name">
                  <label className="sr-only" htmlFor={`${id}-${item.id}-name`}>
                    {t('workflow.nodes.common.parameterName')}
                  </label>
                  <NameField
                    id={id}
                    item={item}
                    handleChangeInputParam={handleChangeInputParam}
                  />
                </div>
                <TypeSelector id={id} data={data} item={item} />
                <ValueField id={id} data={data} item={item} />
                <RemoveButton item={item} id={id} data={data} />
              </div>
              <ErrorMessages item={item} />
            </div>
          ))}
          {allowAddInput && addControl}
        </div>
      }
    />
  );
}

export default memo(index);
