export class ProfileError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'ProfileError';
  }
}
