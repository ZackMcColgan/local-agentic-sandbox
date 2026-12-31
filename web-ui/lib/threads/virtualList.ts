export type VirtualHeaderItem = {
  kind: "header";
  key: string;
  label: string;
  height: number;
};

export type VirtualRowItem<T> = {
  kind: "thread";
  key: string;
  item: T;
  height: number;
};

export type VirtualItem<T> = VirtualHeaderItem | VirtualRowItem<T>;

export interface VirtualLayout<T> {
  items: VirtualItem<T>[];
  offsets: number[];
  totalHeight: number;
}

export interface VirtualWindow {
  startIndex: number;
  endIndex: number;
  offsetY: number;
}

/**
 * Builds prefix-sum vertical offsets for variable-height flat virtual list items
 * (e.g., 28px day headers and 48px thread rows).
 */
export function buildVirtualLayout<T>(items: VirtualItem<T>[]): VirtualLayout<T> {
  const offsets: number[] = new Array(items.length);
  let totalHeight = 0;
  for (let i = 0; i < items.length; i++) {
    offsets[i] = totalHeight;
    totalHeight += items[i].height;
  }
  return { items, offsets, totalHeight };
}

/**
 * Returns the first index whose bottom edge is > targetY, or `offsets.length`
 * if every item ends at or before `targetY`. O(log N).
 */
function findFirstVisibleIndex<T>(
  items: VirtualItem<T>[],
  offsets: number[],
  targetY: number
): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const itemBottom = offsets[mid] + items[mid].height;
    if (itemBottom <= targetY) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Computes the visible slice [startIndex, endIndex) with overscan rows for smooth scrolling.
 */
export function computeVirtualWindow<T>(
  layout: VirtualLayout<T>,
  scrollTop: number,
  viewportHeight: number,
  overscan = 6
): VirtualWindow {
  const { items, offsets } = layout;
  const count = items.length;
  if (count === 0) {
    return { startIndex: 0, endIndex: 0, offsetY: 0 };
  }

  const safeScrollTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
  const safeViewportHeight = Math.max(1, Number.isFinite(viewportHeight) ? viewportHeight : 1);
  const viewportEnd = safeScrollTop + safeViewportHeight;

  const firstVisible = findFirstVisibleIndex(items, offsets, safeScrollTop);
  let lastVisible = firstVisible;
  while (lastVisible < count && offsets[lastVisible] < viewportEnd) {
    lastVisible++;
  }

  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(count, Math.max(firstVisible, lastVisible) + overscan);
  const offsetY = offsets[startIndex] ?? 0;

  return { startIndex, endIndex, offsetY };
}
