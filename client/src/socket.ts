import { io } from "socket.io-client";

export const socket = io('https://server-ten-smoky-36.vercel.app/',{
    autoConnect:false,
})