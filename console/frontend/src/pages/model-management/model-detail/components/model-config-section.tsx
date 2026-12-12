import copy from 'copy-to-clipboard';
import { CopyOutlined, LinkOutlined, SlidersOutlined } from '@ant-design/icons';
import { Button, message } from 'antd';
import { useTranslation } from 'react-i18next';
import React from 'react';
import styles from '../../model-workspace.module.scss';
import { ModelInfo, ModelConfigParam, LLMSource } from '@/types/model';
import { getModelProviderLabel } from '../../utils/provider';

interface ModelConfigSectionProps {
  modelDetail: ModelInfo | null;
  modelParams: ModelConfigParam[];
  maskKey: (key?: string) => string;
}

const copyValue = async (value: string | undefined, label: string) => {
  if (!value) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      message.success(`已复制${label}`);
      return;
    }
  } catch {
    // Fall back to copy-to-clipboard for non-HTTPS contexts
  }
  if (copy(value)) {
    message.success(`已复制${label}`);
  } else {
    message.error('复制失败，请手动复制');
  }
};

const formatParamRange = (param: ModelConfigParam): string => {
  if (param.fieldType === 'boolean') return 'true / false';
  const min = param.min ?? param.constraintContent?.[0]?.name;
  const max = param.max ?? param.constraintContent?.[1]?.name;
  if (min !== undefined && max !== undefined) {
    return `${min} ~ ${max}`;
  }
  return '--';
};

const ModelConfigSection: React.FC<ModelConfigSectionProps> = ({
  modelDetail,
  modelParams,
  maskKey,
}) => {
  const { t } = useTranslation();

  if (modelDetail?.llmSource !== LLMSource.CUSTOM) {
    return null;
  }

  return (
    <aside className={styles.detailAside} aria-label="连接配置与模型参数">
      <section className={styles.detailCard}>
        <div className={styles.detailCardHeader}>
          <div className={styles.detailCardTitleGroup}>
            <LinkOutlined className={styles.detailCardIcon} />
            <h2>连接配置</h2>
          </div>
        </div>
        <dl className={styles.configList}>
          <div className={styles.configRow}>
            <dt>Model ID</dt>
            <dd className={styles.configValueWithCopy}>
              <code className={styles.monoValue}>{modelDetail.domain}</code>
              {modelDetail.domain && (
                <Button
                  type="text"
                  size="small"
                  icon={<CopyOutlined />}
                  aria-label="复制 Model ID"
                  onClick={() => void copyValue(modelDetail.domain, 'Model ID')}
                />
              )}
            </dd>
          </div>
          <div className={styles.configRow}>
            <dt>{t('model.protocol')}</dt>
            <dd>
              <span className={styles.tag}>
                {getModelProviderLabel(modelDetail.provider)}
              </span>
            </dd>
          </div>
          <div className={styles.configRow}>
            <dt>{t('model.interfaceAddress')}</dt>
            <dd className={styles.configValueWithCopy}>
              <code className={styles.monoValue}>{modelDetail.url}</code>
              {modelDetail.url && (
                <Button
                  type="text"
                  size="small"
                  icon={<CopyOutlined />}
                  aria-label="复制接口地址"
                  onClick={() => void copyValue(modelDetail.url, '接口地址')}
                />
              )}
            </dd>
          </div>
          <div className={styles.configRow}>
            <dt>{t('model.authMode')}</dt>
            <dd>
              {modelDetail.authMode === 'none'
                ? t('model.authNone')
                : t('model.apiKey')}
            </dd>
          </div>
          {modelDetail.authMode !== 'none' && (
            <div className={styles.configRow}>
              <dt>{t('model.apiKey')}</dt>
              <dd>
                <code className={styles.secretBadge}>
                  {maskKey(modelDetail.apiKey || '')}
                </code>
              </dd>
            </div>
          )}
        </dl>
      </section>

      {modelParams.length > 0 && (
        <section className={styles.detailCard}>
          <div className={styles.detailCardHeader}>
            <div className={styles.detailCardTitleGroup}>
              <SlidersOutlined className={styles.detailCardIcon} />
              <h2>{t('model.modelParameters')}</h2>
            </div>
            <span className={styles.readonlyBadge}>只读规格</span>
          </div>
          <div className={styles.paramSpecList}>
            {modelParams.map((param, idx) => (
              <div
                key={param.id || param.key || idx}
                className={styles.paramSpecItem}
              >
                <div className={styles.paramSpecTop}>
                  <div className={styles.paramSpecIdent}>
                    <code className={styles.paramKeyBadge}>{param.key}</code>
                    {param.name && (
                      <span className={styles.paramNameText}>{param.name}</span>
                    )}
                  </div>
                  <span className={styles.paramTypeTag}>{param.fieldType}</span>
                </div>
                <div className={styles.paramSpecMeta}>
                  <span>范围：{formatParamRange(param)}</span>
                  <span>
                    默认：
                    {param.default !== undefined ? String(param.default) : '--'}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </aside>
  );
};
export default ModelConfigSection;
