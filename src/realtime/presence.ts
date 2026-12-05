export interface PresenceNotification {
  title: string;
  body: string;
}

export interface PresenceNotifier {
  /**
   * `notification`, when given, is only used if this falls back to a push
   * (the recipient has no live socket) - it has FCM/the OS show a system
   * banner even if the recipient's app is fully closed, unlike the default
   * data-only push. Omit it for events where that's undesirable noise
   * (friend:request/accepted/invite deliberately stay silent-by-default).
   */
  notifyUser(userId: string, event: string, payload: unknown, notification?: PresenceNotification): void;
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
    notifyUser(userId, event, payload, notification) {
      delegate.notifyUser(userId, event, payload, notification);
    },
    attach(notifier) {
      delegate = notifier;
    },
  };
}
