import { useEffect, useState } from 'react';
import { BrowserRouter, Link, NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';

import BluetoothBanner from './components/BluetoothBanner.js';
import { listProfiles } from './lib/api.js';
import { connectWs } from './lib/ws.js';
import DevicesPage from './pages/DevicesPage.js';
import { HistoryPage } from './pages/HistoryPage.js';
import ProfilesPage from './pages/ProfilesPage.js';
import { RideDetailPage } from './pages/RideDetailPage.js';
import RidePage from './pages/RidePage.js';
import SessionBuilderPage from './pages/SessionBuilderPage.js';
import TrainingPage from './pages/TrainingPage.js';
import WelcomePage from './pages/WelcomePage.js';
import VoyagePage from './pages/VoyagePage.js';
import { useAppStore, type AppState } from './store.js';

const WS_DOT_CLASS: Record<AppState['wsStatus'], string> = {
  open: 'bg-on shadow-[0_0_8px_rgb(94_230_168/0.7)]',
  connecting: 'bg-over animate-pulse',
  closed: 'bg-danger',
};

const NAV_LINKS: { to: string; label: string; end?: boolean }[] = [
  { to: '/session/new', label: 'Ride' },
  { to: '/voyage', label: 'Voyage' },
  { to: '/history', label: 'History' },
  { to: '/training', label: 'Training' },
  { to: '/profiles', label: 'Profiles' },
  { to: '/devices', label: 'Devices' },
];

function BrandMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="h-6 w-6 shrink-0" fill="none">
      <defs>
        <linearGradient id="oc-orbit" x1="0" y1="0" x2="24" y2="24" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#5ee6a8" />
          <stop offset="55%" stopColor="#7fb2ff" />
          <stop offset="100%" stopColor="#ffb35c" />
        </linearGradient>
      </defs>
      <g transform="rotate(-24 12 12)">
        <path d="M1.6 12a10.4 3.5 0 0 1 20.8 0" stroke="url(#oc-orbit)" strokeWidth="1.5" opacity="0.65" />
        <circle cx="12" cy="12" r="5.2" fill="#eef2f9" />
        <path d="M1.6 12a10.4 3.5 0 0 0 20.8 0" stroke="url(#oc-orbit)" strokeWidth="1.9" />
      </g>
    </svg>
  );
}

function NavBar() {
  const wsStatus = useAppStore((s) => s.wsStatus);
  const session = useAppStore((s) => s.session);
  const deviceStatus = useAppStore((s) => s.deviceStatus);
  const location = useLocation();

  // Full-screen cockpit while a session runs on '/'.
  if (location.pathname === '/' && session !== null) return null;

  const connectedCount = Object.values(deviceStatus).filter(
    (s) => s === 'connected' || s === 'controlAcquired',
  ).length;

  const linkClass = ({ isActive }: { isActive: boolean }): string =>
    `relative rounded-[8px] px-3 py-1.5 font-display text-base font-medium uppercase tracking-[0.08em] transition-colors ${
      isActive
        ? 'bg-on/12 text-on shadow-[inset_0_0_0_1px_rgb(94_230_168/0.35)]'
        : 'text-dim hover:bg-ink/[0.05] hover:text-ink'
    }`;

  return (
    <header className="sticky top-0 z-30 border-b border-line bg-void/85 backdrop-blur-xl">
      <nav className="mx-auto flex min-h-16 max-w-7xl flex-wrap items-center gap-x-2 gap-y-2 px-6 py-2">
        <Link to={session !== null ? '/' : '/session/new'} className="mr-4 flex items-center gap-2.5">
          <BrandMark />
          <span className="font-display text-2xl font-bold uppercase tracking-[0.08em] text-ink">openCycle</span>
        </Link>

        <div className="flex flex-wrap items-center gap-1">
          {NAV_LINKS.map((link) => (
            <NavLink key={link.to} to={link.to} end={link.end} className={linkClass}>
              {link.label}
            </NavLink>
          ))}
        </div>

        <div className="ml-auto flex items-center gap-3">
          {session !== null && (
            <Link
              to="/"
              className="flex items-center gap-2 rounded-full border border-on/45 bg-on/15 px-3.5 py-1 font-display text-sm font-semibold uppercase tracking-[0.08em] text-on hover:bg-on/25"
            >
              <span aria-hidden="true" className="h-2 w-2 animate-pulse rounded-full bg-on" />
              Return to ride
            </Link>
          )}
          <Link
            to="/devices"
            className="hidden items-center gap-1.5 rounded-full border border-line bg-deep/80 px-3 py-1 font-display text-xs uppercase tracking-[0.08em] text-dim hover:border-ink/25 hover:text-ink sm:flex"
            title="Live connected Bluetooth devices"
          >
            <span
              aria-hidden="true"
              className={`h-2 w-2 rounded-full ${connectedCount > 0 ? 'bg-on' : 'bg-dim/50'}`}
            />
            <span className="tabular-nums">{connectedCount}</span> {connectedCount === 1 ? 'device' : 'devices'}
          </Link>
          <span
            className="flex items-center gap-2 rounded-full border border-line bg-deep/80 px-3 py-1"
            title={`Server link: ${wsStatus}`}
          >
            <span aria-hidden="true" className={`h-2.5 w-2.5 rounded-full ${WS_DOT_CLASS[wsStatus]}`} />
            <span className="font-display text-xs uppercase tracking-[0.08em] text-dim">
              {wsStatus === 'open' ? 'Live' : wsStatus}
            </span>
          </span>
        </div>
      </nav>
    </header>
  );
}

function HomeRoute() {
  const session = useAppStore((s) => s.session);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const hydrated = useAppStore((s) => s.hydrated);
  const [profileState, setProfileState] = useState<'loading' | 'empty' | 'ready'>('loading');

  useEffect(() => {
    if (session !== null || wsStatus !== 'open' || !hydrated) return;
    let cancelled = false;
    setProfileState('loading');
    void listProfiles()
      .then((profiles) => {
        if (!cancelled) setProfileState(profiles.length === 0 ? 'empty' : 'ready');
      })
      .catch(() => {
        if (!cancelled) setProfileState('ready');
      });
    return () => {
      cancelled = true;
    };
  }, [hydrated, session, wsStatus]);

  if (session !== null) return <RidePage />;

  // The server always replays sessionState on connect. Wait for it before
  // deciding whether the rider belongs in onboarding or the session builder.
  if (wsStatus !== 'open' || !hydrated || profileState === 'loading') {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-void">
        <div className="flex flex-col items-center gap-5 text-ink">
          <div className="h-12 w-12 animate-spin rounded-full border-4 border-line border-t-on" />
          <p className="font-display text-3xl font-semibold uppercase tracking-[0.06em]">
            {wsStatus === 'open' && hydrated ? 'Loading…' : 'Reconnecting…'}
          </p>
          {wsStatus !== 'open' && (
            <p className="text-xl text-dim">Your session stays on screen once the server is back.</p>
          )}
        </div>
      </div>
    );
  }

  return <Navigate to={profileState === 'empty' ? '/welcome' : '/session/new'} replace />;
}

export default function App() {
  useEffect(() => {
    connectWs();
  }, []);

  return (
    <BrowserRouter>
      <div className="flex min-h-full flex-col bg-void text-ink">
        <NavBar />
        <BluetoothBanner />
        <main className="min-h-0 flex-1">
          <Routes>
            <Route path="/" element={<HomeRoute />} />
            <Route path="/welcome" element={<WelcomePage />} />
            <Route path="/session/new" element={<SessionBuilderPage />} />
            <Route path="/voyage" element={<VoyagePage />} />
            <Route path="/profiles" element={<ProfilesPage />} />
            <Route path="/devices" element={<DevicesPage />} />
            <Route path="/history" element={<HistoryPage />} />
            <Route path="/history/:rideId" element={<RideDetailPage />} />
            <Route path="/training" element={<TrainingPage />} />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  );
}
