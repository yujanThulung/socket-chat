
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';

import { Server, Socket } from 'socket.io';

type CallType = 'audio' | 'video';

@WebSocketGateway({
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private assignedCodes = new Set<string>();
  private nextCode = 1001;

  // Connection events
  handleConnection(client: Socket) {
    console.log('Client connected:', client.id);

    const userCode = this.assignUniqueCode();

    client.data.userCode = userCode;
    client.join(`user:${userCode}`);

    console.log(`Assigned code ${userCode} to ${client.id}`);

    client.emit('user_code_assigned', { userCode });
  }

  handleDisconnect(client: Socket) {
    console.log('Client disconnected:', client.id);

    const userCode = client.data.userCode;

    if (userCode) {
      this.assignedCodes.delete(userCode);
      console.log(`Released code ${userCode}`);
    }
  }

  // Assign a unique 4-digit code
  private assignUniqueCode(): string {
    while (this.nextCode <= 9999) {
      const code = String(this.nextCode++);

      if (!this.assignedCodes.has(code)) {
        this.assignedCodes.add(code);
        return code;
      }
    }

    for (let attempt = 0; attempt < 1000; attempt++) {
      const code = String(
        Math.floor(1000 + Math.random() * 9000),
      );

      if (!this.assignedCodes.has(code)) {
        this.assignedCodes.add(code);
        return code;
      }
    }

    throw new Error('Unable to assign a unique user code');
  }

  // Check whether a user code is valid and online
  private isUserOnline(userCode: string): boolean {
    if (!/^\d{4}$/.test(userCode)) {
      return false;
    }

    const room = this.server.sockets.adapter.rooms.get(
      `user:${userCode}`,
    );

    return Boolean(room && room.size > 0);
  }

  // Check socket
  @SubscribeMessage('check_socket')
  checkSocket(@MessageBody() targetSocketId: string) {
    return {
      online:
        typeof targetSocketId === 'string' &&
        this.server.sockets.sockets.has(targetSocketId),
    };
  }

  // Legacy private messaging by socket ID
  @SubscribeMessage('send_private_message_by_socket')
  handlePrivateMessage(
    @MessageBody()
    data: { targetSocketId: string; message: string },
    @ConnectedSocket() client: Socket,
  ) {
    const delivered = this.server.sockets.sockets.has(
      data.targetSocketId,
    );

    if (delivered) {
      this.server.to(data.targetSocketId).emit(
        'private_message_received',
        {
          senderSocketId: client.id,
          message: data.message,
        },
      );
    }

    return { delivered };
  }

  // Global messaging
  @SubscribeMessage('send_message')
  handleMessage(@MessageBody() message: string) {
    this.server.emit('message_received', { message });
  }

  // Join room
  @SubscribeMessage('join_room')
  handleJoinRoom(
    @MessageBody() room: string,
    @ConnectedSocket() client: Socket,
  ) {
    client.join(room);

    client.emit('joined_room', {
      room,
      message: `You joined ${room}`,
    });
  }

  // Leave room
  @SubscribeMessage('leave_room')
  handleLeaveRoom(
    @MessageBody() room: string,
    @ConnectedSocket() client: Socket,
  ) {
    client.leave(room);

    client.emit('left_room', {
      room,
      message: `You left ${room}`,
    });
  }

  // Room messaging
  @SubscribeMessage('send_room_message')
  handleRoomMessage(
    @MessageBody() data: { room: string; message: string },
  ) {
    this.server.to(data.room).emit('room_message_received', {
      room: data.room,
      message: data.message,
    });
  }

  // Legacy calling by socket ID
  @SubscribeMessage('call_user')
  handleCallUser(
    @MessageBody() data: { targetSocketId: string },
    @ConnectedSocket() client: Socket,
  ) {
    this.server.to(data.targetSocketId).emit('incoming_call', {
      callerSocketId: client.id,
    });
  }

  @SubscribeMessage('accept_call')
  handleAcceptCall(
    @MessageBody() data: { callerSocketId: string },
    @ConnectedSocket() client: Socket,
  ) {
    this.server.to(data.callerSocketId).emit('call_accepted', {
      calleeSocketId: client.id,
    });
  }

  @SubscribeMessage('reject_call')
  handleRejectCall(
    @MessageBody() data: { callerSocketId: string },
    @ConnectedSocket() client: Socket,
  ) {
    this.server.to(data.callerSocketId).emit('call_rejected', {
      receiverSocketId: client.id,
    });
  }

  // WebRTC offer
  @SubscribeMessage('webrtc_offer')
  handleWebRTCOffer(
    @MessageBody()
    data: {
      targetUserCode: string;
      offer: RTCSessionDescriptionInit;
      callType?: CallType;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const callerUserCode = client.data.userCode;

    const delivered = this.isUserOnline(data.targetUserCode);

    if (!delivered) {
      return { delivered: false };
    }

    console.log(
      `WebRTC ${data.callType ?? 'audio'} offer: ${callerUserCode} -> ${data.targetUserCode}`,
    );

    this.server.to(`user:${data.targetUserCode}`).emit('webrtc_offer', {
      callerUserCode,
      offer: data.offer,
      callType: data.callType ?? 'audio',
    });

    return { delivered: true };
  }

  // WebRTC answer
  @SubscribeMessage('webrtc_answer')
  handleWebRTCAnswer(
    @MessageBody()
    data: {
      targetUserCode: string;
      answer: RTCSessionDescriptionInit;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const receiverUserCode = client.data.userCode;

    const delivered = this.isUserOnline(data.targetUserCode);

    if (!delivered) {
      return { delivered: false };
    }

    this.server.to(`user:${data.targetUserCode}`).emit('webrtc_answer', {
      receiverUserCode,
      answer: data.answer,
    });

    return { delivered: true };
  }

  // ICE candidate
  @SubscribeMessage('ice_candidate')
  handleICECandidate(
    @MessageBody()
    data: {
      targetUserCode: string;
      candidate: RTCIceCandidateInit;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const senderUserCode = client.data.userCode;

    const delivered = this.isUserOnline(data.targetUserCode);

    if (!delivered) {
      return { delivered: false };
    }

    this.server.to(`user:${data.targetUserCode}`).emit('ice_candidate', {
      senderUserCode,
      candidate: data.candidate,
    });

    return { delivered: true };
  }

  // Hangup call
  @SubscribeMessage('hangup_call')
  handleHangupCall(
    @MessageBody() data: { targetUserCode: string },
    @ConnectedSocket() client: Socket,
  ) {
    const callerUserCode = client.data.userCode;

    const delivered = this.isUserOnline(data.targetUserCode);

    if (!delivered) {
      return { delivered: false };
    }

    this.server.to(`user:${data.targetUserCode}`).emit('call_hangup', {
      callerUserCode,
    });

    return { delivered: true };
  }

  // Check user code
  @SubscribeMessage('check_user_code')
  handleCheckUserCode(@MessageBody() userCode: string) {
    return {
      online: this.isUserOnline(userCode),
    };
  }

  // Private messaging by user code
  @SubscribeMessage('send_private_message')
  handlePrivateMessageByUserCode(
    @MessageBody()
    data: { targetUserCode: string; message: string },
    @ConnectedSocket() client: Socket,
  ) {
    const senderUserCode = client.data.userCode;

    const delivered = this.isUserOnline(data.targetUserCode);

    if (!delivered) {
      return { delivered: false };
    }

    this.server.to(`user:${data.targetUserCode}`).emit(
      'private_message_received',
      {
        senderUserCode,
        message: data.message,
      },
    );

    return { delivered: true };
  }
}
