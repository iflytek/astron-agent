import type { ReactNode } from 'react';
import { AgentMedia } from '@/components/agent-media';
import { workflowMediaValue } from './workflow-media-value';

function Display({
  data,
  preview,
}: {
  data: NonNullable<ReturnType<typeof workflowMediaValue>>;
  preview: boolean;
}) {
  if ('file' in data)
    return (
      <AgentMedia
        key={data.file.downloadUrl}
        file={data.file}
        preview={preview}
      />
    );
  if ('text' in data)
    return <pre className="whitespace-pre-wrap break-words">{data.text}</pre>;
  return (
    <dl className="grid min-w-0 gap-2">
      {data.entries.map(([key, child]) => (
        <div key={key}>
          <dt className="font-medium">{key}</dt>
          <dd className="min-w-0">
            <Display data={child} preview={preview} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function WorkflowMedia({
  value,
  children,
  preview = false,
}: {
  value: unknown;
  children?: ReactNode;
  preview?: boolean;
}) {
  const data = workflowMediaValue(value);
  return data ? <Display data={data} preview={preview} /> : <>{children}</>;
}
