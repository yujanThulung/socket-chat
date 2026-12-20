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

@WebSocketGateway({
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  // Connection events
  handleConnection(client: Socket) {
    console.log('Client connected:', client.id);
  }

  handleDisconnect(client: Socket) {
    console.log('Client disconnected:', client.id);
  }

  // Check whether a pasted Socket ID belongs to a connected client
  @SubscribeMessage('check_socket')
  checkSocket(@MessageBody() targetSocketId: string) {
    return {
      online:
        typeof targetSocketId === 'string' &&
        this.server.sockets.sockets.has(targetSocketId),
    };
  }

  // 1. Individual messaging (one specific client) - Legacy support
  @SubscribeMessage('send_private_message_by_socket')
  handlePrivateMessage(
    @MessageBody() data: { targetSocketId: string; message: string },
    @ConnectedSocket() client: Socket,
  ) {
    console.log(
      `Private message from ${client.id} to ${data.targetSocketId}:`,
      data.message,
    );
    const delivered = this.server.sockets.sockets.has(data.targetSocketId);

    this.server.to(data.targetSocketId).emit('private_message_received', {
      senderSocketId: client.id,
      message: data.message,
    });

    return { delivered };
  }

  // 2. Global messaging (all connected clients)
  @SubscribeMessage('send_message')
  handleMessage(@MessageBody() message: string) {
    console.log('Global message:', message);

    this.server.emit('message_received', {
      message,
    });
  }

  // 3. Join a room
  @SubscribeMessage('join_room')
  handleJoinRoom(
    @MessageBody() room: string,
    @ConnectedSocket() client: Socket,
  ) {
    client.join(room);

    console.log(`${client.id} joined room: ${room}`);

    client.emit('joined_room', {
      room,
      message: `You joined ${room}`,
    });
  }

  // 4. Leave a room
  @SubscribeMessage('leave_room')
  handleLeaveRoom(
    @MessageBody() room: string,
    @ConnectedSocket() client: Socket,
  ) {
    client.leave(room);

    console.log(`${client.id} left room: ${room}`);

    client.emit('left_room', {
      room,
      message: `You left ${room}`,
    });
  }

  // 5. Room messaging (all members of a specific room)
  @SubscribeMessage('send_room_message')
  handleRoomMessage(@MessageBody() data: { room: string; message: string }) {
    console.log('Room message:', data);

    this.server.to(data.room).emit('room_message_received', {
      room: data.room,
      message: data.message,
    });
  }

  //Call 
  @SubscribeMessage('call_user')
  handleCallUser(
    @MessageBody() data: { targetSocketId: string; },
    @ConnectedSocket() client: Socket,
  ) {
    this.server.to(data.targetSocketId).emit('incoming_call', {
      callerSocketId: client.id,
    })
  }

  @SubscribeMessage('accept_call')
  handleAcceptCall(
    @MessageBody() data: { callerSocketId: string },
    @ConnectedSocket() client: Socket,
  ) {
    this.server.to(data.callerSocketId).emit('call_accepted', {
      calleeSocketId: client.id,
    })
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


  @SubscribeMessage('webrtc_offer')
  handleWebRTCOffer(
    @MessageBody()
    data: {
      targetUserCode: string;
      offer: RTCSessionDescriptionInit;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const callerUserCode = client.data.userCode || 'unknown';
    console.log(`WebRTC offer from ${callerUserCode} to ${data.targetUserCode}`);
    
    this.server.to(`user:${data.targetUserCode}`).emit('webrtc_offer', {
      callerUserCode: callerUserCode,
      offer: data.offer,
    });
  }

  @SubscribeMessage('webrtc_answer')
  handleWebRTCAnswer(
    @MessageBody()
    data: {
      targetUserCode: string;
      answer: RTCSessionDescriptionInit;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const receiverUserCode = client.data.userCode || 'unknown';
    console.log(`WebRTC answer from ${receiverUserCode} to ${data.targetUserCode}`);

    this.server.to(`user:${data.targetUserCode}`).emit('webrtc_answer', {
      receiverUserCode: receiverUserCode,
      answer: data.answer,
    });

    return { delivered: true };
  }

  @SubscribeMessage('ice_candidate')
  handleICECandidate(
    @MessageBody()
    data: {
      targetUserCode: string;
      candidate: RTCIceCandidateInit;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const senderUserCode = client.data.userCode || 'unknown';
    
    this.server.to(`user:${data.targetUserCode}`).emit('ice_candidate', {
      senderUserCode: senderUserCode,
      candidate: data.candidate,
    });
  }

  @SubscribeMessage('hangup_call')
  handleHangupCall(
    @MessageBody() data: { targetUserCode: string },
    @ConnectedSocket() client: Socket,
  ) {
    const callerUserCode = client.data.userCode || 'unknown';
    
    this.server.to(`user:${data.targetUserCode}`).emit('call_hangup', {
      callerUserCode: callerUserCode,
    });
  }

  @SubscribeMessage('register_user')
  handleRegisterUser(
    @MessageBody() userCode: string,
    @ConnectedSocket() client: Socket,
  ) {
    if (!/^\d{4}$/.test(userCode)) {
      return { success: false, message: 'User code must be 4 digits' };
    }

    client.data.userCode = userCode;
    client.join(`user:${userCode}`);

    console.log(`${userCode} registered with socket ${client.id}`);

    return { success: true, userCode };
  }

  @SubscribeMessage('check_user_code')
  handleCheckUserCode(@MessageBody() userCode: string) {
    if (!/^\d{4}$/.test(userCode)) {
      return { online: false };
    }

    // Check if any socket is in the user room
    const room = this.server.sockets.adapter.rooms.get(`user:${userCode}`);
    return { online: Boolean(room && room.size > 0) };
  }

  @SubscribeMessage('send_private_message')
  handlePrivateMessageByUserCode(
    @MessageBody() data: { targetUserCode: string; message: string },
    @ConnectedSocket() client: Socket,
  ) {
    console.log(
      `Private message from ${client.id} to user ${data.targetUserCode}:`,
      data.message,
    );

    this.server.to(`user:${data.targetUserCode}`).emit('private_message_received', {
      message: data.message,
    });

    return { delivered: true };
  }
}
