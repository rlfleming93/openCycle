import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { hashSeed, mulberry32, nameFromSeed, voyageSeed, type RiderProfile } from '@opencycle/shared';

import {
  getVoyage,
  listDiscoveries,
  listPlanAssignments,
  listProfiles,
  type Discovery,
  type PlanAssignment,
  type Voyage,
} from '../lib/api.js';

const CELL_W = 196;
const ROW_H = 148;
const PAD_X = 28;
const PAD_Y = 82;
const NAME_CHARS = 20;
const DETAIL_CHARS = 24;

type AnchorKind = 'blackHole' | 'supergiant' | 'binary';

/** Matches apps/web/src/game/world/anchor.ts exactly so the map matches 3D space. */
function anchorKindFor(seed: string): AnchorKind {
  const roll = hashSeed(`${seed}:anchor`) % 100;
  return roll < 45 ? 'blackHole' : roll < 75 ? 'supergiant' : 'binary';
}

const ANCHOR_META: Record<AnchorKind, { label: string; desc: string }> = {
  blackHole: { label: 'Schwarzschild Black Hole', desc: 'Relativistic accretion disk & gravitational lens' },
  supergiant: { label: 'Blue Supergiant', desc: 'High-luminosity O-class coronal anchor' },
  binary: { label: 'Binary Star System', desc: 'Gravitationally bound twin stars' },
};

const PALETTES = [
  ['#5b8cff', '#c07dff'],
  ['#4fd1c5', '#ffb35c'],
  ['#a78bfa', '#ff8fa3'],
  ['#9fb4c7', '#f5c542'],
] as const;

function paletteFor(seed: string): readonly [string, string] {
  return PALETTES[Math.floor(mulberry32(hashSeed(`${seed}:palette`))() * PALETTES.length)] ?? PALETTES[0];
}

function tabClass(active: boolean): string {
  return active
    ? 'rounded-full bg-on/15 px-4 py-1.5 font-display text-sm uppercase tracking-[0.06em] text-on shadow-[inset_0_0_0_1px_rgb(94_230_168/0.35)]'
    : 'rounded-full px-4 py-1.5 font-display text-sm uppercase tracking-[0.06em] text-dim hover:bg-ink/5 hover:text-ink';
}

function todayString(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

interface MapNode {
  key: string;
  voyageIndex: number;
  seed: string;
  name: string;
  anchor: AnchorKind;
  dateLine: string;
  workoutLine: string | null;
  kind: 'arrived' | 'next' | 'planned';
  surveysTotal: number | null;
  surveysClean: number | null;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Custom SVG celestial glyph matching the system's seeded anchor class. */
function SystemGlyph({
  anchor,
  palette,
  kind,
  selected,
}: {
  anchor: AnchorKind;
  palette: readonly [string, string];
  kind: MapNode['kind'];
  selected: boolean;
}) {
  const op = kind === 'planned' ? 0.55 : 1;
  return (
    <g opacity={op}>
      {/* Selection / next-target halo */}
      {(selected || kind === 'next') && (
        <circle
          r={selected ? 25 : 22}
          fill="none"
          stroke={selected ? '#eef2f9' : '#5ee6a8'}
          strokeWidth={selected ? 1.5 : 2}
          strokeDasharray={kind === 'next' && !selected ? '5 4' : undefined}
          className={kind === 'next' ? 'animate-pulse' : undefined}
          opacity={0.85}
        />
      )}

      {/* Subtle ambient glow */}
      <circle r={20} fill={palette[0]} opacity={0.1} />

      {anchor === 'blackHole' ? (
        <>
          <ellipse
            rx={18}
            ry={5.5}
            transform="rotate(-18)"
            fill="none"
            stroke={palette[1]}
            strokeWidth={2.2}
            opacity={0.85}
          />
          <circle r={8.5} fill="#04060b" stroke={palette[0]} strokeWidth={1.6} />
          <ellipse
            rx={14}
            ry={4}
            transform="rotate(-18)"
            fill="none"
            stroke="#eef2f9"
            strokeWidth={0.9}
            opacity={0.7}
          />
        </>
      ) : anchor === 'supergiant' ? (
        <>
          <line x1={-17} y1={0} x2={17} y2={0} stroke={palette[0]} strokeWidth={1.2} opacity={0.65} />
          <line x1={0} y1={-17} x2={0} y2={17} stroke={palette[0]} strokeWidth={1.2} opacity={0.65} />
          <circle r={11} fill={palette[0]} opacity={0.28} />
          <circle r={7} fill={palette[0]} />
          <circle r={3.5} fill="#ffffff" opacity={0.92} />
        </>
      ) : (
        <>
          <circle r={13} fill="none" stroke={palette[0]} strokeWidth={1} strokeDasharray="3 3" opacity={0.55} />
          <circle cx={-6.5} cy={-3} r={5.5} fill={palette[0]} />
          <circle cx={-6.5} cy={-3} r={2.2} fill="#ffffff" opacity={0.9} />
          <circle cx={7} cy={4} r={3.8} fill={palette[1]} />
          <circle cx={7} cy={4} r={1.6} fill="#ffffff" opacity={0.85} />
        </>
      )}
    </g>
  );
}

/**
 * Galactic Star Chart: systems arrived in, next destination, planned legs ahead,
 * clickable system dossier inspection, and the co-op expedition log.
 */
export default function VoyagePage() {
  const [profiles, setProfiles] = useState<RiderProfile[]>([]);
  const [riderId, setRiderId] = useState<string | null>(null);
  const [voyage, setVoyage] = useState<Voyage | null>(null);
  const [assignments, setAssignments] = useState<PlanAssignment[]>([]);
  const [discoveries, setDiscoveries] = useState<Discovery[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [mapWidth, setMapWidth] = useState(1104);
  const mapContainerRef = useRef<HTMLDivElement>(null);

  const loadVoyage = useCallback(async (id: string, cancelled: { current: boolean }) => {
    setLoading(true);
    setError(null);
    try {
      const [nextVoyage, planAssignments] = await Promise.all([getVoyage(id), listPlanAssignments(id)]);
      if (cancelled.current) return;
      setVoyage(nextVoyage);
      setAssignments(planAssignments);
      setSelectedKey(nextVoyage.systems[nextVoyage.systems.length - 1]?.id ?? 'next');
    } catch (err) {
      if (!cancelled.current) setError(err instanceof Error ? err.message : 'Failed to load this voyage.');
    } finally {
      if (!cancelled.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void listProfiles()
      .then((list) => {
        setProfiles(list);
        setRiderId((prev) => (prev !== null && list.some((p) => p.id === prev) ? prev : (list[0]?.id ?? null)));
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load profiles.'));
    void listDiscoveries(50)
      .then(setDiscoveries)
      .catch(() => setDiscoveries([]));
  }, []);

  useEffect(() => {
    if (riderId === null) return;
    const cancelled = { current: false };
    void loadVoyage(riderId, cancelled);
    return () => {
      cancelled.current = true;
    };
  }, [riderId, loadVoyage, attempt]);

  const systems = voyage?.systems ?? [];
  const surveysTotal = systems.reduce((sum, system) => sum + (system.surveysTotal ?? 0), 0);
  const surveysClean = systems.reduce((sum, system) => sum + (system.surveysClean ?? 0), 0);
  const surveyRate = surveysTotal > 0 ? Math.round((surveysClean / surveysTotal) * 100) : null;

  const today = todayString();
  const upcoming = assignments
    .flatMap((assignment) => assignment.calendar)
    .filter((entry) => entry.date >= today)
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 3);

  const nodes: MapNode[] = useMemo(
    () => [
      ...systems.map((system) => ({
        key: system.id,
        voyageIndex: system.voyageIndex,
        seed: system.seed,
        name: system.name,
        anchor: anchorKindFor(system.seed),
        dateLine: new Date(system.arrivedAt).toLocaleDateString(undefined, { dateStyle: 'medium' }),
        workoutLine: system.workoutName,
        kind: 'arrived' as const,
        surveysTotal: system.surveysTotal,
        surveysClean: system.surveysClean,
      })),
      ...(voyage === null
        ? []
        : [
            {
              key: 'next',
              voyageIndex: voyage.next.voyageIndex,
              seed: voyage.next.seed,
              name: voyage.next.name,
              anchor: anchorKindFor(voyage.next.seed),
              dateLine: 'Next destination',
              workoutLine: null,
              kind: 'next' as const,
              surveysTotal: null,
              surveysClean: null,
            },
          ]),
      ...(voyage === null
        ? []
        : upcoming.map((entry, index) => {
            const plannedIndex = voyage.next.voyageIndex + index + 1;
            const seed = voyageSeed(riderId ?? '', plannedIndex);
            return {
              key: `planned-${entry.date}`,
              voyageIndex: plannedIndex,
              seed,
              name: nameFromSeed(seed),
              anchor: anchorKindFor(seed),
              dateLine: `${new Date(`${entry.date}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short' })} · ${entry.workoutName}`,
              workoutLine: null,
              kind: 'planned' as const,
              surveysTotal: null,
              surveysClean: null,
            };
          })),
    ],
    [systems, voyage, upcoming, riderId],
  );

  const perRow = Math.max(1, Math.floor((mapWidth - PAD_X * 2) / CELL_W));
  const rows = Math.max(1, Math.ceil(nodes.length / perRow));
  const mapHeight = Math.max(240, PAD_Y * 2 + (rows - 1) * ROW_H);

  const positionOf = useCallback(
    (index: number): { x: number; y: number } => {
      const row = Math.floor(index / perRow);
      const rawCol = index % perRow;
      const col = row % 2 === 0 ? rawCol : perRow - 1 - rawCol;
      const jitter = mulberry32(hashSeed(`${nodes[index]?.seed ?? index}:pos`))() - 0.5;
      return {
        x: PAD_X + col * CELL_W + CELL_W / 2,
        y: PAD_Y + row * ROW_H + jitter * 14,
      };
    },
    [nodes, perRow],
  );

  // Seeded faint starfield background inside the chart SVG.
  const bgStars = useMemo(() => {
    const rng = mulberry32(hashSeed(`chart-stars:${riderId ?? 'none'}`));
    const count = Math.min(220, Math.max(90, Math.round((mapWidth * mapHeight) / 2800)));
    return Array.from({ length: count }, (_, i) => ({
      id: i,
      x: rng() * mapWidth,
      y: rng() * mapHeight,
      r: 0.45 + rng() * 1.1,
      opacity: 0.14 + rng() * 0.45,
      color: i % 7 === 0 ? '#7fb2ff' : i % 11 === 0 ? '#ffb35c' : '#eef2f9',
    }));
  }, [riderId, mapWidth, mapHeight]);

  useEffect(() => {
    const el = mapContainerRef.current;
    if (el === null) return;
    const measure = () => {
      const width = Math.round(el.getBoundingClientRect().width);
      if (width > 0) setMapWidth(width);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [nodes.length]);

  const selectedNode = nodes.find((n) => n.key === selectedKey) ?? null;

  return (
    <div className="mx-auto max-w-6xl animate-page-in px-6 py-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-4xl font-bold uppercase tracking-[0.06em] text-ink">Star Chart</h1>
          <p className="mt-1 text-sm text-dim">
            Every completed workout charts a new celestial system along your expedition route.
          </p>
        </div>
        {profiles.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {profiles.map((profile) => (
              <button
                key={profile.id}
                type="button"
                className={tabClass(riderId === profile.id)}
                onClick={() => setRiderId(profile.id)}
              >
                {profile.name}
              </button>
            ))}
          </div>
        )}
      </div>

      {profiles.length === 0 ? (
        <p className="oc-card mt-6 rounded-[14px] p-8 text-center text-dim">Create a profile to start a voyage.</p>
      ) : error !== null ? (
        <div className="mt-6 rounded-[14px] border border-danger/40 bg-danger/10 p-4 text-danger">
          <p>{error}</p>
          <button type="button" onClick={() => setAttempt((n) => n + 1)} className="mt-3 underline hover:text-ink">
            Retry
          </button>
        </div>
      ) : (
        <>
          {/* Expedition KPI Strip */}
          <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="oc-card rounded-[14px] px-5 py-4">
              <p className="text-xs uppercase tracking-wider text-dim">Systems Charted</p>
              <p className="mt-1 font-display text-3xl font-bold text-ink tabular-nums">{systems.length}</p>
            </div>
            <div className="oc-card rounded-[14px] px-5 py-4">
              <p className="text-xs uppercase tracking-wider text-dim">Clean Surveys</p>
              <p className="mt-1 font-display text-3xl font-bold text-ink tabular-nums">
                <span className="text-on">{surveysClean}</span>
                <span className="text-dim">/{surveysTotal}</span>
                {surveyRate !== null && <span className="ml-2 text-lg font-normal text-dim">({surveyRate}%)</span>}
              </p>
            </div>
            <div className="oc-card rounded-[14px] px-5 py-4">
              <p className="text-xs uppercase tracking-wider text-dim">Co-op Honors</p>
              <p className="mt-1 font-display text-3xl font-bold text-ink tabular-nums">{discoveries.length}</p>
            </div>
          </div>

          {loading && voyage === null ? (
            <p className="mt-6 text-dim">Charting star systems…</p>
          ) : systems.length === 0 ? (
            <p className="oc-card mt-6 rounded-[14px] p-6 text-center text-dim">
              No systems charted yet. Finish a workout with Space Voyage on to arrive at{' '}
              <strong className="text-on">{voyage?.next.name ?? 'your first system'}</strong>.
            </p>
          ) : null}

          {nodes.length > 0 && (
            <div ref={mapContainerRef} className="oc-card mt-6 overflow-hidden rounded-[16px]">
              <svg
                width={mapWidth}
                height={mapHeight}
                viewBox={`0 0 ${mapWidth} ${mapHeight}`}
                className="block w-full bg-[#04070e]"
                role="img"
                aria-label="Star chart of arrived and planned systems"
              >
                <defs>
                  <linearGradient id="oc-hyperlane" x1="0%" y1="0%" x2="100%" y2="0%">
                    <stop offset="0%" stopColor="#5b8cff" stopOpacity="0.65" />
                    <stop offset="100%" stopColor="#5ee6a8" stopOpacity="0.65" />
                  </linearGradient>
                </defs>

                {/* Seeded background starfield */}
                {bgStars.map((star) => (
                  <circle key={star.id} cx={star.x} cy={star.y} r={star.r} fill={star.color} opacity={star.opacity} />
                ))}

                {/* Smooth cubic Bezier hyperlanes */}
                {nodes.slice(1).map((node, index) => {
                  const from = positionOf(index);
                  const to = positionOf(index + 1);
                  const sameRow = Math.abs(from.y - to.y) < 40;
                  const pathD = sameRow
                    ? `M ${from.x} ${from.y} C ${(from.x + to.x) / 2} ${from.y - 16}, ${(from.x + to.x) / 2} ${to.y + 16}, ${to.x} ${to.y}`
                    : `M ${from.x} ${from.y} C ${from.x} ${(from.y + to.y) / 2}, ${to.x} ${(from.y + to.y) / 2}, ${to.x} ${to.y}`;
                  return (
                    <path
                      key={`link-${node.key}`}
                      d={pathD}
                      fill="none"
                      stroke={node.kind === 'arrived' ? 'url(#oc-hyperlane)' : 'rgb(180 208 255 / 0.24)'}
                      strokeWidth={node.kind === 'arrived' ? 2 : 1.3}
                      strokeDasharray={node.kind === 'arrived' ? undefined : '5 6'}
                    />
                  );
                })}

                {/* Clickable Star System Nodes */}
                {nodes.map((node, index) => {
                  const { x, y } = positionOf(index);
                  const palette = paletteFor(node.seed);
                  const dots = node.surveysTotal !== null && node.surveysTotal <= 10 ? node.surveysTotal : null;
                  const selected = node.key === selectedKey;
                  return (
                    <g
                      key={node.key}
                      transform={`translate(${x} ${y})`}
                      onClick={() => setSelectedKey(node.key)}
                      className="cursor-pointer"
                    >
                      <circle r={28} fill="transparent" />
                      <SystemGlyph anchor={node.anchor} palette={palette} kind={node.kind} selected={selected} />
                      <text
                        y={-32}
                        textAnchor="middle"
                        className="fill-ink font-display font-semibold uppercase"
                        fontSize={18}
                        letterSpacing="0.06em"
                      >
                        {truncate(node.name, NAME_CHARS)}
                      </text>
                      <text y={36} textAnchor="middle" className="fill-dim" fontSize={12}>
                        {truncate(node.dateLine, DETAIL_CHARS)}
                      </text>
                      {node.workoutLine !== null && (
                        <text y={52} textAnchor="middle" className="fill-dim/80" fontSize={12}>
                          {truncate(node.workoutLine, DETAIL_CHARS)}
                        </text>
                      )}
                      {dots !== null && node.kind === 'arrived' && (
                        <g transform="translate(0 67)">
                          {Array.from({ length: dots }, (_, dotIndex) => {
                            const cleaned = dotIndex < (node.surveysClean ?? 0);
                            return (
                              <circle
                                key={dotIndex}
                                cx={(dotIndex - (dots - 1) / 2) * 9}
                                cy={0}
                                r={3}
                                fill={cleaned ? '#5ee6a8' : 'none'}
                                stroke={cleaned ? '#5ee6a8' : 'rgb(180 208 255 / 0.35)'}
                                strokeWidth={1.1}
                              />
                            );
                          })}
                        </g>
                      )}
                    </g>
                  );
                })}
              </svg>

              {/* Inline System Dossier Inspector */}
              {selectedNode !== null && (
                <div className="flex flex-wrap items-center justify-between gap-4 border-t border-line bg-deep/90 px-6 py-4">
                  <div>
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className="font-mono text-xs text-dim">SYS #{selectedNode.voyageIndex + 1}</span>
                      <h2 className="font-display text-2xl font-bold uppercase tracking-[0.06em] text-ink">
                        {selectedNode.name}
                      </h2>
                      <span className="rounded-full border border-line bg-void/70 px-2.5 py-0.5 text-xs text-under">
                        {ANCHOR_META[selectedNode.anchor].label}
                      </span>
                      {selectedNode.kind === 'next' && (
                        <span className="rounded-full border border-on/40 bg-on/12 px-2.5 py-0.5 text-xs font-medium text-on">
                          Next Destination
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-dim">
                      {ANCHOR_META[selectedNode.anchor].desc} · {selectedNode.dateLine}
                      {selectedNode.workoutLine ? ` · ${selectedNode.workoutLine}` : ''}
                    </p>
                  </div>
                  {selectedNode.kind === 'arrived' && selectedNode.surveysTotal !== null && (
                    <div className="min-w-44">
                      <div className="flex justify-between text-xs">
                        <span className="text-dim">Survey Lock</span>
                        <span className="font-mono text-on tabular-nums">
                          {selectedNode.surveysClean ?? 0}/{selectedNode.surveysTotal}
                        </span>
                      </div>
                      <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-void">
                        <div
                          className="h-full rounded-full bg-on"
                          style={{
                            width: `${
                              selectedNode.surveysTotal > 0
                                ? Math.round(((selectedNode.surveysClean ?? 0) / selectedNode.surveysTotal) * 100)
                                : 0
                            }%`,
                          }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Legend */}
          <div className="mt-3 flex flex-wrap items-center gap-5 text-xs text-dim">
            <span>Click any system on the chart to inspect its celestial class.</span>
            <span className="ml-auto flex items-center gap-4">
              <span>◯ Ring = Black Hole</span>
              <span>✦ Cross = Blue Supergiant</span>
              <span>◉ Twin = Binary</span>
            </span>
          </div>

          <section className="mt-10">
            <h2 className="font-display text-2xl font-semibold uppercase tracking-[0.06em] text-ink">Co-op Log</h2>
            {discoveries.length === 0 ? (
              <p className="oc-card mt-3 rounded-[14px] p-6 text-center text-dim">
                No co-op moments logged yet. Ride with a second rider to earn beacons and rescues.
              </p>
            ) : (
              <ul className="oc-card mt-3 divide-y divide-line rounded-[14px]">
                {discoveries.map((discovery) => (
                  <li key={discovery.id} className="flex flex-wrap items-baseline justify-between gap-3 px-5 py-3.5">
                    <span className="font-display text-lg uppercase tracking-[0.06em] text-ink">
                      {discovery.name}{' '}
                      <span className="text-on">
                        {discovery.kind === 'beacon' ? '· Sync Beacon' : '· Rescue Answered'}
                      </span>
                    </span>
                    <span className="text-sm tabular-nums text-dim">
                      {discovery.kind === 'beacon' && discovery.streakS !== null && `${discovery.streakS}s streak · `}
                      {new Date(discovery.createdAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}
