// Keep the ESM entry point when loading WebRTC synchronously on first use.
// Requiring werift directly selects its separate CommonJS build.
export { Message, RTCPeerConnection, classes, methods } from 'werift';
