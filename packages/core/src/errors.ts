/** How a request uses a field: filtering, sorting, searching or faceting on it. */
export type QueryFieldUse = "filter" | "sort" | "search" | "facet";

const useLabels: Record<QueryFieldUse, string> = {
  filter: "Filter",
  sort: "Sorting",
  search: "Search",
  facet: "Facet",
};

/**
 * Thrown before any SQL runs when a request uses a field that a view's `queryable` or
 * `query.access` takes away from this caller. Map it to a 403 in your HTTP layer.
 */
export class QueryFieldAccessError extends Error {
  readonly code = "E_QUERY_FIELD_NOT_ALLOWED";

  constructor(
    readonly resource: string,
    readonly field: string,
    readonly use: QueryFieldUse,
  ) {
    super(`${useLabels[use]} field "${field}" is not allowed for resource "${resource}"`);
    this.name = "QueryFieldAccessError";
  }
}
