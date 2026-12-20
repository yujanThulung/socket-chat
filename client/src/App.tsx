import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import {
  BubbleIcon,
  CheckIcon,
  CopyIcon,
  GlobeIcon,
  HashIcon,
  LeaveIcon,
  LockIcon,
  PlusIcon,
  SendIcon,
} from "./icons";
import { socket } from "./socket";
import "./App.css";

type ConnectionStatus = "connecting" | "connected" | "disconnected";
type TargetStatus = "idle" | "checking" | "online" | "offline";
type CallStatus = "idle" | "outgoing" | "incoming" | "connected";

interface Message {
  id: string;
  body: string;
  author: "you" | "guest";
  time: number;
  echo?: boolean;
}

type IncomingMessage = Omit<Message, "id" | "time">;

interface PendingIceCandidate {
  senderSocketId: string;
  candidate: RTCIceCandidateInit;
}

const GLOBAL_KEY = "global";
const PRIVATE_KEY = "private";
const ROOM_PREFIX = "room:";

const roomKey = (room: string) => `${ROOM_PREFIX}${room}`;

const roomFromKey = (key: string) =>
  key.startsWith(ROOM_PREFIX) ? key.slice(ROOM_PREFIX.length) : "";

const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});

const readDisplayName = () => {
  try {
    return localStorage.getItem("pulse-display-name") || "You";
  } catch {
    return "You";
  }
};

const App = () => {
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [socketId, setSocketId] = useState("");
  const [active, setActive] = useState(GLOBAL_KEY);
  const [rooms, setRooms] = useState<string[]>([]);
  const [conversations, setConversations] = useState<Record<string, Message[]>>(
    {
      [GLOBAL_KEY]: [],
      [PRIVATE_KEY]: [],
    },
  );
  const [unread, setUnread] = useState<Record<string, number>>({});
  const [draft, setDraft] = useState("");
  const [roomDraft, setRoomDraft] = useState("");
  const [displayName, setDisplayName] = useState(readDisplayName);
  const [targetSocketId, setTargetSocketId] = useState("");
  const [targetCheck, setTargetCheck] = useState<{
    id: string;
    online: boolean;
  } | null>(null);
  const [copiedId, setCopiedId] = useState(false);
  const [callStatus, setCallStatus] = useState<CallStatus>("idle");

  const activeRef = useRef(active);
  const callStatusRef = useRef<CallStatus>("idle");

  const pendingGlobal = useRef<string[]>([]);
  const pendingRooms = useRef<Record<string, string[]>>({});
  const messagesRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const copyResetRef = useRef<number | undefined>(undefined);

  // WebRTC refs
  const localStreamRef = useRef<MediaStream | null>(null);
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const incomingOfferRef = useRef<RTCSessionDescriptionInit | null>(null);
  const remoteSocketIdRef = useRef("");
  const pendingIceCandidatesRef = useRef<PendingIceCandidate[]>([]);

  const messages = useMemo(
    () => conversations[active] ?? [],
    [conversations, active],
  );

  const activeRoom = roomFromKey(active);
  const isGlobal = active === GLOBAL_KEY;
  const isPrivate = active === PRIVATE_KEY;
  const avatarLetter = displayName.trim().charAt(0).toUpperCase() || "Y";

  const targetStatus: TargetStatus =
    !targetSocketId.trim() || status !== "connected"
      ? "idle"
      : targetCheck?.id === targetSocketId.trim()
        ? targetCheck.online
          ? "online"
          : "offline"
        : "checking";

  const setCallState = useCallback((nextStatus: CallStatus) => {
    callStatusRef.current = nextStatus;
    setCallStatus(nextStatus);
  }, []);

  const appendMessage = useCallback((key: string, message: IncomingMessage) => {
    const item: Message = {
      ...message,
      id: crypto.randomUUID(),
      time: Date.now(),
    };

    setConversations((previous) => ({
      ...previous,
      [key]: [...(previous[key] ?? []), item],
    }));

    if (activeRef.current !== key) {
      setUnread((previous) => ({
        ...previous,
        [key]: (previous[key] ?? 0) + 1,
      }));
    }
  }, []);

  // Apply ICE candidates received before remote SDP was available.
  const addPendingIceCandidates = useCallback(
    async (peerConnection: RTCPeerConnection) => {
      const remoteSocketId = remoteSocketIdRef.current;

      const matchingCandidates = pendingIceCandidatesRef.current.filter(
        (item) => item.senderSocketId === remoteSocketId,
      );

      pendingIceCandidatesRef.current = pendingIceCandidatesRef.current.filter(
        (item) => item.senderSocketId !== remoteSocketId,
      );

      for (const item of matchingCandidates) {
        try {
          await peerConnection.addIceCandidate(item.candidate);
        } catch (error) {
          console.error("Failed to add buffered ICE candidate:", error);
        }
      }
    },
    [],
  );

  // Release all call resources.
  const cleanupCall = useCallback(
    (notifyPeer = false) => {
      const remoteSocketId = remoteSocketIdRef.current;

      if (notifyPeer && remoteSocketId && socket.connected) {
        console.log("Sending call hangup to:", remoteSocketId);

        socket.emit("hangup_call", {
          targetSocketId: remoteSocketId,
        });
      }

      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;

      if (peerConnectionRef.current) {
        peerConnectionRef.current.ontrack = null;
        peerConnectionRef.current.onicecandidate = null;
        peerConnectionRef.current.onconnectionstatechange = null;
        peerConnectionRef.current.close();
        peerConnectionRef.current = null;
      }

      if (remoteAudioRef.current) {
        remoteAudioRef.current.srcObject = null;
      }

      incomingOfferRef.current = null;
      pendingIceCandidatesRef.current = [];
      remoteSocketIdRef.current = "";

      setCallState("idle");
    },
    [setCallState],
  );

  // Create the WebRTC peer connection.
  const createPeerConnection = () => {
    const peerConnection = new RTCPeerConnection({
      iceServers: [
        {
          urls: "stun:stun.l.google.com:19302",
        },
      ],
    });

    peerConnectionRef.current = peerConnection;

    peerConnection.ontrack = (event) => {
      console.log("Remote audio track received");

      if (remoteAudioRef.current) {
        remoteAudioRef.current.srcObject = event.streams[0];

        remoteAudioRef.current.play().catch((error) => {
          console.error("Remote audio playback failed:", error);
        });
      }
    };

    peerConnection.onconnectionstatechange = () => {
      console.log("WebRTC connection state:", peerConnection.connectionState);

      if (peerConnection.connectionState === "connected") {
        setCallState("connected");
      }

      if (
        peerConnection.connectionState === "failed" ||
        peerConnection.connectionState === "closed"
      ) {
        if (peerConnectionRef.current === peerConnection) {
          cleanupCall(false);
        }
      }
    };

    peerConnection.onicecandidate = (event) => {
      if (event.candidate && remoteSocketIdRef.current) {
        console.log("Sending ICE candidate to:", remoteSocketIdRef.current);

        socket.emit("ice_candidate", {
          targetSocketId: remoteSocketIdRef.current,
          candidate: event.candidate.toJSON(),
        });
      }
    };

    return peerConnection;
  };

  // Start an outgoing call.
  const handleCall = async () => {
    const target = targetSocketId.trim();

    if (!target) {
      alert("Please select a user to call");
      return;
    }

    if (target === socket.id) {
      alert("You cannot call yourself");
      return;
    }

    if (!socket.connected) {
      alert("Socket is disconnected");
      return;
    }

    if (callStatusRef.current !== "idle") return;

    // Reserve the call state before awaiting microphone permission.
    setCallState("outgoing");
    remoteSocketIdRef.current = target;
    pendingIceCandidatesRef.current = [];

    try {
      console.log("Starting audio call:", {
        from: socket.id,
        to: target,
      });

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
      });

      localStreamRef.current = stream;

      const peerConnection = createPeerConnection();

      stream.getTracks().forEach((track) => {
        peerConnection.addTrack(track, stream);
      });

      const offer = await peerConnection.createOffer();

      await peerConnection.setLocalDescription(offer);

      console.log("Sending WebRTC offer:", {
        from: socket.id,
        to: target,
      });

      socket.emit("webrtc_offer", {
        targetSocketId: target,
        offer: peerConnection.localDescription,
      });
    } catch (error) {
      console.error("Error starting call:", error);
      cleanupCall(false);
      alert("Unable to start the call. Check microphone permission.");
    }
  };

  // Accept an incoming call.
  const handleAcceptCall = async () => {
    try {
      const offer = incomingOfferRef.current;
      const target = remoteSocketIdRef.current;

      if (!offer || !target) {
        throw new Error("Incoming call information is missing");
      }

      console.log("Accepting call from:", target);

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
      });

      localStreamRef.current = stream;

      const peerConnection = createPeerConnection();

      await peerConnection.setRemoteDescription(offer);
      await addPendingIceCandidates(peerConnection);

      stream.getTracks().forEach((track) => {
        peerConnection.addTrack(track, stream);
      });

      const answer = await peerConnection.createAnswer();

      await peerConnection.setLocalDescription(answer);

      socket.emit("webrtc_answer", {
        targetSocketId: target,
        answer: peerConnection.localDescription,
      });

      console.log("WebRTC answer sent to:", target);
    } catch (error) {
      console.error("Error accepting call:", error);
      cleanupCall(true);
      alert("Unable to accept the call. Check microphone permission.");
    }
  };

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  // Socket.IO event listeners.
  useEffect(() => {
    const onConnect = () => {
      setStatus("connected");
      setSocketId(socket.id ?? "");
      console.log("Socket connected:", socket.id);
    };

    const onDisconnect = () => {
      console.log("Socket disconnected");

      setStatus("disconnected");
      setSocketId("");
      setCopiedId(false);
      pendingGlobal.current = [];
      pendingRooms.current = {};

      cleanupCall(false);
    };

    const onConnectError = (error: Error) => {
      console.error("Socket connection error:", error);
      setStatus("disconnected");
    };

    const onPrivateMessage = (data: {
      senderSocketId: string;
      message: string;
    }) => {
      appendMessage(PRIVATE_KEY, {
        body: data.message,
        author: "guest",
      });
    };

    const onGlobalMessage = (data: { message: string }) => {
      const mine = pendingGlobal.current[0] === data.message;

      if (mine) pendingGlobal.current.shift();

      appendMessage(GLOBAL_KEY, {
        body: data.message,
        author: mine ? "you" : "guest",
      });
    };

    const onJoinedRoom = (data: { room: string }) => {
      setRooms((previous) =>
        previous.includes(data.room) ? previous : [...previous, data.room],
      );

      setActive(roomKey(data.room));

      setUnread((previous) => ({
        ...previous,
        [roomKey(data.room)]: 0,
      }));
    };

    const onLeftRoom = (data: { room: string }) => {
      setRooms((previous) => previous.filter((room) => room !== data.room));

      delete pendingRooms.current[data.room];

      setActive((previous) =>
        previous === roomKey(data.room) ? GLOBAL_KEY : previous,
      );
    };

    const onRoomMessage = (data: { room: string; message: string }) => {
      const queue = pendingRooms.current[data.room] ?? [];
      const mine = queue[0] === data.message;

      if (mine) queue.shift();

      appendMessage(roomKey(data.room), {
        body: data.message,
        author: mine ? "you" : "guest",
      });
    };

    // Incoming WebRTC offer.
    const handleWebRTCOffer = (data: {
      callerSocketId: string;
      offer: RTCSessionDescriptionInit;
    }) => {
      console.log("Incoming WebRTC offer received:", data);

      if (callStatusRef.current !== "idle") {
        console.warn("Already handling another call");
        return;
      }

      incomingOfferRef.current = data.offer;
      remoteSocketIdRef.current = data.callerSocketId;

      setTargetSocketId(data.callerSocketId);
      setCallState("incoming");

      console.log("Incoming call state updated");
    };

    // Incoming WebRTC answer.
    const handleWebRTCAnswer = async (data: {
      receiverSocketId: string;
      answer: RTCSessionDescriptionInit;
    }) => {
      console.log("WebRTC answer received:", data);

      if (data.receiverSocketId !== remoteSocketIdRef.current) {
        console.warn("Answer received from an unexpected socket");
        return;
      }

      const peerConnection = peerConnectionRef.current;

      if (!peerConnection) {
        console.error("Peer connection not found");
        return;
      }

      try {
        await peerConnection.setRemoteDescription(data.answer);
        await addPendingIceCandidates(peerConnection);

        console.log("WebRTC answer applied successfully");
      } catch (error) {
        console.error("Failed to apply WebRTC answer:", error);
        cleanupCall(false);
      }
    };

    // Incoming ICE candidate.
    const handleICECandidate = async (data: {
      senderSocketId: string;
      candidate: RTCIceCandidateInit;
    }) => {
      console.log("ICE candidate received from:", data.senderSocketId);

      if (!remoteSocketIdRef.current) {
        pendingIceCandidatesRef.current.push({
          senderSocketId: data.senderSocketId,
          candidate: data.candidate,
        });
        return;
      }

      if (data.senderSocketId !== remoteSocketIdRef.current) return;

      const peerConnection = peerConnectionRef.current;

      if (!peerConnection || !peerConnection.remoteDescription) {
        pendingIceCandidatesRef.current.push({
          senderSocketId: data.senderSocketId,
          candidate: data.candidate,
        });
        return;
      }

      try {
        await peerConnection.addIceCandidate(data.candidate);
        console.log("ICE candidate added successfully");
      } catch (error) {
        console.error("Failed to add ICE candidate:", error);
      }
    };

    // Remote user ended or rejected the call.
    const handleRemoteHangup = (data: { callerSocketId: string }) => {
      console.log("Remote hangup received:", data);

      if (data.callerSocketId !== remoteSocketIdRef.current) return;

      cleanupCall(false);
    };

    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.on("connect_error", onConnectError);

    socket.on("private_message_received", onPrivateMessage);
    socket.on("message_received", onGlobalMessage);
    socket.on("joined_room", onJoinedRoom);
    socket.on("left_room", onLeftRoom);
    socket.on("room_message_received", onRoomMessage);

    socket.on("webrtc_offer", handleWebRTCOffer);
    socket.on("webrtc_answer", handleWebRTCAnswer);
    socket.on("ice_candidate", handleICECandidate);
    socket.on("call_hangup", handleRemoteHangup);

    if (socket.connected) {
      onConnect();
    } else {
      socket.connect();
    }

    return () => {
      socket.off("connect", onConnect);
      socket.off("disconnect", onDisconnect);
      socket.off("connect_error", onConnectError);

      socket.off("private_message_received", onPrivateMessage);
      socket.off("message_received", onGlobalMessage);
      socket.off("joined_room", onJoinedRoom);
      socket.off("left_room", onLeftRoom);
      socket.off("room_message_received", onRoomMessage);

      socket.off("webrtc_offer", handleWebRTCOffer);
      socket.off("webrtc_answer", handleWebRTCAnswer);
      socket.off("ice_candidate", handleICECandidate);
      socket.off("call_hangup", handleRemoteHangup);

      socket.disconnect();
    };
  }, [appendMessage, addPendingIceCandidates, cleanupCall, setCallState]);

  // Check recipient availability.
  useEffect(() => {
    const target = targetSocketId.trim();

    if (!target || status !== "connected") return;

    let cancelled = false;

    socket.emit("check_socket", target, (response: { online: boolean }) => {
      if (!cancelled) {
        setTargetCheck({
          id: target,
          online: Boolean(response?.online),
        });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [targetSocketId, status]);

  useEffect(() => {
    try {
      localStorage.setItem("pulse-display-name", displayName);
    } catch {
      // Storage is optional.
    }
  }, [displayName]);

  useEffect(() => {
    const element = messagesRef.current;

    if (element) {
      element.scrollTop = element.scrollHeight;
    }
  }, [active, messages]);

  useEffect(() => {
    const element = composerRef.current;

    if (!element) return;

    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 140)}px`;
  }, [active, draft]);

  useEffect(() => {
    composerRef.current?.focus();
  }, [active]);

  useEffect(
    () => () => {
      window.clearTimeout(copyResetRef.current);
      cleanupCall(false);
    },
    [cleanupCall],
  );

  const copySocketId = useCallback(async () => {
    if (!socketId) return;

    const fallbackCopy = () => {
      const helper = document.createElement("textarea");

      helper.value = socketId;
      helper.setAttribute("readonly", "");
      helper.style.position = "fixed";
      helper.style.opacity = "0";

      document.body.appendChild(helper);
      helper.select();

      const copied = document.execCommand("copy");
      helper.remove();

      return copied;
    };

    try {
      let copied = false;

      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(socketId);
          copied = true;
        } catch {
          // Use fallback.
        }
      }

      if (!copied && !fallbackCopy()) {
        throw new Error("Copy was blocked");
      }

      setCopiedId(true);
      window.clearTimeout(copyResetRef.current);

      copyResetRef.current = window.setTimeout(() => setCopiedId(false), 1600);
    } catch {
      setCopiedId(false);
    }
  }, [socketId]);

  const selectConversation = (key: string) => {
    setActive(key);

    setUnread((previous) => ({
      ...previous,
      [key]: 0,
    }));
  };

  const connectToSocket = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (!targetSocketId.trim()) return;

    selectConversation(PRIVATE_KEY);
  };

  const joinRoom = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const room = roomDraft.trim().replace(/^#/, "").trim();

    if (!room) return;

    if (rooms.includes(room)) {
      selectConversation(roomKey(room));
    } else if (socket.connected) {
      socket.emit("join_room", room);
    }

    setRoomDraft("");
  };

  const leaveRoom = () => {
    if (!activeRoom) return;

    socket.emit("leave_room", activeRoom);
  };

  const sendDraft = () => {
    const body = draft.trim();

    if (!body || !socket.connected) return;

    if (isPrivate) {
      const target = targetSocketId.trim();

      if (!target || targetStatus !== "online") return;

      socket.emit("send_private_message", {
        targetSocketId: target,
        message: body,
      });

      appendMessage(PRIVATE_KEY, {
        body,
        author: "you",
      });
    } else if (isGlobal) {
      pendingGlobal.current.push(body);
      socket.emit("send_message", body);
    } else {
      const queue = pendingRooms.current[activeRoom] ?? [];

      queue.push(body);
      pendingRooms.current[activeRoom] = queue;

      socket.emit("send_room_message", {
        room: activeRoom,
        message: body,
      });
    }

    setDraft("");
  };

  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      sendDraft();
    }
  };

  const title = isGlobal
    ? "Global chat"
    : isPrivate
      ? "Private chat"
      : `#${activeRoom}`;

  const subtitle = isGlobal
    ? "A shared space for everyone online"
    : isPrivate
      ? targetSocketId.trim()
        ? `Direct message to ${targetSocketId.trim()}`
        : "Enter the recipient's Socket ID below"
      : `Room · ${activeRoom}`;

  const targetStatusText =
    targetStatus === "checking"
      ? "Checking recipient…"
      : targetStatus === "online"
        ? "Recipient online"
        : targetStatus === "offline"
          ? "Recipient offline"
          : "";

  const composerPlaceholder = isGlobal
    ? "Message everyone…"
    : isPrivate
      ? targetStatus === "offline"
        ? "Recipient is offline…"
        : targetStatus === "checking"
          ? "Checking recipient…"
          : targetSocketId.trim()
            ? "Send a private message…"
            : "Enter recipient Socket ID first…"
      : `Message #${activeRoom}…`;

  const emptyState = isGlobal
    ? {
        heading: "Start the conversation",
        detail: "Messages here are delivered to every connected client.",
      }
    : isPrivate
      ? {
          heading: "Start a private conversation",
          detail:
            "Enter another connected client's Socket ID and send them a private message.",
        }
      : {
          heading: `#${activeRoom} is quiet`,
          detail: "Send the first message to everyone in this room.",
        };

  return (
    <div className="app">
      <audio ref={remoteAudioRef} autoPlay />

      <aside className="sidebar">
        <div className="brand">
          <span className="brand__mark">
            <BubbleIcon size={22} />
          </span>
          <span>
            <strong className="brand__name">Pulse</strong>
            <small className="brand__caption">Socket.IO chat</small>
          </span>
        </div>

        <div className="connection-row">
          <button
            type="button"
            className={`connection connection--${status}`}
            onClick={() => {
              if (status !== "connected") socket.connect();
            }}
            title={status === "connected" ? `Socket ${socketId}` : "Reconnect"}
          >
            <span className="connection__dot" />
            <span>
              {status === "connected"
                ? "Connected"
                : status === "connecting"
                  ? "Connecting…"
                  : "Disconnected"}
            </span>
            {status === "connected" && (
              <span className="connection__id">{socketId.slice(0, 6)}</span>
            )}
          </button>

          {status === "connected" && (
            <button
              type="button"
              className={`copy-id ${copiedId ? "is-copied" : ""}`}
              onClick={copySocketId}
              disabled={!socketId}
              title={
                copiedId ? "Copied to clipboard" : `Copy Socket ID: ${socketId}`
              }
              aria-label={copiedId ? "Socket ID copied" : "Copy my Socket ID"}
            >
              {copiedId ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
              <span>{copiedId ? "Copied" : "Copy ID"}</span>
            </button>
          )}
        </div>

        {!isPrivate && (
          <>
            <form className="target-form" onSubmit={connectToSocket}>
              <input
                value={targetSocketId}
                onChange={(event) => setTargetSocketId(event.target.value)}
                placeholder="Paste their Socket ID"
                aria-label="Paste recipient Socket ID"
                maxLength={64}
              />
              <button type="submit" disabled={!targetSocketId.trim()}>
                Connect
              </button>
            </form>

            {targetSocketId.trim() && (
              <p className={`target-status target-status--${targetStatus}`}>
                <span className="target-status__dot" />
                {targetStatusText}
              </p>
            )}
          </>
        )}

        <nav className="nav">
          <p className="nav__label">Conversations</p>

          <button
            type="button"
            className={`nav-item ${isGlobal ? "is-active" : ""}`}
            onClick={() => selectConversation(GLOBAL_KEY)}
          >
            <span className="nav-item__icon">
              <GlobeIcon size={18} />
            </span>
            <span className="nav-item__text">
              <strong>Global chat</strong>
              <small>Everyone online</small>
            </span>
            {!!unread[GLOBAL_KEY] && (
              <span className="badge">{unread[GLOBAL_KEY]}</span>
            )}
          </button>

          <button
            type="button"
            className={`nav-item ${isPrivate ? "is-active" : ""}`}
            onClick={() => selectConversation(PRIVATE_KEY)}
          >
            <span className="nav-item__icon">
              <LockIcon size={18} />
            </span>
            <span className="nav-item__text">
              <strong>Private chat</strong>
              <small>Direct messages</small>
            </span>
            {!!unread[PRIVATE_KEY] && (
              <span className="badge">{unread[PRIVATE_KEY]}</span>
            )}
          </button>

          <p className="nav__label">Rooms</p>

          {rooms.length === 0 ? (
            <p className="rooms-empty">No rooms yet — create one below.</p>
          ) : (
            rooms.map((room) => (
              <button
                key={room}
                type="button"
                className={`nav-item ${
                  active === roomKey(room) ? "is-active" : ""
                }`}
                onClick={() => selectConversation(roomKey(room))}
              >
                <span className="nav-item__icon">
                  <HashIcon size={18} />
                </span>
                <span className="nav-item__text">
                  <strong>{room}</strong>
                  <small>Room chat</small>
                </span>
                {!!unread[roomKey(room)] && (
                  <span className="badge">{unread[roomKey(room)]}</span>
                )}
              </button>
            ))
          )}

          <form className="join-form" onSubmit={joinRoom}>
            <input
              value={roomDraft}
              onChange={(event) => setRoomDraft(event.target.value)}
              placeholder="Room name"
              aria-label="Room name"
              maxLength={40}
            />
            <button type="submit" aria-label="Join room" title="Join room">
              <PlusIcon size={18} />
            </button>
          </form>
        </nav>

        <div className="sidebar__footer">
          <label className="profile">
            <span className="avatar avatar--you">{avatarLetter}</span>
            <span className="profile__copy">
              <span>Displayed as</span>
              <input
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                maxLength={24}
                aria-label="Your display name"
              />
            </span>
          </label>
        </div>
      </aside>

      <main className="chat">
        <header className="chat__header">
          <div className="chat__heading">
            <span className="chat__icon">
              {isGlobal ? (
                <GlobeIcon size={22} />
              ) : isPrivate ? (
                <LockIcon size={22} />
              ) : (
                <HashIcon size={22} />
              )}
            </span>
            <div>
              <h1 className="chat__title">{title}</h1>
              <p className="chat__subtitle">{subtitle}</p>
            </div>
          </div>

          {isPrivate && (
            <div className="private-target">
              <input
                value={targetSocketId}
                onChange={(event) => setTargetSocketId(event.target.value)}
                placeholder="Recipient Socket ID"
                aria-label="Recipient Socket ID"
              />
              {targetSocketId.trim() && (
                <span
                  className={`target-status target-status--${targetStatus}`}
                >
                  <span className="target-status__dot" />
                  {targetStatusText}
                </span>
              )}
            </div>
          )}

          {isPrivate && (
            <>
              {callStatus === "idle" && (
                <button
                  type="button"
                  className="call-button"
                  disabled={!targetSocketId.trim() || status !== "connected"}
                  onClick={handleCall}
                >
                  Audio Call
                </button>
              )}

              {callStatus === "outgoing" && (
                <button
                  type="button"
                  className="call-button call-button--cancel"
                  onClick={() => cleanupCall(true)}
                >
                  Cancel Call
                </button>
              )}

              {callStatus === "incoming" && (
                <div className="call-actions">
                  <button
                    type="button"
                    className="call-button"
                    onClick={handleAcceptCall}
                  >
                    Accept
                  </button>

                  <button
                    type="button"
                    className="call-button call-button--cancel"
                    onClick={() => cleanupCall(true)}
                  >
                    Reject
                  </button>
                </div>
              )}

              {callStatus === "connected" && (
                <div className="call-actions">
                  <span className="call-status">Call connected</span>
                  <button
                    type="button"
                    className="call-button call-button--cancel"
                    onClick={() => cleanupCall(true)}
                  >
                    End Call
                  </button>
                </div>
              )}
            </>
          )}

          {activeRoom && (
            <button
              type="button"
              className="leave-button"
              onClick={leaveRoom}
              aria-label="Leave room"
            >
              <LeaveIcon size={16} />
              <span>Leave room</span>
            </button>
          )}
        </header>

        <div className="messages" ref={messagesRef}>
          {messages.length === 0 ? (
            <div className="empty-state">
              <span className="empty-state__icon">
                <BubbleIcon size={30} />
              </span>
              <h2>{emptyState.heading}</h2>
              <p>{emptyState.detail}</p>
            </div>
          ) : (
            messages.map((message) => (
              <div
                key={message.id}
                className={`message ${
                  message.author === "you" ? "message--mine" : ""
                }`}
              >
                <span
                  className={`message__avatar ${
                    message.author === "you" ? "message__avatar--you" : ""
                  }`}
                >
                  {message.author === "you" ? avatarLetter : "G"}
                </span>

                <div className="message__content">
                  <div className="message__meta">
                    <strong>
                      {message.author === "you" ? displayName : "Guest"}
                    </strong>
                    <time>{timeFormatter.format(message.time)}</time>
                    {message.echo && <span className="message__tag">echo</span>}
                  </div>
                  <div className="message__bubble">{message.body}</div>
                </div>
              </div>
            ))
          )}
        </div>

        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault();
            sendDraft();
          }}
        >
          <div className="composer__field">
            <textarea
              ref={composerRef}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onComposerKeyDown}
              placeholder={composerPlaceholder}
              aria-label="Message"
              rows={1}
              disabled={
                status !== "connected" || (isPrivate && !targetSocketId.trim())
              }
            />

            <button
              type="submit"
              className="composer__send"
              aria-label="Send message"
              disabled={
                status !== "connected" ||
                !draft.trim() ||
                (isPrivate && targetStatus !== "online")
              }
            >
              <SendIcon size={19} />
            </button>
          </div>

          <p className="composer__hint">
            Enter to send · Shift + Enter for a new line
          </p>
        </form>
      </main>
    </div>
  );
};

export default App;
