export class FriendError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'FriendError';
  }
}
