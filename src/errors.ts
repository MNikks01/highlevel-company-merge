/** Errors that map to HTTP responses and to "do not retry" in the job runner. */
export class AppError extends Error {
  constructor(message: string, readonly httpStatus: number, readonly code: string, readonly details?: unknown) {
    super(message);
    this.name = 'AppError';
  }
}
export const notFound = (what: string) => new AppError(`${what} not found`, 404, 'not_found');
export const conflict = (msg: string, details?: unknown) => new AppError(msg, 409, 'conflict', details);
export const invalid = (msg: string, details?: unknown) => new AppError(msg, 422, 'invalid', details);
export const gone = (msg: string) => new AppError(msg, 410, 'gone');

/** A job failure that retrying will not fix (stale preview, validation, missing company). */
export class TerminalError extends Error {
  constructor(message: string, readonly code = 'terminal') {
    super(message);
    this.name = 'TerminalError';
  }
}

/** The worker lost its lease; another worker owns the job now. Stop without touching job state. */
export class LeaseLostError extends Error {
  constructor(jobId: number) {
    super(`lease lost for job ${jobId}`);
    this.name = 'LeaseLostError';
  }
}
