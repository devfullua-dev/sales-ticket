'use client';
import { io, type Socket } from 'socket.io-client';

let socket: Socket | null = null;

/**
 * One Socket.IO connection per tab. `?node=a|b` pins it to a specific api copy (nginx /node-a, /node-b)
 * to demonstrate that events reach clients connected to the other copy.
 */
export function getSocket(): Socket {
  if (socket) return socket;
  const node = new URLSearchParams(window.location.search).get('node') ?? sessionStorage.getItem('tickets.node');
  if (node === 'a' || node === 'b') sessionStorage.setItem('tickets.node', node);
  const path = node === 'a' ? '/node-a/socket.io' : node === 'b' ? '/node-b/socket.io' : '/socket.io';
  const saved = JSON.parse(localStorage.getItem('tickets.auth') ?? 'null') as { token?: string } | null;
  socket = io({ path, transports: ['websocket'], auth: { token: saved?.token }, reconnectionDelayMax: 5000 });
  return socket;
}

export function resetSocket(): void {
  socket?.disconnect();
  socket = null;
}
