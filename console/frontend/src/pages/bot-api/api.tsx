import { Navigate, useSearchParams } from 'react-router-dom';

export default function BotApi() {
  const [search] = useSearchParams();
  const id = search.get('id') || '';
  return (
    <Navigate
      replace
      to={
        /^\d+$/.test(id)
          ? `/management/release?bot=${id}&channel=API`
          : '/management/release'
      }
    />
  );
}
