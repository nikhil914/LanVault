import type { CastSignalPayload } from '../shared/ws-contract.js';
import { resolutionSize, type CastQuality } from './quality.js';

export function createLanPeer(): RTCPeerConnection {
  return new RTCPeerConnection({ iceServers: [] });
}

export async function captureWindow(sourceId: string, quality: CastQuality): Promise<MediaStream> {
  const size = resolutionSize(quality.resolution);
  const constraints = {
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: sourceId,
        maxWidth: size.width,
        maxHeight: size.height,
        maxFrameRate: quality.fps
      }
    }
  } as unknown as MediaStreamConstraints;
  return navigator.mediaDevices.getUserMedia(constraints);
}

export async function applySenderQuality(pc: RTCPeerConnection, quality: CastQuality): Promise<void> {
  const sender = pc.getSenders().find((item) => item.track?.kind === 'video');
  if (!sender) return;
  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }
  params.encodings[0]!.maxBitrate = quality.maxBitrateKbps * 1000;
  params.encodings[0]!.maxFramerate = quality.fps;
  await sender.setParameters(params);
}

export function signalFromIce(candidate: RTCIceCandidate, deviceId?: string): CastSignalPayload {
  return {
    kind: 'ice',
    deviceId,
    candidate: {
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid,
      sdpMLineIndex: candidate.sdpMLineIndex
    }
  };
}
