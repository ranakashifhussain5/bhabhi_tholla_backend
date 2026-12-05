export { FriendError } from './errors.js';
export {
  areFriends,
  listFriends,
  listIncomingRequests,
  MAX_FRIENDS,
  removeFriend,
  respondToFriendRequest,
  sendFriendRequest,
} from './friendship.js';
export type { FriendListEntry, PendingFriendRequest } from './friendship.js';
export { searchUsersByUsername, SEARCH_RESULT_LIMIT } from './search.js';
export type { FriendSearchResult } from './search.js';
export { setUsername, USERNAME_CHANGE_COOLDOWN_MS, USERNAME_MAX_LENGTH, USERNAME_MIN_LENGTH } from './username.js';
