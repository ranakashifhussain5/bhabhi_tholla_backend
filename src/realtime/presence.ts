export interface PresenceNotification {
  title: string;
  body: string;
}

export interface PresenceNotifier {
  /**
   * `notification`, when given, is pushed if the recipient has no live
   * socket, or has one but their app is in the background (`app:state`) -
   * FCM/the OS then shows a system banner even if the app is fully closed.
   * Without it, an offline recipient only gets a data-only push.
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
