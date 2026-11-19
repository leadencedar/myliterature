/** 编辑器内查找的匹配计算（P1）。textarea 本身不提供页内查找，这里只算位置。 */
export interface FindMatch {
  start: number;
  end: number;
}

/** 不区分大小写的非重叠匹配；空查询返回空数组 */
export function findMatches(text: string, query: string): FindMatch[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle || !text) return [];
  const haystack = text.toLocaleLowerCase();
  const matches: FindMatch[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) break;
    matches.push({ start: index, end: index + needle.length });
    from = index + Math.max(1, needle.length);
  }
  return matches;
}
