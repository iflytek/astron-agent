import React, { useEffect } from 'react';
import { Alert, Button, Empty, Skeleton } from 'antd';
import ModelManagementHeader from '../components/model-management-header';
import ModelCardList from '../components/model-card-list';
import ModelModalComponents from '../components/model-modal-components';
import {
  ModelProvider,
  formatModelSpaceScope,
  useModelContext,
  useOptionalModelContext,
} from '../context/model-context';
import { useModelInitializer } from '../hooks/use-model-initializer';
import { useModelOperations } from '../hooks/use-model-operations';
import { useModelFilters } from '../hooks/use-model-filters';
import useSpaceStore from '@/store/space-store';
import styles from '../model-workspace.module.scss';

const getCurrentSpaceScope = (): string => {
  const { enterpriseId, spaceId } = useSpaceStore.getState();
  return formatModelSpaceScope(enterpriseId, spaceId);
};

interface PersonalModelContentProps {
  spaceScope: string;
}

const PersonalModelContent: React.FC<PersonalModelContentProps> = ({
  spaceScope,
}) => {
  const { state, actions } = useModelContext();
  useModelInitializer(2, spaceScope, getCurrentSpaceScope);
  const operations = useModelOperations(2, spaceScope, getCurrentSpaceScope);
  const filters = useModelFilters();
  const filtered = Boolean(state.searchInput || state.showShelfOnly);

  useEffect(() => {
    return (): void => {
      actions.setCreateModal(false);
      actions.setDeleteModal(false);
      actions.setCurrentEditModel(undefined);
    };
  }, [actions]);
  return (
    <div className={styles.page}>
      <div className={styles.inner}>
        <ModelManagementHeader
          activeTab="personalModel"
          shelfOffModel={state.shelfOffModels}
          searchInput={state.searchInput}
          setSearchInput={filters.handleSearchInputChange}
          refreshModels={operations.handleQuickFilter}
          onReload={() => void operations.refreshModels()}
          setShowShelfOnly={operations.handleCloseQuickFilter}
        />
        {state.error && (
          <Alert
            className={styles.feedback}
            type="error"
            showIcon
            message="模型列表加载失败"
            description={state.error}
            action={
              <Button onClick={() => void operations.refreshModels()}>
                重试
              </Button>
            }
          />
        )}
        {state.loading && state.models.length === 0 ? (
          <Skeleton active paragraph={{ rows: 8 }} />
        ) : filters.filteredModels.length > 0 ? (
          <ModelCardList
            models={filters.filteredModels}
            keyword={state.searchInput}
            setModels={operations.setModels}
            refreshModels={operations.refreshModels}
            pendingModelToggles={state.pendingModelToggles}
            onToggleModelEnabled={operations.toggleModelEnabled}
            showShelfOnly={state.showShelfOnly}
          />
        ) : (
          !state.error && (
            <Empty
              description={
                filtered
                  ? '没有匹配的模型，请调整搜索或筛选条件。'
                  : '暂无已接入模型，添加模型后可在 Agent 和工作流中使用。'
              }
            >
              {filtered ? (
                <Button
                  onClick={() => {
                    actions.setSearchInput('');
                    operations.handleCloseQuickFilter();
                  }}
                >
                  清除搜索与筛选
                </Button>
              ) : (
                <Button type="primary" onClick={operations.handleCreateModel}>
                  新建模型
                </Button>
              )}
            </Empty>
          )
        )}
      </div>
      <ModelModalComponents
        modelType={2}
        spaceScope={spaceScope}
        getCurrentSpaceScope={getCurrentSpaceScope}
      />
    </div>
  );
};

// 个人模型页面主组件（优先复用路由公共布局的同空间 Provider）
function PersonalModel(): React.JSX.Element {
  const spaceId = useSpaceStore(state => state.spaceId);
  const enterpriseId = useSpaceStore(state => state.enterpriseId);
  const spaceScope = formatModelSpaceScope(enterpriseId, spaceId);
  const existingContext = useOptionalModelContext();

  if (existingContext && existingContext.spaceScope === spaceScope) {
    return <PersonalModelContent spaceScope={spaceScope} />;
  }

  return (
    <ModelProvider
      key={spaceScope}
      spaceScope={spaceScope}
      getCurrentSpaceScope={getCurrentSpaceScope}
    >
      <PersonalModelContent spaceScope={spaceScope} />
    </ModelProvider>
  );
}

export default PersonalModel;
