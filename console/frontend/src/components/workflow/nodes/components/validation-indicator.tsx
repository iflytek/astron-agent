import React from 'react';
import { Tooltip } from 'antd';
import { ExclamationCircleFilled } from '@ant-design/icons';

interface ValidationFieldProps {
  error?: string;
  hasArrow?: boolean;
  className?: string;
  children: React.ReactNode;
}

/**
 * Wraps a workflow node input/select/cascader control and presents validation
 * errors inline (red border + right-aligned icon with Tooltip) instead of
 * stacking text lines underneath the row.
 */
export function ValidationField({
  error,
  hasArrow = false,
  className = '',
  children,
}: ValidationFieldProps): React.ReactElement {
  const message = typeof error === 'string' ? error.trim() : '';
  return (
    <div
      className={`workflow-validation-field${
        message ? ' workflow-field-invalid' : ''
      }${hasArrow ? ' workflow-field-has-arrow' : ''}${
        className ? ` ${className}` : ''
      }`}
    >
      {children}
      {message ? (
        <Tooltip title={message} placement="topRight" color="#18243d">
          <span
            className="workflow-field-error-icon"
            role="img"
            aria-label={message}
            tabIndex={0}
          >
            <ExclamationCircleFilled />
          </span>
        </Tooltip>
      ) : null}
    </div>
  );
}
