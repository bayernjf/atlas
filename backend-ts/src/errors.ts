export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly detail: unknown,
  ) {
    super(typeof detail === 'string' ? detail : 'api error');
    this.name = 'ApiError';
  }
}
