import { useQuery } from '@tanstack/react-query';
import { CAPABILITIES_QUERY } from './harness-catalog';
import type { StatuslineVocabulary } from './api';

/** statusline 词表（颜色/块 token/默认格式/版本）——随 /capabilities 下发。 */
export function useStatuslineVocabulary(): StatuslineVocabulary | null {
  const query = useQuery(CAPABILITIES_QUERY);
  return query.data?.statuslineVocabulary ?? null;
}
