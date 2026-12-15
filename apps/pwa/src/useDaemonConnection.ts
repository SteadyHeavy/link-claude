import { useCallback, useEffect, useRef, useState } from 'react';
import {
  PROTOCOL_VERSION,
  type DeviceCommand,
  type PermissionMode,
  type StreamEvent,
} from '@link-claude/protocol';
import {
  CommandTracker,
  type SideEffectCommand,
  type TrackedCommand,
} from './commands';
import { parseCommandAck } from './payload';
import {
  chatReducer,
  initialChatState,
  needsReplay,
  replayAfterSeq,
  type ChatAction,
  type ChatState,
} from './reducer';
import { deviceSocketUrl, parseSocketMessage, socketDataText } from './socket';

export interface ConnectionState {
  phase: 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
  daemonOnline: boolean;
  message: string | null;
}

interface ConnectionOptions {
  daemonId: string;
  onAuthFailure: () => void;
  onSessionAccepted: (sessionId: string) => void;
  onSessionDeleted: (sessionId: string) => void;
}

function sendFrame(socket: WebSocket, command: DeviceCommand): boolean {
  if (socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(command));
    return true;
  } catch {
    return false;
  }
}

export function useDaemonConnection({
  daemonId,
  onAuthFailure,
  onSessionAccepted,
  onSessionDeleted,
}: ConnectionOptions) {
  const [state, setState] = useState<ChatState>(initialChatState);
  const stateRef = useRef(state);
  const [connection, setConnection] = useState<ConnectionState>({
    phase: 'connecting',
    daemonOnline: false,
    message: null,
  });
  const [pendingCommands, setPendingCommands] = useState<TrackedCommand[]>([]);
  const socketRef = useRef<WebSocket | null>(null);
  const trackerRef = useRef<CommandTracker | null>(null);
  if (trackerRef.current === null) trackerRef.current = new CommandTracker();
  const callbacksRef = useRef({ onAuthFailure, onSessionAccepted, onSessionDeleted });
  callbacksRef.current = { onAuthFailure, onSessionAccepted, onSessionDeleted };

  // Dispatch synchronously to a ref as well as to React. This prevents two
  // frames arriving in the same task from being computed from a stale cursor.
  const dispatch = useCallback((action: ChatAction) => {
    const next = chatReducer(stateRef.current, action);
    stateRef.current = next;
    setState(next);
  }, []);

  useEffect(() => {
    let stopped = false;
    let attempts = 0;
    let snapshotRequestedForStream: string | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    dispatch({ type: 'reset' });
    trackerRef.current!.clear();
    setPendingCommands([]);
    setConnection({ phase: 'connecting', daemonOnline: false, message: null });

    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      reconnectTimer = null;
    };

    const startReplay = (afterSeq: number, socket: WebSocket) => {
      if (stopped || socket.readyState !== WebSocket.OPEN) return;
      const requestId = crypto.randomUUID();
      dispatch({ type: 'replay.started', requestId, afterSeq });
      const sent = sendFrame(socket, {
        v: PROTOCOL_VERSION,
        type: 'replay.request',
        requestId,
        afterSeq,
        ...(stateRef.current.streamId
          ? { knownStreamId: stateRef.current.streamId }
          : {}),
      });
      if (!sent) dispatch({ type: 'replay.cancelled' });
    };

    const handleCommandAck = (event: StreamEvent) => {
      if (event.kind !== 'command.ack') return;
      const acknowledgement = parseCommandAck(event.payload);
      if (!acknowledgement) return;
      trackerRef.current!.acknowledge(acknowledgement.commandId);
      setPendingCommands(trackerRef.current!.pending());
      if ((acknowledgement.status === 'accepted' || acknowledgement.status === 'duplicate')
        && acknowledgement.sessionId) {
        callbacksRef.current.onSessionAccepted(acknowledgement.sessionId);
      }
    };

    const scheduleReconnect = () => {
      if (stopped || reconnectTimer !== null) return;
      attempts += 1;
      const base = Math.min(30_000, 1000 * 2 ** Math.min(attempts - 1, 5));
      const delay = Math.round(base * (0.8 + Math.random() * 0.4));
      setConnection({
        phase: 'reconnecting',
        daemonOnline: false,
        message: `Disconnected. Retrying in ${Math.ceil(delay / 1000)}s…`,
      });
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    const connect = () => {
      if (stopped) return;
      clearReconnectTimer();
      const current = socketRef.current;
      if (current && (current.readyState === WebSocket.OPEN
        || current.readyState === WebSocket.CONNECTING)) return;

      setConnection((previous) => ({
        phase: attempts > 0 ? 'reconnecting' : 'connecting',
        daemonOnline: false,
        message: previous.message,
      }));
      const socket = new WebSocket(deviceSocketUrl());
      socketRef.current = socket;

      socket.onopen = () => {
        if (socketRef.current !== socket || stopped) return;
        setConnection({ phase: 'connected', daemonOnline: false, message: null });
      };

      socket.onmessage = (messageEvent) => {
        void (async () => {
          try {
            const text = await socketDataText(messageEvent.data);
            if (socketRef.current !== socket || stopped) return;
            const message = parseSocketMessage(text);

            if (message.type === 'relay.status') {
              setConnection({
                phase: 'connected',
                daemonOnline: message.daemonOnline,
                message: message.daemonOnline ? null : 'Daemon is offline. Waiting for it to reconnect…',
              });
              if (message.daemonOnline) {
                attempts = 0;
                dispatch({ type: 'replay.cancelled' });
                sendFrame(socket, {
                  v: PROTOCOL_VERSION,
                  type: 'hello',
                  requestId: crypto.randomUUID(),
                  afterSeq: stateRef.current.contiguousSeq,
                  ...(stateRef.current.streamId
                    ? { knownStreamId: stateRef.current.streamId }
                    : {}),
                });
              }
              return;
            }

            if (message.type === 'relay.error') {
              setConnection((previous) => ({
                ...previous,
                message: `${message.code}: ${message.message}`,
              }));
              if (['unauthenticated', 'unauthorized', 'device_revoked', 'invalid_session'].includes(message.code)) {
                callbacksRef.current.onAuthFailure();
              }
              return;
            }

            if (message.type === 'event') {
              const currentStreamId = stateRef.current.streamId;
              if (currentStreamId && message.event.streamId !== currentStreamId
                && snapshotRequestedForStream !== message.event.streamId) {
                snapshotRequestedForStream = message.event.streamId;
                sendFrame(socket, {
                  v: PROTOCOL_VERSION,
                  type: 'hello',
                  requestId: crypto.randomUUID(),
                  afterSeq: 0,
                });
              }
              dispatch({ type: 'event', event: message.event });
              if (message.event.kind === 'session.deleted' && message.event.sessionId) {
                callbacksRef.current.onSessionDeleted(message.event.sessionId);
              }
              handleCommandAck(message.event);
              if (needsReplay(stateRef.current) && stateRef.current.replay === null) {
                startReplay(replayAfterSeq(stateRef.current), socket);
              }
              return;
            }

            if (message.type === 'snapshot') {
              dispatch({ type: 'snapshot', snapshot: message.snapshot });
              if (needsReplay(stateRef.current)) {
                startReplay(replayAfterSeq(stateRef.current), socket);
              }
              return;
            }

            if (message.type === 'replay.chunk') {
              if (stateRef.current.replay?.requestId !== message.requestId) return;
              dispatch({
                type: 'replay.chunk',
                requestId: message.requestId,
                events: message.events,
                hasMore: message.hasMore,
                nextAfterSeq: message.nextAfterSeq,
              });
              for (const event of message.events) handleCommandAck(event);
              if (message.hasMore || needsReplay(stateRef.current)) {
                startReplay(replayAfterSeq(stateRef.current, message.nextAfterSeq), socket);
              }
              return;
            }

            if (message.type === 'error') {
              if (message.requestId && stateRef.current.replay?.requestId === message.requestId) {
                dispatch({ type: 'replay.cancelled' });
              }
              setConnection((previous) => ({
                ...previous,
                message: `${message.code}: ${message.message}`,
              }));
            }
          } catch {
            if (socketRef.current === socket) socket.close(1002, 'Invalid protocol frame');
          }
        })();
      };

      socket.onclose = (event) => {
        if (socketRef.current !== socket) return;
        socketRef.current = null;
        dispatch({ type: 'replay.cancelled' });
        if (stopped) return;
        if (event.code === 4401 || event.code === 4403) {
          callbacksRef.current.onAuthFailure();
          return;
        }
        scheduleReconnect();
      };

      socket.onerror = () => {
        // The close event owns reconnect scheduling and authentication handling.
      };
    };

    const reconnectImmediately = () => {
      if (stopped) return;
      const socket = socketRef.current;
      if (!socket || socket.readyState === WebSocket.CLOSED) {
        attempts = 0;
        connect();
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') reconnectImmediately();
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('online', reconnectImmediately);
    connect();

    return () => {
      stopped = true;
      clearReconnectTimer();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('online', reconnectImmediately);
      const socket = socketRef.current;
      socketRef.current = null;
      if (socket) {
        socket.onclose = null;
        socket.close();
      }
      dispatch({ type: 'replay.cancelled' });
    };
  }, [daemonId, dispatch]);

  const refreshPending = useCallback(() => {
    setPendingCommands(trackerRef.current!.pending());
  }, []);

  const sendSideEffect = useCallback((command: SideEffectCommand): boolean => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      refreshPending();
      return false;
    }
    try {
      trackerRef.current!.send(command, (value) => socket.send(JSON.stringify(value)));
      refreshPending();
      return true;
    } catch {
      setConnection((previous) => ({ ...previous, message: 'Could not send command. Retry when connected.' }));
      refreshPending();
      return false;
    }
  }, [refreshPending]);

  const submitCommand = useCallback((workspaceId: string, text: string, sessionId?: string, permissionMode: PermissionMode = 'auto') => {
    const command = trackerRef.current!.createSubmit(workspaceId, text, sessionId, permissionMode);
    sendSideEffect(command);
  }, [sendSideEffect]);

  const deleteSession = useCallback((sessionId: string) => {
    sendSideEffect(trackerRef.current!.createSessionDelete(sessionId));
  }, [sendSideEffect]);

  const cancelCommand = useCallback((targetCommandId: string) => {
    sendSideEffect(trackerRef.current!.createCancel(targetCommandId));
  }, [sendSideEffect]);

  const respondApproval = useCallback((approvalId: string, decision: 'approve' | 'deny') => {
    sendSideEffect(trackerRef.current!.createApprovalResponse(approvalId, decision));
  }, [sendSideEffect]);

  const retryCommand = useCallback((commandId: string) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      trackerRef.current!.retry(commandId, (value) => socket.send(JSON.stringify(value)));
      refreshPending();
    } catch {
      setConnection((previous) => ({ ...previous, message: 'Retry failed. The command ID is unchanged.' }));
    }
  }, [refreshPending]);

  return {
    state,
    connection: {
      ...connection,
      replaying: state.replay !== null,
      catchingUp: needsReplay(state),
    },
    pendingCommands,
    submitCommand,
    deleteSession,
    cancelCommand,
    respondApproval,
    retryCommand,
  };
}
