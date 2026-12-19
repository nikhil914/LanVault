import { useEffect, useRef, useState } from 'react';
import type { CastSignalPayload } from '../shared/ws-contract.js';
import { createLanPeer, signalFromIce } from './peer.js';
import type { CastQuality } from './quality.js';

export function MobileCastViewer(props: {
  active: boolean;
  windowName?: string;
  send: (payload: CastSignalPayload) => void;
  subscribe: (listener: (payload: CastSignalPayload) => void) => () => void;
  onStop: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const [fit, setFit] = useState<'contain' | 'cover'>('contain');
  const [stats, setStats] = useState('Waiting for stream…');
  const [scale, setScale] = useState(1);

  useEffect(() => {
    if (!props.active) {
      pcRef.current?.close();
      pcRef.current = null;
      return;
    }
    const pc = createLanPeer();
    pcRef.current = pc;
    const pendingIce: RTCIceCandidateInit[] = [];
    // Signals are applied one at a time, in arrival order; ICE candidates wait
    // until the offer has been applied.
    let chain = Promise.resolve();
    const apply = async (payload: CastSignalPayload) => {
      if (payload.kind === 'offer' && payload.sdp) {
        await pc.setRemoteDescription({ type: 'offer', sdp: payload.sdp });
        for (const candidate of pendingIce.splice(0)) {
          await pc.addIceCandidate(candidate);
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        props.send({ kind: 'answer', sdp: answer.sdp });
      }
      if (payload.kind === 'ice' && payload.candidate) {
        if (pc.remoteDescription) {
          await pc.addIceCandidate(payload.candidate);
        } else {
          pendingIce.push(payload.candidate);
        }
      }
    };
    const unsubscribe = props.subscribe((payload) => {
      chain = chain.then(() => apply(payload)).catch(() => setStats('Connection problem. Stop and cast again.'));
    });
    pc.ontrack = (event) => {
      if (videoRef.current) {
        videoRef.current.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      }
    };
    pc.onicecandidate = (event) => {
      if (event.candidate) props.send(signalFromIce(event.candidate));
    };
    const timer = window.setInterval(async () => {
      const report = await pc.getStats();
      let fps = 0;
      let rtt = 0;
      report.forEach((item) => {
        if (item.type === 'inbound-rtp' && item.kind === 'video') fps = item.framesPerSecond ?? fps;
        if (item.type === 'candidate-pair' && item.state === 'succeeded') rtt = Math.round((item.currentRoundTripTime ?? 0) * 1000);
      });
      setStats(`${Math.round(fps)} fps · ${rtt} ms`);
    }, 1000);
    void navigator.wakeLock?.request('screen').catch(() => undefined);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
      pc.close();
    };
  }, [props.active]);

  if (!props.active) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black">
      <video
        ref={videoRef}
        className="h-full w-full"
        style={{ objectFit: fit, transform: `scale(${scale})` }}
        autoPlay
        playsInline
        muted
      />
      <div className="absolute left-3 top-3 rounded bg-black/60 px-2 py-1 text-xs">
        Casting {props.windowName ?? 'window'} · {stats}
      </div>
      <div className="absolute bottom-4 left-0 right-0 flex justify-center gap-2 px-3">
        <button className="rounded bg-white/15 px-3 py-2" onClick={() => setFit(fit === 'contain' ? 'cover' : 'contain')}>
          {fit === 'contain' ? 'Fill' : 'Fit'}
        </button>
        <button className="rounded bg-white/15 px-3 py-2" onClick={() => setScale((value) => Math.min(3, value + 0.25))}>Zoom +</button>
        <button className="rounded bg-white/15 px-3 py-2" onClick={() => setScale((value) => Math.max(1, value - 0.25))}>Zoom -</button>
        <button className="rounded bg-red-600 px-3 py-2" onClick={props.onStop}>Stop</button>
      </div>
    </div>
  );
}

export function sendQuality(send: (payload: CastSignalPayload) => void, quality: CastQuality) {
  send({ kind: 'quality', quality });
}
