export interface Page<T> {
  items: T[];
  page: number;
  totalPages: number;
  total: number;
  start: number;
  end: number;
}

export declare function paginate<T>(items: T[], page: number, perPage: number): Page<T>;
