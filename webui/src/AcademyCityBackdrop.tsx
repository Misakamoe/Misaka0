import { memo, useEffect, useMemo, useRef } from 'react';

interface RectSpec { x: string; y: string; w: string; h: string }
interface LineSpec { x1: number; y1: number; x2: number; y2: number }
interface NeighborhoodSpec {
  cx: number;
  cy: number;
  ang: number;
  alleys: LineSpec[];
  streets: LineSpec[];
  blocks: RectSpec[];
}

function mulberry32(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PARKS = [
  'M 180 120 L 340 95 L 385 210 L 235 245 Z',
  'M 1020 260 L 1185 235 L 1225 355 L 1060 390 Z',
  'M 520 715 L 675 680 L 715 795 L 555 830 Z',
];

const MAIN_RIVER = 'M -60 660 C 210 610, 390 480, 620 495 C 830 508, 990 640, 1240 600 C 1410 572, 1520 475, 1680 440';
const TRIBUTARY = 'M 620 495 C 710 380, 745 240, 860 -40';

const ARTERIALS = [
  'M -40 240 C 310 290, 640 315, 980 280 C 1240 252, 1440 215, 1650 185',
  'M 280 -40 C 330 220, 405 465, 455 710 C 485 850, 510 940, 540 1050',
  'M 1050 -40 C 1020 220, 995 450, 955 720 C 930 870, 905 950, 880 1050',
  'M -40 835 C 340 795, 720 770, 1140 810 C 1380 832, 1520 800, 1660 765',
  'M 540 -40 C 610 190, 705 390, 825 570 C 940 740, 1085 890, 1230 1050',
];

const RAIL_PATH = 'M -40 430 C 260 390, 540 365, 810 415 C 1060 462, 1290 410, 1660 325';

const HIGHWAYS = [
  'M -60 130 C 260 190, 520 340, 795 480 C 1060 615, 1340 715, 1680 845',
  'M 1360 -50 C 1270 185, 1170 395, 1020 580 C 890 740, 725 875, 510 1060',
  'M 640 390 C 745 330, 915 345, 975 445 C 1030 540, 945 660, 820 675 C 685 692, 575 605, 575 495 C 575 445, 600 412, 640 390',
];

const STATIONS: Array<[number, number]> = [
  [810, 415], [575, 495], [975, 445], [820, 675], [405, 465], [1020, 580], [1180, 395], [320, 290],
];

const CARD_SELECTOR = [
  '.bento-card',
  '.module-card',
  '.log-line',
  '.authorize-form',
  '.empty-state',
  '.preferences-form',
  '.ai-overview',
  '.ai-card',
  '.ai-form-card',
  '.ai-tool-group',
  '.dialog-card',
  '.login-main',
  '.telemetry-card',
  'details',
].join(',');

function buildNeighborhoods(): NeighborhoodSpec[] {
  const rand = mulberry32(200707);
  const seeds = [
    { cx: 280, cy: 340, w: 540, h: 460, ang: -12, sx: 58, sy: 44 },
    { cx: 810, cy: 470, w: 620, h: 500, ang: 8, sx: 46, sy: 38 },
    { cx: 1360, cy: 320, w: 540, h: 460, ang: -18, sx: 56, sy: 46 },
    { cx: 340, cy: 820, w: 580, h: 400, ang: 14, sx: 60, sy: 48 },
    { cx: 1260, cy: 790, w: 620, h: 440, ang: 5, sx: 52, sy: 42 },
    { cx: 820, cy: 110, w: 560, h: 320, ang: -6, sx: 62, sy: 46 },
  ];

  return seeds.map((n) => {
    const hw = n.w / 2;
    const hh = n.h / 2;
    const xs: number[] = [];
    const ys: number[] = [];
    const alleys: LineSpec[] = [];
    const streets: LineSpec[] = [];
    const blocks: RectSpec[] = [];

    for (let x = -hw; x <= hw; x += n.sx + Math.round((rand() - 0.5) * 14)) {
      xs.push(x);
      (rand() < 0.28 ? streets : alleys).push({ x1: x, y1: -hh, x2: x, y2: hh });
    }
    for (let y = -hh; y <= hh; y += n.sy + Math.round((rand() - 0.5) * 12)) {
      ys.push(y);
      (rand() < 0.28 ? streets : alleys).push({ x1: -hw, y1: y, x2: hw, y2: y });
    }

    for (let i = 0; i < xs.length - 1; i++) {
      const x0 = xs[i];
      const x1 = xs[i + 1];
      if (x0 === undefined || x1 === undefined) continue;
      for (let j = 0; j < ys.length - 1; j++) {
        const y0 = ys[j];
        const y1 = ys[j + 1];
        if (y0 === undefined || y1 === undefined || rand() < 0.22) continue;
        const bx = x0 + 5;
        const by = y0 + 5;
        const bw = x1 - x0 - 10;
        const bh = y1 - y0 - 10;
        if (bw < 14 || bh < 12) continue;
        if (bw > 28 && rand() < 0.65) {
          const split = bw * (0.4 + rand() * 0.24);
          blocks.push({ x: bx.toFixed(1), y: by.toFixed(1), w: (split - 2.5).toFixed(1), h: (bh * (0.55 + rand() * 0.42)).toFixed(1) });
          blocks.push({ x: (bx + split + 2.5).toFixed(1), y: (by + bh * 0.08).toFixed(1), w: (bw - split - 2.5).toFixed(1), h: (bh * (0.55 + rand() * 0.35)).toFixed(1) });
        } else {
          blocks.push({ x: bx.toFixed(1), y: by.toFixed(1), w: (bw * (0.72 + rand() * 0.26)).toFixed(1), h: (bh * (0.68 + rand() * 0.28)).toFixed(1) });
        }
      }
    }
    return { cx: n.cx, cy: n.cy, ang: n.ang, alleys, streets, blocks };
  });
}

function CityMapSvg({ className, neighborhoods, animated }: { className: string; neighborhoods: NeighborhoodSpec[]; animated: boolean }) {
  return (
    <svg className={className} viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg">
      <g fill="var(--map-park)">
        {PARKS.map((d, idx) => <path key={idx} d={d} />)}
      </g>
      <g fill="var(--map-block)" stroke="var(--map-alley)" strokeWidth="0.5">
        {neighborhoods.map((n, idx) => (
          <g key={idx} transform={`translate(${n.cx} ${n.cy}) rotate(${n.ang})`}>
            {n.blocks.map((b, j) => <rect key={j} x={b.x} y={b.y} width={b.w} height={b.h} rx="1.5" />)}
          </g>
        ))}
      </g>
      <g stroke="var(--map-alley)" strokeWidth="0.85" fill="none">
        {neighborhoods.map((n, idx) => (
          <g key={idx} transform={`translate(${n.cx} ${n.cy}) rotate(${n.ang})`}>
            {n.alleys.map((l, j) => <line key={j} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} />)}
          </g>
        ))}
      </g>
      <g stroke="var(--map-street)" strokeWidth="1.45" fill="none" strokeLinecap="round">
        {neighborhoods.map((n, idx) => (
          <g key={idx} transform={`translate(${n.cx} ${n.cy}) rotate(${n.ang})`}>
            {n.streets.map((l, j) => <line key={j} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} />)}
          </g>
        ))}
      </g>
      <g fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d={MAIN_RIVER} stroke="var(--map-water-edge)" strokeWidth="52" />
        <path d={MAIN_RIVER} stroke="var(--map-water)" strokeWidth="48" />
        <path d={TRIBUTARY} stroke="var(--map-water-edge)" strokeWidth="22" />
        <path d={TRIBUTARY} stroke="var(--map-water)" strokeWidth="19" />
      </g>
      <g stroke="var(--map-arterial)" strokeWidth="2.4" fill="none" strokeLinecap="round">
        {ARTERIALS.map((d, idx) => <path key={idx} d={d} />)}
      </g>
      <g fill="none" stroke="var(--map-rail)">
        <path d={RAIL_PATH} strokeWidth="2.2" opacity="0.45" />
        <path d={RAIL_PATH} strokeWidth="2.2" strokeDasharray="7 9" />
      </g>
      <g stroke="var(--map-highway-casing)" strokeWidth="5.6" fill="none" strokeLinecap="round" strokeLinejoin="round">
        {HIGHWAYS.map((d, idx) => <path key={idx} d={d} />)}
      </g>
      <g stroke="var(--map-highway-fill)" strokeWidth="2.6" fill="none" strokeLinecap="round" strokeLinejoin="round">
        {HIGHWAYS.map((d, idx) => <path key={idx} d={d} />)}
      </g>
      {animated && (
        <g>
          {HIGHWAYS.map((d, idx) => (
            <path key={idx} d={d} className={idx === 1 ? 'highway-pulse alt' : 'highway-pulse'} />
          ))}
        </g>
      )}
      <g>
        {STATIONS.map(([x, y], idx) => (
          <g key={idx}>
            {animated && idx % 2 === 0 && (
              <circle cx={x} cy={y} r="6" className="node-ripple" style={{ animationDelay: `${idx * 0.9}s` }} />
            )}
            <circle cx={x} cy={y} r="5.5" fill="var(--map-base)" stroke="var(--map-node)" strokeWidth="1.5" />
            <circle cx={x} cy={y} r="2" fill="var(--map-node)" />
          </g>
        ))}
      </g>
    </svg>
  );
}

export const AcademyCityBackdrop = memo(function AcademyCityBackdrop() {
  const neighborhoods = useMemo(() => buildNeighborhoods(), []);
  const cursorRef = useRef<HTMLDivElement>(null);
  const interactive = useMemo(() => (
    window.matchMedia('(hover: hover) and (pointer: fine)').matches
    && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ), []);

  useEffect(() => {
    if (!interactive) return;

    const root = document.documentElement;
    let targetX = -999;
    let targetY = -999;
    let curX = -999;
    let curY = -999;
    let pointerDirty = false;
    let rafId = 0;

    function updateCards(x: number, y: number) {
      const cards = document.querySelectorAll<HTMLElement>(CARD_SELECTOR);
      for (const card of cards) {
        const rect = card.getBoundingClientRect();
        if (x >= rect.left - 240 && x <= rect.right + 240 && y >= rect.top - 240 && y <= rect.bottom + 240) {
          card.style.setProperty('--mx', `${(x - rect.left).toFixed(1)}px`);
          card.style.setProperty('--my', `${(y - rect.top).toFixed(1)}px`);
        } else if (card.style.getPropertyValue('--mx')) {
          card.style.removeProperty('--mx');
          card.style.removeProperty('--my');
        }
      }
    }

    function tick() {
      curX += (targetX - curX) * 0.24;
      curY += (targetY - curY) * 0.24;
      if (cursorRef.current) {
        cursorRef.current.style.transform = `translate3d(${curX.toFixed(1)}px, ${curY.toFixed(1)}px, 0)`;
      }
      if (pointerDirty) {
        pointerDirty = false;
        root.style.setProperty('--px', `${targetX}px`);
        root.style.setProperty('--py', `${targetY}px`);
        updateCards(targetX, targetY);
      }
      if (Math.abs(targetX - curX) > 0.3 || Math.abs(targetY - curY) > 0.3) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        rafId = 0;
      }
    }

    function onMove(event: PointerEvent) {
      if (event.pointerType === 'touch') return;
      targetX = event.clientX;
      targetY = event.clientY;
      if (curX < -500) {
        curX = targetX;
        curY = targetY;
      }
      pointerDirty = true;
      const cursor = cursorRef.current;
      if (cursor) {
        cursor.classList.add('visible');
        const target = event.target instanceof Element ? event.target : null;
        cursor.classList.toggle('active', Boolean(target?.closest('button, input, select, textarea, summary, a, label')));
      }
      if (!rafId) rafId = window.requestAnimationFrame(tick);
    }

    function onLeave() {
      pointerDirty = false;
      cursorRef.current?.classList.remove('visible', 'active');
      root.style.setProperty('--px', '-999px');
      root.style.setProperty('--py', '-999px');
      for (const card of document.querySelectorAll<HTMLElement>(CARD_SELECTOR)) {
        if (card.style.getPropertyValue('--mx')) {
          card.style.removeProperty('--mx');
          card.style.removeProperty('--my');
        }
      }
    }

    window.addEventListener('pointermove', onMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', onLeave);
    return () => {
      window.removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', onLeave);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [interactive]);

  return (
    <>
      <div className="city-map-backdrop" aria-hidden="true">
        <CityMapSvg className="city-map-base" neighborhoods={neighborhoods} animated={interactive} />
        {interactive && <CityMapSvg className="city-map-reactive" neighborhoods={neighborhoods} animated={false} />}
        {interactive && <div className="map-scan-wave" />}
        {interactive && <div className="cursor-field" />}
        <div className="city-vignette" />
      </div>
      {interactive && <div className="em-cursor" ref={cursorRef} aria-hidden="true">
        <div className="em-cursor-ring" />
        <div className="em-cursor-dot" />
      </div>}
    </>
  );
});
