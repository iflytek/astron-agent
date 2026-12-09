import { shouldShowRequestError } from '@/utils/http-error';
import { useState, useEffect, useMemo, JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { message } from 'antd';
import ModelCard from './model-card';
import styles from '../model-workspace.module.scss';
import { CreateModal } from './modal-component';
import { getCategoryTree } from '@/services/model';
import { ModelInfo, CategoryNode } from '@/types/model';
import {
  getModelIdentityKey,
  type ModelEnabledIdentity,
} from '../context/model-context';
import type { ToggleModelEnabledOptions } from '../hooks/use-model-operations';

interface Props {
  models: ModelInfo[];
  /* 是否展示「新建模型」卡片，默认 false */
  showCreate?: boolean;
  keyword: string;
  setModels?: (value: ModelInfo[]) => void;
  refreshModels: () => void;
  pendingModelToggles?: Record<string, boolean>;
  onToggleModelEnabled?: (
    model: ModelEnabledIdentity,
    enabled: boolean,
    options?: ToggleModelEnabledOptions
  ) => Promise<boolean>;
  showShelfOnly: boolean;
}

function ModelCardList({
  models,
  keyword,
  setModels,
  refreshModels,
  pendingModelToggles,
  onToggleModelEnabled,
  showShelfOnly,
}: Props): JSX.Element {
  const { t } = useTranslation();
  const [createModal, setCreateModal] = useState(false);
  const [modelId] = useState<number | undefined>();
  const [categoryTree, setCategoryTree] = useState<CategoryNode[]>([]); // 个人模型新建时，需要展示的分类标签

  useEffect(() => {
    let active = true;
    getCategoryTree()
      .then(data => {
        if (!active) return;
        // 全部模型
        setCategoryTree(data);
      })
      .catch(error => {
        if (!active) return;
        const errorMessage =
          error instanceof Error
            ? error.message
            : t('model.getCategoryTreeFailed');
        shouldShowRequestError(error) && message.error(errorMessage);
      });
    return (): void => {
      active = false;
    };
  }, []);

  const renderList = useMemo(() => {
    const list = [...models];
    if (!keyword) return list;
    if (keyword.trim()) {
      const lower = keyword.toLowerCase();
      return list.filter(m => m.name.toLowerCase().includes(lower));
    }
    return list;
  }, [keyword, models]);

  return (
    <div>
      {/* 卡片网格 */}
      <div className={styles.grid}>
        {/* 普通模型卡片 */}
        {renderList.map(model => {
          const modelKey = getModelIdentityKey(model);
          return (
            <ModelCard
              key={modelKey}
              model={model}
              categoryTree={categoryTree}
              getModels={refreshModels}
              pendingEnabled={pendingModelToggles?.[modelKey]}
              onToggleEnabled={onToggleModelEnabled}
              showShelfOnly={showShelfOnly}
            />
          );
        })}
      </div>

      {createModal && (
        <CreateModal
          setCreateModal={setCreateModal}
          getModels={refreshModels}
          modelId={modelId?.toString() || ''}
          categoryTree={categoryTree}
          setModels={setModels}
        />
      )}
    </div>
  );
}

export default ModelCardList;
