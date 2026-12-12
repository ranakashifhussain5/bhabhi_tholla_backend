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
export { searchUsers, SEARCH_RESULT_LIMIT } from './search.js';
export type { FriendSearchResult } from './search.js';
