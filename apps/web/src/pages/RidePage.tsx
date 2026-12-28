import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import GameCanvas from '../components/GameCanvas.js';
import MediaPanel from '../components/MediaPanel.js';
import RiderColumn from '../components/RiderColumn.js';
import ArrivalCard from '../components/hud/ArrivalCard.js';
import ControlsTray from '../components/hud/ControlsTray.js';
import DestinationMarker, { type DestinationPoint } from '../components/hud/DestinationMarker.js';
import LegToast from '../components/hud/LegToast.js';
import PhoneRemote from '../components/hud/PhoneRemote.js';
import RiderCard from '../components/hud/RiderCard.js';
import RouteStrip from '../components/hud/RouteStrip.js';
import StatusCluster from '../components/hud/StatusCluster.js';
import WorkoutSidebar from '../components/hud/WorkoutSidebar.js';
import { previewRideAudio, useRideAudio } from '../game/audio.js';
import { rawGameProgress } from '../game/director.js';
import { sendWs } from '../lib/ws.js';
import { useAppStore, type AudioMode, type CameraMode } from '../store.js';

/** How long the transient server-error banner stays up before auto-dismiss. */
const ERROR_BANNER_MS = 8000;
const SHORTCUT_TOAST_MS = 2200;

const CAMERA_LABEL: Record<CameraMode, string> = {
  auto: 'Auto',
  chase: 'Chase',
  side: 'Side',
  wide: 'Wide',
};

const AUDIO_LABEL: Record<AudioMode, string> = {
  cues: 'Cues only',
  full: 'Full FX',
  muted: 'Muted',
};

/**
 * Phones (portrait, or landscape with a short viewport) get the remote layout;
 * the Mac/TV never matches either side.
 */
const PHONE_QUERY = '(max-width: 639px), (max-height: 479px)';

function subscribePhone(onChange: () => void): () => void {
  const query = window.matchMedia(PHONE_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

function isPhone(): boolean {
  return window.matchMedia(PHONE_QUERY).matches;
}

/**
 * Full-screen ride page (the nav is hidden by the router while a session
 * runs). Pure store-driven render: no fetches — everything comes from the
 * WS-fed zustand store.
 */
export default function RidePage() {
  useRideAudio();

  const session = useAppStore((s) => s.session);
  const lastError = useAppStore((s) => s.lastError);
  const spaceGame = useAppStore((s) => s.spaceGame);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const [mediaOpen, setMediaOpen] = useState(false);
  const phone = useSyncExternalStore(subscribePhone, isPhone);
  const [errorDismissed, setErrorDismissed] = useState(false);
  const [shortcutToast, setShortcutToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);
  // Destination screen point, written by the renderer hook every frame and
  // read by DestinationMarker's own RAF loop (never React state).
  const destinationPoint = useRef<DestinationPoint | null>(null);
  const lastProgress = useRef(-1);

  const flashToast = useCallback((text: string) => {
    setShortcutToast(text);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setShortcutToast(null), SHORTCUT_TOAST_MS);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    };
  }, []);

  // Cockpit keyboard shortcuts (TV wireless keyboard / Mac Mini).
  useEffect(() => {
    if (session === null || phone) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target !== null &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }

      const lead =
        session.destination !== null
          ? (session.riders.find((r) => r.riderId === session.destination?.leadRiderId) ?? session.riders[0])
          : session.riders[0];

      if (event.key === 'v' || event.key === 'V') {
        useAppStore.getState().cycleCameraMode();
        const mode = useAppStore.getState().cameraMode;
        flashToast(`Camera · ${CAMERA_LABEL[mode]}`);
        return;
      }

      if (event.key === 'm' || event.key === 'M') {
        const cur = useAppStore.getState().audioMode;
        const order: AudioMode[] = ['cues', 'full', 'muted'];
        const next = order[(order.indexOf(cur) + 1) % order.length] ?? 'cues';
        useAppStore.getState().setAudioMode(next);
        previewRideAudio(next, useAppStore.getState().audioVolume);
        flashToast(`Audio · ${AUDIO_LABEL[next]}`);
        return;
      }

      if (wsStatus !== 'open' || lead === undefined) return;

      if (event.code === 'Space' && target?.tagName !== 'BUTTON') {
        event.preventDefault();
        if (lead.state === 'paused') {
          sendWs({ type: 'resume', riderId: lead.riderId });
          flashToast(`${lead.name} · Resumed`);
        } else if (lead.state === 'riding') {
          sendWs({ type: 'pause', riderId: lead.riderId });
          flashToast(`${lead.name} · Paused`);
        }
        return;
      }

      if (event.key === '[' || event.key === ']') {
        const delta = event.key === ']' ? 1 : -1;
        sendWs({ type: 'setBias', riderId: lead.riderId, deltaPct: delta });
        const nextBias = Math.max(-15, Math.min(15, lead.biasPct + delta));
        flashToast(`${lead.name} bias · ${nextBias > 0 ? '+' : ''}${nextBias}%`);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [session, phone, wsStatus, flashToast]);

  // Re-arm the auto-dismiss timer for every new server error frame.
  useEffect(() => {
    if (lastError === null) return;
    setErrorDismissed(false);
    const id = window.setTimeout(() => setErrorDismissed(true), ERROR_BANNER_MS);
    return () => window.clearTimeout(id);
  }, [lastError]);

  const onDestinationScreen = useCallback((point: DestinationPoint) => {
    destinationPoint.current = point;
  }, []);

  if (session === null) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-void text-3xl text-dim">
        No active session.
      </div>
    );
  }

  const rawProgress = rawGameProgress(session);
  if (rawProgress !== null) lastProgress.current = Math.max(lastProgress.current, rawProgress);
  const progress = lastProgress.current < 0 ? 0.5 : Math.min(1, Math.max(0, lastProgress.current));
  const riderCount = session.riders.length;

  if (phone) {
    return (
      <div className="fixed inset-0 overflow-hidden bg-void text-ink">
        <PhoneRemote session={session} />
        {lastError !== null && !errorDismissed && (
          <ErrorBanner message={lastError} onDismiss={() => setErrorDismissed(true)} />
        )}
      </div>
    );
  }
  if (!spaceGame) {
    return (
      <div className="relative flex h-screen w-screen flex-col bg-void pt-[clamp(76px,6.25vw,200px)] text-ink">
        {lastError !== null && !errorDismissed && (
          <ErrorBanner message={lastError} onDismiss={() => setErrorDismissed(true)} />
        )}
        <div
          className="grid min-h-0 flex-1 gap-px bg-line"
          style={{ gridTemplateColumns: `repeat(${Math.max(1, riderCount)}, minmax(0, 1fr))` }}
        >
          {session.riders.map((rider, index) => (
            <RiderColumn key={rider.riderId} rider={rider} riderIndex={index} />
          ))}
        </div>
        <StatusCluster />
        <ControlsTray session={session} onOpenMedia={() => setMediaOpen(true)} />
        <MediaPanel open={mediaOpen} onClose={() => setMediaOpen(false)} />
      </div>
    );
  }

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-void text-ink">
      {lastError !== null && !errorDismissed && (
        <ErrorBanner message={lastError} onDismiss={() => setErrorDismissed(true)} />
      )}

      <GameCanvas onDestinationScreen={onDestinationScreen} />

      {/* HUD contrast floor: top and bottom scrims behind the DOM HUD. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 z-[1] h-[18vh] bg-gradient-to-b from-void/80 to-transparent"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 z-[1] h-[30vh] bg-gradient-to-t from-void/80 to-transparent"
      />

      <RouteStrip />
      <DestinationMarker point={destinationPoint} destination={session.destination} pct={progress} />
      {/* After the marker: the sidebar owns the left band, so its panel paints
          over the destination ring wherever the two meet. */}
      <WorkoutSidebar />
      <LegToast />
      <ArrivalCard />

      {shortcutToast !== null && (
        <div
          role="status"
          className="animate-toast-in pointer-events-none absolute left-1/2 top-[13%] z-40 -translate-x-1/2 rounded-full border border-line bg-void/85 px-5 py-1.5 font-display text-sm font-semibold uppercase tracking-[0.1em] text-ink backdrop-blur-md"
        >
          {shortcutToast}
        </div>
      )}

      {riderCount <= 2 && (
        <div data-rider-card-band className="pointer-events-none absolute bottom-[clamp(28px,2.08vw,72px)] left-[clamp(14px,2.08vw,72px)] z-20 w-[clamp(320px,27.08vw,880px)]">
          <RiderCard rider={session.riders[0]!} riderIndex={0} />
        </div>
      )}
      {riderCount === 2 && (
        <div data-rider-card-band className="pointer-events-none absolute bottom-[clamp(28px,2.08vw,72px)] right-[clamp(14px,2.08vw,72px)] z-20 w-[clamp(320px,27.08vw,880px)]">
          <RiderCard rider={session.riders[1]!} riderIndex={1} />
        </div>
      )}
      {riderCount >= 3 && (
        <div
          data-rider-card-band
          className="pointer-events-none absolute inset-x-[clamp(12px,1.35vw,48px)] bottom-[clamp(44px,4.4vw,150px)] z-20 grid gap-[clamp(8px,1.04vw,32px)]"
          style={{ gridTemplateColumns: `repeat(${riderCount}, minmax(0, 1fr))` }}
        >
          {session.riders.map((rider, index) => (
            <RiderCard key={rider.riderId} rider={rider} riderIndex={index} />
          ))}
        </div>
      )}

      <StatusCluster />
      <ControlsTray session={session} onOpenMedia={() => setMediaOpen(true)} />
      <MediaPanel open={mediaOpen} onClose={() => setMediaOpen(false)} />
    </div>
  );
}

function ErrorBanner({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  return (
    <div className="absolute inset-x-0 top-0 z-40 flex items-center justify-between gap-4 bg-danger px-6 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] text-lg font-semibold text-void sm:text-2xl">
      <span className="min-w-0 truncate">{message}</span>
      <button
        type="button"
        onClick={onDismiss}
        className="shrink-0 rounded-[8px] border border-void/40 px-4 py-1 text-xl font-bold text-void hover:bg-void/10 pointer-coarse:min-h-11"
      >
        Dismiss
      </button>
    </div>
  );
}
