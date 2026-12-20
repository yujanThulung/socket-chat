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
type CallType = "audio" | "video";

interface Message {
  id: string;
  body: string;
  author: "you" | "guest";
  time: number;
  echo?: boolean;
}

type IncomingMessage = Omit<Message, "id" | "time">;

interface PendingIceCandidate {
  senderUserCode: string;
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

const readStorage = (key: string, fallback: string) => {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
};

const App = () => {
  const [status, setStatus] = useState<ConnectionStatus>("connecting");

  const [userCode, setUserCode] = useState("");
  const [targetUserCode, setTargetUserCode] = useState("");

  const [active, setActive] = useState(GLOBAL_KEY);
  const [rooms, setRooms] = useState<string[]>([]);

  const [conversations, setConversations] = useState<
    Record<string, Message[]>
  >({
    [GLOBAL_KEY]: [],
    [PRIVATE_KEY]: [],
  });

  const [unread, setUnread] = useState<Record<string, number>>({});
  const [draft, setDraft] = useState("");
  const [roomDraft, setRoomDraft] = useState("");

  const [displayName, setDisplayName] = useState(() =>
    readStorage("pulse-display-name", "You"),
  );

  const [targetCheck, setTargetCheck] = useState<{
    id: string;
    online: boolean;
  } | null>(null);

  const [copiedId, setCopiedId] = useState(false);

  const [callStatus, setCallStatus] = useState<CallStatus>("idle");
  const [callStartedAt, setCallStartedAt] = useState<number | null>(null);
  const [callDuration, setCallDuration] = useState(0);
  const [callType, setCallType] = useState<CallType>("audio");

  const [isVideoEnabled, setIsVideoEnabled] = useState(true);
  const [isAudioEnabled, setIsAudioEnabled] = useState(true);

  const [isTyping, setIsTyping] = useState(false);

  const typingTimeoutRef = useRef<number | undefined>(undefined);
  const copyResetRef = useRef<number | undefined>(undefined);

  const activeRef = useRef(active);
  const callStatusRef = useRef<CallStatus>("idle");

  const pendingGlobal = useRef<string[]>([]);
  const pendingRooms = useRef<Record<string, string[]>>({});

  const messagesRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  // WebRTC refs
  const localStreamRef = useRef<MediaStream | null>(null);
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);

  const remoteAudioRef = useRef<HTMLAudioElement>(null);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);

  const incomingOfferRef = useRef<RTCSessionDescriptionInit | null>(null);
  const remoteUserCodeRef = useRef("");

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
    !targetUserCode.trim() || status !== "connected"
      ? "idle"
      : targetCheck?.id === targetUserCode.trim()
        ? targetCheck.online
          ? "online"
          : "offline"
        : "checking";

  const setCallState = useCallback((next: CallStatus) => {
    callStatusRef.current = next;
    setCallStatus(next);
  }, []);

  const appendMessage = useCallback(
    (key: string, message: IncomingMessage) => {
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
    },
    [],
  );

  // Apply ICE candidates received before remote description was ready.
  const addPendingIceCandidates = useCallback(
    async (peerConnection: RTCPeerConnection) => {
      const remoteCode = remoteUserCodeRef.current;

      const matching = pendingIceCandidatesRef.current.filter(
        (item) => item.senderUserCode === remoteCode,
      );

      pendingIceCandidatesRef.current =
        pendingIceCandidatesRef.current.filter(
          (item) => item.senderUserCode !== remoteCode,
        );

      for (const item of matching) {
        try {
          await peerConnection.addIceCandidate(item.candidate);
        } catch (error) {
          console.error("Failed to add buffered ICE candidate:", error);
        }
      }
    },
    [],
  );

  // Close the current call and release camera/microphone.
  const cleanupCall = useCallback(
    (notifyPeer = false) => {
      const remoteCode = remoteUserCodeRef.current;

      if (notifyPeer && remoteCode && socket.connected) {
        socket.emit("hangup_call", {
          targetUserCode: remoteCode,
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
        remoteAudioRef.current.pause();
        remoteAudioRef.current.srcObject = null;
      }

      if (localVideoRef.current) {
        localVideoRef.current.srcObject = null;
      }

      if (remoteVideoRef.current) {
        remoteVideoRef.current.srcObject = null;
      }

      incomingOfferRef.current = null;
      pendingIceCandidatesRef.current = [];
      remoteUserCodeRef.current = "";

      setCallStartedAt(null);
      setCallDuration(0);
      setCallState("idle");
      setCallType("audio");
      setIsVideoEnabled(true);
      setIsAudioEnabled(true);
    },
    [setCallState],
  );

  // Create a WebRTC peer connection.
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
      console.log("Remote track received:", event.track.kind);

      const remoteStream = event.streams[0];

      if (!remoteStream) return;

      if (remoteAudioRef.current) {
        remoteAudioRef.current.srcObject = remoteStream;

        remoteAudioRef.current.play().catch((error) => {
          console.error("Remote audio playback failed:", error);
        });
      }

      if (remoteVideoRef.current && event.track.kind === "video") {
        remoteVideoRef.current.srcObject = remoteStream;

        remoteVideoRef.current.play().catch((error) => {
          console.error("Remote video playback failed:", error);
        });
      }
    };

    peerConnection.onconnectionstatechange = () => {
      console.log("WebRTC connection:", peerConnection.connectionState);

      if (peerConnection.connectionState === "connected") {
        if (callStatusRef.current !== "connected") {
          setCallStartedAt(Date.now());
          setCallState("connected");
        }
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
      if (event.candidate && remoteUserCodeRef.current) {
        socket.emit("ice_candidate", {
          targetUserCode: remoteUserCodeRef.current,
          candidate: event.candidate.toJSON(),
        });
      }
    };

    return peerConnection;
  };

  // Start an outgoing audio or video call.
  const startCall = async (type: CallType) => {
    const target = targetUserCode.trim();

    if (!/^\d{4}$/.test(target)) {
      alert("Enter a valid 4-digit user code");
      return;
    }

    if (target === userCode) {
      alert("You cannot call yourself");
      return;
    }

    if (!socket.connected) {
      alert("Socket is disconnected");
      return;
    }

    if (callStatusRef.current !== "idle") return;

    setCallState("outgoing");
    setCallType(type);

    remoteUserCodeRef.current = target;
    pendingIceCandidatesRef.current = [];

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video:
          type === "video"
            ? {
                width: { ideal: 1280 },
                height: { ideal: 720 },
              }
            : false,
      });

      localStreamRef.current = stream;

      if (type === "video" && localVideoRef.current) {
        localVideoRef.current.srcObject = stream;
      }

      const peerConnection = createPeerConnection();

      stream.getTracks().forEach((track) => {
        peerConnection.addTrack(track, stream);
      });

      const offer = await peerConnection.createOffer();

      await peerConnection.setLocalDescription(offer);

      socket.emit("webrtc_offer", {
        targetUserCode: target,
        offer: peerConnection.localDescription,
        callType: type,
      });

      console.log(`${type} call offer sent to:`, target);
    } catch (error) {
      console.error("Error starting call:", error);

      cleanupCall(false);

      alert(
        type === "video"
          ? "Unable to start video call. Check camera and microphone permissions."
          : "Unable to start audio call. Check microphone permission.",
      );
    }
  };

  const handleCall = () => startCall("audio");

  const handleVideoCall = () => startCall("video");

  // Accept an incoming call.
  const handleAcceptCall = async () => {
    try {
      const offer = incomingOfferRef.current;
      const target = remoteUserCodeRef.current;

      if (!offer || !target) {
        throw new Error("Incoming call information is missing");
      }

      const isVideoCall = callType === "video";

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: isVideoCall
          ? {
              width: { ideal: 1280 },
              height: { ideal: 720 },
            }
          : false,
      });

      localStreamRef.current = stream;

      if (isVideoCall && localVideoRef.current) {
        localVideoRef.current.srcObject = stream;
      }

      const peerConnection = createPeerConnection();

      await peerConnection.setRemoteDescription(offer);

      await addPendingIceCandidates(peerConnection);

      stream.getTracks().forEach((track) => {
        peerConnection.addTrack(track, stream);
      });

      const answer = await peerConnection.createAnswer();

      await peerConnection.setLocalDescription(answer);

      socket.emit("webrtc_answer", {
        targetUserCode: target,
        answer: peerConnection.localDescription,
      });

      console.log("WebRTC answer sent to:", target);
    } catch (error) {
      console.error("Error accepting call:", error);

      cleanupCall(true);

      alert(
        "Unable to accept the call. Check camera and microphone permissions.",
      );
    }
  };

  // Toggle local camera track.
  const toggleVideo = () => {
    const videoTrack = localStreamRef.current?.getVideoTracks()[0];

    if (!videoTrack) return;

    videoTrack.enabled = !videoTrack.enabled;
    setIsVideoEnabled(videoTrack.enabled);
  };

  // Toggle local microphone track.
  const toggleAudio = () => {
    const audioTrack = localStreamRef.current?.getAudioTracks()[0];

    if (!audioTrack) return;

    audioTrack.enabled = !audioTrack.enabled;
    setIsAudioEnabled(audioTrack.enabled);
  };

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  useEffect(() => {
    try {
      localStorage.setItem("pulse-display-name", displayName);
    } catch {
      // Storage is optional.
    }
  }, [displayName]);

  // Socket.IO event listeners.
  useEffect(() => {
    const onConnect = () => {
      setStatus("connected");
      console.log("Socket connected:", socket.id);
    };

    const onDisconnect = () => {
      setStatus("disconnected");
      setCopiedId(false);

      pendingGlobal.current = [];
      pendingRooms.current = {};

      cleanupCall(false);
    };

    const onConnectError = (error: Error) => {
      console.error("Socket connection error:", error);
      setStatus("disconnected");
    };

    const onUserCodeAssigned = (data: { userCode: string }) => {
      console.log("Assigned user code:", data.userCode);

      setUserCode(data.userCode);

      try {
        localStorage.setItem("pulse-user-code", data.userCode);
      } catch {
        // Storage is optional.
      }
    };

    const onPrivateMessage = (data: { message: string }) => {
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

    const handleWebRTCOffer = (data: {
      callerUserCode: string;
      offer: RTCSessionDescriptionInit;
      callType?: CallType;
    }) => {
      console.log("Incoming call from:", data.callerUserCode);

      if (callStatusRef.current !== "idle") {
        console.warn("Already handling another call");
        return;
      }

      incomingOfferRef.current = data.offer;
      remoteUserCodeRef.current = data.callerUserCode;

      setTargetUserCode(data.callerUserCode);
      setCallType(data.callType || "audio");
      setCallState("incoming");
    };

    const handleWebRTCAnswer = async (data: {
      receiverUserCode: string;
      answer: RTCSessionDescriptionInit;
    }) => {
      if (data.receiverUserCode !== remoteUserCodeRef.current) return;

      const peerConnection = peerConnectionRef.current;

      if (!peerConnection) return;

      try {
        await peerConnection.setRemoteDescription(data.answer);

        await addPendingIceCandidates(peerConnection);

        console.log("WebRTC answer applied");
      } catch (error) {
        console.error("Failed to apply answer:", error);
        cleanupCall(false);
      }
    };

    const handleICECandidate = async (data: {
      senderUserCode: string;
      candidate: RTCIceCandidateInit;
    }) => {
      if (data.senderUserCode !== remoteUserCodeRef.current) {
        if (!remoteUserCodeRef.current) {
          pendingIceCandidatesRef.current.push({
            senderUserCode: data.senderUserCode,
            candidate: data.candidate,
          });
        }

        return;
      }

      const peerConnection = peerConnectionRef.current;

      if (!peerConnection || !peerConnection.remoteDescription) {
        pendingIceCandidatesRef.current.push({
          senderUserCode: data.senderUserCode,
          candidate: data.candidate,
        });

        return;
      }

      try {
        await peerConnection.addIceCandidate(data.candidate);
      } catch (error) {
        console.error("Failed to add ICE candidate:", error);
      }
    };

    const handleRemoteHangup = (data: { callerUserCode: string }) => {
      if (data.callerUserCode !== remoteUserCodeRef.current) return;

      cleanupCall(false);
    };

    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.on("connect_error", onConnectError);
    socket.on("user_code_assigned", onUserCodeAssigned);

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
      socket.off("user_code_assigned", onUserCodeAssigned);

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

  // Check whether the recipient is online.
  useEffect(() => {
    const target = targetUserCode.trim();

    if (!/^\d{4}$/.test(target) || status !== "connected") {
      setTargetCheck(null);
      return;
    }

    let cancelled = false;

    socket.emit(
      "check_user_code",
      target,
      (response: { online: boolean }) => {
        if (!cancelled) {
          setTargetCheck({
            id: target,
            online: Boolean(response?.online),
          });
        }
      },
    );

    return () => {
      cancelled = true;
    };
  }, [targetUserCode, status]);

  // Call duration timer.
  useEffect(() => {
    if (callStatus !== "connected" || !callStartedAt) return;

    const updateDuration = () => {
      setCallDuration(Math.floor((Date.now() - callStartedAt) / 1000));
    };

    updateDuration();

    const interval = window.setInterval(updateDuration, 1000);

    return () => window.clearInterval(interval);
  }, [callStatus, callStartedAt]);

  // Incoming call ringtone.
  useEffect(() => {
    if (callStatus !== "incoming") return;

    const audio = new Audio("/ringtone.mp3");

    let audioContext: AudioContext | null = null;
    let interval: number | undefined;
    let usingSyntheticRingtone = false;

    const playPhoneRing = () => {
      if (!audioContext || audioContext.state !== "running") return;

      const time = audioContext.currentTime;

      const playTone = (frequency: number, startOffset: number) => {
        const oscillator = audioContext!.createOscillator();
        const gain = audioContext!.createGain();

        oscillator.type = "sine";
        oscillator.frequency.value = frequency;

        gain.gain.setValueAtTime(0, time + startOffset);
        gain.gain.linearRampToValueAtTime(
          0.15,
          time + startOffset + 0.05,
        );
        gain.gain.linearRampToValueAtTime(
          0,
          time + startOffset + 0.4,
        );

        oscillator.connect(gain);
        gain.connect(audioContext!.destination);

        oscillator.start(time + startOffset);
        oscillator.stop(time + startOffset + 0.4);
      };

      playTone(480, 0);
      playTone(440, 0);
      playTone(480, 0.5);
      playTone(440, 0.5);
    };

    const startSyntheticRingtone = () => {
      usingSyntheticRingtone = true;

      try {
        audioContext = new AudioContext();

        audioContext.resume().then(() => {
          playPhoneRing();
          interval = window.setInterval(playPhoneRing, 2000);
        });
      } catch (error) {
        console.error("Unable to start synthetic ringtone:", error);
      }
    };

    audio.loop = true;
    audio.volume = 0.6;

    audio.play().catch(() => {
      console.log("Custom ringtone unavailable, using synthetic ringtone");
      startSyntheticRingtone();
    });

    return () => {
      audio.pause();
      audio.currentTime = 0;

      if (usingSyntheticRingtone) {
        if (interval) window.clearInterval(interval);
        audioContext?.close();
      }
    };
  }, [callStatus]);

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
      window.clearTimeout(typingTimeoutRef.current);
      cleanupCall(false);
    },
    [cleanupCall],
  );

  const selectConversation = (key: string) => {
    setActive(key);

    setUnread((previous) => ({
      ...previous,
      [key]: 0,
    }));
  };

  const connectToUser = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (!/^\d{4}$/.test(targetUserCode.trim())) return;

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
    if (activeRoom) {
      socket.emit("leave_room", activeRoom);
    }
  };

  const sendDraft = () => {
    const body = draft.trim();

    if (!body || !socket.connected) return;

    if (isPrivate) {
      const target = targetUserCode.trim();

      if (!target || targetStatus !== "online") return;

      socket.emit("send_private_message", {
        targetUserCode: target,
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

  const onDraftChange = (value: string) => {
    setDraft(value);

    if (value.length > 0 && !isTyping) {
      setIsTyping(true);
    }

    window.clearTimeout(typingTimeoutRef.current);

    typingTimeoutRef.current = window.setTimeout(() => {
      setIsTyping(false);
    }, 1000);
  };

  const formatDuration = (seconds: number) => {
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;

    return `${String(minutes).padStart(2, "0")}:${String(
      remainingSeconds,
    ).padStart(2, "0")}`;
  };

  const title = isGlobal
    ? "Global chat"
    : isPrivate
      ? "Private chat"
      : `#${activeRoom}`;

  const subtitle = isGlobal
    ? "A shared space for everyone online"
    : isPrivate
      ? targetUserCode.trim()
        ? `Direct message · User ${targetUserCode}`
        : "Enter a 4-digit user code"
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
          : targetUserCode.trim()
            ? "Send a private message…"
            : "Enter recipient code first…"
      : `Message #${activeRoom}…`;

  const emptyState = isGlobal
    ? {
        heading: "Start the conversation",
        detail: "Messages here are delivered to every connected client.",
      }
    : isPrivate
      ? {
          heading: "Start a private conversation",
          detail: "Enter another user's 4-digit code to connect.",
        }
      : {
          heading: `#${activeRoom} is quiet`,
          detail: "Send the first message to everyone in this room.",
        };

  return (
    <div className="app">
      <audio ref={remoteAudioRef} autoPlay playsInline />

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
            title={
              status === "connected"
                ? "Connected to server"
                : "Reconnect"
            }
          >
            <span className="connection__dot" />

            <span>
              {status === "connected"
                ? "Connected"
                : status === "connecting"
                  ? "Connecting…"
                  : "Disconnected"}
            </span>
          </button>
        </div>

        <div className="user-code-panel">
          <label htmlFor="my-user-code">
            Your code (auto-assigned)
          </label>

          <div className="user-code-display">
            <input
              id="my-user-code"
              value={userCode || "----"}
              maxLength={4}
              readOnly
              disabled={status !== "connected"}
            />

            {status === "connected" && userCode.length === 4 && (
              <button
                type="button"
                className="copy-code-btn"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(userCode);

                    setCopiedId(true);

                    window.clearTimeout(copyResetRef.current);

                    copyResetRef.current = window.setTimeout(
                      () => setCopiedId(false),
                      1600,
                    );
                  } catch {
                    setCopiedId(false);
                  }
                }}
                title="Copy your code"
              >
                {copiedId ? (
                  <CheckIcon size={16} />
                ) : (
                  <CopyIcon size={16} />
                )}
              </button>
            )}
          </div>

          <small>Share this code so others can reach you</small>
        </div>

        {!isPrivate && (
          <div className="connect-section">
            <label>Connect to someone</label>

            <form className="target-form" onSubmit={connectToUser}>
              <input
                value={targetUserCode}
                onChange={(event) =>
                  setTargetUserCode(
                    event.target.value.replace(/\D/g, "").slice(0, 4),
                  )
                }
                placeholder="Enter their code"
                aria-label="Recipient user code"
                maxLength={4}
                inputMode="numeric"
              />

              <button
                type="submit"
                disabled={!/^\d{4}$/.test(targetUserCode)}
              >
                <SendIcon size={16} />
              </button>
            </form>
          </div>
        )}

        {!isPrivate && targetUserCode.trim() && (
          <p className={`target-status target-status--${targetStatus}`}>
            <span className="target-status__dot" />
            {targetStatusText}
          </p>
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
            <p className="rooms-empty">
              No rooms yet — create one below.
            </p>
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
                  <span className="badge">
                    {unread[roomKey(room)]}
                  </span>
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

            <button
              type="submit"
              aria-label="Join room"
              title="Join room"
            >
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
                value={targetUserCode}
                onChange={(event) =>
                  setTargetUserCode(
                    event.target.value.replace(/\D/g, "").slice(0, 4),
                  )
                }
                placeholder="Recipient code"
                aria-label="Recipient user code"
                maxLength={4}
                inputMode="numeric"
              />

              <span className={`target-status target-status--${targetStatus}`}>
                <span className="target-status__dot" />
                {targetStatusText}
              </span>
            </div>
          )}

          {isPrivate && callStatus === "idle" && (
            <div className="call-actions">
              <button
                type="button"
                className="call-button"
                disabled={
                  !/^\d{4}$/.test(targetUserCode) ||
                  targetStatus !== "online" ||
                  status !== "connected"
                }
                onClick={handleCall}
              >
                Audio Call
              </button>

              <button
                type="button"
                className="call-button call-button--video"
                disabled={
                  !/^\d{4}$/.test(targetUserCode) ||
                  targetStatus !== "online" ||
                  status !== "connected"
                }
                onClick={handleVideoCall}
              >
                Video Call
              </button>
            </div>
          )}

          {isPrivate && callStatus === "outgoing" && (
            <div className="call-actions">
              <span className="call-status">
                Calling {targetUserCode}…
              </span>

              <button
                type="button"
                className="call-button call-button--cancel"
                onClick={() => cleanupCall(true)}
              >
                Cancel Call
              </button>
            </div>
          )}

          {isPrivate && callStatus === "incoming" && (
            <div className="call-actions">
              <span className="call-status">
                Incoming {callType} call · {remoteUserCodeRef.current}
              </span>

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

          {isPrivate && callStatus === "connected" && (
            <div className="call-actions">
              <span className="call-status call-status--connected">
                <span className="call-status__dot" />
                In call · {formatDuration(callDuration)}
              </span>

              <button
                type="button"
                className="call-button call-button--cancel"
                onClick={() => cleanupCall(true)}
              >
                End Call
              </button>
            </div>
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

        {isPrivate && callStatus !== "idle" && (
          <section className={`call-panel call-panel--${callStatus}`}>
            <div className="call-panel__avatar">
              {callType === "video" ? "📹" : "☎"}
            </div>

            <p className="call-panel__eyebrow">
              {callStatus === "incoming"
                ? `Incoming ${callType} call`
                : callStatus === "outgoing"
                  ? `Calling · ${callType}`
                  : "You're connected"}
            </p>

            <h2 className="call-panel__name">
              User {remoteUserCodeRef.current || targetUserCode}
            </h2>

            {callType === "video" && (
              <div className="video-call-grid">
                <div className="video-call-grid__remote">
                  <video
                    ref={remoteVideoRef}
                    autoPlay
                    playsInline
                  />

                  <span>Remote camera</span>
                </div>

                <div className="video-call-grid__local">
                  <video
                    ref={localVideoRef}
                    autoPlay
                    muted
                    playsInline
                  />

                  <span>You</span>
                </div>
              </div>
            )}

            {callStatus === "outgoing" && (
              <p className="call-panel__detail">
                Waiting for them to answer…
              </p>
            )}

            {callStatus === "incoming" && (
              <p className="call-panel__detail">
                Someone is trying to reach you
              </p>
            )}

            {callStatus === "connected" && (
              <div className="call-panel__timer">
                {formatDuration(callDuration)}
              </div>
            )}

            {callStatus === "incoming" && (
              <div className="call-panel__actions">
                <button
                  type="button"
                  className="call-panel__button call-panel__button--accept"
                  onClick={handleAcceptCall}
                >
                  Accept call
                </button>

                <button
                  type="button"
                  className="call-panel__button call-panel__button--reject"
                  onClick={() => cleanupCall(true)}
                >
                  Reject
                </button>
              </div>
            )}

            {callStatus === "outgoing" && (
              <button
                type="button"
                className="call-panel__button call-panel__button--reject"
                onClick={() => cleanupCall(true)}
              >
                Cancel call
              </button>
            )}

            {callStatus === "connected" && (
              <div className="call-panel__actions">
                <button
                  type="button"
                  className="call-panel__button"
                  onClick={toggleAudio}
                >
                  {isAudioEnabled ? "Mute mic" : "Unmute mic"}
                </button>

                {callType === "video" && (
                  <button
                    type="button"
                    className="call-panel__button"
                    onClick={toggleVideo}
                  >
                    {isVideoEnabled ? "Turn camera off" : "Turn camera on"}
                  </button>
                )}

                <button
                  type="button"
                  className="call-panel__button call-panel__button--reject"
                  onClick={() => cleanupCall(true)}
                >
                  End call
                </button>
              </div>
            )}
          </section>
        )}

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
                    message.author === "you"
                      ? "message__avatar--you"
                      : ""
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
                  </div>

                  <div className="message__bubble">
                    {message.body}
                  </div>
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
              onChange={(event) => onDraftChange(event.target.value)}
              onKeyDown={onComposerKeyDown}
              placeholder={composerPlaceholder}
              aria-label="Message"
              rows={1}
              disabled={
                status !== "connected" ||
                (isPrivate && !targetUserCode.trim())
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