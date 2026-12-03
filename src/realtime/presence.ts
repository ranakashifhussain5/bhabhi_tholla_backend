export interface PresenceNotifier {
  notifyUser(userId: string, event: string, payload: unknown): void;
}

export interface PresenceHub extends PresenceNotifier {
  /** Wires the hub to a real implementation once the socket server exists. */
  attach(notifier: PresenceNotifier): void;
}

const noopNotifier: PresenceNotifier = {
  notifyUser: () => {},
};

/**
 * `buildApp` (REST) and `attachSocketServer` (sockets) are built in that
 * order (see server.ts) - the socket server, and its live connection map,
 * don't exist yet when REST routes are defined. This hub is created first
 * and passed to both; it forwards to a no-op until attachSocketServer calls
 * `attach` with the real implementation, so a REST route can push a realtime
 * event to a connected user without either module importing the other.
 */
export function createPresenceHub(): PresenceHub {
  let delegate: PresenceNotifier = noopNotifier;

  return {
    notifyUser(userId, event, payload) {
      delegate.notifyUser(userId, event, payload);
    },
    attach(notifier) {
      delegate = notifier;
    },
  };
}
