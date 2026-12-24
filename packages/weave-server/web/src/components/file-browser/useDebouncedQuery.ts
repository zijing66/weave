import { useEffect, useState } from 'react';
import { SEARCH_DEBOUNCE_MS } from './helpers';

/** 搜索输入防抖：空白立即归零，有词等防抖窗落定（连打合并）。 */
export function useDebouncedQuery(query: string, delay = SEARCH_DEBOUNCE_MS): string {
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebounced('');
      return;
    }
    const timer = setTimeout(() => setDebounced(trimmed), delay);
    return () => clearTimeout(timer);
  }, [query, delay]);
  return query.trim() === '' ? '' : debounced;
}

export function useDebouncedValue<T>(value: T, delay = SEARCH_DEBOUNCE_MS): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}
