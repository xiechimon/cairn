export class SendTimeoutError extends Error {
  constructor() {
    super('The server did not answer in time');
    this.name = 'SendTimeoutError';
  }
}

export class ServerUnreachableError extends Error {
  constructor(cause?: unknown) {
    super('The server could not be reached', { cause });
    this.name = 'ServerUnreachableError';
  }
}
