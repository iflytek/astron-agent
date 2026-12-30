import type { MenuProps } from 'antd';
import type { NodeComponentProps } from '@/components/workflow/nodes/types';
import type {
  WorkflowNode,
  WorkflowDebugNode,
  WorkflowNodeData,
} from '@/components/workflow/types/domain';
import type {
  RefInput,
  NodeDebuggerResult,
  ChatDebuggerNodeData,
} from '@/components/workflow/types/drawer/chat-debugger';
type MenuClickEvent = Parameters<NonNullable<MenuProps['onClick']>>[0];

import React, { useEffect, useMemo, useRef, useState, memo } from 'react';
import { cloneDeep } from 'lodash';
import { message, Button, Dropdown, Space, Tooltip } from 'antd';
import {
  EditOutlined,
  MoreOutlined,
  PlayCircleOutlined,
  CopyOutlined,
  DeleteOutlined,
  FileTextOutlined,
} from '@ant-design/icons';
import useFlowsManager from '@/components/workflow/store/use-flows-manager';
import SingleNodeDebugging from '@/components/workflow/drawer/single-node-debugging';
import { generateDefaultInput } from '@/components/workflow/utils/reactflowUtils';
import { useTranslation } from 'react-i18next';
import { useMemoizedFn } from 'ahooks';
import { useLocation } from 'react-router-dom';
import { useNodeCommon } from '@/components/workflow/hooks/use-node-common';

import { debugInputType } from '../../model-ports';
import { debugWorkflowNode } from '@/services/flow';
import { getActiveImportDependencyIssues } from '@/components/workflow/utils/workflow-import-dependencies';
import useFlowStore from '@/components/workflow/store/use-flow-store';
import {
  createWorkflowIdentity,
  executeNodeDebugRequest,
  isNodeDebugCancellation,
  mergeNodeDebugRequest,
  mergeNodeDebugState,
  nodeDebugRequestCoordinator,
} from './node-debug-request';

type UnknownRecord = Record<string, unknown>;

const asRecord = (value: unknown): UnknownRecord | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;

const errorDetails = (error: unknown): { code?: number; message?: string } => {
  const record = asRecord(error);
  return {
    code: typeof record?.code === 'number' ? record.code : undefined,
    message:
      typeof record?.message === 'string' && record.message.trim()
        ? record.message.trim()
        : undefined,
  };
};

const parseDebugValue = (value: unknown): unknown => {
  if (typeof value !== 'string' || !value.trim()) return value || undefined;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

const useInvalidateNodeDebugOnWorkflowChange = (
  workflowIdentity: string,
  setShowNodeList: (show: boolean) => void,
  setSingleNodeDebuggingInfo: (info: {
    nodeId: string;
    controller: AbortController | null;
  }) => void
): React.MutableRefObject<number | null> => {
  const activeRequestIdRef = useRef<number | null>(null);

  useEffect(() => {
    return (): void => {
      const requestId = activeRequestIdRef.current;
      if (
        requestId === null ||
        !nodeDebugRequestCoordinator.invalidate(requestId)
      ) {
        return;
      }
      activeRequestIdRef.current = null;
      setShowNodeList(true);
      setSingleNodeDebuggingInfo({ nodeId: '', controller: null });
    };
  }, [workflowIdentity, setShowNodeList, setSingleNodeDebuggingInfo]);

  return activeRequestIdRef;
};

const useNodeDebugger = (
  id: string,
  data: WorkflowNodeData,
  labelInput: string
) => {
  const { currentNode } = useNodeCommon({ id, data });
  const { t } = useTranslation();
  const location = useLocation();
  const setShowNodeList = useFlowsManager(state => state.setShowNodeList);
  const autoSaveCurrentFlow = useFlowsManager(
    state => state.autoSaveCurrentFlow
  );
  const flushCurrentFlow = useFlowsManager(state => state.flushCurrentFlow);
  const currentStore = useFlowsManager(state => state.getCurrentStore());
  const currentFlow = useFlowsManager(state => state.currentFlow);
  const setSingleNodeDebuggingInfo = useFlowsManager(
    state => state.setSingleNodeDebuggingInfo
  );
  const checkFlow = useFlowsManager(state => state.checkFlow);
  const setOpenOperationResult = useFlowsManager(
    state => state.setOpenOperationResult
  );
  const nodes = currentStore(state => state.nodes);
  const checkNode = currentStore(state => state.checkNode);
  const setNode = currentStore(state => state.setNode);
  const [open, setOpen] = useState(false);
  const [refInputs, setRefInputs] = useState<RefInput[]>([]);
  const routeIdentity = `${location.pathname}${location.search}`;
  const workflowIdentity = createWorkflowIdentity({
    ...currentFlow,
    routeIdentity,
  });
  const currentWorkflowIdentityRef = useRef(workflowIdentity);
  currentWorkflowIdentityRef.current = workflowIdentity;
  const activeRequestIdRef = useInvalidateNodeDebugOnWorkflowChange(
    workflowIdentity,
    setShowNodeList,
    setSingleNodeDebuggingInfo
  );

  const blockForImportDependencies = useMemoizedFn((): boolean => {
    const workflowNodes = useFlowStore.getState().nodes;
    if (getActiveImportDependencyIssues(workflowNodes).length === 0)
      return false;
    checkFlow();
    setOpenOperationResult(true);
    message.error(
      t('workflow.promptDebugger.importDependencyExecutionBlocked')
    );
    return true;
  });

  const nodeDebugExect = useMemoizedFn(
    (currentNode: WorkflowNode, debuggerNode: WorkflowDebugNode) => {
      if (blockForImportDependencies()) return;
      const setDebugState = (
        status: NonNullable<ChatDebuggerNodeData['status']>,
        debuggerResult?: Omit<NodeDebuggerResult, 'done'>
      ): void => {
        setNode(id, latestNode => {
          if (!latestNode) return latestNode;
          return mergeNodeDebugState(latestNode, {
            status,
            debuggerResult: debuggerResult
              ? { ...debuggerResult, done: status !== 'running' }
              : undefined,
          });
        });
      };

      const execution = executeNodeDebugRequest({
        workflowIdentity,
        flushCurrentFlow,
        isWorkflowCurrent: identity => {
          const latestFlow = useFlowsManager.getState().currentFlow;
          return (
            currentWorkflowIdentityRef.current === identity &&
            createWorkflowIdentity({ ...latestFlow, routeIdentity }) ===
              identity
          );
        },
        request: signal => {
          const manager = useFlowsManager.getState();
          const latestFlow = manager.currentFlow;
          const latestNode = manager
            .getCurrentStore()
            .getState()
            .nodes.find(node => node.id === id);
          if (!latestNode) {
            throw new Error(
              t('workflow.promptDebugger.nodeDebugRequestFailed')
            );
          }
          const requestNode = cloneDeep(
            mergeNodeDebugRequest(latestNode, currentNode, debuggerNode)
          );
          return debugWorkflowNode(
            id,
            {
              flowId: latestFlow?.flowId,
              name: latestFlow?.name,
              description: latestFlow?.description,
              ...(manager.historyVersion
                ? { version: manager.historyVersionData?.versionNum }
                : {}),
              data: {
                nodes: [requestNode],
                edges: [],
              },
            },
            signal
          );
        },
        onRunning: ({ controller }) => {
          setDebugState('running');
          setShowNodeList(false);
          setSingleNodeDebuggingInfo({ nodeId: id, controller });
        },
        onSuccess: (res: unknown) => {
          const result = asRecord(res) ?? {};
          const tokenCost = asRecord(result.token_cost);
          setDebugState('success', {
            timeCost:
              typeof result.node_exec_cost === 'number'
                ? result.node_exec_cost
                : undefined,
            tokenCost:
              typeof tokenCost?.total_tokens === 'number'
                ? tokenCost.total_tokens || undefined
                : undefined,
            input: parseDebugValue(result.input),
            rawOutput: result.raw_output,
            output: parseDebugValue(result.output),
          });
        },
        onFailure: (error: unknown, { controller }) => {
          if (isNodeDebugCancellation(error, controller.signal)) {
            setDebugState('cancel', {
              cancelReason: t('workflow.promptDebugger.nodeDebugCancelled'),
            });
          } else {
            const details = errorDetails(error);
            const isDependencyGuard = details.code === 8129;
            setDebugState('failed', {
              failedReason: isDependencyGuard
                ? t('workflow.promptDebugger.importDependencyExecutionBlocked')
                : details.message ||
                  t('workflow.promptDebugger.nodeDebugRequestFailed'),
            });
          }
        },
        onFlushFailure: (error: unknown) => {
          const details = errorDetails(error);
          const failedReason =
            details.message ||
            t('workflow.promptDebugger.nodeDebugRequestFailed');
          setDebugState('failed', { failedReason });
          message.error(failedReason);
        },
        onSuperseded: () => {
          setDebugState('cancel', {
            cancelReason: t('workflow.promptDebugger.nodeDebugCancelled'),
          });
        },
        onSettled: ({ requestId }) => {
          if (activeRequestIdRef.current === requestId) {
            activeRequestIdRef.current = null;
          }
          setShowNodeList(true);
          setSingleNodeDebuggingInfo({ nodeId: '', controller: null });
        },
      });
      activeRequestIdRef.current = execution.request.requestId;
      void execution.completion;
    }
  );

  const handleNodeDebug = useMemoizedFn(() => {
    if (blockForImportDependencies()) return;
    if (!checkNode(id)) {
      message.warning(t('workflow.promptDebugger.nodeValidationWarning'));
      return;
    }
    const currentNode = nodes.find(node => node.id === id);
    if (!currentNode) {
      message.error(t('workflow.promptDebugger.nodeDebugRequestFailed'));
      return;
    }
    const refInputs = (currentNode.data.inputs || [])
      .filter(input => input?.schema?.value?.type === 'ref')
      ?.map(input => {
        const { type, fileType } = debugInputType(currentNode.id, input);
        return {
          id: input.id,
          name: input.name,
          required: input?.required,
          type,
          default: fileType
            ? []
            : input?.schema?.type === 'object'
              ? '{}'
              : input?.schema?.type.includes('array')
                ? '[]'
                : generateDefaultInput(input?.schema?.type),
          fileType,
        };
      });
    if (refInputs.length === 0) {
      const debuggerNode = cloneDeep(currentNode);
      debuggerNode.data.inputs = debuggerNode.data.inputs?.filter(
        input => input?.schema?.value?.content
      );
      nodeDebugExect(currentNode, debuggerNode);
    } else {
      setRefInputs(refInputs);
      setOpen(true);
    }
  });

  const remarkStatus = useMemo<'show' | 'hide' | null>(() => {
    const data = currentNode?.data;
    if (
      data &&
      Object.prototype.hasOwnProperty.call(data.nodeParam, 'remark')
    ) {
      return data.nodeParam.remarkVisible ? 'show' : 'hide';
    }
    return null;
  }, [currentNode]);

  const remarkClick = (): void => {
    if (!currentNode) return;
    setNode(id, {
      ...currentNode,
      data: {
        ...currentNode.data,
        nodeParam: {
          ...currentNode.data.nodeParam,
          remarkVisible: remarkStatus === 'show' ? false : true,
          remark: remarkStatus ? currentNode.data.nodeParam.remark : '',
        },
      },
    });
    autoSaveCurrentFlow();
  };

  const labelInputId = useMemo(() => {
    return id + labelInput;
  }, [id, labelInput]);

  return {
    open,
    setOpen,
    refInputs,
    setRefInputs,
    handleNodeDebug,
    nodeDebugExect,
    remarkStatus,
    remarkClick,
    labelInputId,
  };
};

const NodeMenu = ({
  id,
  remarkStatus,
  remarkClick,
}: {
  id: string;
  remarkStatus: 'show' | 'hide' | null;
  remarkClick: () => void;
}): React.ReactElement => {
  const { t } = useTranslation();
  const currentStore = useFlowsManager(state => state.getCurrentStore());
  const deleteNode = currentStore(state => state.deleteNode);
  const copyNode = currentStore(state => state.copyNode);
  const setNodeInfoEditDrawerlInfo = useFlowsManager(
    state => state.setNodeInfoEditDrawerlInfo
  );
  const items = [
    {
      key: '1',
      label: (
        <Space size={4}>
          <FileTextOutlined />
          <span className="text-[#526580]">
            {remarkStatus
              ? remarkStatus === 'show'
                ? t('workflow.nodes.common.hideNote')
                : t('workflow.nodes.common.showNote')
              : t('workflow.nodes.common.addNote')}
          </span>
        </Space>
      ),
      onClick: (e: MenuClickEvent): void => {
        e.domEvent.stopPropagation();
        remarkClick();
      },
    },
    {
      key: '2',
      label: (
        <Space size={4}>
          <CopyOutlined />
          <span className="text-[#526580]">
            {t('workflow.nodes.common.createCopy')}
          </span>
        </Space>
      ),
      onClick: (e: MenuClickEvent): void => {
        e.domEvent.stopPropagation();
        copyNode(id);
      },
    },
    {
      key: '3',
      label: (
        <Space size={4}>
          <DeleteOutlined />
          <span className="delete-text">
            {t('workflow.nodes.common.deleteNode')}
          </span>
        </Space>
      ),
      'data-type': 'delete',
      danger: true,
      onClick: (e: MenuClickEvent): void => {
        e.domEvent.stopPropagation();
        deleteNode(id);
        setNodeInfoEditDrawerlInfo({
          open: false,
          nodeId: '',
        });
      },
    },
  ];
  return (
    <Dropdown
      menu={{ items }}
      placement="bottomLeft"
      overlayClassName="dropdown"
    >
      <Button
        type="text"
        size="small"
        aria-label="更多节点操作"
        icon={<MoreOutlined />}
      />
    </Dropdown>
  );
};

function index({
  data,
  id,
  labelInput = 'labelInput',
}: NodeComponentProps & { labelInput?: string }): React.ReactElement {
  const {
    open,
    setOpen,
    refInputs,
    setRefInputs,
    nodeDebugExect,
    handleNodeDebug,
    remarkStatus,
    remarkClick,
    labelInputId,
  } = useNodeDebugger(id, data, labelInput);
  const { nodeType } = useNodeCommon({ id, data });
  const getCurrentStore = useFlowsManager(state => state.getCurrentStore);
  const currentStore = getCurrentStore();
  const updateNodeNameStatus = currentStore(
    state => state.updateNodeNameStatus
  );
  const canvasesDisabled = useFlowsManager(state => state.canvasesDisabled);

  return (
    <>
      {!canvasesDisabled ? (
        <div className="workflow-node-actions flex items-center gap-1">
          <SingleNodeDebugging
            id={id}
            open={open}
            setOpen={setOpen}
            refInputs={refInputs}
            setRefInputs={setRefInputs}
            nodeDebugExect={nodeDebugExect}
          />
          {!['if-else', 'message', 'iteration', 'question-answer'].includes(
            nodeType as string
          ) && (
            <Tooltip title="测试该节点" overlayClassName="black-tooltip">
              <Button
                type="text"
                size="small"
                aria-label="测试该节点"
                icon={<PlayCircleOutlined />}
                onClick={e => {
                  e.stopPropagation();
                  handleNodeDebug();
                }}
                style={{ pointerEvents: 'auto' }}
              />
            </Tooltip>
          )}
          {!data?.labelEdit && (
            <Tooltip title="重命名" overlayClassName="black-tooltip">
              <Button
                type="text"
                size="small"
                aria-label="重命名节点"
                icon={<EditOutlined />}
                onClick={(e): void => {
                  e.stopPropagation();
                  updateNodeNameStatus(id, labelInputId);
                }}
              />
            </Tooltip>
          )}
          <div onClick={(e): void => e?.stopPropagation()}>
            <NodeMenu
              id={id}
              remarkStatus={remarkStatus}
              remarkClick={remarkClick}
            />
          </div>
        </div>
      ) : null}
    </>
  );
}

export default memo(index);
