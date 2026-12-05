export class DmError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'DmError';
  }
}
