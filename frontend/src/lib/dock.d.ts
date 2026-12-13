export const DOCK_CHANNELS_PER_PAGE: number;
export function clampFrac(value: unknown, fallback: number): number;
export function snapFracX(fracX: number): number;
export function dragFrac(frac: number, deltaPx: number, freePx: number): number;
export function dockChannelPage<T>(
  channels: T[],
  page: number,
): {
  items: T[];
  page: number;
  pageCount: number;
  total: number;
  hasPrev: boolean;
  hasNext: boolean;
};
