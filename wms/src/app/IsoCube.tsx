"use client";

// Isometric SVG 큐브 한 개.
// (cx, cy) 는 큐브 바닥면의 중심 좌표 (SVG 단위).
// size 는 한 변 길이(픽셀). height 는 높이(0.5~3 정도, 1 = size 와 같음).
//
// 큐브는 세 면(top / left / right)을 다른 톤으로 칠해 입체감을 준다.
// 색은 base 1개만 받고 좌·우 면은 darken 으로 자동 계산.
export type IsoCubeProps = {
  cx: number;
  cy: number;
  size?: number;
  height?: number;
  color: string;
  selected?: boolean;
  onClick?: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
  title?: string;
  // 라벨 — 부모가 hover/selected 판정해 표시 여부 결정한 뒤 넘김.
  // null/undefined 면 렌더 안 함.
  label?: string;
  showLabel?: boolean;
};

// hex 색을 어둡게/밝게. amount 음수=어둡게, 양수=밝게.
function shade(hex: string, amount: number): string {
  const m = hex.replace("#", "");
  const full =
    m.length === 3
      ? m
          .split("")
          .map((c) => c + c)
          .join("")
      : m;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  const adj = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v + amount * 255)));
  const to = (v: number) => v.toString(16).padStart(2, "0");
  return `#${to(adj(r))}${to(adj(g))}${to(adj(b))}`;
}

export default function IsoCube({
  cx,
  cy,
  size = 28,
  height = 1,
  color,
  selected,
  onClick,
  onPointerEnter,
  onPointerLeave,
  title,
  label,
  showLabel,
}: IsoCubeProps) {
  // tileW = size, tileH = size / 2 (정통 isometric 비율 2:1)
  const tileW = size;
  const tileH = size / 2;
  const z = size * height; // 큐브 높이(픽셀)

  // 바닥 footprint 다이아몬드 4꼭지 (cx, cy 기준)
  const Nx = cx,           Ny = cy - tileH / 2;
  const Ex = cx + tileW / 2, Ey = cy;
  const Sx = cx,           Sy = cy + tileH / 2;
  const Wx = cx - tileW / 2, Wy = cy;
  // 윗면 (z 만큼 위로)
  const Nx2 = Nx, Ny2 = Ny - z;
  const Ex2 = Ex, Ey2 = Ey - z;
  const Sx2 = Sx, Sy2 = Sy - z;
  const Wx2 = Wx, Wy2 = Wy - z;

  const topColor = shade(color, 0.1);
  const leftColor = shade(color, -0.12);
  const rightColor = shade(color, -0.28);
  const stroke = shade(color, -0.45);

  // 보이는 면 (camera: above + south-east):
  //   top (rhombus): N' E' S' W'
  //   right (east face): E E' S' S
  //   left/front (south face): S S' W' W
  const top = `${Nx2},${Ny2} ${Ex2},${Ey2} ${Sx2},${Sy2} ${Wx2},${Wy2}`;
  const right = `${Ex},${Ey} ${Ex2},${Ey2} ${Sx2},${Sy2} ${Sx},${Sy}`;
  const left = `${Sx},${Sy} ${Sx2},${Sy2} ${Wx2},${Wy2} ${Wx},${Wy}`;

  return (
    <g
      className={`iso-cube${selected ? " iso-cube--selected" : ""}`}
      onClick={onClick}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      style={{ cursor: onClick ? "pointer" : "default" }}
    >
      {title && <title>{title}</title>}
      <polygon points={right} fill={rightColor} stroke={stroke} strokeWidth={0.6} strokeLinejoin="round" />
      <polygon points={left} fill={leftColor} stroke={stroke} strokeWidth={0.6} strokeLinejoin="round" />
      <polygon points={top} fill={topColor} stroke={stroke} strokeWidth={0.6} strokeLinejoin="round" />
      {selected && (
        <polygon
          points={top}
          fill="none"
          stroke="#fff"
          strokeWidth={1.5}
          strokeLinejoin="round"
        />
      )}
      {/* hover/selected 시 큐브 아래에 이름 라벨. paint-order 로 stroke 를 먼저 칠해
          어두운 배경 위에서도 가독성 보장. 표시 여부는 부모(NodesView)가 state 로 제어. */}
      {label && showLabel && (
        // 큐브 윗면(top vertex Ny2 = cy - tileH/2 - z) 위 8px 에 라벨.
        // text 의 dominantBaseline auto-aligned 가 글자 base 를 그 점에 두므로
        // 시각적으로 큐브 위에 떠 있는 모양이 된다.
        <text
          className="iso-cube__label"
          x={cx}
          y={cy - tileH / 2 - z - 8}
          textAnchor="middle"
        >
          {label}
        </text>
      )}
    </g>
  );
}
