// Keep the ESM entry point when loading WebRTC synchronously on first use.
// Requiring werift directly selects its separate CommonJS build.
import { CandidatePair } from 'werift';
import { boundIncomingRequestIds } from './werift-request-ids';

// Before any connection exists: a candidate pair's record of request ids stays bounded (werift-request-ids.ts).
boundIncomingRequestIds(CandidatePair);

export { CandidatePair, Message, RTCPeerConnection, classes, methods } from 'werift';
