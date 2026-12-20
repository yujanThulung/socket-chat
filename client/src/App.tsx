import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent } from "react";
import {
  Avatar,
  Badge,
  Button,
  ConfigProvider,
  Empty,
  Flex,
  Input,
  Menu,
  Space,
  Tag,
  Tooltip,
  Typography,
  message as antdMessage,
  theme,
} from "antd";
import type { MenuProps } from "antd";
import {
  AudioMutedOutlined,
  AudioOutlined,
  CheckOutlined,
  CopyOutlined,
  GlobalOutlined,
  LockOutlined,
  LogoutOutlined,
  MessageOutlined,
  NumberOutlined,
  PhoneOutlined,
  PlusOutlined,
  SendOutlined,
  UserOutlined,
  VideoCameraOutlined,
} from "@ant-design/icons";
import { socket } from "./socket";

const { Text, Title } = Typography;

type ConnectionStatus = "connecting" | "connected" | "disconnected";
type TargetStatus = "idle" | "checking" | "online" | "offline";
type CallStatus = "idle" | "outgoing" | "incoming" | "connected";
type CallType = "audio" | "video";

interface Message {
  id: string;
  body: string;
  author: "you" | "guest";
  time: number;
}

type IncomingMessage = Omit<Message, "id" | "time">;

interface PendingIceCandidate {
  senderUserCode: string;
  candidate: RTCIceCandidateInit;
}

const GLOBAL_KEY = "global";
const PRIVATE_KEY = "private";
const ROOM_PREFIX = "room:";
const SIDEBAR_WIDTH = 300;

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

const formatDuration = (seconds: number) => {
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;

  return `${String(minutes).padStart(2, "0")}:${String(
    remainingSeconds,
  ).padStart(2, "0")}`;
};

const PRIMARY = "#0f766e";

const Pulse = () => {
  const { token } = theme.useToken();
  const [messageApi, contextHolder] = antdMessage.useMessage();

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
  const [answering, setAnswering] = useState(false);

  const [isVideoEnabled, setIsVideoEnabled] = useState(true);
  const [isAudioEnabled, setIsAudioEnabled] = useState(true);

  const copyResetRef = useRef<number | undefined>(undefined);

  const activeRef = useRef(active);
  const callStatusRef = useRef<CallStatus>("idle");

  const pendingGlobal = useRef<string[]>([]);
  const pendingRooms = useRef<Record<string, string[]>>({});

  const messagesRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  // WebRTC refs
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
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
  const validTarget = /^\d{4}$/.test(targetUserCode.trim());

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
      remoteStreamRef.current = null;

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
      setAnswering(false);
      setIsVideoEnabled(true);
      setIsAudioEnabled(true);
    },
    [setCallState],
  );

  // Create a WebRTC peer connection.
  const createPeerConnection = () => {
    const peerConnection = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    });

    peerConnectionRef.current = peerConnection;

    peerConnection.ontrack = (event) => {
      const remoteStream = event.streams[0];

      if (!remoteStream) return;

      remoteStreamRef.current = remoteStream;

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

  const getMedia = (type: CallType) =>
    navigator.mediaDevices.getUserMedia({
      audio: true,
      video:
        type === "video"
          ? { width: { ideal: 1280 }, height: { ideal: 720 } }
          : false,
    });

  // Start an outgoing audio or video call.
  const startCall = async (type: CallType) => {
    const target = targetUserCode.trim();

    if (!/^\d{4}$/.test(target)) {
      messageApi.warning("Enter a valid 4-digit user code");
      return;
    }

    if (target === userCode) {
      messageApi.warning("You cannot call yourself");
      return;
    }

    if (!socket.connected) {
      messageApi.error("Socket is disconnected");
      return;
    }

    if (callStatusRef.current !== "idle") return;

    setCallState("outgoing");
    setCallType(type);

    remoteUserCodeRef.current = target;
    pendingIceCandidatesRef.current = [];

    try {
      const stream = await getMedia(type);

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
    } catch (error) {
      console.error("Error starting call:", error);

      cleanupCall(false);

      messageApi.error(
        type === "video"
          ? "Unable to start video call. Check camera and microphone permissions."
          : "Unable to start audio call. Check microphone permission.",
      );
    }
  };

  // Accept an incoming call.
  const handleAcceptCall = async () => {
    try {
      const offer = incomingOfferRef.current;
      const target = remoteUserCodeRef.current;

      if (!offer || !target) {
        throw new Error("Incoming call information is missing");
      }

      setAnswering(true);

      const isVideoCall = callType === "video";
      const stream = await getMedia(callType);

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
    } catch (error) {
      console.error("Error accepting call:", error);

      cleanupCall(true);

      messageApi.error(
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

  // Make sure the video elements always show the current streams.
  useEffect(() => {
    if (localVideoRef.current && localStreamRef.current) {
      localVideoRef.current.srcObject = localStreamRef.current;
    }

    if (remoteVideoRef.current && remoteStreamRef.current) {
      remoteVideoRef.current.srcObject = remoteStreamRef.current;
    }
  }, [callStatus, callType, answering]);

  // Socket.IO event listeners.
  useEffect(() => {
    const onConnect = () => {
      setStatus("connected");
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

  // Incoming call ringtone (stops as soon as the call is answered).
  useEffect(() => {
    if (callStatus !== "incoming" || answering) return;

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
        gain.gain.linearRampToValueAtTime(0.15, time + startOffset + 0.05);
        gain.gain.linearRampToValueAtTime(0, time + startOffset + 0.4);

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
  }, [callStatus, answering]);

  useEffect(() => {
    const element = messagesRef.current;

    if (element) {
      element.scrollTop = element.scrollHeight;
    }
  }, [active, messages]);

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

  const selectConversation = (key: string) => {
    setActive(key);

    setUnread((previous) => ({
      ...previous,
      [key]: 0,
    }));
  };

  const connectToUser = () => {
    if (!validTarget) return;

    selectConversation(PRIVATE_KEY);
  };

  const joinRoom = () => {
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

  const copyUserCode = async () => {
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
        ? `Direct message with user ${targetUserCode}`
        : "Enter a 4-digit user code to start"
      : `Room ${activeRoom}`;

  const targetStatusMeta: Record<
    TargetStatus,
    { text: string; color: string }
  > = {
    idle: { text: "", color: "default" },
    checking: { text: "Checking…", color: "processing" },
    online: { text: "Online", color: "success" },
    offline: { text: "Offline", color: "error" },
  };

  const composerPlaceholder = isGlobal
    ? "Message everyone…"
    : isPrivate
      ? targetStatus === "offline"
        ? "Recipient is offline"
        : targetStatus === "checking"
          ? "Checking recipient…"
          : targetUserCode.trim()
            ? "Send a private message…"
            : "Enter a recipient code first"
      : `Message #${activeRoom}…`;

  const emptyDescription = isGlobal
    ? "No messages yet. Say hello to everyone online."
    : isPrivate
      ? "Enter another user's 4-digit code to start a conversation."
      : `#${activeRoom} is quiet. Send the first message.`;

  const navLabel = (text: string, count?: number) => (
    <Flex justify="space-between" align="center">
      <span>{text}</span>
      <Badge count={count ?? 0} size="small" />
    </Flex>
  );

  const menuItems: MenuProps["items"] = [
    {
      type: "group",
      label: "Conversations",
      children: [
        {
          key: GLOBAL_KEY,
          icon: <GlobalOutlined />,
          label: navLabel("Global chat", unread[GLOBAL_KEY]),
        },
        {
          key: PRIVATE_KEY,
          icon: <LockOutlined />,
          label: navLabel("Private chat", unread[PRIVATE_KEY]),
        },
      ],
    },
    {
      type: "group",
      label: "Rooms",
      children: rooms.map((room) => ({
        key: roomKey(room),
        icon: <NumberOutlined />,
        label: navLabel(room, unread[roomKey(room)]),
      })),
    },
  ];

  const connectionBadge: Record<
    ConnectionStatus,
    { status: "success" | "processing" | "error"; text: string }
  > = {
    connected: { status: "success", text: "Connected" },
    connecting: { status: "processing", text: "Connecting…" },
    disconnected: { status: "error", text: "Disconnected" },
  };

  // ---------------------------------------------------------------------
  // Call screen
  // ---------------------------------------------------------------------

  const inCall = callStatus !== "idle";
  const isVideoCall = callType === "video";
  const remoteLabel = `User ${remoteUserCodeRef.current || targetUserCode}`;
  const showRemoteVideo = isVideoCall && callStatus === "connected";
  const showSelfView =
    isVideoCall && (callStatus !== "incoming" || answering);
  const isRinging = callStatus === "incoming" && !answering;

  const callEyebrow =
    callStatus === "incoming"
      ? answering
        ? "Connecting…"
        : `Incoming ${callType} call`
      : callStatus === "outgoing"
        ? `Calling · ${callType}`
        : formatDuration(callDuration);

  const roundButton: CSSProperties = {
    width: 64,
    height: 64,
    fontSize: 26,
  };

  const callScreen = inCall && (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        background:
          "radial-gradient(circle at 50% 30%, #123c3a 0%, #0a1514 70%)",
        color: "#fff",
        overflow: "hidden",
      }}
    >
      {/* Remote video fills the whole screen */}
      <video
        ref={remoteVideoRef}
        autoPlay
        playsInline
        muted
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          objectFit: "cover",
          background: "#000",
          visibility: showRemoteVideo ? "visible" : "hidden",
        }}
      />

      {/* Caller details */}
      {!showRemoteVideo && (
        <Flex
          vertical
          align="center"
          justify="center"
          gap={16}
          style={{ position: "absolute", inset: 0, paddingBottom: 120 }}
        >
          <Avatar
            size={isRinging ? 220 : 160}
            icon={<UserOutlined />}
            style={{
              background: PRIMARY,
              fontSize: isRinging ? 110 : 80,
              boxShadow: isRinging
                ? "0 0 0 14px rgba(15,118,110,0.28), 0 0 0 34px rgba(15,118,110,0.12)"
                : "none",
            }}
          />

          <Title
            level={1}
            style={{ color: "#fff", margin: "20px 0 0", fontSize: 44 }}
          >
            {remoteLabel}
          </Title>

          <Text style={{ color: "rgba(255,255,255,0.75)", fontSize: 20 }}>
            {callEyebrow}
          </Text>
        </Flex>
      )}

      {/* Floating name + timer when remote video is on */}
      {showRemoteVideo && (
        <div
          style={{
            position: "absolute",
            top: 24,
            left: 24,
            padding: "8px 16px",
            borderRadius: 999,
            background: "rgba(0,0,0,0.45)",
          }}
        >
          <Text style={{ color: "#fff", fontSize: 16 }}>
            {remoteLabel} · {formatDuration(callDuration)}
          </Text>
        </div>
      )}

      {/* Small self view, mirrored so it behaves like a real mirror */}
      {isVideoCall && (
        <div
          style={{
            position: "absolute",
            top: 24,
            right: 24,
            width: 150,
            aspectRatio: "3 / 4",
            borderRadius: 16,
            overflow: "hidden",
            background: "#1f2a29",
            border: "2px solid rgba(255,255,255,0.35)",
            boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
            display: showSelfView ? "block" : "none",
          }}
        >
          <video
            ref={localVideoRef}
            autoPlay
            muted
            playsInline
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
              transform: "scaleX(-1)",
              visibility: isVideoEnabled ? "visible" : "hidden",
            }}
          />

          {!isVideoEnabled && (
            <Flex
              align="center"
              justify="center"
              style={{ position: "absolute", inset: 0 }}
            >
              <Text style={{ color: "rgba(255,255,255,0.7)" }}>
                Camera off
              </Text>
            </Flex>
          )}
        </div>
      )}

      {/* Controls */}
      <Flex
        justify="center"
        align="center"
        gap={isRinging ? 96 : 24}
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 48,
        }}
      >
        {isRinging && (
          <>
            <Space direction="vertical" align="center" size={8}>
              <Button
                shape="circle"
                danger
                type="primary"
                aria-label="Reject call"
                onClick={() => cleanupCall(true)}
                style={{ width: 84, height: 84, fontSize: 34 }}
                icon={
                  <PhoneOutlined style={{ transform: "rotate(135deg)" }} />
                }
              />
              <Text style={{ color: "#fff" }}>Decline</Text>
            </Space>

            <Space direction="vertical" align="center" size={8}>
              <Button
                shape="circle"
                type="primary"
                aria-label="Accept call"
                onClick={handleAcceptCall}
                style={{
                  width: 84,
                  height: 84,
                  fontSize: 34,
                  background: "#22c55e",
                }}
                icon={isVideoCall ? <VideoCameraOutlined /> : <PhoneOutlined />}
              />
              <Text style={{ color: "#fff" }}>Accept</Text>
            </Space>
          </>
        )}

        {!isRinging && (
          <>
            {callStatus === "connected" && (
              <Tooltip title={isAudioEnabled ? "Mute mic" : "Unmute mic"}>
                <Button
                  shape="circle"
                  aria-label="Toggle microphone"
                  onClick={toggleAudio}
                  style={roundButton}
                  icon={
                    isAudioEnabled ? <AudioOutlined /> : <AudioMutedOutlined />
                  }
                  danger={!isAudioEnabled}
                />
              </Tooltip>
            )}

            {callStatus === "connected" && isVideoCall && (
              <Tooltip
                title={isVideoEnabled ? "Turn camera off" : "Turn camera on"}
              >
                <Button
                  shape="circle"
                  aria-label="Toggle camera"
                  onClick={toggleVideo}
                  style={roundButton}
                  icon={<VideoCameraOutlined />}
                  danger={!isVideoEnabled}
                />
              </Tooltip>
            )}

            <Tooltip title={callStatus === "connected" ? "End call" : "Cancel"}>
              <Button
                shape="circle"
                type="primary"
                danger
                aria-label="End call"
                onClick={() => cleanupCall(true)}
                style={roundButton}
                icon={
                  <PhoneOutlined style={{ transform: "rotate(135deg)" }} />
                }
              />
            </Tooltip>
          </>
        )}
      </Flex>
    </div>
  );

  // ---------------------------------------------------------------------
  // Layout
  // ---------------------------------------------------------------------

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        display: "flex",
        background: token.colorBgLayout,
      }}
    >
      {contextHolder}
      <audio ref={remoteAudioRef} autoPlay playsInline />

      {callScreen}

      {/* Sidebar */}
      <aside
        style={{
          width: SIDEBAR_WIDTH,
          flexShrink: 0,
          display: "flex",
          flexDirection: "column",
          background: token.colorBgContainer,
          borderRight: `1px solid ${token.colorBorderSecondary}`,
        }}
      >
        <Flex align="center" gap={12} style={{ padding: "20px 20px 12px" }}>
          <Avatar
            shape="square"
            size={40}
            icon={<MessageOutlined />}
            style={{ background: PRIMARY }}
          />

          <div>
            <Title level={4} style={{ margin: 0, lineHeight: 1.2 }}>
              Pulse
            </Title>
            <Text type="secondary" style={{ fontSize: 12 }}>
              Socket.IO chat
            </Text>
          </div>
        </Flex>

        <div style={{ padding: "0 20px" }}>
          <Tooltip
            title={status === "connected" ? "Connected to server" : "Reconnect"}
          >
            <Tag
              style={{ cursor: status === "connected" ? "default" : "pointer" }}
              onClick={() => {
                if (status !== "connected") socket.connect();
              }}
            >
              <Badge
                status={connectionBadge[status].status}
                text={connectionBadge[status].text}
              />
            </Tag>
          </Tooltip>
        </div>

        <div style={{ padding: "16px 20px 0" }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            Your code (auto-assigned)
          </Text>

          <Space.Compact style={{ width: "100%", marginTop: 4 }}>
            <Input
              readOnly
              value={userCode || "----"}
              disabled={status !== "connected"}
              style={{
                fontWeight: 600,
                letterSpacing: 6,
                textAlign: "center",
                fontSize: 18,
              }}
            />

            <Tooltip title={copiedId ? "Copied" : "Copy your code"}>
              <Button
                aria-label="Copy your code"
                disabled={status !== "connected" || userCode.length !== 4}
                onClick={copyUserCode}
                icon={copiedId ? <CheckOutlined /> : <CopyOutlined />}
              />
            </Tooltip>
          </Space.Compact>

          <Text type="secondary" style={{ fontSize: 12 }}>
            Share this code so others can reach you
          </Text>
        </div>

        {!isPrivate && (
          <div style={{ padding: "16px 20px 0" }}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              Connect to someone
            </Text>

            <Space.Compact style={{ width: "100%", marginTop: 4 }}>
              <Input
                value={targetUserCode}
                onChange={(event) =>
                  setTargetUserCode(
                    event.target.value.replace(/\D/g, "").slice(0, 4),
                  )
                }
                onPressEnter={connectToUser}
                placeholder="Enter their code"
                aria-label="Recipient user code"
                maxLength={4}
                inputMode="numeric"
              />

              <Button
                type="primary"
                aria-label="Open private chat"
                disabled={!validTarget}
                onClick={connectToUser}
                icon={<SendOutlined />}
              />
            </Space.Compact>

            {targetUserCode.trim() && targetStatus !== "idle" && (
              <div style={{ marginTop: 8 }}>
                <Badge
                  status={
                    targetStatusMeta[targetStatus].color as
                      | "success"
                      | "processing"
                      | "error"
                  }
                  text={targetStatusMeta[targetStatus].text}
                />
              </div>
            )}
          </div>
        )}

        <div style={{ flex: 1, overflowY: "auto", marginTop: 12 }}>
          <Menu
            mode="inline"
            selectedKeys={[active]}
            items={menuItems}
            onClick={({ key }) => selectConversation(key)}
            style={{ borderInlineEnd: "none" }}
          />

          {rooms.length === 0 && (
            <Text
              type="secondary"
              style={{ display: "block", padding: "0 24px", fontSize: 13 }}
            >
              No rooms yet. Create one below.
            </Text>
          )}
        </div>

        <div
          style={{
            padding: "12px 20px",
            borderTop: `1px solid ${token.colorBorderSecondary}`,
          }}
        >
          <Space.Compact style={{ width: "100%" }}>
            <Input
              value={roomDraft}
              onChange={(event) => setRoomDraft(event.target.value)}
              onPressEnter={joinRoom}
              placeholder="Room name"
              aria-label="Room name"
              maxLength={40}
              prefix={<NumberOutlined />}
            />

            <Tooltip title="Join or create room">
              <Button
                aria-label="Join room"
                onClick={joinRoom}
                icon={<PlusOutlined />}
              />
            </Tooltip>
          </Space.Compact>
        </div>

        <Flex
          align="center"
          gap={12}
          style={{
            padding: "12px 20px",
            borderTop: `1px solid ${token.colorBorderSecondary}`,
          }}
        >
          <Avatar style={{ background: PRIMARY, flexShrink: 0 }}>
            {avatarLetter}
          </Avatar>

          <div style={{ minWidth: 0, flex: 1 }}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              Displayed as
            </Text>

            <Input
              variant="borderless"
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              maxLength={24}
              aria-label="Your display name"
              style={{ padding: 0, fontWeight: 600 }}
            />
          </div>
        </Flex>
      </aside>

      {/* Chat */}
      <main
        style={{
          flex: 1,
          minWidth: 0,
          display: "flex",
          flexDirection: "column",
        }}
      >
        <header
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 12,
            padding: "14px 24px",
            background: token.colorBgContainer,
            borderBottom: `1px solid ${token.colorBorderSecondary}`,
          }}
        >
          <Flex align="center" gap={14}>
            <Avatar
              shape="square"
              size={44}
              style={{ background: token.colorPrimaryBg, color: PRIMARY }}
              icon={
                isGlobal ? (
                  <GlobalOutlined />
                ) : isPrivate ? (
                  <LockOutlined />
                ) : (
                  <NumberOutlined />
                )
              }
            />

            <div>
              <Title level={4} style={{ margin: 0 }}>
                {title}
              </Title>
              <Text type="secondary">{subtitle}</Text>
            </div>
          </Flex>

          {isPrivate && (
            <Space wrap>
              <Input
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
                style={{ width: 150 }}
              />

              {targetStatus !== "idle" && (
                <Tag color={targetStatusMeta[targetStatus].color}>
                  {targetStatusMeta[targetStatus].text}
                </Tag>
              )}

              <Button
                icon={<PhoneOutlined />}
                disabled={
                  !validTarget ||
                  targetStatus !== "online" ||
                  status !== "connected" ||
                  inCall
                }
                onClick={() => startCall("audio")}
              >
                Audio call
              </Button>

              <Button
                type="primary"
                icon={<VideoCameraOutlined />}
                disabled={
                  !validTarget ||
                  targetStatus !== "online" ||
                  status !== "connected" ||
                  inCall
                }
                onClick={() => startCall("video")}
              >
                Video call
              </Button>
            </Space>
          )}

          {activeRoom && (
            <Button
              danger
              icon={<LogoutOutlined />}
              onClick={leaveRoom}
              aria-label="Leave room"
            >
              Leave room
            </Button>
          )}
        </header>

        <div
          ref={messagesRef}
          style={{
            flex: 1,
            overflowY: "auto",
            padding: 24,
            display: "flex",
            flexDirection: "column",
            gap: 16,
          }}
        >
          {messages.length === 0 ? (
            <Flex flex={1} align="center" justify="center">
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={emptyDescription}
              />
            </Flex>
          ) : (
            messages.map((message) => {
              const mine = message.author === "you";

              return (
                <Flex
                  key={message.id}
                  gap={12}
                  align="flex-start"
                  style={{
                    flexDirection: mine ? "row-reverse" : "row",
                    alignSelf: mine ? "flex-end" : "flex-start",
                    maxWidth: "72%",
                  }}
                >
                  <Avatar
                    style={{
                      background: mine ? PRIMARY : "#8b9a99",
                      flexShrink: 0,
                    }}
                  >
                    {mine ? avatarLetter : "G"}
                  </Avatar>

                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: mine ? "flex-end" : "flex-start",
                      minWidth: 0,
                    }}
                  >
                    <Space size={8} style={{ marginBottom: 4 }}>
                      <Text strong style={{ fontSize: 13 }}>
                        {mine ? displayName : "Guest"}
                      </Text>

                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {timeFormatter.format(message.time)}
                      </Text>
                    </Space>

                    <div
                      style={{
                        padding: "10px 14px",
                        borderRadius: mine
                          ? "16px 4px 16px 16px"
                          : "4px 16px 16px 16px",
                        background: mine ? PRIMARY : token.colorBgContainer,
                        color: mine ? "#fff" : token.colorText,
                        border: mine
                          ? "none"
                          : `1px solid ${token.colorBorderSecondary}`,
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                      }}
                    >
                      {message.body}
                    </div>
                  </div>
                </Flex>
              );
            })
          )}
        </div>

        <div
          style={{
            padding: "12px 24px 16px",
            background: token.colorBgContainer,
            borderTop: `1px solid ${token.colorBorderSecondary}`,
          }}
        >
          <Flex gap={12} align="flex-end">
            <Input.TextArea
              ref={(node) => {
                composerRef.current = node?.resizableTextArea?.textArea ?? null;
              }}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onComposerKeyDown}
              placeholder={composerPlaceholder}
              aria-label="Message"
              autoSize={{ minRows: 1, maxRows: 5 }}
              disabled={
                status !== "connected" ||
                (isPrivate && !targetUserCode.trim())
              }
            />

            <Button
              type="primary"
              size="large"
              aria-label="Send message"
              icon={<SendOutlined />}
              onClick={sendDraft}
              disabled={
                status !== "connected" ||
                !draft.trim() ||
                (isPrivate && targetStatus !== "online")
              }
            />
          </Flex>

          <Text type="secondary" style={{ fontSize: 12 }}>
            Enter to send. Shift + Enter for a new line.
          </Text>
        </div>
      </main>
    </div>
  );
};

const App = () => (
  <ConfigProvider
    theme={{
      token: {
        colorPrimary: PRIMARY,
        borderRadius: 10,
        fontFamily:
          "'Segoe UI', system-ui, -apple-system, Roboto, 'Helvetica Neue', sans-serif",
      },
    }}
  >
    <Pulse />
  </ConfigProvider>
);

export default App;